import { describe, expect, it } from 'vitest';
import Fastify from 'fastify';
import pino from 'pino';
import { PublicIntel, cveId, hostName, isPublicIp, registerPublicIntelMiners, type TlsProbe } from '../src/telegraph/publicIntel.js';

type Route = (url: string) => { status: number; body: unknown } | Error;
const fakeFetch = (route: Route): typeof fetch =>
  (async (input: string | URL | Request) => {
    const r = route(String(input));
    if (r instanceof Error) throw r;
    return new Response(JSON.stringify(r.body), { status: r.status, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
const NOW = Date.parse('2026-12-26T23:30:00Z');

describe('input checks', () => {
  it('accepts public hostnames and CVE ids, refuses internal addresses', () => {
    expect(hostName('https://GitHub.com/path')).toBe('github.com');
    expect(hostName('expired.badssl.com')).toBe('expired.badssl.com');
    expect(hostName('localhost')).toBeNull();
    expect(hostName('10.0.0.1')).toBeNull();
    expect(isPublicIp('140.82.112.3')).toBe(true);
    for (const ip of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '::1', 'fd00::1', '::ffff:10.0.0.1']) expect(isPublicIp(ip)).toBe(false);
    expect(cveId('cve-2021-44228')).toBe('CVE-2021-44228');
    expect(cveId('CVE 2017 0144')).toBe('CVE-2017-0144');
    expect(cveId('log4shell')).toBeNull();
  });
});

describe('crypto price', () => {
  it('answers from Yahoo, falls back to CoinPaprika, refuses unknown symbols', async () => {
    const yahoo = new PublicIntel({ now: () => NOW, fetchFn: fakeFetch(() => ({ status: 200, body: { chart: { result: [{ meta: { regularMarketPrice: 0.80293, currency: 'USD', instrumentType: 'CRYPTOCURRENCY' } }] } } })) });
    expect((await yahoo.cryptoPrice('xrp')).body).toMatchObject({ symbol: 'XRP', price_usd: 0.80293, source: 'Yahoo Finance', confidence: 1 });
    const paprika = new PublicIntel({
      fetchFn: fakeFetch((u) =>
        u.includes('coinpaprika')
          ? { status: 200, body: [{ symbol: 'BNB', rank: 4, name: 'BNB', quotes: { USD: { price: 466.1 } } }, { symbol: 'BNB', rank: 900, name: 'Fake', quotes: { USD: { price: 1 } } }] }
          : { status: 500, body: {} },
      ),
    });
    expect((await paprika.cryptoPrice('BNB-USD')).body).toMatchObject({ price_usd: 466.1, source: 'CoinPaprika', confidence: 0.9 });
    expect((await paprika.cryptoPrice('NOPE')).status).toBe(404);
    expect((await paprika.cryptoPrice('')).status).toBe(400);
  });
});

describe('weather', () => {
  it('geocodes then reads Open-Meteo, and falls back to MET Norway', async () => {
    const geo = { status: 200, body: { results: [{ latitude: 51.5085, longitude: -0.1257, name: 'London', country: 'United Kingdom' }] } };
    const om = new PublicIntel({ now: () => NOW, fetchFn: fakeFetch((u) => (u.includes('geocoding') ? geo : { status: 200, body: { current: { temperature_2m: 6.94, time: '2026-12-26T23:15' } } })) });
    expect((await om.weather('London')).body).toMatchObject({ location: 'London, United Kingdom', temperature_c: 6.9, source: 'Open-Meteo', confidence: 1 });
    const met = new PublicIntel({
      now: () => NOW,
      fetchFn: fakeFetch((u) => {
        if (u.includes('geocoding')) return geo;
        if (u.includes('open-meteo')) return { status: 429, body: { error: true } };
        return { status: 200, body: { properties: { timeseries: [{ time: '2026-12-26T22:00:00Z', data: { instant: { details: { air_temperature: 6.4 } } } }, { time: '2026-12-27T05:00:00Z', data: { instant: { details: { air_temperature: 2 } } } }] } } };
      }),
    });
    expect((await met.weather('London')).body).toMatchObject({ temperature_c: 6.4, source: 'MET Norway', confidence: 0.9 });
  });

  it('takes coordinates directly and refuses places that do not exist', async () => {
    const p = new PublicIntel({ fetchFn: fakeFetch((u) => (u.includes('geocoding') || u.includes('nominatim') ? { status: 200, body: u.includes('nominatim') ? [] : { results: [] } } : { status: 200, body: { current: { temperature_2m: 8.9 } } })) });
    expect((await p.weather('24.86, 67.01')).body).toMatchObject({ temperature_c: 8.9, latitude: 24.86 });
    expect((await p.weather('Qwertyville Zzz')).status).toBe(404);
  });
});

describe('TLS certificate', () => {
  const probe = (r: Partial<Awaited<ReturnType<TlsProbe>>>): TlsProbe => async () => ({ authorized: true, error: null, validTo: '2027-02-01T00:00:00.000Z', issuer: 'DigiCert', subject: 'github.com', ...r });
  const pub = async () => ['140.82.112.3'];
  it('is valid only when trusted and in date, and says why not', async () => {
    expect((await new PublicIntel({ now: () => NOW, resolve: pub, tlsProbe: probe({}) }).tlsCert('github.com')).body).toMatchObject({ certificate_valid: true, issuer: 'DigiCert' });
    const expired = await new PublicIntel({ now: () => NOW, resolve: pub, tlsProbe: probe({ authorized: false, error: 'CERT_HAS_EXPIRED', validTo: '2015-04-12T23:59:59.000Z' }) }).tlsCert('expired.badssl.com');
    expect(expired.body).toMatchObject({ certificate_valid: false, error_code: 'CERT_HAS_EXPIRED' });
    const self = await new PublicIntel({ now: () => NOW, resolve: pub, tlsProbe: probe({ authorized: false, error: 'DEPTH_ZERO_SELF_SIGNED_CERT' }) }).tlsCert('self-signed.badssl.com');
    expect(self.body).toMatchObject({ certificate_valid: false, error_code: 'DEPTH_ZERO_SELF_SIGNED_CERT' });
  });

  it('refuses hosts that resolve to private addresses, and reports handshake failures', async () => {
    const priv = new PublicIntel({ resolve: async () => ['10.0.0.5'], tlsProbe: probe({}) });
    expect((await priv.tlsCert('internal.example.com')).status).toBe(400);
    const dead = new PublicIntel({ resolve: pub, tlsProbe: async () => { throw new Error('ECONNREFUSED'); } });
    expect((await dead.tlsCert('example.com')).status).toBe(503);
    const nx = new PublicIntel({ resolve: async () => { throw new Error('ENOTFOUND'); } });
    expect((await nx.tlsCert('no-such-host.example')).status).toBe(404);
  });
});

describe('CVE score', () => {
  const nvd = { status: 200, body: { vulnerabilities: [{ cve: { published: '2017-03-17', descriptions: [{ lang: 'en', value: 'SMBv1 RCE' }], metrics: { cvssMetricV31: [{ source: 'secure@microsoft.com', type: 'Secondary', cvssData: { baseScore: 8.1, version: '3.1' } }, { source: 'nvd@nist.gov', type: 'Primary', cvssData: { baseScore: 8.8, version: '3.1', baseSeverity: 'HIGH' } }] } } }] } };
  it("prefers NVD's own v3.1 score and caches it", async () => {
    let calls = 0;
    const p = new PublicIntel({ now: () => NOW, fetchFn: fakeFetch(() => (calls++, nvd)) });
    expect((await p.cve('cve-2017-0144')).body).toMatchObject({ cve_id: 'CVE-2017-0144', cvss_score: 8.8, severity: 'HIGH', scored_by: 'nvd@nist.gov', source: 'NVD' });
    await p.cve('CVE-2017-0144');
    expect(calls).toBe(1);
  });

  it('falls back to the CVE record via CIRCL, and refuses unknown CVEs', async () => {
    const circl = new PublicIntel({
      fetchFn: fakeFetch((u) => (u.includes('nvd.nist.gov') ? new Error('down') : { status: 200, body: { containers: { cna: { metrics: [{ cvssV3_1: { baseScore: 10, baseSeverity: 'CRITICAL', vectorString: 'CVSS:3.1/AV:N' } }] } } } })),
    });
    expect((await circl.cve('CVE-2024-3094')).body).toMatchObject({ cvss_score: 10, source: 'CIRCL Vulnerability-Lookup', confidence: 0.9 });
    const none = new PublicIntel({ fetchFn: fakeFetch(() => ({ status: 200, body: { vulnerabilities: [] } })) });
    expect((await none.cve('CVE-1999-99999')).status).toBe(404);
    expect((await none.cve('nope')).status).toBe(400);
  });
});

describe('registerPublicIntelMiners', () => {
  it('serves the four endpoints without a key, with parameter aliases, and the YAMLs', async () => {
    const app = Fastify();
    const p = new PublicIntel({
      resolve: async () => ['140.82.112.3'],
      tlsProbe: async () => ({ authorized: true, error: null, validTo: '2099-01-01T00:00:00.000Z', issuer: 'X', subject: 'github.com' }),
      fetchFn: fakeFetch((u) => (u.includes('chart') ? { status: 200, body: { chart: { result: [{ meta: { regularMarketPrice: 49251.83, currency: 'USD', instrumentType: 'CRYPTOCURRENCY' } }] } } } : { status: 404, body: {} })),
    });
    registerPublicIntelMiners(app, p, { yamls: { 'miner-cve.yaml': 'version: "1"\n' }, logger: pino({ level: 'silent' }) });
    expect((await app.inject({ url: '/telegraph/miner/crypto-price?symbol=BTC' })).json().price_usd).toBe(49251.83);
    expect((await app.inject({ url: '/telegraph/miner/tls-cert?domain=github.com' })).json().certificate_valid).toBe(true);
    expect((await app.inject({ method: 'POST', url: '/telegraph/miner/tls-cert', payload: { host: 'github.com' } })).statusCode).toBe(200);
    expect((await app.inject({ url: '/telegraph/miner-cve.yaml' })).statusCode).toBe(200);
    expect((await app.inject({ url: '/telegraph/miner-weather.yaml' })).statusCode).toBe(404);
    expect((await app.inject({ url: '/telegraph/miner/public-intel/health' })).json().auth).toBe('none');
  });
});
