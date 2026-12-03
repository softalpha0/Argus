import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import pino from 'pino';
import { Decimal } from 'decimal.js';
import { TelegraphPriceCheck, type TelegraphAnswer, type TelegraphSettings } from '../src/telegraph/Telegraph.js';
import { LIQUIDITY_INTENT } from '../src/telegraph/liquidity.js';
import { TelegraphLedger } from '../src/telegraph/Ledger.js';
import { readHealth, VenueHealthCheck, VENUE_HEALTH_INTENT, venueUrl } from '../src/telegraph/venueHealth.js';
import { ExecutionManager } from '../src/engine/ExecutionManager.js';
import { FileDocStore } from '../src/db/DocStore.js';
import { Store } from '../src/store/Store.js';
import { loadConfig } from '../src/config.js';
import { executionView, type ExecutionSnapshot } from '../src/api/receipt.js';
import { deliverable } from '../src/acp/seller.js';
import { fakeExchange } from './helpers.js';
import type { ExecutionParams } from '../src/engine/Execution.js';

const NOW = Date.UTC(2026, 11, 2, 18);
const log = pino({ level: 'silent' });
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'argus-venue-'));
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

// What MONEY OWED's miner answered for Strike's API on 2 Dec 2026 (moneyowed.vercel.app/api-health).
const HEALTHY = { summary: 'https://api.strikefinance.org/v2/l3/snapshot?symbol=BTC-USD is HEALTHY: HTTP 200 in 132 ms, application/json, valid JSON.', check: { result: 'healthy', reasons: [] }, healthy: true, is_up: true, status_code: 200, latency_ms: 132 };
const DEGRADED = { summary: 'https://api.strikefinance.org/price is DEGRADED: HTTP 404 in 224 ms, text/html.', check: { result: 'degraded', reasons: ['client error HTTP 404'] }, healthy: false, is_up: true, status_code: 404, latency_ms: 224 };
const DOWN = { summary: 'api.strikefinance.org is DOWN: connection refused.', check: { result: 'down' }, healthy: false, is_up: false, status_code: null, latency_ms: null };

