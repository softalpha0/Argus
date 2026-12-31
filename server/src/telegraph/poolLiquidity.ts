import { Decimal } from 'decimal.js';
import type { FastifyInstance } from 'fastify';
import type { Logger } from 'pino';
import { createPublicClient, http, parseAbi, type Abi, type Address } from 'viem';
import { arbitrum, base, mainnet } from 'viem/chains';
import { makeRateLimiter, sameKey, type MinerStats } from './miner.js';
import { PoolIndex, type IndexedAnswer } from './poolIndex.js';

/**
 * Argus as a Telegraph miner for LIQUIDITY_DEPTH_VERIFY_GENERAL: the total liquidity (reserves) in US dollars of a
 * DEX pool on Ethereum, Base or Arbitrum, read from the chain itself. Each token balance the pool holds is read at a
 * pinned block, priced with Chainlink's on-chain feeds (or, for a token Chainlink doesn't cover, from the pool's own
 * price against a token it does), and the balances are confirmed on a second, independent RPC at the same block.
 * No aggregator website is involved.
 */
export const LIQUIDITY_MINER_INTENT = 'LIQUIDITY_DEPTH_VERIFY_GENERAL';

const D = Decimal.clone({ precision: 60 });

// ---------- chain settings (public addresses only) ----------

interface TokenInfo {
  symbol: string;
  /** Chainlink USD feed used to price it, by key in `feeds`. */
  feed: string;
}

export interface ChainSettings {
  key: 'ethereum' | 'base' | 'arbitrum';
  name: string;
  chainId: number;
  rpcs: string[];
  /** Chainlink USD feeds (aggregator proxies). */
  feeds: Record<string, Address>;
  /** Well-known tokens, by lowercase address. */
  tokens: Record<string, TokenInfo>;
  /** Symbol (and alias) -> token address, for pools given by name. */
  symbols: Record<string, Address>;
  /** Pool factories, for naming the DEX of a pool and for finding pools by name. */
  factories: { address: Address; dex: string; kind: 'v3' | 'v2' | 'aerodrome' | 'slipstream' }[];
}

const tok = (entries: [Address, string, string][]) =>
  Object.fromEntries(entries.map(([a, symbol, feed]) => [a.toLowerCase(), { symbol, feed }])) as Record<string, TokenInfo>;

