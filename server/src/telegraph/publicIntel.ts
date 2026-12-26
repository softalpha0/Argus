import type { FastifyInstance, FastifyReply } from 'fastify';
import type { Logger } from 'pino';
import fs from 'node:fs';
import path from 'node:path';
import tls from 'node:tls';
import dns from 'node:dns/promises';
import net from 'node:net';
import { makeRateLimiter } from './miner.js';

/**
 * Argus public-intel miners: four more exact-answer Telegraph intents, all keyless.
 *   CRYPTO_PRICE_USD           GET /telegraph/miner/crypto-price?symbol=BTC          -> price_usd
 *   WEATHER_CHECK_TEMPERATURE  GET /telegraph/miner/weather?location=London          -> temperature_c
 *   SSL_VERIFICATION_CERT      GET /telegraph/miner/tls-cert?host=github.com         -> certificate_valid
 *   CVE_LOOKUP_CVSS            GET /telegraph/miner/cve?cve_id=CVE-2021-44228        -> cvss_score
 * Each names its source and falls back to a second one where there is one. Nothing is guessed.
 */

const UA = 'ArgusMiner/1.0 (+https://github.com/softalpha0/Argus)';
const YAHOO_HOSTS = ['https://query1.finance.yahoo.com', 'https://query2.finance.yahoo.com'];
const COINPAPRIKA = 'https://api.coinpaprika.com/v1/tickers?limit=300';
const OM_GEO = 'https://geocoding-api.open-meteo.com/v1/search';
const OM_FORECAST = 'https://api.open-meteo.com/v1/forecast';
const NOMINATIM = 'https://nominatim.openstreetmap.org/search';
const METNO = 'https://api.met.no/weatherapi/locationforecast/2.0/compact';
const WTTR = 'https://wttr.in';
const NVD = 'https://services.nvd.nist.gov/rest/json/cves/2.0';
const CIRCL = 'https://cve.circl.lu/api/cve';

type Fetch = typeof fetch;
type Result = { status: number; body: Record<string, unknown> };
const err = (status: number, error: string): Result => ({ status, body: { error } });
const round = (x: number, dp: number) => Math.round(x * 10 ** dp) / 10 ** dp;
const num = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);

/** Can a TLS check reach this address? Refuses loopback, private, link-local and similar ranges. */
export function isPublicIp(ip: string): boolean {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number) as [number, number];
    if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
    if (a === 100 && b >= 64 && b <= 127) return false;
    if (a === 169 && b === 254) return false;
    if (a === 172 && b >= 16 && b <= 31) return false;
    if (a === 192 && b === 168) return false;
    return true;
  }
  if (net.isIPv6(ip)) {
    const s = ip.toLowerCase();
    if (s === '::' || s === '::1' || s.startsWith('fc') || s.startsWith('fd') || s.startsWith('fe8') || s.startsWith('fe9') || s.startsWith('fea') || s.startsWith('feb')) return false;
    if (s.startsWith('::ffff:')) return isPublicIp(s.slice(7));
    return true;
  }
  return false;
}

export function hostName(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  let s = raw.trim().toLowerCase();
  s = s.replace(/^https?:\/\//, '').replace(/[/?#].*$/, '').replace(/:\d+$/, '').replace(/\.$/, '');
  if (s.length > 253 || net.isIP(s)) return null;
  return /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(s) ? s : null;
}

export function cveId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const m = raw.trim().toUpperCase().match(/^CVE[-_ ]?(\d{4})[-_ ]?(\d{4,7})$/);
  return m ? `CVE-${m[1]}-${m[2]}` : null;
}

export interface TlsProbe {
  (host: string, address: string, timeoutMs: number): Promise<{ authorized: boolean; error: string | null; validTo: string | null; issuer: string | null; subject: string | null }>;
}

const first = (v: string | string[] | undefined): string | null => (Array.isArray(v) ? (v[0] ?? null) : (v ?? null));

