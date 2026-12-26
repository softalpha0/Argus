import type { FastifyInstance } from 'fastify';
import type { Logger } from 'pino';
import { makeRateLimiter, sameKey, type MinerStats } from './miner.js';
import { FinancialFigures, findMetric, type Ask, type Requested } from './financialFigures.js';

/**
 * Argus as a Telegraph miner for FINANCIAL_DATA_GENERAL, for companies listed on the ASX.
 *
 * Market cap and the day's volume come from the ASX's own market data API (asx.com.au), converted to US dollars at
 * the live AUD/USD rate. On top of the graded figures it reports how the share price moved over 1, 5 and 20 trading
 * days next to the S&P/ASX 200 over the same days, the largest one-day fall of the last 30 trading days, and the
 * company's recent price-sensitive (or cyber-related) ASX announcements. It reports moves, never their cause.
 */
export const ASX_MINER_INTENT = 'FINANCIAL_DATA_GENERAL';

const ASX_API = 'https://asx.api.markitdigital.com/asx-research/1.0';
const COINGECKO = 'https://api.coingecko.com/api/v3';
const COINPAPRIKA = 'https://api.coinpaprika.com/v1';

interface YQuote {
  symbol?: string;
  currency?: string;
  marketCap?: number;
  trailingPE?: number;
  forwardPE?: number;
  epsTrailingTwelveMonths?: number;
  priceToBook?: number;
  trailingAnnualDividendYield?: number;
  fiftyTwoWeekLow?: number;
  fiftyTwoWeekHigh?: number;
  averageDailyVolume3Month?: number;
}

interface Fundamentals {
  revenue?: { value: number; asOf: string; growthPct: number | null };
  netIncome?: { value: number; asOf: string };
}

const num = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);

/** "P/E 39.4 trailing, 23.4 forward; EPS 0.93; price/book 9.3; ..." from Yahoo's quote and reported financials, in the quote's currency. */
function ratiosText(q: YQuote | null, f: Fundamentals, cur: string): string {
  const parts: string[] = [];
  if (q) {
    const pe = [num(q.trailingPE) && q.trailingPE > 0 ? `${round(q.trailingPE, 1)} trailing` : num(q.epsTrailingTwelveMonths) && q.epsTrailingTwelveMonths < 0 ? 'n/a trailing (loss-making)' : null, num(q.forwardPE) ? `${round(q.forwardPE, 1)} forward` : null].filter(Boolean);
    if (pe.length) parts.push(`P/E ${pe.join(', ')}`);
    if (num(q.epsTrailingTwelveMonths)) parts.push(`EPS (12 months) ${cur} ${q.epsTrailingTwelveMonths}`);
    if (num(q.priceToBook)) parts.push(`price/book ${round(q.priceToBook, 2)}`);
    if (num(q.trailingAnnualDividendYield)) parts.push(`dividend yield ${round(q.trailingAnnualDividendYield * 100, 2)}%`);
    if (num(q.fiftyTwoWeekLow) && num(q.fiftyTwoWeekHigh)) parts.push(`52-week range ${cur} ${q.fiftyTwoWeekLow}-${q.fiftyTwoWeekHigh}`);
  }
  if (f.revenue) parts.push(`revenue ${cur} ${big(f.revenue.value)} (year to ${f.revenue.asOf}${f.revenue.growthPct !== null ? `, ${fmtPct(f.revenue.growthPct)} on the year before` : ''})`);
  if (f.netIncome) parts.push(`net income ${cur} ${big(f.netIncome.value)} (year to ${f.netIncome.asOf})`);
  return parts.length ? `${parts.join('; ')}.` : '';
}

interface Coin {
  id: string;
  symbol: string;
  name: string;
  rank: number;
  price: number;
  cap: number;
  vol: number;
  ch24: number | null;
  ch7: number | null;
  ch30: number | null;
  asOf: string | null;
  fdv: number | null;
  circulating: number | null;
  maxSupply: number | null;
  fromAthPct: number | null;
  source: 'CoinGecko' | 'CoinPaprika';
  url: string;
}
const YAHOO_SEARCH = 'https://query1.finance.yahoo.com/v1/finance/search';
const YAHOO_FUND = 'https://query1.finance.yahoo.com/ws/fundamentals-timeseries/v1/finance/timeseries';
const YAHOO = 'https://query1.finance.yahoo.com/v8/finance/chart';
const UA = 'Mozilla/5.0 (compatible; ArgusMiner/1.0)';

/**
 * Well-known brands that aren't listed themselves, mapped to their listed parent. Only owners that are public
 * record; the answer always says the figures are for the parent.
 */
const BRAND_PARENTS: Record<string, string> = {
  bunnings: 'WES',
  'bunnings warehouse': 'WES',
  kmart: 'WES',
  'kmart australia': 'WES',
  target: 'WES',
  'target australia': 'WES',
  officeworks: 'WES',
  priceline: 'WES',
  'big w': 'WOW',
  bigw: 'WOW',
  ahm: 'MPL',
  'ahm health insurance': 'MPL',
  'ubank': 'NAB',
  'commbank': 'CBA',
  'commonwealth bank': 'CBA',
  'liquorland': 'COL',
  'qantas airways': 'QAN',
  'jetstar': 'QAN',
};

/** Well-known Australian brands whose listed owner trades outside the ASX (Yahoo Finance symbol). */
const FOREIGN_PARENTS: Record<string, { symbol: string; owner: string }> = {
  optus: { symbol: 'Z74.SI', owner: 'Singtel' },
  'singtel optus': { symbol: 'Z74.SI', owner: 'Singtel' },
};

export interface Move {
  days: number;
  stock_pct: number | null;
  asx200_pct: number | null;
  /** Stock move minus the ASX 200's over the same days, in percentage points. */
  relative_pct: number | null;
  from: string | null;
  to: string | null;
}

