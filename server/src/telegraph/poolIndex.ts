/**
 * Fallback for the pool liquidity miner: pools Argus can't read on-chain itself (chains it has no RPC for, such as
 * Solana or Avalanche, or tokens without a Chainlink feed, such as DEGEN or LDO) are looked up in DexScreener's
 * public pool index. Token symbols in a pool name are resolved to addresses with CoinGecko's token lists first, so a
 * scam token that copies a symbol (and often fakes its liquidity) is never picked. The answer says where the figure
 * came from and carries a lower confidence than an on-chain reading.
 */

type Fetch = (url: string, init?: { headers?: Record<string, string>; signal?: AbortSignal }) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

interface IndexChain {
  /** DexScreener chain id. */
  ds: string;
  /** CoinGecko token list name (tokens.coingecko.com/<name>/all.json). */
  cg: string;
  name: string;
  evm: boolean;
}

const CHAINS: Record<string, IndexChain> = {
  ethereum: { ds: 'ethereum', cg: 'ethereum', name: 'Ethereum', evm: true },
  base: { ds: 'base', cg: 'base', name: 'Base', evm: true },
  arbitrum: { ds: 'arbitrum', cg: 'arbitrum-one', name: 'Arbitrum', evm: true },
  optimism: { ds: 'optimism', cg: 'optimistic-ethereum', name: 'OP Mainnet', evm: true },
  polygon: { ds: 'polygon', cg: 'polygon-pos', name: 'Polygon', evm: true },
  bsc: { ds: 'bsc', cg: 'binance-smart-chain', name: 'BNB Chain', evm: true },
  avalanche: { ds: 'avalanche', cg: 'avalanche', name: 'Avalanche', evm: true },
  solana: { ds: 'solana', cg: 'solana', name: 'Solana', evm: false },
};

const ALIASES: Record<string, string> = {
  ethereum: 'ethereum', eth: 'ethereum', mainnet: 'ethereum', 'ethereum mainnet': 'ethereum', '1': 'ethereum', 'eip155:1': 'ethereum',
  base: 'base', 'base mainnet': 'base', '8453': 'base', 'eip155:8453': 'base',
  arbitrum: 'arbitrum', 'arbitrum one': 'arbitrum', arb: 'arbitrum', '42161': 'arbitrum', 'eip155:42161': 'arbitrum',
  optimism: 'optimism', 'op mainnet': 'optimism', op: 'optimism', '10': 'optimism', 'eip155:10': 'optimism',
  polygon: 'polygon', 'polygon pos': 'polygon', matic: 'polygon', pol: 'polygon', '137': 'polygon', 'eip155:137': 'polygon',
  bsc: 'bsc', bnb: 'bsc', 'bnb chain': 'bsc', 'bnb smart chain': 'bsc', 'binance smart chain': 'bsc', binance: 'bsc', '56': 'bsc', 'eip155:56': 'bsc',
  avalanche: 'avalanche', avax: 'avalanche', 'avalanche c chain': 'avalanche', 'avalanche c': 'avalanche', '43114': 'avalanche', 'eip155:43114': 'avalanche',
  solana: 'solana', sol: 'solana', 'solana mainnet': 'solana', 'solana mainnet beta': 'solana',
};

export function indexChain(raw: unknown): IndexChain | null {
  if (typeof raw !== 'string') return null;
  const k = ALIASES[raw.trim().toLowerCase().replace(/[_-]/g, ' ').replace(/\s+/g, ' ')];
  return k ? CHAINS[k]! : null;
}

/** Native coins trade as their wrapped token in pools. */
const WRAPPED: Record<string, string> = { ETH: 'WETH', SOL: 'WSOL', AVAX: 'WAVAX', BNB: 'WBNB', MATIC: 'WMATIC', POL: 'WPOL', BTC: 'WBTC' };

/**
 * Canonical addresses for major tokens where CoinGecko's list is missing or misleading (its BNB Chain "USDT" entry is
 * not Binance-Peg USDT, and Polygon's WMATIC is now listed as WPOL). Tried before the list's own entries.
 */
