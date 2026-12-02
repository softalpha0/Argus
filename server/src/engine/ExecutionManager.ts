import { EventEmitter } from 'node:events';
import { v4 as uuidv4 } from 'uuid';
import { Decimal } from 'decimal.js';
import type { Logger } from 'pino';
import type { Config } from '../config.js';
import { assetOf, marketOf, type Exchange, type MarketData } from '../exchange/Exchange.js';
import type { Store, StoredExecution } from '../store/Store.js';
import type { ApiKeyRecord } from '../users/ApiKeys.js';
import { Execution, type ExecutionDeps, type ExecutionParams, type RecordedFill } from './Execution.js';
import { PaperVenue } from './PaperVenue.js';
import type { Venue } from './Venue.js';
import { rebaseCheck, type PriceCheck, type TelegraphAnswer, type TelegraphCheck } from '../telegraph/Telegraph.js';
import { planLiquidity, walkStrikeBook, type LiquidityPlan } from '../telegraph/liquidity.js';
import { liquidityEntry, priceEntry, venueHealthEntry, type OrderContext, type TelegraphLedger } from '../telegraph/Ledger.js';
import type { VenueHealth } from '../telegraph/venueHealth.js';

interface ManagerEvents {
  change: [Execution];
  fill: [Execution, RecordedFill];
  done: [Execution];
}

const KEEP_FINISHED_MS = 10 * 60_000;
const DAY_MS = 24 * 60 * 60_000;

const usd = (n: number) => `$${n.toLocaleString('en-US', { maximumFractionDigits: 2 })}`;

export interface CreateOptions {
  /** The API key the request was authenticated with, if any; its limits apply to live orders. */
  apiKey?: ApiKeyRecord;
  /** The caller's own reference for this order, returned on every view and receipt. */
  clientRef?: string;
}

export interface ExecutionMeta {
  apiKeyId?: string;
  clientRef?: string;
  /** The paid Telegraph price check made before the execution started. */
  telegraph?: TelegraphCheck;
  /** The single-miner Telegraph re-check made at the deadline, before any market order. */
  telegraphPreCross?: TelegraphCheck;
  /** The liquidity plan: Strike's own depth plus the paid market-wide read, and what it changed. */
  telegraphLiquidity?: LiquidityPlan;
  /** The partner check that Strike's order-book API was up (MONEY OWED's miner). */
  telegraphVenue?: VenueHealth;
}

export type RiskVerdict = 'trade' | 'work_slowly' | 'do_not_trade' | 'unverified';

export interface RiskCheckResult {
  id: string;
  checkedAt: number;
  symbol: string;
  side: 'buy' | 'sell';
  size: string;
  maxSlippageBps: number;
  /** trade: price verified and liquid; work_slowly: thin, use a patient maker order; do_not_trade: the price is off or the book can't fill it; unverified: no consensus price. */
  verdict: RiskVerdict;
  reasons: string[];
  telegraph: TelegraphCheck | null;
  liquidity: LiquidityPlan;
  /** Strike's order-book API, checked by a partner miner (MONEY OWED); null when not configured or not needed. */
  venue: VenueHealth | null;
  /** What Argus paid Telegraph for this answer (test USDC). */
  fulfilmentCostUsd: number;
}

export class ExecutionManager extends EventEmitter<ManagerEvents> {
  private active = new Map<string, Execution>();
  /** Paper venues by execution id, each fed by its own market's book. */
  private paperVenues = new Map<string, { venue: PaperVenue; symbol: string }>();
  private meta = new Map<string, ExecutionMeta>();
  private priceCheck: PriceCheck | null = null;
  private ledger: TelegraphLedger | null = null;
  /** A re-check that finished before the execution's meta was set (only possible in tests with tiny deadlines). */
  private pendingPreCross = new Map<string, TelegraphCheck>();

