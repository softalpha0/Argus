import { describe, expect, it } from 'vitest';
import { PoolIndex, indexChain, parseName } from '../src/telegraph/poolIndex.js';
import { PoolLiquidityMiner } from '../src/telegraph/poolLiquidity.js';

const NOW = Date.parse('2026-12-20T12:00:00Z');
const LDO = '0x5A98FcBEA516Cf06857215779Fd812CA3beF1B32';
const FAKE_LDO = '0x673CDBcB4aD81fC325c84463e2EEe02F90AA97c1';
const WETH = '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2';
const SOL_POOL = 'D2G7dVp1tSsxKx9hs4PLvG5nECszWLg5A1YzahmFx8Pp';

const pair = (addr: string, dexId: string, labels: string[] | undefined, base: [string, string], quote: [string, string], usd: number) => ({
  chainId: 'ethereum',
  dexId,
  labels,
  pairAddress: addr,
  url: `https://dexscreener.com/ethereum/${addr}`,
  baseToken: { address: base[0], symbol: base[1] },
  quoteToken: { address: quote[0], symbol: quote[1] },
  liquidity: { usd, base: 1000, quote: 2 },
  volume: { h24: 500 },
});

function fakeFetch(routes: Record<string, unknown>, calls: string[] = []) {
  return async (url: string) => {
    calls.push(url);
    const key = Object.keys(routes).find((k) => url.toLowerCase().endsWith(k.toLowerCase()));
    if (!key) return { ok: false, status: 404, json: async () => ({}) };
    return { ok: true, status: 200, json: async () => routes[key] };
  };
}

const ETH_LIST = { tokens: [{ symbol: 'LDO', address: LDO.toLowerCase() }, { symbol: 'WETH', address: WETH.toLowerCase() }, { symbol: 'ETH', address: '0x5e21d1ee5cf0077b314c381720273ae82378d613' }] };
const LDO_PAIRS = [
  pair('0x1111111111111111111111111111111111111111', 'uniswap', ['v3'], [LDO, 'LDO'], [WETH, 'WETH'], 1_351_632.34),
  pair('0x454F11D58E27858926d7a4ECE8bfEA2c33E97B13', 'uniswap', ['v2'], [LDO, 'LDO'], [WETH, 'WETH'], 7_485.15),
  pair('0x2222222222222222222222222222222222222222', 'sushiswap', undefined, [LDO, 'LDO'], [WETH, 'WETH'], 18_482.04),
  pair('0x3333333333333333333333333333333333333333', 'uniswap', ['v4'], [LDO, 'LDO'], ['0x0000000000000000000000000000000000000000', 'ETH'], 65_469.58),
];
const routes = {
  '/ethereum/all.json': ETH_LIST,
  [`/token-pairs/v1/ethereum/${LDO}`]: LDO_PAIRS,
  [`/token-pairs/v1/ethereum/${WETH}`]: [],
  // A copycat "LDO" with faked liquidity: it is not on the token list, so it is never asked for.
  [`/token-pairs/v1/ethereum/${FAKE_LDO}`]: [pair('0x9999999999999999999999999999999999999999', 'uniswap', ['v2'], [FAKE_LDO, 'LDO'], [WETH, 'WETH'], 138_000_000)],
  [`/latest/dex/pairs/solana/${SOL_POOL}`]: {
    pairs: [{ ...pair(SOL_POOL, 'orca', ['wp'], ['jupSoLaHXQiZZTSfEWMTRRgpnyFm8f6sZdosWBjx93v', 'JupSOL'], ['J1toso1uCk3RLmjorhTtrVwY9HJ7X8V9yYac6Y7kGCPn', 'JitoSOL'], 44_372.42), chainId: 'solana' }],
  },
};

describe('parseName / indexChain', () => {
  it('reads the pair, DEX and version from the names Telegraph sends', () => {
    expect(parseName('Aerodrome DEGEN/WETH')).toEqual({ symbols: ['DEGEN', 'WETH'], dex: 'aerodrome', version: null });
    expect(parseName('WETH/LDO Uniswap V2')).toEqual({ symbols: ['WETH', 'LDO'], dex: 'uniswap', version: 'v2' });
    expect(parseName('SOL-USDC 0.04% Orca pool')).toEqual({ symbols: ['SOL', 'USDC'], dex: 'orca', version: null });
  });
  it('knows the chains other miners are asked about', () => {
    expect(['solana', 'Avalanche', '43114', 'BNB Chain', 'polygon', 'nowhere'].map((c) => indexChain(c)?.name ?? null)).toEqual([
      'Solana', 'Avalanche', 'Avalanche', 'BNB Chain', 'Polygon', null,
    ]);
  });
});

