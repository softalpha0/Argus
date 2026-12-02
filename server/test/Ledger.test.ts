import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import pino from 'pino';
import Fastify from 'fastify';
import { TelegraphPriceCheck, type TelegraphAnswer, type TelegraphSettings } from '../src/telegraph/Telegraph.js';
import { LIQUIDITY_INTENT } from '../src/telegraph/liquidity.js';
import { TelegraphLedger, publicEntry } from '../src/telegraph/Ledger.js';
import { nodeValue, signalValue, verifySignal } from '../src/telegraph/verify.js';
import { registerTelegraph } from '../src/api/telegraph.js';
import { ExecutionManager } from '../src/engine/ExecutionManager.js';
import { FileDocStore } from '../src/db/DocStore.js';
import { Store } from '../src/store/Store.js';
import { loadConfig } from '../src/config.js';
import { fakeExchange } from './helpers.js';
import { Decimal } from 'decimal.js';
import type { ExecutionParams } from '../src/engine/Execution.js';

const NOW = Date.UTC(2026, 10, 30, 12);
const log = pino({ level: 'silent' });
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'argus-ledger-'));
const POOL = '0x99ac8ca7087fa4a2a1fb6357269965a2014abc35';
const PAYER = '0x834b827fdd9DDe99E96e80066bd666A726fB8C10';
const hash = (n: number) => `0x${n.toString(16).padStart(64, '0')}`;

const tg = (over: Partial<TelegraphSettings> = {}): TelegraphSettings => ({
  mode: 'enforce',
  nodeUrl: 'https://devnode.example',
  privateKey: null,
  maxDeviationBps: 50,
  quorum: 3,
  outlierBps: 25,
  selfMinerId: null,
  fallbackMiners: [],
  preCrossTimeoutMs: 4000,
  maxPaymentMicroUsdc: 20000,
  dailyLimitMicroUsdc: 1_000_000,
  timeoutMs: 5000,
  logFile: null,
  liquidity: { pool: POOL, chain: 'ethereum', preferredMiners: ['77081'], quorum: 2, agreePct: 10, minPoolLiquidityUsd: 5_000_000, thinDepthPct: 20 },
  ...over,
});

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
const receipt = (id: string) => Buffer.from(JSON.stringify({ receipt_hash: `0xr${id}`, payer: PAYER })).toString('base64');

/** Price miners 11, 22, 33 answer `prices[i]`; liquidity miners 77081 and 500 answer about $18.5M. */
function node(prices = [100000, 100000, 100000]) {
  return vi.fn(async (url: string, init?: RequestInit) => {
    const u = new URL(url);
    if (u.pathname === `/engine/v1/intents/${LIQUIDITY_INTENT}/miners`) return json({ miners: ['77081', '500'].map((id) => ({ id, name: `liq-${id}`, slug: `liq-${id}` })) });
    if (u.pathname === '/engine/v1/intents/CRYPTO_PRICE_USD/miners') return json({ miners: ['11', '22', '33'].map((id) => ({ id, name: `p-${id}`, slug: `p-${id}` })) });
    if (u.pathname === '/leaderboard/miners') return json({ intents: {} });
    const m = /^\/engine\/v1\/ask\/(.+)$/.exec(u.pathname);
    if (!m || init?.method !== 'POST') return json({ error: 'not found' }, 404);
    const id = m[1]!;
    const body = JSON.parse(init.body as string) as { intent: string };
    const n = Number(id);
    if (body.intent === LIQUIDITY_INTENT) return json({ result: { liquidity_usd: id === '77081' ? 18_551_422 : 18_500_000 }, cost_usd: 0.01, miner_id: id, miner_name: `liq-${id}`, signal_hash: hash(n) }, 200, { 'x-telegraph-receipt': receipt(id) });
    const price = prices[['11', '22', '33'].indexOf(id)];
    return json({ result: { price_usd: price }, cost_usd: 0.01, miner_id: id, miner_name: `p-${id}`, signal_hash: hash(n) }, 200, { 'x-telegraph-receipt': receipt(id) });
  });
}

const params = (size = '0.001', mode: 'paper' | 'live' = 'paper'): ExecutionParams => ({ mode, side: 'buy', size: new Decimal(size), deadlineSec: 60, maxSlippageBps: 10, preset: 'balanced', fallback: 'cancel' });

