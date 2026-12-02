import { describe, expect, it } from 'vitest';
import { evaluateKioskDelivery, grounded } from '../src/telegraph/kiosk.js';
import { isProvider } from '../src/acp/seller.js';

const hash = (n: number) => `0x${n.toString(16).padStart(64, '0')}`;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const asked = { intent: 'CRYPTO_PRICE_USD', params: { symbol: 'ETH' } };

const delivery = (over: Record<string, unknown> = {}) => ({
  schema: 'kiosk/1', intent: 'CRYPTO_PRICE_USD', params: { symbol: 'ETH' }, status: 'answered',
  answer: { symbol: 'ETH', price_usd: 1686.92 }, miner: { id: '2867', rank: 1, score: 0.97, epoch: 71 },
  receipt: hash(1), signal: hash(2), attempts: [], ...over,
});

/** A node that has signal hash(2) from miner `subnetId` (slug crypto-bitstamp), with the recorded response. */
function node(opts: { subnetId?: string; intent?: string; response?: unknown; verified?: boolean; down?: boolean } = {}) {
  return async (u: string) => {
    if (opts.down) throw new Error('timeout');
    if (u.includes('/api/miners/2867')) return json({ miner: { registration_id: 2867, slug: 'crypto-bitstamp' } });
    if (u.includes('/api/miners/')) return json({ error: 'not found' }, 404);
    if (!u.endsWith(hash(2))) return json({ error: 'not found' }, 404);
    return json({
      signal_hash: hash(2),
      signal: { signal_hash: hash(2), subnet_id: opts.subnetId ?? '2867', miner_slug: 'crypto-bitstamp', intent_id: opts.intent ?? 'CRYPTO_PRICE_USD' },
      payload: { response: opts.response ?? { pair: 'ETH-USD', price: 1686.92, source: 'bitstamp' } },
      verification: { verified: opts.verified ?? true },
    });
  };
}

describe('Kiosk delivery evaluation', () => {
  it("accepts a delivery that matches Telegraph's record", async () => {
    const r = await evaluateKioskDelivery('https://node', asked, JSON.stringify(delivery()), { fetch: node() });
    expect(r.decision).toBe('accept');
    expect(r.checks.map((c) => [c.name, c.ok])).toEqual([['request', true], ['receipt', true], ['signal', true], ['miner', true], ['grounded', true]]);
    expect(r.signalUrl).toBe(`https://node/engine/v1/signal/${hash(2)}`);
  });

  it('accepts an old YAML-id signal when the node gives the stated registration id the same slug', async () => {
    expect((await evaluateKioskDelivery('https://node', asked, delivery(), { fetch: node({ subnetId: '32005' }) })).decision).toBe('accept');
    const other = await evaluateKioskDelivery('https://node', asked, delivery({ miner: { id: '2864', rank: 2 } }), { fetch: node({ subnetId: '32005' }) });
    expect(other).toMatchObject({ decision: 'reject', summary: expect.stringMatching(/miner 32005/) });
  });

  it('rejects the wrong question, a missing receipt, an unknown signal, a different intent or a failed commitment', async () => {
    const reason = async (d: unknown, n = node()) => (await evaluateKioskDelivery('https://node', asked, d, { fetch: n })).summary;
    expect(await reason({ schema: 'other/1' })).toMatch(/not a Kiosk delivery/);
    expect(await reason(delivery({ params: { symbol: 'BTC' } }))).toMatch(/params differ/);
    expect(await reason(delivery({ status: 'no_answer' }))).toMatch(/no answer/);
    expect(await reason(delivery({ receipt: null }))).toMatch(/no Telegraph payment receipt/);
    expect(await reason(delivery({ signal: hash(9) }))).toMatch(/no record of that signal/);
    expect(await reason(delivery(), node({ intent: 'GAS_PRICE_GENERAL' }))).toMatch(/signal is for GAS_PRICE_GENERAL/);
    expect(await reason(delivery(), node({ verified: false }))).toMatch(/commitment check failed/);
  });

  it("rejects an answer that isn't in the recorded response, or a recorded HTML page", async () => {
    const made = await evaluateKioskDelivery('https://node', asked, delivery({ answer: { symbol: 'ETH', price_usd: 1999 } }), { fetch: node() });
    expect(made).toMatchObject({ decision: 'reject', summary: expect.stringMatching(/isn't grounded/) });
    const html = await evaluateKioskDelivery('https://node', asked, delivery(), { fetch: node({ response: '<html>blocked</html>' }) });
    expect(html.summary).toMatch(/no structured data/);
  });

  it("doesn't pay or reject when the node can't be reached", async () => {
    expect((await evaluateKioskDelivery('https://node', asked, delivery(), { fetch: node({ down: true }) })).decision).toBe('inconclusive');
  });

  it('grounds values by field or by appearance, and needs at least one value', () => {
    expect(grounded({ price_usd: 1686.92, symbol: 'eth' }, { price: '1686.920', pair: 'ETH-USD' })).toBe(true);
    expect(grounded({ price_usd: 1, symbol: null }, { price: 2 })).toBe(false);
    expect(grounded({ symbol: null }, { price: 2 })).toBe(false);
  });
});

describe('ACP seller role', () => {
  it('acts only on jobs where Argus is the provider (not on jobs Argus hires out)', () => {
    const s = { walletAddress: '0x500fccb7b0a0343f4448a1c740da508c6362127e', solana: { walletAddress: 'HaR18oVXHDkvzVoxHBzxrV3qxQU1suXSuTtvbP2ZLTdB', walletId: 'w', sponsored: false } };
    expect(isProvider('0x500FCCB7B0A0343F4448A1C740DA508C6362127E', s)).toBe(true);
    expect(isProvider('HaR18oVXHDkvzVoxHBzxrV3qxQU1suXSuTtvbP2ZLTdB', s)).toBe(true);
    expect(isProvider('0x3f4aa4864a6a189bbbf1e60cf5fa85f56793e697', s)).toBe(false);
    expect(isProvider(undefined, { ...s, solana: null })).toBe(false);
  });
});
