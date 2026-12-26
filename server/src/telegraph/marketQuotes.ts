import type { FastifyInstance, FastifyReply } from 'fastify';
import type { Logger } from 'pino';
import fs from 'node:fs';
import path from 'node:path';
import { makeRateLimiter } from './miner.js';

/**
 * Argus market quote miners: exact-answer Telegraph intents served from public quotes.
 *   STOCK_PRICE_US_EQUITY       GET /telegraph/miner/us-stock-price?ticker=AAPL        -> price_usd
 *   FX_NOW_EUR / _CAD / _SEK    GET /telegraph/miner/fx-rate?currency=EUR              -> rate (EUR per USD)
 *   CURRENCY_EXCHANGE_CONVERT   GET /telegraph/miner/convert?from_currency=USD&to_currency=EUR&amount=100 -> converted_amount
 * Prices come from Yahoo Finance (query1, then query2). Currency rates fall back to
 * open.er-api.com (daily reference rates) and say so. Unknown symbols are refused, never guessed.
 */

const YAHOO_HOSTS = ['https://query1.finance.yahoo.com', 'https://query2.finance.yahoo.com'];
const ER_API = 'https://open.er-api.com/v6/latest/USD';
const UA = 'Mozilla/5.0 (compatible; ArgusMiner/1.0)';

type Fetch = typeof fetch;
type Result<T> = { status: number; body: T | { error: string } };

interface YMeta {
  regularMarketPrice?: number;
  currency?: string;
  symbol?: string;
  longName?: string;
  shortName?: string;
  instrumentType?: string;
  fullExchangeName?: string;
  regularMarketTime?: number;
}

export interface UsPriceAnswer {
  ticker: string;
  company: string | null;
  exchange: string | null;
  price_usd: number;
  currency: 'USD';
  market_time: string | null;
  as_of: string;
  answer: string;
  confidence: number;
  explanation: string;
  source_url: string;
}

export interface FxAnswer {
  base: 'USD';
  currency: string;
  rate: number;
  inverse: number;
  source: 'yahoo' | 'er-api';
  as_of: string;
  answer: string;
  confidence: number;
  explanation: string;
  source_url: string;
}

export interface ConvertAnswer {
  from_currency: string;
  to_currency: string;
  amount: number;
  converted_amount: number;
  rate: number;
  source: 'yahoo' | 'er-api';
  as_of: string;
  answer: string;
  confidence: number;
  explanation: string;
}

const round = (x: number, dp: number) => Math.round(x * 10 ** dp) / 10 ** dp;
/** Keep about 6 significant figures whatever the size (JPY rates and EUR rates alike). */
const sig = (x: number) => (x === 0 ? 0 : round(x, Math.max(2, 5 - Math.floor(Math.log10(Math.abs(x))))));

export function usTicker(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const s = raw
    .trim()
    .toUpperCase()
    .replace(/^(NASDAQ|NYSE|NYSEARCA|AMEX)\s*:\s*/, '')
    .replace(/\./g, '-'); // BRK.B -> BRK-B, as Yahoo spells it
  return /^[A-Z][A-Z0-9-]{0,9}$/.test(s) ? s : null;
}

export function currencyCode(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const s = raw.trim().toUpperCase();
  return /^[A-Z]{3}$/.test(s) ? s : null;
}

export class MarketQuotes {
  private readonly fetchFn: Fetch;
  private readonly now: () => number;
  private readonly timeoutMs: number;
  private er: { at: number; rates: Record<string, number> } | null = null;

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

  /** Yahoo chart meta for a symbol: 'notfound' when Yahoo says it doesn't exist, null when unreachable. */
  private async yahoo(symbol: string): Promise<YMeta | 'notfound' | null> {
    for (const host of YAHOO_HOSTS) {
      try {
        const r = await this.json(`${host}/v8/finance/chart/${encodeURIComponent(symbol)}?range=1d&interval=1d`);
        const meta = (r.body as { chart?: { result?: { meta?: YMeta }[] } })?.chart?.result?.[0]?.meta;
        if (r.status === 200 && meta && typeof meta.regularMarketPrice === 'number' && meta.regularMarketPrice > 0) return meta;
        if (r.status === 404) return 'notfound';
      } catch {
        /* try the next host */
      }
    }
    return null;
  }

  private async erRates(): Promise<Record<string, number> | null> {
    if (this.er && this.now() - this.er.at < 10 * 60_000) return this.er.rates;
    try {
      const r = await this.json(ER_API);
      const rates = (r.body as { result?: string; rates?: Record<string, number> })?.rates;
      if (r.status === 200 && rates && typeof rates.EUR === 'number') {
        this.er = { at: this.now(), rates };
        return rates;
      }
    } catch {
      /* unavailable */
    }
    return null;
  }

