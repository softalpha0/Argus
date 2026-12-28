import { describe, expect, it } from 'vitest';
import { BusinessData, abnOk, cardNetwork, cheOk, gbVatOk, haversineKm, luhn, noOrgOk, parseRss, pickPair } from '../src/telegraph/businessData.js';

const NOW = Date.parse('2026-12-28T12:00:00Z');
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
const bd = (h: (url: string) => unknown) => new BusinessData({ fetchFn: fake(h), now: () => NOW });

describe('helpers', () => {
  it('names card networks from IIN ranges', () => {
    expect(cardNetwork('457173')).toBe('Visa');
    expect(cardNetwork('539981')).toBe('Mastercard');
    expect(cardNetwork('222100')).toBe('Mastercard');
    expect(cardNetwork('371449')).toBe('American Express');
    expect(cardNetwork('601100')).toBe('Discover');
    expect(cardNetwork('353011')).toBe('JCB');
    expect(cardNetwork('220012')).toBe('Mir');
    expect(cardNetwork('506099')).toBe('Verve');
    expect(cardNetwork('620000')).toBe('UnionPay');
    expect(cardNetwork('900000')).toBeNull();
  });
  it('runs Luhn', () => {
    expect(luhn('4111111111111111')).toBe(true);
    expect(luhn('4111111111111112')).toBe(false);
  });
  it('checks tax-number check digits', () => {
    expect(gbVatOk('220430231')).toBe(true);
    expect(gbVatOk('220430232')).toBe(false);
    expect(noOrgOk('923609016')).toBe(true);
    expect(noOrgOk('923609017')).toBe(false);
    expect(abnOk('53102443916')).toBe(true);
    expect(abnOk('53102443917')).toBe(false);
    expect(cheOk('116281710')).toBe(true);
    expect(cheOk('116281711')).toBe(false);
  });
  it('measures straight-line distance', () => {
    expect(haversineKm(51.5074, -0.1278, 48.8566, 2.3522)).toBeGreaterThan(340);
    expect(haversineKm(51.5074, -0.1278, 48.8566, 2.3522)).toBeLessThan(345);
  });
  it('reads a Google News feed', () => {
    const xml = '<rss><channel><item><title>Big news &amp; more - Reuters</title><link>https://n/1</link><pubDate>Mon, 28 Dec 2026 10:00:00 GMT</pubDate><source url="https://reuters.com">Reuters</source></item></channel></rss>';
    expect(parseRss(xml)).toEqual([{ title: 'Big news & more', link: 'https://n/1', source: 'Reuters', published: '2026-12-28T10:00:00.000Z' }]);
  });
});

describe('card BIN', () => {
  const handy = { Status: 'SUCCESS', Scheme: 'VISA', Type: 'DEBIT', Issuer: 'JYSKE BANK A/S', CardTier: 'VISA CLASSIC', Country: { Name: 'Denmark' } };
  it('answers network, bank, country and type', async () => {
    const r = await bd((u) => (u.includes('handyapi') ? handy : undefined)).cardBin({ bin: 45717360 });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ bin: '45717360', network: 'Visa', issuing_bank: 'Jyske Bank A/S', issuing_country: 'Denmark', card_type: 'debit', valid: true });
  });
  it('falls back to binlist, then to IIN ranges alone', async () => {
    const r = await bd((u) => (u.includes('handyapi') ? { Status: 'NOT FOUND' } : u.includes('binlist') ? { scheme: 'mastercard', type: 'credit', bank: { name: 'Bank X' }, country: { name: 'Malaysia' } } : undefined)).cardBin({ bin: '539981' });
    expect(r.body).toMatchObject({ network: 'Mastercard', issuing_bank: 'Bank X', valid: true });
    const r2 = await bd(() => undefined).cardBin({ bin: '539981' });
    expect(r2.body).toMatchObject({ network: 'Mastercard', issuing_bank: null, valid: true });
  });
  it('rejects a prefix no network or registry knows', async () => {
    const r = await bd(() => ({ Status: 'NOT FOUND' })).cardBin({ bin: '900000' });
    expect(r.body).toMatchObject({ valid: false, network: null });
  });
  it('Luhn-checks a full number and never echoes it', async () => {
    const r = await bd(() => handy).cardBin({ bin: '4111111111111112' });
    expect(r.body.valid).toBe(false);
    expect(JSON.stringify(r.body)).not.toContain('4111111111111112');
  });
  it('rejects junk', async () => {
    expect((await bd(() => handy).cardBin({ bin: 'abc' })).status).toBe(400);
  });
});

