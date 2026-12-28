import { describe, expect, it } from 'vitest';
import { PublicRecords, abstractText, parsePeriod, stormRisk } from '../src/telegraph/publicRecords.js';

const NOW = Date.parse('2026-12-27T12:00:00Z');
const fake = (h: (url: string) => unknown) =>
  (async (url: string | URL) => {
    const out = h(String(url));
    if (out === undefined) return new Response('{}', { status: 500 });
    if (typeof out === 'object' && out && 'raw' in (out as object)) {
      const o = out as { status: number; raw: string };
      return new Response(o.raw, { status: o.status });
    }
    return new Response(JSON.stringify(out), { status: 200 });
  }) as unknown as typeof fetch;
const pr = (h: (url: string) => unknown) => new PublicRecords({ fetchFn: fake(h), now: () => NOW });
const geo = { results: [{ name: 'London', latitude: 51.5, longitude: -0.12, country: 'United Kingdom' }] };

describe('helpers', () => {
  it('reads periods', () => {
    expect(parsePeriod('last 12 months', NOW)).toMatchObject({ from: '2025-12-27', to: '2026-12-27' });
    expect(parsePeriod('past 30 days', NOW)).toMatchObject({ from: '2026-11-27' });
    expect(parsePeriod('2025', NOW)).toMatchObject({ from: '2025-01-01', to: '2025-12-31' });
    expect(parsePeriod('Q1 2026', NOW)).toMatchObject({ from: '2026-01-01', to: '2026-03-31' });
    expect(parsePeriod('2025-02-01 to 2025-03-01', NOW)).toMatchObject({ from: '2025-02-01', to: '2025-03-01' });
    expect(parsePeriod('YTD', NOW)).toMatchObject({ from: '2026-01-01' });
    expect(parsePeriod('whenever', NOW)).toBeNull();
  });
  it('reads written-out dates', () => {
    expect(parsePeriod('between 1 July 2023 and 31 December 2023', NOW)).toMatchObject({ from: '2023-07-01', to: '2023-12-31' });
    expect(parsePeriod('from July 1, 2023 to December 31, 2023', NOW)).toMatchObject({ from: '2023-07-01', to: '2023-12-31' });
    expect(parsePeriod('period ending 24 December 2026', NOW)).toMatchObject({ from: '2026-09-25', to: '2026-12-24' });
    expect(parsePeriod('quarter ended September 30, 2026', NOW)).toMatchObject({ from: '2026-07-01', to: '2026-09-30' });
    expect(parsePeriod('fiscal year ending 2026-06-30', NOW)).toMatchObject({ from: '2025-07-01', to: '2026-06-30' });
    expect(parsePeriod('since 1 March 2026', NOW)).toMatchObject({ from: '2026-03-01', to: '2026-12-27' });
  });
  it('grades storm risk', () => {
    expect(stormRisk(20, 0, 0)).toEqual({ score: 0, level: 'low' });
    expect(stormRisk(86.4, 5.5, 0).level).toBe('moderate');
    expect(stormRisk(130, 120, 6)).toEqual({ score: 1, level: 'severe' });
  });
  it('rebuilds an abstract', () => {
    expect(abstractText({ world: [1], hello: [0] })).toBe('hello world');
  });
});

describe('weather history', () => {
  it('answers a past day from the archive', async () => {
    const r = await pr((u) => (u.includes('geocoding') ? geo : u.includes('archive-api') ? { daily: { time: ['2026-12-01'], temperature_2m_max: [8.3], temperature_2m_min: [5.1], precipitation_sum: [0.4], weather_code: [53] } } : undefined)).weatherHistory({ location: 'London', date: '2026-12-01' });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ temp_max_c: 8.3, temp_min_c: 5.1, precipitation_mm: 0.4, condition: 'drizzle' });
    expect(String(r.body.answer)).toContain('8.3 °C');
  });
  it('uses the forecast API for the last few days, and refuses the future', async () => {
    let used = '';
    await pr((u) => (u.includes('geocoding') ? geo : ((used = u), { daily: { temperature_2m_max: [9], temperature_2m_min: [4], precipitation_sum: [0], weather_code: [0] } }))).weatherHistory({ location: 'London', date: '2026-12-25' });
    expect(used).toContain('api.open-meteo.com/v1/forecast');
    expect((await pr(() => geo).weatherHistory({ location: 'London', date: '2026-12-30' })).status).toBe(400);
    expect((await pr(() => geo).weatherHistory({ location: 'London', date: 'yesterday' })).status).toBe(400);
  });
});

