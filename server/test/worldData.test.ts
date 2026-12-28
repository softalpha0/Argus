import { describe, expect, it } from 'vitest';
import { WorldData, countryCode, csvLine, nameScore, nameTokens, nameVariants, parseDate, screenScore, unEntries } from '../src/telegraph/worldData.js';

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
  it('matches a surname, a spelling variant and the UN list', async () => {
    const un = '<CONSOLIDATED_LIST><INDIVIDUALS><INDIVIDUAL><DATAID>1</DATAID><FIRST_NAME>ERIC</FIRST_NAME><SECOND_NAME>BADEGE</SECOND_NAME><UN_LIST_TYPE>DRC</UN_LIST_TYPE><REFERENCE_NUMBER>CDi.001</REFERENCE_NUMBER><INDIVIDUAL_ALIAS><ALIAS_NAME/></INDIVIDUAL_ALIAS></INDIVIDUAL></INDIVIDUALS><ENTITIES><ENTITY><FIRST_NAME>HIZBALLAH</FIRST_NAME><UN_LIST_TYPE>Test</UN_LIST_TYPE><REFERENCE_NUMBER>X.1</REFERENCE_NUMBER></ENTITY></ENTITIES></CONSOLIDATED_LIST>';
    const u = () => wd((x) => (x.endsWith('sdn.csv') ? sdn : x.endsWith('alt.csv') ? alt : x.includes('scsanctions') ? un : undefined));
    expect((await u().sanctions('Putin')).body).toMatchObject({ matched: true });
    const h = await u().sanctions('Hezbollah');
    expect(h.body).toMatchObject({ matched: true, lists: ['UN Security Council'] });
    expect((await u().sanctions('Eric Badege')).body.lists).toEqual(['UN Security Council']);
    expect((await u().sanctions('Apple')).body).toMatchObject({ matched: false });
    expect(unEntries(un).map((e) => e.name)).toEqual(['ERIC BADEGE', 'HIZBALLAH']);
  });
  it('lets one word match a person, never a business name', () => {
    expect(screenScore(['putin'], ['putin', 'vladimir', 'vladimirovich'], 'individual')).toBe(0.9);
    expect(screenScore(['apple'], ['oriental', 'apple'], 'entity')).toBeLessThan(0.9);
    expect(screenScore(['maduro'], ['imidro'], 'entity')).toBe(0);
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
    expect((await wd(() => ({ data: [] })).companyRegistry({ company: 'X', jurisdiction: 'Atlantis' })).status).toBe(404); // searched worldwide, not refused
  });
});