export const CHAINS: Record<ChainSettings['key'], ChainSettings> = {
  ethereum: {
    key: 'ethereum',
    name: 'Ethereum',
    chainId: 1,
    rpcs: ['https://ethereum-rpc.publicnode.com', 'https://cloudflare-eth.com'],
    feeds: {
      ETH: '0x5f4eC3Df9cbd43714FE2740f5E3616155c5b8419',
      BTC: '0xF4030086522a5bEEa4988F8cA5B36dbC97BeE88c',
      USDC: '0x8fFfFfd4AfB6115b954Bd326cbe7B4BA576818f6',
      USDT: '0x3E7d1eAB13ad0104d2750B8863b489D65364e32D',
      DAI: '0xAed0c38402a5d19df6E4c03F4E2DceD6e29c1ee9',
    },
    tokens: tok([
      ['0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2', 'WETH', 'ETH'],
      ['0x2260FAC5E5542a773Aa44fBCfeDf7C193bc2C599', 'WBTC', 'BTC'],
      ['0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf', 'cbBTC', 'BTC'],
      ['0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48', 'USDC', 'USDC'],
      ['0xdAC17F958D2ee523a2206206994597C13D831ec7', 'USDT', 'USDT'],
      ['0x6B175474E89094C44Da98b954EedeAC495271d0F', 'DAI', 'DAI'],
    ]),
    symbols: {
      WETH: '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2',
      ETH: '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2',
      WBTC: '0x2260FAC5E5542a773Aa44fBCfeDf7C193bc2C599',
      BTC: '0x2260FAC5E5542a773Aa44fBCfeDf7C193bc2C599',
      CBBTC: '0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf',
      USDC: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48',
      USDT: '0xdAC17F958D2ee523a2206206994597C13D831ec7',
      DAI: '0x6B175474E89094C44Da98b954EedeAC495271d0F',
    },
    factories: [
      { address: '0x1F98431c8aD98523631AE4a59f267346ea31F984', dex: 'Uniswap v3', kind: 'v3' },
      { address: '0x5C69bEe701ef814a2B6a3EDD4B1652CB9cc5aA6f', dex: 'Uniswap v2', kind: 'v2' },
      { address: '0xC0AEe478e3658e2610c5F7A4A2E1777cE9e4f2Ac', dex: 'SushiSwap v2', kind: 'v2' },
      { address: '0x0BFbCF9fa4f9C56B0F40a671Ad40E0805A091865', dex: 'PancakeSwap v3', kind: 'v3' },
    ],
  },
  base: {
    key: 'base',
    name: 'Base',
    chainId: 8453,
    rpcs: ['https://base-rpc.publicnode.com', 'https://mainnet.base.org'],
    feeds: {
      ETH: '0x71041dddad3595F9CEd3DcCFBe3D1F4b0a16Bb70',
      BTC: '0x64c911996D3c6aC71f9b455B1E8E7266BcbD848F',
      USDC: '0x7e860098F58bBFC8648a4311b374B1D669a2bc6B',
      USDT: '0xf19d560eB8d2ADf07BD6D13ed03e1D11215721F9',
      DAI: '0x591e79239a7d679378eC8c847e5038150364C78F',
    },
    tokens: tok([
      ['0x4200000000000000000000000000000000000006', 'WETH', 'ETH'],
      ['0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf', 'cbBTC', 'BTC'],
      ['0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', 'USDC', 'USDC'],
      ['0xd9aAEc86B65D86f6A7B5B1b0c42FFA531710b6CA', 'USDbC', 'USDC'],
      ['0xfde4C96c8593536E31F229EA8f37b2ADa2699bb2', 'USDT', 'USDT'],
      ['0x50c5725949A6F0c72E6C4a641F24049A917DB0Cb', 'DAI', 'DAI'],
    ]),
    symbols: {
      WETH: '0x4200000000000000000000000000000000000006',
      ETH: '0x4200000000000000000000000000000000000006',
      CBBTC: '0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf',
      BTC: '0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf',
      USDC: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
      USDBC: '0xd9aAEc86B65D86f6A7B5B1b0c42FFA531710b6CA',
      USDT: '0xfde4C96c8593536E31F229EA8f37b2ADa2699bb2',
      DAI: '0x50c5725949A6F0c72E6C4a641F24049A917DB0Cb',
    },
    factories: [
      { address: '0x33128a8fC17869897dcE68Ed026d694621f6FDfD', dex: 'Uniswap v3', kind: 'v3' },
      { address: '0x8909Dc15e40173Ff4699343b6eB8132c65e18eC6', dex: 'Uniswap v2', kind: 'v2' },
      { address: '0x420DD381b31aEf6683db6B902084cB0FFECe40Da', dex: 'Aerodrome', kind: 'aerodrome' },
      { address: '0x5e7BB104d84c7CB9B682AaC2F3d509f5F406809A', dex: 'Aerodrome Slipstream', kind: 'slipstream' },
      { address: '0x0BFbCF9fa4f9C56B0F40a671Ad40E0805A091865', dex: 'PancakeSwap v3', kind: 'v3' },
    ],
  },
  arbitrum: {
    key: 'arbitrum',
    name: 'Arbitrum One',
    chainId: 42161,
    rpcs: ['https://arbitrum-one-rpc.publicnode.com', 'https://arb1.arbitrum.io/rpc'],
    feeds: {
      ETH: '0x639Fe6ab55C921f74e7fac1ee960C0B6293ba612',
      BTC: '0x6ce185860a4963106506C203335A2910413708e9',
      USDC: '0x50834F3163758fcC1Df9973b6e91f0F0F0434aD3',
      USDT: '0x3f3f5dF88dC9F13eac63DF89EC16ef6e7E25DdE7',
      DAI: '0xc5C8E77B397E531B8EC06BFb0048328B30E9eCfB',
    },
    tokens: tok([
      ['0x82aF49447D8a07e3bd95BD0d56f35241523fBab1', 'WETH', 'ETH'],
      ['0x2f2a2543B76A4166549F7aaB2e75Bef0aefC5B0f', 'WBTC', 'BTC'],
      ['0xaf88d065e77c8cC2239327C5EDb3A432268e5831', 'USDC', 'USDC'],
      ['0xFF970A61A04b1cA14834A43f5dE4533eBDDB5CC8', 'USDC.e', 'USDC'],
      ['0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9', 'USDT', 'USDT'],
      ['0xDA10009cBd5D07dd0CeCc66161FC93D7c9000da1', 'DAI', 'DAI'],
    ]),
    symbols: {
      WETH: '0x82aF49447D8a07e3bd95BD0d56f35241523fBab1',
      ETH: '0x82aF49447D8a07e3bd95BD0d56f35241523fBab1',
      WBTC: '0x2f2a2543B76A4166549F7aaB2e75Bef0aefC5B0f',
      BTC: '0x2f2a2543B76A4166549F7aaB2e75Bef0aefC5B0f',
      USDC: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831',
      'USDC.E': '0xFF970A61A04b1cA14834A43f5dE4533eBDDB5CC8',
      USDCE: '0xFF970A61A04b1cA14834A43f5dE4533eBDDB5CC8',
      USDT: '0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9',
      DAI: '0xDA10009cBd5D07dd0CeCc66161FC93D7c9000da1',
    },
    factories: [
      { address: '0x1F98431c8aD98523631AE4a59f267346ea31F984', dex: 'Uniswap v3', kind: 'v3' },
      { address: '0xf1D7CC64Fb4452F05c498126312eBE29f30Fbcf9', dex: 'Uniswap v2', kind: 'v2' },
      { address: '0xc35DADB65012eC5796536bD9864eD8773aBc74C4', dex: 'SushiSwap v2', kind: 'v2' },
      { address: '0x0BFbCF9fa4f9C56B0F40a671Ad40E0805A091865', dex: 'PancakeSwap v3', kind: 'v3' },
    ],
  },
};

const CHAIN_ALIASES: Record<string, ChainSettings['key']> = {
  ethereum: 'ethereum', eth: 'ethereum', mainnet: 'ethereum', 'ethereum mainnet': 'ethereum', '1': 'ethereum', 'eip155:1': 'ethereum',
  base: 'base', 'base mainnet': 'base', '8453': 'base', 'eip155:8453': 'base',
  arbitrum: 'arbitrum', 'arbitrum one': 'arbitrum', arb: 'arbitrum', arb1: 'arbitrum', '42161': 'arbitrum', 'eip155:42161': 'arbitrum',
};

