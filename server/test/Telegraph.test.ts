import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import pino from 'pino';
import { Decimal } from 'decimal.js';
import { TelegraphPriceCheck, extractPrice, baseAsset, median, rebaseCheck, type TelegraphCheck, type TelegraphSettings } from '../src/telegraph/Telegraph.js';
import { ExecutionManager } from '../src/engine/ExecutionManager.js';
import { FileDocStore } from '../src/db/DocStore.js';
import { Store } from '../src/store/Store.js';
import { loadConfig } from '../src/config.js';
import { buildReceipt, executionView, type ExecutionSnapshot } from '../src/api/receipt.js';
import { fakeExchange } from './helpers.js';
import type { ExecutionParams } from '../src/engine/Execution.js';

const NOW = Date.UTC(2026, 10, 30, 12);
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'argus-tg-'));
const log = pino({ level: 'silent' });

const settings = (over: Partial<TelegraphSettings> = {}): TelegraphSettings => ({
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
  liquidity: null,
  ...over,
});

const receiptHeader = (id: string) => Buffer.from(JSON.stringify({ receipt_hash: `0xreceipt${id}`, tx_hash: '0xtx', epoch_id: 0 })).toString('base64');
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

type Answer = number | 'error' | 'timeout' | 'noprice' | 'hang';
/**
 * A Telegraph node: lists `listed` miners (leaderboard ranks them in that order), answers a direct ask to each
 * miner with its entry in `prices`, and an auto-routed ask with `auto`.
 */
function fakeNode(prices: Record<string, Answer>, opts: { listed?: string[]; auto?: Answer; boardDown?: boolean } = {}) {
  const listed = opts.listed ?? Object.keys(prices);
  const answer = (id: string, a: Answer | undefined) => {
    if (a === undefined || a === 'error') return json({ error: 'miner unavailable' }, 503);
    if (a === 'timeout') throw new Error('The operation was aborted due to timeout');
    if (a === 'hang') return new Promise<Response>(() => {});
    const result = a === 'noprice' ? { note: 'n/a' } : { price_usd: a };
    return json({ result, result_shape: 'intent', cost_usd: 0.01, miner_id: id, miner_name: `miner-${id}`, signal_hash: `0xsignal${id}` }, 200, { 'x-telegraph-receipt': receiptHeader(id) });
  };
  return vi.fn(async (url: string, init?: RequestInit) => {
    const u = new URL(url);
    if (u.pathname === '/engine/v1/intents/CRYPTO_PRICE_USD/miners') {
      return json({ count: listed.length, miners: listed.map((id) => ({ id, name: `miner-${id}`, slug: `slug-${id}`, compatible: true })) });
    }
    if (u.pathname === '/leaderboard/miners') {
      if (opts.boardDown) return json({ error: 'down' }, 500);
      return json({ epoch: 1, intents: { CRYPTO_PRICE_USD: listed.map((id, i) => ({ miner_slug: `slug-${id}`, score: 1 - i / 100, rank: i + 1, activation_status: 'active' })) } });
    }
    if (u.pathname === '/engine/v1/ask') return answer('auto', opts.auto);
    const m = /^\/engine\/v1\/ask\/(.+)$/.exec(u.pathname);
    if (m && init?.method === 'POST') return answer(m[1]!, prices[m[1]!]);
    return json({ error: 'not found' }, 404);
  });
}

/** Three listed miners that all answer `price`. */
const node = (price: number) => fakeNode({ '11': price, '22': price, '33': price });
const asks = (fetch: ReturnType<typeof fakeNode>) =>
  fetch.mock.calls.map((c) => c as unknown as [string, RequestInit]).filter(([, init]) => init?.method === 'POST').map(([url]) => new URL(url).pathname);

describe('extractPrice', () => {
  it('reads the schema field price_usd and nothing else', () => {
    expect(extractPrice({ price_usd: 59640.35 })?.toString()).toBe('59640.35');
    expect(extractPrice({ price_usd: '99999' })?.toString()).toBe('99999');
    expect(extractPrice({ price: 101000 })).toBeNull();
    expect(extractPrice({ price_usd: 0 })).toBeNull();
    expect(extractPrice(100000.5)).toBeNull();
  });
  it('turns a market symbol into the Intent asset', () => {
    expect(baseAsset('BTC-USD')).toBe('BTC');
    expect(baseAsset('eth/usd')).toBe('ETH');
  });
});