describe('Strike uptime from MONEY OWED', () => {
  const answer = (over: Partial<TelegraphAnswer>): TelegraphAnswer => ({ intent: VENUE_HEALTH_INTENT, params: {}, requestedMinerId: '6198', ok: true, httpStatus: 200, error: null, result: HEALTHY, price: null, costUsd: 0.01, minerId: '6198', minerName: 'MONEY OWED', signalHash: '0xsig', receiptHash: '0xrec', txHash: null, receipt: null, durationMs: 900, ...over });
  it('asks the SLA miner for the last 24 hours alongside the health check, adds its cost and notes the figure', async () => {
    const ask = vi.fn(async (intent: string) =>
      intent === 'SLA_COMPLIANCE_GENERAL'
        ? answer({ result: { service: 'Strike Finance API', uptime_pct: 100, sla_target_pct: 99.9, compliant: true, period: 'last 24 hours' }, signalHash: '0xup' })
        : answer({}),
    );
    const cfg = { minerId: '6198', partner: 'MONEY OWED', restUrl: 'https://api.strikefinance.org', uptimeService: 'strike finance api' };
    const r = await new VenueHealthCheck(cfg, { ask }, log, () => NOW).check('BTC-USD');
    expect(ask).toHaveBeenCalledWith('SLA_COMPLIANCE_GENERAL', { service: 'strike finance api', period: 'last 24 hours' }, '6198');
    expect(r.uptime).toMatchObject({ uptimePct: 100, targetPct: 99.9, compliant: true, costUsd: 0.01 });
    expect(r.totalCostUsd).toBeCloseTo(0.02);
    expect(r.reason).toMatch(/uptime over the last 24 hours: 100% \(MONEY OWED's once-a-minute probes, reference target 99.9%\)/);
    // Not configured: not asked.
    const plain = vi.fn(async () => answer({}));
    expect((await new VenueHealthCheck({ ...cfg, uptimeService: null }, { ask: plain }, log, () => NOW).check('BTC-USD')).uptime).toBeUndefined();
    expect(plain).toHaveBeenCalledTimes(1);
  });
});

describe('reading an API health answer', () => {
  it('reads healthy, degraded and down, however the node wraps it', () => {
    expect(readHealth(HEALTHY)).toMatchObject({ status: 'healthy', statusCode: 200, latencyMs: 132 });
    expect(readHealth(DEGRADED)).toMatchObject({ status: 'degraded', statusCode: 404 });
    expect(readHealth(DOWN).status).toBe('down');
    expect(readHealth({ execution: { response: { status_code: 503 } } }).status).toBe('down');
    expect(readHealth({ answer: 'looks fine' }).status).toBe('unavailable');
    // MONEY OWED's short answer through Telegraph is one sentence (paid ask, 3 Dec 2026).
    expect(readHealth({ answer: 'https://api.strikefinance.org/v2/l3/snapshot?symbol=BTC-USD is healthy: it answered HTTP 200 in 137 ms with application/json, and the body is valid JSON' })).toMatchObject({ status: 'healthy', statusCode: 200, latencyMs: 137 });
    expect(readHealth({ answer: 'https://x.test/api is degraded: it answered HTTP 404 in 220 ms with text/html' })).toMatchObject({ status: 'degraded', statusCode: 404, latencyMs: 220 });
    expect(readHealth({ answer: 'https://x.test/api is down: it did not answer (connection refused)' })).toMatchObject({ status: 'down', statusCode: null });
    expect(readHealth({ answer: 'https://x.test/api was not checked: private address' }).status).toBe('unavailable');
    expect(venueUrl('https://api.strikefinance.org/', 'ETH-USD')).toBe('https://api.strikefinance.org/v2/l3/snapshot?symbol=ETH-USD');
  });

  it("asks the partner miner directly about this market's order-book endpoint, and never throws", async () => {
    const answer = (over: Partial<TelegraphAnswer>): TelegraphAnswer => ({ intent: VENUE_HEALTH_INTENT, params: {}, requestedMinerId: '6198', ok: true, httpStatus: 200, error: null, result: HEALTHY, price: null, costUsd: 0.01, minerId: '6198', minerName: 'MONEY OWED', signalHash: '0xsig', receiptHash: '0xrec', txHash: null, receipt: null, durationMs: 900, ...over });
    const ask = vi.fn(async () => answer({}));
    const vh = new VenueHealthCheck({ minerId: '6198', partner: 'MONEY OWED', restUrl: 'https://api.strikefinance.org' }, { ask }, log, () => NOW);
    const ok = await vh.check('BTC-USD');
    // The node has no input schema for this intent, so the URL goes in a free-form query (params are kept for the record).
    expect(ask).toHaveBeenCalledWith(VENUE_HEALTH_INTENT, { url: 'https://api.strikefinance.org/v2/l3/snapshot?symbol=BTC-USD' }, '6198', { query: 'Is this API healthy? https://api.strikefinance.org/v2/l3/snapshot?symbol=BTC-USD' });
    expect(ok).toMatchObject({ status: 'healthy', statusCode: 200, latencyMs: 132, totalCostUsd: 0.01, reason: expect.stringMatching(/checked by MONEY OWED.*healthy/) });
    const unanswered = new VenueHealthCheck(vh.config, { ask: async () => answer({ ok: false, httpStatus: 504, error: 'miner timed out', costUsd: null }) }, log);
    expect(await unanswered.check('BTC-USD')).toMatchObject({ status: 'unavailable', totalCostUsd: 0, reason: expect.stringMatching(/going ahead/) });
    const broken = new VenueHealthCheck(vh.config, { ask: async () => { throw new Error('daily Telegraph limit reached'); } }, log);
    expect(await broken.check('BTC-USD')).toMatchObject({ status: 'unavailable', answer: null });
  });

  it("falls back to MONEY OWED's own endpoint, labelled unpaid, when Telegraph can't route the intent", async () => {
    const refused = (): TelegraphAnswer => ({ intent: VENUE_HEALTH_INTENT, params: {}, requestedMinerId: '6198', ok: false, httpStatus: 400, error: 'Telegraph answered 400: no_input_schema', result: null, price: null, costUsd: null, minerId: null, minerName: null, signalHash: null, receiptHash: null, txHash: null, receipt: null, durationMs: 300 });
    const config = { minerId: '6198', partner: 'MONEY OWED', restUrl: 'https://api.strikefinance.org', directUrl: 'https://moneyowed.vercel.app/api-health' };
    const direct = vi.fn(async () => json(HEALTHY));
    const r = await new VenueHealthCheck(config, { ask: async () => refused() }, log, () => NOW, direct).check('BTC-USD');
    expect(direct).toHaveBeenCalledWith(`https://moneyowed.vercel.app/api-health?url=${encodeURIComponent('https://api.strikefinance.org/v2/l3/snapshot?symbol=BTC-USD')}`, expect.anything());
    expect(r).toMatchObject({ status: 'healthy', via: 'direct', statusCode: 200, totalCostUsd: 0, reason: expect.stringMatching(/directly \(Telegraph couldn't route the ask: .*no_input_schema; unpaid, no receipt\)/) });
    // A venue that is down stops the order whichever way it was checked.
    expect((await new VenueHealthCheck(config, { ask: async () => refused() }, log, () => NOW, async () => json(DOWN)).check('BTC-USD')).status).toBe('down');
    // No usable direct answer either: unavailable, and the order goes ahead on the other checks.
    expect(await new VenueHealthCheck(config, { ask: async () => refused() }, log, () => NOW, async () => json({ error: 'busy' }, 503)).check('BTC-USD')).toMatchObject({ status: 'unavailable', via: null });
    expect(await new VenueHealthCheck({ ...config, directUrl: null }, { ask: async () => refused() }, log, () => NOW, direct).check('BTC-USD')).toMatchObject({ status: 'unavailable' });
  });

  it('is on by default with MONEY OWED (registration id 6198) on the venue Argus trades, and can be turned off', () => {
    expect(loadConfig({ STRIKE_ENV: 'mainnet' }).telegraph.venueHealth).toEqual({ minerId: '6198', partner: 'MONEY OWED', restUrl: 'https://api.strikefinance.org', directUrl: 'https://moneyowed.vercel.app/api-health', uptimeService: 'strike finance api' });
    expect(loadConfig({ TELEGRAPH_VENUE_UPTIME_SERVICE: 'off' }).telegraph.venueHealth?.uptimeService).toBeNull();
    expect(loadConfig({ TELEGRAPH_VENUE_HEALTH_DIRECT: 'off' }).telegraph.venueHealth?.directUrl).toBeNull();
    expect(loadConfig({ STRIKE_ENV: 'testnet' }).telegraph.venueHealth?.restUrl).toBe('https://api-v2-testnet.strikefinance.org');
    expect(loadConfig({ TELEGRAPH_VENUE_HEALTH_MINER: 'off' }).telegraph.venueHealth).toBeNull();
  });
});

describe('venue health in the pre-trade checks', () => {
  const tg = (mode: 'enforce' | 'record' = 'enforce'): TelegraphSettings => ({
    mode, nodeUrl: 'https://devnode.example', privateKey: null, maxDeviationBps: 50, quorum: 3, outlierBps: 25, selfMinerId: null, fallbackMiners: [],
    preCrossTimeoutMs: 4000, maxPaymentMicroUsdc: 20000, dailyLimitMicroUsdc: 1_000_000, timeoutMs: 5000, logFile: null,
    liquidity: { pool: '0xpool', chain: 'ethereum', preferredMiners: ['77081'], quorum: 2, agreePct: 10, minPoolLiquidityUsd: 5_000_000, thinDepthPct: 20 },
    venueHealth: { minerId: '6198', partner: 'MONEY OWED', restUrl: 'https://api-v2-testnet.strikefinance.org' },
  });
  /** A node whose price and liquidity miners agree, and whose miner 6198 reports `health` (or fails). */
  function node(health: unknown | 'error') {
    return vi.fn(async (url: string, init?: RequestInit) => {
      const u = new URL(url);
      if (u.pathname === `/engine/v1/intents/${LIQUIDITY_INTENT}/miners`) return json({ miners: ['77081', '500'].map((id) => ({ id, name: id, slug: id })) });
      if (u.pathname === '/engine/v1/intents/CRYPTO_PRICE_USD/miners') return json({ miners: ['11', '22', '33'].map((id) => ({ id, name: id, slug: id })) });
      if (u.pathname === '/leaderboard/miners') return json({ intents: {} });
      const m = /^\/engine\/v1\/ask\/(.+)$/.exec(u.pathname);
      if (!m || init?.method !== 'POST') return json({ error: 'not found' }, 404);
      const body = JSON.parse(init.body as string) as { intent: string };
      if (body.intent === VENUE_HEALTH_INTENT) {
        if (health === 'error') return json({ error: 'miner unavailable' }, 502);
        return json({ result: health, cost_usd: 0.01, miner_id: '6198', miner_name: 'MONEY OWED SLA', signal_hash: '0xvenue' });
      }
      if (body.intent === LIQUIDITY_INTENT) return json({ result: { liquidity_usd: 18_500_000 }, cost_usd: 0.01, miner_id: m[1], signal_hash: `0xl${m[1]}` });
      return json({ result: { price_usd: 100000.5 }, cost_usd: 0.01, miner_id: m[1], signal_hash: `0xp${m[1]}` });
    });
  }
  const managers: ExecutionManager[] = [];
  afterEach(async () => {
    await Promise.all(managers.splice(0).map((m) => m.shutdown()));
  });
  async function setup(health: unknown, mode: 'enforce' | 'record' = 'enforce') {
    const ledger = new TelegraphLedger(new FileDocStore(tmp()), 'c', log);
    await ledger.init();
    const m = new ExecutionManager(loadConfig({ STRIKE_ENV: 'testnet', DATA_DIR: tmp() }), fakeExchange({ now: NOW }), await Store.open(new FileDocStore(tmp())), log, () => NOW);
    m.setPriceCheck(new TelegraphPriceCheck(tg(mode), log, { fetch: node(health), now: () => NOW }));
    m.setLedger(ledger);
    managers.push(m);
    return { m, ledger };
  }
  const params = (size: string): ExecutionParams => ({ mode: 'paper', side: 'buy', size: new Decimal(size), deadlineSec: 60, maxSlippageBps: 10, preset: 'balanced', fallback: 'cancel' });
  const req = { side: 'buy' as const, size: new Decimal('0.001'), maxSlippageBps: 10 };

  it('adds a healthy venue to the risk check, its receipt to the ledger and the delivery, and its cost', async () => {
    const { m, ledger } = await setup(HEALTHY);
    const r = await m.riskCheck(req);
    expect(r).toMatchObject({ verdict: 'trade', venue: { status: 'healthy', statusCode: 200 }, fulfilmentCostUsd: 0.06 });
    expect(r.reasons.at(-1)).toMatch(/Venue health checked by MONEY OWED: Strike's order-book API \(HTTP 200 in 132 ms\) is healthy/);
    const entry = ledger.list().find((e) => e.kind === 'venue-health')!;
    expect(entry).toMatchObject({ intent: VENUE_HEALTH_INTENT, status: 'healthy', venueRef: 'HTTP 200, 132 ms', saved: false, answers: [{ minerId: '6198', value: 'healthy', signalHash: '0xvenue' }] });
    expect(ledger.summary().checks.venueHealth).toMatchObject({ total: 1, healthy: 1 });
    const d = JSON.parse(deliverable(r, 'https://tradeargusio.xyz'));
    expect(d.venue).toMatchObject({ intent: VENUE_HEALTH_INTENT, status: 'healthy', checkedBy: 'MONEY OWED', miners: [{ minerId: '6198', signal: '0xvenue' }] });
  });

  it('says do_not_trade when the venue is down', async () => {
    const { m } = await setup(DOWN);
    const r = await m.riskCheck(req);
    expect(r.verdict).toBe('do_not_trade');
    expect(r.reasons.at(-1)).toMatch(/is down/);
  });

  it("refuses to start an order on a venue that is down (enforce), and goes ahead in record mode", async () => {
    const { m, ledger } = await setup(DOWN);
    await expect(m.create(params('0.001'), null)).rejects.toMatchObject({ status: 503, message: expect.stringMatching(/venue health check/) });
    expect(ledger.list().find((e) => e.kind === 'venue-health')).toMatchObject({ status: 'down', saved: true, decision: 'Order refused: the venue is down' });
    const rec = await setup(DOWN, 'record');
    const e = await rec.m.create(params('0.001'), null);
    expect(e.events.some((ev) => ev.text.includes('(record mode, going ahead)'))).toBe(true);
  });

  it("starts the order when the venue is degraded or the partner miner doesn't answer, and shows the check on the receipt", async () => {
    for (const health of [DEGRADED, 'error'] as const) {
      const { m } = await setup(health);
      const e = await m.create(params('0.001'), null);
      const view = executionView(e.toJSON() as unknown as ExecutionSnapshot, { exchange: 'strike', network: 'testnet', symbol: 'BTC-USD' }, m.metaOf(e.id)).telegraph!;
      expect(view.venue).toMatchObject({ status: health === 'error' ? 'unavailable' : 'degraded', checkedBy: { partner: 'MONEY OWED' } });
    }
  });
});
