/**
 * Trade-size quotes for the plain-English liquidity miner. A size and direction are read from the question ("a 50
 * ETH sell", "a $250,000 swap of USDC into ETH"); the trade is then quoted on-chain at the same pinned block as the
 * pool reading, with the DEX's own quoter contract (Uniswap v3 and PancakeSwap v3 QuoterV2, Aerodrome Slipstream
 * QuoterV2), the pool's own getAmountOut (Aerodrome v2), or the constant-product formula on the pool's reserves
 * (Uniswap v2 and SushiSwap v2). The answer gives the amount out, the average price, the price before and after,
 * the price impact (without the fee) and the fee, separately from the pool's total value.
 */
import { parseAbi, type Address } from 'viem';
import type { ChainRpc, ChainSettings, MeasuredPool } from './poolLiquidity.js';

// ---------- reading the trade from the question ----------

export interface TradeAsk {
  /** A token amount and the symbol it was stated in ("50 ETH"). */
  amount: number | null;
  token: string | null;
  /** A dollar size ("$250,000"), and the token it is "of", if stated. */
  usd: number | null;
  usdToken: string | null;
  side: 'sell' | 'buy' | null;
  /** "USDC into ETH": the token sold and the token bought. */
  from: string | null;
  to: string | null;
}

const MULT: Record<string, number> = { k: 1e3, thousand: 1e3, m: 1e6, mm: 1e6, million: 1e6, b: 1e9, bn: 1e9, billion: 1e9 };
const NUM = String.raw`(\d[\d,]*(?:\.\d+)?|\.\d+)\s*(k|thousand|mm|m|million|bn|b|billion)?\b`;
const SYM = String.raw`\$?([A-Za-z][A-Za-z0-9.]{0,10})`;
/** Words that follow a number or sit around "into" but are not tokens. */
const NOT_TOKEN = new Set(
  'usd|dollars|dollar|us|bps|basis|percent|pct|days|day|hours|hour|minutes|minute|seconds|second|blocks|block|times|x|pool|pools|trade|trades|swap|swaps|sell|sale|buy|purchase|order|orders|levels|level|the|a|an|of|in|on|at|for|to|into|from|worth|size|sized|notional|position|clip|ticket|lot|lots|units|unit|tokens|token|coins|coin|ticks|tick|bid|ask|depth|liquidity|slippage|impact|price|this|that|it|them|my|our|your|their|its|be|is|are|was|were|and|or|with|v2|v3|v4|fee|fees|tier|percent|million|thousand|billion|k|m|b|bn|mm'.split('|'),
);
const num = (s: string, mult?: string) => Number(s.replace(/,/g, '')) * (mult ? MULT[mult.toLowerCase()]! : 1);
const tokenish = (s: string) => !NOT_TOKEN.has(s.toLowerCase()) && (/^[A-Z0-9.]{2,11}$/.test(s) || /^(?:c|w|st|wst|cb|s|r|e|u|m|j|x|v|a|bs|sw)[A-Z][A-Za-z0-9.]*$/.test(s) || /^(?:eth|btc|weth|wbtc|usdc|usdt|dai|sol|bnb|avax|op|arb|matic|pol|cbbtc|pepe|link|uni|aave)$/i.test(s));

