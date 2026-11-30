import fs from 'node:fs';
import path from 'node:path';
import { Decimal } from 'decimal.js';
import { wrapFetchWithPaymentFromConfig, decodePaymentResponseHeader } from '@x402/fetch';
import { ExactEvmScheme } from '@x402/evm';
import { privateKeyToAccount } from 'viem/accounts';
import type { Logger } from 'pino';

/** Base Sepolia, as x402 names it. */
export const BASE_SEPOLIA = 'eip155:84532';
/** Circle test USDC on Base Sepolia. */
export const BASE_SEPOLIA_USDC = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';
export const PRICE_INTENT = 'CRYPTO_PRICE_USD';

export type TelegraphMode = 'off' | 'record' | 'enforce';

export interface TelegraphSettings {
  mode: TelegraphMode;
  nodeUrl: string;
  privateKey: `0x${string}` | null;
  /** Largest gap allowed between Telegraph's price and Strike's mid, in basis points. */
  maxDeviationBps: number;
  /** Most one payment may cost, in micro-USDC (10000 = $0.01). */
  maxPaymentMicroUsdc: number;
  /** Most Argus may spend on Telegraph per UTC day, in micro-USDC. */
  dailyLimitMicroUsdc: number;
  timeoutMs: number;
  /** Where each purchase is appended as one JSON line, for evidence. */
  logFile: string | null;
}

/** One paid Telegraph lookup and how it compared with the venue. */
export interface TelegraphCheck {
  intent: string;
  params: Record<string, unknown>;
  status: 'pass' | 'blocked' | 'unavailable';
  /** Why the check blocked or could not run; null on a pass. */
  reason: string | null;
  checkedAt: number;
  network: string;
  telegraphPrice: string | null;
  venueMid: string;
  deviationBps: string | null;
  maxDeviationBps: number;
  costUsd: number | null;
  minerId: string | number | null;
  minerName: string | null;
  signalHash: string | null;
  receiptHash: string | null;
  /** Settlement transaction from PAYMENT-RESPONSE (may be shared by several payments). */
  txHash: string | null;
  /** The decoded X-TELEGRAPH-RECEIPT, as Telegraph returned it. */
  receipt: Record<string, unknown> | null;
  durationMs: number;
}

export interface PriceCheck {
  readonly mode: TelegraphMode;
  check(symbol: string, venueMid: Decimal): Promise<TelegraphCheck>;
}

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

// CRYPTO_PRICE_USD's schema names its only response field `price_usd` (see schemas.json). The other keys stay
// as a fallback until a paid answer confirms where the node puts it inside `result`.
const PRICE_KEYS = ['price_usd', 'priceUsd', 'usd', 'price', 'value', 'last', 'close'];

/** Finds the USD price in an Intent result: a number, or the first price-like field, searched depth first. */
export function extractPrice(result: unknown, depth = 0): Decimal | null {
  if (depth > 4 || result === null || result === undefined) return null;
  const asDecimal = (v: unknown): Decimal | null => {
    if (typeof v === 'number' && Number.isFinite(v) && v > 0) return new Decimal(v);
    if (typeof v === 'string' && /^\d+(\.\d+)?$/.test(v.trim()) && Number(v) > 0) return new Decimal(v.trim());
    return null;
  };
  const direct = asDecimal(result);
  if (direct) return direct;
  if (Array.isArray(result)) {
    for (const item of result) {
      const p = extractPrice(item, depth + 1);
      if (p) return p;
    }
    return null;
  }
  if (typeof result === 'object') {
    const obj = result as Record<string, unknown>;
    for (const k of PRICE_KEYS) {
      const p = asDecimal(obj[k]);
      if (p) return p;
    }
    for (const [k, v] of Object.entries(obj)) {
      if (/price|usd/i.test(k)) {
        const p = asDecimal(v) ?? extractPrice(v, depth + 1);
        if (p) return p;
      }
    }
    for (const v of Object.values(obj)) {
      if (v && typeof v === 'object') {
        const p = extractPrice(v, depth + 1);
        if (p) return p;
      }
    }
  }
  return null;
}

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

/** "BTC-USD" -> "BTC". */
export const baseAsset = (symbol: string) => symbol.split(/[-/_]/)[0]!.toUpperCase();

/**
 * Buys a ranked USD price from Telegraph with an x402 payment on Base Sepolia and
 * compares it with the venue's mid before Argus places any order.
 */
export class TelegraphPriceCheck implements PriceCheck {
  private readonly paidFetch: FetchLike;
  private spentDay = -1;
  private spentMicro = 0;

  constructor(
    private readonly settings: TelegraphSettings,
    private readonly logger: Logger,
    opts: { fetch?: FetchLike; now?: () => number } = {},
  ) {
    this.now = opts.now ?? Date.now;
    if (opts.fetch) {
      this.paidFetch = opts.fetch;
    } else {
      if (!settings.privateKey) throw new Error('TELEGRAPH_PRIVATE_KEY is required when TELEGRAPH_MODE is not "off"');
      const account = privateKeyToAccount(settings.privateKey);
      this.paidFetch = wrapFetchWithPaymentFromConfig(fetch, {
        schemes: [{ network: BASE_SEPOLIA, client: new ExactEvmScheme(account) }],
        // Test USDC is not a built-in asset, so it is allowed here, capped per payment.
        spendControls: {
          allowedAssets: [{ network: BASE_SEPOLIA, asset: BASE_SEPOLIA_USDC, maxAmountPerPayment: String(settings.maxPaymentMicroUsdc) }],
        },
      }) as FetchLike;
      logger.info({ payer: account.address, node: settings.nodeUrl, mode: settings.mode }, 'telegraph price check ready');
    }
  }

