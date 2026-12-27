import { describe, expect, it } from 'vitest';
import { WorldData, countryCode, csvLine, nameScore, nameTokens, nameVariants, parseDate } from '../src/telegraph/worldData.js';

const NOW = Date.parse('2026-12-27T12:00:00Z');
const fake = (h: (url: string) => unknown) =>
  (async (url: string | URL) => {
    const out = h(String(url));
    if (out === undefined) return new Response('{}', { status: 500 });
    if (typeof out === 'object' && out && 'raw' in (out as object)) {
      const o = out as { status: number; raw: string };
      return new Response(o.raw, { status: o.status });
    }
    return new Response(typeof out === 'string' ? out : JSON.stringify(out), { status: 200 });
  }) as unknown as typeof fetch;
const wd = (h: (url: string) => unknown) => new WorldData({ fetchFn: fake(h), now: () => NOW });

describe('helpers', () => {
  it('matches names regardless of order, accents and legal suffixes', () => {
    expect(nameScore(nameTokens('Vladimir Putin'), nameTokens('PUTIN, Vladimir'))).toBe(1);
    expect(nameScore(nameTokens('Siemens AG'), nameTokens('Siemens Aktiengesellschaft'))).toBe(1);
    expect(nameScore(nameTokens('Jose Garcia'), nameTokens('JOSÉ GARCÍA'))).toBe(1);
    expect(nameScore(nameTokens('Lazarus Grup'), nameTokens('LAZARUS GROUP'))).toBe(1); // one typo
    expect(nameScore(nameTokens('Apple'), nameTokens('Banco Nacional de Cuba'))).toBe(0);
  });
  it('parses CSV lines with quotes', () => {
    expect(csvLine('36,"AEROCARIBBEAN AIRLINES",-0- ,"CUBA"')).toEqual(['36', 'AEROCARIBBEAN AIRLINES', '-0-', 'CUBA']);
    expect(csvLine('1,"A, ""B"" C",x')).toEqual(['1', 'A, "B" C', 'x']);
  });
  it('reads country names and codes', () => {
    expect(countryCode('Germany')).toBe('DE');
    expect(countryCode('uk')).toBe('GB');
    expect(countryCode('US-DE')).toBe('US');
    expect(countryCode('Atlantis')).toBeNull();
  });
  it('spells legal forms the other ways', () => {
    expect(nameVariants('Siemens AG')).toContain('Siemens Aktiengesellschaft');
    expect(nameVariants('Microsoft')).toContain('Microsoft Corporation');
  });
  it('finds dates in a game description', () => {
    expect(parseDate('Patriots at Chiefs 2026-12-21', NOW)).toBe('20261221');
    expect(parseDate('Chiefs vs Patriots on December 21, 2026', NOW)).toBe('20261221');
    expect(parseDate('Arsenal v Chelsea 3rd May', NOW)).toBe('20260503');
    expect(parseDate('Lakers vs Celtics', NOW)).toBeNull();
  });
});

describe('lending yield', () => {
  const pools = {
    data: [
      { project: 'aave-v3', chain: 'Ethereum', symbol: 'USDC', apy: 6.06, apyBase: 3.59, apyReward: 2.47, tvlUsd: 4e7, pool: 'small' },
      { project: 'aave-v3', chain: 'Ethereum', symbol: 'USDC', apy: 3.6, apyBase: 3.6, apyReward: null, tvlUsd: 3.5e8, pool: 'big' },
      { project: 'aave-v3', chain: 'Base', symbol: 'USDC', apy: 3.5, apyBase: 3.5, tvlUsd: 2e7, pool: 'base' },
    ],
  };
  it('picks the largest matching pool and reports basis points', async () => {
    const r = await wd(() => pools).lendingYield({ project: 'Aave V3', symbol: 'usdc', chain: 'ethereum' });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ pool_id: 'big', supply_apy: 360, chain: 'Ethereum' });
  });
  it('refuses unknown pools and missing fields', async () => {
    expect((await wd(() => pools).lendingYield({ project: 'aave-v3', symbol: 'DAI', chain: 'Ethereum' })).status).toBe(404);
    expect((await wd(() => pools).lendingYield({ project: 'aave-v3', symbol: 'USDC' })).status).toBe(400);
    expect((await wd(() => undefined).lendingYield({ project: 'aave-v3', symbol: 'USDC', chain: 'Base' })).status).toBe(503);
  });
});

describe('forecast', () => {
  it('geocodes and takes the high and low over the window', async () => {
    const r = await wd((u) =>
      u.includes('geocoding')
        ? { results: [{ name: 'London', latitude: 51.5, longitude: -0.12, country: 'United Kingdom' }] }
        : u.includes('api.open-meteo.com')
          ? { hourly: { time: ['2026-12-27T12:00', '2026-12-27T13:00', '2026-12-27T14:00'], temperature_2m: [8, 11.5, 9], precipitation_probability: [5, 40, 10], weather_code: [61, 61, 3] } }
          : undefined,
    ).forecast({ location: 'London', window_hours: 3 });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ location: 'London, United Kingdom', temp_max_c: 11.5, temp_min_c: 8, precipitation_probability_pct: 40, condition: 'rain' });
  });
  it('rejects bad windows and unknown places', async () => {
    expect((await wd(() => ({ results: [] })).forecast({ location: 'London', window_hours: 500 })).status).toBe(400);
    expect((await wd((u) => (u.includes('nominatim') ? [] : { results: [] })).forecast({ location: 'Xyzzyville' })).status).toBe(404);
  });
});