export function readTrade(text: string): TradeAsk | null {
  const t = ` ${text} `;
  let usd: number | null = null;
  let usdToken: string | null = null;
  let usdSpan: [number, number] | null = null;
  const usdRe = [new RegExp(String.raw`\$\s?${NUM}`, 'i'), new RegExp(String.raw`(?<![\w.$])${NUM}\s*(?:usd|us\s+dollars|dollars)\b`, 'i')];
  for (const re of usdRe) {
    const m = re.exec(t);
    if (m) {
      usd = num(m[1]!, m[2]);
      usdSpan = [m.index, m.index + m[0].length];
      const after = new RegExp(String.raw`^\s*(?:worth\s+of|of|in|(?:swap|trade|sale|purchase|sell|buy|order)\s+(?:of|in))\s+${SYM}`, 'i').exec(t.slice(usdSpan[1]));
      if (after && tokenish(after[1]!)) usdToken = after[1]!;
      break;
    }
  }
  let amount: number | null = null;
  let token: string | null = null;
  const amtRe = new RegExp(String.raw`(?<![\w.$])${NUM}\s+(?:of\s+)?${SYM}\b`, 'gi');
  for (let m = amtRe.exec(t); m; m = amtRe.exec(t)) {
    if (usdSpan && m.index < usdSpan[1] && m.index + m[0].length > usdSpan[0]) continue;
    if (!tokenish(m[3]!)) continue;
    amount = num(m[1]!, m[2]);
    token = m[3]!;
    break;
  }
  const sells = /\b(?:sell|selling|sells|sold|sale|dump|dumping|short|market[- ]sell)\b|\b(?:get|receive)\s+for\b/i.test(text);
  const buys = /\b(?:buy|buying|buys|bought|purchase|purchasing|long|market[- ]buy)\b/i.test(text);
  const side = sells && !buys ? 'sell' : buys && !sells ? 'buy' : null;
  let from: string | null = null;
  let to: string | null = null;
  const dir = new RegExp(String.raw`${SYM}\s+(?:into|to|for|->|→|=>)\s+${SYM}\b`, 'gi');
  for (let m = dir.exec(t); m; m = dir.exec(t)) {
    if (tokenish(m[1]!) && tokenish(m[2]!)) {
      from = m[1]!;
      to = m[2]!;
      break;
    }
    dir.lastIndex = m.index + 1;
  }
  // "buy 10 cbBTC with USDC": paid with USDC.
  if (!from) {
    const w = new RegExp(String.raw`\bwith\s+${SYM}\b`, 'i').exec(t);
    const target = token ?? usdToken;
    if (w && tokenish(w[1]!) && target && w[1]!.toUpperCase() !== target.toUpperCase()) {
      from = side === 'sell' ? target : w[1]!;
      to = side === 'sell' ? w[1]! : target;
    }
  }
  if (amount === null && usd === null && !from) return null;
  return { amount, token, usd, usdToken, side, from, to };
}

// ---------- matching symbols to the pool's tokens ----------

const ALIAS: Record<string, string> = { WETH: 'ETH', WBTC: 'BTC', CBBTC: 'BTC', BTCB: 'BTC', WSOL: 'SOL', WBNB: 'BNB', WAVAX: 'AVAX', WMATIC: 'POL', WPOL: 'POL', MATIC: 'POL', USDBC: 'USDC', 'USDC.E': 'USDC', 'USDC.B': 'USDC', XBT: 'BTC' };
const norm = (s: string) => {
  const u = s.toUpperCase().replace(/^\$/, '');
  return ALIAS[u] ?? u;
};
export function tokenIndex(sym: string | null, symbols: string[]): number {
  if (!sym) return -1;
  const exact = symbols.findIndex((s) => s.toUpperCase() === sym.toUpperCase());
  return exact >= 0 ? exact : symbols.findIndex((s) => norm(s) === norm(sym));
}
const STABLES = new Set(['USDC', 'USDT', 'DAI', 'USDBC', 'USDC.E', 'FDUSD', 'USDE', 'USDS', 'PYUSD', 'FRAX', 'LUSD', 'GHO']);

// ---------- quoting on-chain ----------

const QUOTER_V3 = parseAbi([
  'function quoteExactInputSingle((address tokenIn, address tokenOut, uint256 amountIn, uint24 fee, uint160 sqrtPriceLimitX96)) view returns (uint256 amountOut, uint160 sqrtPriceX96After, uint32 initializedTicksCrossed, uint256 gasEstimate)',
]);
const QUOTER_SLIP = parseAbi([
  'function quoteExactInputSingle((address tokenIn, address tokenOut, uint256 amountIn, int24 tickSpacing, uint160 sqrtPriceLimitX96)) view returns (uint256 amountOut, uint160 sqrtPriceX96After, uint32 initializedTicksCrossed, uint256 gasEstimate)',
]);
const POOL = parseAbi([
  'function tickSpacing() view returns (int24)',
  'function getAmountOut(uint256 amountIn, address tokenIn) view returns (uint256)',
  'function getReserves() view returns (uint112, uint112, uint32)',
]);
const AERO_FACTORY = parseAbi(['function getFee(address pool, bool stable) view returns (uint256)']);

