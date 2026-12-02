import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import pino from 'pino';
import Fastify from 'fastify';
import { Decimal } from 'decimal.js';
import { MinerStats, StrikePriceMiner, answerFromTop, normalizeSymbol, registerMiner, type BookTop, type MinerAnswer } from '../src/telegraph/miner.js';
import { FileDocStore } from '../src/db/DocStore.js';
import { loadConfig } from '../src/config.js';

const NOW = Date.UTC(2026, 10, 30, 15);
const log = pino({ level: 'silent' });
const d = (v: string) => new Decimal(v);
const top = (over: Partial<BookTop> = {}): BookTop => ({ bestBid: d('59148'), bestAsk: d('59149'), at: NOW, source: 'live-l3', inSequence: true, ...over });
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

describe('normalizeSymbol', () => {
  it('accepts the scored assets in common spellings and refuses the rest', () => {
    expect(['btc', 'BTC-USD', 'BTC/USDT', 'bitcoin', ' eth ', 'Solana', 'xrp', 'BNB'].map(normalizeSymbol)).toEqual(['BTC', 'BTC', 'BTC', 'BTC', 'ETH', 'SOL', 'XRP', 'BNB']);
    expect([undefined, '', 'DOGE', 'AAPL', 42].map(normalizeSymbol)).toEqual([null, null, null, null, null]);
  });
});

