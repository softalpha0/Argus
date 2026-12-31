/**
 * Centralised-exchange order books for the plain-English liquidity miner: best bid and ask, the spread, the depth
 * within 1% of the mid price and, for a stated size, the average fill price and slippage from walking the book.
 * Every book is read from the exchange's own public API, which needs no key. When the exchange asked for can't be
 * reached, the answer says so; another exchange is never used in its place.
 */

export type Fetch = (url: string, init?: { headers?: Record<string, string>; signal?: AbortSignal }) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

type Level = [price: number, size: number];
export interface Book {
  bids: Level[];
  asks: Level[];
}

interface Exchange {
  key: string;
  name: string;
  /** Quote currency used when the question names only the base asset. */
  defaultQuote: string;
  url: (base: string, quote: string) => string;
  parse: (body: unknown) => Book | null;
  /** The API's own host, named in answers and in errors. */
  host: string;
  /** Extra hosts tried in order, all the same exchange's own (Binance's market-data mirror). */
  mirrors?: ((base: string, quote: string) => string)[];
}

const lv = (rows: unknown): Level[] =>
  Array.isArray(rows) ? rows.map((r) => [Number((r as unknown[])[0]), Number((r as unknown[])[1])] as Level).filter(([p, q]) => p > 0 && q > 0) : [];
const plain = (body: unknown): Book | null => {
  const b = body as { bids?: unknown; asks?: unknown };
  return b && Array.isArray(b.bids) && Array.isArray(b.asks) ? { bids: lv(b.bids), asks: lv(b.asks) } : null;
};
const kraken = (s: string) => (s === 'BTC' ? 'XBT' : s);

export const EXCHANGES: Record<string, Exchange> = {
  binance: {
    key: 'binance',
    name: 'Binance',
    defaultQuote: 'USDT',
    host: 'api.binance.com',
    url: (b, q) => `https://api.binance.com/api/v3/depth?symbol=${b}${q}&limit=5000`,
    mirrors: [(b, q) => `https://data-api.binance.vision/api/v3/depth?symbol=${b}${q}&limit=5000`],
    parse: plain,
  },
  coinbase: {
    key: 'coinbase',
    name: 'Coinbase',
    defaultQuote: 'USD',
    host: 'api.exchange.coinbase.com',
    url: (b, q) => `https://api.exchange.coinbase.com/products/${b}-${q}/book?level=2`,
    parse: plain,
  },
  kraken: {
    key: 'kraken',
    name: 'Kraken',
    defaultQuote: 'USD',
    host: 'api.kraken.com',
    url: (b, q) => `https://api.kraken.com/0/public/Depth?pair=${kraken(b)}${kraken(q)}&count=500`,
    parse: (body) => {
      const r = (body as { error?: string[]; result?: Record<string, unknown> }).result;
      const first = r ? Object.values(r)[0] : null;
      return first ? plain(first) : null;
    },
  },
  okx: {
    key: 'okx',
    name: 'OKX',
    defaultQuote: 'USDT',
    host: 'www.okx.com',
    url: (b, q) => `https://www.okx.com/api/v5/market/books-full?instId=${b}-${q}&sz=5000`,
    parse: (body) => {
      const d = (body as { data?: unknown[] }).data?.[0];
      return d ? plain(d) : null;
    },
  },
  bybit: {
    key: 'bybit',
    name: 'Bybit',
    defaultQuote: 'USDT',
    host: 'api.bybit.com',
    url: (b, q) => `https://api.bybit.com/v5/market/orderbook?category=spot&symbol=${b}${q}&limit=200`,
    parse: (body) => {
      const r = (body as { result?: { b?: unknown; a?: unknown } }).result;
      return r && Array.isArray(r.b) && Array.isArray(r.a) ? { bids: lv(r.b), asks: lv(r.a) } : null;
    },
  },
  bitstamp: {
    key: 'bitstamp',
    name: 'Bitstamp',
    defaultQuote: 'USD',
    host: 'www.bitstamp.net',
    url: (b, q) => `https://www.bitstamp.net/api/v2/order_book/${b.toLowerCase()}${q.toLowerCase()}/`,
    parse: plain,
  },
  kucoin: {
    key: 'kucoin',
    name: 'KuCoin',
    defaultQuote: 'USDT',
    host: 'api.kucoin.com',
    url: (b, q) => `https://api.kucoin.com/api/v1/market/orderbook/level2_100?symbol=${b}-${q}`,
    parse: (body) => {
      const d = (body as { data?: unknown }).data;
      return d ? plain(d) : null;
    },
  },
};

