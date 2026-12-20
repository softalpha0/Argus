import { describe, expect, it } from 'vitest';
import pino from 'pino';
import Fastify from 'fastify';
import {
  CHAINS,
  PoolLiquidityMiner,
  normalizeChain,
  parsePoolName,
  registerPoolLiquidityMiner,
  type ChainRpc,
  type LiquidityAnswer,
  type ReadCall,
} from '../src/telegraph/poolLiquidity.js';

const NOW = Date.UTC(2026, 11, 18, 3);
const NOW_SEC = Math.floor(NOW / 1000);
const eth = CHAINS.ethereum;
const WETH = '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2';
const USDC = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48';
const USDT = '0xdAC17F958D2ee523a2206206994597C13D831ec7';
const DAI = '0x6B175474E89094C44Da98b954EedeAC495271d0F';
const PEPE = '0x6982508145454Ce325dDbE47a25d4ec3d2311933';
const MEME = '0x1111111111111111111111111111111111111111';
const V3_POOL = '0x88e6A0c2dDD26FEEb64F039a2c41296FcB3f5640';
const V3_POOL_30 = '0x8ad599c3A0ff1De082011EFDDc58f1908eb6e6D8';
const V2_PEPE = '0xA43fe16908251ee70EF74718545e4FE6C5cCEc9f';
const BOTH_UNKNOWN = '0x2222222222222222222222222222222222222222';
const CURVE_POOL = '0xbEbc44782C7dB0a1A60Cb6fe97d0b483032FF1C7';
const UNI_V3_FACTORY = eth.factories[0]!.address;
const UNI_V2_FACTORY = eth.factories[1]!.address;

type Answers = Record<string, unknown>;
const k = (address: string, fn: string, args: readonly unknown[] = []) => `${address.toLowerCase()}|${fn}|${args.map((a) => String(a).toLowerCase()).join(',')}`;

/** A fake RPC answering from a table; anything missing reverts, like a real call to a missing function. */
function fakeRpc(url: string, table: Answers, head = 1000n): ChainRpc & { calls: string[] } {
  const calls: string[] = [];
  return {
    url,
    calls,
    blockNumber: async () => head,
    read: async (call: ReadCall) => {
      const key = k(call.address, call.functionName, call.args ?? []);
      calls.push(key);
      if (!(key in table)) throw new Error(`execution reverted: ${key}`);
      const v = table[key];
      if (v instanceof Error) throw v;
      return v;
    },
  };
}

const feed = (price: bigint, ageSec = 600) => [1n, price, 0n, BigInt(NOW_SEC - ageSec), 1n] as const;
const erc20 = (addr: string, symbol: string, decimals: number, balances: Record<string, bigint>): Answers => ({
  [k(addr, 'symbol')]: symbol,
  [k(addr, 'decimals')]: decimals,
  ...Object.fromEntries(Object.entries(balances).map(([holder, bal]) => [k(addr, 'balanceOf', [holder]), bal])),
});