/** "Ethereum", "eth", "8453", "Arbitrum One" -> chain key; null when Argus doesn't read that chain. */
export function normalizeChain(raw: unknown): ChainSettings['key'] | null {
  if (typeof raw !== 'string') return null;
  return CHAIN_ALIASES[raw.trim().toLowerCase().replace(/[_-]/g, ' ').replace(/\s+/g, ' ')] ?? null;
}

// ---------- reading the chain ----------

export interface ReadCall {
  address: Address;
  abi: Abi;
  functionName: string;
  args?: readonly unknown[];
}

/** One RPC endpoint. `read` throws when the call reverts or the node fails. */
export interface ChainRpc {
  url: string;
  blockNumber(): Promise<bigint>;
  read(call: ReadCall, block: bigint): Promise<unknown>;
}

const VIEM_CHAINS = { ethereum: mainnet, base, arbitrum } as const;

export function viemRpc(chain: ChainSettings['key'], url: string, timeoutMs = 8000): ChainRpc {
  const client = createPublicClient({ chain: VIEM_CHAINS[chain], transport: http(url, { timeout: timeoutMs, retryCount: 1 }), batch: { multicall: true } });
  return {
    url,
    blockNumber: () => client.getBlockNumber({ cacheTime: 0 }),
    read: (call, block) => client.readContract({ ...call, blockNumber: block } as never),
  };
}

const PAIR = parseAbi([
  'function token0() view returns (address)',
  'function token1() view returns (address)',
  'function factory() view returns (address)',
  'function fee() view returns (uint24)',
  'function stable() view returns (bool)',
  'function getReserves() view returns (uint112, uint112, uint32)',
  'function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16, uint16, uint16, uint8, bool)',
]);
const SLIPSTREAM_SLOT0 = parseAbi(['function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16, uint16, uint16, bool)']);
const CURVE = parseAbi(['function coins(uint256) view returns (address)']);
const ERC20 = parseAbi(['function balanceOf(address) view returns (uint256)', 'function decimals() view returns (uint8)', 'function symbol() view returns (string)']);
const ERC20_B32 = parseAbi(['function symbol() view returns (bytes32)']);
const FEED = parseAbi(['function latestRoundData() view returns (uint80, int256, uint256, uint256, uint80)', 'function decimals() view returns (uint8)']);
const F_V3 = parseAbi(['function getPool(address, address, uint24) view returns (address)']);
const F_V2 = parseAbi(['function getPair(address, address) view returns (address)']);
const F_AERO = parseAbi(['function getPool(address, address, bool) view returns (address)']);
const F_SLIP = parseAbi(['function getPool(address, address, int24) view returns (address)']);

const ZERO = '0x0000000000000000000000000000000000000000';
const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const POOL_ID_RE = /^0x[0-9a-fA-F]{64}$/;
/** Chainlink stablecoin feeds update on a 24 h heartbeat; anything older than this is treated as stale. */
const FEED_MAX_AGE_SEC = 26 * 3600;
const STABLE_FEEDS = new Set(['USDC', 'USDT', 'DAI']);

const attempt = async <T>(p: Promise<unknown>): Promise<T | null> => {
  try {
    return (await p) as T;
  } catch {
    return null;
  }
};

export interface TokenReading {
  address: Address;
  symbol: string;
  decimals: number;
  /** Raw balance the pool holds, in the token's smallest unit. */
  raw: bigint;
}

export interface PoolShape {
  address: Address;
  /** "Uniswap v3", "Aerodrome", "Curve-style", or "unknown AMM (factory 0x…)". */
  dex: string;
  kind: 'v3' | 'v2' | 'aerodrome' | 'slipstream' | 'curve' | 'unknown-pair';
  feeBps: number | null;
  stable: boolean;
  tokens: TokenReading[];
  /** Spot price of token1 in token0 units… expressed as token1 per token0 (decimal-adjusted), when the pool gives one. */
  token1PerToken0: Decimal | null;
}

const factoryOf = (chain: ChainSettings, addr: string | null) => (addr ? chain.factories.find((f) => f.address.toLowerCase() === addr.toLowerCase()) : undefined);

async function readSymbol(rpc: ChainRpc, token: Address, block: bigint): Promise<string> {
  const s = await attempt<string>(rpc.read({ address: token, abi: ERC20, functionName: 'symbol' }, block));
  if (s) return s;
  const b = await attempt<string>(rpc.read({ address: token, abi: ERC20_B32, functionName: 'symbol' }, block));
  if (b) {
    const txt = Buffer.from(b.slice(2), 'hex').toString('utf8').replace(/\0+$/, '');
    if (txt) return txt;
  }
  return `${token.slice(0, 6)}…${token.slice(-4)}`;
}

async function readToken(rpc: ChainRpc, token: Address, holder: Address, block: bigint): Promise<TokenReading> {
  const [raw, decimals, symbol] = await Promise.all([
    rpc.read({ address: token, abi: ERC20, functionName: 'balanceOf', args: [holder] }, block) as Promise<bigint>,
    rpc.read({ address: token, abi: ERC20, functionName: 'decimals' }, block) as Promise<number>,
    readSymbol(rpc, token, block),
  ]);
  return { address: token, symbol, decimals: Number(decimals), raw };
}