  constructor(
    private readonly config: Config,
    private readonly exchange: Exchange,
    private readonly store: Store,
    private readonly logger: Logger,
    private readonly now: () => number = Date.now,
  ) {
    super();
    const markets = exchange.markets?.size ? [...exchange.markets.values()] : [exchange.market];
    for (const m of markets) {
      m.on('update', (u, res) => {
        for (const v of this.paperVenues.values()) if (v.symbol === m.symbol) v.venue.onUpdate(u, res);
      });
      m.on('synced', () => {
        for (const v of this.paperVenues.values()) if (v.symbol === m.symbol) v.venue.onResync();
      });
    }
  }

  /** Buy a ranked price from Telegraph before every execution (see TELEGRAPH_MODE). */
  setPriceCheck(pc: PriceCheck | null): void {
    this.priceCheck = pc && pc.mode !== 'off' ? pc : null;
  }

  /** Keep every Telegraph check in the public ledger (the /telegraph proof page). */
  setLedger(ledger: TelegraphLedger | null): void {
    this.ledger = ledger;
  }

  /** Buys Telegraph's consensus price for the venue mid. Enforcement happens in create(). */
  private async runPriceCheck(market: MarketData): Promise<TelegraphCheck | undefined> {
    const pc = this.priceCheck;
    if (!pc) return undefined;
    const mid = market.book.mid();
    if (!mid) throw new UserError('No market price yet, try again in a moment');
    return pc.check(market.symbol, new Decimal(mid.toString()));
  }

  /** The market an order trades on; a symbol this server doesn't follow is a 400. */
  marketFor(symbol?: string | null): MarketData {
    const m = marketOf(this.exchange, symbol);
    if (!m) {
      const list = this.exchange.markets?.size ? [...this.exchange.markets.keys()].join(', ') : this.exchange.market.symbol;
      throw new UserError(`Argus doesn't trade ${symbol} here. Markets: ${list}`);
    }
    return m;
  }

  /** The on-chain pool read is a BTC reference (WBTC/USDC); other markets plan from Strike's own book. */
  private poolReadFits(market: MarketData): boolean {
    return assetOf(market.symbol) === assetOf(this.config.symbol);
  }

  private orderContext(id: string | null, params: ExecutionParams): OrderContext {
    return { executionId: id, network: this.config.env, mode: params.mode, symbol: params.symbol ?? this.config.symbol, side: params.side, size: params.size.toString() };
  }