const realTlsProbe: TlsProbe = (host, address, timeoutMs) =>
  new Promise((resolve, reject) => {
    const sock = tls.connect({ host: address, port: 443, servername: host, rejectUnauthorized: false, timeout: timeoutMs });
    const done = (fn: () => void) => {
      sock.removeAllListeners();
      sock.destroy();
      fn();
    };
    sock.once('secureConnect', () => {
      const c = sock.getPeerCertificate();
      const out = {
        authorized: sock.authorized,
        error: sock.authorizationError ? String(sock.authorizationError) : null,
        validTo: c?.valid_to ? new Date(c.valid_to).toISOString() : null,
        issuer: first(c?.issuer?.O ?? c?.issuer?.CN),
        subject: first(c?.subject?.CN),
      };
      done(() => resolve(out));
    });
    sock.once('timeout', () => done(() => reject(new Error('TLS handshake timed out'))));
    sock.once('error', (e) => done(() => reject(e)));
  });

export class PublicIntel {
  private readonly fetchFn: Fetch;
  private readonly now: () => number;
  private readonly timeoutMs: number;
  private readonly tlsProbe: TlsProbe;
  private readonly resolve: (host: string) => Promise<string[]>;
  private paprika: { at: number; list: { symbol: string; rank: number; name: string; price: number }[] } | null = null;
  private readonly cveCache = new Map<string, { at: number; body: Record<string, unknown> }>();
  private readonly geoCache = new Map<string, { lat: number; lon: number; name: string }>();

  constructor(
    opts: { fetchFn?: Fetch; now?: () => number; timeoutMs?: number; tlsProbe?: TlsProbe; resolve?: (host: string) => Promise<string[]> } = {},
  ) {
    this.fetchFn = opts.fetchFn ?? fetch;
    this.now = opts.now ?? Date.now;
    this.timeoutMs = opts.timeoutMs ?? 8000;
    this.tlsProbe = opts.tlsProbe ?? realTlsProbe;
    this.resolve = opts.resolve ?? (async (h) => (await dns.lookup(h, { all: true })).map((a) => a.address));
  }

  private async json(url: string): Promise<{ status: number; body: unknown }> {
    const r = await this.fetchFn(url, { headers: { 'user-agent': UA, accept: 'application/json' }, signal: AbortSignal.timeout(this.timeoutMs) });
    let body: unknown = null;
    try {
      body = await r.json();
    } catch {
      /* not JSON */
    }
    return { status: r.status, body };
  }

  private asOf() {
    return new Date(this.now()).toISOString();
  }

  // ---- CRYPTO_PRICE_USD ----
  async cryptoPrice(raw: unknown): Promise<Result> {
    const sym = typeof raw === 'string' ? raw.trim().toUpperCase().replace(/[-/]?USDT?$/, '') : '';
    if (!/^[A-Z0-9]{2,10}$/.test(sym)) return err(400, 'symbol must be a token symbol such as BTC');
    for (const host of YAHOO_HOSTS) {
      try {
        const r = await this.json(`${host}/v8/finance/chart/${sym}-USD?range=1d&interval=1d`);
        const meta = (r.body as { chart?: { result?: { meta?: { regularMarketPrice?: number; currency?: string; instrumentType?: string } }[] } })?.chart?.result?.[0]?.meta;
        if (r.status === 200 && meta?.currency === 'USD' && meta.instrumentType === 'CRYPTOCURRENCY' && num(meta.regularMarketPrice) && meta.regularMarketPrice > 0) {
          const p = meta.regularMarketPrice;
          return this.cryptoOk(sym, p, 'Yahoo Finance', `https://finance.yahoo.com/quote/${sym}-USD`, 1);
        }
        if (r.status === 404) break;
      } catch {
        /* next host */
      }
    }
    try {
      if (!this.paprika || this.now() - this.paprika.at > 2 * 60_000) {
        const r = await this.json(COINPAPRIKA);
        const list = Array.isArray(r.body)
          ? (r.body as { symbol: string; rank: number; name: string; quotes?: { USD?: { price?: number } } }[])
              .filter((t) => num(t.quotes?.USD?.price))
              .map((t) => ({ symbol: t.symbol.toUpperCase(), rank: t.rank, name: t.name, price: t.quotes!.USD!.price! }))
          : null;
        if (r.status === 200 && list?.length) this.paprika = { at: this.now(), list };
      }
      if (this.paprika) {
        const hit = this.paprika.list.filter((t) => t.symbol === sym).sort((a, b) => a.rank - b.rank)[0];
        if (!hit) return err(404, `${sym} is not a token in the top 300 by market cap (Yahoo Finance and CoinPaprika have no USD price for it)`);
        return this.cryptoOk(sym, hit.price, 'CoinPaprika', `https://coinpaprika.com/coin/${sym.toLowerCase()}`, 0.9);
      }
    } catch {
      /* both down */
    }
    return err(503, `No USD price for ${sym} right now: Yahoo Finance and CoinPaprika are both unavailable`);
  }

