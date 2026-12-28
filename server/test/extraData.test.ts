import { describe, expect, it } from 'vitest';
import { ExtraData, caisoNode, euZone, eventDate, eventTokens, localStart, reserveKey, hostOf, intervalStart, ipv4, rateSeries } from '../src/telegraph/extraData.js';

const NOW = Date.parse('2026-12-28T20:00:00Z');
type Out = string | Uint8Array | { status: number; body: string } | undefined;
const fake = (h: (url: string) => Out) =>
  (async (url: string | URL) => {
    const out = h(String(url));
    if (out === undefined) return new Response('', { status: 500 });
    if (out instanceof Uint8Array) return new Response(out.slice(), { status: 200 });
    if (typeof out === 'object') return new Response(out.body, { status: out.status });
    return new Response(out, { status: 200 });
  }) as unknown as typeof fetch;
const xd = (h: (url: string) => Out) => new ExtraData({ fetchFn: fake(h), now: () => NOW });

/** A one-file zip archive, stored (no compression), as CAISO OASIS sends. */
function zip(name: string, text: string): Uint8Array {
  const data = new TextEncoder().encode(text);
  const nm = new TextEncoder().encode(name);
  const out = new Uint8Array(30 + nm.length + data.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, 0x04034b50, true);
  dv.setUint16(8, 0, true);
  dv.setUint32(18, data.length, true);
  dv.setUint32(22, data.length, true);
  dv.setUint16(26, nm.length, true);
  out.set(nm, 30);
  out.set(data, 30 + nm.length);
  return out;
}

describe('helpers', () => {
  it('reads CAISO hubs and node ids', () => {
    expect(caisoNode('NP15')).toBe('TH_NP15_GEN-APND');
    expect(caisoNode('CAISO SP-15 hub')).toBe('TH_SP15_GEN-APND');
    expect(caisoNode('PG&E DLAP')).toBe('DLAP_PGAE-APND');
    expect(caisoNode('th_zp26_gen-apnd')).toBe('TH_ZP26_GEN-APND');
    expect(caisoNode('ERCOT North')).toBeNull();
  });
  it('reads interval starts, with Pacific time when no zone is given', () => {
    expect(intervalStart('2026-12-28T10:00:00-08:00', NOW)).toBe(Date.parse('2026-12-28T18:00:00Z'));
    expect(intervalStart('2026-12-28T18:30:00Z', NOW)).toBe(Date.parse('2026-12-28T18:00:00Z'));
    expect(intervalStart('2026-12-28 10:00', NOW)).toBe(Date.parse('2026-12-28T18:00:00Z'));
    expect(intervalStart('2026-07-01 10:00', NOW)).toBe(Date.parse('2026-07-01T17:00:00Z'));
    expect(intervalStart('not a time', NOW)).toBeNull();
  });
  it('names published rates', () => {
    expect(rateSeries('30-year fixed mortgage')?.id).toBe('MORTGAGE30US');
    expect(rateSeries('15 year mortgage rate')?.id).toBe('MORTGAGE15US');
    expect(rateSeries('US prime rate')?.id).toBe('DPRIME');
    expect(rateSeries('fed funds target upper bound')?.id).toBe('DFEDTARU');
    expect(rateSeries('effective federal funds rate')?.id).toBe('DFF');
    expect(rateSeries('2-year Treasury yield')?.id).toBe('DGS2');
    expect(rateSeries('10-year treasury')?.id).toBe('DGS10');
    expect(rateSeries('ECB deposit facility rate')?.id).toBe('ECBDFR');
    expect(rateSeries('my uncle')).toBeNull();
  });
  it('parses IPs and hosts', () => {
    expect(ipv4('8.8.8.8')).toBe(0x08080808);
    expect(ipv4('256.1.1.1')).toBeNull();
    expect(hostOf('hxxps://www.Bad[.]example.com/login')).toBe('bad.example.com');
  });
});

