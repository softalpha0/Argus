/**
 * LIQUIDITY_DEPTH_VERIFY_GENERAL, keyless and plain-English: the same pool reading as the keyed liquidity miner
 * (on-chain on Ethereum, Base and Arbitrum; the DexScreener index elsewhere), but it also takes the whole question
 * ("How much liquidity is in the WETH/USDC 0.05% Uniswap v3 pool on Ethereum?") and answers with a full sentence.
 */
import type { FastifyInstance } from 'fastify';
import type { Logger } from 'pino';
import { PoolLiquidityMiner, type LiquidityAnswer } from './poolLiquidity.js';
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
const SOL_ADDR = /\b[1-9A-HJ-NP-Za-km-z]{32,44}\b/;

/** The chain named in a question, or null. */
export function chainFromText(text: string): string | null {
  for (const [re, key] of CHAIN_WORDS) if (re.test(text)) return key;
  return null;
}

/** The pool named in a question: an address, or "A/B" with any fee tier and DEX it states. */
export function poolFromText(text: string): string | null {
  const id = POOL_ID.exec(text);
  if (id) return id[0];
  const evm = EVM_ADDR.exec(text);
  if (evm) return evm[0];
  const pair = /(?:^|[\s(“"'])\$?([A-Za-z][A-Za-z0-9.]{0,11})\s*[/\-]\s*\$?([A-Za-z][A-Za-z0-9.]{0,11})(?=$|[\s),.?!”"':;])/.exec(text);
  if (pair) {
    const a = pair[1]!;
    const b = pair[2]!;
    // "v3-pool" or "x-y" in prose are not token pairs.
    if (!/^(v[234]|pool|pair)$/i.test(a) && !/^(v[234]|pool|pair)$/i.test(b)) {
      const fee = /(\d+(?:\.\d+)?)\s*%/.exec(text);
      const dex = DEX_WORDS.exec(text);
      return [`${a.toUpperCase()}/${b.toUpperCase()}`, fee ? `${fee[1]}%` : '', dex ? dex[0] : ''].filter(Boolean).join(' ');
    }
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

export class PoolDepth {
  constructor(private readonly miner: PoolLiquidityMiner = new PoolLiquidityMiner()) {}

  async quote(q: Query): Promise<Result> {
    const question = pick(q, 'question', 'q', 'query');
    let pool = pick(q, 'pool', 'pool_address', 'address', 'pair');
    let chain = pick(q, 'chain', 'network', 'blockchain');
    if (pool) pool = unquote(pool);
    // A router sometimes puts the whole sentence in `pool`.
    if (pool && pool.length > 40 && /\s/.test(pool) && !EVM_ADDR.test(pool)) {
      chain = chain ?? chainFromText(pool);
      pool = poolFromText(pool) ?? pool;
    }
    if (question) {
      pool = pool ?? poolFromText(question);
      chain = chain ?? chainFromText(question);
    }
    if (!chain && pool && !pool.startsWith('0x') && SOL_ADDR.test(pool) && !/\s|\//.test(pool)) chain = 'solana';
    if (!pool) return fail(400, 'Name the pool: its address, or its token pair such as "WETH/USDC 0.05% Uniswap v3"');
    if (!chain) return fail(400, `Name the chain the pool is on (Ethereum, Base, Arbitrum, Solana, Avalanche, BNB Chain, Polygon or OP Mainnet) for "${pool}"`);
    const r = await this.miner.quote(pool, chain);
    if (r.status !== 200) return { status: r.status, body: r.body as Record<string, unknown> };
    const body = r.body as Answer;
    return { status: 200, body: { ...body, answer: poolSentence(body) } };
  }
}

export function registerPoolDepthMiner(app: FastifyInstance, p: PoolDepth, opts: { yamls: Record<string, string>; logger: Logger; now?: () => number }): void {
  const route = plainRouter(app, { logger: opts.logger, tag: 'telegraph pool depth request', ratePerSec: 5, now: opts.now });
  route('/telegraph/miner/pool-depth', (q) => p.quote(q));
  app.get('/telegraph/miner/pool-depth/health', async () => ({ ok: true, intents: ['LIQUIDITY_DEPTH_VERIFY_GENERAL'], auth: 'none' }));
  serveYamls(app, POOL_DEPTH_YAMLS, opts.yamls);
}