describe('TelegraphLedger with the ExecutionManager', () => {
  let managers: ExecutionManager[] = [];
  afterEach(async () => {
    await Promise.all(managers.map((m) => m.shutdown()));
    managers = [];
  });
  async function setup(prices?: number[]) {
    const db = new FileDocStore(tmp());
    const ledger = new TelegraphLedger(db, 'testnet/telegraph-checks', log);
    await ledger.init();
    const m = new ExecutionManager(loadConfig({ STRIKE_ENV: 'testnet', DATA_DIR: tmp() }), fakeExchange({ now: NOW }), await Store.open(new FileDocStore(tmp())), log, () => NOW);
    const fetch = node(prices);
    m.setPriceCheck(new TelegraphPriceCheck(tg(), log, { fetch, now: () => NOW }));
    m.setLedger(ledger);
    managers.push(m);
    return { m, ledger, db, fetch };
  }

  it('records the price check and the liquidity plan of a started order, and keeps them across a restart', async () => {
    const { m, ledger, db } = await setup();
    const e = await m.create(params(), null);
    const [a, b] = ledger.list();
    expect([a!.kind, b!.kind].sort()).toEqual(['liquidity', 'pre-trade']);
    const price = ledger.get(`${e.id}-price`)!;
    expect(price).toMatchObject({ executionId: e.id, status: 'pass', decision: 'Order started', saved: false, value: '100000', totalCostUsd: 0.03, network: 'testnet' });
    expect(price.answers.map((x) => x.receiptHash).sort()).toEqual(['0xr11', '0xr22', '0xr33']);
    expect(ledger.get(`${e.id}-liquidity`)).toMatchObject({ status: 'keep', decision: 'Kept the chosen style', value: '18525711', totalCostUsd: 0.02 });
    const again = new TelegraphLedger(db, 'testnet/telegraph-checks', log);
    await again.init();
    expect(again.list()).toHaveLength(2);
  });

  it('records a refused order with no execution id, marked as saved', async () => {
    const { m, ledger } = await setup([90000, 90000, 90000]);
    await expect(m.create(params(), null)).rejects.toMatchObject({ status: 409 });
    const price = ledger.list().find((x) => x.kind === 'pre-trade')!;
    expect(price).toMatchObject({ executionId: null, status: 'blocked', decision: 'Order refused', saved: true });
    expect(ledger.summary()).toMatchObject({ ordersRefused: 1, paidRequests: 5, spentUsd: 0.05 });
  });

  it("records a refusal from Strike's book alone, with nothing paid", async () => {
    const { m, ledger, fetch } = await setup();
    await expect(m.create(params('0.6'), null)).rejects.toMatchObject({ status: 409 });
    expect(fetch.mock.calls.filter((c) => (c[1] as RequestInit | undefined)?.method === 'POST')).toHaveLength(0);
    expect(ledger.list()).toEqual([expect.objectContaining({ kind: 'liquidity', status: 'refuse', saved: true, answers: [], totalCostUsd: 0 })]);
  });
});