  /**
   * The deadline re-check: a fresh Telegraph price from the fastest miners (the first price wins), compared with the
   * price the market order would take. It is bought shortly before the deadline, so a slow network doesn't make the
   * order miss it. Enforce mode refuses the market order on a gap, a failed lookup or a timeout; record mode only
   * records it.
   */
  private preCrossFor(
    id: string,
    symbol: string,
    params: ExecutionParams,
    market: MarketData = this.exchange.market,
  ): Pick<ExecutionDeps, 'preCross' | 'preCrossTimeoutMs' | 'preCrossFailOpen' | 'preCrossPrefetch' | 'preCrossLeadMs'> {
    const pc = this.priceCheck;
    if (!pc) return {};
    const enforce = pc.mode === 'enforce';
    const timeoutMs = pc.preCrossTimeoutMs ?? 20000;
    let early: { at: number; check: Promise<TelegraphCheck> } | null = null;
    const entryId = `${id}-recheck`;
    const ctx = this.orderContext(id, params);
    const onLate = (a: TelegraphAnswer) => this.ledger?.addLate(entryId, a);
    const buy = (ref: Decimal) => {
      const check = pc.check(symbol, ref, { quorum: 1, onLate });
      // Recorded as soon as it is paid for, even if the order finishes before the deadline and never uses it.
      void check.then((c) => this.ledger?.record(priceEntry(entryId, 'pre-cross', c, ctx, 'Bought ahead of the deadline; not used yet', false))).catch(() => undefined);
      return check;
    };
    return {
      preCrossTimeoutMs: timeoutMs,
      preCrossFailOpen: !enforce,
      preCrossLeadMs: timeoutMs,
      preCrossPrefetch: () => {
        const mid = market.book.mid();
        if (!mid) return;
        const check = buy(new Decimal(mid.toString()));
        check.catch(() => undefined);
        early = { at: Date.now(), check };
      },
      preCross: async (ref) => {
        // Use the price bought just before the deadline when it is recent; otherwise buy one now.
        const fresh = early && Date.now() - early.at < 2 * timeoutMs + 30_000 ? early.check : null;
        early = null;
        const check = rebaseCheck(await (fresh ?? buy(ref)), ref);
        const meta = this.meta.get(id);
        if (meta) meta.telegraphPreCross = check;
        else this.pendingPreCross.set(id, check);
        const pass = check.status === 'pass';
        const decision = pass ? 'Market order sent' : enforce ? 'Market order refused; the rest was cancelled' : 'Market order sent (record mode)';
        // Keep the answers already recorded for it (they include a slower miner's late answer).
        const entry = priceEntry(entryId, 'pre-cross', check, ctx, decision, !pass && enforce);
        const prior = this.ledger?.get(entryId);
        this.ledger?.record(prior ? { ...entry, answers: prior.answers, totalCostUsd: prior.totalCostUsd } : entry);
        if (pass) return { ok: true, reason: `Telegraph's price ${check.consensusPrice} is ${check.deviationBps} bps from Strike's ${ref.toString()}` };
        return enforce ? { ok: false, reason: check.reason ?? 'Telegraph re-check failed' } : { ok: true, reason: `${check.reason}; record mode, going ahead` };
      },
    };
  }

  /**
   * The liquidity plan: walks Strike's book for this order and buys the market-wide read in parallel with the price
   * check. Enforce mode refuses an order a market fill would push past its limit; thin depth switches to "patient".
   */
  private async runLiquidity(params: ExecutionParams, book: MarketData): Promise<LiquidityPlan | undefined> {
    const pc = this.priceCheck;
    if (!pc?.liquidity) return undefined;
    let market = null;
    if (this.poolReadFits(book)) {
      try {
        market = await pc.liquidity.read();
      } catch (err) {
        this.logger.warn({ err: (err as Error).message }, 'liquidity read failed');
      }
    }
    const strike = walkStrikeBook(book.book, params.side, params.size);
    const plan = planLiquidity(strike, market, { maxSlippageBps: params.maxSlippageBps, preset: params.preset, settings: pc.liquidity.config });
    this.logger.info({ action: plan.action, reasons: plan.reasons, poolUsd: market?.liquidityUsd, slipBps: strike.slippageBps }, 'telegraph liquidity plan');
    return plan;
  }

  /** The partner venue-health check for this market; never throws (an outside source failing isn't a reason to stop). */
  private async runVenueHealth(book: MarketData): Promise<VenueHealth | undefined> {
    const vh = this.priceCheck?.venueHealth;
    if (!vh) return undefined;
    try {
      return await vh.check(book.symbol);
    } catch (err) {
      this.logger.warn({ err: (err as Error).message }, 'venue health check failed');
      return undefined;
    }
  }