describe('company registry jurisdictions', () => {
  it('takes a US state and falls back to the Australian Business Register', async () => {
    const cipher = { id: '549300ZANE5JIDHDQM73', attributes: { lei: '549300ZANE5JIDHDQM73', entity: { legalName: { name: 'CIPHER MINING TECHNOLOGIES INC.' }, jurisdiction: 'US-DE', status: 'ACTIVE', legalAddress: { country: 'US', city: 'Wilmington' } }, registration: { status: 'ISSUED' } } };
    const us = await wd((u) => (u.includes('gleif') ? { data: u.includes('country%5D=US') || u.includes('country]=US') ? [cipher] : [] } : undefined)).companyRegistry({ company: 'Cipher Mining Technologies Inc.', jurisdiction: 'Delaware' });
    expect(us.status).toBe(200);
    expect(us.body).toMatchObject({ active: true, jurisdiction: 'US-DE' });
    const abrPage = '<table><tr><td>50 155 231 619 Active</td><td>JUBILEE METALS LIMITED</td><td>Entity Name</td><td>4000 QLD</td></tr></table>';
    const au = await wd((u) => (u.includes('gleif') ? { data: [] } : u.includes('ResultsActive') ? { raw: abrPage } : u.includes('abr.') ? { raw: '' } : undefined)).companyRegistry({ company: 'JUBILEE METALS LIMITED', jurisdiction: 'AU' });
    expect(au.status).toBe(200);
    expect(au.body).toMatchObject({ active: true, registration_id: 'ABN 50 155 231 619', jurisdiction: 'AU-QLD' });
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
  it('finds the latest meeting this season from the team schedule', async () => {
    const teams = { sports: [{ leagues: [{ teams: [{ team: { id: '12', displayName: 'Kansas City Chiefs', name: 'Chiefs', location: 'Kansas City', abbreviation: 'KC' } }, { team: { id: '17', displayName: 'New England Patriots', name: 'Patriots', location: 'New England', abbreviation: 'NE' } }] }] }] };
    const old = { ...ev('post', true), id: '300', date: '2026-10-05T17:00Z', status: undefined, competitions: [{ status: { type: { state: 'post', completed: true } }, competitors: ev('post', true).competitions[0]!.competitors.map((c) => ({ ...c, score: { value: Number(c.score), displayValue: c.score } })) }] };
    const r = await wd((u) => (u.includes('/nfl/teams?') ? teams : u.includes('/nfl/teams/12/schedule') ? { events: [old] } : u.includes('scoreboard') ? { events: [] } : { sports: [] })).game('Chiefs vs Patriots', 'result');
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ home_score: 20, away_score: 23, winner: 'New England Patriots', date: '2026-10-05' });
  });
  it('does not take a city for a team, nor a city name for a month', async () => {
    const heat = { ...ev('post', true), competitions: [{ competitors: [
      { homeAway: 'home', score: '117', team: { displayName: 'Miami Heat', name: 'Heat', location: 'Miami', abbreviation: 'MIA' } },
      { homeAway: 'away', score: '106', team: { displayName: 'LA Clippers', name: 'Clippers', location: 'LA', abbreviation: 'LAC' } },
    ] }] };
    const r = await wd((u) => (u.includes('dates=20261221') ? { events: [heat] } : { events: [] })).game('Inter Miami vs LA Galaxy 2026-12-21', 'result');
    expect(r.status).toBe(404);
    expect((await wd(board(ev('post', true))).game('PSG vs Marseille 2026-12-21', 'score')).status).toBe(404); // not 400: both sides kept
  });
  it('reads 76ers, drops FC and picks the playoff game named', async () => {
    const team = (id: string, displayName: string, name: string, location: string, abbreviation: string) => ({ id, displayName, name, location, abbreviation });
    const okc = team('25', 'Oklahoma City Thunder', 'Thunder', 'Oklahoma City', 'OKC');
    const ind = team('11', 'Indiana Pacers', 'Pacers', 'Indiana', 'IND');
    const sixers = team('20', 'Philadelphia 76ers', '76ers', 'Philadelphia', 'PHI');
    const lal = team('13', 'Los Angeles Lakers', 'Lakers', 'Los Angeles', 'LAL');
    const g = (id: string, date: string, home: any, away: any, hs: number, as: number, extra: Record<string, unknown> = {}) => ({
      id, date, ...extra,
      competitions: [{ status: { type: { state: 'post', completed: true } }, notes: extra.note ? [{ headline: extra.note }] : [], competitors: [
        { homeAway: 'home', team: home, score: { value: hs }, winner: hs > as },
        { homeAway: 'away', team: away, score: { value: as }, winner: as > hs },
      ] }],
    });
    const nba = { sports: [{ leagues: [{ teams: [okc, ind, sixers, lal].map((t) => ({ team: t })) }] }] };
    const fetchFn = (u: string) => {
      if (u.includes('/nba/teams?')) return nba;
      if (u.includes('/nba/teams/25/schedule') && u.includes('season=2025'))
        return { events: [
          g('1', '2025-06-23T00:00Z', okc, ind, 103, 91, { seasonType: { type: 3 }, note: 'NBA Finals - Game 7' }),
          g('2', '2025-06-06T00:00Z', okc, ind, 110, 111, { seasonType: { type: 3 }, note: 'NBA Finals - Game 1' }),
          g('3', '2025-10-24T00:00Z', okc, ind, 141, 135, { seasonType: { type: 2 } }),
        ] };
      if (u.includes('/nba/teams/20/schedule')) return { events: [g('4', '2026-12-26T00:00Z', lal, sixers, 104, 126)] };
      if (u.includes('/teams?')) return { sports: [] };
      return { events: [] };
    };
    const seven = await wd(fetchFn).game('NBA Finals 2025 game 7, Oklahoma City Thunder vs Indiana Pacers', 'score');
    expect(seven.body).toMatchObject({ home_score: 103, away_score: 91, date: '2025-06-22' });
    const phi = await wd(fetchFn).game('Philadelphia 76ers vs Los Angeles Lakers', 'score');
    expect(phi.body).toMatchObject({ home_team: 'Los Angeles Lakers', away_score: 126 });
  });
  it('needs two teams and says when there is no game', async () => {
    expect((await wd(board(ev('post', true))).game('Chiefs', 'score')).status).toBe(400);
    expect((await wd(board(ev('post', true))).game('Lakers vs Celtics 2026-12-21', 'score')).status).toBe(404);
  });
});
