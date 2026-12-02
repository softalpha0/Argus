import { describe, expect, it } from 'vitest';
import Fastify from 'fastify';
import pino from 'pino';
import { evaluateDelivery, parseDelivery } from '../src/telegraph/evaluate.js';
import { deliverable } from '../src/acp/seller.js';
import { registerTelegraph } from '../src/api/telegraph.js';
import { TelegraphLedger } from '../src/telegraph/Ledger.js';
import { FileDocStore } from '../src/db/DocStore.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const hash = (n: number) => `0x${n.toString(16).padStart(64, '0')}`;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/** A fake Telegraph node holding these signals: hash → [miner id, price]. */
function node(signals: Record<string, [string, number]>, opts: { down?: Set<string>; unverified?: Set<string> } = {}) {
  return async (url: string) => {
    const h = decodeURIComponent(url.split('/').pop()!);
    if (opts.down?.has(h)) throw new Error('timeout');
    const s = signals[h];
    if (!s) return json({ error: 'not found' }, 404);
    return json({
      signal_hash: h,
      signal: { signal_hash: h, subnet_id: s[0], intent_id: 'CRYPTO_PRICE_USD' },
      payload: { intent_id: 'CRYPTO_PRICE_USD', subnet_id: s[0], response: { price: s[1] } },
      verification: { verified: !opts.unverified?.has(h) },
    });
  };
}

const SIGNALS: Record<string, [string, number]> = { [hash(1)]: ['880401', 57955.445], [hash(2)]: ['32005', 57957.835], [hash(3)]: ['77001', 57968.835] };

/** The v1 API's risk-check response, for the real 1.5 BTC check (consensus 57957.835, Strike 57958.5, 0.11 bps). */
function apiResult(over: Record<string, unknown> = {}, answers?: unknown[]) {
  return {
    object: 'risk_check',
    verdict: 'trade',
    price: {
      consensusPrice: '57957.835',
      venueMid: '57958.5',
      deviationBps: '0.11',
      maxDeviationBps: 50,
      outlierBps: 25,
      answers: answers ?? [
        { minerId: '880401', minerName: 'Upswing', price: '57955.445', signalHash: hash(1), receiptHash: '0xr1' },
        { minerId: '32005', minerName: 'Preflight', price: '57957.835', signalHash: hash(2), receiptHash: '0xr2' },
        { minerId: '77001', minerName: 'Coinbase', price: '57968.835', signalHash: hash(3), receiptHash: '0xr3' },
      ],
      ...over,
    },
  };
}

