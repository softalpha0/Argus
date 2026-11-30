import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import pino from 'pino';
import { Decimal } from 'decimal.js';
import { OrderBook } from '../src/book/OrderBook.js';
import { LiquidityCheck, planLiquidity, walkStrikeBook, LIQUIDITY_INTENT, type LiquiditySettings } from '../src/telegraph/liquidity.js';
import { TelegraphClient, TelegraphPriceCheck, type TelegraphSettings } from '../src/telegraph/Telegraph.js';
import { MinerDirectory } from '../src/telegraph/miners.js';
import { ExecutionManager } from '../src/engine/ExecutionManager.js';
import { FileDocStore } from '../src/db/DocStore.js';
import { Store } from '../src/store/Store.js';
import { loadConfig } from '../src/config.js';
import { executionView, type ExecutionSnapshot } from '../src/api/receipt.js';
import { fakeExchange } from './helpers.js';
import type { ExecutionParams } from '../src/engine/Execution.js';

const NOW = Date.UTC(2026, 10, 30, 12);
const log = pino({ level: 'silent' });
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'argus-liq-'));
const POOL = '0x99ac8ca7087fa4a2a1fb6357269965a2014abc35';

const liq = (over: Partial<LiquiditySettings> = {}): LiquiditySettings => ({
  pool: POOL,
  chain: 'ethereum',
  preferredMiners: ['77081'],
  quorum: 2,
  agreePct: 10,
  minPoolLiquidityUsd: 5_000_000,
  thinDepthPct: 20,
  ...over,
});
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
  liquidity: liq(),
  ...over,
});

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/** A node whose price miners all say `price` and whose liquidity miners answer from `pools` (id → USD or 'error'). */
function node(pools: Record<string, number | 'error'>, price = 100000) {
  const liqIds = Object.keys(pools);
  return vi.fn(async (url: string, init?: RequestInit) => {
    const u = new URL(url);
    if (u.pathname === `/engine/v1/intents/${LIQUIDITY_INTENT}/miners`) return json({ miners: liqIds.map((id) => ({ id, name: `liq-${id}`, slug: `liq-${id}`, compatible: true })) });
    if (u.pathname === '/engine/v1/intents/CRYPTO_PRICE_USD/miners') return json({ miners: ['11', '22', '33'].map((id) => ({ id, name: `p-${id}`, slug: `p-${id}` })) });
    if (u.pathname === '/leaderboard/miners') return json({ intents: {} });
    const m = /^\/engine\/v1\/ask\/(.+)$/.exec(u.pathname);
    if (!m || init?.method !== 'POST') return json({ error: 'not found' }, 404);
    const body = JSON.parse(init.body as string) as { intent: string; params: Record<string, string> };
    if (body.intent === LIQUIDITY_INTENT) {
      expect(body.params).toEqual({ pool: POOL, chain: 'ethereum' });
      const v = pools[m[1]!];
      if (v === undefined || v === 'error') return json({ error: 'down' }, 503);
      return json({ result: { liquidity_usd: v }, cost_usd: 0.01, miner_id: m[1], signal_hash: `0xl${m[1]}` });
    }
    return json({ result: { price_usd: price }, cost_usd: 0.01, miner_id: m[1], signal_hash: `0xp${m[1]}` });
  });
}

function book(asks: [string, string][]) {
  const b = new OrderBook();
  b.loadSnapshot({
    type: 'l3_snapshot', symbol: 'BTC-USD', last_sequence: 0, timestamp: NOW,
    bids: [{ price: '100000', orders: [{ order_id: 'b1', size: '1' }] }],
    asks: asks.map(([price, size], i) => ({ price, orders: [{ order_id: `a${i}`, size }] })),
  });
  return b;
}

