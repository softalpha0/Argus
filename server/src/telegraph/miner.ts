import { timingSafeEqual } from 'node:crypto';
import { Decimal } from 'decimal.js';
import type { FastifyInstance } from 'fastify';
import type { Logger } from 'pino';
import type { DocStore } from '../db/DocStore.js';

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/** The assets CRYPTO_PRICE_USD is scored on, all of which Strike lists as USD perpetuals. */
export const MINER_SYMBOLS = ['BTC', 'ETH', 'SOL', 'XRP', 'BNB'] as const;

const NAMES: Record<string, string> = { BITCOIN: 'BTC', XBT: 'BTC', ETHEREUM: 'ETH', ETHER: 'ETH', SOLANA: 'SOL', RIPPLE: 'XRP', BINANCECOIN: 'BNB' };

/** "btc", "BTC-USD", "BTC/USDT", "bitcoin" -> "BTC"; null when Argus doesn't price it. */
export function normalizeSymbol(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  let s = raw.trim().toUpperCase().replace(/\s+/g, '');
  s = s.replace(/[-/_]?(USD|USDT|USDC)$/, '');
  s = NAMES[s] ?? s;
  return (MINER_SYMBOLS as readonly string[]).includes(s) ? s : null;
}

/** The top of one Strike book, from Argus's live L3 book or a REST snapshot. */
export interface BookTop {
  bestBid: Decimal | null;
  bestAsk: Decimal | null;
  /** ms since epoch of the data. */
  at: number;
  source: 'live-l3' | 'snapshot';
  /** The live book is in sequence (no resync pending). */
  inSequence: boolean;
}

export interface MinerAnswer {
  price_usd: number;
  symbol: string;
  pair: string;
  venue: 'strike';
  market: 'perpetual';
  network: 'mainnet';
  best_bid: number;
  best_ask: number;
  spread_bps: number;
  as_of: string;
  source: string;
  confidence: number;
  explanation: string;
}

/** Price = mid of the best bid and ask. Confidence drops for a stale, resyncing or wide book. */
export function answerFromTop(symbol: string, top: BookTop, now: number): { ok: true; body: MinerAnswer } | { ok: false; status: number; error: string } {
  const pair = `${symbol}-USD`;
  if (!top.bestBid || !top.bestAsk || top.bestBid.lte(0) || top.bestAsk.lte(0)) {
    return { ok: false, status: 503, error: `Strike's ${pair} book is one-sided right now, so there is no mid price to report` };
  }
  if (top.bestAsk.lt(top.bestBid)) return { ok: false, status: 503, error: `Strike's ${pair} book is crossed right now; not reporting a price` };
  const ageSec = Math.max(0, (now - top.at) / 1000);
  if (ageSec > 120) return { ok: false, status: 503, error: `Strike's ${pair} book data is ${ageSec.toFixed(0)} s old; not reporting a stale price` };
  const mid = top.bestBid.plus(top.bestAsk).div(2);
  const spreadBps = top.bestAsk.minus(top.bestBid).div(mid).mul(10_000);
  let confidence = top.source === 'live-l3' && top.inSequence ? 1 : 0.95;
  if (!top.inSequence) confidence = Math.min(confidence, 0.6);
  if (ageSec > 15) confidence = Math.min(confidence, 0.8);
  if (spreadBps.gt(20)) confidence = Math.min(confidence, 0.7);
  const dp = Math.max(2, (top.bestBid.decimalPlaces() ?? 0) + 1);
  const price = mid.toDecimalPlaces(dp);
  const where = top.source === 'live-l3' ? "Argus's live, in-sequence L3 order book" : 'an L3 order book snapshot';
  return {
    ok: true,
    body: {
      price_usd: price.toNumber(),
      symbol,
      pair,
      venue: 'strike',
      market: 'perpetual',
      network: 'mainnet',
      best_bid: top.bestBid.toNumber(),
      best_ask: top.bestAsk.toNumber(),
      spread_bps: Number(spreadBps.toFixed(2)),
      as_of: new Date(top.at).toISOString(),
      source: top.source,
      confidence,
      explanation: `${symbol} is $${price.toString()}: the mid of the best bid $${top.bestBid.toString()} and best ask $${top.bestAsk.toString()} on Strike Finance's ${pair} perpetual (mainnet), read from ${where}, spread ${spreadBps.toFixed(2)} bps, as of ${new Date(top.at).toISOString()}.`,
    },
  };
}

export interface LiveBook {
  /** Base asset of the market Argus follows live, e.g. "BTC". */
  symbol: string;
  bestBid(): Decimal | null;
  bestAsk(): Decimal | null;
  isLive(): boolean;
}

/**
 * Argus as a Telegraph miner for CRYPTO_PRICE_USD: the live USD price of BTC, ETH, SOL, XRP and BNB from Strike
 * Finance's mainnet order books. BTC comes from Argus's own live L3 book when it follows mainnet; the others (and BTC
 * on a testnet deployment) from Strike's public L3 snapshot, cached for a moment.
 */
export class StrikePriceMiner {
  private readonly fetchFn: FetchLike;
  private readonly now: () => number;
  private cache = new Map<string, { at: number; top: BookTop }>();

  constructor(
    private readonly opts: { restUrl: string; liveBook?: LiveBook | null; fetch?: FetchLike; now?: () => number; cacheMs?: number },
  ) {
    this.fetchFn = opts.fetch ?? fetch;
    this.now = opts.now ?? Date.now;
  }