const EXCHANGE_WORDS: [RegExp, string][] = [
  [/\bbinance(?:\.com)?\b(?!\s+smart\s+chain)/i, 'binance'],
  [/\bcoinbase(?:\s+(?:pro|exchange|advanced))?\b/i, 'coinbase'],
  [/\bkraken\b/i, 'kraken'],
  [/\bokx\b|\bokex\b/i, 'okx'],
  [/\bbybit\b/i, 'bybit'],
  [/\bbitstamp\b/i, 'bitstamp'],
  [/\bkucoin\b/i, 'kucoin'],
];

/** Exchanges Argus can't read: named so the answer can say so instead of using another one. */
const OTHER_EXCHANGES = /\b(bitfinex|gemini|huobi|htx|gate\.?io|mexc|bitget|crypto\.com|upbit|bithumb|bitmex|deribit|hyperliquid)\b/i;

export function exchangeFromText(text: string): { key: string } | { unsupported: string } | null {
  for (const [re, key] of EXCHANGE_WORDS) if (re.test(text)) return { key };
  const other = OTHER_EXCHANGES.exec(text);
  return other ? { unsupported: other[1]! } : null;
}

const QUOTES = ['USDT', 'USDC', 'FDUSD', 'USD', 'EUR', 'GBP', 'BTC', 'ETH', 'DAI'];
const USD_LIKE = new Set(['USD', 'USDT', 'USDC', 'FDUSD', 'DAI']);
const BASES = /\b(BTC|XBT|ETH|SOL|XRP|BNB|DOGE|ADA|AVAX|LTC|LINK|DOT|TRX|TON|MATIC|POL|SHIB|PEPE|ARB|OP|SUI|APT|NEAR|ATOM|UNI|AAVE|BCH|ETC|XLM|FIL|HBAR|ICP|INJ|SEI|TIA|WIF|BONK)\b/i;
const NAMES: Record<string, string> = { bitcoin: 'BTC', ether: 'ETH', ethereum: 'ETH', solana: 'SOL', ripple: 'XRP', dogecoin: 'DOGE', cardano: 'ADA', litecoin: 'LTC' };

/** "BTC-USDT", "BTC/USD", "BTCUSDT", "ETH" or "bitcoin" -> base and quote (quote null when not stated). */
export function pairFromText(text: string): { base: string; quote: string | null } | null {
  const t = text.toUpperCase();
  for (const pair of t.matchAll(/\b([A-Z0-9]{2,10})\s*[/\-_]\s*([A-Z]{3,5})\b/g)) {
    if (QUOTES.includes(pair[2]!) && !['BID', 'ASK', 'BUY', 'SELL'].includes(pair[1]!)) return { base: pair[1] === 'XBT' ? 'BTC' : pair[1]!, quote: pair[2]! };
  }
  const glued = new RegExp(`\\b([A-Z0-9]{2,10}?)(${QUOTES.join('|')})\\b`).exec(t);
  if (glued && BASES.test(glued[1]!)) return { base: glued[1] === 'XBT' ? 'BTC' : glued[1]!, quote: glued[2]! };
  const base = BASES.exec(t);
  if (base) return { base: base[1]!.toUpperCase() === 'XBT' ? 'BTC' : base[1]!.toUpperCase(), quote: null };
  for (const [name, sym] of Object.entries(NAMES)) if (new RegExp(`\\b${name}\\b`, 'i').test(text)) return { base: sym, quote: null };
  return null;
}

export interface BookStats {
  best_bid: number;
  best_ask: number;
  mid: number;
  spread: number;
  spread_bps: number;
  /** Quote-currency value of the bids within 1% below the mid, and of the asks within 1% above it. */
  bid_depth_1pct: number;
  ask_depth_1pct: number;
  /** False when the public book the exchange returns stops before 1% away on that side (the figure is then a floor). */
  bid_depth_complete: boolean;
  ask_depth_complete: boolean;
  levels: { bids: number; asks: number };
}

export function bookStats(book: Book): BookStats | null {
  const bids = [...book.bids].sort((a, b) => b[0] - a[0]);
  const asks = [...book.asks].sort((a, b) => a[0] - b[0]);
  if (!bids.length || !asks.length) return null;
  const bb = bids[0]![0];
  const ba = asks[0]![0];
  const mid = (bb + ba) / 2;
  const lo = mid * 0.99;
  const hi = mid * 1.01;
  const bd = bids.filter(([p]) => p >= lo).reduce((s, [p, q]) => s + p * q, 0);
  const ad = asks.filter(([p]) => p <= hi).reduce((s, [p, q]) => s + p * q, 0);
  return {
    best_bid: bb,
    best_ask: ba,
    mid,
    spread: ba - bb,
    spread_bps: ((ba - bb) / mid) * 10_000,
    bid_depth_1pct: bd,
    ask_depth_1pct: ad,
    bid_depth_complete: bids[bids.length - 1]![0] < lo,
    ask_depth_complete: asks[asks.length - 1]![0] > hi,
    levels: { bids: bids.length, asks: asks.length },
  };
}

