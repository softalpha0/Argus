import type { FastifyInstance } from 'fastify';
import type { Logger } from 'pino';
import { makeRateLimiter } from './miner.js';

/**
 * Argus ASX share price miner (STOCK_PRICE_ASX_EQUITY): the last traded price of an ASX code in
 * Australian dollars, from the ASX's own quote service (the one behind asx.com.au). If that is
 * down, Yahoo Finance's quote for CODE.AX is used instead and the answer says so. An unknown
 * code is refused, never guessed.
 */
export const ASX_PRICE_INTENT = 'STOCK_PRICE_ASX_EQUITY';

const ASX_API = 'https://asx.api.markitdigital.com/asx-research/1.0';
const YAHOO = 'https://query1.finance.yahoo.com/v8/finance/chart';
const UA = 'Mozilla/5.0 (compatible; ArgusMiner/1.0)';

export interface AsxPriceAnswer {
  ticker: string;
  company: string | null;
  price_aud: number;
  currency: 'AUD';
  price_source: 'asx' | 'yahoo';
  bid_aud: number | null;
  ask_aud: number | null;
  change_pct: number | null;
  as_of: string;
  answer: string;
  confidence: number;
  explanation: string;
  source_url: string;
}

type Fetch = typeof fetch;

/** "BHP", "bhp", "ASX:BHP", "BHP.AX", " BHP.ax " → "BHP"; anything else → null. */
export function asxCode(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const s = raw
    .trim()
    .toUpperCase()
    .replace(/^ASX\s*:\s*/, '')
    .replace(/\.AX$/, '')
    .replace(/\s+/g, '');
  return /^[A-Z0-9]{2,6}$/.test(s) ? s : null;
}

const round = (x: number, dp: number) => Math.round(x * 10 ** dp) / 10 ** dp;

export class AsxPriceMiner {
  private readonly fetchFn: Fetch;
  private readonly now: () => number;
  private readonly timeoutMs: number;

  constructor(opts: { fetchFn?: Fetch; now?: () => number; timeoutMs?: number } = {}) {
    this.fetchFn = opts.fetchFn ?? fetch;
    this.now = opts.now ?? Date.now;
    this.timeoutMs = opts.timeoutMs ?? 8000;
  }

  private async json(url: string): Promise<{ status: number; body: unknown }> {
    const r = await this.fetchFn(url, { headers: { 'user-agent': UA, accept: 'application/json' }, signal: AbortSignal.timeout(this.timeoutMs) });
    let body: unknown = null;
    try {
      body = await r.json();
    } catch {
      /* not JSON */
    }
    return { status: r.status, body };
  }