describe('median', () => {
  it('takes the middle value, or the mean of the two middle values', () => {
    expect(median([3, 1, 2].map((n) => new Decimal(n))).toString()).toBe('2');
    expect(median([4, 1, 3, 2].map((n) => new Decimal(n))).toString()).toBe('2.5');
  });
});

describe('TelegraphPriceCheck consensus', () => {
  it('asks the top three ranked miners directly, in parallel, and passes on the median', async () => {
    const fetch = fakeNode({ '11': 100010, '22': 100030, '33': 100020, '44': 100000 });
    const pc = new TelegraphPriceCheck(settings(), log, { fetch, now: () => NOW });
    const c = await pc.check('BTC-USD', new Decimal('100000'));
    expect(asks(fetch).sort()).toEqual(['/engine/v1/ask/11', '/engine/v1/ask/22', '/engine/v1/ask/33']);
    expect(c).toMatchObject({ status: 'pass', consensus: 'quorum_met', consensusPrice: '100020', deviationBps: '2', outliers: [], totalCostUsd: 0.03 });
    expect(c.quorum).toEqual({ asked: 3, answered: 3, agreeing: 3, required: 2 });
    expect(c.answers.map((a) => a.receiptHash).sort()).toEqual(['0xreceipt11', '0xreceipt22', '0xreceipt33']);
    expect(c).toMatchObject({ minerId: '33', receiptHash: '0xreceipt33' });
    expect(pc.spentToday).toBe(30000);
    const body = JSON.parse((fetch.mock.calls.find((call) => (call[1] as RequestInit | undefined)?.method === 'POST')![1] as RequestInit).body as string);
    expect(body).toMatchObject({ intent: 'CRYPTO_PRICE_USD', params: { symbol: 'BTC' } });
    expect(body).not.toHaveProperty('max_budget_usdc');
  });

  it('ignores an outlier miner, so one bad answer cannot move the price', async () => {
    const pc = new TelegraphPriceCheck(settings(), log, { fetch: fakeNode({ '11': 100000, '22': 100010, '33': 90000 }), now: () => NOW });
    const c = await pc.check('BTC-USD', new Decimal('100000'));
    expect(c).toMatchObject({ status: 'pass', consensus: 'quorum_met', consensusPrice: '100005', outliers: ['33'] });
    expect(c.quorum.agreeing).toBe(2);
  });

  it('blocks when the consensus price is too far from the venue mid', async () => {
    const pc = new TelegraphPriceCheck(settings(), log, { fetch: node(101000), now: () => NOW });
    const c = await pc.check('BTC-USD', new Decimal('100000.5'));
    expect(c.status).toBe('blocked');
    expect(c.reason).toMatch(/bps from Telegraph's consensus price 101000.00 \(median of 3 miners, limit 50 bps\)/);
  });

  it('still reaches a quorum when one miner times out', async () => {
    const pc = new TelegraphPriceCheck(settings(), log, { fetch: fakeNode({ '11': 100000, '22': 'timeout', '33': 100002 }), now: () => NOW });
    const c = await pc.check('BTC-USD', new Decimal('100000'));
    expect(c).toMatchObject({ status: 'pass', consensus: 'quorum_met', consensusPrice: '100001' });
    expect(c.quorum).toMatchObject({ asked: 3, answered: 2, agreeing: 2 });
    expect(c.answers.find((a) => a.requestedMinerId === '22')?.error).toMatch(/timeout/);
    expect(pc.spentToday).toBe(20000);
  });

  it('drops a miner that never answers after TELEGRAPH_TIMEOUT_MS instead of holding the order', async () => {
    const pc = new TelegraphPriceCheck(settings({ timeoutMs: 50 }), log, { fetch: fakeNode({ '11': 100000, '22': 'hang', '33': 100002 }) });
    const started = Date.now();
    const c = await pc.check('BTC-USD', new Decimal('100000'));
    expect(Date.now() - started).toBeLessThan(2000);
    expect(c).toMatchObject({ status: 'pass', consensus: 'quorum_met' });
    expect(c.answers.find((a) => a.requestedMinerId === '22')?.error).toMatch(/no answer within 50 ms/);
  });

  it('is unavailable without a quorum: two miners down, or no two answers agreeing', async () => {
    const down = new TelegraphPriceCheck(settings(), log, { fetch: fakeNode({ '11': 100000, '22': 'error', '33': 'noprice' }), now: () => NOW });
    const c = await down.check('BTC-USD', new Decimal('100000'));
    expect(c).toMatchObject({ status: 'unavailable', consensus: 'no_quorum', consensusPrice: null });
    expect(c.reason).toMatch(/No consensus: 1 of 3 miners agreed within 25 bps \(need 2\)/);

    const split = new TelegraphPriceCheck(settings(), log, { fetch: fakeNode({ '11': 100000, '22': 101000, '33': 102000 }), now: () => NOW });
    expect((await split.check('BTC-USD', new Decimal('101000'))).consensus).toBe('no_quorum');
  });

  it('replaces failed miners with the next-ranked ones before giving up on a quorum', async () => {
    const fetch = fakeNode({ '11': 100000, '22': 'error', '33': 'noprice', '44': 100004, '55': 100002 });
    const pc = new TelegraphPriceCheck(settings(), log, { fetch, now: () => NOW });
    const c = await pc.check('BTC-USD', new Decimal('100000'));
    expect(asks(fetch).sort()).toEqual(['/engine/v1/ask/11', '/engine/v1/ask/22', '/engine/v1/ask/33', '/engine/v1/ask/44', '/engine/v1/ask/55']);
    expect(c).toMatchObject({ status: 'pass', consensus: 'quorum_met', consensusPrice: '100002' });
    expect(c.quorum).toMatchObject({ asked: 5, answered: 3, agreeing: 3 });
  });

  it('reuses the last good miner listing when the node is slow, and preloads it with warm()', async () => {
    let t = NOW;
    let down = false;
    const healthy = fakeNode({ '11': 100000, '22': 100000, '33': 100000 });
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (down && !/\/engine\/v1\/ask/.test(url)) throw new Error('The operation was aborted due to timeout');
      return healthy(url, init);
    });
    const pc = new TelegraphPriceCheck(settings(), log, { fetch, now: () => t });
    await pc.directory.warm('CRYPTO_PRICE_USD');
    down = true;
    t += 10 * 60_000; // listing is stale, and the node no longer answers listings
    const c = await pc.check('BTC-USD', new Decimal('100000'));
    expect(c).toMatchObject({ status: 'pass', consensus: 'quorum_met' });
    expect(c.answers.map((a) => a.requestedMinerId).sort()).toEqual(['11', '22', '33']);
  });

  it('asks the fallback miners directly when the node\'s listing cannot be loaded', async () => {
    const healthy = fakeNode({ '11': 100000, '22': 100004, '33': 100002 });
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (/\/miners|leaderboard/.test(url)) throw new Error('The operation was aborted due to timeout');
      return healthy(url, init);
    });
    const pc = new TelegraphPriceCheck(settings({ fallbackMiners: ['22', '11', '33', '44'] }), log, { fetch, now: () => NOW });
    const c = await pc.check('BTC-USD', new Decimal('100000'));
    expect(asks(fetch).sort()).toEqual(['/engine/v1/ask/11', '/engine/v1/ask/22', '/engine/v1/ask/33']);
    expect(c).toMatchObject({ status: 'pass', consensus: 'quorum_met', consensusPrice: '100002' });
  });

  it('ranks known-good miners first when the leaderboard is down, and moves a failing miner to the back', async () => {
    let t = NOW;
    const fetch = fakeNode({ '42': 'error', '152': 'error', '302': 100000, '32005': 100002, '32002': 100004, '914004': 100003 }, { boardDown: true });
    const pc = new TelegraphPriceCheck(settings({ fallbackMiners: ['32005', '32002', '914004', '42'] }), log, { fetch, now: () => t });
    await pc.check('BTC-USD', new Decimal('100000'));
    expect(asks(fetch).sort()).toEqual(['/engine/v1/ask/32002', '/engine/v1/ask/32005', '/engine/v1/ask/914004']);
    // 42 and 152 fail on a re-check (it races two miners), then are skipped for the next re-check
    const pc2 = new TelegraphPriceCheck(settings({ fallbackMiners: ['42', '152', '32005'] }), log, { fetch, now: () => t });
    expect((await pc2.check('BTC-USD', new Decimal('100000'), { quorum: 1 })).status).toBe('unavailable');
    t += 60_000;
    fetch.mockClear();
    const again = await pc2.check('BTC-USD', new Decimal('100000'), { quorum: 1 });
    expect(again).toMatchObject({ status: 'pass', minerId: '32005' });
    expect(asks(fetch)[0]).toBe('/engine/v1/ask/32005');
  });

  it('falls back to one auto-routed ask when fewer than two miners are listed', async () => {
    const fetch = fakeNode({ '11': 100000 }, { auto: 100005 });
    const pc = new TelegraphPriceCheck(settings(), log, { fetch, now: () => NOW });
    const c = await pc.check('BTC-USD', new Decimal('100000'));
    expect(asks(fetch)).toEqual(['/engine/v1/ask']);
    expect(c).toMatchObject({ status: 'pass', consensus: 'single_source', consensusPrice: '100005' });
    expect(c.quorum).toMatchObject({ asked: 1, agreeing: 1, required: 1 });
  });

  it('never asks Argus\'s own miner, and ranks by id when the leaderboard is down', async () => {
    const fetch = fakeNode({ '30': 100000, '10': 100000, '20': 100000, '5': 100000 }, { boardDown: true });
    const pc = new TelegraphPriceCheck(settings({ selfMinerId: '5' }), log, { fetch, now: () => NOW });
    await pc.check('BTC-USD', new Decimal('100000'));
    expect(asks(fetch).sort()).toEqual(['/engine/v1/ask/10', '/engine/v1/ask/20', '/engine/v1/ask/30']);
  });

  it('stops asking once the daily budget would be passed, counting parallel asks', async () => {
    const fetch = node(100000);
    const pc = new TelegraphPriceCheck(settings({ dailyLimitMicroUsdc: 50000 }), log, { fetch, now: () => NOW });
    // Each ask reserves the 20000 per-payment cap: two fit in 50000, the third is refused before sending.
    const c = await pc.check('BTC-USD', new Decimal(100000));
    expect(asks(fetch)).toHaveLength(2);
    expect(c.answers.filter((a) => /Daily Telegraph spending limit/.test(a.error ?? ''))).toHaveLength(1);
    expect(c).toMatchObject({ status: 'pass', consensus: 'quorum_met' });
    const next = await pc.check('BTC-USD', new Decimal(100000));
    expect(next.status).toBe('unavailable');
    expect(asks(fetch)).toHaveLength(3);
  });

  it('races two miners for the fast deadline re-check and uses the first price', async () => {
    const fetch = fakeNode({ '11': 100030, '22': 'hang', '33': 100000 });
    const pc = new TelegraphPriceCheck(settings({ timeoutMs: 50 }), log, { fetch, now: () => NOW });
    const c = await pc.check('BTC-USD', new Decimal('100001'), { quorum: 1 });
    expect(asks(fetch)).toEqual(['/engine/v1/ask/11', '/engine/v1/ask/22']);
    expect(c).toMatchObject({ status: 'pass', consensus: 'single_source', consensusPrice: '100030', totalCostUsd: 0.01 });
    const far = await pc.check('BTC-USD', new Decimal('99000'), { quorum: 1 });
    expect(far.status).toBe('blocked');
    expect(far.reason).toMatch(/fastest miner miner-11/);
  });

  it('does not bench a miner for a timeout, but asks faster miners first on the re-check', async () => {
    let t = NOW;
    const fetch = fakeNode({ '11': 'timeout', '22': 100000, '33': 100001 });
    const pc = new TelegraphPriceCheck(settings(), log, { fetch, now: () => t });
    expect((await pc.check('BTC-USD', new Decimal('100000'))).status).toBe('pass');
    t += 1000;
    fetch.mockClear();
    const c = await pc.check('BTC-USD', new Decimal('100000'), { quorum: 1 });
    expect(asks(fetch)).toEqual(['/engine/v1/ask/22', '/engine/v1/ask/33']);
    expect(c.status).toBe('pass');
    // still asked for the full quorum: a timeout is not an error answer
    fetch.mockClear();
    await pc.check('BTC-USD', new Decimal('100000'));
    expect(asks(fetch)).toContain('/engine/v1/ask/11');
  });

  it('compares a price bought early with the book at the deadline', () => {
    const base = { consensusPrice: '100000', maxDeviationBps: 50, consensus: 'single_source', quorum: { asked: 1, answered: 1, agreeing: 1, required: 1 }, minerName: 'm', status: 'pass', reason: null } as unknown as TelegraphCheck;
    expect(rebaseCheck(base, new Decimal('100040'))).toMatchObject({ status: 'pass', deviationBps: '4', venueMid: '100040' });
    const far = rebaseCheck(base, new Decimal('101000'));
    expect(far).toMatchObject({ status: 'blocked', deviationBps: '99.01' });
    expect(far.reason).toMatch(/99\.0 bps from Telegraph's price 100000\.00/);
    const none = { ...base, consensusPrice: null, status: 'unavailable' } as TelegraphCheck;
    expect(rebaseCheck(none, new Decimal(1))).toBe(none);
  });

  it('appends every check, with each paid answer, to the evidence log', async () => {
    const file = path.join(tmp(), 'telegraph', 'checks.jsonl');
    const pc = new TelegraphPriceCheck(settings({ logFile: file }), log, { fetch: node(100000), now: () => NOW });
    await pc.check('BTC-USD', new Decimal(100000));
    const row = JSON.parse(fs.readFileSync(file, 'utf8').trim().split('\n')[0]!);
    expect(row).toMatchObject({ status: 'pass', consensus: 'quorum_met' });
    expect(row.answers).toHaveLength(3);
  });
});

