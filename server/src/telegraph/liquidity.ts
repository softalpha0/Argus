import { Decimal } from 'decimal.js';
import type { Logger } from 'pino';
import type { OrderBook, Side } from '../book/OrderBook.js';
import { median } from './math.js';
import type { TelegraphAnswer, TelegraphClient } from './Telegraph.js';
import type { MinerDirectory } from './miners.js';

export const LIQUIDITY_INTENT = 'LIQUIDITY_DEPTH_VERIFY_GENERAL';

export interface LiquiditySettings {
  /**
   * The on-chain reference pool, as LIQUIDITY_DEPTH_VERIFY_GENERAL takes it (`pool`, `chain`). Default: WBTC/USDC 0.3%
   * on Uniswap v3, Ethereum, one of the deepest on-chain BTC pools; a market-wide liquidity gauge, not Strike itself.
   */
  pool: string;
  chain: string;
  /** Miners asked first, in order (verified to read the exact pool); the leaderboard fills the rest. */
  preferredMiners: string[];
  /** How many miners to ask in parallel. */
  quorum: number;
  /** Answers further than this from their median (in %) are ignored as wrong-pool or stale answers. */
  agreePct: number;
  /** Below this, the on-chain BTC market counts as thin and Argus works the order patiently. */
  minPoolLiquidityUsd: number;
  /** The order is "thin" on Strike when it is more than this % of the depth within 10 bps of the mid. */
  thinDepthPct: number;
}

/** What walking Strike's own book says about this order. */
export interface StrikeDepth {
  /** Notional of the side the order would take, within 10 bps of the mid. */
  depthUsd10bps: string;
  orderUsd: string;
  /** Average price a market order for the full size would pay now, and how far that is from the mid. */
  avgFillPrice: string | null;
  slippageBps: string | null;
  /** Whether the visible book holds the whole size. */
  fullyCovered: boolean;
  levelsUsed: number;
}

/** The paid market-wide liquidity read and what the miners agreed on. */
export interface LiquidityRead {
  intent: string;
  params: { pool: string; chain: string };
  status: 'ok' | 'unavailable';
  reason: string | null;
  liquidityUsd: string | null;
  consensus: 'quorum_met' | 'single_source' | 'no_quorum';
  answers: TelegraphAnswer[];
  outliers: string[];
  totalCostUsd: number;
}

export type LiquidityAction = 'keep' | 'patient' | 'refuse';

/** The plan for this order, put on the receipt as `telegraph.liquidity`. */
export interface LiquidityPlan {
  action: LiquidityAction;
  /** Plain-language reasons, in order of weight. */
  reasons: string[];
  presetBefore: string;
  presetAfter: string;
  strike: StrikeDepth;
  market: LiquidityRead | null;
  minPoolLiquidityUsd: number;
  thinDepthPct: number;
}

/** A share of depth in %, with enough decimals that a small order doesn't read as 0.0%. */
const share = (order: Decimal, depth: Decimal) => {
  const p = order.div(depth).mul(100);
  return p.gte(1) ? p.toFixed(1) : p.toSignificantDigits(2).toString();
};

const bps = (a: Decimal, ref: Decimal) => a.minus(ref).abs().div(ref).mul(10_000);