describe('walkStrikeBook', () => {
  it('measures depth within 10 bps, the average fill and the slippage from the mid', () => {
    // mid 100000.5; 10 bps edge for a buy is 100100.5
    const d = walkStrikeBook(book([['100001', '0.1'], ['100050', '0.1'], ['100200', '1']]), 'buy', new Decimal('0.15'));
    expect(new Decimal(d.depthUsd10bps).toNumber()).toBeCloseTo(0.1 * 100001 + 0.1 * 100050, 2);
    expect(d.avgFillPrice).toBe('100017.33');
    expect(d.slippageBps).toBe('1.68');
    expect(d).toMatchObject({ fullyCovered: true, levelsUsed: 2 });
    expect(walkStrikeBook(book([['100001', '0.1']]), 'buy', new Decimal('0.2')).fullyCovered).toBe(false);
  });
});

describe('planLiquidity', () => {
  const strike = (o: Partial<ReturnType<typeof walkStrikeBook>>) => ({ depthUsd10bps: '50000', orderUsd: '100', avgFillPrice: '100001', slippageBps: '0.5', fullyCovered: true, levelsUsed: 1, ...o });
  const market = (usd: string | null) => ({ intent: LIQUIDITY_INTENT, params: { pool: POOL, chain: 'ethereum' }, status: usd ? 'ok' as const : 'unavailable' as const, reason: null, liquidityUsd: usd, consensus: 'quorum_met' as const, answers: [], outliers: [], totalCostUsd: 0.02 });
  const plan = (s: ReturnType<typeof strike>, m: ReturnType<typeof market> | null, preset = 'balanced') => planLiquidity(s, m, { maxSlippageBps: 10, preset, settings: liq() });

  it('keeps the preset when both Strike and the on-chain market are deep', () => {
    expect(plan(strike({}), market('18551422'))).toMatchObject({ action: 'keep', presetAfter: 'balanced' });
  });
  it('works patiently when the order is a large share of Strike depth', () => {
    const p = plan(strike({ orderUsd: '20000' }), market('18551422'));
    expect(p).toMatchObject({ action: 'patient', presetAfter: 'patient' });
    expect(p.reasons[0]).toMatch(/Thin depth on Strike: the order is 40% of the \$50000 within 10 bps/);
  });
  it('works patiently when the on-chain reference pool is thin', () => {
    expect(plan(strike({}), market('1200000')).reasons[0]).toMatch(/Thin on-chain BTC market: the reference pool holds \$1200000/);
  });
  it('refuses when a market fill would move the price past the limit, or the book cannot fill the size', () => {
    expect(plan(strike({ slippageBps: '14.2' }), market('18551422'))).toMatchObject({ action: 'refuse' });
    expect(plan(strike({ fullyCovered: false }), null).reasons[0]).toMatch(/can't fill this size/);
  });
  it('still plans from Strike alone when the market-wide read is unavailable', () => {
    const p = plan(strike({}), market(null));
    expect(p.action).toBe('keep');
    expect(p.reasons[0]).toMatch(/market-wide read was unavailable/);
  });
});

describe('LiquidityCheck', () => {
  const check = (pools: Record<string, number | 'error'>, over: Partial<LiquiditySettings> = {}) => {
    const fetch = node(pools);
    const s = tg({ liquidity: liq(over) });
    return { fetch, lc: new LiquidityCheck(s.liquidity!, new TelegraphClient(s, log, { fetch }), new MinerDirectory(s.nodeUrl, log, { fetch }), log) };
  };

  it('asks the verified miner first plus the next one, and uses their agreed median', async () => {
    const { lc } = check({ '500': 18_400_000, '77081': 18_551_422, '600': 1 });
    const r = await lc.read();
    expect(r).toMatchObject({ status: 'ok', consensus: 'quorum_met', liquidityUsd: '18475711', totalCostUsd: 0.02 });
    expect(r.answers.map((a) => a.requestedMinerId)).toEqual(['77081', '500']);
  });

  it('ignores a miner that read the wrong pool, trusting the verified one', async () => {
    const { lc } = check({ '77081': 18_551_422, '302': 81_113 });
    const r = await lc.read();
    expect(r).toMatchObject({ status: 'ok', consensus: 'single_source', liquidityUsd: '18551422', outliers: ['302'] });
  });

  it('replaces failed miners once, and reports unavailable when nobody answers', async () => {
    const { lc } = check({ '77081': 'error', '500': 'error', '600': 18_500_000, '700': 18_600_000 });
    expect(await lc.read()).toMatchObject({ status: 'ok', consensus: 'quorum_met', liquidityUsd: '18550000' });
    const none = check({ '77081': 'error', '500': 'error' });
    expect(await none.lc.read()).toMatchObject({ status: 'unavailable', consensus: 'no_quorum' });
  });
});

describe('ExecutionManager with the liquidity plan', () => {
  const params = (size: string): ExecutionParams => ({ mode: 'paper', side: 'buy', size: new Decimal(size), deadlineSec: 60, maxSlippageBps: 10, preset: 'balanced', fallback: 'cancel' });
  let managers: ExecutionManager[] = [];
  afterEach(async () => {
    await Promise.all(managers.map((m) => m.shutdown()));
    managers = [];
  });
  async function manager(pools: Record<string, number | 'error'>, mode: 'enforce' | 'record' = 'enforce') {
    const m = new ExecutionManager(loadConfig({ STRIKE_ENV: 'testnet', DATA_DIR: tmp() }), fakeExchange({ now: NOW }), await Store.open(new FileDocStore(tmp())), log, () => NOW);
    m.setPriceCheck(new TelegraphPriceCheck(tg({ mode }), log, { fetch: node(pools, 100000.5), now: () => NOW }));
    managers.push(m);
    return m;
  }
  const venue = { exchange: 'strike', network: 'testnet' as const, symbol: 'BTC-USD' };

  it('keeps the preset on a deep book and puts the plan, with its paid answers, on the view', async () => {
    const m = await manager({ '77081': 18_551_422, '500': 18_500_000 });
    const e = await m.create(params('0.001'), null);
    expect(e.params.preset).toBe('balanced');
    const view = executionView(e.toJSON() as unknown as ExecutionSnapshot, venue, m.metaOf(e.id)).telegraph!;
    expect(view.liquidity).toMatchObject({ action: 'keep', market: { liquidityUsd: '18525711', consensus: 'quorum_met' } });
    expect(view.liquidity!.market!.answers.map((a) => a.liquidityUsd)).toEqual([18_551_422, 18_500_000]);
    expect(e.events.some((ev) => ev.text.startsWith('Telegraph liquidity read: Deep enough'))).toBe(true);
  });

  it('switches to patient when the order is a large share of Strike depth', async () => {
    const m = await manager({ '77081': 18_551_422, '500': 18_500_000 });
    // 0.2 BTC is about $20,000 of the $50,000 within 10 bps.
    const e = await m.create(params('0.2'), null);
    expect(e.params.preset).toBe('patient');
    expect(e.events.some((ev) => ev.text.includes('working slowly'))).toBe(true);
  });

  it('refuses in enforce mode when the book cannot fill the order, and goes ahead in record mode', async () => {
    const m = await manager({ '77081': 18_551_422, '500': 18_500_000 });
    await expect(m.create(params('0.6'), null)).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/liquidity check/) });
    // Strike's book alone decides that refusal, so no miner is paid for it.
    const fetch = node({ '77081': 18_551_422 }, 100000.5);
    const m2 = new ExecutionManager(loadConfig({ STRIKE_ENV: 'testnet', DATA_DIR: tmp() }), fakeExchange({ now: NOW }), await Store.open(new FileDocStore(tmp())), log, () => NOW);
    m2.setPriceCheck(new TelegraphPriceCheck(tg(), log, { fetch, now: () => NOW }));
    managers.push(m2);
    await expect(m2.create(params('0.6'), null)).rejects.toMatchObject({ status: 409 });
    expect(fetch.mock.calls.filter((c) => (c[1] as RequestInit | undefined)?.method === 'POST')).toHaveLength(0);
    const r = await manager({ '77081': 18_551_422, '500': 18_500_000 }, 'record');
    const e = await r.create(params('0.6'), null);
    expect(r.metaOf(e.id).telegraphLiquidity?.action).toBe('refuse');
  });
});