const units = (raw: bigint, decimals: number) => new D(raw.toString()).div(new D(10).pow(decimals));

/** Works out what kind of pool the address is and reads what it holds, all at one block. */
export async function readPool(rpc: ChainRpc, chain: ChainSettings, pool: Address, block: bigint): Promise<PoolShape> {
  const [t0, t1] = await Promise.all([
    attempt<Address>(rpc.read({ address: pool, abi: PAIR, functionName: 'token0' }, block)),
    attempt<Address>(rpc.read({ address: pool, abi: PAIR, functionName: 'token1' }, block)),
  ]);
  if (t0 && t1) {
    const [factory, fee, stable] = await Promise.all([
      attempt<Address>(rpc.read({ address: pool, abi: PAIR, functionName: 'factory' }, block)),
      attempt<number>(rpc.read({ address: pool, abi: PAIR, functionName: 'fee' }, block)),
      attempt<boolean>(rpc.read({ address: pool, abi: PAIR, functionName: 'stable' }, block)),
    ]);
    const known = factoryOf(chain, factory);
    const kind: PoolShape['kind'] = known?.kind ?? 'unknown-pair';
    const tokens = await Promise.all([readToken(rpc, t0, pool, block), readToken(rpc, t1, pool, block)]);
    // The pool's own price, used only to price a token Chainlink doesn't cover.
    let token1PerToken0: Decimal | null = null;
    const slot0 =
      (await attempt<readonly [bigint, ...unknown[]]>(rpc.read({ address: pool, abi: PAIR, functionName: 'slot0' }, block))) ??
      (await attempt<readonly [bigint, ...unknown[]]>(rpc.read({ address: pool, abi: SLIPSTREAM_SLOT0, functionName: 'slot0' }, block)));
    if (slot0 && slot0[0] > 0n) {
      const ratio = new D(slot0[0].toString()).div(new D(2).pow(96)).pow(2);
      token1PerToken0 = ratio.mul(new D(10).pow(tokens[0].decimals - tokens[1].decimals));
    } else if (!stable) {
      const r = await attempt<readonly [bigint, bigint, number]>(rpc.read({ address: pool, abi: PAIR, functionName: 'getReserves' }, block));
      if (r && r[0] > 0n && r[1] > 0n) token1PerToken0 = units(r[1], tokens[1].decimals).div(units(r[0], tokens[0].decimals));
    }
    const dex = known?.dex ?? (factory ? `unknown AMM (factory ${factory})` : 'unknown AMM');
    return {
      address: pool,
      dex: stable ? `${dex} (stable pool)` : dex,
      kind,
      feeBps: typeof fee === 'number' ? fee / 100 : null,
      stable: !!stable,
      tokens,
      token1PerToken0,
    };
  }
  // Curve-style pools list their coins by index.
  const coins: Address[] = [];
  for (let i = 0; i < 8; i++) {
    const c = await attempt<Address>(rpc.read({ address: pool, abi: CURVE, functionName: 'coins', args: [BigInt(i)] }, block));
    if (!c || c === ZERO) break;
    coins.push(c);
  }
  if (coins.length >= 2) {
    const tokens = await Promise.all(
      coins.map((c) =>
        c.toLowerCase() === '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee' ? Promise.reject(new UnsupportedPool('this Curve pool holds native ETH, which Argus does not read yet')) : readToken(rpc, c, pool, block),
      ),
    );
    return { address: pool, dex: 'Curve-style', kind: 'curve', feeBps: null, stable: true, tokens, token1PerToken0: null };
  }
  throw new UnsupportedPool(`${pool} on ${chain.name} is not a pool Argus can read (no token0/token1 and no coins); give a Uniswap v2/v3-style, Aerodrome or Curve-style pool address`);
}

export class UnsupportedPool extends Error {}

// ---------- pricing ----------

export interface PricedToken {
  symbol: string;
  address: Address;
  balance: string;
  price_usd: number;
  price_source: string;
  value_usd: number;
}

interface FeedRead {
  price: Decimal;
  updatedAt: number;
}

async function readFeed(rpc: ChainRpc, feed: Address, block: bigint): Promise<FeedRead> {
  const [round, decimals] = await Promise.all([
    rpc.read({ address: feed, abi: FEED, functionName: 'latestRoundData' }, block) as Promise<readonly [bigint, bigint, bigint, bigint, bigint]>,
    rpc.read({ address: feed, abi: FEED, functionName: 'decimals' }, block) as Promise<number>,
  ]);
  return { price: new D(round[1].toString()).div(new D(10).pow(Number(decimals))), updatedAt: Number(round[3]) };
}

/**
 * Prices each token: Chainlink when Argus knows the token and the feed is fresh, otherwise the pool's own price
 * against the other token. Returns the priced tokens, or the name of a token that can't be priced.
 */