  private async snapshot(symbol: string): Promise<BookTop> {
    const hit = this.cache.get(symbol);
    if (hit && this.now() - hit.at < (this.opts.cacheMs ?? 1500)) return hit.top;
    const res = await this.fetchFn(`${this.opts.restUrl.replace(/\/$/, '')}/v2/l3/snapshot?symbol=${symbol}-USD`, { signal: AbortSignal.timeout(5000) });
    if (!res.ok) throw new Error(`Strike answered ${res.status} for ${symbol}-USD`);
    const body = (await res.json()) as { timestamp?: number; bids?: { price: string }[]; asks?: { price: string }[] };
    const px = (l?: { price: string }) => (l?.price ? new Decimal(l.price) : null);
    const ts = typeof body.timestamp === 'number' ? (body.timestamp > 1e14 ? body.timestamp / 1000 : body.timestamp) : this.now();
    const top: BookTop = { bestBid: px(body.bids?.[0]), bestAsk: px(body.asks?.[0]), at: Math.min(ts, this.now()), source: 'snapshot', inSequence: true };
    this.cache.set(symbol, { at: this.now(), top });
    return top;
  }

  async quote(raw: unknown): Promise<{ status: number; body: MinerAnswer | { error: string } }> {
    const symbol = normalizeSymbol(raw);
    if (!symbol) {
      return { status: 400, body: { error: `Argus prices ${MINER_SYMBOLS.join(', ')} from Strike Finance's order books; "${String(raw ?? '')}" is not one of them` } };
    }
    const live = this.opts.liveBook;
    let top: BookTop;
    try {
      top =
        live && live.symbol === symbol && live.isLive()
          ? { bestBid: live.bestBid(), bestAsk: live.bestAsk(), at: this.now(), source: 'live-l3', inSequence: true }
          : await this.snapshot(symbol);
    } catch (err) {
      return { status: 503, body: { error: `Could not read Strike's ${symbol}-USD book: ${(err as Error).message}` } };
    }
    const a = answerFromTop(symbol, top, this.now());
    return a.ok ? { status: 200, body: a.body } : { status: a.status, body: { error: a.error } };
  }
}

/** Requests the miner served, kept in the DocStore so the proof page shows them across restarts. */
export class MinerStats {
  private stats = { served: 0, failed: 0, bySymbol: {} as Record<string, number>, lastAt: null as number | null };

  constructor(
    private readonly db: DocStore,
    private readonly collection: string,
    private readonly logger: Logger,
  ) {}

  async init(): Promise<void> {
    const docs = await this.db.loadAll<typeof this.stats>(this.collection);
    const s = docs.get('stats');
    if (s) this.stats = { ...this.stats, ...s };
  }

  note(symbol: string | null, ok: boolean, at: number): void {
    if (ok) {
      this.stats.served++;
      if (symbol) this.stats.bySymbol[symbol] = (this.stats.bySymbol[symbol] ?? 0) + 1;
    } else this.stats.failed++;
    this.stats.lastAt = at;
    void this.db.put(this.collection, 'stats', this.stats).catch((err: Error) => this.logger.error({ err: err.message }, 'failed to save miner stats'));
  }

  snapshot() {
    return { servedRequests: this.stats.served, failedRequests: this.stats.failed, bySymbol: { ...this.stats.bySymbol }, lastServedAt: this.stats.lastAt };
  }
}

export const sameKey = (a: string, b: string) => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

/** A small per-caller token bucket: `rate` requests a second, bursts up to twice that. */
export function makeRateLimiter(rate: number, now: () => number = Date.now): (who: string) => boolean {
  const buckets = new Map<string, { tokens: number; at: number }>();
  return (who: string) => {
    const t = now();
    const b = buckets.get(who) ?? { tokens: rate * 2, at: t };
    b.tokens = Math.min(rate * 2, b.tokens + ((t - b.at) / 1000) * rate);
    b.at = t;
    if (buckets.size > 5000) buckets.clear();
    buckets.set(who, b);
    if (b.tokens < 1) return false;
    b.tokens -= 1;
    return true;
  };
}

/**
 * GET /telegraph/miner/price?symbol=BTC (the endpoint Telegraph calls, with X-API-Key), GET /telegraph/miner/health,
 * and GET /telegraph/miner.yaml (the registered YAML). A small per-caller rate limit protects the server.
 */
export function registerMiner(
  app: FastifyInstance,
  miner: StrikePriceMiner,
  opts: { apiKey: string | null; yaml: string | null; stats?: MinerStats | null; logger: Logger; ratePerSec?: number; now?: () => number },
): void {
  const now = opts.now ?? Date.now;
  const allow = makeRateLimiter(opts.ratePerSec ?? 10, now);

  app.get<{ Querystring: { symbol?: string } }>('/telegraph/miner/price', async (req, reply) => {
    if (opts.apiKey) {
      const got = req.headers['x-api-key'];
      if (typeof got !== 'string' || !sameKey(got, opts.apiKey)) return reply.code(401).send({ error: 'Missing or wrong X-API-Key' });
    }
    if (!allow(req.ip)) return reply.code(429).send({ error: 'Too many requests; slow down' });
    const r = await miner.quote(req.query.symbol);
    opts.stats?.note(r.status === 200 ? (r.body as MinerAnswer).symbol : null, r.status === 200, now());
    opts.logger.info({ symbol: req.query.symbol, status: r.status, price: (r.body as MinerAnswer).price_usd }, 'telegraph miner request');
    return reply.code(r.status).send(r.body);
  });

  app.get('/telegraph/miner/health', async () => ({ ok: true, intent: 'CRYPTO_PRICE_USD', symbols: MINER_SYMBOLS, venue: 'Strike Finance mainnet', auth: opts.apiKey ? 'X-API-Key' : 'none' }));

  app.get('/telegraph/miner.yaml', async (_req, reply) => {
    if (!opts.yaml) return reply.code(404).send({ error: 'No miner YAML on this deployment' });
    return reply.type('text/yaml; charset=utf-8').send(opts.yaml);
  });
}