describe('grid price', () => {
  const csv = 'INTERVALSTARTTIME_GMT,INTERVALENDTIME_GMT,OPR_DT,OPR_HR,OPR_INTERVAL,NODE_ID_XML,NODE_ID,NODE,MARKET_RUN_ID,LMP_TYPE,XML_DATA_ITEM,PNODE_RESMRID,GRP_TYPE,POS,MW,GROUP\n'
    + '2026-12-28T18:00:00-00:00,2026-12-28T19:00:00-00:00,2026-12-28,11,0,TH_NP15_GEN-APND,TH_NP15_GEN-APND,TH_NP15_GEN-APND,DAM,MCC,LMP_CONG_PRC,TH_NP15_GEN-APND,ALL_APNODES,0,0.5,1\n'
    + '2026-12-28T18:00:00-00:00,2026-12-28T19:00:00-00:00,2026-12-28,11,0,TH_NP15_GEN-APND,TH_NP15_GEN-APND,TH_NP15_GEN-APND,DAM,LMP,LMP_PRC,TH_NP15_GEN-APND,ALL_APNODES,0,43.18875,1\n';
  it('returns the day-ahead LMP for the hour', async () => {
    const seen: string[] = [];
    const r = await xd((u) => (seen.push(u), zip('x.csv', csv))).gridPrice({ node_or_zone: 'NP15', interval_start: '2026-12-28T10:00:00-08:00' });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ lmp_usd_per_mwh: 43.18875, node_or_zone: 'TH_NP15_GEN-APND', market: 'day-ahead', currency: 'USD', interval_start: '2026-12-28T18:00:00Z' });
    expect(String(r.body.answer)).toContain('10:00 PST');
    expect(seen[0]).toContain('startdatetime=20261228T00:00-0000');
  });
  it('refuses other grids and reports a missing hour', async () => {
    expect((await xd(() => zip('x.csv', csv)).gridPrice({ node_or_zone: 'ERCOT HB_NORTH', interval_start: '2026-12-28T10:00' })).status).toBe(422);
    const err = '<m:ERR_CODE>1000</m:ERR_CODE><m:ERR_DESC>No data returned for the specified selection</m:ERR_DESC>';
    expect((await xd(() => zip('x.xml', err)).gridPrice({ node_or_zone: 'SP15', interval_start: '2020-01-01T00:00Z' })).status).toBe(404);
  }, 15000);
});

describe('loan rate', () => {
  it('returns the latest observation, skipping missing days', async () => {
    const r = await xd((u) => (u.includes('id=MORTGAGE30US') ? 'observation_date,MORTGAGE30US\n2026-12-17,7.25\n2026-12-24,7.21\n' : undefined)).loanRate({ rate: '30-year fixed mortgage rate' });
    expect(r.body).toMatchObject({ rate_pct: 7.21, date: '2026-12-24', series: 'MORTGAGE30US' });
    const d = await xd(() => 'observation_date,DGS10\n2026-12-22,5.02\n2026-12-25,.\n').loanRate({ rate: '10-year Treasury' });
    expect(d.body).toMatchObject({ rate_pct: 5.02, date: '2026-12-22' });
    expect((await xd(() => '').loanRate({ rate: 'my uncle' })).status).toBe(422);
  });
});