export interface AsxAnnouncement {
  date: string;
  headline: string;
  type: string;
  price_sensitive: boolean;
}

export interface AsxAnswer {
  asset: string;
  asset_query: string;
  /** asx: the specialty, from the ASX's own data. equity / crypto: fallbacks for assets off the ASX, sources named. */
  kind: 'asx' | 'equity' | 'crypto';
  ticker: string;
  company: string;
  exchange: string;
  parent_of?: string;
  market_cap_usd: number;
  volume_24h_usd: number;
  market_cap_aud?: number;
  price_aud?: number;
  price_usd?: number;
  volume_shares?: number;
  aud_usd?: number;
  moves: Move[];
  largest_daily_fall: { date: string; pct: number } | null;
  announcements: AsxAnnouncement[];
  metrics: string;
  /** The specific reported figure the question asked for, when it named one (cash, total assets, revenue change...). */
  requested?: Requested | { note: string };
  as_of: string;
  sources: { name: string; url: string }[];
  confidence: number;
  explanation: string;
}

type Result = { status: number; body: AsxAnswer | { error: string } };

class Upstream extends Error {}
class NotFound extends Error {}

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

interface Bar {
  t: number;
  close: number;
}

const round = (x: number, dp: number) => Math.round(x * 10 ** dp) / 10 ** dp;
const pct = (a: number, b: number) => round((a / b - 1) * 100, 2);
const fmtPct = (x: number | null) => (x === null ? 'n/a' : `${x > 0 ? '+' : ''}${x.toFixed(2)}%`);
const sydDate = (t: number) => new Date(t * 1000).toLocaleDateString('en-CA', { timeZone: 'Australia/Sydney' });
const big = (x: number): string => {
  if (x < 0) return `-${big(-x)}`;
  return x >= 1e12 ? `${(x / 1e12).toFixed(2)}T` : x >= 1e9 ? `${(x / 1e9).toFixed(2)}B` : x >= 1e6 ? `${(x / 1e6).toFixed(2)}M` : x.toFixed(0);
};

export class AsxFinancialMiner {
  private readonly fetch: Fetch;
  private readonly now: () => number;
  private readonly cacheMs: number;
  private readonly retryMs: number;
  private readonly cache = new Map<string, { at: number; r: Result }>();
  private fx: { at: number; rate: number } | null = null;
  private coins: { at: number; list: Coin[] } | null = null;
  private yq: { at: number; cookie: string; crumb: string } | null = null;

  constructor(opts: { fetch?: Fetch; now?: () => number; cacheMs?: number; retryMs?: number } = {}) {
    this.retryMs = opts.retryMs ?? 1500;
    this.fetch = opts.fetch ?? ((url, init) => fetch(url, init));
    this.now = opts.now ?? Date.now;
    this.cacheMs = opts.cacheMs ?? 60_000;
  }

