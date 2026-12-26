import { describe, expect, it } from 'vitest';
import Fastify from 'fastify';
import pino from 'pino';
import { AsxPriceMiner, asxCode, registerAsxPriceMiner } from '../src/telegraph/asxPrice.js';

type Route = (url: string) => { status: number; body: unknown } | Error;

function fakeFetch(route: Route): typeof fetch {
  return (async (input: string | URL | Request) => {
    const r = route(String(input));
    if (r instanceof Error) throw r;
    return new Response(JSON.stringify(r.body), { status: r.status, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
}

const NOW = Date.parse('2026-12-26T03:00:00Z');
const asxHeader = { data: { displayName: 'BHP GROUP LIMITED', priceLast: 58.660000000000004, priceBid: 58.62, priceAsk: 58.8, priceChangePercent: 1.4703, securityType: 1 } };

describe('asxCode', () => {
  it('normalises the forms a question may use', () => {
    expect(asxCode('BHP')).toBe('BHP');
    expect(asxCode(' bhp ')).toBe('BHP');
    expect(asxCode('ASX:BHP')).toBe('BHP');
    expect(asxCode('asx: cba')).toBe('CBA');
    expect(asxCode('CSL.AX')).toBe('CSL');
    expect(asxCode('')).toBeNull();
    expect(asxCode('BHP Group Limited')).toBeNull();
    expect(asxCode(undefined)).toBeNull();
  });
});

describe('AsxPriceMiner', () => {
  it("answers the ASX's own last price in AUD", async () => {
    const m = new AsxPriceMiner({ now: () => NOW, fetchFn: fakeFetch((u) => (u.includes('/companies/BHP/header') ? { status: 200, body: asxHeader } : new Error('unexpected ' + u))) });
    const r = await m.quote('BHP.AX');
    expect(r.status).toBe(200);
    const b = r.body as Record<string, unknown>;
    expect(b.price_aud).toBe(58.66);
    expect(b.price_source).toBe('asx');
    expect(b.bid_aud).toBe(58.62);
    expect(b.ask_aud).toBe(58.8);
    expect(b.confidence).toBe(1);
    expect(b.as_of).toBe('2026-12-26T03:00:00.000Z');
    expect(b.answer).toContain('A$58.66');
  });

  it('falls back to Yahoo when the ASX quote is down, and says so', async () => {
    const m = new AsxPriceMiner({
      now: () => NOW,
      fetchFn: fakeFetch((u) =>
        u.includes('markitdigital')
          ? { status: 500, body: {} }
          : { status: 200, body: { chart: { result: [{ meta: { regularMarketPrice: 162.1, currency: 'AUD', longName: 'Commonwealth Bank of Australia' } }] } } },
      ),
    });
    const b = (await m.quote('CBA')).body as Record<string, unknown>;
    expect(b.price_aud).toBe(162.1);
    expect(b.price_source).toBe('yahoo');
    expect(b.confidence).toBe(0.9);
    expect(String(b.explanation)).toContain('HTTP 500');
  });

  it('refuses an unknown code and a malformed ticker, and reports both sources down', async () => {
    const unknown = new AsxPriceMiner({ fetchFn: fakeFetch(() => ({ status: 400, body: {} })) });
    expect((await unknown.quote('ZZZZ')).status).toBe(404);
    expect((await unknown.quote('BHP Group Limited')).status).toBe(400);
    const down = new AsxPriceMiner({ fetchFn: fakeFetch(() => new Error('network')) });
    const r = await down.quote('NAB');
    expect(r.status).toBe(503);
    expect((r.body as { error: string }).error).toContain('NAB');
  });

  it('does not take a non-AUD Yahoo quote', async () => {
    const m = new AsxPriceMiner({
      fetchFn: fakeFetch((u) => (u.includes('markitdigital') ? new Error('down') : { status: 200, body: { chart: { result: [{ meta: { regularMarketPrice: 40, currency: 'USD' } }] } } })),
    });
    expect((await m.quote('WBC')).status).toBe(503);
  });
});

describe('registerAsxPriceMiner', () => {
  it('needs no key, answers GET and POST, and serves the YAML', async () => {
    const app = Fastify();
    const miner = new AsxPriceMiner({ fetchFn: fakeFetch(() => ({ status: 200, body: asxHeader })) });
    registerAsxPriceMiner(app, miner, { yaml: 'version: "1"\n', logger: pino({ level: 'silent' }) });
    const get = await app.inject({ url: '/telegraph/miner/asx-price?ticker=BHP' });
    expect(get.statusCode).toBe(200);
    expect(get.json().price_aud).toBe(58.66);
    const post = await app.inject({ method: 'POST', url: '/telegraph/miner/asx-price', payload: { ticker: 'ASX:BHP' } });
    expect(post.json().ticker).toBe('BHP');
    expect((await app.inject({ url: '/telegraph/miner-asx-price.yaml' })).statusCode).toBe(200);
    expect((await app.inject({ url: '/telegraph/miner/asx-price/health' })).json()).toMatchObject({ intent: 'STOCK_PRICE_ASX_EQUITY', auth: 'none' });
  });
});