export interface Fill {
  side: 'sell' | 'buy';
  base_amount: number;
  quote_amount: number;
  average_price: number;
  /** Below the mid for a sale, above it for a purchase. */
  slippage_bps: number;
  /** Against the best price on that side. */
  slippage_vs_best_bps: number;
  worst_price: number;
  levels_used: number;
  filled: boolean;
}

/** Walk one side of the book for a sale (hitting bids) or a purchase (lifting asks), by base amount or quote value. */
export function walkBook(book: Book, side: 'sell' | 'buy', size: { base?: number; quote?: number }): Fill | null {
  const levels = side === 'sell' ? [...book.bids].sort((a, b) => b[0] - a[0]) : [...book.asks].sort((a, b) => a[0] - b[0]);
  const stats = bookStats(book);
  if (!stats || !levels.length) return null;
  let base = 0;
  let quote = 0;
  let used = 0;
  let worst = levels[0]![0];
  for (const [p, q] of levels) {
    const leftBase = size.base !== undefined ? size.base - base : (size.quote! - quote) / p;
    if (leftBase <= 1e-12) break;
    const take = Math.min(q, leftBase);
    base += take;
    quote += take * p;
    used++;
    worst = p;
  }
  const want = size.base !== undefined ? size.base : size.quote!;
  const got = size.base !== undefined ? base : quote;
  if (base <= 0) return null;
  const avg = quote / base;
  const best = levels[0]![0];
  const sign = side === 'sell' ? 1 : -1;
  return {
    side,
    base_amount: base,
    quote_amount: quote,
    average_price: avg,
    slippage_bps: (sign * (stats.mid - avg) / stats.mid) * 10_000,
    slippage_vs_best_bps: (sign * (best - avg) / best) * 10_000,
    worst_price: worst,
    levels_used: used,
    filled: got >= want * (1 - 1e-9),
  };
}

export class OrderBooks {
  private readonly fetch: Fetch;
  private readonly cache = new Map<string, { at: number; book: Book; host: string }>();
  constructor(opts: { fetch?: Fetch; now?: () => number } = {}) {
    this.fetch = opts.fetch ?? ((url, init) => fetch(url, init as RequestInit) as never);
    this.now = opts.now ?? Date.now;
  }
  private readonly now: () => number;

  /** The exchange's public book, or why it couldn't be read. Cached for 3 seconds. */
  async book(ex: Exchange, base: string, quote: string): Promise<{ ok: true; book: Book; host: string } | { ok: false; status: number; error: string }> {
    const key = `${ex.key}:${base}:${quote}`;
    const hit = this.cache.get(key);
    if (hit && this.now() - hit.at < 3000) return { ok: true, book: hit.book, host: hit.host };
    const urls = [ex.url(base, quote), ...(ex.mirrors ?? []).map((m) => m(base, quote))];
    let why = '';
    let notListed = false;
    for (const url of urls) {
      const host = new URL(url).host;
      try {
        const res = await this.fetch(url, { headers: { 'User-Agent': 'ArgusMiner/1.0 (+https://github.com/softalpha0/Argus)', Accept: 'application/json' }, signal: AbortSignal.timeout(8000) });
        const body = await res.json().catch(() => null);
        const book = res.ok ? ex.parse(body) : null;
        if (book && book.bids.length && book.asks.length) {
          this.cache.set(key, { at: this.now(), book, host });
          if (this.cache.size > 200) this.cache.clear();
          return { ok: true, book, host };
        }
        if (res.status === 400 || res.status === 404 || (res.ok && !book) || /invalid|not exist|unknown|doesn't exist|not found/i.test(JSON.stringify(body ?? ''))) notListed = true;
        why = res.status === 451 || res.status === 403 ? `HTTP ${res.status}: ${ex.name} refuses requests from the region of Argus's server` : `HTTP ${res.status}`;
      } catch (err) {
        why = (err as Error).name === 'TimeoutError' ? 'no answer within 8 seconds' : (err as Error).message;
      }
    }
    if (notListed) return { ok: false, status: 404, error: `${ex.name} has no ${base}/${quote} market on its public API (${why}), so there is no order book to read` };
    return { ok: false, status: 503, error: `${ex.name}'s public order book could not be reached (${why}). Argus did not use another exchange in its place; ask again later, or name another exchange (Coinbase, Kraken, OKX, Bitstamp, KuCoin or Binance)` };
  }
}

export { USD_LIKE };