describe('TelegraphLedger', () => {
  const answer = (id: string, price: string | null, cost = 0.01): TelegraphAnswer => ({
    intent: 'CRYPTO_PRICE_USD', params: { symbol: 'BTC' }, requestedMinerId: id, ok: price !== null, httpStatus: price ? 200 : 500, error: price ? null : 'down',
    result: price ? { price_usd: Number(price) } : null, price, costUsd: price ? cost : null, minerId: id, minerName: `m${id}`, signalHash: price ? hash(Number(id)) : null,
    receiptHash: price ? `0xr${id}` : null, txHash: null, receipt: null, durationMs: 1000 * Number(id),
  });

  it('adds a late answer to its entry, even when it arrives first', async () => {
    const ledger = new TelegraphLedger(new FileDocStore(tmp()), 'c', log);
    await ledger.init();
    ledger.addLate('x-recheck', answer('2', '100010'));
    const { priceEntry } = await import('../src/telegraph/Ledger.js');
    const check = await new TelegraphPriceCheck(tg({ liquidity: null }), log, { fetch: node(), now: () => NOW }).check('BTC-USD', new Decimal(100000), { quorum: 1 });
    ledger.record(priceEntry('x-recheck', 'pre-cross', check, { executionId: 'x', network: 'testnet', mode: 'paper', side: 'buy', size: '0.001' }, 'Market order sent', false));
    const e = ledger.get('x-recheck')!;
    expect(e.answers.at(-1)).toMatchObject({ late: true, minerId: '2' });
    expect(e.totalCostUsd).toBe(0.02);
  });

  it('sums payments and measures each miner against the consensus it was part of', async () => {
    const ledger = new TelegraphLedger(new FileDocStore(tmp()), 'c', log);
    await ledger.init();
    const base = { network: 'testnet' as const, mode: 'paper' as const, side: 'buy' as const, size: '0.001', kind: 'pre-trade' as const, intent: 'CRYPTO_PRICE_USD', params: {}, reason: null, venueRef: '100000', limitBps: 50, consensus: 'quorum_met', quorum: null };
    const { ledgerAnswer } = await import('../src/telegraph/Ledger.js');
    ledger.record({ ...base, id: 'a', at: NOW, executionId: 'a', status: 'pass', decision: 'Order started', saved: false, value: '100000', deviationBps: '0', totalCostUsd: 0.02, answers: [ledgerAnswer(answer('1', '100000')), ledgerAnswer(answer('2', '100010'))] });
    ledger.record({ ...base, id: 'b', at: NOW + 1, executionId: null, status: 'blocked', decision: 'Order refused', saved: true, value: '100000', deviationBps: '90', totalCostUsd: 0.01, answers: [ledgerAnswer(answer('1', '100000')), ledgerAnswer(answer('3', null))] });
    const s = ledger.summary();
    expect(s).toMatchObject({ paidRequests: 3, failedRequests: 1, spentUsd: 0.03, ordersRefused: 1, executions: 1, firstAt: NOW, lastAt: NOW + 1 });
    expect(s.checks.preTrade).toEqual({ total: 2, pass: 1, blocked: 1 });
    expect(s.miners.find((m) => m.minerId === '2')).toMatchObject({ answered: 1, medianDeviationBps: '1', medianMs: 2000 });
    expect(s.miners.find((m) => m.minerId === '3')).toMatchObject({ asked: 1, answered: 0, medianDeviationBps: null });
    expect(ledger.list().map((e) => e.id)).toEqual(['b', 'a']);
    expect(publicEntry({ ...ledger.get('a')!, mode: 'live' }).executionId).toBeNull();
  });

  it('scores each miner: answer rate, agreement with the consensus, and cost per good answer, best first', async () => {
    const ledger = new TelegraphLedger(new FileDocStore(tmp()), 'c', log);
    await ledger.init();
    const base = { network: 'testnet' as const, mode: 'paper' as const, side: 'buy' as const, size: '0.001', kind: 'pre-trade' as const, intent: 'CRYPTO_PRICE_USD', params: {}, reason: null, venueRef: '100000', limitBps: 50, consensus: 'quorum_met', quorum: null, executionId: null, status: 'pass', decision: 'Order started', saved: false, deviationBps: '0', totalCostUsd: 0.03 };
    const { ledgerAnswer } = await import('../src/telegraph/Ledger.js');
    // Miner 5 is 50 bps off (outside the 25 bps band) once; miner 4 always agrees; miner 6 fails once.
    ledger.record({ ...base, id: 'a', at: NOW, value: '100000', answers: [ledgerAnswer(answer('4', '100001')), ledgerAnswer(answer('5', '100500')), ledgerAnswer(answer('6', '100002'))] });
    ledger.record({ ...base, id: 'b', at: NOW + 1, value: '100000', answers: [ledgerAnswer(answer('4', '99999')), ledgerAnswer(answer('5', '100010')), ledgerAnswer(answer('6', null))] });
    const s = ledger.summary();
    expect(s.miners.map((m) => m.minerId)).toEqual(['4', '6', '5']);
    expect(s.miners[0]).toMatchObject({ answerRate: 1, compared: 2, agreed: 2, agreementRate: 1, paidUsd: 0.02, costPerGoodAnswerUsd: 0.01 });
    expect(s.miners.find((m) => m.minerId === '5')).toMatchObject({ agreed: 1, agreementRate: 0.5, costPerGoodAnswerUsd: 0.02 });
    expect(s.miners.find((m) => m.minerId === '6')).toMatchObject({ answerRate: 0.5, agreed: 1, paidUsd: 0.01 });
  });
});