  private cryptoOk(sym: string, p: number, source: string, url: string, confidence: number): Result {
    const price = p >= 1 ? round(p, 4) : Number(p.toPrecision(6));
    return {
      status: 200,
      body: {
        symbol: sym,
        price_usd: price,
        currency: 'USD',
        source,
        as_of: this.asOf(),
        answer: `${sym} is trading at US$${price}.`,
        confidence,
        explanation: confidence === 1 ? `Live ${sym}-USD price from Yahoo Finance.` : `Yahoo Finance was unavailable, so this is CoinPaprika's USD price for ${sym}.`,
        source_url: url,
      },
    };
  }

  // ---- WEATHER_CHECK_TEMPERATURE ----
  private async geocode(q: string): Promise<{ lat: number; lon: number; name: string } | 'notfound' | null> {
    const ll = q.match(/^\s*(-?\d{1,2}(?:\.\d+)?)\s*,\s*(-?\d{1,3}(?:\.\d+)?)\s*$/);
    if (ll) {
      const lat = Number(ll[1]);
      const lon = Number(ll[2]);
      return Math.abs(lat) <= 90 && Math.abs(lon) <= 180 ? { lat, lon, name: `${lat},${lon}` } : 'notfound';
    }
    const key = q.toLowerCase();
    const cached = this.geoCache.get(key);
    if (cached) return cached;
    let reached = false;
    try {
      const r = await this.json(`${OM_GEO}?name=${encodeURIComponent(q)}&count=1&language=en&format=json`);
      if (r.status === 200) {
        reached = true;
        const g = (r.body as { results?: { latitude: number; longitude: number; name: string; country?: string }[] })?.results?.[0];
        if (g) {
          const out = { lat: g.latitude, lon: g.longitude, name: g.country ? `${g.name}, ${g.country}` : g.name };
          this.geoCache.set(key, out);
          return out;
        }
      }
    } catch {
      /* try Nominatim */
    }
    try {
      const r = await this.json(`${NOMINATIM}?q=${encodeURIComponent(q)}&format=json&limit=1`);
      if (r.status === 200) {
        reached = true;
        const g = (r.body as { lat: string; lon: string; display_name: string }[])?.[0];
        if (g) {
          const out = { lat: Number(g.lat), lon: Number(g.lon), name: g.display_name.split(',').slice(0, 2).join(',').trim() };
          this.geoCache.set(key, out);
          return out;
        }
      }
    } catch {
      /* unreachable */
    }
    return reached ? 'notfound' : null;
  }

