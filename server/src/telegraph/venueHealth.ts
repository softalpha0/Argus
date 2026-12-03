/**
 * Venue health: before an order, Argus pays MONEY OWED's Telegraph miner (https://github.com/Jennycruzy/moneyowed,
 * registration id 6198) for API_HEALTH_CHECK_GENERAL on the exact Strike endpoint Argus depends on, the order-book
 * snapshot for the market being traded. A venue that is down stops the order in enforce mode; a degraded one is noted.
 * The partner miner being unreachable never blocks a trade on its own: one outside source isn't a reason to refuse.
 *
 * The node has no input schema for this intent, so it refuses `params` (400 no_input_schema) and takes the URL inside a
 * free-form `query` instead (found by MONEY OWED's builder on 3 Dec). Through Telegraph the miner answers with one
 * sentence ("<url> is healthy: it answered HTTP 200 in 137 ms ..."), which readHealth parses. If the paid ask fails,
 * Argus asks MONEY OWED's own public endpoint for the same check, labelled "direct": unpaid, with no receipt.
 */
import type { Logger } from 'pino';
import type { TelegraphAnswer } from './Telegraph.js';

export const VENUE_HEALTH_INTENT = 'API_HEALTH_CHECK_GENERAL';
/** Strike's API uptime over the last 24 hours, from MONEY OWED's own probes (its SLA miner; this intent has a live schema). */
export const VENUE_UPTIME_INTENT = 'SLA_COMPLIANCE_GENERAL';
export const VENUE_UPTIME_PERIOD = 'last 24 hours';
/** Every probe behind the uptime figure, public. */
export const VENUE_UPTIME_PROBES = 'https://moneyowed.vercel.app/miner/probes/strike';

export interface VenueHealthSettings {
  /** The partner miner's registration id (MONEY OWED: 6198). */
  minerId: string;
  /** Shown on receipts: "checked by <partner>". */
  partner: string;
  /** Strike's REST host for the venue Argus trades on. */
  restUrl: string;
  /** The partner's own public endpoint for the same check (`?url=`), used when Telegraph can't route the ask; null for none. */
  directUrl?: string | null;
  /** The `service` asked of the partner's SLA miner for Strike's uptime (null or unset: not asked). */
  uptimeService?: string | null;
}

/** Strike's API uptime as the partner measured it: informational, it doesn't stop an order on its own. */
export interface VenueUptime {
  intent: string;
  params: { service: string; period: string };
  uptimePct: number | null;
  targetPct: number | null;
  compliant: boolean | null;
  answer: TelegraphAnswer | null;
  costUsd: number;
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
  /** telegraph: a paid answer with a receipt. direct: from the partner's own endpoint, unpaid, no receipt. */
  via: 'telegraph' | 'direct' | null;
  answer: TelegraphAnswer | null;
  /** Strike's 24-hour uptime from the partner's probes, paid through Telegraph; null when not asked. */
  uptime?: VenueUptime | null;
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
  else if (statusCode === null && healthy === null && up === null && summary && /\bwas not checked\b/i.test(summary)) status = 'unavailable';
  else if (statusCode === null && healthy === null && up === null && summary && /\bis (healthy|degraded|down)\b/i.test(summary)) {
    // MONEY OWED's short answer through Telegraph: "<url> is healthy|degraded|down: it answered HTTP <code> in <ms> ms ...".
    const code = /HTTP (\d{3})/.exec(summary);
    const ms = /in (\d+) ms/.exec(summary);
    const said = (/\bis (healthy|degraded|down)\b/i.exec(summary)?.[1] ?? '').toLowerCase() as VenueHealthStatus;
    return { status: said, statusCode: code?.[1] ? Number(code[1]) : null, latencyMs: ms?.[1] ? Number(ms[1]) : null, summary };
  }
  else if (statusCode !== null) status = statusCode < 400 ? 'healthy' : 'degraded';
  else status = 'unavailable';
  return { status, statusCode, latencyMs, summary };
}

/** The endpoint checked: Strike's L3 order-book snapshot for this market, which Argus's own book is built from. */
export function venueUrl(restUrl: string, symbol: string): string {
  return `${restUrl.replace(/\/$/, '')}/v2/l3/snapshot?symbol=${encodeURIComponent(symbol)}`;
}