/** Ethereum state: two WETH/USDC v3 pools, a PEPE/WETH v2 pair, an unpriceable pair and a Curve 3pool. */
function chainState(over: Answers = {}): Answers {
  return {
    // Chainlink: ETH $2,000, USDC/USDT/DAI $1 (stablecoin feeds update daily).
    [k(eth.feeds.ETH!, 'latestRoundData')]: feed(2000_00000000n),
    [k(eth.feeds.ETH!, 'decimals')]: 8,
    [k(eth.feeds.USDC!, 'latestRoundData')]: feed(1_00000000n, 12 * 3600),
    [k(eth.feeds.USDC!, 'decimals')]: 8,
    [k(eth.feeds.USDT!, 'latestRoundData')]: feed(1_00000000n, 12 * 3600),
    [k(eth.feeds.USDT!, 'decimals')]: 8,
    [k(eth.feeds.DAI!, 'latestRoundData')]: feed(1_00000000n, 3600),
    [k(eth.feeds.DAI!, 'decimals')]: 8,
    ...erc20(WETH, 'WETH', 18, { [V3_POOL]: 1000n * 10n ** 18n, [V3_POOL_30]: 100n * 10n ** 18n, [V2_PEPE]: 50n * 10n ** 18n }),
    ...erc20(USDC, 'USDC', 6, { [V3_POOL]: 3_000_000n * 10n ** 6n, [V3_POOL_30]: 50_000n * 10n ** 6n, [CURVE_POOL]: 1_000_000n * 10n ** 6n }),
    ...erc20(USDT, 'USDT', 6, { [CURVE_POOL]: 2_000_000n * 10n ** 6n }),
    ...erc20(DAI, 'DAI', 18, { [CURVE_POOL]: 500_000n * 10n ** 18n }),
    ...erc20(PEPE, 'PEPE', 18, { [V2_PEPE]: 10_000_000_000n * 10n ** 18n, [BOTH_UNKNOWN]: 5n * 10n ** 18n }),
    ...erc20(MEME, 'MEME', 18, { [BOTH_UNKNOWN]: 5n * 10n ** 18n }),
    // Uniswap v3 WETH/USDC 0.05% (USDC is token0).
    [k(V3_POOL, 'token0')]: USDC,
    [k(V3_POOL, 'token1')]: WETH,
    [k(V3_POOL, 'factory')]: UNI_V3_FACTORY,
    [k(V3_POOL, 'fee')]: 500,
    [k(V3_POOL, 'slot0')]: [1n << 96n, 0, 0, 0, 0, 0, true],
    // Uniswap v3 WETH/USDC 0.3%.
    [k(V3_POOL_30, 'token0')]: USDC,
    [k(V3_POOL_30, 'token1')]: WETH,
    [k(V3_POOL_30, 'factory')]: UNI_V3_FACTORY,
    [k(V3_POOL_30, 'fee')]: 3000,
    [k(V3_POOL_30, 'slot0')]: [1n << 96n, 0, 0, 0, 0, 0, true],
    // Uniswap v2 PEPE/WETH: 10bn PEPE against 50 WETH -> 1 PEPE = 0.000000005 WETH = $0.00001.
    [k(V2_PEPE, 'token0')]: PEPE,
    [k(V2_PEPE, 'token1')]: WETH,
    [k(V2_PEPE, 'factory')]: UNI_V2_FACTORY,
    [k(V2_PEPE, 'getReserves')]: [10_000_000_000n * 10n ** 18n, 50n * 10n ** 18n, 0],
    // A pair of two tokens no feed covers.
    [k(BOTH_UNKNOWN, 'token0')]: MEME,
    [k(BOTH_UNKNOWN, 'token1')]: PEPE,
    [k(BOTH_UNKNOWN, 'getReserves')]: [5n * 10n ** 18n, 5n * 10n ** 18n, 0],
    // Curve 3pool.
    [k(CURVE_POOL, 'coins', [0n])]: DAI,
    [k(CURVE_POOL, 'coins', [1n])]: USDC,
    [k(CURVE_POOL, 'coins', [2n])]: USDT,
    // Factories.
    [k(UNI_V3_FACTORY, 'getPool', [WETH, USDC, 500])]: V3_POOL,
    [k(UNI_V3_FACTORY, 'getPool', [WETH, USDC, 3000])]: V3_POOL_30,
    [k(UNI_V3_FACTORY, 'getPool', [WETH, USDC, 100])]: '0x0000000000000000000000000000000000000000',
    ...over,
  };
}

const minerWith = (primary: Answers, second: Answers | null = primary) =>
  new PoolLiquidityMiner({
    now: () => NOW,
    rpcs: () => [fakeRpc('https://rpc-a.example', primary), ...(second ? [fakeRpc('https://rpc-b.example', second)] : [])],
    index: null,
  });
const ok = (r: { status: number; body: unknown }) => {
  expect(r.status).toBe(200);
  return r.body as LiquidityAnswer;
};

describe('normalizeChain', () => {
  it('accepts common names and chain ids, and refuses the rest', () => {
    expect(['Ethereum', 'eth', 'mainnet', '1', 'Base', '8453', 'Arbitrum One', 'arbitrum-one', 'eip155:42161'].map(normalizeChain)).toEqual([
      'ethereum', 'ethereum', 'ethereum', 'ethereum', 'base', 'base', 'arbitrum', 'arbitrum', 'arbitrum',
    ]);
    expect(['solana', 'polygon', '', undefined, 7].map(normalizeChain)).toEqual([null, null, null, null, null]);
  });
});