describe('sanctions', () => {
  const sdn = ['306,"BANCO NACIONAL DE CUBA",-0- ,"CUBA",-0-', '35096,"PUTIN, Vladimir Vladimirovich","individual","RUSSIA-EO14024",-0-', '27307,"LAZARUS GROUP",-0- ,"DPRK3",-0-'.padEnd(12_000, ' ')].join('\n');
  const alt = '35096,1,"aka","PUTIN, Vladimir",-0-';
  const w = () => wd((u) => (u.endsWith('sdn.csv') ? sdn : u.endsWith('alt.csv') ? alt : undefined));
  it('matches listed names and aliases', async () => {
    const a = await w().sanctions('Vladimir Putin');
    expect(a.body).toMatchObject({ matched: true, match_score: 1 });
    expect((a.body.matches as { program: string }[])[0]!.program).toBe('RUSSIA-EO14024');
    expect((await w().sanctions('banco nacional de cuba')).body).toMatchObject({ matched: true });
  });
  it('does not match unrelated names', async () => {
    expect((await w().sanctions('Apple Inc')).body).toMatchObject({ matched: false, match_score: 0, matches: [] });
  });
  it('says so when the list cannot be loaded', async () => {
    expect((await wd(() => undefined).sanctions('anyone')).status).toBe(503);
    expect((await w().sanctions('')).status).toBe(400);
  });
});

describe('company registry', () => {
  const rec = (name: string, lei: string, status = 'ACTIVE') => ({
    attributes: { lei, entity: { legalName: { name }, status, jurisdiction: 'DE', legalAddress: { addressLines: ['Werner-von-Siemens-Str. 1'], city: 'München', country: 'DE' }, creationDate: '1897-01-01T00:00:00Z' }, registration: { status: 'ISSUED' } },
  });
  it('finds the company by its legal form spelled out', async () => {
    const r = await wd((u) => (u.includes('Aktiengesellschaft') && u.includes('country]=DE') ? { data: [rec('Siemens Aktiengesellschaft', 'W38RGI023J3WT1HWRP32')] } : { data: [] })).companyRegistry({ company: 'Siemens AG', jurisdiction: 'Germany' });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ legal_name: 'Siemens Aktiengesellschaft', registration_id: 'W38RGI023J3WT1HWRP32', active: true, incorporated: '1897-01-01' });
  });
  it('reports inactive companies and unknown ones', async () => {
    const r = await wd(() => ({ data: [rec('Old Co GmbH', 'ABCDEFGHIJKLMNOPQR12', 'INACTIVE')] })).companyRegistry({ company: 'Old Co GmbH', jurisdiction: 'DE' });
    expect(r.body).toMatchObject({ active: false });
    expect((await wd(() => ({ data: [] })).companyRegistry({ company: 'Nobody Ltd', jurisdiction: 'GB' })).status).toBe(404);
    expect((await wd(() => ({ data: [] })).companyRegistry({ company: 'X', jurisdiction: 'Atlantis' })).status).toBe(400);
  });
});

describe('games', () => {
  const ev = (state: string, completed: boolean) => ({
    id: '401',
    date: '2026-12-22T01:15Z',
    status: { type: { state, completed, shortDetail: 'Final' } },
    competitions: [{ competitors: [
      { homeAway: 'home', score: '20', winner: false, team: { displayName: 'Kansas City Chiefs', shortDisplayName: 'Chiefs', name: 'Chiefs', location: 'Kansas City', abbreviation: 'KC' } },
      { homeAway: 'away', score: '23', winner: true, team: { displayName: 'New England Patriots', shortDisplayName: 'Patriots', name: 'Patriots', location: 'New England', abbreviation: 'NE' } },
    ] }],
  });
  const board = (e: unknown) => (u: string) => (u.includes('/nfl/') && u.includes('dates=20261221') ? { events: [e] } : { events: [] });
  it('returns the final result for the asked day', async () => {
    const r = await wd(board(ev('post', true))).game('Patriots at Chiefs 2026-12-21', 'result');
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ home_team: 'Kansas City Chiefs', home_score: 20, away_score: 23, winner: 'New England Patriots', status: 'final', date: '2026-12-21' });
  });
  it('refuses a result for an unfinished game but gives its score', async () => {
    expect((await wd(board(ev('in', false))).game('Chiefs vs Patriots 2026-12-21', 'result')).status).toBe(409);
    expect((await wd(board(ev('in', false))).game('Chiefs vs Patriots 2026-12-21', 'score')).body).toMatchObject({ status: 'in progress' });
  });
  it('tries the second ESPN host and reports why scoreboards failed', async () => {
    const r = await wd((u) => (u.includes('site.api.espn.com') ? { raw: 'blocked', status: 403 } : board(ev('post', true))(u))).game('Patriots at Chiefs 2026-12-21', 'result');
    expect(r.body).toMatchObject({ winner: 'New England Patriots' });
    const down = await wd(() => ({ raw: 'blocked', status: 403 })).game('Patriots at Chiefs 2026-12-21', 'result');
    expect(down.status).toBe(503);
    expect(down.body.error).toContain('HTTP 403');
  });
  it('needs two teams and says when there is no game', async () => {
    expect((await wd(board(ev('post', true))).game('Chiefs', 'score')).status).toBe(400);
    expect((await wd(board(ev('post', true))).game('Lakers vs Celtics 2026-12-21', 'score')).status).toBe(404);
  });
});