describe('verifySignal', () => {
  const signal = (over: Record<string, unknown> = {}) => ({
    signal_hash: hash(11),
    signal: { signal_hash: hash(11), subnet_id: '32005', intent_id: 'CRYPTO_PRICE_USD', wallet_address: PAYER },
    payload: { intent_id: 'CRYPTO_PRICE_USD', subnet_id: '32005', response: { pair: 'BTC-USD', price: 59640.35, price_usd_cents: 5964035 } },
    verification: { algorithm: 'keccak256', commitment: 'payload', verified: true },
    ...over,
  });
  const rec = { signalHash: hash(11), intent: 'CRYPTO_PRICE_USD', minerId: '32005', value: '59640.35' };

  it('passes when the node has the signal, verified, with the same miner, intent and value', async () => {
    const fetch = vi.fn(async () => json(signal()));
    const r = await verifySignal('https://node.example/', rec, { fetch });
    expect(fetch).toHaveBeenCalledWith(`https://node.example/engine/v1/signal/${hash(11)}`, expect.anything());
    expect(r).toMatchObject({ ok: true, found: true, verified: true, miner: true, intent: true, value: true, nodeValue: '59640.35' });
  });

  it('fails on a different value or miner, a failed commitment, or a missing signal', async () => {
    expect(await verifySignal('n', { ...rec, value: '60000' }, { fetch: async () => json(signal()) })).toMatchObject({ ok: false, error: 'value differs' });
    expect(await verifySignal('n', { ...rec, minerId: '32002' }, { fetch: async () => json(signal()) })).toMatchObject({ ok: false, error: 'miner differs' });
    expect(await verifySignal('n', rec, { fetch: async () => json(signal({ verification: { verified: false } })) })).toMatchObject({ ok: false, error: 'commitment check failed' });
    expect(await verifySignal('n', rec, { fetch: async () => json({ error: 'not found' }, 404) })).toMatchObject({ ok: false, found: false, error: 'node answered 404' });
  });

  it('matches a registration id to an old YAML-id signal only when the node gives both the same slug', async () => {
    const old = signal({ signal: { signal_hash: hash(11), subnet_id: '32005', miner_slug: 'crypto-bitstamp', intent_id: 'CRYPTO_PRICE_USD' } });
    const node = (slug: string | null) => async (u: string) =>
      u.includes('/api/miners/') ? (slug ? json({ miner: { registration_id: 2867, slug } }) : json({ error: 'not found' }, 404)) : json(old);
    expect(await verifySignal('https://n', { ...rec, minerId: '2867' }, { fetch: node('crypto-bitstamp') })).toMatchObject({ ok: true, miner: true });
    expect(await verifySignal('https://n', { ...rec, minerId: '2864' }, { fetch: node('crypto-coinbase') })).toMatchObject({ ok: false, error: 'miner differs' });
    expect(await verifySignal('https://n', { ...rec, minerId: '9999' }, { fetch: node(null) })).toMatchObject({ ok: false, error: 'miner differs' });
  });

  it("doesn't compare a non-numeric answer (the venue check's status) as a value", async () => {
    const r = await verifySignal('n', { ...rec, intent: 'API_HEALTH_CHECK_GENERAL', value: 'healthy' }, { fetch: async () => json(signal({ signal: { signal_hash: hash(11), subnet_id: '32005', intent_id: 'API_HEALTH_CHECK_GENERAL' } })) });
    expect(r).toMatchObject({ ok: true, value: null, intent: true });
  });

  it('retries a slow node, and reports an unreachable node as not checked rather than a mismatch', async () => {
    let n = 0;
    const flaky = vi.fn(async () => {
      if (++n < 3) throw new Error('The operation was aborted due to timeout');
      return json(signal());
    });
    expect(await verifySignal('n', rec, { fetch: flaky })).toMatchObject({ ok: true, unreachable: false });
    expect(flaky).toHaveBeenCalledTimes(3);
    const down = await verifySignal('n', rec, { fetch: async () => Promise.reject(new Error('timeout')), retries: 2 });
    expect(down).toMatchObject({ ok: false, unreachable: true, error: expect.stringMatching(/could not reach the node/) });
  });

  it("falls back to the node's own copy of the result when the raw response names the value differently", () => {
    const body = { payload: { response: { pool: { tvl: 'x' } } }, result: { execution: { result: { data: { liquidity_usd: 18664102.7 } } } } };
    expect(nodeValue('LIQUIDITY_DEPTH_VERIFY_GENERAL', body)).toBe(18664102.7);
    expect(nodeValue('CRYPTO_PRICE_USD', { payload: { response: { quote: { price: '59592.015' } } } })).toBe(59592.015);
  });

  it('reads the value from the raw miner response for each intent', () => {
    expect(signalValue('CRYPTO_PRICE_USD', { price_usd: 1.5 })).toBe(1.5);
    expect(signalValue('CRYPTO_PRICE_USD', { price_usd_cents: 150 })).toBe(1.5);
    expect(signalValue('LIQUIDITY_DEPTH_VERIFY_GENERAL', { liquidity_usd: 18551422.33, price: 3 })).toBe(18551422.33);
    expect(signalValue('CRYPTO_PRICE_USD', null)).toBeNull();
  });
});