/** Public quoter contracts, by chain. */
const QUOTERS: Record<ChainSettings['key'], { uniswap: Address; pancake: Address; slipstream?: Address }> = {
  ethereum: { uniswap: '0x61fFE014bA17989E743c5F6cB21bF9697530B21e', pancake: '0xB048Bbc1Ee6b733FFfCFb9e9CeF7375518e25997' },
  base: { uniswap: '0x3d4e44Eb1374240CE5F1B871ab261CD16335B76a', pancake: '0xB048Bbc1Ee6b733FFfCFb9e9CeF7375518e25997', slipstream: '0x254cF9E1E6e233aa1AC962CB9B05b2cfeAaE15b0' },
  arbitrum: { uniswap: '0x61fFE014bA17989E743c5F6cB21bF9697530B21e', pancake: '0xB048Bbc1Ee6b733FFfCFb9e9CeF7375518e25997' },
};
const AERODROME_FACTORY: Address = '0x420DD381b31aEf6683db6B902084cB0FFECe40Da';

const Q96 = 2 ** 96;
const toUnits = (raw: bigint, dec: number) => Number(raw) / 10 ** dec;
const toRaw = (amount: number, dec: number) => BigInt(Math.floor(amount * 10 ** Math.min(dec, 12))) * 10n ** BigInt(Math.max(dec - 12, 0));

interface RawQuote {
  out: bigint;
  /** token1 per token0 (decimal-adjusted) after the trade, when the quoter reports it. */
  after: number | null;
  method: string;
}

async function feeBpsOf(rpc: ChainRpc, p: MeasuredPool, block: bigint): Promise<number | null> {
  if (p.shape.feeBps !== null) return p.shape.feeBps;
  if (p.shape.kind === 'v2') return 30;
  if (p.shape.kind === 'aerodrome') {
    const f = (await rpc.read({ address: AERODROME_FACTORY, abi: AERO_FACTORY, functionName: 'getFee', args: [p.shape.address, p.shape.stable] }, block).catch(() => null)) as bigint | null;
    return f === null ? null : Number(f);
  }
  return null;
}

/** The exact-input quote for selling `amountIn` (raw units) of token `inIdx` into the pool, or why it can't be quoted. */
async function quoteRaw(rpc: ChainRpc, chain: ChainSettings, p: MeasuredPool, inIdx: number, amountIn: bigint, block: bigint): Promise<RawQuote | { error: string }> {
  const s = p.shape;
  const [a, b] = [s.tokens[inIdx]!, s.tokens[1 - inIdx]!];
  const d0 = s.tokens[0]!.decimals;
  const d1 = s.tokens[1]!.decimals;
  const sqrtToPrice = (x: bigint) => (Number(x) / Q96) ** 2 * 10 ** (d0 - d1);
  const q = QUOTERS[chain.key];
  try {
    if (s.kind === 'v3' && s.feeBps !== null) {
      const pancake = s.dex.startsWith('PancakeSwap');
      const r = (await rpc.read(
        { address: pancake ? q.pancake : q.uniswap, abi: QUOTER_V3, functionName: 'quoteExactInputSingle', args: [{ tokenIn: a.address, tokenOut: b.address, amountIn, fee: Math.round(s.feeBps * 100), sqrtPriceLimitX96: 0n }] },
        block,
      )) as readonly [bigint, bigint, number, bigint];
      return { out: r[0], after: sqrtToPrice(r[1]), method: `${pancake ? 'PancakeSwap' : 'Uniswap'}'s QuoterV2 contract (${pancake ? q.pancake : q.uniswap})` };
    }
    if (s.kind === 'slipstream' && q.slipstream) {
      const spacing = (await rpc.read({ address: s.address, abi: POOL, functionName: 'tickSpacing' }, block)) as number;
      const r = (await rpc.read(
        { address: q.slipstream, abi: QUOTER_SLIP, functionName: 'quoteExactInputSingle', args: [{ tokenIn: a.address, tokenOut: b.address, amountIn, tickSpacing: spacing, sqrtPriceLimitX96: 0n }] },
        block,
      )) as readonly [bigint, bigint, number, bigint];
      return { out: r[0], after: sqrtToPrice(r[1]), method: `Aerodrome's Slipstream QuoterV2 contract (${q.slipstream})` };
    }
    if (s.kind === 'aerodrome') {
      const out = (await rpc.read({ address: s.address, abi: POOL, functionName: 'getAmountOut', args: [amountIn, a.address] }, block)) as bigint;
      return { out, after: null, method: "the pool contract's own getAmountOut" };
    }
    if (s.kind === 'v2') {
      const r = (await rpc.read({ address: s.address, abi: POOL, functionName: 'getReserves' }, block)) as readonly [bigint, bigint, number];
      const [rin, rout] = inIdx === 0 ? [r[0], r[1]] : [r[1], r[0]];
      const withFee = amountIn * 997n;
      const out = (withFee * rout) / (rin * 1000n + withFee);
      const [n0, n1] = inIdx === 0 ? [r[0] + amountIn, r[1] - out] : [r[0] - out, r[1] + amountIn];
      return { out, after: toUnits(n1, d1) / toUnits(n0, d0), method: "the constant-product formula (0.3% fee) on the pool's reserves" };
    }
  } catch (err) {
    return { error: `the quote reverted (${(err as Error).message.split('\n')[0]!.slice(0, 120)}); the pool may not hold enough to fill it` };
  }
  return { error: `${s.dex} pools can't be quoted by trade size yet; only their total value is given` };
}