  /**
   * The pre-trade risk check as a service: what Argus checks before its own orders, for any agent's planned trade,
   * without placing anything. Strike's book decides an unfillable size first (nothing paid); otherwise Telegraph's
   * consensus price and the liquidity read are bought, and the answer comes with every receipt.
   */
  async riskCheck(req: { symbol?: string; side: 'buy' | 'sell'; size: Decimal; maxSlippageBps: number }): Promise<RiskCheckResult> {
    const market = this.marketFor(req.symbol);
    if (!market.isLive) throw new UserError('The order book is resyncing, try again in a moment');
    const pc = this.priceCheck;
    if (!pc) throw new UserError('Telegraph checks are turned off on this deployment', 503);
    const params: ExecutionParams = { mode: 'paper', symbol: market.symbol, side: req.side, size: req.size, deadlineSec: 60, maxSlippageBps: req.maxSlippageBps, preset: 'balanced', fallback: 'cancel' };
    const id = `risk-${uuidv4().slice(0, 8)}`;
    const ctx = this.orderContext(null, params);
    const checkedAt = this.now();
    const strike = walkStrikeBook(market.book, req.side, req.size);
    const settings = pc.liquidity?.config ?? { minPoolLiquidityUsd: 0, thinDepthPct: 20 };
    const strikeOnly = planLiquidity(strike, null, { maxSlippageBps: req.maxSlippageBps, preset: 'balanced', settings });
    let telegraph: TelegraphCheck | undefined;
    let liquidity: LiquidityPlan = strikeOnly;
    let venue: VenueHealth | undefined;
    if (strikeOnly.action !== 'refuse') {
      const [price, liq, vh] = await Promise.all([this.runPriceCheck(market), this.runLiquidity(params, market), this.runVenueHealth(market)]);
      telegraph = price;
      if (liq) liquidity = liq;
      venue = vh;
    }
    const verdict: RiskVerdict =
      liquidity.action === 'refuse' || telegraph?.status === 'blocked' || venue?.status === 'down' ? 'do_not_trade' : !telegraph || telegraph.status === 'unavailable' ? 'unverified' : liquidity.action === 'patient' ? 'work_slowly' : 'trade';
    const reasons = [
      ...(telegraph?.status === 'blocked' ? [telegraph.reason ?? 'Strike disagrees with Telegraph'] : []),
      ...(telegraph?.status === 'unavailable' ? [`Price could not be verified: ${telegraph.reason}`] : []),
      ...liquidity.reasons,
      ...(venue ? [venue.reason] : []),
    ];
    const decision = `Risk check sold: ${verdict.replace('_', ' ')}`;
    if (telegraph) this.ledger?.record(priceEntry(`${id}-price`, 'risk-check', telegraph, ctx, decision, verdict === 'do_not_trade'));
    this.ledger?.record(liquidityEntry(`${id}-liquidity`, checkedAt, liquidity, ctx, strikeOnly.action === 'refuse' ? "Risk check: refused from Strike's book (no miner paid)" : decision, liquidity.action === 'refuse'));
    if (venue) this.ledger?.record(venueHealthEntry(`${id}-venue`, venue, ctx, decision, venue.status === 'down'));
    const totalCostUsd = Number(((telegraph?.totalCostUsd ?? 0) + (liquidity.market?.totalCostUsd ?? 0) + (venue?.totalCostUsd ?? 0)).toFixed(6));
    this.logger.info({ id, symbol: market.symbol, side: req.side, size: req.size.toString(), verdict, cost: totalCostUsd }, 'risk check');
    return { id, checkedAt, symbol: market.symbol, side: req.side, size: req.size.toString(), maxSlippageBps: req.maxSlippageBps, verdict, reasons, telegraph: telegraph ?? null, liquidity, venue: venue ?? null, fulfilmentCostUsd: totalCostUsd };
  }

