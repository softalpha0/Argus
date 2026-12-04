import { encodeAbiParameters, encodeFunctionData, erc20Abi, encodeEventTopics, decodeFunctionData, type Hex } from 'viem';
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
const PERMIT2 = '0x00000000000000000000000000000000000000d4' as const;
const EVIL = '0x00000000000000000000000000000000000000ee' as const;

function transferLog(token: string, from: string, to: string, value: bigint) {
  return {
    address: token as `0x${string}`,
    topics: encodeEventTopics({ abi: erc20Abi, eventName: 'Transfer', args: { from: from as `0x${string}`, to: to as `0x${string}` } }) as Hex[],
    data: encodeAbiParameters([{ type: 'uint256' }], [value]),
  };
}

type Opts = {
  api?: 'down' | 'up' | 'badkey';
  allowance?: bigint;
  v3Out?: bigint;
  received?: bigint;
  /** Where the API's swap tx goes (default: the Universal Router). */
  swapTo?: string;
  /** An approval tx the API asks for. */
  approval?: { to: string; data: Hex };
  permitData?: unknown;
  /** Leave out the Permit2 / Universal Router addresses (API path off). */
  noApiAddresses?: boolean;
  /** Simulation result: throw for this "to". */
  revertTo?: string;
};

function setup(opts: Opts = {}) {
  const sent: { to: string; data: Hex }[] = [];
  const simulated: string[] = [];
  const signed: unknown[] = [];
  let apiCalls = 0;
  const fetchFn = (async (url: string) => {
    apiCalls++;
    if (opts.api === 'badkey') return new Response(JSON.stringify({ errorCode: 'Unauthorized' }), { status: 401 });
    if (opts.api === 'down') return new Response(JSON.stringify({ errorCode: 'UpstreamTimeoutError' }), { status: 404 });
    if (url.endsWith('/quote'))
      return new Response(JSON.stringify({ routing: 'CLASSIC', quote: { input: { amount: '1000000' }, output: { amount: '400' } }, permitData: opts.permitData ?? null }), { status: 200 });
    if (url.endsWith('/check_approval')) return new Response(JSON.stringify({ approval: opts.approval ?? null, cancel: null }), { status: 200 });
    return new Response(JSON.stringify({ swap: { to: opts.swapTo ?? UR, from: ME, data: '0xdead', value: '0', chainId: 84532 } }), { status: 200 });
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
    maxAmount: 3_000_000n,
    permit2: opts.noApiAddresses ? undefined : PERMIT2,
    universalRouter: opts.noApiAddresses ? undefined : UR,
    now: () => t,
    wallet: {
      account: { address: ME },
      async sendTransaction(tx) {
        sent.push(tx);
        return `0x${sent.length.toString(16).padStart(64, '0')}`;
      },
      async signTypedData(args: unknown) {
        signed.push(args);
        return '0x01';
      },
    },
    receipts: {
      async call({ to }) {
        simulated.push(to);
        if (opts.revertTo && to === opts.revertTo) throw new Error('execution reverted: STF');
        return { data: '0x' };
      },
      async waitForTransactionReceipt() {
        return { status: 'success', logs: [transferLog(USDC, ME, POOL, 1_000_000n), transferLog(WETH, POOL, ME, opts.received ?? 389n)] };
      },
    },
  });
  return { venue, sent, simulated, signed, apiCalls: () => apiCalls, advance: (ms: number) => void (t += ms), now: () => t };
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

describe('UniswapVenue: checks before signing', () => {
  const approveData = (spender: string, amount: bigint) => encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [spender as `0x${string}`, amount] });
  const permit = (over: { spender?: string; token?: string; amount?: string; verifyingContract?: string; sigDeadline?: number } = {}) => ({
    domain: { name: 'Permit2', chainId: 84532, verifyingContract: over.verifyingContract ?? PERMIT2 },
    types: { PermitSingle: [], PermitDetails: [] },
    values: {
      details: { token: over.token ?? USDC, amount: over.amount ?? '1000000', expiration: String(7 * 24 * 3600), nonce: '0' },
      spender: over.spender ?? UR,
      sigDeadline: String(over.sigDeadline ?? 1800),
    },
  });

  it('simulates every transaction before sending it', async () => {
    const s = setup({ received: 388n });
    await s.venue.execute(await s.venue.quote(1_000_000n), 385n);
    expect(s.simulated).toEqual([USDC, ROUTER]);
    expect(s.sent.map((x) => x.to)).toEqual([USDC, ROUTER]);
  });

  it('does not send a transaction that would revert', async () => {
    const s = setup({ allowance: 10n ** 12n, revertTo: ROUTER });
    await expect(s.venue.execute(await s.venue.quote(1_000_000n), 1n)).rejects.toThrow(/would revert \(simulation\): execution reverted: STF/);
    expect(s.sent).toHaveLength(0);
  });

  it('refuses an API swap to an unknown contract and runs the slice on v3 instead', async () => {
    const s = setup({ api: 'up', allowance: 10n ** 12n, swapTo: EVIL });
    await s.venue.execute(await s.venue.quote(1_000_000n), 398n);
    expect(s.sent.map((x) => x.to)).toEqual([ROUTER]);
    expect(s.venue.txs[0]!.label).toBe('swap (Uniswap v3)');
  });

  it('refuses an API approval to an unknown spender before sending anything', async () => {
    const s = setup({ api: 'up', allowance: 10n ** 12n, approval: { to: USDC, data: approveData(EVIL, 1_000_000n) } });
    await s.venue.execute(await s.venue.quote(1_000_000n), 398n);
    expect(s.sent.map((x) => x.to)).toEqual([ROUTER]);
  });

  it('refuses an unlimited approval, even to Permit2', async () => {
    const s = setup({ api: 'up', allowance: 10n ** 12n, approval: { to: USDC, data: approveData(PERMIT2, 2n ** 256n - 1n) } });
    await s.venue.execute(await s.venue.quote(1_000_000n), 398n);
    expect(s.sent.map((x) => x.to)).toEqual([ROUTER]);
  });

  it('signs a Permit2 message that matches the order, then swaps through the Universal Router', async () => {
    const s = setup({ api: 'up', allowance: 10n ** 12n, approval: { to: USDC, data: approveData(PERMIT2, 1_000_000n) }, permitData: permit() });
    await s.venue.execute(await s.venue.quote(1_000_000n), 398n);
    expect(s.signed).toHaveLength(1);
    expect(s.sent.map((x) => x.to)).toEqual([USDC, UR]);
  });

  it('never signs a Permit2 message for another spender', async () => {
    const s = setup({ api: 'up', allowance: 10n ** 12n, permitData: permit({ spender: EVIL }) });
    await s.venue.execute(await s.venue.quote(1_000_000n), 398n);
    expect(s.signed).toHaveLength(0);
    expect(s.sent.map((x) => x.to)).toEqual([ROUTER]);
  });

  it('keeps the API path off without the Permit2 and Universal Router addresses', async () => {
    const s = setup({ api: 'up', noApiAddresses: true });
    expect(await s.venue.quote(1_000_000n)).toMatchObject({ source: 'uniswap-v3' });
    expect(s.apiCalls()).toBe(0);
  });
});

describe('receivedAmount', () => {
  it('sums only tokenOut transfers to our wallet', () => {
    const logs = [transferLog(WETH, POOL, ME, 5n), transferLog(WETH, POOL, POOL, 7n), transferLog(USDC, POOL, ME, 9n), transferLog(WETH, POOL, ME, 1n)];
    expect(receivedAmount(logs, WETH, ME)).toBe(6n);
  });
});