const PINNED: Record<string, Record<string, string[]>> = {
  bsc: {
    USDT: ['0x55d398326f99059fF775485246999027B3197955'],
    USDC: ['0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d'],
    WBNB: ['0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c'],
    BTCB: ['0x7130d2A12B9BCbFAe4f2634d864A1Ee1Ce3Ead9c'],
  },
  polygon: {
    WMATIC: ['0x0d500B1d8E8eF31E21C99d1Db9A6444d3ADf1270'],
    WPOL: ['0x0d500B1d8E8eF31E21C99d1Db9A6444d3ADf1270'],
    USDC: ['0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359'],
    'USDC.E': ['0x2791Bca1f2de4661ED88A30C99A7a9449Aa84174'],
    USDT: ['0xc2132D05D31c914a87C6611C10748AEb04B58e8F'],
    WETH: ['0x7ceB23fD6bC0adD59E62ac25578270cFf1b9f619'],
  },
};

const DEXES: [RegExp, string][] = [
  [/SLIPSTREAM|AERODROME|\bAERO\b/, 'aerodrome'],
  [/SUSHI\w*/, 'sushiswap'],
  [/PANCAKE\w*/, 'pancakeswap'],
  [/UNISWAP|\bUNI\b/, 'uniswap'],
  [/CURVE/, 'curve'],
  [/BALANCER/, 'balancer'],
  [/VELODROME/, 'velodrome'],
  [/CAMELOT/, 'camelot'],
  [/TRADER\s*JOE|\bJOE\b|LFJ/, 'traderjoe'],
  [/QUICKSWAP/, 'quickswap'],
  [/RAYDIUM/, 'raydium'],
  [/ORCA|WHIRLPOOL/, 'orca'],
  [/METEORA/, 'meteora'],
  [/PUMP\s*SWAP|PUMPSWAP/, 'pumpswap'],
];

export interface ParsedName {
  symbols: string[];
  dex: string | null;
  version: string | null;
}

/** "Aerodrome DEGEN/WETH", "WETH/LDO Uniswap V2", "SOL-USDC Orca" -> symbols, DEX and version. */
export function parseName(raw: string): ParsedName {
  let s = raw.toUpperCase();
  s = s.replace(/\d+(?:\.\d+)?\s*%/g, ' ');
  let dex: string | null = null;
  for (const [re, id] of DEXES) {
    if (re.test(s)) {
      dex = id;
      s = s.replace(re, ' ');
      break;
    }
  }
  const vm = /\bV([234])\b/.exec(s);
  const version = vm ? `v${vm[1]}` : null;
  s = s.replace(/\b(POOL|PAIR|ON|THE|V2|V3|V4|AMM|CLMM|CPMM|DLMM|DEX|LP|ETHEREUM|BASE|ARBITRUM|SOLANA|MAINNET|POLYGON|AVALANCHE|BSC|OPTIMISM)\b/g, ' ');
  const symbols = s.split(/[\s/\-_:,|]+/).map((p) => p.replace(/^\$/, '')).filter(Boolean);
  return { symbols, dex, version };
}

interface DsPair {
  chainId: string;
  dexId: string;
  url?: string;
  pairAddress: string;
  labels?: string[];
  baseToken: { address: string; symbol: string };
  quoteToken: { address: string; symbol: string };
  priceUsd?: string;
  liquidity?: { usd?: number; base?: number; quote?: number };
  volume?: { h24?: number };
}

export interface IndexedAnswer {
  liquidity_usd: number;
  pool: string;
  pool_query: string;
  chain: string;
  dex: string;
  tokens: { symbol: string; address: string; amount: number }[];
  volume_24h_usd: number | null;
  as_of: string;
  source: string;
  source_url: string;
  method: string;
  confidence: number;
  explanation: string;
  other_matches?: { pool: string; dex: string; liquidity_usd: number }[];
}

export type IndexResult = { ok: true; answer: IndexedAnswer } | { ok: false; status: number; error: string };

const EVM_ADDR = /^0x[0-9a-fA-F]{40}$/;
const SOL_ADDR = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const usd = (n: number) => `$${n.toLocaleString('en-US', { maximumFractionDigits: 2, minimumFractionDigits: 2 })}`;
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

export class PoolIndex {
  private readonly fetch: Fetch;
  private readonly now: () => number;
  private lists = new Map<string, { at: number; bySymbol: Map<string, string[]> }>();