describe('storm risk', () => {
  it('sums the window', async () => {
    const r = await pr((u) => (u.includes('geocoding') ? geo : { hourly: { time: ['a', 'b', 'c'], wind_gusts_10m: [40, 95, 70], precipitation: [2, 10, 3], weather_code: [61, 95, 3] } })).stormRisk({ location: 'London', window_hours: 3 });
    expect(r.body).toMatchObject({ peak_gust_kmh: 95, precipitation_mm: 15, thunderstorm_hours: 1, risk_level: 'high' });
  });
});

describe('SEC filings', () => {
  const tickers = { 0: { cik_str: 1318605, ticker: 'TSLA', title: 'Tesla, Inc.' } };
  const subs = { filings: { recent: { form: ['8-K', '4', '10-Q', '10-K'], filingDate: ['2026-12-01', '2026-06-01', '2025-11-01', '2024-01-01'], accessionNumber: ['0001-26-1', '0001-26-2', '0001-25-3', '0001-24-4'], primaryDocument: ['a.htm', 'b.xml', 'c.htm', 'd.htm'], primaryDocDescription: ['8-K', '', '10-Q', '10-K'] } } };
  it('takes a CIK or bracketed ticker over the name', async () => {
    const h = (u: string) => (u.includes('company_tickers') ? tickers : u.includes('CIK0001318605') ? subs : undefined);
    const a = await pr(h).secFilings({ entity: 'Tesla Motors (TSLA, CIK 0001318605)', period: 'last 12 months' });
    expect(a.body).toMatchObject({ cik: 1318605 });
    const b = await pr(h).secFilings({ entity: 'Something (TSLA)', period: 'last 12 months' });
    expect(b.body).toMatchObject({ cik: 1318605 });
  });
  it('reads a bare date as the period of report', async () => {
    const withReport = { filings: { recent: { ...subs.filings.recent, reportDate: ['2026-11-28', '2026-05-30', '2025-09-30', '2023-12-31'] } } };
    const h = (u: string) => (u.includes('company_tickers') ? tickers : u.includes('CIK0001318605') ? withReport : undefined);
    const r = await pr(h).secFilings({ entity: 'Tesla', period: '2025-09-30' });
    expect(r.body).toMatchObject({ filing_count: 1, period: 'period of report 2025-09-30' });
    expect(String(r.body.answer)).toContain('1 SEC filing for the period of report');
    const n = await pr(h).secFilings({ entity: 'Tesla', period: 'newest' });
    expect(String(n.body.period)).not.toContain('2025-12');
  });
  it('finds a registrant with no ticker through EDGAR names', async () => {
    const r = await pr((u) => (u.includes('company_tickers') ? tickers : u.includes('keysTyped') ? { hits: { hits: [{ _id: '1993004', _source: { entity: 'NorthWestern Energy Group, Inc.' } }] } } : u.includes('CIK0001993004') ? subs : undefined)).secFilings({ entity: 'NorthWestern Energy Group, Inc', period: 'last 12 months' });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ cik: 1993004 });
  });
  it('counts a company\'s filings in the period', async () => {
    const r = await pr((u) => (u.includes('company_tickers') ? tickers : u.includes('CIK0001318605') ? subs : undefined)).secFilings({ entity: 'Tesla', period: 'last 12 months' });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ entity: 'Tesla, Inc.', filing_count: 2, confidence: 1 });
    expect((r.body.filings as string[])[1]).toContain('Form 4');
    expect((r.body.urls as string[])[0]).toBe('https://www.sec.gov/Archives/edgar/data/1318605/0001261/a.htm');
  });
  it('falls back to full-text search for a product', async () => {
    const r = await pr((u) => (u.includes('company_tickers') ? tickers : u.includes('efts') ? { hits: { total: { value: 59, relation: 'eq' }, hits: [{ _id: '0002-26-9:x.htm', _source: { display_names: ['Some Corp (CIK 0000000042)'], form: 'S-4', file_date: '2026-12-23', ciks: ['0000000042'] } }] } } : undefined)).secFilings({ entity: 'Ozempic', period: 'last 6 months' });
    expect(r.body).toMatchObject({ filing_count: 59 });
    expect((r.body.filings as string[])[0]).toBe('S-4 by Some Corp, filed 2026-12-23');
  });
  const tsla = (u: string) => (u.includes('company_tickers') ? { ...tickers, 1: { cik_str: 1652044, ticker: 'GOOGL', title: 'Alphabet Inc.' } } : u.includes('CIK0001318605') ? subs : u.includes('CIK0001652044') ? subs : undefined);
  it('answers an unreadable period for the last 12 months and says so', async () => {
    const r = await pr(tsla).secFilings({ entity: 'Tesla', period: 'sometime' });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ filing_count: 2, confidence: 0.6 });
    expect(r.body.explanation).toContain('was not understood');
  });
  it('maps brands to registrants and filters by a form named in the question', async () => {
    expect((await pr(tsla).secFilings({ entity: 'Google', period: 'last 12 months' })).body).toMatchObject({ entity: 'Alphabet Inc.' });
    const k = await pr(tsla).secFilings({ entity: 'Tesla 10-K filings', period: 'last 3 years' });
    expect(k.body).toMatchObject({ entity: 'Tesla, Inc.', filing_count: 1 });
    expect((k.body.filings as string[])[0]).toContain('Form 10-K');
  });
  it('reads periods the way people write them', () => {
    const N = Date.parse('2026-12-28T12:00:00Z');
    expect(parsePeriod('last quarter', N)).toMatchObject({ from: '2026-07-01', to: '2026-09-30' });
    expect(parsePeriod('past six months', N)).toMatchObject({ from: '2026-06-28' });
    expect(parsePeriod('third quarter 2025', N)).toMatchObject({ from: '2025-07-01', to: '2025-09-30' });
    expect(parsePeriod('fiscal 2025', N)).toMatchObject({ from: '2025-01-01', to: '2025-12-31' });
    expect(parsePeriod('March 2026', N)).toMatchObject({ from: '2026-03-01', to: '2026-03-31' });
    expect(parsePeriod('since 2024', N)).toMatchObject({ from: '2024-01-01', to: '2026-12-28' });
    expect(parsePeriod('sometime', N)).toBeNull();
  });
});