  private readonly now: () => number;

  get mode(): TelegraphMode {
    return this.settings.mode;
  }

  /** Micro-USDC spent today (UTC). */
  get spentToday(): number {
    return this.currentDay() === this.spentDay ? this.spentMicro : 0;
  }

  private currentDay(): number {
    return Math.floor(this.now() / 86_400_000);
  }

  async check(symbol: string, venueMid: Decimal): Promise<TelegraphCheck> {
    const started = this.now();
    const params = { symbol: baseAsset(symbol) };
    const base: TelegraphCheck = {
      intent: PRICE_INTENT,
      params,
      status: 'unavailable',
      reason: null,
      checkedAt: started,
      network: BASE_SEPOLIA,
      telegraphPrice: null,
      venueMid: venueMid.toString(),
      deviationBps: null,
      maxDeviationBps: this.settings.maxDeviationBps,
      costUsd: null,
      minerId: null,
      minerName: null,
      signalHash: null,
      receiptHash: null,
      txHash: null,
      receipt: null,
      durationMs: 0,
    };
    const finish = (c: TelegraphCheck): TelegraphCheck => {
      c.durationMs = this.now() - started;
      this.record(c);
      return c;
    };

    if (this.spentToday + this.settings.maxPaymentMicroUsdc > this.settings.dailyLimitMicroUsdc) {
      return finish({ ...base, reason: `Daily Telegraph spending limit reached ($${(this.settings.dailyLimitMicroUsdc / 1e6).toFixed(2)})` });
    }

    let res: Response;
    try {
      res = await this.paidFetch(`${this.settings.nodeUrl.replace(/\/$/, '')}/engine/v1/ask`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ intent: PRICE_INTENT, params, deadline_ms: Math.min(Math.max(this.settings.timeoutMs, 2000), 60_000) }),
        signal: AbortSignal.timeout(this.settings.timeoutMs + 5000),
      });
    } catch (err) {
      return finish({ ...base, reason: `Telegraph request failed: ${(err as Error).message}` });
    }

    let body: Record<string, unknown> = {};
    try {
      body = (await res.json()) as Record<string, unknown>;
    } catch {
      /* non-JSON error body */
    }
    if (!res.ok) {
      const msg = str(body.error) ?? str(body.message) ?? str((body.error as { message?: unknown } | undefined)?.message) ?? `HTTP ${res.status}`;
      return finish({ ...base, reason: `Telegraph answered ${res.status}: ${msg}` });
    }

    const receipt = decodeBase64Json(res.headers.get('x-telegraph-receipt'));
    let txHash: string | null = null;
    const payResp = res.headers.get('payment-response');
    if (payResp) {
      try {
        const decoded = decodePaymentResponseHeader(payResp) as { transaction?: unknown };
        txHash = str(decoded.transaction);
      } catch {
        /* ignore */
      }
    }
    const costUsd = typeof body.cost_usd === 'number' ? body.cost_usd : Number(body.cost_usd ?? NaN);
    const paid = Number.isFinite(costUsd) ? Math.round(costUsd * 1e6) : this.settings.maxPaymentMicroUsdc;
    if (this.currentDay() !== this.spentDay) {
      this.spentDay = this.currentDay();
      this.spentMicro = 0;
    }
    this.spentMicro += paid;

    const price = extractPrice(body.result);
    const filled: TelegraphCheck = {
      ...base,
      costUsd: Number.isFinite(costUsd) ? costUsd : null,
      minerId: (typeof body.miner_id === 'string' || typeof body.miner_id === 'number') ? body.miner_id : null,
      minerName: str(body.miner_name),
      signalHash: str(body.signal_hash),
      receiptHash: str(receipt?.receipt_hash),
      txHash: txHash ?? str(receipt?.tx_hash),
      receipt,
    };
    if (!price) {
      return finish({ ...filled, reason: 'Telegraph answered, but no USD price was found in the result' });
    }
    const deviation = price.minus(venueMid).abs().div(venueMid).mul(10_000);
    const ok = deviation.lte(this.settings.maxDeviationBps);
    return finish({
      ...filled,
      status: ok ? 'pass' : 'blocked',
      telegraphPrice: price.toString(),
      deviationBps: deviation.toDecimalPlaces(2).toString(),
      reason: ok
        ? null
        : `Strike's mid ${venueMid.toFixed(2)} is ${deviation.toFixed(1)} bps from Telegraph's ranked price ${price.toFixed(2)} (limit ${this.settings.maxDeviationBps} bps)`,
    });
  }

  private record(c: TelegraphCheck): void {
    this.logger.info({ status: c.status, price: c.telegraphPrice, mid: c.venueMid, bps: c.deviationBps, receipt: c.receiptHash, reason: c.reason }, 'telegraph check');
    if (!this.settings.logFile) return;
    try {
      fs.mkdirSync(path.dirname(this.settings.logFile), { recursive: true });
      fs.appendFileSync(this.settings.logFile, JSON.stringify(c) + '\n');
    } catch (err) {
      this.logger.warn({ err: (err as Error).message }, 'could not write telegraph log');
    }
  }
}