describe('VAT check', () => {
  it('confirms an EU number with VIES name and address', async () => {
    const r = await bd((u) => (u.includes('/ms/IE/vat/6388047V') ? { isValid: true, userError: 'VALID', name: 'GOOGLE IRELAND LIMITED', address: '3RD FLOOR, GORDON HOUSE\nDUBLIN 4' } : undefined)).vatCheck({ vendor: 'Google Ireland Limited', vat_number: 'IE 6388047V' });
    expect(r.body).toMatchObject({ valid: true, registered_name: 'GOOGLE IRELAND LIMITED', registered_address: '3RD FLOOR, GORDON HOUSE, DUBLIN 4', country: 'IE' });
    expect(String(r.body.answer)).toContain('matches');
  });
  it('reports an invalid EU number', async () => {
    const r = await bd(() => ({ isValid: false, userError: 'INVALID', name: '---', address: '---' })).vatCheck({ vendor: 'Fake GmbH', vat_number: 'DE000000000' });
    expect(r.body).toMatchObject({ valid: false, registered_name: null });
  });
  it('returns 503 when a member state is down', async () => {
    const r = await bd(() => ({ isValid: false, userError: 'MS_UNAVAILABLE' })).vatCheck({ vendor: 'X', vat_number: 'FR40303265045' });
    expect(r.status).toBe(503);
  });
  it('maps GR to EL and guesses a missing prefix from the legal form', async () => {
    const seen: string[] = [];
    const h = (u: string) => (seen.push(u), { isValid: true, userError: 'VALID', name: '---', address: '---' });
    await bd(h).vatCheck({ vendor: 'X', vat_number: 'GR094014201' });
    await bd(h).vatCheck({ vendor: 'Siemens AG', vat_number: '129274202' });
    expect(seen.some((u) => u.includes('/ms/EL/vat/094014201'))).toBe(true);
    expect(seen.some((u) => u.includes('/ms/DE/vat/129274202'))).toBe(true);
  });
  it('checks Norway against Brønnøysund', async () => {
    const r = await bd(() => ({ navn: 'EQUINOR ASA', registrertIMvaregisteret: true, forretningsadresse: { adresse: ['Forusbeen 50'], postnummer: '4035', poststed: 'STAVANGER' } })).vatCheck({ vendor: 'Equinor ASA', vat_number: 'NO923609016MVA' });
    expect(r.body).toMatchObject({ valid: true, registered_name: 'EQUINOR ASA', registered_address: 'Forusbeen 50, 4035 STAVANGER' });
  });
  it('uses check digits for the UK and says the register was not read', async () => {
    const ok = await bd(() => undefined).vatCheck({ vendor: 'Tesco PLC', vat_number: 'GB220430231' });
    expect(ok.body).toMatchObject({ valid: true, registered_name: null });
    expect(ok.body.confidence).toBeLessThan(0.7);
    const bad = await bd(() => undefined).vatCheck({ vendor: 'Tesco PLC', vat_number: 'GB220430232' });
    expect(bad.body.valid).toBe(false);
  });
  it('asks for a prefix when it cannot tell the country', async () => {
    expect((await bd(() => undefined).vatCheck({ vendor: 'Acme', vat_number: '12345' })).status).toBe(422);
  });
});