describe('parsePoolName', () => {
  it('reads the two tokens, a fee tier and a DEX', () => {
    expect(parsePoolName('ETH-USDC 0.05% Uniswap v3', eth)).toMatchObject({ a: WETH, b: USDC, fee: 500, dex: 'Uniswap v3', symbols: ['ETH', 'USDC'] });
    expect(parsePoolName('usdc / weth pool', eth)).toMatchObject({ a: USDC, b: WETH, fee: null, dex: null });
    expect(parsePoolName('WBTC/USDT sushiswap', eth)).toMatchObject({ dex: 'SushiSwap v2' });
  });

  it('explains what it needs when it cannot read the pair', () => {
    expect(parsePoolName('FOO/BAR', eth)).toMatchObject({ error: expect.stringMatching(/Give the pool's address/) });
    expect(parsePoolName('USDC/USDC', eth)).toMatchObject({ error: expect.stringMatching(/same token twice/) });
  });
});

describe('PoolLiquidityMiner', () => {
  it('values a Uniswap v3 pool from its on-chain balances and Chainlink prices, confirmed on a second RPC', async () => {
    const b = ok(await minerWith(chainState()).quote(V3_POOL, 'ethereum'));
    // 3,000,000 USDC x $1 + 1,000 WETH x $2,000 = $5,000,000.
    expect(b).toMatchObject({ liquidity_usd: 5_000_000, dex: 'Uniswap v3', fee_bps: 5, chain: 'Ethereum', chain_id: 1, block_number: 998, confirmed_by_second_rpc: true, confidence: 1 });
    expect(b.tokens.map((t) => [t.symbol, t.balance, t.price_usd, t.value_usd])).toEqual([
      ['USDC', '3000000', 1, 3_000_000],
      ['WETH', '1000', 2000, 2_000_000],
    ]);
    expect(b.tokens[1]!.price_source).toMatch(/Chainlink ETH\/USD on Ethereum/);
    expect(b.explanation).toMatch(/Uniswap v3 0\.05% pool .* holds \$5,000,000\.00 at block 998/);
    expect(b.explanation).toMatch(/match exactly on a second, independent RPC \(rpc-b\.example\)/);
  });

  it('refuses to answer when the two RPCs disagree on the balances', async () => {
    const other = chainState({ [k(WETH, 'balanceOf', [V3_POOL])]: 999n * 10n ** 18n });
    const r = await minerWith(chainState(), other).quote(V3_POOL, 'ethereum');
    expect(r.status).toBe(503);
    expect((r.body as { error: string }).error).toMatch(/disagree/);
  });

  it('still answers from one RPC when the second is down, with lower confidence', async () => {
    const b = ok(await minerWith(chainState(), null).quote(V3_POOL, 'eth'));
    expect(b).toMatchObject({ liquidity_usd: 5_000_000, confirmed_by_second_rpc: false, confidence: 0.85 });
    expect(b.explanation).toMatch(/read from one RPC only/);
  });

  it("prices a token Chainlink doesn't cover from the pool's own price (Uniswap v2 reserves)", async () => {
    const b = ok(await minerWith(chainState()).quote(V2_PEPE, 'ethereum'));
    // 50 WETH x $2,000 = $100,000, and PEPE at the pool's price is worth the same.
    expect(b.liquidity_usd).toBe(200_000);
    expect(b.tokens[0]).toMatchObject({ symbol: 'PEPE', value_usd: 100_000, price_source: expect.stringMatching(/pool's own price against WETH/) });
    expect(b.tokens[0]!.price_usd).toBeCloseTo(0.00001, 10);
    expect(b.confidence).toBe(0.9);
  });

  it('reports no figure when neither token can be priced', async () => {
    const r = await minerWith(chainState()).quote(BOTH_UNKNOWN, 'ethereum');
    expect(r.status).toBe(422);
    expect((r.body as { error: string }).error).toMatch(/can't be priced/);
  });

  it('treats a feed older than a day as missing, and a slow ETH feed as lower confidence', async () => {
    const dead = chainState({ [k(eth.feeds.USDC!, 'latestRoundData')]: feed(1_00000000n, 30 * 3600) });
    // USDC can then be priced from the pool against WETH (slot0 price 1:1 raw -> 1e12 USDC per WETH... so priced, but derived).
    const b = ok(await minerWith(dead).quote(V3_POOL, 'ethereum'));
    expect(b.tokens[0]!.price_source).toMatch(/pool's own price/);
    expect(b.confidence).toBe(0.9);
    const slow = chainState({ [k(eth.feeds.ETH!, 'latestRoundData')]: feed(2000_00000000n, 5 * 3600) });
    expect(ok(await minerWith(slow).quote(V3_POOL, 'ethereum')).confidence).toBe(0.9);
  });

  it('reads a Curve-style pool by its coins', async () => {
    const b = ok(await minerWith(chainState()).quote(CURVE_POOL, 'ethereum'));
    expect(b).toMatchObject({ liquidity_usd: 3_500_000, dex: 'Curve-style' });
    expect(b.tokens.map((t) => t.symbol)).toEqual(['DAI', 'USDC', 'USDT']);
  });

  it('finds a pool by name and answers with the deepest match, listing the others', async () => {
    const b = ok(await minerWith(chainState()).quote('WETH/USDC', 'ethereum'));
    expect(b).toMatchObject({ pool: V3_POOL, liquidity_usd: 5_000_000, confidence: 0.95 });
    expect(b.other_matches).toEqual([{ pool: V3_POOL_30, dex: 'Uniswap v3', fee_bps: 30, liquidity_usd: 250_000 }]);
    expect(b.explanation).toMatch(/"WETH\/USDC" matched 2 pools; this is the deepest \(others: Uniswap v3 0\.3% \$250,000\.00\)/);
  });

  it('answers a fully named pool with full confidence', async () => {
    const b = ok(await minerWith(chainState()).quote('ETH/USDC 0.3% uniswap v3', 'ethereum'));
    expect(b).toMatchObject({ pool: V3_POOL_30, liquidity_usd: 250_000, confidence: 1 });
  });

  it('refuses unknown chains, empty or v4 pool ids, and unknown pairs, with a reason', async () => {
    const m = minerWith(chainState());
    expect((await m.quote(V3_POOL, 'solana')).status).toBe(400);
    expect((await m.quote('', 'ethereum')).status).toBe(400);
    expect((await m.quote(`0x${'ab'.repeat(32)}`, 'ethereum')).status).toBe(422);
    expect((await m.quote('FOO/BAR', 'ethereum')).status).toBe(400);
    expect((await m.quote('WBTC/DAI', 'ethereum')).status).toBe(404);
    const notPool = await m.quote('0x3333333333333333333333333333333333333333', 'ethereum');
    expect(notPool.status).toBe(422);
    expect((notPool.body as { error: string }).error).toMatch(/not a pool Argus can read/);
  });

  it('caches an answer for a few seconds', async () => {
    const rpc = fakeRpc('https://rpc-a.example', chainState());
    const m = new PoolLiquidityMiner({ now: () => NOW, rpcs: () => [rpc], index: null });
    await m.quote(V3_POOL, 'ethereum');
    const n = rpc.calls.length;
    await m.quote(V3_POOL.toLowerCase(), 'Ethereum');
    expect(rpc.calls.length).toBe(n);
  });
});

describe('registerPoolLiquidityMiner', () => {
  const build = (apiKey: string | null) => {
    const app = Fastify();
    registerPoolLiquidityMiner(app, minerWith(chainState()), { apiKey, yaml: 'version: "1"\n', logger: pino({ level: 'silent' }) });
    return app;
  };

  it('needs the X-API-Key when one is set', async () => {
    const app = build('secret-key');
    const url = `/telegraph/miner/pool-liquidity?pool=${V3_POOL}&chain=ethereum`;
    expect((await app.inject({ url })).statusCode).toBe(401);
    expect((await app.inject({ url, headers: { 'x-api-key': 'wrong' } })).statusCode).toBe(401);
    const r = await app.inject({ url, headers: { 'x-api-key': 'secret-key' } });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ liquidity_usd: 5_000_000, confidence: 1 });
  });

  it('serves its health check and YAML, and never echoes the key', async () => {
    const app = build('secret-key');
    const h = await app.inject({ url: '/telegraph/miner/pool-liquidity/health' });
    expect(h.json()).toMatchObject({ ok: true, intent: 'LIQUIDITY_DEPTH_VERIFY_GENERAL', auth: 'X-API-Key' });
    expect(h.body).not.toContain('secret-key');
    const y = await app.inject({ url: '/telegraph/miner-liquidity.yaml' });
    expect(y.statusCode).toBe(200);
    expect(y.headers['content-type']).toMatch(/yaml/);
  });
});