export interface TradeQuote {
  pool: Address;
  dex: string;
  fee_pct: number | null;
  side: string;
  token_in: string;
  token_out: string;
  amount_in: number;
  amount_out: number;
  amount_in_usd: number;
  /** Prices are quoted as `price_unit` (the quote token per base token). */
  price_unit: string;
  price_before: number;
  average_price: number;
  price_after: number | null;
  /** How much worse the average price is than the price before the trade, without the pool fee. */
  price_impact_pct: number;
  /** The same, with the fee: the whole cost against the price before the trade. */
  total_cost_pct: number;
  block_number: number;
  method: string;
  /** Total value of the quoted pool, filled in by the caller. */
  pool_liquidity_usd?: number | null;
  /** How a purchase was turned into the sale that was quoted. */
  note?: string;
}

/** Quote one trade on one pool. `amountIn` is in whole tokens of token `inIdx`. */
export async function quoteTrade(rpc: ChainRpc, chain: ChainSettings, p: MeasuredPool, inIdx: number, amountIn: number, block: bigint): Promise<TradeQuote | { error: string }> {
  const s = p.shape;
  if (s.tokens.length !== 2) return { error: 'only two-token pools can be quoted by trade size' };
  const tin = s.tokens[inIdx]!;
  const tout = s.tokens[1 - inIdx]!;
  const raw = toRaw(amountIn, tin.decimals);
  if (raw <= 0n) return { error: 'the trade size is too small to quote' };
  const fee = await feeBpsOf(rpc, p, block);
  const r = await quoteRaw(rpc, chain, p, inIdx, raw, block);
  if ('error' in r) return r;
  const out = toUnits(r.out, tout.decimals);
  if (out <= 0) return { error: 'the pool returns nothing for this trade' };
  // The price before the trade (token1 per token0): the pool's own spot price, or a $10 quote with the fee taken out.
  let spot = s.token1PerToken0 ? Number(s.token1PerToken0.toString()) : null;
  if (!spot) {
    const pin = p.priced.tokens[inIdx]!.price_usd;
    const tiny = await quoteRaw(rpc, chain, p, inIdx, toRaw(10 / pin, tin.decimals), block);
    if ('error' in tiny) return tiny;
    const rate = toUnits(tiny.out, tout.decimals) / (10 / pin) / (1 - (fee ?? 0) / 10_000);
    spot = inIdx === 0 ? rate : 1 / rate;
  }
  // Show prices as the quote token (a stablecoin if there is one) per base token.
  const sym = s.tokens.map((t) => t.symbol);
  const quoteIdx = STABLES.has(sym[1]!.toUpperCase()) || !STABLES.has(sym[0]!.toUpperCase()) ? 1 : 0;
  const baseIdx = 1 - quoteIdx;
  const asQuote = (t1per0: number) => (quoteIdx === 1 ? t1per0 : 1 / t1per0);
  const before = asQuote(spot);
  const avg = inIdx === baseIdx ? out / amountIn : amountIn / out;
  const rateMid = inIdx === 0 ? spot : 1 / spot; // tokens out per token in, at the price before the trade
  const totalCost = 1 - out / amountIn / rateMid;
  const impact = 1 - out / amountIn / (rateMid * (1 - (fee ?? 0) / 10_000));
  return {
    pool: s.address,
    dex: s.dex,
    fee_pct: fee === null ? null : fee / 100,
    side: inIdx === baseIdx ? `sell ${sym[baseIdx]}` : `buy ${sym[baseIdx]}`,
    token_in: tin.symbol,
    token_out: tout.symbol,
    amount_in: amountIn,
    amount_out: out,
    amount_in_usd: amountIn * p.priced.tokens[inIdx]!.price_usd,
    price_unit: `${sym[quoteIdx]} per ${sym[baseIdx]}`,
    price_before: before,
    average_price: avg,
    price_after: r.after === null ? null : asQuote(r.after),
    price_impact_pct: Math.max(0, impact * 100),
    total_cost_pct: totalCost * 100,
    block_number: Number(block),
    method: r.method,
  };
}

