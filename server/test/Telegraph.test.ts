import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import pino from 'pino';
import { Decimal } from 'decimal.js';
import { TelegraphPriceCheck, extractPrice, baseAsset, type TelegraphSettings } from '../src/telegraph/Telegraph.js';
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
  maxPaymentMicroUsdc: 20000,
  dailyLimitMicroUsdc: 1_000_000,
  timeoutMs: 5000,
  logFile: null,
  ...over,
});

const receiptHeader = Buffer.from(JSON.stringify({ receipt_hash: '0xreceipt', tx_hash: '0xtx', epoch_id: 0 })).toString('base64');

/** A Telegraph node that answers one paid ask with the given price. */
const node = (price: unknown, status = 200) =>
  vi.fn(async () =>
    new Response(JSON.stringify(status === 200 ? { result: { symbol: 'BTC', price_usd: price }, result_shape: 'intent', cost_usd: 0.01, miner_id: 7, miner_name: 'ranked-miner', signal_hash: '0xsignal' } : { error: 'no miner' }), {
      status,
      headers: status === 200 ? { 'content-type': 'application/json', 'x-telegraph-receipt': receiptHeader } : { 'content-type': 'application/json' },
    }),
  );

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

describe('TelegraphPriceCheck', () => {
  it('passes when the ranked price is close to the venue mid, keeping the receipt and provider', async () => {
    const fetch = node(100010);
    const pc = new TelegraphPriceCheck(settings(), log, { fetch, now: () => NOW });
    const c = await pc.check('BTC-USD', new Decimal('100000.5'));
    expect(c.status).toBe('pass');
    expect(c.deviationBps).toBe('0.95');
    expect(c).toMatchObject({ minerId: 7, minerName: 'ranked-miner', signalHash: '0xsignal', receiptHash: '0xreceipt', txHash: '0xtx', costUsd: 0.01 });
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://devnode.example/engine/v1/ask');
    expect(JSON.parse(init.body as string)).toMatchObject({ intent: 'CRYPTO_PRICE_USD', params: { symbol: 'BTC' } });
    expect(pc.spentToday).toBe(10000);
  });

  it('blocks when the venue is too far from the ranked price', async () => {
    const pc = new TelegraphPriceCheck(settings(), log, { fetch: node(101000), now: () => NOW });
    const c = await pc.check('BTC-USD', new Decimal('100000.5'));
    expect(c.status).toBe('blocked');
    expect(c.reason).toMatch(/bps from Telegraph's ranked price/);
  });

  it('reports unavailable on an error answer, and stops paying past the daily limit', async () => {
    const failing = new TelegraphPriceCheck(settings(), log, { fetch: node(0, 503), now: () => NOW });
    expect((await failing.check('BTC-USD', new Decimal(100000))).reason).toMatch(/503: no miner/);

    const fetch = node(100000);
    const capped = new TelegraphPriceCheck(settings({ dailyLimitMicroUsdc: 25000 }), log, { fetch, now: () => NOW });
    expect((await capped.check('BTC-USD', new Decimal(100000))).status).toBe('pass');
    const second = await capped.check('BTC-USD', new Decimal(100000));
    expect(second.status).toBe('unavailable');
    expect(second.reason).toMatch(/Daily Telegraph spending limit/);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('appends every check to the evidence log', async () => {
    const file = path.join(tmp(), 'telegraph', 'checks.jsonl');
    const pc = new TelegraphPriceCheck(settings({ logFile: file }), log, { fetch: node(100000), now: () => NOW });
    await pc.check('BTC-USD', new Decimal(100000));
    const lines = fs.readFileSync(file, 'utf8').trim().split('\n');
    expect(JSON.parse(lines[0]!)).toMatchObject({ status: 'pass', receiptHash: '0xreceipt' });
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
    expect(executionView(j, venue, meta).telegraph).toMatchObject({ intent: 'CRYPTO_PRICE_USD', status: 'pass', receiptHash: '0xreceipt', provider: { minerId: 7 } });
    expect(buildReceipt(j, venue, meta).telegraph?.telegraphPrice).toBe('100020');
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