describe('answerFromTop', () => {
  it('reports the mid, the spread and full confidence for a live, in-sequence book', () => {
    const a = answerFromTop('BTC', top(), NOW);
    expect(a).toMatchObject({ ok: true, body: { price_usd: 59148.5, best_bid: 59148, best_ask: 59149, spread_bps: 0.17, confidence: 1, venue: 'strike', network: 'mainnet', pair: 'BTC-USD' } });
    if (a.ok) expect(a.body.explanation).toMatch(/mid of the best bid \$59148 and best ask \$59149 on Strike Finance's BTC-USD perpetual/);
  });

  it('keeps the precision of small prices', () => {
    const a = answerFromTop('XRP', top({ bestBid: d('0.9331'), bestAsk: d('0.9332'), source: 'snapshot' }), NOW);
    expect(a).toMatchObject({ ok: true, body: { price_usd: 0.93315, confidence: 0.95 } });
  });

  it('lowers confidence for a wide, old or resyncing book', () => {
    const conf = (o: Partial<BookTop>) => {
      const a = answerFromTop('BTC', top(o), NOW);
      return a.ok ? a.body.confidence : null;
    };
    expect(conf({ bestAsk: d('59300') })).toBe(0.7);
    expect(conf({ at: NOW - 30_000 })).toBe(0.8);
    expect(conf({ inSequence: false })).toBe(0.6);
  });

  it('refuses a one-sided, crossed or stale book instead of guessing', () => {
    expect(answerFromTop('BTC', top({ bestBid: null }), NOW)).toMatchObject({ ok: false, status: 503, error: expect.stringMatching(/one-sided/) });
    expect(answerFromTop('BTC', top({ bestAsk: d('59000') }), NOW)).toMatchObject({ ok: false, status: 503, error: expect.stringMatching(/crossed/) });
    expect(answerFromTop('BTC', top({ at: NOW - 200_000 }), NOW)).toMatchObject({ ok: false, status: 503, error: expect.stringMatching(/old/) });
  });
});

describe('StrikePriceMiner', () => {
  const snap = vi.fn(async (url: string) => {
    const sym = new URL(url).searchParams.get('symbol');
    if (sym === 'ETH-USD') return json({ timestamp: NOW, bids: [{ price: '1641.7' }], asks: [{ price: '1641.8' }] });
    if (sym === 'BTC-USD') return json({ timestamp: NOW, bids: [{ price: '59000' }], asks: [{ price: '59002' }] });
    return json({ error: 'nope' }, 500);
  });
  const live = { symbol: 'BTC', bestBid: () => d('59148'), bestAsk: () => d('59149'), isLive: () => true };

  it('prices BTC from the live book and the others from a cached snapshot', async () => {
    snap.mockClear();
    const m = new StrikePriceMiner({ restUrl: 'https://strike.example', liveBook: live, fetch: snap, now: () => NOW });
    expect((await m.quote('BTC')).body).toMatchObject({ price_usd: 59148.5, source: 'live-l3' });
    expect(snap).not.toHaveBeenCalled();
    expect((await m.quote('eth')).body).toMatchObject({ price_usd: 1641.75, source: 'snapshot', symbol: 'ETH' });
    await m.quote('ETH');
    expect(snap).toHaveBeenCalledTimes(1);
    expect(snap.mock.calls[0]![0]).toBe('https://strike.example/v2/l3/snapshot?symbol=ETH-USD');
  });

  it('falls back to the snapshot while the live book resyncs, and on a testnet deployment', async () => {
    const m = new StrikePriceMiner({ restUrl: 'https://strike.example', liveBook: { ...live, isLive: () => false }, fetch: snap, now: () => NOW });
    expect((await m.quote('BTC')).body).toMatchObject({ price_usd: 59001, source: 'snapshot' });
    const t = new StrikePriceMiner({ restUrl: 'https://strike.example', liveBook: null, fetch: snap, now: () => NOW });
    expect((await t.quote('BTC')).body).toMatchObject({ source: 'snapshot' });
  });

  it('refuses an unsupported symbol with 400 and reports Strike being down with 503', async () => {
    const m = new StrikePriceMiner({ restUrl: 'https://strike.example', fetch: snap, now: () => NOW });
    expect(await m.quote('DOGE')).toMatchObject({ status: 400, body: { error: expect.stringMatching(/BTC, ETH, SOL, XRP, BNB/) } });
    expect(await m.quote('SOL')).toMatchObject({ status: 503, body: { error: expect.stringMatching(/Strike answered 500/) } });
  });
});

describe('miner endpoint', () => {
  async function app(apiKey: string | null, stats?: MinerStats) {
    const f = Fastify();
    const miner = new StrikePriceMiner({ restUrl: 'https://strike.example', liveBook: { symbol: 'BTC', bestBid: () => d('59148'), bestAsk: () => d('59149'), isLive: () => true }, now: () => NOW });
    registerMiner(f, miner, { apiKey, yaml: 'version: "1"\n', stats, logger: log, ratePerSec: 2, now: () => NOW });
    return f;
  }

  it('requires the X-API-Key Telegraph installs, and answers with the price', async () => {
    const f = await app('secret-key');
    expect((await f.inject('/telegraph/miner/price?symbol=BTC')).statusCode).toBe(401);
    expect((await f.inject({ url: '/telegraph/miner/price?symbol=BTC', headers: { 'x-api-key': 'wrong-key!' } })).statusCode).toBe(401);
    const ok = await f.inject({ url: '/telegraph/miner/price?symbol=BTC', headers: { 'x-api-key': 'secret-key' } });
    expect(ok.statusCode).toBe(200);
    expect(ok.json<MinerAnswer>()).toMatchObject({ price_usd: 59148.5, confidence: 1, explanation: expect.any(String) });
    expect(ok.body).not.toMatch(/secret-key/);
  });

  it('rate-limits a caller and serves the YAML and a health check', async () => {
    const f = await app(null);
    const codes = [];
    for (let i = 0; i < 6; i++) codes.push((await f.inject('/telegraph/miner/price?symbol=BTC')).statusCode);
    expect(codes.slice(0, 4)).toEqual([200, 200, 200, 200]);
    expect(codes.at(-1)).toBe(429);
    const y = await f.inject('/telegraph/miner.yaml');
    expect(y.headers['content-type']).toMatch(/yaml/);
    expect((await f.inject('/telegraph/miner/health')).json()).toMatchObject({ ok: true, intent: 'CRYPTO_PRICE_USD' });
  });

  it('counts served requests and keeps the count across a restart', async () => {
    const db = new FileDocStore(fs.mkdtempSync(path.join(os.tmpdir(), 'argus-miner-')));
    const stats = new MinerStats(db, 'telegraph-miner', log);
    await stats.init();
    const f = await app(null, stats);
    await f.inject('/telegraph/miner/price?symbol=BTC');
    await f.inject('/telegraph/miner/price?symbol=DOGE');
    expect(stats.snapshot()).toMatchObject({ servedRequests: 1, failedRequests: 1, bySymbol: { BTC: 1 } });
    const again = new MinerStats(db, 'telegraph-miner', log);
    await again.init();
    expect(again.snapshot().servedRequests).toBe(1);
  });
});

describe('telegraph/miner.yaml', () => {
  const yaml = fs.readFileSync(path.resolve(__dirname, '../../telegraph/miner.yaml'), 'utf8');

  it('declares the intent, the endpoint, header auth and the output path the endpoint returns', () => {
    expect(yaml).toMatch(/^version: "1"$/m);
    expect(yaml).toMatch(/^kind: miner$/m);
    expect(yaml).toMatch(/^slug: argus-strike-price$/m);
    expect(yaml).toMatch(/^ {2}type: header\n {2}header_name: X-API-Key$/m);
    expect(yaml).toMatch(/external_path: \/telegraph\/miner\/price/);
    expect(yaml).toMatch(/intents: \[CRYPTO_PRICE_USD\]/);
    expect(yaml).toMatch(/price_usd:\n {8}path: price_usd/);
    expect(yaml).toMatch(/supported_intents:\n {4}- CRYPTO_PRICE_USD/);
    // the key is installed on Telegraph after registration, never written in the YAML
    expect(yaml).not.toMatch(/api_key|secret|TELEGRAPH_MINER_API_KEY/i);
  });

  it('excludes its own miner by registration id (the node retired YAML ids on 2 Dec)', () => {
    // The YAML keeps its original id: its hash is registered on-chain. The node now addresses miners by registration id.
    expect(/^id: (\d+)$/m.exec(yaml)![1]).toBe('7311042');
    expect(loadConfig({}).telegraph.selfMinerId).toBe('6262');
  });
});