describe('evaluateDelivery (use case #53)', () => {
  it('accepts a delivery whose receipts, consensus, gap and verdict all check out', async () => {
    const r = await evaluateDelivery('https://node.example', apiResult(), { fetch: node(SIGNALS), retries: 1 });
    expect(r.decision).toBe('accept');
    expect(r.checks.map((c) => [c.name, c.ok])).toEqual([['receipts', true], ['consensus', true], ['gap', true], ['verdict', true]]);
    expect(r.summary).toMatch(/3\/3 receipts match/);
  });

  it('rejects when a stated price differs from what the miner told Telegraph', async () => {
    const bad = apiResult({}, [
      { minerId: '880401', price: '57955.445', signalHash: hash(1) },
      { minerId: '32005', price: '58500.00', signalHash: hash(2) },
      { minerId: '77001', price: '57968.835', signalHash: hash(3) },
    ]);
    const r = await evaluateDelivery('n', bad, { fetch: node(SIGNALS), retries: 1 });
    expect(r.decision).toBe('reject');
    expect(r.checks[0]).toMatchObject({ name: 'receipts', ok: false });
    expect(r.summary).toMatch(/value differs/);
  });

  it('rejects a receipt Telegraph has never seen, and one whose commitment check failed', async () => {
    const r1 = await evaluateDelivery('n', apiResult({}, [{ price: '57955.445', signalHash: hash(9) }, { price: '57957.835', signalHash: hash(2) }]), { fetch: node(SIGNALS), retries: 1 });
    expect(r1.decision).toBe('reject');
    const r2 = await evaluateDelivery('n', apiResult(), { fetch: node(SIGNALS, { unverified: new Set([hash(3)]) }), retries: 1 });
    expect(r2.decision).toBe('reject');
    expect(r2.summary).toMatch(/commitment check failed/);
  });

  it('rejects a consensus or gap that does not follow from the verified answers', async () => {
    const r1 = await evaluateDelivery('n', apiResult({ consensusPrice: '57990.00', deviationBps: '5.6' }), { fetch: node(SIGNALS), retries: 1 });
    expect(r1.decision).toBe('reject');
    expect(r1.checks.find((c) => c.name === 'consensus')).toMatchObject({ ok: false });
    const r2 = await evaluateDelivery('n', apiResult({ deviationBps: '0.01' }), { fetch: node(SIGNALS), retries: 1 });
    expect(r2.checks.find((c) => c.name === 'gap')).toMatchObject({ ok: false });
  });

  it('rejects a "trade" verdict when the gap is over the limit', async () => {
    const r = await evaluateDelivery('n', apiResult({ maxDeviationBps: 0.05 }), { fetch: node(SIGNALS), retries: 1 });
    expect(r.decision).toBe('reject');
    expect(r.checks.find((c) => c.name === 'verdict')).toMatchObject({ ok: false });
    const fine = await evaluateDelivery('n', { ...apiResult({ maxDeviationBps: 0.05 }), verdict: 'do_not_trade' }, { fetch: node(SIGNALS), retries: 1 });
    expect(fine.decision).toBe('accept');
  });

  it('is inconclusive, not a rejection, when the node does not answer', async () => {
    const r = await evaluateDelivery('n', apiResult(), { fetch: node(SIGNALS, { down: new Set([hash(1), hash(2), hash(3)]) }), retries: 1 });
    expect(r.decision).toBe('inconclusive');
  });

  it('reads the ACP deliverable and the website shapes too', async () => {
    const acp = deliverable(
      {
        id: 'rc1', checkedAt: 0, symbol: 'BTC-USD', side: 'buy', size: '1.5', maxSlippageBps: 10, verdict: 'trade', reasons: [], fulfilmentCostUsd: 0.03,
        telegraph: { consensusPrice: '57957.835', venueMid: '57958.5', deviationBps: '0.11', maxDeviationBps: 50, answers: [
          { ok: true, minerId: '880401', minerName: 'Upswing', price: '57955.445', receiptHash: '0xr1', signalHash: hash(1) },
          { ok: true, minerId: '32005', minerName: 'Preflight', price: '57957.835', receiptHash: '0xr2', signalHash: hash(2) },
          { ok: true, minerId: '77001', minerName: 'Coinbase', price: '57968.835', receiptHash: '0xr3', signalHash: hash(3) },
        ] },
        liquidity: { action: 'keep', strike: { depthUsd10bps: '1000000', slippageBps: '0.5' } },
      } as never,
      'https://tradeargusio.xyz',
    );
    expect(parseDelivery(acp)?.answers).toHaveLength(3);
    expect((await evaluateDelivery('n', acp, { fetch: node(SIGNALS), retries: 1 })).decision).toBe('accept');
    const site = { verdict: 'trade', telegraph: apiResult().price };
    expect((await evaluateDelivery('n', site, { fetch: node(SIGNALS), retries: 1 })).decision).toBe('accept');
  });

  it('accepts a refusal that paid nothing, and rejects a "trade" with no receipts', async () => {
    expect((await evaluateDelivery('n', { verdict: 'do_not_trade', price: null }, { fetch: node(SIGNALS) })).decision).toBe('accept');
    expect((await evaluateDelivery('n', apiResult({}, []), { fetch: node(SIGNALS) })).decision).toBe('reject');
    expect((await evaluateDelivery('n', { hello: 1 }, { fetch: node(SIGNALS) })).decision).toBe('reject');
  });
});

describe('POST /api/telegraph/evaluate', () => {
  async function app() {
    const a = Fastify();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-eval-'));
    const ledger = new TelegraphLedger(new FileDocStore(dir), 'telegraph-checks', pino({ level: 'silent' }));
    await ledger.init();
    registerTelegraph(a, ledger, { nodeUrl: 'https://node.example', network: 'testnet', mode: 'enforce', fetch: node(SIGNALS) as never });
    return a;
  }

  it('evaluates a delivery sent as JSON or under "delivery", and refuses anything else', async () => {
    const a = await app();
    const r1 = await a.inject({ method: 'POST', url: '/api/telegraph/evaluate', payload: { delivery: apiResult() } });
    expect(r1.statusCode).toBe(200);
    expect(r1.json()).toMatchObject({ decision: 'accept', node: 'https://node.example' });
    const r2 = await a.inject({ method: 'POST', url: '/api/telegraph/evaluate', payload: apiResult() });
    expect(r2.json().decision).toBe('accept');
    const r3 = await a.inject({ method: 'POST', url: '/api/telegraph/evaluate', payload: { what: 'ever' } });
    expect(r3.statusCode).toBe(400);
  });

  it('limits each visitor to ten evaluations per 10 minutes', async () => {
    const a = await app();
    for (let i = 0; i < 10; i++) await a.inject({ method: 'POST', url: '/api/telegraph/evaluate', payload: { what: 'ever' } });
    expect((await a.inject({ method: 'POST', url: '/api/telegraph/evaluate', payload: apiResult() })).statusCode).toBe(429);
  });
});
