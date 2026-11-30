import fs from 'node:fs';
import path from 'node:path';
import { Decimal } from 'decimal.js';
import { wrapFetchWithPaymentFromConfig, decodePaymentResponseHeader } from '@x402/fetch';
import { ExactEvmScheme } from '@x402/evm';
import { privateKeyToAccount } from 'viem/accounts';
import type { Logger } from 'pino';
import { MinerDirectory } from './miners.js';
import { median } from './math.js';
import { LiquidityCheck, type LiquidityRead, type LiquiditySettings } from './liquidity.js';

export { median };

/** Base Sepolia, as x402 names it. */
export const BASE_SEPOLIA = 'eip155:84532';
/** Circle test USDC on Base Sepolia. */
export const BASE_SEPOLIA_USDC = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';
export const PRICE_INTENT = 'CRYPTO_PRICE_USD';
/** Agreeing answers needed before Argus trusts a consensus price. */
export const MIN_AGREEING = 2;
/** How long a miner that failed stays at the back of the line. */
export const FAILURE_BENCH_MS = 10 * 60_000;

export type TelegraphMode = 'off' | 'record' | 'enforce';

export interface TelegraphSettings {
  mode: TelegraphMode;
  nodeUrl: string;
  privateKey: `0x${string}` | null;
  /** Largest gap allowed between Telegraph's consensus price and Strike's mid, in basis points. */
  maxDeviationBps: number;
  /** How many independent miners to ask in parallel for each check. */
  quorum: number;
  /** An answer further than this from the median, in basis points, is an outlier and is ignored. */
  outlierBps: number;
  /** Argus's own miner id, never asked so Argus does not confirm its own data. */
  selfMinerId: string | null;
  /** Price miners to ask when the node's miner listing can't be loaded (best first). */
  fallbackMiners: string[];
  /** Hard limit for the single-miner re-check before a deadline market order, in ms. */
  preCrossTimeoutMs: number;
  /** Most one payment may cost, in micro-USDC (10000 = $0.01). */
  maxPaymentMicroUsdc: number;
  /** Most Argus may spend on Telegraph per UTC day, in micro-USDC. */
  dailyLimitMicroUsdc: number;
  timeoutMs: number;
  /** Where each check is appended as one JSON line, for evidence. */
  logFile: string | null;
  /** The market-wide liquidity read (LIQUIDITY_DEPTH_VERIFY_GENERAL), or null to skip it. */
  liquidity: LiquiditySettings | null;
}

/** One paid Telegraph ask and what came back. */
export interface TelegraphAnswer {
  intent: string;
  params: Record<string, unknown>;
  /** The miner Argus asked directly, or null for an auto-routed ask. */
  requestedMinerId: string | null;
  ok: boolean;
  httpStatus: number | null;
  error: string | null;
  result: unknown;
  /** The USD price read from the answer (CRYPTO_PRICE_USD only). */
  price: string | null;
  costUsd: number | null;
  minerId: string | null;
  minerName: string | null;
  signalHash: string | null;
  receiptHash: string | null;
  /** Settlement transaction from PAYMENT-RESPONSE (may be shared by several payments). */
  txHash: string | null;
  /** The decoded X-TELEGRAPH-RECEIPT, as Telegraph returned it. */
  receipt: Record<string, unknown> | null;
  durationMs: number;
}

export type Consensus = 'quorum_met' | 'no_quorum' | 'single_source';

/** A consensus price bought from several Telegraph miners, and how it compared with the venue. */
export interface TelegraphCheck {
  intent: string;
  params: Record<string, unknown>;
  status: 'pass' | 'blocked' | 'unavailable';
  /** Why the check blocked or could not run; null on a pass. */
  reason: string | null;
  checkedAt: number;
  network: string;
  /** quorum_met: at least two miners agreed. single_source: fewer than two miners were listed, so one auto-routed answer was used. */
  consensus: Consensus;
  /** Median of the agreeing answers. */
  consensusPrice: string | null;
  /** Same as consensusPrice; kept for older receipts. */
  telegraphPrice: string | null;
  venueMid: string;
  deviationBps: string | null;
  maxDeviationBps: number;
  outlierBps: number;
  quorum: { asked: number; answered: number; agreeing: number; required: number };
  /** Miner ids whose price was too far from the median. */
  outliers: string[];
  answers: TelegraphAnswer[];
  totalCostUsd: number;
  /** Same as totalCostUsd; kept for older receipts. */
  costUsd: number | null;
  /** The answer closest to the consensus price, as the representative provider and receipt. */
  minerId: string | number | null;
  minerName: string | null;
  signalHash: string | null;
  receiptHash: string | null;
  txHash: string | null;
  receipt: Record<string, unknown> | null;
  durationMs: number;
}