export async function priceTokens(
  rpc: ChainRpc,
  chain: ChainSettings,
  shape: PoolShape,
  block: bigint,
  nowSec: number,
): Promise<{ ok: true; tokens: PricedToken[]; derived: boolean; staleVolatileFeed: boolean } | { ok: false; token: string; why: string }> {
  const prices: (Decimal | null)[] = [];
  const sources: string[] = [];
  let staleVolatileFeed = false;
  for (const t of shape.tokens) {
    const info = chain.tokens[t.address.toLowerCase()];
    const feed = info ? chain.feeds[info.feed] : undefined;
    if (!info || !feed) {
      prices.push(null);
      sources.push('');
      continue;
    }
    const f = await readFeed(rpc, feed, block);
    const age = nowSec - f.updatedAt;
    if (age > FEED_MAX_AGE_SEC || f.price.lte(0)) {
      prices.push(null);
      sources.push('');
      continue;
    }
    // Volatile-asset feeds update at least hourly on these chains; an older one still works but lowers confidence.
    if (!STABLE_FEEDS.has(info.feed) && age > 3 * 3600) staleVolatileFeed = true;
    prices.push(f.price);
    sources.push(`Chainlink ${info.feed}/USD on ${chain.name} (${feed})`);
  }
  let derived = false;
  if (prices.some((p) => p === null)) {
    // Only a two-token pool with a price of its own can price the missing side, and never a stable-curve pool.
    const [p0, p1] = prices;
    const r = shape.token1PerToken0;
    if (shape.tokens.length === 2 && r && r.gt(0) && !shape.stable && (p0 || p1) && !(p0 && p1)) {
      if (p0) {
        prices[1] = p0.div(r);
        sources[1] = `this pool's own price against ${shape.tokens[0]!.symbol} (Chainlink-priced)`;
      } else if (p1) {
        prices[0] = p1.mul(r);
        sources[0] = `this pool's own price against ${shape.tokens[1]!.symbol} (Chainlink-priced)`;
      }
      derived = true;
    }
  }
  const missing = shape.tokens.findIndex((_, i) => prices[i] === null);
  if (missing >= 0) {
    return {
      ok: false,
      token: shape.tokens[missing]!.symbol,
      why: `Argus prices tokens only with Chainlink on-chain feeds (ETH, BTC, USDC, USDT, DAI and their wrapped forms) or, in a two-token pool, from the pool's own price against one of those; ${shape.tokens[missing]!.symbol} (${shape.tokens[missing]!.address}) can't be priced that way, so no dollar total is reported`,
    };
  }
  return {
    ok: true,
    derived,
    staleVolatileFeed,
    tokens: shape.tokens.map((t, i) => {
      const bal = units(t.raw, t.decimals);
      const px = prices[i]!;
      return {
        symbol: t.symbol,
        address: t.address,
        balance: bal.toFixed(),
        price_usd: Number(px.toSignificantDigits(10).toString()),
        price_source: sources[i]!,
        value_usd: Number(bal.mul(px).toFixed(2)),
      };
    }),
  };
}

// ---------- pools given by name ----------

export interface NamedPool {
  a: Address;
  b: Address;
  symbols: [string, string];
  /** Fee tier asked for, in hundredths of a basis point (Uniswap units), e.g. 500 for 0.05%. */
  fee: number | null;
  dex: string | null;
}

/** "WETH/USDC", "ETH-USDC 0.05% Uniswap v3", "USDC / WETH aerodrome" -> the two tokens and any fee or DEX named. */
export function parsePoolName(raw: string, chain: ChainSettings): NamedPool | { error: string } {
  let s = raw.trim().toUpperCase();
  let fee: number | null = null;
  const feeM = /(\d+(?:\.\d+)?)\s*%/.exec(s);
  if (feeM) {
    fee = Math.round(Number(feeM[1]) * 10_000);
    s = s.replace(feeM[0], ' ');
  }
  let dex: string | null = null;
  const dexes: [RegExp, string][] = [
    [/SLIPSTREAM/, 'Aerodrome Slipstream'],
    [/AERODROME/, 'Aerodrome'],
    [/SUSHI\w*/, 'SushiSwap v2'],
    [/PANCAKE\w*/, 'PancakeSwap v3'],
    [/UNI(SWAP)?\s*V?3/, 'Uniswap v3'],
    [/UNI(SWAP)?\s*V?2/, 'Uniswap v2'],
    [/UNISWAP|UNI\b/, 'Uniswap'],
  ];
  for (const [re, name] of dexes) {
    if (re.test(s)) {
      dex = name;
      s = s.replace(re, ' ');
      break;
    }
  }
  s = s.replace(/\b(POOL|PAIR|ON|THE|V2|V3|V4|AMM|DEX|ETHEREUM|BASE|ARBITRUM|MAINNET)\b/g, ' ');
  const parts = s.split(/[\s/\-_:,]+/).filter(Boolean);
  const found = parts.map((p) => [p, chain.symbols[p] ?? chain.symbols[p.replace(/\./g, '')]] as const).filter(([, a]) => a);
  if (found.length !== 2) {
    return {
      error: `Could not read two tokens Argus knows on ${chain.name} from "${raw}". Give the pool's address, or a name built from ${Object.keys(chain.symbols).join(', ')} such as "WETH/USDC 0.05% Uniswap v3"`,
    };
  }
  const [[sa, a], [sb, b]] = found as [readonly [string, Address], readonly [string, Address]];
  if (a.toLowerCase() === b.toLowerCase()) return { error: `"${raw}" names the same token twice` };
  return { a, b, symbols: [sa, sb], fee, dex };
}

const V3_FEES = [100, 500, 3000, 10000];
const SLIPSTREAM_SPACINGS = [1, 50, 100, 200, 2000];