  async usPrice(raw: unknown): Promise<Result<UsPriceAnswer>> {
    const ticker = usTicker(raw);
    if (!ticker) return { status: 400, body: { error: 'ticker must be a US stock ticker such as AAPL' } };
    const meta = await this.yahoo(ticker);
    if (meta === 'notfound') return { status: 404, body: { error: `${ticker} is not a listed ticker (not found on Yahoo Finance)` } };
    if (!meta) return { status: 503, body: { error: `No price for ${ticker} right now: Yahoo Finance is unavailable` } };
    if (meta.currency !== 'USD') return { status: 404, body: { error: `${ticker} is not quoted in US dollars (Yahoo lists it in ${meta.currency ?? 'an unknown currency'})` } };
    const price = round(meta.regularMarketPrice!, 4);
    const company = meta.longName ?? meta.shortName ?? null;
    return {
      status: 200,
      body: {
        ticker,
        company,
        exchange: meta.fullExchangeName ?? null,
        price_usd: price,
        currency: 'USD',
        market_time: meta.regularMarketTime ? new Date(meta.regularMarketTime * 1000).toISOString() : null,
        as_of: new Date(this.now()).toISOString(),
        answer: `${company ?? ticker} (${ticker}) last traded at US$${price}.`,
        confidence: 1,
        explanation: `Last regular-session price for ${ticker}${meta.fullExchangeName ? ` on ${meta.fullExchangeName}` : ''} from Yahoo Finance.`,
        source_url: `https://finance.yahoo.com/quote/${ticker}`,
      },
    };
  }

  /** Units of `ccy` that one US dollar buys. */
  private async usdTo(ccy: string): Promise<{ rate: number; source: 'yahoo' | 'er-api' } | 'unknown' | null> {
    if (ccy === 'USD') return { rate: 1, source: 'yahoo' };
    const meta = await this.yahoo(`${ccy}=X`);
    if (meta && meta !== 'notfound' && meta.currency === ccy) return { rate: meta.regularMarketPrice!, source: 'yahoo' };
    const rates = await this.erRates();
    if (rates) return typeof rates[ccy] === 'number' && rates[ccy]! > 0 ? { rate: rates[ccy]!, source: 'er-api' } : 'unknown';
    return meta === 'notfound' ? 'unknown' : null;
  }

  async fxRate(raw: unknown): Promise<Result<FxAnswer>> {
    const ccy = currencyCode(raw);
    if (!ccy) return { status: 400, body: { error: 'currency must be a three-letter code such as EUR' } };
    if (ccy === 'USD') return { status: 400, body: { error: 'currency must not be USD; rates are quoted per US dollar' } };
    const q = await this.usdTo(ccy);
    if (q === 'unknown') return { status: 404, body: { error: `${ccy} is not a currency with a USD rate` } };
    if (!q) return { status: 503, body: { error: `No USD/${ccy} rate right now: Yahoo Finance and open.er-api.com are both unavailable` } };
    const rate = sig(q.rate);
    return {
      status: 200,
      body: {
        base: 'USD',
        currency: ccy,
        rate,
        inverse: sig(1 / q.rate),
        source: q.source,
        as_of: new Date(this.now()).toISOString(),
        answer: `One US dollar buys ${rate} ${ccy}.`,
        confidence: q.source === 'yahoo' ? 1 : 0.9,
        explanation:
          q.source === 'yahoo'
            ? `Live USD/${ccy} mid-market rate from Yahoo Finance (${ccy}=X).`
            : `Yahoo Finance was unavailable, so this is open.er-api.com's reference rate, updated daily.`,
        source_url: q.source === 'yahoo' ? `https://finance.yahoo.com/quote/${ccy}%3DX` : 'https://open.er-api.com/v6/latest/USD',
      },
    };
  }

