import Fastify from 'fastify';
import { pino } from 'pino';
import { describe, expect, it } from 'vitest';
import { AsxFinancialMiner, registerAsxFinancialMiner } from '../src/telegraph/asxFinancial.js';

const NOW = Date.parse('2026-12-22T00:00:00Z');
const DAY = 86_400;
// 25 trading days of closes ending 2026-12-21 (Sydney), at 05:00 UTC = 16:00 AEDT.
const T0 = Date.parse('2026-11-17T05:00:00Z') / 1000;
const ts = Array.from({ length: 25 }, (_, i) => T0 + i * DAY);

const chart = (closes: (number | null)[], meta: Record<string, unknown> = {}) => ({
  chart: { result: [{ meta, timestamp: ts.slice(-closes.length), indicators: { quote: [{ close: closes }] } }] },
});

// WOW falls 10% over the last 5 days while the index is flat.
const wowCloses = [...Array.from({ length: 19 }, () => 40), 40, 39, 38, 37, 36.5, 36];
const idxCloses = Array.from({ length: 25 }, () => 8800);

function fakeFetch(routes: Record<string, { status?: number; body: unknown }>, calls: string[] = []) {
  return async (url: string) => {
    calls.push(url);
    const key = Object.keys(routes)
      .filter((k) => url.toLowerCase().includes(k.toLowerCase()))
      .sort((a, b) => b.length - a.length)[0];
    if (!key) return new Response(JSON.stringify({ error: 'nope' }), { status: 404 });
    const r = routes[key]!;
    return new Response(JSON.stringify(r.body), { status: r.status ?? 200 });
  };
}

const ASX = {
  '/companies/WOW/header': { body: { data: { symbol: 'WOW', displayName: 'WOOLWORTHS GROUP LIMITED', securityType: 1, priceLast: 36, marketCap: 44_000_000_000, volume: 2_000_000 } } },
  '/companies/WES/header': { body: { data: { symbol: 'WES', displayName: 'WESFARMERS LIMITED', securityType: 1, priceLast: 74, marketCap: 84_000_000_000, volume: 900_000 } } },
  '/companies/ZZZ/header': { status: 400, body: { error: { code: 400, message: 'Bad Request: Symbol not found' } } },
  '/companies/WOW/announcements': {
    body: {
      data: {
        items: [
          { date: '2026-12-16T09:00:00.000Z', headline: 'Further update on criminal cyber incidents', announcementType: 'COMPANY ADMINISTRATION', isPriceSensitive: false },
          { date: '2026-12-10T09:00:00.000Z', headline: 'Appendix 3Y - Director', announcementType: 'SECURITY HOLDER DETAILS', isPriceSensitive: false },
          { date: '2026-11-01T09:00:00.000Z', headline: 'Q1 sales results', announcementType: 'PERIODIC REPORTS', isPriceSensitive: true },
          { date: '2026-06-01T09:00:00.000Z', headline: 'Old cyber incident', announcementType: 'X', isPriceSensitive: true },
        ],
      },
    },
  },
  '/companies/WES/announcements': { body: { data: { items: [] } } },
  'search/predictive?searchText=woolworths': { body: { data: { items: [{ symbol: 'WOW', displayName: 'WOOLWORTHS GROUP LIMITED', issueType: 'CS', securityType: 1 }] } } },
  'search/predictive?searchText=': { body: { data: {} } },
  '/AUDUSD=X': { body: { chart: { result: [{ meta: { regularMarketPrice: 0.65 } }] } } },
  '/WOW.AX?': { body: chart(wowCloses) },
  '/WES.AX?': { body: chart(idxCloses.map(() => 74)) },
  '/%5EAXJO?': { body: chart(idxCloses) },
  'coingecko.com/api/v3/coins/markets': { body: [] },
  'coinpaprika.com/v1/tickers': { body: [] },
};

const miner = (routes: Record<string, { status?: number; body: unknown }> = ASX, calls?: string[]) =>
  new AsxFinancialMiner({ fetch: fakeFetch(routes, calls) as never, now: () => NOW, retryMs: 0 });