describe('token holders', () => {
  it('reads Ethplorer for Ethereum tokens by symbol', async () => {
    const r = await pr((u) => (u.includes('ethplorer') ? { holdersCount: 15583185, symbol: 'USDT', name: 'Tether USD' } : undefined)).tokenHolders({ token: 'USDT', chain: 'eth' });
    expect(r.body).toMatchObject({ holders_count: 15583185, token_symbol: 'USDT', chain: 'Ethereum', token: '0xdAC17F958D2ee523a2206206994597C13D831ec7' });
  });
  it('resolves names through CoinGecko', async () => {
    const r = await pr((u) =>
      u.includes('/search?') ? { coins: [{ id: 'chainlink', symbol: 'link', name: 'Chainlink', market_cap_rank: 20 }] }
        : u.includes('/coins/chainlink') ? { platforms: { ethereum: '0x514910771af9ca656af840dff83e8264ecf986cb' } }
          : u.includes('ethplorer') ? { holdersCount: 935733, symbol: 'LINK', name: 'Chainlink' } : undefined,
    ).tokenHolders({ token: 'Chainlink', chain: 'Ethereum' });
    expect(r.body).toMatchObject({ holders_count: 935733, token: '0x514910771af9ca656af840dff83e8264ecf986cb' });
  });
  it('says plainly that other chains are not served', async () => {
    const r = await pr(() => undefined).tokenHolders({ token: 'USDC', chain: 'Base' });
    expect(r.status).toBe(422);
    expect(String(r.body.error)).toContain('only served for Ethereum');
  });
  it('refuses unknown chains and says when no index answers', async () => {
    expect((await pr(() => undefined).tokenHolders({ token: 'USDT', chain: 'tron' })).status).toBe(400);
    expect((await pr(() => undefined).tokenHolders({ token: '0xdAC17F958D2ee523a2206206994597C13D831ec7', chain: 'ethereum' })).status).toBe(503);
  });
});

describe('papers', () => {
  it('lists the top papers with DOIs', async () => {
    const r = await pr(() => ({ meta: { count: 1234 }, results: [{ title: 'Attention Is All You Need', doi: 'https://doi.org/10.48550/arxiv.1706.03762', publication_year: 2017, cited_by_count: 9000, authorships: [{ author: { display_name: 'Ashish Vaswani' } }, { author: { display_name: 'Noam Shazeer' } }], primary_location: { source: { display_name: 'arXiv' } } }] })).papers({ query: 'transformers' });
    expect(r.body).toMatchObject({ total_matches: 1234, paper_titles: ['Attention Is All You Need'], dois: ['10.48550/arxiv.1706.03762'] });
    expect(String(r.body.answer)).toContain('Ashish Vaswani et al., 2017, arXiv; 9000 citations');
  });
  it('says when nothing matches', async () => {
    expect((await pr(() => ({ meta: { count: 0 }, results: [] })).papers({ query: 'zzqx' })).status).toBe(404);
  });
});