  async create(params: ExecutionParams, owner: string | null, opts: CreateOptions = {}): Promise<Execution> {
    const market = this.marketFor(params.symbol);
    params = { ...params, symbol: market.symbol };
    const rules = market.rules;
    if (!rules) throw new UserError('Market rules are still loading, try again in a moment');
    if (!market.isLive) throw new UserError('The order book is resyncing, try again in a moment');
    const id = uuidv4().slice(0, 8);

    if (params.mode === 'live') {
      if (!this.config.liveConfigured) throw new UserError(this.config.liveNotConfiguredReason!);
      if (!owner) throw new UserError('Connect your wallet to trade live', 401);
      if ([...this.active.values()].some((e) => e.owner === owner && e.params.mode === 'live' && !e.isFinished)) {
        throw new UserError('You already have a live execution running. Stop it first.');
      }
      if (opts.apiKey) this.checkLimits(opts.apiKey, params);
    }
    // Strike's own book decides first, for free: an order it can't fill within the limit is refused before Argus pays
    // any miner.
    const pc = this.priceCheck;
    const enforce = pc?.mode === 'enforce';
    if (pc?.liquidity && enforce) {
      const strikeOnly = planLiquidity(walkStrikeBook(market.book, params.side, params.size), null, {
        maxSlippageBps: params.maxSlippageBps,
        preset: params.preset,
        settings: pc.liquidity.config,
      });
      if (strikeOnly.action === 'refuse') {
        this.logger.info({ reasons: strikeOnly.reasons, slipBps: strikeOnly.strike.slippageBps }, 'telegraph liquidity plan: refused from Strike\'s book, no miner paid');
        this.ledger?.record(liquidityEntry(`${id}-liquidity`, this.now(), strikeOnly, this.orderContext(null, params), "Order refused from Strike's book (no miner paid)", true));
        throw new UserError(`Order stopped by the liquidity check: ${strikeOnly.reasons[0]}`, 409);
      }
    }
    const checkedAt = this.now();
    const [priceRes, liquidityRes, venueHealth] = await Promise.all([
      this.runPriceCheck(market).then((v) => ({ status: 'fulfilled' as const, value: v }), (reason: unknown) => ({ status: 'rejected' as const, reason })),
      this.runLiquidity(params, market).then((v) => ({ status: 'fulfilled' as const, value: v }), (reason: unknown) => ({ status: 'rejected' as const, reason })),
      this.runVenueHealth(market),
    ]);
    const telegraph = priceRes.status === 'fulfilled' ? priceRes.value : undefined;
    const liquidity = liquidityRes.status === 'fulfilled' ? liquidityRes.value : undefined;
    const liquidityRefused = enforce && liquidity?.action === 'refuse';
    const priceRefused = enforce && telegraph !== undefined && telegraph.status !== 'pass';
    const venueRefused = enforce && venueHealth?.status === 'down';
    const refused = liquidityRefused || priceRefused || venueRefused || priceRes.status === 'rejected' || liquidityRes.status === 'rejected';
    const ctx = this.orderContext(refused ? null : id, params);
    if (telegraph) {
      const decision = priceRefused ? 'Order refused' : refused ? 'Passed; the order was refused by the liquidity check' : telegraph.status === 'pass' ? 'Order started' : 'Order started (record mode)';
      this.ledger?.record(priceEntry(`${id}-price`, 'pre-trade', telegraph, ctx, decision, priceRefused));
    }
    if (liquidity) {
      const decision = liquidityRefused
        ? 'Order refused'
        : refused
          ? 'Order refused by the price check'
          : liquidity.action === 'patient' && params.preset !== 'patient'
            ? `Switched from ${params.preset} to patient`
            : liquidity.action === 'refuse'
              ? 'Order started (record mode)'
              : 'Kept the chosen style';
      this.ledger?.record(liquidityEntry(`${id}-liquidity`, checkedAt, liquidity, ctx, decision, liquidityRefused));
    }
    if (venueHealth) {
      const decision = venueRefused ? 'Order refused: the venue is down' : refused ? 'Order refused by another check' : venueHealth.status === 'down' ? 'Order started (record mode)' : 'Order started';
      this.ledger?.record(venueHealthEntry(`${id}-venue`, venueHealth, ctx, decision, venueRefused));
    }
    // A liquidity refusal is definite, a failed price lookup may be the network: report the refusal first.
    if (liquidityRefused) throw new UserError(`Order stopped by the liquidity check: ${liquidity!.reasons[0]}`, 409);
    if (venueRefused) throw new UserError(`Order stopped by the venue health check: ${venueHealth!.reason}`, 503);
    if (priceRes.status === 'rejected') throw priceRes.reason;
    if (priceRefused) throw new UserError(`Order stopped by the Telegraph price check: ${telegraph!.reason}`, telegraph!.status === 'blocked' ? 409 : 503);
    if (liquidityRes.status === 'rejected') throw liquidityRes.reason;
    if (liquidity?.action === 'patient' && params.preset !== 'patient') params = { ...params, preset: 'patient' };

    let venue: Venue;
    if (params.mode === 'live') {
      try {
        venue = await this.exchange.createLiveVenue(owner!, id, market.symbol);
      } catch (err) {
        if (err instanceof UserError) throw err;
        const status = (err as { status?: number }).status;
        throw new UserError((err as Error).message, status && status < 500 ? status : 400);
      }
    } else {
      const pv = new PaperVenue(market.book, { makerFee: this.config.makerFee, takerFee: this.config.takerFee });
      this.paperVenues.set(id, { venue: pv, symbol: market.symbol });
      venue = pv;
    }

    const exec = new Execution({
      id,
      owner,
      params,
      venue,
      book: market.book,
      model: market.model,
      rules,
      argusFeeBps: this.config.argusFeeBps,
      takerFee: new Decimal(this.config.takerFee),
      logger: this.logger.child({ exec: id }),
      minActionGapMs: 500,
      bookLive: () => market.isLive,
      ...this.preCrossFor(id, market.symbol, params, market),
      startNotes: [
        ...(liquidity ? [`Telegraph liquidity read: ${liquidity.action === 'patient' ? 'working slowly. ' : liquidity.action === 'refuse' ? 'record mode, going ahead. ' : ''}${liquidity.reasons.join('. ')}`] : []),
        ...(venueHealth ? [`${venueHealth.reason}${venueHealth.status === 'down' ? ' (record mode, going ahead)' : ''}`] : []),
      ],
    });
    exec.on('change', (e) => this.emit('change', e));
    exec.on('fill', (e, f) => this.emit('fill', e, f));
    exec.on('done', (e) => this.onDone(e));
    try {
      exec.start();
    } catch (err) {
      this.paperVenues.delete(id);
      venue.close();
      throw new UserError((err as Error).message);
    }
    this.active.set(id, exec);
    const meta: ExecutionMeta = {};
    if (opts.apiKey) meta.apiKeyId = opts.apiKey.id;
    if (opts.clientRef) meta.clientRef = opts.clientRef;
    if (telegraph) meta.telegraph = telegraph;
    if (liquidity) meta.telegraphLiquidity = liquidity;
    if (venueHealth) meta.telegraphVenue = venueHealth;
    const early = this.pendingPreCross.get(id);
    if (early) {
      meta.telegraphPreCross = early;
      this.pendingPreCross.delete(id);
    }
    this.meta.set(id, meta);
    this.logger.info({ exec: id, mode: params.mode, side: params.side, size: params.size.toString(), apiKey: opts.apiKey?.id }, 'execution started');
    return exec;
  }