describe('public Telegraph API', () => {
  async function app() {
    const ledger = new TelegraphLedger(new FileDocStore(tmp()), 'c', log);
    await ledger.init();
    const m = new ExecutionManager(loadConfig({ STRIKE_ENV: 'testnet', DATA_DIR: tmp() }), fakeExchange({ now: NOW }), await Store.open(new FileDocStore(tmp())), log, () => NOW);
    m.setPriceCheck(new TelegraphPriceCheck(tg({ privateKey: `0x${'1'.repeat(64)}` }), log, { fetch: node(), now: () => NOW }));
    m.setLedger(ledger);
    await m.create(params(), null);
    await m.create(params('0.001', 'paper'), null);
    const nodeFetch = vi.fn(async (url: string) => {
      const h = url.split('/').pop()!;
      return json({ signal_hash: h, signal: { signal_hash: h, subnet_id: String(parseInt(h, 16)), intent_id: 'CRYPTO_PRICE_USD' }, payload: { response: { price: 100000 } }, verification: { verified: true } });
    });
    const f = Fastify();
    registerTelegraph(f, ledger, { nodeUrl: 'https://devnode.example', network: 'testnet', mode: 'enforce', fetch: nodeFetch });
    managers.push(m);
    return { f, nodeFetch };
  }
  const managers: ExecutionManager[] = [];
  afterEach(async () => {
    await Promise.all(managers.splice(0).map((m) => m.shutdown()));
  });

  it('lists checks newest first with each paid answer, and never a key or wallet', async () => {
    const { f } = await app();
    const res = await f.inject('/api/telegraph/checks?limit=3');
    expect(res.statusCode).toBe(200);
    const body = res.json() as { node: string; data: Record<string, unknown>[] };
    expect(body.node).toBe('https://devnode.example');
    expect(body.data).toHaveLength(3);
    expect(body.data[0]).toEqual(expect.objectContaining({ kind: expect.any(String), status: expect.any(String), decision: expect.any(String), totalCostUsd: expect.any(Number), answers: expect.any(Array) }));
    expect(res.body).not.toMatch(new RegExp(`${PAYER}|privateKey|${'1'.repeat(64)}|owner`, 'i'));
  });

  it('summarises the payments', async () => {
    const { f } = await app();
    const s = (await f.inject('/api/telegraph/summary')).json() as Record<string, unknown>;
    expect(s).toMatchObject({ paidRequests: 10, spentUsd: 0.1, executions: 2, checks: { total: 4 }, argusMiner: { servedRequests: 0 } });
  });

  it('verifies only signals Argus paid for, against the node', async () => {
    const { f, nodeFetch } = await app();
    const first = (await f.inject(`/api/telegraph/verify/${hash(11)}`)).json();
    expect(first, JSON.stringify(first)).toMatchObject({ ok: true, miner: true, value: true });
    expect((await f.inject(`/api/telegraph/verify/${hash(999)}`)).statusCode).toBe(404);
    expect((await f.inject('/api/telegraph/verify/nope')).statusCode).toBe(400);
    await f.inject(`/api/telegraph/verify/${hash(11)}`);
    expect(nodeFetch).toHaveBeenCalledTimes(1);
  });
});