/** Every pool the chain's factories know for the named pair (filtered by fee and DEX when given). */
export async function findPools(rpc: ChainRpc, chain: ChainSettings, named: NamedPool, block: bigint): Promise<Address[]> {
  const lookups: Promise<Address | null>[] = [];
  for (const f of chain.factories) {
    if (named.dex && !f.dex.startsWith(named.dex)) continue;
    if (f.kind === 'v3') {
      for (const fee of V3_FEES) {
        if (named.fee !== null && named.fee !== fee) continue;
        lookups.push(attempt(rpc.read({ address: f.address, abi: F_V3, functionName: 'getPool', args: [named.a, named.b, fee] }, block)));
      }
    } else if (f.kind === 'v2') {
      if (named.fee !== null && named.fee !== 3000) continue;
      lookups.push(attempt(rpc.read({ address: f.address, abi: F_V2, functionName: 'getPair', args: [named.a, named.b] }, block)));
    } else if (f.kind === 'aerodrome') {
      if (named.fee !== null) continue;
      for (const st of [false, true]) lookups.push(attempt(rpc.read({ address: f.address, abi: F_AERO, functionName: 'getPool', args: [named.a, named.b, st] }, block)));
    } else if (f.kind === 'slipstream') {
      if (named.fee !== null) continue;
      for (const sp of SLIPSTREAM_SPACINGS) lookups.push(attempt(rpc.read({ address: f.address, abi: F_SLIP, functionName: 'getPool', args: [named.a, named.b, sp] }, block)));
    }
  }
  const found = (await Promise.all(lookups)).filter((a): a is Address => !!a && a !== ZERO);
  return [...new Set(found.map((a) => a.toLowerCase()))].map((a) => found.find((x) => x.toLowerCase() === a)!);
}

// ---------- the answer ----------

export interface LiquidityAnswer {
  liquidity_usd: number;
  pool: Address;
  pool_query: string;
  chain: string;
  chain_id: number;
  dex: string;
  fee_bps: number | null;
  tokens: PricedToken[];
  block_number: number;
  confirmed_by_second_rpc: boolean;
  as_of: string;
  method: string;
  confidence: number;
  explanation: string;
  other_matches?: { pool: Address; dex: string; fee_bps: number | null; liquidity_usd: number }[];
}

/** Pools read at one pinned block, deepest first. */
export interface PoolsRead {
  chain: ChainSettings;
  block: bigint;
  primary: ChainRpc;
  second: ChainRpc | null;
  named: NamedPool | null;
  measured: MeasuredPool[];
}
export interface MeasuredPool {
  shape: PoolShape;
  priced: { ok: true; tokens: PricedToken[]; derived: boolean; staleVolatileFeed: boolean };
  total: number;
}

/** `final` marks a refusal that must stand (the chain gave conflicting data), so no other source is tried. */
export type Result = { status: number; body: LiquidityAnswer | IndexedAnswer | { error: string }; final?: true };

/** Fee in basis points -> "0.05%". */
const pct = (bps: number | null) => (bps === null ? '' : ` ${Number((bps / 100).toPrecision(4))}%`);
/** A USD price with enough digits for tiny token prices. */
const px = (n: number) => (n >= 1 ? usd(n) : `$${Number(n.toPrecision(6))}`);
const usd = (n: number) => `$${n.toLocaleString('en-US', { maximumFractionDigits: 2, minimumFractionDigits: 2 })}`;

export class PoolLiquidityMiner {
  private readonly now: () => number;
  private readonly rpcsFor: (chain: ChainSettings['key']) => ChainRpc[];
  private cache = new Map<string, { at: number; result: Result }>();

  private readonly index: PoolIndex | null;

  constructor(opts: { rpcs?: (chain: ChainSettings['key']) => ChainRpc[]; now?: () => number; cacheMs?: number; index?: PoolIndex | null } = {}) {
    this.now = opts.now ?? Date.now;
    this.index = opts.index === undefined ? new PoolIndex({ now: this.now }) : opts.index;
    this.rpcsFor = opts.rpcs ?? ((c) => CHAINS[c].rpcs.map((u) => viemRpc(c, u)));
    this.cacheMs = opts.cacheMs ?? 15_000;
  }

  private readonly cacheMs: number;

  async quote(poolRaw: unknown, chainRaw: unknown): Promise<Result> {
    const pool = typeof poolRaw === 'string' ? poolRaw.trim() : '';
    if (!pool) return { status: 400, body: { error: 'pool is required: a pool address (0x…) or a name such as "WETH/USDC 0.05% Uniswap v3"' } };
    if (pool.length > 120) return { status: 400, body: { error: 'pool must be at most 120 characters' } };
    const chainKey = normalizeChain(chainRaw);
    const key = `${chainKey ?? String(chainRaw ?? '').trim().toLowerCase()}:${pool.toLowerCase()}`;
    const hit = this.cache.get(key);
    if (hit && this.now() - hit.at < this.cacheMs) return hit.result;
    let result: Result;
    if (!chainKey) {
      result = await this.fromIndex(pool, chainRaw, `Argus reads pools on-chain on Ethereum, Base and Arbitrum; "${String(chainRaw ?? '')}" is not one of them.`, null);
    } else if (POOL_ID_RE.test(pool)) {
      const refusal: Result = { status: 422, body: { error: 'That is a 32-byte pool id (Uniswap v4 or Balancer). Argus reads pools that are their own contracts (Uniswap v2/v3, Aerodrome, Curve-style) on-chain; v4 and Balancer pools are not supported yet' } };
      result = await this.fromIndex(pool, chainRaw, 'The pool is a Uniswap v4 or Balancer pool id, which Argus does not read on-chain.', refusal);
    } else {
      const onChain = await this.measure(chainKey, pool);
      result = onChain.status === 200 || onChain.final ? onChain : await this.fromIndex(pool, chainRaw, `Argus's own on-chain read could not answer: ${(onChain.body as { error: string }).error}.`, onChain);
    }
    if (result.status === 200) this.cache.set(key, { at: this.now(), result });
    if (this.cache.size > 500) this.cache.clear();
    return result;
  }