/** The free-form question the node routes to the miner (it extracts the URL from the text). */
export function venueQuery(url: string): string {
  return `Is this API healthy? ${url}`;
}

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export class VenueHealthCheck {
  constructor(
    readonly config: VenueHealthSettings,
    private readonly client: { ask(intent: string, params: Record<string, unknown>, minerId?: string | null, opts?: { query?: string }): Promise<TelegraphAnswer> },
    private readonly logger: Logger,
    private readonly now: () => number = Date.now,
    private readonly fetchFn: FetchLike = fetch,
  ) {}

  /** The same check from the partner's own public endpoint (unpaid, no receipt), or null when it gives nothing usable. */
  private async direct(url: string): Promise<ReturnType<typeof readHealth> | null> {
    if (!this.config.directUrl) return null;
    try {
      const res = await this.fetchFn(`${this.config.directUrl}?url=${encodeURIComponent(url)}`, { signal: AbortSignal.timeout(8000) });
      if (!res.ok) return null;
      const h = readHealth(await res.json());
      return h.status === 'unavailable' ? null : h;
    } catch (err) {
      this.logger.warn({ err: (err as Error).message }, 'direct venue health check failed');
      return null;
    }
  }

  private fromDirect(base: Omit<VenueHealth, 'status' | 'reason' | 'statusCode' | 'latencyMs' | 'via' | 'answer' | 'totalCostUsd'>, h: ReturnType<typeof readHealth>, answer: TelegraphAnswer | null, why: string): VenueHealth {
    const where = `Strike's order-book API${h.statusCode !== null ? ` (HTTP ${h.statusCode}${h.latencyMs !== null ? ` in ${h.latencyMs} ms` : ''})` : ''}`;
    const reason = `Venue health checked by ${this.config.partner}, directly (${why}; unpaid, no receipt): ${where} is ${h.status}${h.status !== 'healthy' && h.summary ? `: ${h.summary}` : ''}`;
    return { ...base, status: h.status, reason, statusCode: h.statusCode, latencyMs: h.latencyMs, via: 'direct', answer, totalCostUsd: 0 };
  }

  /** Asks the partner's SLA miner for Strike's API uptime over the last 24 hours; never throws. */
  private async uptime(): Promise<VenueUptime | null> {
    const service = this.config.uptimeService;
    if (!service) return null;
    const params = { service, period: VENUE_UPTIME_PERIOD };
    let answer: TelegraphAnswer | null = null;
    try {
      answer = await this.client.ask(VENUE_UPTIME_INTENT, params, this.config.minerId);
    } catch (err) {
      this.logger.warn({ err: (err as Error).message }, 'venue uptime ask failed');
      return { intent: VENUE_UPTIME_INTENT, params, uptimePct: null, targetPct: null, compliant: null, answer: null, costUsd: 0 };
    }
    const r = answer.ok ? answer.result : null;
    return {
      intent: VENUE_UPTIME_INTENT,
      params,
      uptimePct: num(find(r, ['uptime_pct'])),
      targetPct: num(find(r, ['sla_target_pct'])),
      compliant: bool(find(r, ['compliant'])),
      answer,
      costUsd: answer.ok ? (answer.costUsd ?? 0) : 0,
    };
  }

  async check(symbol: string): Promise<VenueHealth> {
    const [health, uptime] = await Promise.all([this.health(symbol), this.uptime()]);
    if (!uptime) return health;
    const note =
      uptime.uptimePct !== null
        ? `; Strike's API uptime over the last 24 hours: ${uptime.uptimePct}% (${this.config.partner}'s once-a-minute probes${uptime.targetPct !== null ? `, reference target ${uptime.targetPct}%` : ''})`
        : '';
    return { ...health, reason: health.reason + note, uptime, totalCostUsd: health.totalCostUsd + uptime.costUsd };
  }

  private async health(symbol: string): Promise<VenueHealth> {
    const url = venueUrl(this.config.restUrl, symbol);
    const base = { intent: VENUE_HEALTH_INTENT, params: { url }, partner: this.config.partner, minerId: this.config.minerId, checkedAt: this.now() };
    let answer: TelegraphAnswer | null = null;
    try {
      answer = await this.client.ask(VENUE_HEALTH_INTENT, { url }, this.config.minerId, { query: venueQuery(url) });
    } catch (err) {
      this.logger.warn({ err: (err as Error).message }, 'venue health check failed');
      const d = await this.direct(url);
      if (d) return this.fromDirect(base, d, null, `the Telegraph ask didn't run: ${(err as Error).message}`);
      return { ...base, via: null, status: 'unavailable', reason: `Venue health check by ${this.config.partner} didn't run (${(err as Error).message}); going ahead on the other checks`, statusCode: null, latencyMs: null, answer: null, totalCostUsd: 0 };
    }
    const cost = answer.ok ? (answer.costUsd ?? 0) : 0;
    if (!answer.ok) {
      const d = await this.direct(url);
      if (d) return this.fromDirect(base, d, answer, `Telegraph couldn't route the ask: ${answer.error ?? `HTTP ${answer.httpStatus}`}`);
      return { ...base, via: null, status: 'unavailable', reason: `${this.config.partner}'s miner didn't answer the venue health check (${answer.error ?? `HTTP ${answer.httpStatus}`}); going ahead on the other checks`, statusCode: null, latencyMs: null, answer, totalCostUsd: cost };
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
    return { ...base, status: h.status, reason, statusCode: h.statusCode, latencyMs: h.latencyMs, via: 'telegraph', answer, totalCostUsd: cost };
  }
}