  async convert(fromRaw: unknown, toRaw: unknown, amountRaw: unknown): Promise<Result<ConvertAnswer>> {
    const from = currencyCode(fromRaw);
    const to = currencyCode(toRaw);
    if (!from || !to) return { status: 400, body: { error: 'from_currency and to_currency must be three-letter codes such as USD and EUR' } };
    const amount = amountRaw === undefined || amountRaw === null || amountRaw === '' ? 100 : Number(amountRaw);
    if (!Number.isFinite(amount) || amount <= 0 || amount > 1e12) return { status: 400, body: { error: 'amount must be a positive number' } };
    const [a, b] = await Promise.all([this.usdTo(from), this.usdTo(to)]);
    const bad = a === 'unknown' ? from : b === 'unknown' ? to : null;
    if (bad) return { status: 404, body: { error: `${bad} is not a currency with a USD rate` } };
    if (!a || !b || a === 'unknown' || b === 'unknown') return { status: 503, body: { error: `No ${from}/${to} rate right now: Yahoo Finance and open.er-api.com are both unavailable` } };
    const rate = b.rate / a.rate;
    const source = a.source === 'er-api' || b.source === 'er-api' ? 'er-api' : 'yahoo';
    const converted = sig(amount * rate);
    return {
      status: 200,
      body: {
        from_currency: from,
        to_currency: to,
        amount,
        converted_amount: converted,
        rate: sig(rate),
        source,
        as_of: new Date(this.now()).toISOString(),
        answer: `${amount} ${from} is ${converted} ${to}.`,
        confidence: source === 'yahoo' ? 1 : 0.9,
        explanation:
          source === 'yahoo'
            ? `Converted at the live mid-market rate from Yahoo Finance${from !== 'USD' && to !== 'USD' ? ', crossed through USD' : ''}.`
            : `Converted at open.er-api.com's daily reference rate because Yahoo Finance was unavailable.`,
      },
    };
  }
}

/** The miner YAMLs this module serves, by public file name. */
export const MARKET_QUOTE_YAMLS = [
  'miner-us-stock-price.yaml',
  'miner-fx-eur.yaml',
  'miner-fx-cad.yaml',
  'miner-fx-sek.yaml',
  'miner-fx-convert.yaml',
] as const;

export function loadMarketQuoteYamls(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const f of MARKET_QUOTE_YAMLS) {
    try {
      out[f] = fs.readFileSync(path.join(dir, f), 'utf8');
    } catch {
      /* not shipped */
    }
  }
  return out;
}

export function registerMarketQuoteMiners(
  app: FastifyInstance,
  q: MarketQuotes,
  opts: { yamls: Record<string, string>; logger: Logger; ratePerSec?: number; now?: () => number },
): void {
  const allow = makeRateLimiter(opts.ratePerSec ?? 10, opts.now ?? Date.now);
  const send = async (reply: FastifyReply, ip: string, what: string, input: unknown, run: () => Promise<Result<unknown>>) => {
    if (!allow(ip)) return reply.code(429).send({ error: 'Too many requests; slow down' });
    const r = await run();
    opts.logger.info({ what, input, status: r.status }, 'telegraph market quote request');
    return reply.code(r.status).send(r.body);
  };
  type Q = Record<string, string | undefined>;
  const body = (b: unknown): Q => (b && typeof b === 'object' ? (b as Q) : {});

  app.get<{ Querystring: Q }>('/telegraph/miner/us-stock-price', (req, reply) => send(reply, req.ip, 'us-stock-price', req.query.ticker, () => q.usPrice(req.query.ticker)));
  app.post('/telegraph/miner/us-stock-price', (req, reply) => send(reply, req.ip, 'us-stock-price', body(req.body).ticker, () => q.usPrice(body(req.body).ticker)));

  app.get<{ Querystring: Q }>('/telegraph/miner/fx-rate', (req, reply) => send(reply, req.ip, 'fx-rate', req.query.currency, () => q.fxRate(req.query.currency)));
  app.post('/telegraph/miner/fx-rate', (req, reply) => send(reply, req.ip, 'fx-rate', body(req.body).currency, () => q.fxRate(body(req.body).currency)));

  const conv = (p: Q) => () => q.convert(p.from_currency, p.to_currency, p.amount);
  app.get<{ Querystring: Q }>('/telegraph/miner/convert', (req, reply) => send(reply, req.ip, 'convert', req.query, conv(req.query)));
  app.post('/telegraph/miner/convert', (req, reply) => send(reply, req.ip, 'convert', body(req.body), conv(body(req.body))));

  app.get('/telegraph/miner/market-quotes/health', async () => ({
    ok: true,
    intents: ['STOCK_PRICE_US_EQUITY', 'FX_NOW_EUR', 'FX_NOW_CAD', 'FX_NOW_SEK', 'CURRENCY_EXCHANGE_CONVERT'],
    auth: 'none',
  }));

  for (const f of MARKET_QUOTE_YAMLS) {
    app.get(`/telegraph/${f}`, async (_req, reply) => {
      const y = opts.yamls[f];
      if (!y) return reply.code(404).send({ error: `No ${f} on this deployment` });
      return reply.type('text/yaml; charset=utf-8').send(y);
    });
  }
}
