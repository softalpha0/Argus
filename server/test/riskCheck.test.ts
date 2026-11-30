import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import pino from 'pino';
import { Decimal } from 'decimal.js';
import { TelegraphPriceCheck, type TelegraphSettings } from '../src/telegraph/Telegraph.js';
import { LIQUIDITY_INTENT } from '../src/telegraph/liquidity.js';
import { TelegraphLedger } from '../src/telegraph/Ledger.js';
import { ExecutionManager } from '../src/engine/ExecutionManager.js';
import { FileDocStore } from '../src/db/DocStore.js';
import { Store } from '../src/store/Store.js';
import { loadConfig } from '../src/config.js';
import { fakeExchange } from './helpers.js';

const NOW = Date.UTC(2026, 10, 30, 22);
const log = pino({ level: 'silent' });
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'argus-risk-'));
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const tg = (): TelegraphSettings => ({
  mode: 'enforce', nodeUrl: 'https://devnode.example', privateKey: null, maxDeviationBps: 50, quorum: 3, outlierBps: 25, selfMinerId: null, fallbackMiners: [],
  preCrossTimeoutMs: 4000, maxPaymentMicroUsdc: 20000, dailyLimitMicroUsdc: 1_000_000, timeoutMs: 5000, logFile: null,
  liquidity: { pool: '0xpool', chain: 'ethereum', preferredMiners: ['77081'], quorum: 2, agreePct: 10, minPoolLiquidityUsd: 5_000_000, thinDepthPct: 20 },
});

function node(price: number) {
  return vi.fn(async (url: string, init?: RequestInit) => {
    const u = new URL(url);
    if (u.pathname === `/engine/v1/intents/${LIQUIDITY_INTENT}/miners`) return json({ miners: ['77081', '500'].map((id) => ({ id, name: id, slug: id })) });
    if (u.pathname === '/engine/v1/intents/CRYPTO_PRICE_USD/miners') return json({ miners: ['11', '22', '33'].map((id) => ({ id, name: id, slug: id })) });
    if (u.pathname === '/leaderboard/miners') return json({ intents: {} });
    const m = /^\/engine\/v1\/ask\/(.+)$/.exec(u.pathname);
    if (!m || init?.method !== 'POST') return json({ error: 'not found' }, 404);
    const body = JSON.parse(init.body as string) as { intent: string };
    if (body.intent === LIQUIDITY_INTENT) return json({ result: { liquidity_usd: 18_500_000 }, cost_usd: 0.01, miner_id: m[1], signal_hash: `0xl${m[1]}` });
    return json({ result: { price_usd: price }, cost_usd: 0.01, miner_id: m[1], signal_hash: `0xp${m[1]}` });
  });
}

describe('pre-trade risk check as a service', () => {
  const managers: ExecutionManager[] = [];
  afterEach(async () => {
    await Promise.all(managers.splice(0).map((m) => m.shutdown()));
  });
  async function setup(price = 100000.5) {
    const fetch = node(price);
    const ledger = new TelegraphLedger(new FileDocStore(tmp()), 'c', log);
    await ledger.init();
    const m = new ExecutionManager(loadConfig({ STRIKE_ENV: 'testnet', DATA_DIR: tmp() }), fakeExchange({ now: NOW }), await Store.open(new FileDocStore(tmp())), log, () => NOW);
    m.setPriceCheck(new TelegraphPriceCheck(tg(), log, { fetch, now: () => NOW }));
    m.setLedger(ledger);
    managers.push(m);
    return { m, fetch, ledger };
  }
  const posts = (f: ReturnType<typeof node>) => f.mock.calls.filter((c) => (c[1] as RequestInit | undefined)?.method === 'POST').length;
  const req = (size: string, over = {}) => ({ side: 'buy' as const, size: new Decimal(size), maxSlippageBps: 10, ...over });

  it('says trade when the price agrees and the book is deep, with the paid answers and their cost', async () => {
    const { m, ledger } = await setup();
    const r = await m.riskCheck(req('0.001'));
    expect(r).toMatchObject({ verdict: 'trade', symbol: 'BTC-USD', fulfilmentCostUsd: 0.05 });
    expect(r.telegraph?.answers).toHaveLength(3);
    expect(ledger.list().map((e) => e.kind).sort()).toEqual(['liquidity', 'risk-check']);
    expect(ledger.summary()).toMatchObject({ riskChecksSold: 1 });
  });

  it('says work_slowly when the order is a large share of the depth', async () => {
    const { m } = await setup();
    expect((await m.riskCheck(req('0.2'))).verdict).toBe('work_slowly');
  });

  it('says do_not_trade when Telegraph disagrees with Strike', async () => {
    const { m } = await setup(90000);
    const r = await m.riskCheck(req('0.001'));
    expect(r.verdict).toBe('do_not_trade');
    expect(r.reasons[0]).toMatch(/bps from Telegraph's consensus price/);
  });

  it("says do_not_trade from Strike's book alone, paying no miner, and places no order", async () => {
    const { m, fetch } = await setup();
    const r = await m.riskCheck(req('0.6'));
    expect(r).toMatchObject({ verdict: 'do_not_trade', telegraph: null, fulfilmentCostUsd: 0 });
    expect(posts(fetch)).toBe(0);
    expect(m.running()).toHaveLength(0);
  });
});