/** Walks the side a market order would take: buy → asks, sell → bids. */
export function walkStrikeBook(book: OrderBook, side: Side, size: Decimal): StrikeDepth {
  const mid = book.mid();
  const levels = book.sideLevels(side === 'buy' ? 'sell' : 'buy');
  const orderUsd = mid ? size.mul(mid) : new Decimal(0);
  let depth10 = new Decimal(0);
  if (mid) {
    const edge = side === 'buy' ? mid.mul(1.001) : mid.mul(0.999);
    for (const l of levels) {
      if (side === 'buy' ? l.price.gt(edge) : l.price.lt(edge)) break;
      depth10 = depth10.plus(l.total.mul(l.price));
    }
  }
  let left = size;
  let cost = new Decimal(0);
  let used = 0;
  for (const l of levels) {
    if (left.lte(0)) break;
    const take = Decimal.min(left, l.total);
    cost = cost.plus(take.mul(l.price));
    left = left.minus(take);
    used++;
  }
  const filled = size.minus(left);
  const avg = filled.gt(0) ? cost.div(filled) : null;
  return {
    depthUsd10bps: depth10.toDecimalPlaces(2).toString(),
    orderUsd: orderUsd.toDecimalPlaces(2).toString(),
    avgFillPrice: avg?.toDecimalPlaces(2).toString() ?? null,
    slippageBps: avg && mid ? bps(avg, mid).toDecimalPlaces(2).toString() : null,
    fullyCovered: left.lte(0),
    levelsUsed: used,
  };
}

/**
 * Decides how the order runs from Strike's own depth and the paid market-wide read:
 * refuse when a market order would move the price past the order's limit, work patiently when Strike or the
 * on-chain market is thin, otherwise keep the chosen preset.
 */
export function planLiquidity(
  strike: StrikeDepth,
  market: LiquidityRead | null,
  opts: { maxSlippageBps: number; preset: string; settings: Pick<LiquiditySettings, 'minPoolLiquidityUsd' | 'thinDepthPct'> },
): LiquidityPlan {
  const reasons: string[] = [];
  let action: LiquidityAction = 'keep';
  const slip = strike.slippageBps === null ? null : new Decimal(strike.slippageBps);
  if (!strike.fullyCovered || (slip && slip.gt(opts.maxSlippageBps))) {
    action = 'refuse';
    reasons.push(
      strike.fullyCovered
        ? `A market order for this size would move Strike's price ${slip!.toFixed(1)} bps, past your ${opts.maxSlippageBps} bps limit`
        : "Strike's visible book can't fill this size",
    );
  }
  const depth = new Decimal(strike.depthUsd10bps);
  const order = new Decimal(strike.orderUsd);
  if (depth.gt(0) && order.div(depth).mul(100).gt(opts.settings.thinDepthPct)) {
    if (action === 'keep') action = 'patient';
    reasons.push(`Thin depth on Strike: the order is ${order.div(depth).mul(100).toFixed(0)}% of the $${depth.toFixed(0)} within 10 bps`);
  } else if (depth.lte(0)) {
    if (action === 'keep') action = 'patient';
    reasons.push('Nothing on Strike within 10 bps of the mid');
  }
  if (market?.status === 'ok' && market.liquidityUsd && new Decimal(market.liquidityUsd).lt(opts.settings.minPoolLiquidityUsd)) {
    if (action === 'keep') action = 'patient';
    reasons.push(`Thin on-chain BTC market: the reference pool holds $${new Decimal(market.liquidityUsd).toFixed(0)}, under $${opts.settings.minPoolLiquidityUsd}`);
  }
  if (!reasons.length) {
    reasons.push(
      market?.status === 'ok'
        ? `Deep enough: the order is ${depth.gt(0) ? share(order, depth) : '?'}% of Strike's depth within 10 bps, and the on-chain reference pool holds $${new Decimal(market.liquidityUsd!).toFixed(0)}`
        : `Deep enough on Strike (the order is ${depth.gt(0) ? share(order, depth) : '?'}% of the depth within 10 bps); the market-wide read was unavailable`,
    );
  }
  const presetAfter = action === 'patient' ? 'patient' : opts.preset;
  return {
    action,
    reasons,
    presetBefore: opts.preset,
    presetAfter,
    strike,
    market,
    minPoolLiquidityUsd: opts.settings.minPoolLiquidityUsd,
    thinDepthPct: opts.settings.thinDepthPct,
  };
}

