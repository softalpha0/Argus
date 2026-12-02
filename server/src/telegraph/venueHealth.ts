/**
 * Venue health: before an order, Argus pays MONEY OWED's Telegraph miner (https://github.com/Jennycruzy/moneyowed,
 * registration id 6198) for API_HEALTH_CHECK_GENERAL on the exact Strike endpoint Argus depends on, the order-book
 * snapshot for the market being traded. A venue that is down stops the order in enforce mode; a degraded one is noted.
 * The partner miner being unreachable never blocks a trade on its own: one outside source isn't a reason to refuse.
 */
import type { Logger } from 'pino';
import type { TelegraphAnswer } from './Telegraph.js';

export const VENUE_HEALTH_INTENT = 'API_HEALTH_CHECK_GENERAL';

export interface VenueHealthSettings {
  /** The partner miner's registration id (MONEY OWED: 6198). */
  minerId: string;
  /** Shown on receipts: "checked by <partner>". */
  partner: string;
  /** Strike's REST host for the venue Argus trades on. */
  restUrl: string;
}

/** healthy: 2xx, fast, valid JSON. degraded: answering but not healthy. down: not answering or 5xx. unavailable: no usable answer. */
export type VenueHealthStatus = 'healthy' | 'degraded' | 'down' | 'unavailable';

export interface VenueHealth {
  intent: string;
  params: { url: string };
  status: VenueHealthStatus;
  /** Plain-language reason, as it goes on the receipt. */
  reason: string;
  statusCode: number | null;
  latencyMs: number | null;
  partner: string;
  minerId: string;
  answer: TelegraphAnswer | null;
  checkedAt: number;
  totalCostUsd: number;
}

/** Finds the first of `keys` anywhere in a nested object (the node may wrap or reshape the miner's response). */
function find(obj: unknown, keys: string[], depth = 4): unknown {
  if (!obj || typeof obj !== 'object' || depth < 0) return undefined;
  const o = obj as Record<string, unknown>;
  for (const k of keys) if (o[k] !== undefined && o[k] !== null && typeof o[k] !== 'object') return o[k];
  for (const v of Object.values(o)) {
    const hit = find(v, keys, depth - 1);
    if (hit !== undefined) return hit;
  }
  return undefined;
}

const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v)) ? Number(v) : null);
const bool = (v: unknown) => (typeof v === 'boolean' ? v : v === 'true' ? true : v === 'false' ? false : null);

/** Reads an API health answer, whatever shape the node returned it in. */
export function readHealth(result: unknown): { status: VenueHealthStatus; statusCode: number | null; latencyMs: number | null; summary: string | null } {
  const statusCode = num(find(result, ['status_code', 'statusCode', 'http_status']));
  const latencyMs = num(find(result, ['latency_ms', 'latencyMs', 'response_time_ms']));
  const healthy = bool(find(result, ['healthy', 'is_healthy']));
  const up = bool(find(result, ['is_up', 'up', 'reachable']));
  const word = find(result, ['result', 'health', 'state']);
  const summaryRaw = find(result, ['summary', 'answer', 'explanation']);
  const summary = typeof summaryRaw === 'string' ? summaryRaw : null;
  const w = typeof word === 'string' ? word.toLowerCase() : '';
  let status: VenueHealthStatus;
  if (up === false || (statusCode !== null && statusCode >= 500) || w === 'down') status = 'down';
  else if (healthy === true || w === 'healthy') status = 'healthy';
  else if (healthy === false || w === 'degraded') status = 'degraded';
  else if (statusCode !== null) status = statusCode < 400 ? 'healthy' : 'degraded';
  else status = 'unavailable';
  return { status, statusCode, latencyMs, summary };
}

/** The endpoint checked: Strike's L3 order-book snapshot for this market, which Argus's own book is built from. */
export function venueUrl(restUrl: string, symbol: string): string {
  return `${restUrl.replace(/\/$/, '')}/v2/l3/snapshot?symbol=${encodeURIComponent(symbol)}`;
}

export class VenueHealthCheck {
  constructor(
    readonly config: VenueHealthSettings,
    private readonly client: { ask(intent: string, params: Record<string, unknown>, minerId?: string | null): Promise<TelegraphAnswer> },
    private readonly logger: Logger,
    private readonly now: () => number = Date.now,
  ) {}

  async check(symbol: string): Promise<VenueHealth> {
    const url = venueUrl(this.config.restUrl, symbol);
    const base = { intent: VENUE_HEALTH_INTENT, params: { url }, partner: this.config.partner, minerId: this.config.minerId, checkedAt: this.now() };
    let answer: TelegraphAnswer | null = null;
    try {
      answer = await this.client.ask(VENUE_HEALTH_INTENT, { url }, this.config.minerId);
    } catch (err) {
      this.logger.warn({ err: (err as Error).message }, 'venue health check failed');
      return { ...base, status: 'unavailable', reason: `Venue health check by ${this.config.partner} didn't run (${(err as Error).message}); going ahead on the other checks`, statusCode: null, latencyMs: null, answer: null, totalCostUsd: 0 };
    }
    const cost = answer.ok ? (answer.costUsd ?? 0) : 0;
    if (!answer.ok) {
      return { ...base, status: 'unavailable', reason: `${this.config.partner}'s miner didn't answer the venue health check (${answer.error ?? `HTTP ${answer.httpStatus}`}); going ahead on the other checks`, statusCode: null, latencyMs: null, answer, totalCostUsd: cost };
    }
    const h = readHealth(answer.result);
    const where = `Strike's order-book API${h.statusCode !== null ? ` (HTTP ${h.statusCode}${h.latencyMs !== null ? ` in ${h.latencyMs} ms` : ''})` : ''}`;
    const reason =
      h.status === 'healthy'
        ? `Venue health checked by ${this.config.partner}: ${where} is healthy`
        : h.status === 'down'
          ? `Venue health checked by ${this.config.partner}: ${where} is down${h.summary ? `: ${h.summary}` : ''}`
          : h.status === 'degraded'
            ? `Venue health checked by ${this.config.partner}: ${where} is degraded${h.summary ? `: ${h.summary}` : ''}`
            : `${this.config.partner}'s venue health answer couldn't be read; going ahead on the other checks`;
    this.logger.info({ status: h.status, statusCode: h.statusCode, latencyMs: h.latencyMs, signal: answer.signalHash }, 'venue health');
    return { ...base, status: h.status, reason, statusCode: h.statusCode, latencyMs: h.latencyMs, answer, totalCostUsd: cost };
  }
}