describe('AsxFinancialMiner: ASX companies', () => {
  it('answers market cap and volume in US dollars from ASX data', async () => {
    const r = await miner().quote('Woolworths Group');
    expect(r.status).toBe(200);
    const b = r.body as Record<string, any>;
    expect(b.kind).toBe('asx');
    expect(b.ticker).toBe('WOW');
    expect(b.market_cap_usd).toBe(28_600_000_000); // 44B AUD x 0.65
    expect(b.volume_24h_usd).toBe(46_800_000); // 2M shares x A$36 x 0.65
    expect(b.confidence).toBe(1);
    expect(b.metrics).toContain('do not show what caused them');
  });

  it('compares the share price with the ASX 200 over the same days and finds the largest fall', async () => {
    const b = (await miner().quote('WOW.AX')).body as Record<string, any>;
    const five = b.moves.find((m: any) => m.days === 5);
    expect(five.stock_pct).toBe(-10);
    expect(five.asx200_pct).toBe(0);
    expect(five.relative_pct).toBe(-10);
    expect(b.largest_daily_fall.pct).toBe(-2.63); // 38 -> 37
  });

  it('keeps price-sensitive and cyber-related announcements from the last 90 days only', async () => {
    const b = (await miner().quote('ASX: WOW')).body as Record<string, any>;
    expect(b.announcements.map((a: any) => a.headline)).toEqual(['Further update on criminal cyber incidents', 'Q1 sales results']);
  });

  it('maps an unlisted brand to its listed owner and says so', async () => {
    const b = (await miner().quote('Bunnings')).body as Record<string, any>;
    expect(b.ticker).toBe('WES');
    expect(b.parent_of).toBe('Bunnings');
    expect(b.metrics).toMatch(/not listed itself/);
  });

  it('still answers the graded figures when price history is down, with lower confidence', async () => {
    const routes = { ...ASX, '/WOW.AX?': { status: 404, body: {} } };
    const b = (await miner(routes).quote('WOW')).body as Record<string, any>;
    expect(b.market_cap_usd).toBe(28_600_000_000);
    expect(b.confidence).toBe(0.9);
  });

  it('refuses when the AUD/USD rate is unavailable rather than guessing', async () => {
    const routes = { ...ASX, '/AUDUSD=X': { status: 500, body: {} } };
    const r = await miner(routes).quote('WOW');
    expect(r.status).toBe(503);
  });

  it('rejects empty and over-long input', async () => {
    expect((await miner().quote('')).status).toBe(400);
    expect((await miner().quote('x'.repeat(121))).status).toBe(400);
  });

  it('caches answers for a minute', async () => {
    const calls: string[] = [];
    const m = miner(ASX, calls);
    await m.quote('WOW');
    const n = calls.length;
    await m.quote('wow');
    expect(calls.length).toBe(n);
  });
});

describe('AsxFinancialMiner: assets off the ASX', () => {
  it('answers a major token from CoinGecko', async () => {
    const routes = {
      ...ASX,
      'coingecko.com/api/v3/coins/markets': {
        body: [
          { id: 'ethereum', symbol: 'eth', name: 'Ethereum', market_cap_rank: 2, market_cap: 180e9, total_volume: 8e9, current_price: 1467, price_change_percentage_24h_in_currency: -1.6 },
          { id: 'ethereum-classic', symbol: 'etc', name: 'Ethereum Classic', market_cap_rank: 71, market_cap: 2e9, total_volume: 1e8, current_price: 13 },
        ],
      },
    };
    const b = (await miner(routes).quote('ETH')).body as Record<string, any>;
    expect(b.kind).toBe('crypto');
    expect(b.market_cap_usd).toBe(180e9);
    expect(b.confidence).toBe(0.8);
  });

  it('answers a share listed elsewhere from Yahoo, price x reported shares, converted to USD', async () => {
    const routes = {
      ...ASX,
      'search/predictive?searchText=hsbc': { body: { data: {} } },
      'finance/search?q=HSBC': { body: { quotes: [{ symbol: '0005.HK', quoteType: 'EQUITY', longname: 'HSBC Holdings plc', exchDisp: 'Hong Kong' }] } },
      '/0005.HK?': { body: chart([100, 100], { currency: 'HKD', regularMarketPrice: 100, regularMarketVolume: 1000 }) },
      'timeseries/0005.HK': {
        body: {
          timeseries: {
            result: [
              { quarterlyOrdinarySharesNumber: [{ asOfDate: '2026-09-30', reportedValue: { raw: 1e9 } }] },
              { annualTotalRevenue: [{ asOfDate: '2024-12-31', reportedValue: { raw: 400e9 } }, { asOfDate: '2025-12-31', reportedValue: { raw: 440e9 } }] },
              { annualNetIncome: [{ asOfDate: '2025-12-31', reportedValue: { raw: -5e9 } }] },
            ],
          },
        },
      },
      '/HKDUSD=X': { body: { chart: { result: [{ meta: { regularMarketPrice: 0.128 } }] } } },
    };
    const b = (await miner(routes).quote('HSBC Holdings')).body as Record<string, any>;
    expect(b.kind).toBe('equity');
    expect(b.market_cap_usd).toBe(12_800_000_000);
    expect(b.metrics).toContain('0005.HK');
    // The judge wants ratios, revenue and growth in metrics, not only prices.
    expect(b.metrics).toContain('revenue HKD 440.00B (year to 2025-12-31, +10.00% on the year before)');
    expect(b.metrics).toContain('net income HKD -5.00B');
  });

  it('does not answer with a company whose name does not match', async () => {
    const routes = {
      ...ASX,
      'finance/search?q=Acme': { body: { quotes: [{ symbol: '9999.KQ', quoteType: 'EQUITY', longname: 'Totally Different Co', exchDisp: 'KOSDAQ' }] } },
    };
    const r = await miner(routes).quote('Acme Rockets');
    expect(r.status).toBe(404);
  });

  it('an explicit ASX code never falls back elsewhere', async () => {
    const r = await miner().quote('ZZZ.AX');
    expect(r.status).toBe(404);
  });
});