export interface PriceCheck {
  readonly mode: TelegraphMode;
  /** The paid market-wide liquidity read, when configured. */
  readonly liquidity?: { read(): Promise<LiquidityRead>; readonly config: LiquiditySettings } | null;
  /** Hard limit for the deadline re-check, in ms. */
  readonly preCrossTimeoutMs?: number;
  /** `quorum` overrides how many miners are asked (1 = the single top-ranked miner, for a fast re-check). */
  check(symbol: string, venueMid: Decimal, opts?: { quorum?: number }): Promise<TelegraphCheck>;
}

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/**
 * Reads the price from a CRYPTO_PRICE_USD answer. The Intent schema (schemas.json) defines one response field,
 * `price_usd`, and the live node returns it as `result.price_usd` (confirmed with a paid ask on 30 Nov 2026).
 */
export function extractPrice(result: unknown): Decimal | null {
  if (!result || typeof result !== 'object') return null;
  const v = (result as Record<string, unknown>).price_usd;
  if (typeof v === 'number' && Number.isFinite(v) && v > 0) return new Decimal(v);
  if (typeof v === 'string' && /^\d+(\.\d+)?$/.test(v.trim()) && Number(v) > 0) return new Decimal(v.trim());
  return null;
}


const gapBps = (a: Decimal, ref: Decimal) => a.minus(ref).abs().div(ref).mul(10_000);

function decodeBase64Json(raw: string | null): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(Buffer.from(raw, 'base64').toString('utf8'));
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);
const idOf = (v: unknown): string | null => (typeof v === 'string' && v ? v : typeof v === 'number' ? String(v) : null);

/** "BTC-USD" -> "BTC". */
export const baseAsset = (symbol: string) => symbol.split(/[-/_]/)[0]!.toUpperCase();

/**
 * Pays for Telegraph asks with x402 on Base Sepolia, inside a per-payment cap and a daily budget.
 * Budget is reserved before each request, so parallel asks can never overspend the day.
 */
export class TelegraphClient {
  readonly paidFetch: FetchLike;
  private readonly now: () => number;
  private spentDay = -1;
  private spentMicro = 0;
  private reservedMicro = 0;

  constructor(
    private readonly settings: TelegraphSettings,
    logger: Logger,
    opts: { fetch?: FetchLike; now?: () => number } = {},
  ) {
    this.now = opts.now ?? Date.now;
    if (opts.fetch) {
      this.paidFetch = opts.fetch;
      return;
    }
    if (!settings.privateKey) throw new Error('TELEGRAPH_PRIVATE_KEY is required when TELEGRAPH_MODE is not "off"');
    const account = privateKeyToAccount(settings.privateKey);
    this.paidFetch = wrapFetchWithPaymentFromConfig(fetch, {
      schemes: [{ network: BASE_SEPOLIA, client: new ExactEvmScheme(account) }],
      // Test USDC is not a built-in asset, so it is allowed here, capped per payment.
      spendControls: {
        allowedAssets: [{ network: BASE_SEPOLIA, asset: BASE_SEPOLIA_USDC, maxAmountPerPayment: String(settings.maxPaymentMicroUsdc) }],
      },
    }) as FetchLike;
    logger.info({ payer: account.address, node: settings.nodeUrl, mode: settings.mode }, 'telegraph client ready');
  }

  private rollDay(): void {
    const day = Math.floor(this.now() / 86_400_000);
    if (day !== this.spentDay) {
      this.spentDay = day;
      this.spentMicro = 0;
    }
  }