/** Buys the market-wide liquidity read from several miners in parallel and keeps the answers that agree. */
export class LiquidityCheck {
  constructor(
    private readonly settings: LiquiditySettings,
    private readonly client: TelegraphClient,
    private readonly directory: MinerDirectory,
    private readonly logger: Logger,
  ) {}

  get config(): LiquiditySettings {
    return this.settings;
  }

  async read(): Promise<LiquidityRead> {
    const params = { pool: this.settings.pool, chain: this.settings.chain };
    let ranked: { id: string; name: string }[] = [];
    try {
      ranked = await this.directory.miners(LIQUIDITY_INTENT);
    } catch (err) {
      this.logger.warn({ err: (err as Error).message }, 'could not list liquidity miners');
    }
    const byId = new Map(ranked.map((m) => [m.id, m]));
    const order = [...this.settings.preferredMiners.map((id) => byId.get(id) ?? { id, name: id }), ...ranked.filter((m) => !this.settings.preferredMiners.includes(m.id))];
    const want = Math.max(1, this.settings.quorum);
    const ask = (ms: { id: string; name: string }[]) =>
      Promise.all(ms.map((m) => this.client.ask(LIQUIDITY_INTENT, params, m.id).then((a) => ({ ...a, minerName: a.minerName ?? m.name }))));
    const answers = order.length ? await ask(order.slice(0, want)) : [await this.client.ask(LIQUIDITY_INTENT, params)];
    // Replace failed miners once with the next ones.
    const valueOf = (a: TelegraphAnswer): Decimal | null => {
      const v = (a.result as { liquidity_usd?: unknown } | null)?.liquidity_usd;
      return typeof v === 'number' && Number.isFinite(v) && v > 0 ? new Decimal(v) : null;
    };
    if (order.length > want && answers.filter((a) => valueOf(a)).length < Math.min(2, want)) {
      answers.push(...(await ask(order.slice(want, want + 2))));
    }
    const valued = answers.map((a) => ({ a, v: valueOf(a) })).filter((x): x is { a: TelegraphAnswer; v: Decimal } => x.v !== null);
    const totalCostUsd = Number(answers.reduce((s, a) => s + (a.costUsd ?? 0), 0).toFixed(6));
    const base = { intent: LIQUIDITY_INTENT, params, answers, totalCostUsd };
    if (!valued.length) {
      return { ...base, status: 'unavailable', reason: answers.find((a) => a.error)?.error ?? 'No miner returned liquidity_usd', liquidityUsd: null, consensus: 'no_quorum', outliers: [] };
    }
    const mid = median(valued.map((x) => x.v));
    const agree = valued.filter((x) => x.v.minus(mid).abs().div(mid).mul(100).lte(this.settings.agreePct));
    const outliers = valued.filter((x) => !agree.includes(x)).map((x) => x.a.minerId ?? x.a.requestedMinerId ?? '?');
    if (agree.length >= 2) {
      return { ...base, status: 'ok', reason: null, liquidityUsd: median(agree.map((x) => x.v)).toString(), consensus: 'quorum_met', outliers };
    }
    if (valued.length === 1) {
      return { ...base, status: 'ok', reason: 'Only one miner answered; used as is', liquidityUsd: valued[0]!.v.toString(), consensus: 'single_source', outliers };
    }
    // Answers disagree (e.g. a miner read the wrong pool): prefer a preferred, verified miner's answer, else none.
    const trusted = valued.find((x) => this.settings.preferredMiners.includes(x.a.requestedMinerId ?? ''));
    if (trusted) {
      return { ...base, status: 'ok', reason: 'Miners disagreed; used the verified miner', liquidityUsd: trusted.v.toString(), consensus: 'single_source', outliers: valued.filter((x) => x !== trusted).map((x) => x.a.minerId ?? '?') };
    }
    return { ...base, status: 'unavailable', reason: `Miners disagreed by more than ${this.settings.agreePct}%`, liquidityUsd: null, consensus: 'no_quorum', outliers };
  }
}