  async weather(raw: unknown): Promise<Result> {
    const q = typeof raw === 'string' ? raw.trim() : '';
    if (!q || q.length > 120) return err(400, 'location must be a place name or latitude,longitude');
    const geo = await this.geocode(q);
    if (geo === 'notfound') return err(404, `No place called "${q}" was found`);
    if (!geo) return err(503, 'The place lookup services are unavailable right now');
    const ok = (t: number, source: string, url: string, confidence: number, obs: string | null) => ({
      status: 200,
      body: {
        location: geo.name,
        latitude: round(geo.lat, 4),
        longitude: round(geo.lon, 4),
        temperature_c: round(t, 1),
        source,
        observed_at: obs,
        as_of: this.asOf(),
        answer: `It is ${round(t, 1)} °C in ${geo.name}.`,
        confidence,
        explanation: `Current air temperature at 2 m for ${geo.name} (${round(geo.lat, 2)}, ${round(geo.lon, 2)}) from ${source}.`,
        source_url: url,
      },
    });
    try {
      const url = `${OM_FORECAST}?latitude=${geo.lat}&longitude=${geo.lon}&current=temperature_2m`;
      const r = await this.json(url);
      const c = (r.body as { current?: { temperature_2m?: number; time?: string } })?.current;
      if (r.status === 200 && num(c?.temperature_2m)) return ok(c.temperature_2m, 'Open-Meteo', url, 1, c.time ?? null);
    } catch {
      /* next */
    }
    try {
      const url = `${METNO}?lat=${round(geo.lat, 4)}&lon=${round(geo.lon, 4)}`;
      const r = await this.json(url);
      const ts = (r.body as { properties?: { timeseries?: { time: string; data: { instant: { details: { air_temperature?: number } } } }[] } })?.properties?.timeseries;
      if (r.status === 200 && ts?.length) {
        const nowMs = this.now();
        const best = ts.reduce((a, b) => (Math.abs(Date.parse(b.time) - nowMs) < Math.abs(Date.parse(a.time) - nowMs) ? b : a));
        const t = best.data.instant.details.air_temperature;
        if (num(t)) return ok(t, 'MET Norway', url, 0.9, best.time);
      }
    } catch {
      /* next */
    }
    try {
      const url = `${WTTR}/${geo.lat},${geo.lon}?format=j1`;
      const r = await this.json(url);
      const t = Number((r.body as { current_condition?: { temp_C?: string }[] })?.current_condition?.[0]?.temp_C);
      if (r.status === 200 && Number.isFinite(t)) return ok(t, 'wttr.in', url, 0.8, null);
    } catch {
      /* all down */
    }
    return err(503, `No current temperature for ${geo.name}: Open-Meteo, MET Norway and wttr.in are all unavailable`);
  }

  // ---- SSL_VERIFICATION_CERT ----
  async tlsCert(raw: unknown): Promise<Result> {
    const host = hostName(raw);
    if (!host) return err(400, 'host must be a public hostname such as github.com');
    let addrs: string[];
    try {
      addrs = await this.resolve(host);
    } catch {
      return err(404, `${host} does not resolve in DNS`);
    }
    const addr = addrs.find(isPublicIp);
    if (!addr) return err(400, `${host} does not resolve to a public address`);
    let p: Awaited<ReturnType<TlsProbe>>;
    try {
      p = await this.tlsProbe(host, addr, this.timeoutMs);
    } catch (e) {
      return err(503, `Could not complete a TLS handshake with ${host}:443 (${(e as Error).message})`);
    }
    const expired = p.validTo ? Date.parse(p.validTo) < this.now() : false;
    const valid = p.authorized && !expired;
    const why = valid
      ? `The certificate for ${host} chains to a trusted root, matches the hostname and is in date${p.validTo ? ` (expires ${p.validTo.slice(0, 10)})` : ''}.`
      : `The certificate for ${host} is not trusted: ${p.error ?? (expired ? 'CERT_HAS_EXPIRED' : 'verification failed')}.`;
    return {
      status: 200,
      body: {
        host,
        certificate_valid: valid,
        error_code: valid ? null : (p.error ?? (expired ? 'CERT_HAS_EXPIRED' : 'UNVERIFIED')),
        issuer: p.issuer,
        subject: p.subject,
        valid_to: p.validTo,
        as_of: this.asOf(),
        answer: valid ? `Yes, the TLS certificate of ${host} is valid and trusted.` : `No, the TLS certificate of ${host} is not valid.`,
        confidence: 1,
        explanation: `${why} Checked with a live TLS handshake to ${host}:443 against Node.js's Mozilla root store.`,
      },
    };
  }

