/**
 * LIQUIDITY_DEPTH_VERIFY_GENERAL, keyless and plain-English: the same pool reading as the keyed liquidity miner
 * (on-chain on Ethereum, Base and Arbitrum; the DexScreener index elsewhere), but it also takes the whole question
 * ("How much liquidity is in the WETH/USDC 0.05% Uniswap v3 pool on Ethereum?") and answers with a full sentence.
 */
import type { FastifyInstance } from 'fastify';
import type { Logger } from 'pino';
import { normalizeChain, PoolLiquidityMiner, type LiquidityAnswer, type PoolsRead } from './poolLiquidity.js';
import { bookStats, EXCHANGES, exchangeFromText, OrderBooks, pairFromText, USD_LIKE, walkBook, type Fill } from './orderBook.js';
import { fmt, legsFor, pctFmt, quoteTrade, readTrade, type TradeAsk, type TradeQuote } from './poolTrade.js';
import type { IndexedAnswer } from './poolIndex.js';
import { fail, loadYamls, pick, plainRouter, serveYamls, unquote, utcStamp, type Query, type Result } from './plainRoutes.js';

export const POOL_DEPTH_YAMLS = ['miner-pool-depth.yaml'] as const;
export const loadPoolDepthYamls = (dir: string) => loadYamls(dir, POOL_DEPTH_YAMLS);

const CHAIN_WORDS: [RegExp, string][] = [
  [/\barbitrum(\s+one)?\b|\barb1\b/i, 'arbitrum'],
  [/\bon\s+base\b|\bbase\s+(chain|network|mainnet|l2)\b|\(base\)|^base$/i, 'base'],
  [/\bsolana\b|\bsol\s+chain\b/i, 'solana'],
  [/\bavalanche\b|\bavax\s+c[- ]?chain\b/i, 'avalanche'],
  [/\bbsc\b|\bbnb(\s+smart)?\s+chain\b|\bbinance\s+smart\s+chain\b/i, 'bsc'],
  [/\bpolygon\b|\bmatic\s+chain\b/i, 'polygon'],
  [/\boptimism\b|\bop\s+mainnet\b/i, 'optimism'],
  [/\bethereum\b|\beth\s+mainnet\b|\bmainnet\b/i, 'ethereum'],
];

const DEX_WORDS =
  /\b(uniswap(\s*v[234])?|uni\s*v[234]|aerodrome(\s+slipstream)?|slipstream|sushi\s*swap|sushi|pancake\s*swap(\s*v[23])?|curve|balancer|raydium|orca|whirlpool|meteora|trader\s*joe|camelot|velodrome|quickswap|pump\s*swap)\b/i;

const EVM_ADDR = /\b0x[0-9a-fA-F]{40}\b/;
const POOL_ID = /\b0x[0-9a-fA-F]{64}\b/;
const POOL_ID_RE = /^0x[0-9a-fA-F]{64}$/;
const SOL_ADDR = /\b[1-9A-HJ-NP-Za-km-z]{32,44}\b/;

/** The chain named in a question, or null. */
export function chainFromText(text: string): string | null {
  for (const [re, key] of CHAIN_WORDS) if (re.test(text)) return key;
  return null;
}

/** Words that look like one side of "A/B" or "A-B" but are not tokens ("bid-ask depth", "buy/sell", "x-y"). */
const NOT_PAIR = new Set(
  'bid|ask|buy|sell|in|out|v2|v3|v4|pool|pair|x|y|peer|end|one|two|real|long|short|high|low|mid|cross|side|price|order|time|day|year|on|off|up|down|multi|non|pre|post|re|co|and|or|l1|l2|layer|per|plain|well|so|self|step|trade|swap|maker|taker|spot|depth|book|order|quote|base|risk|reward|slippage|impact|liquidity|best|worst|top|max|min|1|2'.split('|'),
);