describe('AsxFinancialMiner: labelled and ambiguous input', () => {
  const yahooApple = {
    'v1/finance/search?q=AAPL': {
      body: { quotes: [
        { symbol: 'AAPY.AS', quoteType: 'EQUITY', longname: 'Apple (AAPL) Tracker ETP', exchDisp: 'Amsterdam' },
        { symbol: 'AAPL', quoteType: 'EQUITY', longname: 'Apple Inc.', exchDisp: 'NASDAQ' },
      ] },
    },
    '/AAPL?': { body: { chart: { result: [{ meta: { currency: 'USD', regularMarketPrice: 200, regularMarketVolume: 1_000_000, longName: 'Apple Inc.' }, timestamp: [], indicators: { quote: [{ close: [] }] } }] } } },
    'timeseries/AAPL?': { body: { timeseries: { result: [{ quarterlyOrdinarySharesNumber: [{ asOfDate: '2026-09-30', reportedValue: { raw: 15e9 } }] }] } } },
    'timeseries/AAPY.AS?': { body: { timeseries: { result: [] } } },
    '/AAPY.AS?': { body: { chart: { result: [{ meta: { currency: 'EUR', regularMarketPrice: 5 } }] } } },
    '/companies/AAPL/header': { status: 400, body: {} },
  };

  it('reads "Name (TICKER)" by the ticker and prefers the exact listing over a tracker', async () => {
    const r = await miner({ ...ASX, ...yahooApple }).quote('Apple (AAPL)');
    expect(r.status).toBe(200);
    const b = r.body as Record<string, any>;
    expect(b.ticker).toBe('AAPL');
    expect(b.market_cap_usd).toBe(3_000_000_000_000);
    expect(b.asset_query).toBe('Apple (AAPL)');
  });

  it('does not take an ASX company that only shares a prefix with the code asked', async () => {
    const routes = {
      ...ASX,
      '/companies/META/header': { status: 400, body: {} },
      'search/predictive?searchText=META': { body: { data: { items: [{ symbol: 'MBK', displayName: 'METAL BANK LIMITED', issueType: 'CS', securityType: 1 }] } } },
    };
    const r = await miner(routes).quote('META');
    expect(r.status).toBe(404);
  });

  it('answers crypto from CoinPaprika when CoinGecko is rate-limited', async () => {
    const routes = {
      ...ASX,
      'coingecko.com/api/v3/coins/markets': { status: 429, body: {} },
      'coinpaprika.com/v1/tickers': { body: [{ id: 'sol-solana', symbol: 'SOL', name: 'Solana', rank: 6, last_updated: '2026-12-23T00:00:00Z', quotes: { USD: { price: 120, market_cap: 60e9, volume_24h: 3e9, percent_change_24h: 1.5 } } }] },
    };
    const b = (await miner(routes).quote('Solana')).body as Record<string, any>;
    expect(b.kind).toBe('crypto');
    expect(b.market_cap_usd).toBe(60e9);
    expect(b.sources[0].name).toBe('CoinPaprika');
  });
});

describe('registerAsxFinancialMiner', () => {
  it('answers without a key when none is set (the live setup)', async () => {
    const app = Fastify();
    registerAsxFinancialMiner(app, miner(), { apiKey: null, yaml: null, logger: pino({ level: 'silent' }) });
    const r = await app.inject({ url: '/telegraph/miner/asx-financial?asset=WOW' });
    expect(r.statusCode).toBe(200);
    expect((await app.inject({ url: '/telegraph/miner/asx-financial/health' })).json().auth).toBe('none');
  });

  it('requires the API key when one is set, and serves the YAML', async () => {
    const app = Fastify();
    registerAsxFinancialMiner(app, miner(), { apiKey: 'k', yaml: 'version: "1"\n', logger: pino({ level: 'silent' }) });
    const url = '/telegraph/miner/asx-financial?asset=WOW';
    expect((await app.inject({ url })).statusCode).toBe(401);
    expect((await app.inject({ url, headers: { 'x-api-key': 'wrong' } })).statusCode).toBe(401);
    const ok = await app.inject({ url, headers: { 'x-api-key': 'k' } });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().ticker).toBe('WOW');
    expect((await app.inject({ url: '/telegraph/miner-asx.yaml' })).statusCode).toBe(200);
    expect((await app.inject({ url: '/telegraph/miner/asx-financial/health' })).json().intent).toBe('FINANCIAL_DATA_GENERAL');
  });
});