  // ---- CVE_LOOKUP_CVSS ----
  async cve(raw: unknown): Promise<Result> {
    const id = cveId(raw);
    if (!id) return err(400, 'cve_id must look like CVE-2021-44228');
    const hit = this.cveCache.get(id);
    if (hit && this.now() - hit.at < 12 * 3600_000) return { status: 200, body: { ...hit.body, as_of: this.asOf() } };
    let nvdSaysNone = false;
    try {
      const r = await this.json(`${NVD}?cveId=${id}`);
      const v = (r.body as { vulnerabilities?: { cve: { published?: string; descriptions?: { lang: string; value: string }[]; metrics?: Record<string, { type?: string; source?: string; cvssData?: { baseScore?: number; version?: string; vectorString?: string; baseSeverity?: string } }[]> } }[] })?.vulnerabilities;
      if (r.status === 200 && Array.isArray(v)) {
        if (!v.length) return err(404, `${id} is not in the NVD`);
        const c = v[0]!.cve;
        const pick = (k: string) => {
          const list = c.metrics?.[k] ?? [];
          return list.find((x) => x.type === 'Primary' && num(x.cvssData?.baseScore)) ?? list.find((x) => num(x.cvssData?.baseScore));
        };
        const m = pick('cvssMetricV31') ?? pick('cvssMetricV30');
        if (m) {
          const body = {
            cve_id: id,
            cvss_score: m.cvssData!.baseScore!,
            cvss_version: m.cvssData!.version ?? '3.x',
            severity: m.cvssData!.baseSeverity ?? null,
            vector: m.cvssData!.vectorString ?? null,
            scored_by: m.source ?? null,
            published: c.published ?? null,
            description: c.descriptions?.find((d) => d.lang === 'en')?.value?.slice(0, 400) ?? null,
            source: 'NVD',
            as_of: this.asOf(),
            answer: `${id} has a CVSS v${m.cvssData!.version ?? '3'} base score of ${m.cvssData!.baseScore}${m.cvssData!.baseSeverity ? ` (${m.cvssData!.baseSeverity})` : ''}.`,
            confidence: 1,
            explanation: `CVSS v3 base score from the NIST National Vulnerability Database${m.type === 'Primary' ? ' (NVD’s own assessment)' : ` (scored by ${m.source})`}.`,
            source_url: `https://nvd.nist.gov/vuln/detail/${id}`,
          };
          this.cveCache.set(id, { at: this.now(), body });
          return { status: 200, body };
        }
        nvdSaysNone = true;
      }
    } catch {
      /* fall back to CIRCL */
    }
    try {
      const r = await this.json(`${CIRCL}/${id}`);
      type Met = { cvssV3_1?: { baseScore?: number; vectorString?: string; baseSeverity?: string }; cvssV3_0?: { baseScore?: number; vectorString?: string; baseSeverity?: string } };
      const ct = (r.body as { containers?: { cna?: { metrics?: Met[] }; adp?: { metrics?: Met[] }[] } })?.containers;
      if (r.status === 200 && ct) {
        const all: Met[] = [...(ct.cna?.metrics ?? []), ...(ct.adp ?? []).flatMap((a) => a.metrics ?? [])];
        const s = all.map((x) => x.cvssV3_1 ?? x.cvssV3_0).find((x) => num(x?.baseScore));
        if (s) {
          const body = {
            cve_id: id,
            cvss_score: s.baseScore!,
            cvss_version: s.vectorString?.startsWith('CVSS:3.0') ? '3.0' : '3.1',
            severity: s.baseSeverity ?? null,
            vector: s.vectorString ?? null,
            scored_by: 'CVE record (CNA/ADP)',
            published: null,
            description: null,
            source: 'CIRCL Vulnerability-Lookup',
            as_of: this.asOf(),
            answer: `${id} has a CVSS v3 base score of ${s.baseScore}.`,
            confidence: 0.9,
            explanation: `The NVD ${nvdSaysNone ? 'has no CVSS v3 score for it' : 'was unavailable'}, so this is the CVSS v3 score in the CVE record, via CIRCL.`,
            source_url: `https://cve.circl.lu/vuln/${id.toLowerCase()}`,
          };
          this.cveCache.set(id, { at: this.now(), body });
          return { status: 200, body };
        }
        return err(404, `${id} has no CVSS v3 base score in the NVD or its CVE record`);
      }
      if (r.status === 404) return err(404, `${id} is not a published CVE`);
    } catch {
      /* both down */
    }
    return nvdSaysNone ? err(404, `${id} has no CVSS v3 base score in the NVD`) : err(503, `No CVSS score for ${id} right now: the NVD and CIRCL are both unavailable`);
  }
}