  async quote(assetRaw: string | undefined, askRaw: Ask = {}): Promise<Result> {
    const asset = (assetRaw ?? '').trim();
    if (!asset) return { status: 400, body: { error: 'asset is required: an ASX-listed company name or ticker, e.g. "Woolworths Group" or "WOW.AX"' } };
    if (asset.length > 120) return { status: 400, body: { error: 'asset must be at most 120 characters' } };
    const clip = (v: unknown, n: number) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, n) : undefined);
    const ask: Ask = { metric: clip(askRaw.metric, 120), period: clip(askRaw.period, 60), question: clip(askRaw.question, 600) };
    const wantsFigure = !!findMetric([ask.metric, ask.question].filter(Boolean).join(' '));
    const key = [asset, ask.metric, ask.period, ask.question].join('|').toLowerCase();
    const hit = this.cache.get(key);
    if (hit && this.now() - hit.at < this.cacheMs) return hit.r;
    let r: Result;
    try {
      let body = await this.routeLabelled(asset);
      // A company figure (cash, assets, revenue...) can't belong to a token: "LTC" asked with "revenue" is LTC Properties.
      if (wantsFigure && body.kind === 'crypto') body = (await this.equity(asset).catch(() => null)) ?? body;
      if (wantsFigure && body.kind !== 'crypto') {
        const sym = body.kind === 'asx' ? `${body.ticker}.AX` : body.ticker;
        const fig = await new FinancialFigures(this.fetch, this.now).answer(sym, body.company, ask).catch(() => null);
        if (fig) {
          body.requested = fig;
          const lead = 'sentence' in fig ? `Asked-for figure: ${fig.sentence}` : fig.note;
          body.metrics = `${lead} ${body.metrics}`;
          if ('sentence' in fig) body.sources = [...body.sources, { name: 'Reported financial statements (Yahoo Finance fundamentals)', url: `https://finance.yahoo.com/quote/${sym}/financials` }];
        }
      }
      r = { status: 200, body };
    } catch (e) {
      if (e instanceof NotFound) r = { status: 404, body: { error: e.message } };
      else if (e instanceof Upstream) r = { status: 503, body: { error: e.message } };
      else r = { status: 503, body: { error: `Market data unavailable: ${(e as Error).message}` } };
    }
    if (r.status === 200) this.cache.set(key, { at: this.now(), r });
    return r;
  }

  // ---------- data ----------

  private async json(url: string, retry = true): Promise<{ status: number; body: unknown }> {
    const r = await this.json1(url);
    if (retry && (r.status === 429 || r.status >= 500)) {
      await new Promise((ok) => setTimeout(ok, this.retryMs));
      return this.json1(url);
    }
    return r;
  }

  private async json1(url: string): Promise<{ status: number; body: unknown }> {
    let res: Response;
    try {
      res = await this.fetch(url, { headers: { 'user-agent': UA, accept: 'application/json' }, signal: AbortSignal.timeout(8000) });
    } catch (e) {
      throw new Upstream(`Could not reach ${new URL(url).host}: ${(e as Error).message}`);
    }
    let body: unknown = null;
    try {
      body = await res.json();
    } catch {
      /* non-JSON */
    }
    return { status: res.status, body };
  }

  /**
   * "Apple (AAPL)", "Woolworths Group (WOW)", "Bitcoin (BTC)": the code in brackets is the most precise part, so try it
   * first and fall back to the name. Plain input goes straight to route().
   */
  private async routeLabelled(asset: string): Promise<AsxAnswer> {
    const m = /^(.+?)\s*\(\s*(?:asx\s*:\s*)?([A-Za-z0-9][A-Za-z0-9.\-]{0,11})\s*\)\s*$/i.exec(asset.trim());
    if (!m) return this.route(asset);
    const [, name, code] = m as unknown as [string, string, string];
    const key = name.toLowerCase().replace(/\b(ltd|limited|group|holdings|corporation|corp|plc|inc|co|company|the)\b\.?/g, ' ').split(/[^a-z0-9]+/).filter(Boolean)[0] ?? '';
    const named = (r: AsxAnswer) => !key || `${r.company} ${r.asset}`.toLowerCase().includes(key);
    const tag = (r: AsxAnswer) => ((r.asset_query = asset), r);
    let firstErr: unknown = null;
    // 1. The code through the normal route, if what it finds carries the name ("Commonwealth Bank (CBA)", "Bitcoin (BTC)").
    try {
      const r = await this.route(code);
      if (named(r)) return tag(r);
    } catch (e) {
      firstErr = e;
    }
    // 2. The code as an exact ticker on Yahoo Finance ("Toyota Motor (TM)", where TM on the ASX is another company).
    try {
      const r = await this.equity(code, code.toUpperCase());
      if (r) return tag(r);
    } catch (e) {
      firstErr ??= e;
    }
    // 3. The name alone.
    try {
      return tag(await this.route(name));
    } catch (e) {
      throw firstErr instanceof Upstream && !(e instanceof Upstream) ? firstErr : e;
    }
  }

  /**
   * ASX first; a major token named exactly (by symbol or name) goes to CoinGecko unless the input says ASX (".AX" or
   * "ASX:"); anything not on the ASX falls back to Yahoo Finance for other listed shares.
   */
  private async route(asset: string): Promise<AsxAnswer> {
    const foreign = FOREIGN_PARENTS[asset.trim().toLowerCase()];
    if (foreign) {
      const eq = await this.equity(asset, foreign.symbol);
      if (eq) {
        eq.parent_of = asset;
        eq.metrics = `"${asset}" is not listed itself; figures are for its listed owner, ${foreign.owner}. ${eq.metrics}`;
        return eq;
      }
    }
    const saysAsx = /\.ax$/i.test(asset) || /^asx\s*[:\-]/i.test(asset) || !!BRAND_PARENTS[asset.trim().toLowerCase()];
    if (!saysAsx) {
      const coin = await this.majorCoin(asset).catch(() => null);
      if (coin) return this.crypto(asset, coin);
    }
    try {
      return await this.build(asset);
    } catch (e) {
      if (!(e instanceof NotFound) || saysAsx) throw e;
      const eq = await this.equity(asset).catch((err) => {
        if (err instanceof Upstream) throw err;
        return null;
      });
      if (eq) return eq;
      throw new NotFound(`"${asset}" was not found as an ASX-listed company, a listed share on Yahoo Finance, or a top-100 token on CoinGecko.`);
    }
  }

  /**
   * The top coins by market cap, one list for every crypto question (so a burst of questions is one upstream call).
   * CoinGecko first; CoinPaprika when CoinGecko is rate-limited or down. Cached 2 minutes.
   */
  private async topCoins(): Promise<Coin[]> {
    if (this.coins && this.now() - this.coins.at < 120_000) return this.coins.list;
    let list: Coin[] = [];
    const g = await this.json(`${COINGECKO}/coins/markets?vs_currency=usd&order=market_cap_desc&per_page=250&page=1&price_change_percentage=24h,7d,30d`).catch(() => null);
    if (g?.status === 200 && Array.isArray(g.body)) {
      list = (g.body as Record<string, any>[])
        .filter((c) => typeof c.market_cap === 'number' && c.market_cap > 0)
        .map((c) => ({
          id: String(c.id), symbol: String(c.symbol).toUpperCase(), name: String(c.name), rank: Number(c.market_cap_rank ?? 9999),
          price: Number(c.current_price), cap: Number(c.market_cap), vol: Number(c.total_volume ?? 0),
          ch24: c.price_change_percentage_24h_in_currency ?? null, ch7: c.price_change_percentage_7d_in_currency ?? null, ch30: c.price_change_percentage_30d_in_currency ?? null,
          asOf: c.last_updated ?? null, source: 'CoinGecko',
          fdv: num(c.fully_diluted_valuation) ? c.fully_diluted_valuation : null, circulating: num(c.circulating_supply) ? c.circulating_supply : null,
          maxSupply: num(c.max_supply) ? c.max_supply : null, fromAthPct: num(c.ath_change_percentage) ? c.ath_change_percentage : null, url: `https://www.coingecko.com/en/coins/${c.id}`,
        }));
    }
    if (!list.length) {
      const p = await this.json(`${COINPAPRIKA}/tickers?limit=250`).catch(() => null);
      if (p?.status === 200 && Array.isArray(p.body)) {
        list = (p.body as Record<string, any>[])
          .filter((c) => c.quotes?.USD?.market_cap > 0)
          .map((c) => {
            const u = c.quotes.USD;
            return {
              id: String(c.id), symbol: String(c.symbol).toUpperCase(), name: String(c.name), rank: Number(c.rank ?? 9999),
              price: Number(u.price), cap: Number(u.market_cap), vol: Number(u.volume_24h ?? 0),
              ch24: u.percent_change_24h ?? null, ch7: u.percent_change_7d ?? null, ch30: u.percent_change_30d ?? null,
              asOf: c.last_updated ?? null, source: 'CoinPaprika',
              fdv: null, circulating: num(c.circulating_supply) ? c.circulating_supply : null,
              maxSupply: num(c.max_supply) && c.max_supply > 0 ? c.max_supply : null, fromAthPct: num(u.percent_from_price_ath) ? u.percent_from_price_ath : null, url: `https://coinpaprika.com/coin/${c.id}/`,
            };
          });
      }
    }
    if (!list.length) throw new Upstream('Crypto market data unavailable (CoinGecko and CoinPaprika both failed)');
    this.coins = { at: this.now(), list };
    return list;
  }

  /** A coin whose symbol, name or id is exactly the input, among the top 100 by market cap. */
  private async majorCoin(asset: string): Promise<Coin | null> {
    const q = asset.trim().toLowerCase().replace(/\s+(token|coin)$/, '');
    if (!q || q.length > 40) return null;
    const hit = (await this.topCoins())
      .filter((c) => c.rank <= 100)
      .filter((c) => c.symbol.toLowerCase() === q || c.name.toLowerCase() === q || c.id === q)
      .sort((a, b) => a.rank - b.rank)[0];
    return hit ?? null;
  }

  private crypto(asset: string, coin: Coin): AsxAnswer {
    const ch = (x: unknown) => (typeof x === 'number' ? round(x, 2) : null);
    const moves: Move[] = [
      { days: 1, stock_pct: ch(coin.ch24), asx200_pct: null, relative_pct: null, from: null, to: null },
      { days: 7, stock_pct: ch(coin.ch7), asx200_pct: null, relative_pct: null, from: null, to: null },
      { days: 30, stock_pct: ch(coin.ch30), asx200_pct: null, relative_pct: null, from: null, to: null },
    ];
    const ambiguous = /^[a-z0-9]{3,4}$/i.test(asset.trim()) ? ` "${asset.trim()}" read as the token; add ".AX" for an ASX share with the same code.` : '';
    const metrics =
      `${coin.name} (${coin.symbol}) US$${coin.price}. Market cap US$${big(coin.cap)}, 24h volume US$${big(coin.vol)} (${coin.source}). ` +
      `Price change: 24h ${fmtPct(moves[0]!.stock_pct)}, 7d ${fmtPct(moves[1]!.stock_pct)}, 30d ${fmtPct(moves[2]!.stock_pct)}. ` +
      [
        coin.fdv ? `Fully diluted valuation US$${big(coin.fdv)}` : null,
        coin.circulating ? `circulating supply ${big(coin.circulating)} ${coin.symbol}${coin.maxSupply ? ` of ${big(coin.maxSupply)} max` : ''}` : null,
        coin.cap && coin.vol ? `volume/market cap ${round((coin.vol / coin.cap) * 100, 2)}%` : null,
        coin.fromAthPct !== null ? `${fmtPct(round(coin.fromAthPct, 2))} from its all-time high` : null,
      ].filter(Boolean).join('; ') + `.${ambiguous}`;
    return {
      asset: `${coin.name} (${coin.symbol})`,
      asset_query: asset,
      kind: 'crypto',
      ticker: coin.symbol,
      company: coin.name,
      exchange: `crypto (${coin.source} aggregate)`,
      market_cap_usd: round(coin.cap, 2),
      volume_24h_usd: round(coin.vol, 2),
      price_usd: coin.price,
      moves,
      largest_daily_fall: null,
      announcements: [],
      metrics,
      as_of: coin.asOf ?? new Date(this.now()).toISOString(),
      sources: [{ name: coin.source, url: coin.url }],
      confidence: 0.8,
      explanation: `${coin.name} is a token, not an ASX share: market cap and 24h volume are ${coin.source}'s aggregate across exchanges.`,
    };
  }

  /** A share listed outside the ASX: Yahoo Finance price and volume, times the shares on issue from its latest report. */
  private async equity(asset: string, symbol?: string): Promise<AsxAnswer | null> {
    const s = await this.json(`${YAHOO_SEARCH}?q=${encodeURIComponent(symbol ?? asset.trim())}&quotesCount=8&newsCount=0`);
    if (s.status >= 500) throw new Upstream(`Yahoo Finance search unavailable (HTTP ${s.status})`);
    // The hit must really be the asset asked for: the same ticker, or a company name containing every word of the query.
    const words = asset
      .toLowerCase()
      .replace(/\b(ltd|limited|group|holdings|corporation|corp|plc|inc|co|company|the)\b\.?/g, ' ')
      .split(/[^a-z0-9]+/)
      .filter(Boolean);
    const cands = ((s.body as { quotes?: { symbol: string; quoteType?: string; longname?: string; shortname?: string; exchDisp?: string }[] })?.quotes ?? []).filter((x) => {
      if (x.quoteType !== 'EQUITY') return false;
      if (symbol) return x.symbol === symbol;
      if (x.symbol.toUpperCase() === asset.trim().toUpperCase()) return true;
      const base = x.symbol.split('.')[0]!.toLowerCase();
      if (words.length === 1 && base === words[0]) return true;
      const name = `${x.longname ?? ''} ${x.shortname ?? ''}`.toLowerCase();
      return words.length > 0 && words.every((w) => name.includes(w));
    });
    if (!cands.length) return null;
    const want = (symbol ?? asset.trim()).toUpperCase();
    // The exact ticker first, then home-market listings (no exchange suffix) before depositary receipts like ZBRK.NE.
    const score = (x: { symbol: string; exchDisp?: string }) =>
      (x.symbol.toUpperCase() === want ? 4 : 0) + (/^(NYSE|NASDAQ)/i.test(x.exchDisp ?? '') ? 2 : 0) - (/OTC|Other OTC|Pink/i.test(x.exchDisp ?? '') ? 1 : 0) - (/\.(NE|BK|MX|SN|BA)$/.test(x.symbol) ? 1 : 0);
    cands.sort((a, b) => score(b) - score(a));
    // Some hits are funds or trackers (e.g. an ETP named after the share) with no shares on issue: try the next match.
    let lastErr: Upstream | null = null;
    for (const q of cands.slice(0, 4)) {
      try {
        return await this.equityQuote(asset, q);
      } catch (e) {
        if (!(e instanceof Upstream)) throw e;
        lastErr = e;
      }
    }
    throw lastErr!;
  }

  private async equityQuote(asset: string, q: { symbol: string; longname?: string; shortname?: string; exchDisp?: string }): Promise<AsxAnswer> {
    const c = await this.json(`${YAHOO}/${encodeURIComponent(q.symbol)}?range=3mo&interval=1d`);
    const meta = (c.body as { chart?: { result?: { meta?: { currency?: string; regularMarketPrice?: number; regularMarketVolume?: number; longName?: string } }[] } })?.chart?.result?.[0]?.meta;
    if (c.status !== 200 || !meta?.regularMarketPrice || !meta.currency) throw new Upstream(`Yahoo Finance price unavailable for ${q.symbol}`);
    // Pence-quoted London shares (GBp) and other minor units.
    const minor: Record<string, [string, number]> = { GBp: ['GBP', 100], ZAc: ['ZAR', 100], ILA: ['ILS', 100] };
    const [cur, div] = minor[meta.currency] ?? [meta.currency.toUpperCase(), 1];
    const price = meta.regularMarketPrice / div;
    let fx = 1;
    if (cur !== 'USD') {
      const r = await this.json(`${YAHOO}/${cur}USD=X?range=5d&interval=1d`);
      const rate = (r.body as { chart?: { result?: { meta?: { regularMarketPrice?: number } }[] } })?.chart?.result?.[0]?.meta?.regularMarketPrice;
      if (typeof rate !== 'number' || !(rate > 0)) throw new Upstream(`${cur}/USD rate unavailable`);
      fx = rate;
    }
    const bars = await this.bars(q.symbol).catch(() => [] as Bar[]);
    const moves: Move[] = [1, 5, 20].map((n) =>
      bars.length > n
        ? { days: n, stock_pct: pct(bars[bars.length - 1]!.close, bars[bars.length - 1 - n]!.close), asx200_pct: null, relative_pct: null, from: sydDate(bars[bars.length - 1 - n]!.t), to: sydDate(bars[bars.length - 1]!.t) }
        : { days: n, stock_pct: null, asx200_pct: null, relative_pct: null, from: null, to: null },
    );
    const name = meta.longName ?? q.longname ?? q.shortname ?? q.symbol;
    // Yahoo's own market cap first: it counts share classes and ADR ratios right (Toyota's US ADR is 10 shares, Berkshire
    // has two classes). Without it, last price x the latest reported ordinary shares.
    const yq = await this.yahooQuote(q.symbol);
    const yc = yq && typeof yq.marketCap === 'number' && yq.marketCap > 0 && yq.currency ? { cap: yq.marketCap, currency: yq.currency } : null;
    let capUsd: number;
    let capHow: string;
    let explanation: string;
    if (yc) {
      const [ycur, ydiv] = minor[yc.currency] ?? [yc.currency.toUpperCase(), 1];
      capUsd = round((yc.cap / ydiv) * (ycur === cur ? fx : ycur === 'USD' ? 1 : NaN), 2);
      capHow = `Market cap about US$${big(capUsd)} (Yahoo Finance)`;
      explanation = `From Yahoo Finance: market cap, today's volume, valuation ratios and reported financials for ${q.symbol}${cur !== 'USD' ? `, converted to US dollars at ${cur}/USD ${fx}` : ''}.`;
    } else {
      capUsd = NaN;
      capHow = '';
      explanation = '';
    }
    if (!Number.isFinite(capUsd) || !(capUsd > 0)) {
      const shares = await this.sharesOnIssue(q.symbol);
      if (!shares) throw new Upstream(`No market cap or reported share count for ${q.symbol}, so its market cap can't be given`);
      capUsd = round(price * shares.n * fx, 2);
      capHow = `Market cap about US$${big(capUsd)}: price x ${big(shares.n)} shares on issue (reported ${shares.asOf})`;
      explanation = `From Yahoo Finance: last price times the shares on issue in the latest report (${shares.asOf}); the share count can lag buybacks or issues since then.`;
    }
    const volUsd = round((meta.regularMarketVolume ?? 0) * price * fx, 2);
    return {
      asset: `${name} (${q.symbol})`,
      asset_query: asset,
      kind: 'equity',
      ticker: q.symbol,
      company: name,
      exchange: q.exchDisp ?? 'listed',
      market_cap_usd: capUsd,
      volume_24h_usd: volUsd,
      price_usd: round(price * fx, 4),
      moves,
      largest_daily_fall: null,
      announcements: [],
      metrics:
        `${name} (${q.symbol}, ${q.exchDisp ?? 'listed'}) ${price} ${cur}. ${capHow}` +
        `${cur !== 'USD' ? ` at ${cur}/USD ${fx}` : ''}. Volume today US$${big(volUsd)}. ` +
        `Price change: ${moves.filter((m) => m.stock_pct !== null).map((m) => `${m.days}d ${fmtPct(m.stock_pct)}`).join(', ') || 'n/a'}. ` +
        ratiosText(yq, await this.fundamentals(q.symbol), cur),
      as_of: new Date(this.now()).toISOString(),
      sources: [{ name: 'Yahoo Finance', url: `https://finance.yahoo.com/quote/${q.symbol}` }],
      confidence: 0.8,
      explanation,
    };
  }

  private async sharesOnIssue(symbol: string): Promise<{ n: number; asOf: string } | null> {
    const q = { symbol };
    const f = await this.json(
      `${YAHOO_FUND}/${encodeURIComponent(q.symbol)}?type=quarterlyOrdinarySharesNumber,annualOrdinarySharesNumber&period1=${Math.floor(this.now() / 1000) - 2 * 365 * 86400}&period2=${Math.floor(this.now() / 1000)}`,
    );
    const series = (f.body as { timeseries?: { result?: Record<string, unknown>[] } })?.timeseries?.result ?? [];
    let shares: { n: number; asOf: string } | null = null;
    for (const r of series) {
      for (const k of ['quarterlyOrdinarySharesNumber', 'annualOrdinarySharesNumber']) {
        const pts = (r[k] as { asOfDate: string; reportedValue?: { raw?: number } }[] | undefined) ?? [];
        for (const p of pts) {
          const n = p?.reportedValue?.raw;
          if (typeof n === 'number' && n > 0 && (!shares || p.asOfDate > shares.asOf)) shares = { n, asOf: p.asOfDate };
        }
      }
    }
    return shares;
  }

  /** Latest annual revenue (with growth on the year before) and net income, from Yahoo's reported financials. */
  private async fundamentals(symbol: string): Promise<Fundamentals> {
    const now = Math.floor(this.now() / 1000);
    const r = await this.json(
      `${YAHOO_FUND}/${encodeURIComponent(symbol)}?type=annualTotalRevenue,annualOperatingRevenue,annualNetIncome&period1=${now - 4 * 365 * 86400}&period2=${now}`,
    ).catch(() => null);
    const series = (r?.body as { timeseries?: { result?: Record<string, unknown>[] } })?.timeseries?.result ?? [];
    const pts = (k: string) =>
      series
        .flatMap((x) => ((x[k] as { asOfDate: string; reportedValue?: { raw?: number } }[] | undefined) ?? []))
        .filter((p) => p && num(p.reportedValue?.raw))
        .map((p) => ({ asOf: p.asOfDate, v: p.reportedValue!.raw! }))
        .sort((a, b) => a.asOf.localeCompare(b.asOf));
    const out: Fundamentals = {};
    const rev = pts('annualTotalRevenue').length ? pts('annualTotalRevenue') : pts('annualOperatingRevenue');
    const last = rev[rev.length - 1];
    const prev = rev[rev.length - 2];
    if (last && last.v > 0) out.revenue = { value: last.v, asOf: last.asOf, growthPct: prev && prev.v > 0 ? pct(last.v, prev.v) : null };
    const ni = pts('annualNetIncome');
    const n = ni[ni.length - 1];
    if (n) out.netIncome = { value: n.v, asOf: n.asOf };
    return out;
  }

  /** Yahoo's quote endpoint needs a session cookie and crumb; get one, keep it 30 minutes, and give up quietly if refused. */
  private async yahooQuote(symbol: string): Promise<YQuote | null> {
    const ua = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)';
    try {
      if (!this.yq || this.now() - this.yq.at > 30 * 60_000) {
        this.yq = null;
        const r = await this.fetch('https://fc.yahoo.com/', { headers: { 'user-agent': ua }, redirect: 'manual', signal: AbortSignal.timeout(6000) });
        const set = (r.headers as Headers & { getSetCookie?: () => string[] }).getSetCookie?.() ?? [];
        const cookie = set.map((c) => c.split(';')[0]).join('; ');
        if (!cookie) return null;
        const c = await this.fetch('https://query2.finance.yahoo.com/v1/test/getcrumb', { headers: { 'user-agent': ua, cookie }, signal: AbortSignal.timeout(6000) });
        const crumb = (await c.text()).trim();
        if (c.status !== 200 || !crumb || crumb.length > 40 || /[<\s]/.test(crumb)) return null;
        this.yq = { at: this.now(), cookie, crumb };
      }
      const r = await this.fetch(`https://query2.finance.yahoo.com/v7/finance/quote?symbols=${encodeURIComponent(symbol)}&crumb=${encodeURIComponent(this.yq.crumb)}`, {
        headers: { 'user-agent': ua, cookie: this.yq.cookie },
        signal: AbortSignal.timeout(6000),
      });
      if (r.status === 401 || r.status === 403) {
        this.yq = null;
        return null;
      }
      const q = ((await r.json()) as { quoteResponse?: { result?: YQuote[] } })?.quoteResponse?.result?.[0];
      if (q?.symbol === symbol) return q;
    } catch {
      /* fall back to shares on issue */
    }
    return null;
  }

  /** ASX code for a name or ticker, plus the listed parent when the input is a brand. */
  private async resolve(asset: string): Promise<{ ticker: string; parentOf?: string }> {
    const cleaned = asset.replace(/^asx\s*[:\-]\s*/i, '').replace(/\.ax$/i, '').trim();
    const brand = BRAND_PARENTS[cleaned.toLowerCase()];
    if (brand) return { ticker: brand, parentOf: asset };
    const saysAsx = /\.ax$/i.test(asset.trim()) || /^asx\s*[:\-]/i.test(asset.trim());
    if (/^[A-Za-z0-9]{3,4}$/.test(cleaned)) {
      const h = await this.json(`${ASX_API}/companies/${cleaned.toUpperCase()}/header`);
      const d = (h.body as { data?: { symbol?: string; securityType?: number } })?.data;
      // A bare code is an ASX answer only for an ordinary share; an ETF or fund with the same code needs ".AX".
      if (h.status === 200 && d?.symbol && (saysAsx || d.securityType === 1)) return { ticker: cleaned.toUpperCase() };
      if (!saysAsx) throw new NotFound(`"${asset}" is not an ASX-listed company code.`);
    }
    const name = cleaned.replace(/\b(ltd|limited|group|holdings|corporation|corp|plc|inc)\b\.?/gi, ' ').replace(/\s+/g, ' ').trim() || cleaned;
    const s = await this.json(`${ASX_API}/search/predictive?searchText=${encodeURIComponent(name)}`);
    if (s.status >= 500 || s.status === 0) throw new Upstream(`ASX search unavailable (HTTP ${s.status})`);
    // The search matches prefixes ("META" finds Metal Bank), so keep only the exact code or a name holding every word asked.
    const words = name.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
    const items = ((s.body as { data?: { items?: { symbol: string; displayName?: string; issueType?: string; securityType?: number }[] } })?.data?.items ?? []).filter(
      (i) =>
        (i.issueType === 'CS' || i.securityType === 1) &&
        (i.symbol.toUpperCase() === cleaned.toUpperCase() || (words.length > 0 && words.every((w) => new RegExp(`\\b${w}\\b`).test((i.displayName ?? '').toLowerCase())))),
    );
    if (!items.length) throw new NotFound(`"${asset}" is not an ASX-listed company (no match on asx.com.au).`);
    return { ticker: items[0]!.symbol };
  }

  private async audUsd(): Promise<number> {
    if (this.fx && this.now() - this.fx.at < 5 * 60_000) return this.fx.rate;
    const r = await this.json(`${YAHOO}/AUDUSD=X?range=5d&interval=1d`);
    const rate = (r.body as { chart?: { result?: { meta?: { regularMarketPrice?: number } }[] } })?.chart?.result?.[0]?.meta?.regularMarketPrice;
    if (r.status !== 200 || typeof rate !== 'number' || !(rate > 0.3 && rate < 1.5)) throw new Upstream('AUD/USD rate unavailable, so the figures cannot be given in US dollars');
    this.fx = { at: this.now(), rate };
    return rate;
  }

  private async bars(symbol: string): Promise<Bar[]> {
    const r = await this.json(`${YAHOO}/${encodeURIComponent(symbol)}?range=3mo&interval=1d`);
    const res = (r.body as { chart?: { result?: { timestamp?: number[]; indicators?: { quote?: { close?: (number | null)[] }[] } }[] } })?.chart?.result?.[0];
    if (r.status !== 200 || !res?.timestamp) return [];
    const closes = res.indicators?.quote?.[0]?.close ?? [];
    const out: Bar[] = [];
    const seen = new Set<string>();
    for (let i = 0; i < res.timestamp.length; i++) {
      const c = closes[i];
      if (typeof c !== 'number' || !(c > 0)) continue;
      const d = sydDate(res.timestamp[i]!);
      if (seen.has(d)) {
        out[out.length - 1] = { t: res.timestamp[i]!, close: c }; // a live intraday bar for the same day replaces the earlier one
        continue;
      }
      seen.add(d);
      out.push({ t: res.timestamp[i]!, close: c });
    }
    return out;
  }

  private async build(asset: string): Promise<AsxAnswer> {
    const { ticker, parentOf } = await this.resolve(asset);
    const [header, fx, stock, index, ann, yq, fund] = await Promise.all([
      this.json(`${ASX_API}/companies/${ticker}/header`),
      this.audUsd(),
      this.bars(`${ticker}.AX`).catch(() => [] as Bar[]),
      this.bars('^AXJO').catch(() => [] as Bar[]),
      this.json(`${ASX_API}/companies/${ticker}/announcements?count=50`).catch(() => ({ status: 0, body: null })),
      this.yahooQuote(`${ticker}.AX`),
      this.fundamentals(`${ticker}.AX`),
    ]);
    if (header.status === 400) throw new NotFound(`ASX code ${ticker} not found on asx.com.au`);
    const h = (header.body as { data?: { displayName?: string; priceLast?: number; marketCap?: number; volume?: number } })?.data;
    if (header.status !== 200 || !h) throw new Upstream(`ASX market data unavailable for ${ticker} (HTTP ${header.status})`);
    if (!(typeof h.marketCap === 'number' && h.marketCap > 0) || !(typeof h.priceLast === 'number' && h.priceLast > 0)) {
      throw new NotFound(`asx.com.au has no market cap or last price for ${ticker}; it may be suspended or not an ordinary share`);
    }
    const company = titleCase(h.displayName ?? ticker);
    const volume = typeof h.volume === 'number' && h.volume >= 0 ? h.volume : 0;

    // Moves: last close vs the close n trading days earlier; the index over the same two dates.
    const idxByDate = new Map(index.map((b) => [sydDate(b.t), b.close]));
    const moves: Move[] = [1, 5, 20].map((n) => {
      if (stock.length <= n) return { days: n, stock_pct: null, asx200_pct: null, relative_pct: null, from: null, to: null };
      const end = stock[stock.length - 1]!;
      const start = stock[stock.length - 1 - n]!;
      const s = pct(end.close, start.close);
      const i0 = idxByDate.get(sydDate(start.t));
      const i1 = idxByDate.get(sydDate(end.t));
      const ix = i0 && i1 ? pct(i1, i0) : null;
      return { days: n, stock_pct: s, asx200_pct: ix, relative_pct: ix === null ? null : round(s - ix, 2), from: sydDate(start.t), to: sydDate(end.t) };
    });
    let fall: { date: string; pct: number } | null = null;
    const recent = stock.slice(-31);
    for (let i = 1; i < recent.length; i++) {
      const p = pct(recent[i]!.close, recent[i - 1]!.close);
      if (p < 0 && (!fall || p < fall.pct)) fall = { date: sydDate(recent[i]!.t), pct: p };
    }

    // Announcements: price-sensitive ones, plus any that mention a cyber or data incident, from the last 90 days.
    const cutoff = this.now() - 90 * 86_400_000;
    const items = ((ann.body as { data?: { items?: { date: string; headline: string; announcementType: string; isPriceSensitive: boolean }[] } })?.data?.items ?? [])
      .filter((a) => Date.parse(a.date) >= cutoff)
      .filter((a) => a.isPriceSensitive || /cyber|incident|breach|unauthori[sz]ed|ransom|data security|outage/i.test(a.headline))
      .slice(0, 5)
      .map((a) => ({ date: a.date.slice(0, 10), headline: a.headline, type: a.announcementType, price_sensitive: !!a.isPriceSensitive }));

    const capUsd = round(h.marketCap * fx, 2);
    const volUsd = round(volume * h.priceLast * fx, 2);
    const asOf = new Date(this.now()).toISOString();

    const moveText = moves
      .filter((m) => m.stock_pct !== null)
      .map((m) => `${m.days}d ${fmtPct(m.stock_pct)} vs ASX 200 ${fmtPct(m.asx200_pct)}`)
      .join('; ');
    const parts = [
      `${company} (ASX: ${ticker}) last A$${h.priceLast}. Market cap A$${big(h.marketCap)} = US$${big(capUsd)} at AUD/USD ${fx}.`,
      `Volume today ${volume.toLocaleString('en-US')} shares (US$${big(volUsd)}).`,
      ratiosText(yq, fund, 'A$').replace(/A\$ /g, 'A$'),
      moveText ? `Share price vs S&P/ASX 200 (same trading days): ${moveText}.` : 'Price history unavailable right now.',
      fall ? `Largest one-day fall in the last 30 trading days: ${fmtPct(fall.pct)} on ${fall.date}.` : '',
      items.length
        ? `Recent price-sensitive or incident-related ASX announcements: ${items.map((a) => `${a.date} "${a.headline}"`).join('; ')}.`
        : 'No price-sensitive or incident-related ASX announcements in the last 90 days.',
      'These are price moves only; they do not show what caused them.',
    ].filter(Boolean);
    if (parentOf) parts.unshift(`"${parentOf}" is not listed itself; figures are for its listed owner.`);
    const metrics = parts.join(' ');

    const confidence = stock.length && index.length ? 1 : 0.9;
    return {
      asset: `${company} (ASX: ${ticker})`,
      asset_query: asset,
      kind: 'asx',
      ticker,
      company,
      exchange: 'ASX',
      ...(parentOf ? { parent_of: parentOf } : {}),
      market_cap_usd: capUsd,
      volume_24h_usd: volUsd,
      market_cap_aud: h.marketCap,
      price_aud: h.priceLast,
      volume_shares: volume,
      aud_usd: fx,
      moves,
      largest_daily_fall: fall,
      announcements: items,
      metrics,
      as_of: asOf,
      sources: [
        { name: 'ASX market data (asx.com.au)', url: `https://www.asx.com.au/markets/company/${ticker.toLowerCase()}` },
        { name: 'ASX announcements', url: `https://www.asx.com.au/markets/trade-our-cash-market/announcements.${ticker.toLowerCase()}` },
        { name: 'Yahoo Finance daily closes and AUD/USD', url: `https://finance.yahoo.com/quote/${ticker}.AX/history` },
      ],
      confidence,
      explanation:
        `Market cap and volume for ${ticker} from the ASX's market data, converted at AUD/USD ${fx} (Yahoo Finance). ` +
        (confidence === 1
          ? 'Share-price moves from daily closes, compared with the S&P/ASX 200 over the same trading days.'
          : 'Daily price history was unavailable, so the moves are missing; the market cap and volume are unaffected.'),
    };
  }
}