  /** Micro-USDC spent today (UTC). */
  get spentToday(): number {
    this.rollDay();
    return this.spentMicro;
  }

  async ask(intent: string, params: Record<string, unknown>, minerId: string | null = null): Promise<TelegraphAnswer> {
    const started = this.now();
    const answer: TelegraphAnswer = {
      intent,
      params,
      requestedMinerId: minerId,
      ok: false,
      httpStatus: null,
      error: null,
      result: null,
      price: null,
      costUsd: null,
      minerId: null,
      minerName: null,
      signalHash: null,
      receiptHash: null,
      txHash: null,
      receipt: null,
      durationMs: 0,
    };
    const done = (a: TelegraphAnswer) => ({ ...a, durationMs: this.now() - started });

    this.rollDay();
    const cap = this.settings.maxPaymentMicroUsdc;
    if (this.spentMicro + this.reservedMicro + cap > this.settings.dailyLimitMicroUsdc) {
      return done({ ...answer, error: `Daily Telegraph spending limit reached ($${(this.settings.dailyLimitMicroUsdc / 1e6).toFixed(2)})` });
    }
    this.reservedMicro += cap;
    try {
      const url = `${this.settings.nodeUrl.replace(/\/$/, '')}/engine/v1/ask${minerId ? `/${encodeURIComponent(minerId)}` : ''}`;
      let res: Response;
      // The x402 wrapper does not carry an abort signal into its paid retry, so the limit is enforced here: a miner
      // that hangs is dropped after TELEGRAPH_TIMEOUT_MS instead of holding the order up.
      const limitMs = this.settings.timeoutMs;
      let timer: NodeJS.Timeout | undefined;
      try {
        res = await Promise.race([
          this.paidFetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            // Ask the node to give up on the miner a little before our own limit.
            body: JSON.stringify({ intent, params, deadline_ms: Math.min(Math.max(limitMs - 3000, 2000), 60_000) }),
            signal: AbortSignal.timeout(limitMs),
          }),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error(`no answer within ${limitMs} ms`)), limitMs);
          }),
        ]);
      } catch (err) {
        return done({ ...answer, error: `Telegraph request failed: ${(err as Error).message}` });
      } finally {
        clearTimeout(timer);
      }

      let body: Record<string, unknown> = {};
      try {
        body = (await res.json()) as Record<string, unknown>;
      } catch {
        /* non-JSON error body */
      }
      if (!res.ok) {
        // Failed and refused asks are not charged.
        const msg = str(body.error) ?? str(body.message) ?? str((body.error as { message?: unknown } | undefined)?.message) ?? `HTTP ${res.status}`;
        return done({ ...answer, httpStatus: res.status, error: `Telegraph answered ${res.status}: ${msg}` });
      }

      const receipt = decodeBase64Json(res.headers.get('x-telegraph-receipt'));
      let txHash: string | null = null;
      const payResp = res.headers.get('payment-response');
      if (payResp) {
        try {
          txHash = str((decodePaymentResponseHeader(payResp) as { transaction?: unknown }).transaction);
        } catch {
          /* ignore */
        }
      }
      const costUsd = typeof body.cost_usd === 'number' ? body.cost_usd : Number(body.cost_usd ?? NaN);
      this.rollDay();
      this.spentMicro += Number.isFinite(costUsd) ? Math.round(costUsd * 1e6) : cap;
      const price = intent === PRICE_INTENT ? extractPrice(body.result) : null;
      return done({
        ...answer,
        ok: true,
        httpStatus: res.status,
        result: body.result ?? null,
        price: price?.toString() ?? null,
        error: intent === PRICE_INTENT && !price ? 'Telegraph answered, but the result has no price_usd' : null,
        costUsd: Number.isFinite(costUsd) ? costUsd : null,
        minerId: idOf(body.miner_id) ?? minerId,
        minerName: str(body.miner_name),
        signalHash: str(body.signal_hash),
        receiptHash: str(receipt?.receipt_hash),
        txHash: txHash ?? str(receipt?.tx_hash),
        receipt,
      });
    } finally {
      this.reservedMicro -= cap;
    }
  }
}

