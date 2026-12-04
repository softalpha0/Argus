import { describe, expect, it } from 'vitest';
import { UniswapApi, UniswapApiError, backoffMs, buildSwapBody, validateTx, type QuoteResponse } from '../src/uniswap/api.js';

const A = '0x036CbD53842c5426634e7929541eC2318f3dCF7e' as const;
const B = '0x4200000000000000000000000000000000000006' as const;
const ME = '0xf76BA6280aAda755b3Be5e3d50ff8FE6e17E3BF5' as const;

type Call = { url: string; headers: Record<string, string>; body: any };

function fakeFetch(responses: { status: number; body: unknown }[]) {
  const calls: Call[] = [];
  const fn = (async (url: string, init: RequestInit) => {
    calls.push({ url, headers: init.headers as Record<string, string>, body: JSON.parse(init.body as string) });
    const r = responses.shift();
    if (!r) throw new Error('no more fake responses');
    return new Response(JSON.stringify(r.body), { status: r.status });
  }) as unknown as typeof fetch;
  return { fn, calls };
}

const api = (fetchFn: typeof fetch) =>
  new UniswapApi({ apiKey: 'k', chainId: 84532, fetch: fetchFn, sleep: async () => {} });

const quoteResp: QuoteResponse = {
  requestId: 'r1',
  routing: 'CLASSIC',
  quote: { input: { amount: '1000000' }, output: { amount: '388977039431370' } },
  permitData: null,
  permitTransaction: null,
};

describe('UniswapApi', () => {
  it('sends /quote with string chain ids, headers and EXACT_INPUT', async () => {
    const { fn, calls } = fakeFetch([{ status: 200, body: quoteResp }]);
    const q = await api(fn).quote({ tokenIn: A, tokenOut: B, amountIn: 1_000_000n, swapper: ME, slippagePct: 1, protocols: ['V3'] });
    expect(q.quote.output.amount).toBe('388977039431370');
    expect(calls[0]!.url).toBe('https://trade-api.gateway.uniswap.org/v1/quote');
    expect(calls[0]!.headers['x-api-key']).toBe('k');
    expect(calls[0]!.headers['x-universal-router-version']).toBe('2.1.2');
    expect(JSON.parse(calls[0]!.headers['x-agent-info']!).decision_origin).toBe('autonomous');
    expect(calls[0]!.body).toMatchObject({
      type: 'EXACT_INPUT',
      amount: '1000000',
      tokenInChainId: '84532',
      tokenOutChainId: '84532',
      slippageTolerance: 1,
      protocols: ['V3'],
    });
  });

  it('retries 429 and UpstreamTimeoutError, then succeeds', async () => {
    const { fn, calls } = fakeFetch([
      { status: 429, body: { errorCode: 'Ratelimited' } },
      { status: 404, body: { errorCode: 'UpstreamTimeoutError' } },
      { status: 200, body: quoteResp },
    ]);
    await api(fn).quote({ tokenIn: A, tokenOut: B, amountIn: 1n, swapper: ME, slippagePct: 1 });
    expect(calls).toHaveLength(3);
  });

  it('does not retry NoRouteFoundError and marks it as noRoute', async () => {
    const { fn, calls } = fakeFetch([{ status: 404, body: { errorCode: 'NoRouteFoundError', detail: 'none', requestId: 'x9' } }]);
    const err = await api(fn).quote({ tokenIn: A, tokenOut: B, amountIn: 1n, swapper: ME, slippagePct: 1 }).catch((e) => e);
    expect(err).toBeInstanceOf(UniswapApiError);
    expect(err.noRoute).toBe(true);
    expect(err.requestId).toBe('x9');
    expect(calls).toHaveLength(1);
  });

  it('gives up after maxRetries timeouts; a bad key is not noRoute', async () => {
    const t = { status: 404, body: { errorCode: 'UpstreamTimeoutError' } };
    const { fn, calls } = fakeFetch([t, t, t, t, t]);
    const err = await api(fn).quote({ tokenIn: A, tokenOut: B, amountIn: 1n, swapper: ME, slippagePct: 1 }).catch((e) => e);
    expect(calls).toHaveLength(5);
    expect(err.noRoute).toBe(true);

    const bad = fakeFetch([{ status: 401, body: { errorCode: 'Unauthorized' } }]);
    const e2 = await api(bad.fn).quote({ tokenIn: A, tokenOut: B, amountIn: 1n, swapper: ME, slippagePct: 1 }).catch((e) => e);
    expect(e2.status).toBe(401);
    expect(e2.noRoute).toBe(false);
  });

  it('checkApproval returns null when already approved', async () => {
    const { fn, calls } = fakeFetch([{ status: 200, body: { approval: null, cancel: null } }]);
    expect(await api(fn).checkApproval(ME, A, 5n)).toEqual({ approval: null, cancel: null });
    expect(calls[0]!.body).toEqual({ walletAddress: ME, token: A, amount: '5', chainId: 84532 });
  });

  it('swap spreads the quote and validates the returned tx', async () => {
    const tx = { to: B, from: ME, data: '0xabcd', value: '0', chainId: 84532 };
    const { fn, calls } = fakeFetch([{ status: 200, body: { swap: tx } }]);
    expect(await api(fn).swap(quoteResp)).toEqual(tx);
    expect(calls[0]!.body.quote).toEqual(quoteResp.quote);
    expect(calls[0]!.body.routing).toBe('CLASSIC');
    expect(calls[0]!.body).not.toHaveProperty('permitData');
  });
});

describe('buildSwapBody', () => {
  const permit = { domain: { name: 'Permit2' }, types: {}, values: {} };
  it('omits null permitData and never sends a lone signature', () => {
    expect(buildSwapBody(quoteResp)).not.toHaveProperty('permitData');
    expect(buildSwapBody(quoteResp, '0x01')).not.toHaveProperty('signature');
  });
  it('sends signature and permitData together', () => {
    const b = buildSwapBody({ ...quoteResp, permitData: permit }, '0x01');
    expect(b).toMatchObject({ signature: '0x01', permitData: permit });
    expect(buildSwapBody({ ...quoteResp, permitData: permit })).not.toHaveProperty('permitData');
  });
});

describe('validateTx', () => {
  const ok = { to: B, data: '0xab' as const, chainId: 84532 };
  it('accepts a good tx and rejects bad ones', () => {
    expect(() => validateTx(ok, 84532)).not.toThrow();
    expect(() => validateTx({ ...ok, data: '0x' }, 84532)).toThrow(/calldata/);
    expect(() => validateTx({ ...ok, to: '0x12' as never }, 84532)).toThrow(/to/);
    expect(() => validateTx({ ...ok, chainId: 1 }, 84532)).toThrow(/chain/);
    expect(() => validateTx({ ...ok, from: A }, 84532, ME)).toThrow(/from/);
  });
});

describe('backoffMs', () => {
  it('doubles and caps at 10 s', () => {
    expect(backoffMs(0, () => 0)).toBe(500);
    expect(backoffMs(2, () => 0)).toBe(2000);
    expect(backoffMs(10, () => 0)).toBe(10_000);
  });
});