describe('url and threat checks', () => {
  const feeds = (u: string): Out =>
    u.includes('openphish') ? 'https://login-paypa1.example.net/verify\nhttps://evil.example.org/x\n'
    : u.includes('phishing.army') ? '# list\nbad-bank.example\n'
    : u.includes('urlhaus') ? '! filter\nmalware.example.com\n'
    : u.includes('ipsum') ? '# ipsum\n45.95.147.236\t7\n185.220.101.1\t2\n'
    : u.includes('drop') ? '; drop\n1.10.16.0/20 ; SBL256894\n'
    : u.includes('torbulk') ? '185.220.101.1\n'
    : u.includes('known_exploited') ? JSON.stringify({ vulnerabilities: [{ cveID: 'CVE-2021-44228', vendorProject: 'Apache', product: 'Log4j2', vulnerabilityName: 'Apache Log4j2 Remote Code Execution Vulnerability', dateAdded: '2021-12-10', knownRansomwareCampaignUse: 'Known' }] })
    : undefined;
  it('flags listed URLs and passes clean ones', async () => {
    const x = xd(feeds);
    expect((await x.urlScan({ url: 'https://login-paypa1.example.net/verify' })).body).toMatchObject({ safe: false });
    expect((await x.urlScan({ url: 'http://cdn.malware.example.com/a.exe' })).body).toMatchObject({ safe: false });
    expect((await x.urlScan({ url: 'https://testsafebrowsing.appspot.com/s/phishing.html' })).body).toMatchObject({ safe: false });
    expect((await x.urlScan({ url: 'https://www.wikipedia.org' })).body).toMatchObject({ safe: true });
  });
  it('checks IPs, domains and CVEs', async () => {
    const x = xd(feeds);
    expect((await x.threatIntel({ indicator: '45.95.147.236' })).body).toMatchObject({ malicious: true, type: 'ip' });
    expect((await x.threatIntel({ indicator: '1.10.20.5' })).body).toMatchObject({ malicious: true });
    const tor = await x.threatIntel({ indicator: '185.220.101.1' });
    expect(tor.body).toMatchObject({ malicious: false, tor_exit: true, blocklist_count: 2 });
    expect((await x.threatIntel({ indicator: '8.8.8.8' })).body).toMatchObject({ malicious: false });
    expect((await x.threatIntel({ indicator: 'bad-bank.example' })).body).toMatchObject({ malicious: true, type: 'domain' });
    expect((await x.threatIntel({ indicator: 'CVE-2021-44228' })).body).toMatchObject({ malicious: true, type: 'cve' });
    expect((await x.threatIntel({ indicator: 'CVE-2020-00001' })).body).toMatchObject({ malicious: false });
    expect((await x.threatIntel({ indicator: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855' })).status).toBe(422);
  });
});

describe('event outcome', () => {
  const mk = (question: string, prices: [string, string], extra: Record<string, unknown> = {}) => ({ question, outcomes: '["Yes", "No"]', outcomePrices: JSON.stringify(prices), closed: true, umaResolutionStatus: 'resolved', closedTime: '2024-11-06 15:17:41+00', ...extra });
  const pm = (u: string): Out => {
    if (!u.includes('gamma-api')) return undefined;
    if (u.includes('events_status=active')) return JSON.stringify({ events: [] });
    return JSON.stringify({ events: [
      { title: 'Presidential Election Winner 2024', slug: 'presidential-election-winner-2024', endDate: '2024-11-05T12:00:00Z', markets: [
        mk('Will Donald Trump win the 2024 US Presidential Election?', ['1', '0'], { groupItemTitle: 'Donald Trump' }),
        mk('Will Kamala Harris win the 2024 US Presidential Election?', ['0', '1'], { groupItemTitle: 'Kamala Harris' }),
      ] },
      { title: 'French Presidential Election 2022', slug: 'fr-2022', endDate: '2022-04-24T12:00:00Z', markets: [mk('Will Emmanuel Macron win the 2022 French presidential election?', ['1', '0'])] },
      { title: 'Super Bowl LIX Winner', slug: 'sb-lix', endDate: '2025-02-16T12:00:00Z', markets: [{ question: 'Super Bowl LIX Winner', outcomes: '["Chiefs", "Eagles"]', outcomePrices: '["0", "1"]', closed: true, umaResolutionStatus: 'resolved', closedTime: '2025-02-10' }] },
      { title: 'Who will attend Super Bowl LIX?', slug: 'sb-attend', endDate: '2025-02-16T12:00:00Z', markets: [mk('Will Taylor Swift attend Super Bowl LIX?', ['1', '0'], { groupItemTitle: 'Taylor Swift' }), mk('Will Jay-Z attend Super Bowl LIX?', ['0', '1'], { groupItemTitle: 'Jay-Z' })] },
    ] });
  };
  it('tokenizes numbers whole', () => {
    expect(eventTokens('Will Bitcoin reach $100,000 in 2024?')).toEqual(['bitcoin', 'reach', '100000', '2024']);
    expect(eventTokens('BTC above 150k')).toEqual(['btc', 'above', '150000']);
  });
  it('resolves yes/no markets and who-won events', async () => {
    const x = xd(pm);
    expect((await x.eventOutcome({ event: 'Will Donald Trump win the 2024 US Presidential Election?' })).body).toMatchObject({ outcome: 'yes', resolved_yes: true });
    expect((await x.eventOutcome({ event: 'Did Kamala Harris win the 2024 presidential election?' })).body).toMatchObject({ outcome: 'no', resolved_yes: false });
    expect((await x.eventOutcome({ event: 'Who won the 2024 US presidential election?' })).body).toMatchObject({ winner: 'Donald Trump', resolved_yes: true });
    expect((await x.eventOutcome({ event: 'Who won Super Bowl LIX?' })).body).toMatchObject({ winner: 'Eagles' });
  });
  it('does not take another year or an unrelated market', async () => {
    const x = xd(pm);
    expect((await x.eventOutcome({ event: 'Who won the 2028 US presidential election?' })).status).toBe(404);
    expect((await x.eventOutcome({ event: 'Will it rain in Lagos tomorrow?' })).status).toBe(404);
  });
});

describe('url threat feed fields', () => {
  it('counts detections', async () => {
    const x = xd((u) => (u.includes('phishing.army') ? 'bad-bank.example\n' : u.includes('urlhaus') ? 'bad-bank.example\n' : u.includes('openphish') ? '' : undefined));
    expect((await x.urlScan({ url: 'http://bad-bank.example/login' })).body).toMatchObject({ detections: 2, url_verdict: 'Malicious' });
    expect((await x.urlScan({ url: 'https://wikipedia.org' })).body).toMatchObject({ detections: 0, url_verdict: 'Safe' });
  });
});

describe('event outcome from other records', () => {
  it('reads dates', () => {
    expect(eventDate('on December 19, 2023?')).toBe('2023-12-19');
    expect(eventDate('19 Dec 2023')).toBe('2023-12-19');
    expect(eventDate('Ligue 1, 2024-02-18')).toBe('2024-02-18');
    expect(eventDate('next week')).toBeNull();
  });
  it('checks a Fed rate threshold on a date against the target range', async () => {
    const x = xd((u) => (u.includes('DFEDTARU') ? 'DATE,DFEDTARU\n2023-07-27,5.50\n2024-09-19,5.00\n' : u.includes('DFEDTARL') ? 'DATE,DFEDTARL\n2023-07-27,5.25\n2024-09-19,4.75\n' : undefined));
    expect((await x.eventOutcome({ event: 'Did the Federal Reserve have its rate at 5.725% or higher on December 19, 2023?' })).body).toMatchObject({ outcome: 'no', resolved_yes: false });
    expect((await x.eventOutcome({ event: 'Was the fed funds rate at 5.5% or higher on 2023-12-19?' })).body).toMatchObject({ outcome: 'yes' });
  });
  it('resolves a fixture through the game-result lookup', async () => {
    const x = new ExtraData({ fetchFn: fake(() => undefined), now: () => NOW, game: async () => ({ status: 200, body: { home_team: 'Stade Rennais', away_team: 'Clermont Foot', home_score: 3, away_score: 1, winner: 'Stade Rennais', status: 'final', date: '2024-02-18' } }) });
    expect((await x.eventOutcome({ event: 'Rennes v Clermont, Ligue 1, 2024-02-18' })).body).toMatchObject({ outcome: 'yes', winner: 'Stade Rennais' });
  });
  it('names a recorded champion and says no for another team', async () => {
    const x = xd((u) => {
      if (u.includes('gamma-api')) return JSON.stringify({ events: [] });
      if (u.includes('wbsearchentities')) return JSON.stringify({ search: [{ id: 'Q1', label: '2020 World Series' }] });
      if (u.includes('props=claims')) return JSON.stringify({ entities: { Q1: { claims: { P1346: [{ mainsnak: { datavalue: { value: { id: 'Q2' } } } }] } } } });
      if (u.includes('props=labels')) return JSON.stringify({ entities: { Q2: { labels: { en: { value: 'Los Angeles Dodgers' } } } } });
      return undefined;
    });
    expect((await x.eventOutcome({ event: 'Tampa Bay Rays win the 2020 MLB World Series championship' })).body).toMatchObject({ outcome: 'no', winner: 'Los Angeles Dodgers' });
    expect((await x.eventOutcome({ event: 'Did the Los Angeles Dodgers win the 2020 World Series?' })).body).toMatchObject({ outcome: 'yes' });
  });
});

describe('malware hash', () => {
  it('flags known malware, clears known software, and is honest about unknown hashes', async () => {
    const bad = 'ed01ebfbc9eb5bbea545af4d01bf5f1071661840480439c6e5babe8e080e41aa';
    const good = '01ba4719c80b6fe911b091a7c05124b64eeece964e09c058ef8f9805daca546b';
    const x = xd((u) => (u.includes(bad) ? JSON.stringify({ KnownMalicious: 'malshare.com', 'hashlookup:trust': 30 }) : u.includes(good) ? JSON.stringify({ FileName: 'ls', 'hashlookup:trust': 90 }) : u.includes('hashlookup') ? { status: 404, body: '{}' } : undefined));
    expect((await x.malwareHash({ indicator: bad })).body).toMatchObject({ malicious: true, verdict: 'malicious' });
    expect((await x.malwareHash({ indicator: good })).body).toMatchObject({ malicious: false, verdict: 'known software' });
    expect((await x.malwareHash({ indicator: 'a'.repeat(64) })).body).toMatchObject({ malicious: false, verdict: 'unknown', confidence: 0.35 });
    expect((await x.malwareHash({ indicator: '275a021bbfb6489e54d471899f7db9d1663fc695ec2fe2a2c4538aabf651fd0f' })).body).toMatchObject({ malicious: true });
  });
});

describe('proof of reserve', () => {
  it('names feeds by asset', () => {
    expect(reserveKey('WBTC Proof of Reserves')).toBe('wbtc');
    expect(reserveKey('TUSD Reserves')).toBe('tusd');
  });
  it('reads latestRoundData in micro-units', async () => {
    const dir = JSON.stringify([{ name: 'WBTC Proof of Reserves', proxyAddress: '0xa81F', decimals: 8 }, { name: 'ETH / USD', proxyAddress: '0x1', decimals: 8 }]);
    const w = (n: bigint) => n.toString(16).padStart(64, '0');
    const x = new ExtraData({
      now: () => NOW,
      fetchFn: (async (url: string | URL, init?: RequestInit) => {
        if (String(url).includes('reference-data-directory')) return new Response(dir);
        const m = JSON.parse(String(init?.body)).method;
        return new Response(JSON.stringify({ result: m === 'eth_blockNumber' ? '0x10' : `0x${w(7n)}${w(11749924841613n)}${w(1n)}${w(1798480000n)}${w(7n)}` }));
      }) as typeof fetch,
    });
    const r = await x.reserve({ asset: 'Wrapped Bitcoin' });
    expect(r.body).toMatchObject({ attested_reserve: 117499248416, block: '16', feed: 'WBTC Proof of Reserves' });
    expect((await x.reserve({ asset: 'USDT' })).status).toBe(404);
  });
});

describe('european grid prices', () => {
  it('reads zone names and codes', () => {
    expect(euZone('Switzerland (CH)')).toBe('CH');
    expect(euZone('DE-LU')).toBe('DE-LU');
    expect(euZone('GB')).toBe('GB');
    expect(euZone('SE4')).toBe('SE4');
    expect(euZone('NP15')).toBeNull();
  });
  it('reads local times', () => {
    expect(new Date(localStart('2026-04-30', NOW, 'Europe/London')!).toISOString()).toBe('2026-04-29T23:00:00.000Z');
    expect(new Date(localStart('2026-01-14T16:30:00Z', NOW, 'Europe/Berlin')!).toISOString()).toBe('2026-01-14T16:30:00.000Z');
    expect(new Date(localStart('00:15', NOW, 'Europe/Berlin')!).toISOString().slice(11, 16)).toBe('23:15');
  });
  it('answers a European day-ahead price in euros', async () => {
    const t0 = Date.parse('2026-01-14T16:00:00Z') / 1000;
    const x = xd((u) => (u.includes('energy-charts') ? JSON.stringify({ unix_seconds: [t0, t0 + 900, t0 + 1800, t0 + 2700], price: [164.99, 203.99, 224.16, 206.95] }) : undefined));
    const r = await x.gridPrice({ node_or_zone: 'DE-LU', interval_start: '2026-01-14T16:30:00Z' });
    expect(r.body).toMatchObject({ lmp_usd_per_mwh: 224.16, currency: 'EUR', interval_minutes: 15 });
  });
  it('answers GB from the Elexon market index', async () => {
    const x = xd((u) => (u.includes('elexon') ? JSON.stringify({ data: [{ startTime: '2026-04-29T23:00:00Z', price: 86.12, volume: 1000 }, { startTime: '2026-04-29T23:30:00Z', price: 80, volume: 900 }] }) : undefined));
    expect((await x.gridPrice({ node_or_zone: 'GB', interval_start: '2026-04-30' })).body).toMatchObject({ lmp_usd_per_mwh: 86.12, currency: 'GBP' });
  });
});

describe('reserve fallbacks', () => {
  it('reads USDC from Circle, not the bridged USDC.e feed', async () => {
    const x = xd((u) => (u.includes('reference-data-directory') ? JSON.stringify([{ name: 'USDC.e Proof of Reserves', proxyAddress: '0x1', decimals: 6 }]) : u.includes('api.circle.com') ? JSON.stringify({ data: [{ symbol: 'USDC', name: 'USD Coin', totalAmount: '100.5', chains: [{ updateDate: '2026-12-28T00:00:00Z' }] }] }) : undefined));
    expect((await x.reserve({ asset: 'USDC' })).body).toMatchObject({ attested_reserve: 100500000, feed: 'Circle USDC circulation' });
  });
});