  /** Per-order and per-day USD limits for executions started with an API key. */
  private checkLimits(key: ApiKeyRecord, params: ExecutionParams): void {
    const mid = this.marketFor(params.symbol).book.mid();
    if (!mid) throw new UserError('No market price yet, try again in a moment');
    const notional = params.size.mul(mid).toNumber();
    if (notional > key.limits.maxOrderUsd) {
      throw new UserError(`This order is about ${usd(notional)}, over this API key's per-order limit of ${usd(key.limits.maxOrderUsd)}`, 403);
    }
    const used = this.usageToday(key.id);
    if (used + notional > key.limits.dailyUsd) {
      throw new UserError(`This order would take today's usage to about ${usd(used + notional)}, over this API key's daily limit of ${usd(key.limits.dailyUsd)}`, 403);
    }
  }

  /** Live notional started with this key since 00:00 UTC, at each execution's arrival mid. */
  usageToday(apiKeyId: string): number {
    const since = Math.floor(this.now() / DAY_MS) * DAY_MS;
    let total = 0;
    const add = (mode: string, createdAt: number, size: unknown, mid: unknown) => {
      if (mode !== 'live' || createdAt < since) return;
      const n = Number(size) * Number(mid);
      if (Number.isFinite(n)) total += n;
    };
    for (const e of this.active.values()) {
      if (this.meta.get(e.id)?.apiKeyId !== apiKeyId) continue;
      const j = e.toJSON() as unknown as { mode: string; createdAt: number; size: string; arrivalMid: string | null };
      add(j.mode, j.createdAt, j.size, j.arrivalMid);
    }
    for (const r of this.store.all()) {
      if (r.apiKeyId !== apiKeyId || this.active.has(r.id)) continue;
      add(r.mode, r.createdAt, r.size, r.arrivalMid);
    }
    return total;
  }