/** Which token is sold and how much of it, for each trade the question asks about. */
export function legsFor(trade: TradeAsk | null, p: MeasuredPool): { inIdx: number; amount: number; note?: string }[] | { error: string } {
  const syms = p.shape.tokens.map((t) => t.symbol);
  const px = p.priced.tokens.map((t) => t.price_usd);
  if (!trade) return [];
  const other = (i: number) => 1 - i;
  const fromIdx = tokenIndex(trade.from, syms);
  const toIdx = tokenIndex(trade.to, syms);
  const amtIdx = tokenIndex(trade.token, syms);
  const usdIdx = tokenIndex(trade.usdToken, syms);
  if (trade.token && amtIdx < 0 && trade.amount !== null) return { error: `${trade.token} is not one of this pool's tokens (${syms.join(' and ')})` };
  // The token sold.
  let inIdx = -1;
  if (fromIdx >= 0 && (toIdx < 0 || toIdx !== fromIdx)) inIdx = fromIdx;
  else if (toIdx >= 0) inIdx = other(toIdx);
  else if (amtIdx >= 0 && trade.side) inIdx = trade.side === 'sell' ? amtIdx : other(amtIdx);
  else if (usdIdx >= 0 && trade.side) inIdx = trade.side === 'sell' ? usdIdx : other(usdIdx);
  else if (usdIdx >= 0 && !trade.side) inIdx = usdIdx;
  const sizes: { inIdx: number; amount: number; note?: string }[] = [];
  const legFor = (i: number) => {
    if (trade.amount !== null && amtIdx >= 0) {
      if (amtIdx === i) return { inIdx: i, amount: trade.amount };
      return { inIdx: i, amount: (trade.amount * px[amtIdx]!) / px[i]!, note: `To buy ${fmt(trade.amount)} ${syms[amtIdx]}, Argus quoted selling the ${syms[i]} it is worth at Chainlink prices.` };
    }
    if (trade.usd !== null) return { inIdx: i, amount: trade.usd / px[i]! };
    return null;
  };
  if (inIdx >= 0) {
    const l = legFor(inIdx);
    if (l) sizes.push(l);
  } else {
    // No direction stated: quote both ways.
    for (const i of [0, 1]) {
      const l = legFor(i);
      if (l) sizes.push(l);
    }
  }
  return sizes;
}

export const fmt = (n: number, max = 6) => {
  const digits = n >= 1000 ? 2 : n >= 1 ? 4 : max;
  return n.toLocaleString('en-US', { maximumFractionDigits: digits, minimumFractionDigits: n >= 1000 ? 2 : 0 });
};
export const pctFmt = (n: number) => `${n < 0.01 && n > 0 ? '<0.01' : Number(n.toFixed(n < 1 ? 3 : 2))}%`;