describe('PoolIndex', () => {
  it('finds the pool for the named DEX and version, using the listed token rather than a copycat', async () => {
    const calls: string[] = [];
    const r = await new PoolIndex({ fetch: fakeFetch(routes, calls), now: () => NOW }).quote('WETH/LDO Uniswap V2', 'ethereum', 'test.');
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.answer.pool).toBe('0x454F11D58E27858926d7a4ECE8bfEA2c33E97B13');
    expect(r.answer.liquidity_usd).toBe(7485.15);
    expect(r.answer.confidence).toBe(0.8);
    expect(r.answer.explanation).toMatch(/DexScreener/);
    expect(calls.some((u) => u.includes(FAKE_LDO))).toBe(false);
  });
  it('picks the deepest pool when no DEX is named, and lists the others', async () => {
    const r = await new PoolIndex({ fetch: fakeFetch(routes), now: () => NOW }).quote('LDO/ETH', 'ethereum', 'test.');
    if (!r.ok) throw new Error(r.error);
    expect(r.answer.liquidity_usd).toBe(1_351_632.34);
    expect(r.answer.other_matches?.length).toBe(2);
  });
  it('reads a Solana pool by address', async () => {
    const r = await new PoolIndex({ fetch: fakeFetch(routes), now: () => NOW }).quote(SOL_POOL, 'solana', 'test.');
    if (!r.ok) throw new Error(r.error);
    expect(r.answer.chain).toBe('Solana');
    expect(r.answer.liquidity_usd).toBe(44_372.42);
  });
  it('refuses tokens it cannot resolve, and unknown chains, instead of guessing', async () => {
    const ix = new PoolIndex({ fetch: fakeFetch(routes), now: () => NOW });
    expect(await ix.quote('NOPE/WETH', 'ethereum', '')).toMatchObject({ ok: false, status: 404 });
    expect(await ix.quote('LDO/WETH Curve', 'ethereum', '')).toMatchObject({ ok: false, status: 404 });
    expect(await ix.quote('LDO/WETH', 'tron', '')).toMatchObject({ ok: false, status: 400 });
  });
  it('reports the index being down as 503', async () => {
    const down = async () => {
      throw new Error('network down');
    };
    expect(await new PoolIndex({ fetch: down, now: () => NOW }).quote(SOL_POOL, 'solana', '')).toMatchObject({ ok: false, status: 503 });
  });
});

describe('PoolLiquidityMiner with the index fallback', () => {
  it('answers a chain it has no RPC for from the index', async () => {
    const m = new PoolLiquidityMiner({ now: () => NOW, rpcs: () => [], index: new PoolIndex({ fetch: fakeFetch(routes), now: () => NOW }) });
    const r = await m.quote(SOL_POOL, 'solana');
    expect(r.status).toBe(200);
    expect((r.body as { explanation: string }).explanation).toMatch(/not one of them/);
  });
  it('falls back on a chain it reads when its own on-chain read cannot answer', async () => {
    const m = new PoolLiquidityMiner({ now: () => NOW, rpcs: () => [], index: new PoolIndex({ fetch: fakeFetch(routes), now: () => NOW }) });
    const r = await m.quote('WETH/LDO Uniswap V2', 'ethereum');
    expect(r.status).toBe(200);
    expect((r.body as { pool: string }).pool).toBe('0x454F11D58E27858926d7a4ECE8bfEA2c33E97B13');
    expect((r.body as { explanation: string }).explanation).toMatch(/on-chain read could not answer/);
  });
  it('still refuses an unknown chain when the index cannot help', async () => {
    const m = new PoolLiquidityMiner({ now: () => NOW, rpcs: () => [], index: new PoolIndex({ fetch: fakeFetch(routes), now: () => NOW }) });
    expect((await m.quote('LDO/WETH', 'tron')).status).toBe(400);
  });
});