export const PUBLIC_INTEL_YAMLS = ['miner-crypto-price.yaml', 'miner-weather.yaml', 'miner-tls-cert.yaml', 'miner-cve.yaml'] as const;

export function loadPublicIntelYamls(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const f of PUBLIC_INTEL_YAMLS) {
    try {
      out[f] = fs.readFileSync(path.join(dir, f), 'utf8');
    } catch {
      /* not shipped */
    }
  }
  return out;
}

export function registerPublicIntelMiners(
  app: FastifyInstance,
  p: PublicIntel,
  opts: { yamls: Record<string, string>; logger: Logger; ratePerSec?: number; now?: () => number },
): void {
  const allow = makeRateLimiter(opts.ratePerSec ?? 10, opts.now ?? Date.now);
  type Q = Record<string, string | undefined>;
  const body = (b: unknown): Q => (b && typeof b === 'object' ? (b as Q) : {});
  const route = (url: string, param: string, aliases: string[], run: (v: unknown) => Promise<Result>) => {
    const pick = (q: Q) => q[param] ?? aliases.map((a) => q[a]).find((v) => v !== undefined);
    const handle = async (q: Q, ip: string, reply: FastifyReply) => {
      if (!allow(ip)) return reply.code(429).send({ error: 'Too many requests; slow down' });
      const v = pick(q);
      const r = await run(v);
      opts.logger.info({ what: url, input: v, status: r.status }, 'telegraph public intel request');
      return reply.code(r.status).send(r.body);
    };
    app.get<{ Querystring: Q }>(url, (req, reply) => handle(req.query, req.ip, reply));
    app.post(url, (req, reply) => handle(body(req.body), req.ip, reply));
  };
  route('/telegraph/miner/crypto-price', 'symbol', ['ticker', 'asset'], (v) => p.cryptoPrice(v));
  route('/telegraph/miner/weather', 'location', ['city', 'place'], (v) => p.weather(v));
  route('/telegraph/miner/tls-cert', 'host', ['domain', 'hostname'], (v) => p.tlsCert(v));
  route('/telegraph/miner/cve', 'cve_id', ['cve', 'id'], (v) => p.cve(v));

  app.get('/telegraph/miner/public-intel/health', async () => ({
    ok: true,
    intents: ['CRYPTO_PRICE_USD', 'WEATHER_CHECK_TEMPERATURE', 'SSL_VERIFICATION_CERT', 'CVE_LOOKUP_CVSS'],
    auth: 'none',
  }));

  for (const f of PUBLIC_INTEL_YAMLS) {
    app.get(`/telegraph/${f}`, async (_req, reply) => {
      const y = opts.yamls[f];
      if (!y) return reply.code(404).send({ error: `No ${f} on this deployment` });
      return reply.type('text/yaml; charset=utf-8').send(y);
    });
  }
}