  /** The index fallback; when it can't answer either, the on-chain refusal (if any) is the clearer reason. */
  private async fromIndex(pool: string, chainRaw: unknown, why: string, onChain: Result | null): Promise<Result> {
    if (!this.index) return onChain ?? { status: 400, body: { error: `Argus reads pools on Ethereum, Base and Arbitrum; "${String(chainRaw ?? '')}" is not one of them` } };
    const r = await this.index.quote(pool, chainRaw, why);
    if (r.ok) return { status: 200, body: r.answer };
    if (!onChain) return { status: r.status, body: { error: r.error } };
    return { status: onChain.status, body: { error: `${(onChain.body as { error: string }).error}. The pool index could not answer either: ${r.error}` } };
  }

  /**
   * Finds and reads the pool (or every pool a name matches) at one pinned block, deepest first. Used by `measure`
   * and by the trade quotes of the plain-English pool depth miner.
   */
  async readPools(chainKey: ChainSettings['key'], pool: string): Promise<PoolsRead | Result> {
    const chain = CHAINS[chainKey];
    const rpcs = this.rpcsFor(chainKey);
    // Pin one block both RPCs have: a little behind the slower one's head.
    const heads = await Promise.all(rpcs.map((r) => attempt<bigint>(r.blockNumber())));
    const live = rpcs.map((r, i) => ({ r, head: heads[i] })).filter((x): x is { r: ChainRpc; head: bigint } => typeof x.head === 'bigint');
    if (!live.length) return { status: 503, body: { error: `No ${chain.name} RPC answered; try again shortly` } };
    const block = live.reduce((m, x) => (x.head < m ? x.head : m), live[0]!.head) - 2n;
    const primary = live[0]!.r;
    const second = live[1]?.r ?? null;

    let addresses: Address[];
    let named: NamedPool | null = null;
    if (ADDRESS_RE.test(pool)) addresses = [pool as Address];
    else {
      const parsed = parsePoolName(pool, chain);
      if ('error' in parsed) return { status: 400, body: { error: parsed.error } };
      named = parsed;
      try {
        addresses = await findPools(primary, chain, parsed, block);
      } catch (err) {
        return { status: 503, body: { error: `Could not look up pools on ${chain.name}: ${(err as Error).message}` } };
      }
      if (!addresses.length) {
        const what = [parsed.symbols.join('/'), parsed.fee !== null ? `${parsed.fee / 10_000}%` : '', parsed.dex ?? ''].filter(Boolean).join(' ');
        return { status: 404, body: { error: `No ${what} pool found on ${chain.name} in ${chain.factories.map((f) => f.dex).join(', ')}` } };
      }
    }

    const nowSec = Math.floor(this.now() / 1000);
    const measured: MeasuredPool[] = [];
    let lastProblem: Result | null = null;
    const results = await Promise.all(
      addresses.map(async (addr): Promise<(typeof measured)[number] | Result> => {
        try {
          const shape = await readPool(primary, chain, addr, block);
          const priced = await priceTokens(primary, chain, shape, block, nowSec);
          if (!priced.ok) return { status: 422, body: { error: priced.why } };
          return { shape, priced, total: priced.tokens.reduce((s, t) => s + t.value_usd, 0) };
        } catch (err) {
          if (err instanceof UnsupportedPool) return { status: 422, body: { error: err.message } };
          return { status: 503, body: { error: `Could not read ${addr} on ${chain.name}: ${(err as Error).message.split('\n')[0]}` } };
        }
      }),
    );
    for (const r of results) {
      if ('shape' in r) measured.push(r);
      else lastProblem = r;
    }
    if (!measured.length) return lastProblem ?? { status: 503, body: { error: 'No pool could be read' } };
    measured.sort((x, y) => y.total - x.total);
    return { chain, block, primary, second, named, measured };
  }

  private async measure(chainKey: ChainSettings['key'], pool: string): Promise<Result> {
    const read = await this.readPools(chainKey, pool);
    if (!('measured' in read)) return read;
    return this.answerFrom(read, pool);
  }

