import { encodeAbiParameters, erc20Abi, encodeEventTopics, decodeFunctionData, type Hex } from 'viem';
import { describe, expect, it } from 'vitest';
import { UniswapApi } from '../src/uniswap/api.js';
import { UniswapV3, routerAbi, type ChainReader } from '../src/uniswap/v3.js';
import { UniswapVenue, receivedAmount } from '../src/uniswap/venue.js';

const USDC = '0x036CbD53842c5426634e7929541eC2318f3dCF7e' as const;
const WETH = '0x4200000000000000000000000000000000000006' as const;
const ME = '0xf76BA6280aAda755b3Be5e3d50ff8FE6e17E3BF5' as const;
const POOL = '0x57183717A087d2fe3Ad890873877244c3B96156c' as const;
const ROUTER = '0x00000000000000000000000000000000000000b2' as const;
const UR = '0x00000000000000000000000000000000000000c3' as const;

function transferLog(token: string, from: string, to: string, value: bigint) {
  return {
    address: token as `0x${string}`,
    topics: encodeEventTopics({ abi: erc20Abi, eventName: 'Transfer', args: { from: from as `0x${string}`, to: to as `0x${string}` } }) as Hex[],
    data: encodeAbiParameters([{ type: 'uint256' }], [value]),
  };
}

function setup(opts: { api?: 'down' | 'up' | 'badkey'; allowance?: bigint; v3Out?: bigint; received?: bigint } = {}) {
  const sent: { to: string; data: Hex }[] = [];
  let apiCalls = 0;
  const fetchFn = (async (url: string) => {
    apiCalls++;
    if (opts.api === 'badkey') return new Response(JSON.stringify({ errorCode: 'Unauthorized' }), { status: 401 });
    if (opts.api === 'down') return new Response(JSON.stringify({ errorCode: 'UpstreamTimeoutError' }), { status: 404 });
    if (url.endsWith('/quote'))
      return new Response(JSON.stringify({ routing: 'CLASSIC', quote: { input: { amount: '1000000' }, output: { amount: '400' } }, permitData: null }), { status: 200 });
    if (url.endsWith('/check_approval')) return new Response(JSON.stringify({ approval: null, cancel: null }), { status: 200 });
    return new Response(JSON.stringify({ swap: { to: UR, from: ME, data: '0xdead', value: '0', chainId: 84532 } }), { status: 200 });
  }) as unknown as typeof fetch;
  const api = opts.api ? new UniswapApi({ apiKey: 'k', chainId: 84532, fetch: fetchFn, sleep: async () => {}, maxRetries: 0 }) : undefined;
  const chain: ChainReader = {
    async simulateContract({ args }) {
      const fee = (args[0] as { fee: number }).fee;
      if (fee !== 100) throw new Error('no pool');
      return { result: [opts.v3Out ?? 389n, 0n, 0, 0n] };
    },
    async readContract() {
      return opts.allowance ?? 0n;
    },
  };
  const v3 = new UniswapV3(chain, { quoter: '0x00000000000000000000000000000000000000a1', router: ROUTER, chainId: 84532 });
  let t = 0;
  const venue = new UniswapVenue({
    api,
    v3,
    tokenIn: USDC,
    tokenOut: WETH,
    chainId: 84532,
    now: () => t,
    wallet: {
      account: { address: ME },
      async sendTransaction(tx) {
        sent.push(tx);
        return `0x${sent.length.toString(16).padStart(64, '0')}`;
      },
      async signTypedData() {
        return '0x01';
      },
    },
    receipts: {
      async waitForTransactionReceipt() {
        return { status: 'success', logs: [transferLog(USDC, ME, POOL, 1_000_000n), transferLog(WETH, POOL, ME, opts.received ?? 389n)] };
      },
    },
  });
  return { venue, sent, apiCalls: () => apiCalls, advance: (ms: number) => void (t += ms) };
}

describe('UniswapVenue', () => {
  it('uses v3 when the API cannot route, and skips the API during the cooldown', async () => {
    const s = setup({ api: 'down' });
    const q = await s.venue.quote(1_000_000n);
    expect(q).toMatchObject({ source: 'uniswap-v3', amountOut: 389n, ref: { kind: 'v3', fee: 100 } });
    expect(s.apiCalls()).toBe(1);
    await s.venue.quote(1_000_000n);
    expect(s.apiCalls()).toBe(1); // cooldown
    s.advance(5 * 60_000);
    await s.venue.quote(1_000_000n);
    expect(s.apiCalls()).toBe(2); // tries the API again
  });

  it('a bad API key is an error, not a silent fallback', async () => {
    const s = setup({ api: 'badkey' });
    await expect(s.venue.quote(1n)).rejects.toThrow(/401/);
  });

  it('uses the API quote when it routes', async () => {
    const s = setup({ api: 'up' });
    expect(await s.venue.quote(1_000_000n)).toMatchObject({ source: 'uniswap-api', amountOut: 400n });
  });

  it('executes on v3: approves the exact amount, swaps with min-out, measures the fill from logs', async () => {
    const s = setup({ received: 388n });
    const q = await s.venue.quote(1_000_000n);
    const fill = await s.venue.execute(q, 385n);
    expect(s.sent).toHaveLength(2); // approve + swap
    expect(s.sent[0]!.to).toBe(USDC);
    expect(s.sent[1]!.to).toBe(ROUTER);
    const d = decodeFunctionData({ abi: routerAbi, data: s.sent[1]!.data });
    expect(d.args[0].amountOutMinimum).toBe(385n);
    expect(fill.amountOut).toBe(388n); // what actually arrived, not the quote
    expect(s.venue.txs.map((t) => t.label)).toEqual(['approve SwapRouter02', 'swap (Uniswap v3)']);
  });

  it('skips the approval when the allowance covers the slice', async () => {
    const s = setup({ allowance: 10_000_000n });
    await s.venue.execute(await s.venue.quote(1_000_000n), 1n);
    expect(s.sent).toHaveLength(1);
  });

  it('executes through the API when its slippage covers our guard', async () => {
    const s = setup({ api: 'up', allowance: 10n ** 12n });
    const q = await s.venue.quote(1_000_000n);
    await s.venue.execute(q, 398n); // API min = 400 - 0.5% = 398
    expect(s.sent).toHaveLength(1);
    expect(s.sent[0]!.to).toBe(UR);
    expect(s.venue.txs[0]!.label).toBe('swap (Uniswap API)');
  });

  it('switches a slice to v3 when our guard is tighter than the API slippage', async () => {
    const s = setup({ api: 'up', allowance: 10n ** 12n });
    const q = await s.venue.quote(1_000_000n);
    await s.venue.execute(q, 399n);
    expect(s.sent[0]!.to).toBe(ROUTER);
  });
});

describe('receivedAmount', () => {
  it('sums only tokenOut transfers to our wallet', () => {
    const logs = [transferLog(WETH, POOL, ME, 5n), transferLog(WETH, POOL, POOL, 7n), transferLog(USDC, POOL, ME, 9n), transferLog(WETH, POOL, ME, 1n)];
    expect(receivedAmount(logs, WETH, ME)).toBe(6n);
  });
});