function titleCase(s: string): string {
  return s
    .toLowerCase()
    .replace(/\b([a-z])/g, (c) => c.toUpperCase());
}

export function registerAsxFinancialMiner(
  app: FastifyInstance,
  miner: AsxFinancialMiner,
  opts: { apiKey: string | null; yaml: string | null; stats?: MinerStats | null; logger: Logger; ratePerSec?: number; now?: () => number },
): void {
  const now = opts.now ?? Date.now;
  const allow = makeRateLimiter(opts.ratePerSec ?? 5, now);

  app.get<{ Querystring: { asset?: string; metric?: string; period?: string; question?: string } }>('/telegraph/miner/asx-financial', async (req, reply) => {
    if (opts.apiKey) {
      const got = req.headers['x-api-key'];
      if (typeof got !== 'string' || !sameKey(got, opts.apiKey)) return reply.code(401).send({ error: 'Missing or wrong X-API-Key' });
    }
    if (!allow(req.ip)) return reply.code(429).send({ error: 'Too many requests; slow down' });
    const r = await miner.quote(req.query.asset, { metric: req.query.metric, period: req.query.period, question: req.query.question });
    const ok = r.status === 200;
    opts.stats?.note(ok ? (r.body as AsxAnswer).ticker : null, ok, now());
    opts.logger.info(
      { asset: req.query.asset, metric: req.query.metric, period: req.query.period, question: req.query.question, status: r.status, ticker: ok ? (r.body as AsxAnswer).ticker : undefined, market_cap_usd: ok ? (r.body as AsxAnswer).market_cap_usd : undefined },
      'telegraph asx miner request',
    );
    return reply.code(r.status).send(r.body);
  });

  app.get('/telegraph/miner/asx-financial/health', async () => ({
    ok: true,
    intent: ASX_MINER_INTENT,
    exchange: 'ASX',
    auth: opts.apiKey ? 'X-API-Key' : 'none',
  }));

  app.get('/telegraph/miner-asx.yaml', async (_req, reply) => {
    if (!opts.yaml) return reply.code(404).send({ error: 'No ASX miner YAML on this deployment' });
    return reply.type('text/yaml; charset=utf-8').send(opts.yaml);
  });
}