  constructor(opts: { fetch?: Fetch; now?: () => number } = {}) {
    this.fetch = opts.fetch ?? ((u, i) => fetch(u, i) as ReturnType<Fetch>);
    this.now = opts.now ?? Date.now;
  }

  private async get(url: string): Promise<unknown> {
    const r = await this.fetch(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(8000) });
    if (!r.ok) throw new Error(`${new URL(url).host} answered ${r.status}`);
    return r.json();
  }

  /** Symbol -> token addresses from CoinGecko's list for the chain (cached for 12 hours). */
  private async tokenList(chain: IndexChain): Promise<Map<string, string[]>> {
    const hit = this.lists.get(chain.cg);
    if (hit && this.now() - hit.at < 12 * 3600_000) return hit.bySymbol;
    const body = (await this.get(`https://tokens.coingecko.com/${chain.cg}/all.json`)) as { tokens?: { symbol: string; address: string }[] };
    const bySymbol = new Map<string, string[]>();
    for (const t of body.tokens ?? []) {
      const k = t.symbol.toUpperCase();
      bySymbol.set(k, [...(bySymbol.get(k) ?? []), t.address]);
    }
    this.lists.set(chain.cg, { at: this.now(), bySymbol });
    return bySymbol;
  }

  private answer(chain: IndexChain, query: string, best: DsPair, others: DsPair[], why: string): IndexedAnswer {
    const liq = Number((best.liquidity?.usd ?? 0).toFixed(2));
    const pair = `${best.baseToken.symbol}/${best.quoteToken.symbol}`;
    const dex = `${best.dexId}${best.labels?.length ? ` ${best.labels.join(' ')}` : ''}`;
    const tokens = [
      { symbol: best.baseToken.symbol, address: best.baseToken.address, amount: best.liquidity?.base ?? 0 },
      { symbol: best.quoteToken.symbol, address: best.quoteToken.address, amount: best.liquidity?.quote ?? 0 },
    ];
    const held = tokens.map((t) => `${t.amount.toLocaleString('en-US', { maximumFractionDigits: 4 })} ${t.symbol}`).join(' + ');
    const pick = others.length ? ` "${query}" matched ${others.length + 1} pools; this is the deepest (others: ${others.map((o) => `${o.dexId} ${usd(o.liquidity?.usd ?? 0)}`).join(', ')}).` : '';
    return {
      liquidity_usd: liq,
      pool: best.pairAddress,
      pool_query: query,
      chain: chain.name,
      dex,
      tokens,
      volume_24h_usd: best.volume?.h24 ?? null,
      as_of: new Date(this.now()).toISOString(),
      source: 'DexScreener',
      source_url: best.url ?? `https://dexscreener.com/${chain.ds}/${best.pairAddress}`,
      method: 'pool reserves valued in USD by the DexScreener index; token symbols resolved with CoinGecko token lists',
      confidence: 0.8,
      explanation: `The ${dex} ${pair} pool ${best.pairAddress} on ${chain.name} holds ${usd(liq)} (${held}), as reported by the DexScreener index. ${why} Argus could not read this pool on-chain itself, so this figure is from an indexer rather than a direct chain read, hence confidence 0.8.${pick} This is the pool's total reserves, not the depth available at a given slippage.`,
      ...(others.length ? { other_matches: others.map((o) => ({ pool: o.pairAddress, dex: o.dexId, liquidity_usd: Number((o.liquidity?.usd ?? 0).toFixed(2)) })) } : {}),
    };
  }

  async quote(poolRaw: unknown, chainRaw: unknown, why: string): Promise<IndexResult> {
    const chain = indexChain(chainRaw);
    if (!chain) return { ok: false, status: 400, error: `"${String(chainRaw ?? '')}" is not a chain Argus covers (Ethereum, Base, Arbitrum, OP Mainnet, Polygon, BNB Chain, Avalanche, Solana)` };
    const pool = typeof poolRaw === 'string' ? poolRaw.trim() : '';
    if (!pool) return { ok: false, status: 400, error: 'pool is required' };
    try {
      if ((chain.evm && EVM_ADDR.test(pool)) || (!chain.evm && SOL_ADDR.test(pool)) || /^0x[0-9a-fA-F]{64}$/.test(pool)) {
        const body = (await this.get(`https://api.dexscreener.com/latest/dex/pairs/${chain.ds}/${pool}`)) as { pairs?: DsPair[] | null };
        const p = (body.pairs ?? []).find((x) => same(x.pairAddress, pool) && (x.liquidity?.usd ?? 0) > 0);
        if (!p) return { ok: false, status: 404, error: `No pool ${pool} with liquidity found on ${chain.name}` };
        return { ok: true, answer: this.answer(chain, pool, p, [], why) };
      }
      return await this.byName(chain, pool, why);
    } catch (err) {
      return { ok: false, status: 503, error: `Pool index unavailable: ${(err as Error).message}` };
    }
  }

  private async byName(chain: IndexChain, pool: string, why: string): Promise<IndexResult> {
    const parsed = parseName(pool);
    if (parsed.symbols.length !== 2) return { ok: false, status: 400, error: `Could not read a token pair from "${pool}"; give it as TOKEN/TOKEN, optionally with the DEX, or give the pool address` };
    const list = await this.tokenList(chain);
    const pinned = PINNED[chain.ds] ?? {};
    const resolve = (sym: string) => {
      const k = WRAPPED[sym] ?? sym;
      const all = [...(pinned[k] ?? pinned[sym] ?? []), ...(list.get(k) ?? list.get(sym.replace(/\./g, '')) ?? [])];
      return all.filter((a, i) => all.findIndex((b) => same(a, b)) === i);
    };
    const [ca, cb] = parsed.symbols.map(resolve) as [string[], string[]];
    const missing = parsed.symbols.filter((_, i) => ![ca, cb][i]!.length);
    if (missing.length) return { ok: false, status: 404, error: `${missing.join(' and ')} is not a token CoinGecko lists on ${chain.name}; give the pool address instead` };
    // List each token's pools (a major token like WETH has too many for the index to return them all) and keep the
    // ones paired with the other token.
    const pairs: DsPair[] = [];
    const lookups = [
      // A symbol can have several listed addresses (PEPE has three on Ethereum, the real one last); try up to four.
      ...ca.slice(0, 4).map((addr) => [addr, cb] as const),
      ...cb.slice(0, 4).map((addr) => [addr, ca] as const),
    ];
    const lists = await Promise.all(
      lookups.map(([addr]) => this.get(`https://api.dexscreener.com/token-pairs/v1/${chain.ds}/${addr}`).catch(() => null) as Promise<DsPair[] | null>),
    );
    if (lists.every((l) => l === null)) throw new Error('DexScreener did not answer');
    lookups.forEach(([addr, other], i) => {
      for (const p of lists[i] ?? []) {
        const otherSide = same(p.baseToken.address, addr) ? p.quoteToken.address : same(p.quoteToken.address, addr) ? p.baseToken.address : null;
        if (otherSide && other.some((o) => same(o, otherSide)) && (p.liquidity?.usd ?? 0) > 0) pairs.push(p);
      }
    });
    // DexScreener files some Aerodrome pools under "aero".
    const dexMatch = (id: string) => !parsed.dex || id.includes(parsed.dex) || (parsed.dex === 'aerodrome' && id === 'aero');
    let matches = pairs.filter((p) => dexMatch(p.dexId.toLowerCase()));
    if (parsed.version) {
      const v = matches.filter((p) => (p.labels ?? []).some((l) => l.toLowerCase() === parsed.version));
      // DexScreener leaves the label off most v2-style pools; only narrow when the label is present somewhere.
      if (v.length || parsed.version !== 'v2') matches = v.length ? v : matches.filter((p) => !(p.labels ?? []).length);
    }
    const what = [parsed.symbols.join('/'), parsed.dex ?? '', parsed.version ?? ''].filter(Boolean).join(' ');
    if (!matches.length) return { ok: false, status: 404, error: `No ${what} pool with liquidity found on ${chain.name}` };
    const seen = new Set<string>();
    matches = matches.filter((p) => !seen.has(p.pairAddress.toLowerCase()) && seen.add(p.pairAddress.toLowerCase()));
    matches.sort((x, y) => (y.liquidity?.usd ?? 0) - (x.liquidity?.usd ?? 0));
    return { ok: true, answer: this.answer(chain, pool, matches[0]!, matches.slice(1, 5), why) };
  }
}