describe('route ETA', () => {
  it('pairs ambiguous names that sit close together', () => {
    const zocalo = [{ lat: 19.0, lon: -104.3, name: 'Zocalo, Manzanillo', imp: 0.5 }, { lat: 19.4326, lon: -99.1331, name: 'Zocalo, Mexico City', imp: 0.47 }];
    const park = [{ lat: 18.91, lon: -99.2, name: 'Chapultepec, Cuernavaca', imp: 0.3 }, { lat: 19.42, lon: -99.18, name: 'Chapultepec, Mexico City', imp: 0.3 }];
    const [a, b] = pickPair(zocalo, park);
    expect(a.name).toBe('Zocalo, Mexico City');
    expect(b.name).toBe('Chapultepec, Mexico City');
  });
  it('drops words a gazetteer does not index', async () => {
    const seen: string[] = [];
    const r = await bd((u) => {
      seen.push(u);
      if (u.includes('osrm')) return { code: 'Ok', routes: [{ duration: 6987, distance: 136900 }], waypoints: [] };
      if (u.includes('nominatim')) return u.includes('Townsite') ? [] : [u.includes('Calgary') ? { lat: '51.12', lon: '-114.01', display_name: 'Calgary International Airport' } : { lat: '51.175', lon: '-115.57', display_name: 'Banff, Alberta, Canada' }];
      return undefined;
    }).routeEta({ origin: 'Calgary International Airport', destination: 'Banff Townsite' });
    expect(r.body).toMatchObject({ duration: 6987 });
    expect(seen.some((u) => u.includes('q=Banff&'))).toBe(true);
  }, 15000);
  const geo = (u: string) =>
    u.includes('nominatim') ? [u.includes('London') ? { lat: '51.5074', lon: '-0.1278', display_name: 'London, Greater London, England, United Kingdom' } : { lat: '53.4808', lon: '-2.2426', display_name: 'Manchester, Greater Manchester, England' }] : undefined;
  it('returns duration in seconds', async () => {
    const r = await bd((u) => (u.includes('osrm') ? { code: 'Ok', routes: [{ duration: 14614.3, distance: 320858.5 }], waypoints: [{ distance: 1 }, { distance: 2 }] } : geo(u))).routeEta({ origin: 'London', destination: 'Manchester' });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ duration: 14614, duration_minutes: 244, distance_km: 320.9 });
  });
  it('refuses a route across the sea', async () => {
    const r = await bd((u) => (u.includes('osrm') ? { code: 'Ok', routes: [{ duration: 1000, distance: 1000 }], waypoints: [{ distance: 1 }, { distance: 90000 }] } : geo(u))).routeEta({ origin: 'London', destination: 'Manchester' });
    expect(r.status).toBe(422);
  });
  it('takes coordinates directly', async () => {
    const r = await bd((u) => (u.includes('osrm') ? { code: 'Ok', routes: [{ duration: 600, distance: 13000 }], waypoints: [] } : undefined)).routeEta({ origin: '52.52,13.405', destination: '52.45,13.30' });
    expect(r.body).toMatchObject({ duration: 600 });
  });
});

describe('headlines', () => {
  const rss = (n: number) => ({ status: 200, raw: `<rss><channel>${Array.from({ length: n }, (_, i) => `<item><title>Story ${i} - Pub${i}</title><link>https://n/${i}</link><pubDate>Mon, 28 Dec 2026 ${String(10 - i).padStart(2, '0')}:00:00 GMT</pubDate><source url="https://p">Pub${i}</source></item>`).join('')}</channel></rss>` });
  it('lists the last day, newest first', async () => {
    const r = await bd(() => rss(4)).headlines({ topic: 'bitcoin' });
    expect(r.body).toMatchObject({ window: 'last 24 hours', top_headline: 'Story 0', count: 4 });
    expect(r.body.urls).toEqual(['https://n/0', 'https://n/1', 'https://n/2', 'https://n/3']);
  });
  it('widens to a week when the day is thin', async () => {
    const r = await bd((u) => (u.includes('when%3A1d') ? rss(1) : rss(5))).headlines({ topic: 'Tuvalu' });
    expect(r.body).toMatchObject({ window: 'last 7 days', count: 5 });
  });
  it('falls back to the latest coverage for a stale topic', async () => {
    const r = await bd((u) => (u.includes('when%3A') ? rss(0) : rss(2))).headlines({ topic: 'old story' });
    expect(r.body).toMatchObject({ count: 2 });
    expect(String(r.body.window)).toContain('most recent');
  });
  it('adds Wikipedia background when a page title matches the query', async () => {
    const r = await bd((u: string) => (u.includes('search/title') ? { status: 200, raw: JSON.stringify({ pages: [{ key: '2024_Hualien_earthquake', title: '2024 Hualien earthquake' }] }) } : u.includes('page/summary') ? { status: 200, raw: JSON.stringify({ extract: 'A magnitude 7.4 earthquake struck Hualien on 3 April 2024.', type: 'standard' }) } : rss(4))).newsSearch({ query: '2024 Hualien, Taiwan earthquake' });
    expect(String(r.body.answer)).toContain('magnitude 7.4');
  });
  it('answers a news search with a short brief', async () => {
    const r = await bd(() => rss(4)).newsSearch({ query: 'bitcoin' });
    expect(r.body).toMatchObject({ result_count: 4 });
    expect(String(r.body.brief).length).toBeLessThanOrEqual(80);
    expect((r.body.sources as string[]).length).toBe(4);
  });
  it('404s with no news', async () => {
    expect((await bd(() => rss(0)).headlines({ topic: 'zzzz' })).status).toBe(404);
  });
});