describe('ExecutionManager with the Telegraph price check', () => {
  const params: ExecutionParams = { mode: 'paper', side: 'buy', size: new Decimal('0.001'), deadlineSec: 60, maxSlippageBps: 10, preset: 'balanced', fallback: 'cancel' };
  let managers: ExecutionManager[] = [];
  afterEach(async () => {
    await Promise.all(managers.map((m) => m.shutdown()));
    managers = [];
  });

  async function manager(price: number, mode: 'record' | 'enforce') {
    const m = new ExecutionManager(loadConfig({ STRIKE_ENV: 'testnet', DATA_DIR: tmp() }), fakeExchange({ now: NOW }), await Store.open(new FileDocStore(tmp())), log, () => NOW);
    m.setPriceCheck(new TelegraphPriceCheck(settings({ mode }), log, { fetch: node(price), now: () => NOW }));
    managers.push(m);
    return m;
  }

  it('starts the order and puts the Telegraph purchase on the view and receipt', async () => {
    const m = await manager(100020, 'enforce');
    const e = await m.create(params, null);
    const meta = m.metaOf(e.id);
    expect(meta.telegraph?.status).toBe('pass');
    const venue = { exchange: 'strike', network: 'testnet' as const, symbol: 'BTC-USD' };
    const j = e.toJSON() as unknown as ExecutionSnapshot;
    expect(executionView(j, venue, meta).telegraph).toMatchObject({ intent: 'CRYPTO_PRICE_USD', status: 'pass', receiptHash: '0xreceipt11', provider: { minerName: 'miner-11' } });
    expect(buildReceipt(j, venue, meta).telegraph?.telegraphPrice).toBe('100020');
    const view = executionView(j, venue, meta).telegraph!;
    expect(view).toMatchObject({ consensus: 'quorum_met', consensusPrice: '100020', quorum: { asked: 3, agreeing: 3 }, totalCostUsd: 0.03 });
    expect(view.answers!.map((a) => a.receiptHash).sort()).toEqual(['0xreceipt11', '0xreceipt22', '0xreceipt33']);
    expect(JSON.stringify(view)).not.toMatch(/privateKey|TELEGRAPH_PRIVATE_KEY/);
  });

  it('refuses the order in enforce mode when the prices disagree', async () => {
    const m = await manager(90000, 'enforce');
    await expect(m.create(params, null)).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/Telegraph price check/) });
    expect(m.running()).toHaveLength(0);
  });

  it('only records the gap in record mode', async () => {
    const m = await manager(90000, 'record');
    const e = await m.create(params, null);
    expect(m.metaOf(e.id).telegraph?.status).toBe('blocked');
  });
});

describe('Telegraph config', () => {
  it('is off without a key, enforce with one, and rejects a bad key', () => {
    expect(loadConfig({}).telegraph.mode).toBe('off');
    expect(loadConfig({ TELEGRAPH_PRIVATE_KEY: '0x' + 'a'.repeat(64) }).telegraph.mode).toBe('enforce');
    expect(() => loadConfig({ TELEGRAPH_PRIVATE_KEY: 'abc' })).toThrow(/TELEGRAPH_PRIVATE_KEY/);
    expect(() => loadConfig({ TELEGRAPH_MODE: 'record' })).toThrow(/required/);
  });
});
