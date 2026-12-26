import { describe, expect, it } from 'vitest';
import Fastify from 'fastify';
import pino from 'pino';
import { MarketQuotes, currencyCode, registerMarketQuoteMiners, usTicker } from '../src/telegraph/marketQuotes.js';

type Route = (url: string) => { status: number; body: unknown } | Error;
const fakeFetch = (route: Route): typeof fetch =>
  (async (input: string | URL | Request) => {
    const r = route(String(input));
    if (r instanceof Error) throw r;
    return new Response(JSON.stringify(r.body), { status: r.status, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;

const chart = (meta: Record<string, unknown>) => ({ status: 200, body: { chart: { result: [{ meta }] } } });
const NOW = Date.parse('2026-12-26T12:00:00Z');
const live: Route = (u) => {
  if (u.includes('/chart/AAPL')) return chart({ regularMarketPrice: 255.123456, currency: 'USD', longName: 'Apple Inc.', fullExchangeName: 'NasdaqGS', regularMarketTime: 1798135201 });
  if (u.includes('/chart/BRK-B')) return chart({ regularMarketPrice: 480, currency: 'USD' });
  if (u.includes('/chart/BHP.AX')) return chart({ regularMarketPrice: 58, currency: 'AUD' });
  if (u.includes('/chart/EUR%3DX')) return chart({ regularMarketPrice: 0.9342, currency: 'EUR' });
  if (u.includes('/chart/GBP%3DX')) return chart({ regularMarketPrice: 0.7861, currency: 'GBP' });
  if (u.includes('/chart/JPY%3DX')) return chart({ regularMarketPrice: 156.42, currency: 'JPY' });
  if (u.includes('/chart/SEK%3DX')) return chart({ regularMarketPrice: 10.8123, currency: 'SEK' });
  if (u.includes('/chart/')) return { status: 404, body: { chart: { result: null, error: { code: 'Not Found' } } } };
  return new Error('unexpected ' + u);
};

describe('input parsing', () => {
  it('normalises tickers and currency codes', () => {
    expect(usTicker(' aapl ')).toBe('AAPL');
    expect(usTicker('NASDAQ:NVDA')).toBe('NVDA');
    expect(usTicker('BRK.B')).toBe('BRK-B');
    expect(usTicker('Apple Inc')).toBeNull();
    expect(currencyCode(' eur ')).toBe('EUR');
    expect(currencyCode('euro')).toBeNull();
  });
});

describe('MarketQuotes', () => {
  const q = () => new MarketQuotes({ now: () => NOW, fetchFn: fakeFetch(live) });

  it('answers a US share price and refuses unknown or non-USD tickers', async () => {
    const r = await q().usPrice('AAPL');
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ ticker: 'AAPL', price_usd: 255.1235, exchange: 'NasdaqGS', confidence: 1 });
    expect((await q().usPrice('BRK.B')).body).toMatchObject({ ticker: 'BRK-B', price_usd: 480 });
    expect((await q().usPrice('ZZZQX')).status).toBe(404);
    expect((await q().usPrice('BHP.AX')).status).toBe(404);
  });

  it('gives FX rates per US dollar with the inverse', async () => {
    const r = await q().fxRate('eur');
    expect(r.body).toMatchObject({ currency: 'EUR', rate: 0.9342, source: 'yahoo', confidence: 1 });
    expect((r.body as { inverse: number }).inverse).toBeCloseTo(1 / 0.9342, 4);
    expect((await q().fxRate('USD')).status).toBe(400);
  });

  it('converts 100 USD into EUR, GBP and JPY, and crosses non-USD pairs through USD', async () => {
    expect((await q().convert('USD', 'EUR', 100)).body).toMatchObject({ converted_amount: 93.42 });
    expect((await q().convert('USD', 'GBP', undefined)).body).toMatchObject({ amount: 100, converted_amount: 78.61 });
    expect((await q().convert('usd', 'jpy', '100')).body).toMatchObject({ converted_amount: 15642 });
    const cross = (await q().convert('EUR', 'GBP', 100)).body as { converted_amount: number; explanation: string };
    expect(cross.converted_amount).toBeCloseTo((100 * 0.7861) / 0.9342, 2);
    expect(cross.explanation).toContain('crossed through USD');
    expect((await q().convert('USD', 'EUR', -5)).status).toBe(400);
  });

  it('falls back to open.er-api.com when Yahoo is down, and refuses unknown codes', async () => {
    const m = new MarketQuotes({
      fetchFn: fakeFetch((u) => (u.includes('er-api') ? { status: 200, body: { result: 'success', rates: { USD: 1, EUR: 0.935, CAD: 1.37 } } } : new Error('yahoo down'))),
    });
    expect((await m.fxRate('CAD')).body).toMatchObject({ rate: 1.37, source: 'er-api', confidence: 0.9 });
    expect((await m.fxRate('XYZ')).status).toBe(404);
    const dead = new MarketQuotes({ fetchFn: fakeFetch(() => new Error('down')) });
    expect((await dead.fxRate('SEK')).status).toBe(503);
    expect((await dead.usPrice('MSFT')).status).toBe(503);
  });
});

describe('registerMarketQuoteMiners', () => {
  it('serves the three endpoints without a key, and the YAMLs', async () => {
    const app = Fastify();
    registerMarketQuoteMiners(app, new MarketQuotes({ fetchFn: fakeFetch(live) }), { yamls: { 'miner-fx-eur.yaml': 'version: "1"\n' }, logger: pino({ level: 'silent' }) });
    expect((await app.inject({ url: '/telegraph/miner/us-stock-price?ticker=AAPL' })).json().price_usd).toBe(255.1235);
    expect((await app.inject({ url: '/telegraph/miner/fx-rate?currency=SEK' })).json().rate).toBe(10.8123);
    expect((await app.inject({ url: '/telegraph/miner/convert?from_currency=USD&to_currency=EUR&amount=100' })).json().converted_amount).toBe(93.42);
    expect((await app.inject({ method: 'POST', url: '/telegraph/miner/fx-rate', payload: { currency: 'EUR' } })).json().rate).toBe(0.9342);
    expect((await app.inject({ url: '/telegraph/miner-fx-eur.yaml' })).statusCode).toBe(200);
    expect((await app.inject({ url: '/telegraph/miner-fx-cad.yaml' })).statusCode).toBe(404);
  });
});