/**
 * Before Argus places an order, asks the best-ranked independent Telegraph miners for the USD price in parallel,
 * each with its own $0.01 payment, takes the median, drops outliers, and compares the result with Strike's mid.
 * No single miner can move the price Argus trusts.
 */
export class TelegraphPriceCheck implements PriceCheck {
  readonly client: TelegraphClient;
  readonly directory: MinerDirectory;
  readonly liquidity: LiquidityCheck | null;
  private readonly now: () => number;
  /** When each miner last failed or gave no price. */
  private readonly failedAt = new Map<string, number>();

  constructor(
    private readonly settings: TelegraphSettings,
    private readonly logger: Logger,
    opts: { fetch?: FetchLike; now?: () => number; directory?: MinerDirectory } = {},
  ) {
    this.now = opts.now ?? Date.now;
    this.client = new TelegraphClient(settings, logger, opts);
    this.directory =
      opts.directory ??
      new MinerDirectory(settings.nodeUrl, logger, {
        fetch: opts.fetch,
        now: opts.now,
        excludeIds: settings.selfMinerId ? [settings.selfMinerId] : [],
        preferredIds: settings.fallbackMiners,
      });
    this.liquidity = settings.liquidity ? new LiquidityCheck(settings.liquidity, this.client, this.directory, logger) : null;
  }

  get mode(): TelegraphMode {
    return this.settings.mode;
  }

  get spentToday(): number {
    return this.client.spentToday;
  }

  get preCrossTimeoutMs(): number {
    return this.settings.preCrossTimeoutMs;
  }