  /** Stops every running execution started with this key (used when the key is revoked). */
  async cancelByApiKey(apiKeyId: string): Promise<number> {
    const running = this.running().filter((e) => this.meta.get(e.id)?.apiKeyId === apiKeyId);
    await Promise.all(running.map((e) => e.cancel('API key revoked')));
    return running.length;
  }

  private onDone(e: Execution): void {
    this.paperVenues.delete(e.id);
    void this.store
      .save({ ...(e.toJSON() as unknown as StoredExecution), owner: e.owner, ...this.meta.get(e.id) })
      .catch((err: Error) => this.logger.error({ err: err.message, exec: e.id }, 'failed to save execution'));
    this.emit('done', e);
    setTimeout(() => {
      this.active.delete(e.id);
      this.meta.delete(e.id);
    }, KEEP_FINISHED_MS).unref();
  }

  get(id: string): { exec?: Execution; stored?: StoredExecution } {
    const exec = this.active.get(id);
    if (exec) return { exec };
    const stored = this.store.get(id);
    return stored ? { stored } : {};
  }

  /** API key and client reference for a running or stored execution. */
  metaOf(id: string): ExecutionMeta {
    const m = this.meta.get(id);
    if (m) return m;
    const r = this.store.get(id);
    if (!r) return {};
    const out: ExecutionMeta = { apiKeyId: r.apiKeyId, clientRef: typeof r.clientRef === 'string' ? r.clientRef : undefined };
    if (r.telegraph && typeof r.telegraph === 'object') out.telegraph = r.telegraph as TelegraphCheck;
    if (r.telegraphPreCross && typeof r.telegraphPreCross === 'object') out.telegraphPreCross = r.telegraphPreCross as TelegraphCheck;
    if (r.telegraphLiquidity && typeof r.telegraphLiquidity === 'object') out.telegraphLiquidity = r.telegraphLiquidity as LiquidityPlan;
    if (r.telegraphVenue && typeof r.telegraphVenue === 'object') out.telegraphVenue = r.telegraphVenue as VenueHealth;
    return out;
  }

  /** One owner's executions, newest first: running ones (live state) and stored ones. */
  listFor(owner: string, limit = 50): { exec?: Execution; stored?: StoredExecution; createdAt: number }[] {
    const out: { exec?: Execution; stored?: StoredExecution; createdAt: number }[] = [];
    for (const e of this.active.values()) if (e.owner === owner) out.push({ exec: e, createdAt: e.createdAt });
    for (const r of this.store.all()) if (r.owner === owner && !this.active.has(r.id)) out.push({ stored: r, createdAt: r.createdAt });
    return out.sort((a, b) => b.createdAt - a.createdAt).slice(0, limit);
  }

  running(): Execution[] {
    return [...this.active.values()].filter((e) => !e.isFinished);
  }

  async shutdown(): Promise<void> {
    await Promise.all(this.running().map((e) => e.cancel('Server shutting down')));
  }
}

export class UserError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
  }
}