  /** The answer for pools already read: the deepest one, its balances confirmed on a second RPC at the same block. */
  async answerFrom(read: PoolsRead, pool: string): Promise<Result> {
    const { chain, block, second, named, measured } = read;
    const best = measured[0]!;

    // Confirm the balances on a second, independent RPC at the same block.
    let confirmed = false;
    let secondNote = 'no second RPC was reachable, so the balances were read from one RPC only';
    if (second) {
      const again = await Promise.all(
        best.shape.tokens.map((t) => attempt<bigint>(second.read({ address: t.address, abi: ERC20, functionName: 'balanceOf', args: [best.shape.address] }, block))),
      );
      if (again.every((v) => typeof v === 'bigint')) {
        if (again.every((v, i) => v === best.shape.tokens[i]!.raw)) {
          confirmed = true;
          secondNote = `the balances match exactly on a second, independent RPC (${new URL(second.url).host}) at the same block`;
        } else {
          return { status: 503, final: true, body: { error: `Two ${chain.name} RPCs disagree on this pool's balances at block ${block}; not reporting a figure that can't be confirmed` } };
        }
      } else secondNote = 'the second RPC did not answer, so the balances were read from one RPC only';
    }

    let confidence = 1;
    if (!confirmed) confidence = Math.min(confidence, 0.85);
    if (best.priced.derived) confidence = Math.min(confidence, 0.9);
    if (best.priced.staleVolatileFeed) confidence = Math.min(confidence, 0.9);
    if (named && measured.length > 1 && !named.dex && named.fee === null) confidence = Math.min(confidence, 0.95);

    const total = Number(best.priced.tokens.reduce((s, t) => s.plus(t.value_usd), new D(0)).toFixed(2));
    const parts = best.priced.tokens.map((t) => `${Number(t.balance).toLocaleString('en-US', { maximumFractionDigits: 4 })} ${t.symbol} × ${px(t.price_usd)} = ${usd(t.value_usd)}`);
    const where = `${best.shape.dex}${pct(best.shape.feeBps)} pool ${best.shape.address} on ${chain.name}`;
    const pick =
      named && measured.length > 1
        ? ` "${pool}" matched ${measured.length} pools; this is the deepest (others: ${measured
            .slice(1)
            .map((m) => `${m.shape.dex}${pct(m.shape.feeBps)} ${usd(m.total)}`)
            .join(', ')}).`
        : named
          ? ` "${pool}" matched this one pool.`
          : '';
    const body: LiquidityAnswer = {
      liquidity_usd: total,
      pool: best.shape.address,
      pool_query: pool,
      chain: chain.name,
      chain_id: chain.chainId,
      dex: best.shape.dex,
      fee_bps: best.shape.feeBps,
      tokens: best.priced.tokens,
      block_number: Number(block),
      confirmed_by_second_rpc: confirmed,
      as_of: new Date(this.now()).toISOString(),
      method: 'token balances held by the pool contract, read on-chain at a pinned block, priced with Chainlink on-chain USD feeds',
      confidence,
      explanation: `The ${where} holds ${usd(total)} at block ${block}: ${parts.join(' + ')}. Balances are the tokens the pool contract holds, read from the chain; prices are from ${[...new Set(best.priced.tokens.map((t) => t.price_source))].join(' and ')}; ${secondNote}.${pick} This is the pool's total reserves, not the depth available at a given slippage.`,
      ...(named && measured.length > 1
        ? { other_matches: measured.slice(1).map((m) => ({ pool: m.shape.address, dex: m.shape.dex, fee_bps: m.shape.feeBps, liquidity_usd: Number(m.total.toFixed(2)) })) }
        : {}),
    };
    return { status: 200, body };
  }
}

/**
 * GET /telegraph/miner/pool-liquidity?pool=…&chain=… (the endpoint Telegraph calls, with X-API-Key), its health
 * check, and GET /telegraph/miner-liquidity.yaml (the YAML to register).
 */
export function registerPoolLiquidityMiner(
  app: FastifyInstance,
  miner: PoolLiquidityMiner,
  opts: { apiKey: string | null; yaml: string | null; stats?: MinerStats | null; logger: Logger; ratePerSec?: number; now?: () => number },
): void {
  const now = opts.now ?? Date.now;
  const allow = makeRateLimiter(opts.ratePerSec ?? 5, now);

  app.get<{ Querystring: { pool?: string; chain?: string } }>('/telegraph/miner/pool-liquidity', async (req, reply) => {
    if (opts.apiKey) {
      const got = req.headers['x-api-key'];
      if (typeof got !== 'string' || !sameKey(got, opts.apiKey)) return reply.code(401).send({ error: 'Missing or wrong X-API-Key' });
    }
    if (!allow(req.ip)) return reply.code(429).send({ error: 'Too many requests; slow down' });
    const r = await miner.quote(req.query.pool, req.query.chain);
    opts.stats?.note(r.status === 200 ? normalizeChain(req.query.chain) : null, r.status === 200, now());
    opts.logger.info(
      { pool: req.query.pool, chain: req.query.chain, status: r.status, liquidity: (r.body as LiquidityAnswer).liquidity_usd },
      'telegraph liquidity miner request',
    );
    return reply.code(r.status).send(r.body);
  });

  app.get('/telegraph/miner/pool-liquidity/health', async () => ({
    ok: true,
    intent: LIQUIDITY_MINER_INTENT,
    chains: Object.values(CHAINS).map((c) => c.name),
    auth: opts.apiKey ? 'X-API-Key' : 'none',
  }));

  app.get('/telegraph/miner-liquidity.yaml', async (_req, reply) => {
    if (!opts.yaml) return reply.code(404).send({ error: 'No liquidity miner YAML on this deployment' });
    return reply.type('text/yaml; charset=utf-8').send(opts.yaml);
  });
}