  async check(symbol: string, venueMid: Decimal, opts: { quorum?: number } = {}): Promise<TelegraphCheck> {
    const started = this.now();
    const params = { symbol: baseAsset(symbol) };
    const want = Math.max(1, opts.quorum ?? this.settings.quorum);

    let listed: { id: string; name: string }[] = [];
    try {
      listed = await this.directory.miners(PRICE_INTENT);
    } catch (err) {
      this.logger.warn({ err: (err as Error).message, fallback: this.settings.fallbackMiners }, 'could not list Telegraph miners, using the fallback miners');
    }
    if (!listed.length) {
      listed = this.settings.fallbackMiners.filter((id) => id !== this.settings.selfMinerId).map((id) => ({ id, name: `miner ${id}` }));
    }
    // Miners that failed recently go to the back, so a broken miner is not asked first again (the deadline
    // re-check asks only the first one).
    const now = this.now();
    const benched = (id: string) => (this.failedAt.get(id) ?? -Infinity) > now - FAILURE_BENCH_MS;
    listed = [...listed.filter((m) => !benched(m.id)), ...listed.filter((m) => benched(m.id))];
    // One miner was asked for (the fast deadline re-check), or fewer than two are listed: a single answer decides.
    const miners = listed.slice(0, want);
    const single = want === 1 || miners.length < MIN_AGREEING;
    const askMany = (ms: { id: string; name: string }[]) =>
      Promise.all(ms.map((m) => this.client.ask(PRICE_INTENT, params, m.id).then((a) => ({ ...a, minerName: a.minerName ?? m.name }))));
    const answers = single
      ? [await this.client.ask(PRICE_INTENT, params, want === 1 ? (miners[0]?.id ?? null) : null).then((a) => ({ ...a, minerName: a.minerName ?? (want === 1 ? miners[0]?.name : undefined) ?? null }))]
      : await askMany(miners);
    // Miners that failed or gave no price are replaced once by the next-ranked ones, so one bad miner
    // does not leave Argus without a quorum.
    if (!single) {
      const answered = answers.filter((a) => a.price !== null).length;
      const missing = MIN_AGREEING - answered;
      if (missing > 0) answers.push(...(await askMany(listed.slice(want, want + missing + 1))));
    }

    for (const a of answers) {
      if (!a.requestedMinerId) continue;
      if (a.price === null) this.failedAt.set(a.requestedMinerId, this.now());
      else this.failedAt.delete(a.requestedMinerId);
    }
    const priced = answers.filter((a) => a.price !== null);
    const mid = priced.length ? median(priced.map((a) => new Decimal(a.price!))) : null;
    const outliers = mid ? priced.filter((a) => gapBps(new Decimal(a.price!), mid).gt(this.settings.outlierBps)) : [];
    const agreeing = priced.filter((a) => !outliers.includes(a));
    const totalCostUsd = Number(answers.reduce((s, a) => s + (a.costUsd ?? 0), 0).toFixed(6));

    const consensus: Consensus = single ? (agreeing.length === 1 ? 'single_source' : 'no_quorum') : agreeing.length >= MIN_AGREEING ? 'quorum_met' : 'no_quorum';
    const consensusPrice = consensus === 'no_quorum' ? null : median(agreeing.map((a) => new Decimal(a.price!)));
    const rep = consensusPrice
      ? [...agreeing].sort((a, b) => gapBps(new Decimal(a.price!), consensusPrice).comparedTo(gapBps(new Decimal(b.price!), consensusPrice)))[0]!
      : answers[0];

    const base: TelegraphCheck = {
      intent: PRICE_INTENT,
      params,
      status: 'unavailable',
      reason: null,
      checkedAt: started,
      network: BASE_SEPOLIA,
      consensus,
      consensusPrice: consensusPrice?.toString() ?? null,
      telegraphPrice: consensusPrice?.toString() ?? null,
      venueMid: venueMid.toString(),
      deviationBps: null,
      maxDeviationBps: this.settings.maxDeviationBps,
      outlierBps: this.settings.outlierBps,
      quorum: { asked: answers.length, answered: priced.length, agreeing: agreeing.length, required: single ? 1 : MIN_AGREEING },
      outliers: outliers.map((a) => a.minerId ?? a.requestedMinerId ?? '?'),
      answers,
      totalCostUsd,
      costUsd: totalCostUsd,
      minerId: rep?.minerId ?? null,
      minerName: rep?.minerName ?? null,
      signalHash: rep?.signalHash ?? null,
      receiptHash: rep?.receiptHash ?? null,
      txHash: rep?.txHash ?? null,
      receipt: rep?.receipt ?? null,
      durationMs: 0,
    };

    let check: TelegraphCheck;
    if (!consensusPrice) {
      const firstError = answers.find((a) => a.error)?.error;
      check = {
        ...base,
        reason: single
          ? (firstError ?? 'Telegraph returned no price')
          : `No consensus: ${agreeing.length} of ${answers.length} miners agreed within ${this.settings.outlierBps} bps (need ${MIN_AGREEING})${firstError ? `. ${firstError}` : ''}`,
      };
    } else {
      const deviation = gapBps(consensusPrice, venueMid);
      const ok = deviation.lte(this.settings.maxDeviationBps);
      const source = single ? (want === 1 && miners[0] ? `top-ranked miner ${miners[0].name}` : 'one auto-routed miner') : `median of ${agreeing.length} miners`;
      check = {
        ...base,
        status: ok ? 'pass' : 'blocked',
        deviationBps: deviation.toDecimalPlaces(2).toString(),
        reason: ok
          ? null
          : `Strike's mid ${venueMid.toFixed(2)} is ${deviation.toFixed(1)} bps from Telegraph's consensus price ${consensusPrice.toFixed(2)} (${source}, limit ${this.settings.maxDeviationBps} bps)`,
      };
    }
    check.durationMs = this.now() - started;
    this.record(check);
    return check;
  }

  private record(c: TelegraphCheck): void {
    this.logger.info(
      { status: c.status, consensus: c.consensus, price: c.consensusPrice, mid: c.venueMid, bps: c.deviationBps, quorum: c.quorum, cost: c.totalCostUsd, reason: c.reason },
      'telegraph check',
    );
    for (const a of c.answers) {
      this.logger.info({ miner: a.requestedMinerId ?? 'auto', name: a.minerName, price: a.price, ms: a.durationMs, receipt: a.receiptHash, error: a.error }, 'telegraph answer');
    }
    if (!this.settings.logFile) return;
    try {
      fs.mkdirSync(path.dirname(this.settings.logFile), { recursive: true });
      fs.appendFileSync(this.settings.logFile, JSON.stringify(c) + '\n');
    } catch (err) {
      this.logger.warn({ err: (err as Error).message }, 'could not write telegraph log');
    }
  }
}