  async quote(raw: unknown): Promise<{ status: number; body: AsxPriceAnswer | { error: string } }> {
    const ticker = asxCode(raw);
    if (!ticker) return { status: 400, body: { error: 'ticker must be an ASX code such as BHP (ASX:BHP and BHP.AX also work)' } };
    const asOf = new Date(this.now()).toISOString();

    let asxStatus = 0;
    try {
      const r = await this.json(`${ASX_API}/companies/${ticker}/header`);
      asxStatus = r.status;
      const d = (r.body as { data?: { displayName?: string; priceLast?: number; priceBid?: number; priceAsk?: number; priceChangePercent?: number } })?.data;
      if (r.status === 200 && d && typeof d.priceLast === 'number' && d.priceLast > 0) {
        const price = round(d.priceLast, 4);
        const company = d.displayName ?? null;
        return {
          status: 200,
          body: {
            ticker,
            company,
            price_aud: price,
            currency: 'AUD',
            price_source: 'asx',
            bid_aud: typeof d.priceBid === 'number' && d.priceBid > 0 ? round(d.priceBid, 4) : null,
            ask_aud: typeof d.priceAsk === 'number' && d.priceAsk > 0 ? round(d.priceAsk, 4) : null,
            change_pct: typeof d.priceChangePercent === 'number' ? round(d.priceChangePercent, 2) : null,
            as_of: asOf,
            answer: `${company ?? ticker} (ASX: ${ticker}) last traded at A$${price}.`,
            confidence: 1,
            explanation: `Last traded price for ${ticker} from the ASX's own quote service (asx.com.au), delayed about 20 minutes.`,
            source_url: `https://www.asx.com.au/markets/company/${ticker.toLowerCase()}`,
          },
        };
      }
      if (r.status === 400 || r.status === 404) return { status: 404, body: { error: `${ticker} is not an ASX code (not found on asx.com.au)` } };
    } catch {
      /* fall through to Yahoo */
    }

    try {
      const r = await this.json(`${YAHOO}/${ticker}.AX?range=1d&interval=1d`);
      const meta = (r.body as { chart?: { result?: { meta?: { regularMarketPrice?: number; currency?: string; longName?: string; shortName?: string } }[] } })?.chart?.result?.[0]?.meta;
      if (r.status === 200 && meta && meta.currency === 'AUD' && typeof meta.regularMarketPrice === 'number' && meta.regularMarketPrice > 0) {
        const price = round(meta.regularMarketPrice, 4);
        const company = meta.longName ?? meta.shortName ?? null;
        return {
          status: 200,
          body: {
            ticker,
            company,
            price_aud: price,
            currency: 'AUD',
            price_source: 'yahoo',
            bid_aud: null,
            ask_aud: null,
            change_pct: null,
            as_of: asOf,
            answer: `${company ?? ticker} (ASX: ${ticker}) last traded at A$${price}.`,
            confidence: 0.9,
            explanation: `The ASX quote service was unavailable (HTTP ${asxStatus || 'error'}), so this is Yahoo Finance's quote for ${ticker}.AX, delayed about 20 minutes.`,
            source_url: `https://finance.yahoo.com/quote/${ticker}.AX`,
          },
        };
      }
      if (r.status === 404) return { status: 404, body: { error: `${ticker} is not an ASX code (no quote on asx.com.au or Yahoo Finance)` } };
    } catch {
      /* both down */
    }
    return { status: 503, body: { error: `No ASX price for ${ticker} right now: the ASX and Yahoo Finance quotes are both unavailable` } };
  }
}

export function registerAsxPriceMiner(
  app: FastifyInstance,
  miner: AsxPriceMiner,
  opts: { yaml: string | null; logger: Logger; ratePerSec?: number; now?: () => number },
): void {
  const allow = makeRateLimiter(opts.ratePerSec ?? 5, opts.now ?? Date.now);

  const handle = async (ticker: unknown, ip: string, reply: import('fastify').FastifyReply) => {
    if (!allow(ip)) return reply.code(429).send({ error: 'Too many requests; slow down' });
    const r = await miner.quote(ticker);
    const ok = r.status === 200;
    opts.logger.info(
      { ticker, status: r.status, price_aud: ok ? (r.body as AsxPriceAnswer).price_aud : undefined, source: ok ? (r.body as AsxPriceAnswer).price_source : undefined },
      'telegraph asx price request',
    );
    return reply.code(r.status).send(r.body);
  };

  app.get<{ Querystring: { ticker?: string } }>('/telegraph/miner/asx-price', async (req, reply) => handle(req.query.ticker, req.ip, reply));
  app.post<{ Body: { ticker?: string } | null }>('/telegraph/miner/asx-price', async (req, reply) => handle(req.body?.ticker, req.ip, reply));

  app.get('/telegraph/miner/asx-price/health', async () => ({ ok: true, intent: ASX_PRICE_INTENT, exchange: 'ASX', auth: 'none' }));

  app.get('/telegraph/miner-asx-price.yaml', async (_req, reply) => {
    if (!opts.yaml) return reply.code(404).send({ error: 'No ASX price miner YAML on this deployment' });
    return reply.type('text/yaml; charset=utf-8').send(opts.yaml);
  });
}