/** The pool named in a question: an address, or "A/B" with any fee tier and DEX it states. */
export function poolFromText(text: string): string | null {
  const id = POOL_ID.exec(text);
  if (id) return id[0];
  const evm = EVM_ADDR.exec(text);
  if (evm) return evm[0];
  const pairRe = /(?:^|[\s(“"'])\$?([A-Za-z][A-Za-z0-9.]{0,11})\s*[/\-]\s*\$?([A-Za-z][A-Za-z0-9.]{0,11})(?=$|[\s),.?!”"':;])/g;
  for (let pair = pairRe.exec(text); pair; pair = pairRe.exec(text)) {
    const a = pair[1]!;
    const b = pair[2]!;
    if (!NOT_PAIR.has(a.toLowerCase()) && !NOT_PAIR.has(b.toLowerCase())) {
      const fee = /(\d+(?:\.\d+)?)\s*%/.exec(text);
      const dex = DEX_WORDS.exec(text);
      return [`${a.toUpperCase()}/${b.toUpperCase()}`, fee ? `${fee[1]}%` : '', dex ? dex[0] : ''].filter(Boolean).join(' ');
    }
    pairRe.lastIndex = pair.index + 1;
  }
  const sol = SOL_ADDR.exec(text);
  if (sol && /\d/.test(sol[0]) && /[a-z]/.test(sol[0]) && /[A-Z]/.test(sol[0])) return sol[0];
  return null;
}

const usd = (n: number) => `$${n.toLocaleString('en-US', { maximumFractionDigits: 2, minimumFractionDigits: 2 })}`;
const short = (a: string) => (a.length > 14 ? `${a.slice(0, 6)}…${a.slice(-4)}` : a);

type Answer = (LiquidityAnswer | IndexedAnswer) & Record<string, unknown>;

const DEX_NAMES: Record<string, string> = {
  uniswap: 'Uniswap', pancakeswap: 'PancakeSwap', sushiswap: 'SushiSwap', aerodrome: 'Aerodrome', velodrome: 'Velodrome',
  raydium: 'Raydium', orca: 'Orca', meteora: 'Meteora', traderjoe: 'Trader Joe', quickswap: 'QuickSwap', camelot: 'Camelot',
  pumpswap: 'PumpSwap', curve: 'Curve', balancer: 'Balancer',
};
/** "traderjoe v2.1" -> "Trader Joe v2.1"; names that are already cased are kept. */
export const dexName = (d: string) => d.replace(/^[a-z]+/, (w) => DEX_NAMES[w] ?? w.charAt(0).toUpperCase() + w.slice(1));

/** "Chainlink ETH/USD on Ethereum (0x5f4e…)" -> one short phrase for all the prices used. */
function priceSources(tokens: { price_source: string }[]): string {
  const names = [...new Set(tokens.map((t) => t.price_source.replace(/\s*\(0x[0-9a-fA-F]+\)\s*$/, '')))];
  if (names.every((n) => n.startsWith('Chainlink'))) return "Chainlink's on-chain USD price feeds";
  return names.join(' and ');
}

/** One full sentence: figure, unit, pool, chain, time and source. */
export function poolSentence(a: Answer): string {
  const pair = a.tokens.map((t) => t.symbol).join('/');
  const fee = 'fee_bps' in a && typeof a.fee_bps === 'number' ? ` ${Number((a.fee_bps / 100).toPrecision(4))}%` : '';
  const what = `The ${dexName(a.dex)}${fee} ${pair} pool (${short(String(a.pool))}) on ${a.chain}`;
  const when = utcStamp(Date.parse(a.as_of));
  if ('block_number' in a && typeof a.block_number === 'number') {
    const sources = priceSources((a as LiquidityAnswer).tokens);
    return `${what} holds ${usd(a.liquidity_usd)} in total liquidity (US dollars), read on-chain at block ${a.block_number.toLocaleString('en-US')} on ${when} and priced with ${sources}.`;
  }
  return `${what} holds ${usd(a.liquidity_usd)} in total liquidity (US dollars) as of ${when}, according to the ${String((a as IndexedAnswer).source)} pool index.`;
}

const CEX_WORDS = /\b(order[- ]?book|orderbook|cex|centrali[sz]ed exchange|exchange|bid[- ]ask|best bid|best ask)\b/i;

/** Everything in the request that can describe the trade: the question, plus any size or side fields. */
function tradeText(q: Query, question: string | null): string {
  const parts = [question, pick(q, 'amount', 'size', 'trade_size', 'notional', 'size_usd'), pick(q, 'side', 'direction')];
  const sizeUsd = pick(q, 'size_usd');
  if (sizeUsd && /^\d/.test(sizeUsd)) parts.push(`$${sizeUsd}`);
  return parts.filter(Boolean).join(' ');
}

export class PoolDepth {
  private readonly books: OrderBooks;
  constructor(
    private readonly miner: PoolLiquidityMiner = new PoolLiquidityMiner(),
    opts: { books?: OrderBooks; now?: () => number } = {},
  ) {
    this.books = opts.books ?? new OrderBooks({ now: opts.now });
    this.now = opts.now ?? Date.now;
  }
  private readonly now: () => number;

  async quote(q: Query): Promise<Result> {
    const question = pick(q, 'question', 'q', 'query');
    let pool = pick(q, 'pool', 'pool_address', 'address', 'pair', 'market', 'symbol');
    let chain = pick(q, 'chain', 'network', 'blockchain', 'exchange', 'venue');
    if (pool) pool = unquote(pool);
    const all = [question, pool, chain].filter(Boolean).join(' ');
    const ttext = tradeText(q, question ?? (pool && pool.length > 40 ? pool : null));
    const trade = readTrade(ttext);

    // A centralised exchange: named, or an exchange pair asked about with no chain or DEX in sight.
    const ex = exchangeFromText(chain ?? '') ?? exchangeFromText(question ?? '') ?? exchangeFromText(pool ?? '');
    const dexy = DEX_WORDS.test(all) || /\bpool\b/i.test(all) || EVM_ADDR.test(all) || /\b(bsc|bnb\s+chain|binance\s+smart\s+chain|pancake)/i.test(all);
    const blockchain = chain && !exchangeFromText(chain) ? chain : chainFromText(question ?? '');
    if (ex && !dexy) return this.exchange(ex, all, trade);
    if (!ex && !dexy && !blockchain && (CEX_WORDS.test(all) || (pool && pairFromText(pool) && /[-/]?(USDT|USD|USDC|EUR)$/i.test(pool.replace(/\s/g, ''))))) {
      return this.exchange(null, all, trade);
    }

    // A DEX pool.
    if (pool && pool.length > 40 && /\s/.test(pool) && !EVM_ADDR.test(pool)) {
      chain = chain ?? chainFromText(pool);
      pool = poolFromText(pool) ?? pool;
    }
    if (chain && exchangeFromText(chain)) chain = chainFromText(question ?? '') ?? (/binance/i.test(chain) ? 'bsc' : null);
    if (question) {
      pool = pool ?? poolFromText(question);
      chain = chain ?? chainFromText(question);
    }
    // "a $250,000 swap of USDC into ETH on Uniswap v3": the pair comes from the trade.
    if (!pool && trade?.from && trade.to) {
      const fee = /(\d+(?:\.\d+)?)\s*%/.exec(question ?? '');
      const dex = DEX_WORDS.exec(question ?? '');
      pool = [`${trade.from.toUpperCase()}/${trade.to.toUpperCase()}`, fee ? `${fee[1]}%` : '', dex ? dex[0] : ''].filter(Boolean).join(' ');
    }
    // Only one token named ("selling 200 WETH on Uniswap on Arbitrum"): its pools against USDC (WETH for a stablecoin).
    let pairNote = '';
    const one = trade ? (trade.from ?? trade.token ?? trade.usdToken) : null;
    if (!pool && one && chain) {
      const other = /^(USDC|USDT|DAI|USDBC)$/i.test(one) ? 'WETH' : 'USDC';
      const dex = DEX_WORDS.exec(question ?? '');
      pool = [`${one.toUpperCase()}/${other}`, dex ? dex[0] : ''].filter(Boolean).join(' ');
      pairNote = ` No pair was named, so Argus quoted ${one.toUpperCase()} against ${other}, the usual pair.`;
    }
    if (!chain && pool && !pool.startsWith('0x') && SOL_ADDR.test(pool) && !/\s|\//.test(pool)) chain = 'solana';
    if (!pool) return fail(400, 'Name the pool: its address, or its token pair such as "WETH/USDC 0.05% Uniswap v3"; or, for an exchange, the pair and the exchange such as "BTC-USDT on Binance"');
    if (!chain) return fail(400, `Name the chain the pool is on (Ethereum, Base, Arbitrum, Solana, Avalanche, BNB Chain, Polygon or OP Mainnet) for "${pool}"`);

    const key = normalizeChain(chain);
    if (key && !POOL_ID_RE.test(pool)) {
      const read = await this.miner.readPools(key, pool);
      if ('measured' in read) return this.onChain(read, pool, trade, pairNote);
    }
    // Pools Argus can't read on-chain (other chains, v4 ids, tokens without a feed): total liquidity from the index.
    const r = await this.miner.quote(pool, chain);
    if (r.status !== 200) return { status: r.status, body: r.body as Record<string, unknown> };
    const body = r.body as Answer;
    const sentence = poolSentence(body);
    const note = trade ? ' Argus quotes trades by size on-chain on Ethereum, Base and Arbitrum only, so for this pool it gives the total liquidity and no slippage figure.' : '';
    return { status: 200, body: { ...body, answer: sentence + note } };
  }

  /** On-chain: total value of the deepest pool, plus the trade asked about (or $10k and $100k trades both ways). */
  private async onChain(read: PoolsRead, poolQuery: string, trade: TradeAsk | null, pairNote = ''): Promise<Result> {
    const r = await this.miner.answerFrom(read, poolQuery);
    if (r.status !== 200) return { status: r.status, body: r.body as Record<string, unknown> };
    const base = r.body as LiquidityAnswer;
    const deepest = read.measured.find((m) => m.shape.address.toLowerCase() === base.pool.toLowerCase()) ?? read.measured[0]!;
    const total = poolSentence(base as Answer);
    const when = utcStamp(this.now());

    if (trade) {
      const legs = legsFor(trade, deepest);
      if ('error' in legs) return fail(400, `${legs.error}; name a trade in one of them, such as "selling 50 ${deepest.shape.tokens[0]!.symbol}"`);
      if (!legs.length) return { status: 200, body: { ...base, answer: total } };
      // Quote each leg on every pool the name matched (up to 8), and use the one that returns the most.
      const candidates = read.measured.slice(0, 8);
      const quotes: TradeQuote[] = [];
      const problems: string[] = [];
      for (const leg of legs) {
        const tokenIn = deepest.shape.tokens[leg.inIdx]!.address.toLowerCase();
        const per = await Promise.all(
          candidates.map(async (c) => {
            const idx = c.shape.tokens.findIndex((t) => t.address.toLowerCase() === tokenIn);
            if (idx < 0 || c.shape.tokens.length !== 2) return null;
            return quoteTrade(read.primary, read.chain, c, idx, leg.amount, read.block);
          }),
        );
        const ok = per.filter((x): x is TradeQuote => !!x && !('error' in x));
        per.forEach((x) => x && 'error' in x && problems.push(x.error));
        if (ok.length) quotes.push({ ...ok.sort((a, b) => b.amount_out - a.amount_out)[0]!, ...(leg.note ? { note: leg.note } : {}) });
      }
      if (!quotes.length) return fail(422, `Could not quote this trade on ${read.chain.name}: ${problems[0] ?? 'no pool could be quoted'}`);
      const n = candidates.length;
      const totalOf = (addr: string) => read.measured.find((m) => m.shape.address.toLowerCase() === addr.toLowerCase())?.total ?? null;
      for (const t of quotes) t.pool_liquidity_usd = totalOf(t.pool);
      const lines = quotes.map((t) => tradeSentence(t, read.chain.name, n > 1 ? n : 0, read.named?.dex ?? null));
      const same = quotes.every((t) => t.pool.toLowerCase() === base.pool.toLowerCase());
      const totals = same
        ? total
        : `${[...new Map(quotes.map((t) => [t.pool.toLowerCase(), t])).values()].map((t) => `The quoted ${dexName(t.dex)}${t.fee_pct !== null ? ` ${t.fee_pct}%` : ''} pool holds ${t.pool_liquidity_usd == null ? 'an unknown amount' : usd(t.pool_liquidity_usd)} in total liquidity.`).join(' ')} For comparison, the deepest of them: ${total.charAt(0).toLowerCase()}${total.slice(1)}`;
      const answer = `${lines.join(' ')} Quoted on-chain at block ${read.block.toLocaleString('en-US')} on ${when}.${pairNote} ${totals}`;
      return { status: 200, body: { ...base, trade: quotes.length === 1 ? quotes[0] : undefined, trades: quotes, pools_compared: n, answer, method: `${base.method}; trade quoted with ${quotes[0]!.method} at the same block` } };
    }

    // No size: the cost of $10,000 and $100,000 trades in each direction on the deepest pool.
    const px = deepest.priced.tokens.map((t) => t.price_usd);
    const sizes = [10_000, 100_000];
    const rows = await Promise.all(
      sizes.flatMap((usdSize) => [0, 1].map(async (i) => ({ usdSize, i, q: await quoteTrade(read.primary, read.chain, deepest, i, usdSize / px[i]!, read.block) }))),
    );
    const good = rows.filter((x) => !('error' in x.q)) as { usdSize: number; i: number; q: TradeQuote }[];
    if (!good.length) return { status: 200, body: { ...base, answer: `${total} ${deepest.shape.dex} pools can't be quoted by trade size, so no price impact is given.` } };
    const unit = good[0]!.q.price_unit;
    const baseSym = unit.split(' per ')[1]!;
    const at = (size: number, sell: boolean) => good.find((g) => g.usdSize === size && g.q.side.startsWith(sell ? 'sell' : 'buy'))?.q;
    const s10 = at(10_000, true);
    const b10 = at(10_000, false);
    const spreadBps = s10 && b10 ? ((b10.average_price - s10.average_price) / s10.price_before) * 10_000 : null;
    const impacts = sizes.map((size) => ({ size_usd: size, sell: at(size, true) ?? null, buy: at(size, false) ?? null }));
    const fee = good[0]!.q.fee_pct;
    const parts = impacts
      .map((x) => `${x.sell ? `selling $${x.size_usd.toLocaleString('en-US')} of ${baseSym} moves the price ${pctFmt(x.sell.price_impact_pct)}` : ''}${x.sell && x.buy ? ' and ' : ''}${x.buy ? `buying $${x.size_usd.toLocaleString('en-US')} moves it ${pctFmt(x.buy.price_impact_pct)}` : ''}`)
      .filter(Boolean);
    const spread =
      s10 && b10
        ? ` For a $10,000 trade the effective bid is ${fmt(s10.average_price)} and the effective ask ${fmt(b10.average_price)} ${unit} (a spread of ${Number(spreadBps!.toFixed(1))} bps, fee included), around a pool price of ${fmt(s10.price_before)}.`
        : '';
    const answer = `${total}${spread} Price impact, not counting the ${fee === null ? 'pool fee' : `${fee}% pool fee`}: ${parts.join('; ')}. Quoted on-chain at block ${read.block.toLocaleString('en-US')} with ${good[0]!.q.method}.`;
    return {
      status: 200,
      body: {
        ...base,
        price_unit: unit,
        price_before: s10?.price_before ?? good[0]!.q.price_before,
        effective_bid_10k: s10?.average_price ?? null,
        effective_ask_10k: b10?.average_price ?? null,
        spread_bps_10k: spreadBps === null ? null : Number(spreadBps.toFixed(2)),
        fee_pct: fee,
        impacts: impacts.map((x) => ({ size_usd: x.size_usd, sell_impact_pct: x.sell?.price_impact_pct ?? null, buy_impact_pct: x.buy?.price_impact_pct ?? null, sell_average_price: x.sell?.average_price ?? null, buy_average_price: x.buy?.average_price ?? null })),
        answer,
      },
    };
  }

  /** A centralised exchange's public order book. `ex` null: none named, so the usual one for the quote currency. */
  private async exchange(ex: { key: string } | { unsupported: string } | null, text: string, trade: TradeAsk | null): Promise<Result> {
    if (ex && 'unsupported' in ex) {
      return fail(422, `Argus reads public order books from ${Object.values(EXCHANGES).map((e) => e.name).join(', ')}; ${ex.unsupported} is not one of them, and Argus does not answer with another exchange's book in its place`);
    }
    const pair = pairFromText(text);
    if (!pair) return fail(400, 'Name the market, such as BTC-USDT, and the exchange, such as Binance or Coinbase');
    const named = ex ? EXCHANGES[ex.key]! : null;
    const quote = pair.quote ?? named?.defaultQuote ?? 'USDT';
    const exchange = named ?? (quote === 'USD' || quote === 'EUR' ? EXCHANGES.coinbase! : EXCHANGES.binance!);
    const got = await this.books.book(exchange, pair.base, quote);
    if (!got.ok) return fail(got.status, got.error);
    const st = bookStats(got.book);
    if (!st) return fail(503, `${exchange.name}'s ${pair.base}/${quote} book came back empty`);
    const usdLike = USD_LIKE.has(quote);
    const cur = usdLike ? (quote === 'USD' ? 'US dollars' : `${quote} (counted as US dollars)`) : quote;
    const money = (n: number) => `${n.toLocaleString('en-US', { maximumFractionDigits: 0 })} ${quote}`;
    const when = utcStamp(this.now());
    const floor = (complete: boolean) => (complete ? '' : 'at least ');
    const lines = [
      `On ${exchange.name}, the ${pair.base}/${quote} order book on ${when} has a best bid of ${fmt(st.best_bid)} and a best ask of ${fmt(st.best_ask)} ${quote}, a spread of ${fmt(st.spread)} ${quote} (${Number(st.spread_bps.toPrecision(2))} bps) around a mid price of ${fmt(st.mid)}.`,
      `Within 1% of the mid there are ${floor(st.bid_depth_complete)}${money(st.bid_depth_1pct)} of bids and ${floor(st.ask_depth_complete)}${money(st.ask_depth_1pct)} of asks, ${floor(st.bid_depth_complete && st.ask_depth_complete)}${money(st.bid_depth_1pct + st.ask_depth_1pct)} in all${!st.bid_depth_complete || !st.ask_depth_complete ? ` (the public book ${exchange.name} returns stops before 1% on ${!st.bid_depth_complete && !st.ask_depth_complete ? 'both sides' : !st.bid_depth_complete ? 'the bid side' : 'the ask side'}, so that is a floor)` : ''}.`,
    ];
    const fills: Fill[] = [];
    if (trade) {
      const amt = trade.amount !== null && trade.token && pairFromText(trade.token)?.base === pair.base ? trade.amount : null;
      const usdSize = trade.usd;
      const sides: ('sell' | 'buy')[] = trade.side ? [trade.side] : ['sell', 'buy'];
      for (const side of sides) {
        const f = amt !== null ? walkBook(got.book, side, { base: amt }) : usdSize !== null && usdLike ? walkBook(got.book, side, { quote: usdSize }) : null;
        if (f) fills.push(f);
      }
      if (!fills.length && (amt !== null || usdSize !== null)) lines.push(usdSize !== null && !usdLike ? `The trade size was given in dollars but this market is quoted in ${quote}, so no fill was worked out.` : '');
      for (const f of fills) {
        lines.push(
          `${f.side === 'sell' ? 'Selling' : 'Buying'} ${fmt(f.base_amount)} ${pair.base} (${money(f.quote_amount)}) ${f.filled ? 'would fill' : `would use up the whole public book and fill only ${fmt(f.base_amount)} ${pair.base}`} at an average ${fmt(f.average_price)} ${quote}, ${Number(f.slippage_bps.toFixed(2))} bps ${f.side === 'sell' ? 'below' : 'above'} the mid (${Number(f.slippage_vs_best_bps.toFixed(2))} bps from the best ${f.side === 'sell' ? 'bid' : 'ask'}), across ${f.levels_used} price levels down to ${fmt(f.worst_price)}.`,
        );
      }
    }
    lines.push(`Read from ${exchange.name}'s public order book API (${got.host}), which needs no key${named ? '' : `; no exchange was named, so Argus used ${exchange.name}, the usual venue for ${quote} pairs`}.`);
    const depthUsd = usdLike ? st.bid_depth_1pct + st.ask_depth_1pct : null;
    return {
      status: 200,
      body: {
        liquidity_usd: depthUsd === null ? null : Number(depthUsd.toFixed(2)),
        venue: exchange.name,
        venue_type: 'centralised exchange',
        pair: `${pair.base}/${quote}`,
        best_bid: st.best_bid,
        best_ask: st.best_ask,
        mid: st.mid,
        spread: st.spread,
        spread_bps: Number(st.spread_bps.toFixed(4)),
        bid_depth_1pct: Number(st.bid_depth_1pct.toFixed(2)),
        ask_depth_1pct: Number(st.ask_depth_1pct.toFixed(2)),
        depth_unit: cur,
        depth_complete: st.bid_depth_complete && st.ask_depth_complete,
        ...(fills.length ? { fills } : {}),
        as_of: new Date(this.now()).toISOString(),
        source: `${exchange.name} public order book API (${got.host})`,
        method: 'the exchange\'s public order book, read once; depth is the quote-currency value of resting orders within 1% of the mid; fills walk the book level by level',
        confidence: st.bid_depth_complete && st.ask_depth_complete ? 0.95 : 0.85,
        answer: lines.filter(Boolean).join(' '),
      },
    };
  }
}

/** One full sentence for a trade quote. */
export function tradeSentence(t: TradeQuote, chainName: string, compared: number, dexNamed: string | null = null): string {
  const where = `the ${dexName(t.dex)}${t.fee_pct !== null && !/stable/.test(t.dex) ? ` ${t.fee_pct}%` : ''} ${t.token_in}/${t.token_out} pool (${short(t.pool)}) on ${chainName}`;
  const after = t.price_after !== null ? `, and the pool price moves to ${fmt(t.price_after)} after it` : '';
  const fee = t.fee_pct === null ? '' : ` plus the ${t.fee_pct}% pool fee`;
  const pick = compared ? ` Of the ${compared} ${dexNamed ? `${dexName(dexNamed)} ` : ''}${t.token_in}/${t.token_out} pools Argus found on ${chainName}, this one returns the most.` : '';
  return `${t.note ? `${t.note} ` : ''}Selling ${fmt(t.amount_in)} ${t.token_in} (about ${usd(t.amount_in_usd)}) into ${where} returns ${fmt(t.amount_out)} ${t.token_out}: an average price of ${fmt(t.average_price)} ${t.price_unit} against ${fmt(t.price_before)} before the trade, a price impact of ${pctFmt(t.price_impact_pct)}${fee} (${pctFmt(t.total_cost_pct)} in all)${after}.${pick}`;
}

export function registerPoolDepthMiner(app: FastifyInstance, p: PoolDepth, opts: { yamls: Record<string, string>; logger: Logger; now?: () => number }): void {
  const route = plainRouter(app, { logger: opts.logger, tag: 'telegraph pool depth request', ratePerSec: 5, now: opts.now });
  route('/telegraph/miner/pool-depth', (q) => p.quote(q));
  app.get('/telegraph/miner/pool-depth/health', async () => ({ ok: true, intents: ['LIQUIDITY_DEPTH_VERIFY_GENERAL'], auth: 'none' }));
  serveYamls(app, POOL_DEPTH_YAMLS, opts.yamls);
}
