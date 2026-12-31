/**
 * SERVER_UPTIME_MONITOR_GENERAL: is a public website or server up right now? One live HTTP(S) check from Argus's
 * server (status code, response time with DNS/connect/TLS/first-byte timings, the TLS certificate), repeated once
 * before anything is called down, plus the owner's status page where one exists. It also works out uptime figures
 * that are pure arithmetic ("99.9% allows how much downtime a month?", "down 2 hours in a 30-day month").
 *
 * Safety: only public addresses are ever contacted. DNS is resolved here, private, loopback, link-local, carrier-NAT,
 * documentation and multicast ranges are refused, the connection goes to the exact address that was checked (so a
 * DNS answer can't change between the check and the connect), and every redirect hop is checked the same way.
 */
import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import type { TLSSocket } from 'node:tls';
import type { FastifyInstance } from 'fastify';
import type { Logger } from 'pino';
import { fail, loadYamls, pick, plainRouter, serveYamls, unquote, utcStamp, type Query, type Result } from './plainRoutes.js';

export const UPTIME_YAMLS = ['miner-uptime.yaml'] as const;
export const loadUptimeYamls = (dir: string) => loadYamls(dir, UPTIME_YAMLS);

const UA = 'ArgusUptime/1.0 (+https://github.com/softalpha0/Argus)';

// ---------- addresses ----------

function v4ToInt(ip: string): number {
  return ip.split('.').reduce((n, p) => n * 256 + Number(p), 0);
}
const V4_BLOCKED: [string, number][] = [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
  ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
];

/** True only for globally routable unicast addresses. */
export function isPublicAddress(ip: string): boolean {
  if (net.isIPv4(ip)) {
    const n = v4ToInt(ip);
    return !V4_BLOCKED.some(([base, bits]) => {
      const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
      return ((n & mask) >>> 0) === ((v4ToInt(base) & mask) >>> 0);
    });
  }
  if (net.isIPv6(ip)) {
    const s = ip.toLowerCase();
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(s) ?? /^64:ff9b::(\d+\.\d+\.\d+\.\d+)$/.exec(s);
    if (mapped) return isPublicAddress(mapped[1]!);
    if (s === '::' || s === '::1') return false;
    const first = parseInt(s.split(':')[0] || '0', 16);
    if ((first & 0xfe00) === 0xfc00) return false; // fc00::/7 unique local
    if ((first & 0xffc0) === 0xfe80 || (first & 0xffc0) === 0xfec0) return false; // link-local, site-local
    if ((first & 0xff00) === 0xff00) return false; // multicast
    if (s.startsWith('2001:db8:') || s.startsWith('2001:0db8:')) return false; // documentation
    if (s.startsWith('2001:0:') || s.startsWith('2001::') || s.startsWith('2002:')) return false; // Teredo, 6to4
    if (s.startsWith('64:ff9b:') || s.startsWith('100::')) return false;
    if (s.startsWith('::')) return false; // other IPv4-compatible forms
    return (first & 0xe000) === 0x2000; // global unicast 2000::/3
  }
  return false;
}

const INTERNAL_NAME = /(^|\.)(localhost|local|localdomain|internal|intranet|lan|home|corp|private|arpa|test|invalid|example|onion)$/i;

export type LookupFn = (host: string) => Promise<{ address: string; family: number }[]>;
const systemLookup: LookupFn = (host) => dns.promises.lookup(host, { all: true, verbatim: true });

// ---------- reading the question ----------

export interface Target {
  url: URL;
  /** Was the scheme given, or assumed (https first, then http)? */
  schemeGiven: boolean;
}

const URL_RE = /\bhttps?:\/\/[^\s<>"'`)]+/i;
const IPV4_RE = /\b(\d{1,3}(?:\.\d{1,3}){3})(:\d{1,5})?(\/[^\s<>"'`)\]]*)?/;
const HOST_RE = /\b((?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63})(:\d{1,5})?(\/[^\s<>"'`)\]]*)?/i;
/** File names and the like that look like host names in prose. */
const NOT_HOSTS = /\.(js|ts|py|md|txt|json|yaml|yml|html?|php|exe|pdf|png|jpe?g|gif|svg|csv)$/i;

/** The website or server named in a field or a sentence. */
export function readTarget(raw: string): Target | { error: string } | null {
  const text = unquote(raw).replace(/[.,;:!?]+$/, '');
  let m = URL_RE.exec(text);
  let candidate: string | null = null;
  let schemeGiven = false;
  if (m) {
    candidate = m[0].replace(/[.,;:!?]+$/, '');
    // A closing bracket belongs to the URL only when it closes an IPv6 address.
    if (candidate.endsWith(']') && !candidate.includes('[')) candidate = candidate.slice(0, -1);
    schemeGiven = true;
  } else if ((m = IPV4_RE.exec(text))) {
    candidate = `https://${m[0]}`;
  } else {
    const re = new RegExp(HOST_RE.source, 'gi');
    for (const h of text.matchAll(re)) {
      if (NOT_HOSTS.test(h[1]!) || /^(e\.g|i\.e|etc)$/i.test(h[1]!)) continue;
      candidate = `https://${h[0].replace(/[.,;:!?]+$/, '')}`;
      break;
    }
    if (!candidate && /\blocalhost\b/i.test(text)) return { error: 'localhost is an internal address; Argus only checks public websites and servers' };
  }
  if (!candidate) return null;
  let url: URL;
  try {
    url = new URL(candidate);
  } catch {
    return { error: `"${candidate}" is not a valid web address` };
  }
  if (url.username || url.password) return { error: 'Addresses with a user name or password in them are not checked' };
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (INTERNAL_NAME.test(host)) return { error: `${host} is an internal or reserved name; Argus only checks public websites and servers` };
  if (net.isIP(host) && !isPublicAddress(host)) return { error: `${host} is a private or reserved address; Argus only checks public addresses` };
  const port = url.port ? Number(url.port) : url.protocol === 'https:' ? 443 : 80;
  if (!(port === 80 || port === 443 || port >= 1024)) return { error: `Port ${port} is not a web port; Argus checks ports 80, 443 and 1024 to 65535` };
  url.hash = '';
  return { url, schemeGiven };
}

// ---------- uptime arithmetic ----------

const UNIT_SEC: Record<string, number> = { s: 1, sec: 1, second: 1, m: 60, min: 60, minute: 60, h: 3600, hr: 3600, hour: 3600, d: 86400, day: 86400 };
const unitSec = (u: string) => UNIT_SEC[u.toLowerCase().replace(/s$/, '')] ?? UNIT_SEC[u.toLowerCase()] ?? null;

function fmtDuration(sec: number): string {
  if (sec < 60) return `${Number(sec.toFixed(2))} seconds`;
  const parts: string[] = [];
  let s = Math.round(sec * 10) / 10;
  const d = Math.floor(s / 86400);
  s -= d * 86400;
  const h = Math.floor(s / 3600);
  s -= h * 3600;
  const m = Math.floor(s / 60);
  s = Math.round((s - m * 60) * 10) / 10;
  if (d) parts.push(`${d} day${d === 1 ? '' : 's'}`);
  if (h) parts.push(`${h} hour${h === 1 ? '' : 's'}`);
  if (m) parts.push(`${m} minute${m === 1 ? '' : 's'}`);
  if (s) parts.push(`${s} second${s === 1 ? '' : 's'}`);
  return parts.join(' ');
}

const pctStr = (p: number) => `${Number(p.toFixed(4))}%`;

const PERIOD_UNIT: Record<string, number> = { hour: 3600, day: 86400, week: 7 * 86400, month: 30 * 86400, quarter: 91 * 86400, year: 365 * 86400 };
const PERIOD_LABEL: Record<string, string> = { month: 'month (30 days)', quarter: 'quarter (91 days)', year: 'year (365 days)' };

/** The period a figure is measured over ("in a 30-day month", "over a year", "per month"), and the text matched. */
export function periodOf(text: string): { sec: number; label: string; match: string } | null {
  const lead = '(?:in|over|during|within|out of|across|of|per|each|every)\\s+(?:a|an|the|one|this|that|last|past|its)?\\s*';
  const numbered = new RegExp(`${lead}(\\d+(?:\\.\\d+)?)[\\s-]*(hour|day|week|month|year)s?(?:[\\s-]*(?:month|period|window|span|year|cycle))?\\b`, 'i').exec(text)
    ?? /(\d+(?:\.\d+)?)[\s-]*(day|week)[\s-]+(?:month|period|window|span|billing cycle|cycle)\b/i.exec(text);
  if (numbered) {
    const n = Number(numbered[1]);
    const u = numbered[2]!.toLowerCase();
    const kind = /(month|period|window|span|year|cycle)\s*$/i.exec(numbered[0]);
    return { sec: n * PERIOD_UNIT[u]!, label: `${n}-${u} ${kind ? kind[1]!.toLowerCase() : 'period'}`, match: numbered[0] };
  }
  const word = new RegExp(`${lead}(day|week|month|quarter|year)\\b`, 'i').exec(text);
  if (word) {
    const u = word[1]!.toLowerCase();
    return { sec: PERIOD_UNIT[u]!, label: PERIOD_LABEL[u] ?? u, match: word[0] };
  }
  const adv = /\b(daily|weekly|monthly|quarterly|yearly|annual|annually)\b/i.exec(text);
  if (adv) {
    const u = ({ daily: 'day', weekly: 'week', monthly: 'month', quarterly: 'quarter', yearly: 'year', annual: 'year', annually: 'year' } as const)[adv[1]!.toLowerCase() as 'daily'];
    return { sec: PERIOD_UNIT[u]!, label: PERIOD_LABEL[u] ?? u, match: adv[0] };
  }
  return null;
}

/** Answers that are arithmetic on figures in the question, or null when the question has none. */
export function uptimeMath(text: string, now: number): Result | null {
  const t = text.replace(/,/g, '');
  const asOf = new Date(now).toISOString();
  const base = (extra: Record<string, unknown>, answer: string, explanation: string): Result => ({
    status: 200,
    body: { up: null, status: 'calculated', target: null, http_status: null, response_ms: null, ...extra, checked_at: asOf, answer, confidence: 1, explanation, source: 'arithmetic on the figures in the question' },
  });

  // "98 of 100 checks succeeded"
  const checks = /(\d+)\s*(?:of|out of|\/)\s*(\d+)\s*(?:checks|pings|probes|requests|health checks|polls|samples)/i.exec(t);
  if (checks && /up|uptime|availab|succe|pass|ok/i.test(t)) {
    const ok = Number(checks[1]);
    const all = Number(checks[2]);
    if (all > 0 && ok <= all) {
      const p = (ok / all) * 100;
      return base({ uptime_pct: Number(p.toFixed(4)) }, `${ok} successful checks out of ${all} is ${pctStr(p)} uptime.`, `Uptime = successful checks ÷ all checks × 100 = ${ok} ÷ ${all} × 100 = ${pctStr(p)}.`);
    }
  }

  // "down for 2 hours (and 30 minutes) in a 30-day month"
  if (/down|outage|unavailab|offline|downtime/i.test(t) && /uptime|availab|percent|%|sla/i.test(t)) {
    const period = periodOf(t);
    if (period) {
      const rest = t.replace(period.match, ' ');
      let down = 0;
      for (const d of rest.matchAll(/(\d+(?:\.\d+)?)\s*(seconds?|secs?|minutes?|mins?|hours?|hrs?|days?|[smhd])\b/gi)) {
        const u = unitSec(d[2]!);
        if (u) down += Number(d[1]) * u;
      }
      if (down > 0 && down <= period.sec) {
        const p = (1 - down / period.sec) * 100;
        return base(
          { uptime_pct: Number(p.toFixed(4)), downtime_minutes: Number((down / 60).toFixed(2)) },
          `Down for ${fmtDuration(down)} in a ${period.label} is ${pctStr(p)} uptime.`,
          `Uptime = (period − downtime) ÷ period × 100 = (${period.sec} s − ${down} s) ÷ ${period.sec} s × 100 = ${pctStr(p)}. A month is taken as 30 days and a year as 365 days unless the question gives the length.`,
        );
      }
    }
  }

  // "how much downtime does 99.9% allow per month"
  const pct = /(\d{1,2}(?:\.\d+)?|100(?:\.0+)?)\s*%/.exec(t);
  if (pct && /downtime|allow|budget|sla|uptime|nines|down/i.test(t)) {
    const p = Number(pct[1]);
    if (p > 0 && p <= 100) {
      const f = 1 - p / 100;
      const per = { day: 86400, week: 604800, month: 30 * 86400, year: 365 * 86400 };
      const asked = periodOf(t);
      const lines = Object.entries(per).map(([k, s]) => `${fmtDuration(f * s) || '0 seconds'} per ${k === 'month' ? 'month (30 days)' : k === 'year' ? 'year (365 days)' : k}`);
      const headline = asked ? `${fmtDuration(f * asked.sec) || '0 seconds'} of downtime per ${asked.label}` : lines[2];
      return base(
        { uptime_pct: p, target_pct: p, allowed_downtime_minutes: { day: Number(((f * per.day) / 60).toFixed(3)), week: Number(((f * per.week) / 60).toFixed(3)), month: Number(((f * per.month) / 60).toFixed(3)), year: Number(((f * per.year) / 60).toFixed(3)) } },
        `${pctStr(p)} uptime allows ${headline}.`,
        `Allowed downtime = (100% − ${pctStr(p)}) × period: ${lines.join('; ')}.`,
      );
    }
  }
  return null;
}

// ---------- the live check ----------

export interface TlsInfo {
  valid: boolean;
  error: string | null;
  valid_to: string | null;
  days_left: number | null;
  issuer: string | null;
  subject: string | null;
  protocol: string | null;
}

export type Probe =
  | { ok: true; status: number; statusText: string; location: string | null; ip: string; dnsMs: number | null; connectMs: number | null; tlsMs: number | null; ttfbMs: number; tls: TlsInfo | null }
  | { ok: false; stage: 'dns' | 'blocked' | 'connect' | 'tls' | 'timeout' | 'http'; code: string; message: string; ip: string | null };

export type ProbeFn = (url: URL, timeoutMs: number) => Promise<Probe>;

const first = (v: string | string[] | undefined): string | null => (Array.isArray(v) ? (v[0] ?? null) : (v ?? null));

/** One GET to the URL, connecting only to a public address, reading at most 64 KB. */
export function makeProbe(lookup: LookupFn = systemLookup, now: () => number = Date.now): ProbeFn {
  return (url, timeoutMs) =>
    new Promise<Probe>((resolve) => {
      const t0 = now();
      let ip: string | null = null;
      let dnsMs: number | null = null;
      let connectMs: number | null = null;
      let tlsMs: number | null = null;
      let settled = false;
      const done = (p: Probe) => {
        if (!settled) {
          settled = true;
          resolve(p);
        }
      };
      const host = url.hostname.replace(/^\[|\]$/g, '');
      const safeLookup = (hostname: string, options: dns.LookupOptions, cb: (...a: unknown[]) => void) => {
        lookup(hostname)
          .then((all) => {
            const pub = all.filter((a) => isPublicAddress(a.address));
            if (!all.length) return cb(Object.assign(new Error(`${hostname} has no address records`), { code: 'ENOTFOUND' }));
            if (!pub.length) return cb(Object.assign(new Error(`${hostname} resolves only to private or reserved addresses`), { code: 'EPRIVATE' }));
            ip = pub[0]!.address;
            dnsMs = now() - t0;
            if (options.all) cb(null, pub.map((a) => ({ address: a.address, family: a.family })));
            else cb(null, pub[0]!.address, pub[0]!.family);
          })
          .catch((e: NodeJS.ErrnoException) => cb(Object.assign(new Error(e.message), { code: e.code ?? 'ENOTFOUND' })));
      };
      if (net.isIP(host)) {
        if (!isPublicAddress(host)) return done({ ok: false, stage: 'blocked', code: 'EPRIVATE', message: `${host} is a private or reserved address`, ip: host });
        ip = host;
      }
      const mod = url.protocol === 'https:' ? https : http;
      const req = mod.request(url, {
        method: 'GET',
        agent: false,
        lookup: safeLookup as never,
        headers: { 'user-agent': UA, accept: '*/*', 'accept-encoding': 'identity' },
        rejectUnauthorized: false,
        timeout: timeoutMs,
      });
      const timer = setTimeout(() => {
        req.destroy(Object.assign(new Error(`no response within ${timeoutMs} ms`), { code: 'ETIMEDOUT' }));
      }, timeoutMs);
      req.on('socket', (sock) => {
        sock.once('connect', () => {
          connectMs = now() - t0;
          if (!ip && sock.remoteAddress) ip = sock.remoteAddress;
        });
        sock.once('secureConnect', () => {
          tlsMs = now() - t0;
        });
      });
      req.on('response', (res) => {
        const ttfbMs = now() - t0;
        let tlsInfo: TlsInfo | null = null;
        const s = res.socket as TLSSocket;
        if (url.protocol === 'https:' && typeof s.getPeerCertificate === 'function') {
          const c = s.getPeerCertificate();
          const validTo = c?.valid_to ? new Date(c.valid_to).toISOString() : null;
          const expired = validTo ? Date.parse(validTo) < now() : false;
          tlsInfo = {
            valid: !!s.authorized && !expired,
            error: s.authorizationError ? String(s.authorizationError) : expired ? 'CERT_HAS_EXPIRED' : null,
            valid_to: validTo,
            days_left: validTo ? Math.floor((Date.parse(validTo) - now()) / 86400_000) : null,
            issuer: first(c?.issuer?.O ?? c?.issuer?.CN),
            subject: first(c?.subject?.CN),
            protocol: s.getProtocol?.() ?? null,
          };
        }
        const out: Probe = {
          ok: true,
          status: res.statusCode ?? 0,
          statusText: res.statusMessage ?? '',
          location: typeof res.headers.location === 'string' ? res.headers.location : null,
          ip: ip ?? s.remoteAddress ?? '',
          dnsMs,
          connectMs,
          tlsMs,
          ttfbMs,
          tls: tlsInfo,
        };
        let got = 0;
        res.on('data', (chunk: Buffer) => {
          got += chunk.length;
          if (got > 65536) res.destroy();
        });
        const finish = () => {
          clearTimeout(timer);
          done(out);
        };
        res.on('end', finish);
        res.on('close', finish);
        res.on('error', finish);
      });
      req.on('error', (e: NodeJS.ErrnoException) => {
        clearTimeout(timer);
        const code = e.code ?? 'ERROR';
        const stage =
          code === 'EPRIVATE' ? 'blocked' : code === 'ENOTFOUND' || code === 'EAI_AGAIN' || code === 'ENODATA' ? 'dns' : code === 'ETIMEDOUT' ? 'timeout' : /CERT|SSL|TLS|EPROTO/i.test(code + e.message) ? 'tls' : 'connect';
        done({ ok: false, stage, code, message: e.message, ip });
      });
      req.end();
    });
}

// ---------- status pages ----------

const STATUS_PAGES: Record<string, string> = {
  'github.com': 'https://www.githubstatus.com',
  'discord.com': 'https://discordstatus.com',
  'cloudflare.com': 'https://www.cloudflarestatus.com',
  'openai.com': 'https://status.openai.com',
  'chatgpt.com': 'https://status.openai.com',
  'reddit.com': 'https://www.redditstatus.com',
  'atlassian.com': 'https://status.atlassian.com',
  'dropbox.com': 'https://status.dropbox.com',
  'vercel.com': 'https://www.vercel-status.com',
  'digitalocean.com': 'https://status.digitalocean.com',
  'zoom.us': 'https://status.zoom.us',
  'npmjs.com': 'https://status.npmjs.org',
  'twilio.com': 'https://status.twilio.com',
  'coinbase.com': 'https://status.coinbase.com',
  'anthropic.com': 'https://status.anthropic.com',
  'claude.ai': 'https://status.anthropic.com',
};

export interface StatusPage {
  url: string;
  indicator: string;
  description: string;
}
export type StatusPageFn = (host: string) => Promise<StatusPage | null>;

/** The registrable part of a host name ("api.github.com" -> "github.com"), good enough for the common cases. */
export function apex(host: string): string {
  const parts = host.toLowerCase().split('.');
  const two = parts.slice(-2).join('.');
  if (parts.length > 2 && /^(co|com|org|net|gov|ac|edu)\.[a-z]{2}$/.test(two)) return parts.slice(-3).join('.');
  return two;
}

/** Reads an Atlassian Statuspage summary (status.<domain>/api/v2/status.json) through the same public-only probe. */
export function makeStatusPage(lookup: LookupFn = systemLookup): StatusPageFn {
  return async (host) => {
    const root = STATUS_PAGES[apex(host)] ?? `https://status.${apex(host)}`;
    const url = new URL('/api/v2/status.json', root);
    const target = readTarget(url.toString());
    if (!target || 'error' in target) return null;
    try {
      const body = await getJson(url, lookup, 4000);
      const st = (body as { status?: { indicator?: string; description?: string } } | null)?.status;
      if (!st || typeof st.indicator !== 'string' || typeof st.description !== 'string') return null;
      return { url: root, indicator: st.indicator, description: st.description };
    } catch {
      return null;
    }
  };
}

function getJson(url: URL, lookup: LookupFn, timeoutMs: number): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const safeLookup = (hostname: string, options: dns.LookupOptions, cb: (...a: unknown[]) => void) => {
      lookup(hostname)
        .then((all) => {
          const pub = all.filter((a) => isPublicAddress(a.address));
          if (!pub.length) return cb(Object.assign(new Error('no public address'), { code: 'EPRIVATE' }));
          if (options.all) cb(null, pub);
          else cb(null, pub[0]!.address, pub[0]!.family);
        })
        .catch((e: Error) => cb(e));
    };
    const req = https.get(url, { agent: false, lookup: safeLookup as never, headers: { 'user-agent': UA, accept: 'application/json' }, timeout: timeoutMs }, (res) => {
      if (res.statusCode !== 200 || !/json/.test(String(res.headers['content-type'] ?? ''))) {
        res.resume();
        return reject(new Error(`status page answered ${res.statusCode}`));
      }
      let raw = '';
      res.setEncoding('utf8');
      res.on('data', (c: string) => {
        raw += c;
        if (raw.length > 100_000) req.destroy(new Error('too large'));
      });
      res.on('end', () => {
        try {
          resolve(JSON.parse(raw));
        } catch (e) {
          reject(e);
        }
      });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
  });
}

// ---------- the miner ----------

type Hop = { url: string; status: number };

interface Attempt {
  probe: Probe;
  url: URL;
  hops: Hop[];
  totalMs: number;
}

const REASON: Record<string, string> = {
  ECONNREFUSED: 'the connection was refused',
  ECONNRESET: 'the connection was reset',
  ETIMEDOUT: 'it did not answer in time',
  EHOSTUNREACH: 'the host is unreachable',
  ENETUNREACH: 'the network is unreachable',
  ENOTFOUND: 'the name does not resolve in DNS',
  EAI_AGAIN: 'DNS did not answer',
  EPRIVATE: 'it resolves only to private or reserved addresses',
};
const why = (p: Extract<Probe, { ok: false }>) => REASON[p.code] ?? `${p.message} (${p.code})`;

const day = (iso: string) => {
  const d = new Date(iso);
  return `${d.getUTCDate()} ${['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][d.getUTCMonth()]} ${d.getUTCFullYear()}`;
};

export class Uptime {
  private readonly probe: ProbeFn;
  private readonly statusPage: StatusPageFn;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly timeoutMs: number;
  private readonly where: string;
  private readonly cache = new Map<string, { at: number; result: Result }>();

  constructor(
    opts: { probe?: ProbeFn; statusPage?: StatusPageFn; now?: () => number; sleep?: (ms: number) => Promise<void>; timeoutMs?: number; region?: string | null } = {},
  ) {
    this.now = opts.now ?? Date.now;
    this.probe = opts.probe ?? makeProbe(systemLookup, this.now);
    this.statusPage = opts.statusPage ?? makeStatusPage();
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.timeoutMs = opts.timeoutMs ?? 8000;
    const region = opts.region === undefined ? (process.env.RAILWAY_REPLICA_REGION ?? null) : opts.region;
    this.where = region ? `Argus's server (${region})` : "Argus's server";
  }

  async check(q: Query): Promise<Result> {
    const question = pick(q, 'question', 'q', 'query');
    const field = pick(q, 'target', 'url', 'host', 'website', 'site', 'domain', 'server', 'endpoint');
    // Arithmetic first: "if example.com was down 43 minutes in a 30-day month, what was its uptime?" names a site
    // but asks for a calculation.
    for (const text of [question, field]) {
      if (!text) continue;
      const math = uptimeMath(text, this.now());
      if (math) return math;
    }
    let target: ReturnType<typeof readTarget> = null;
    for (const text of [field, question]) {
      if (!text) continue;
      target = readTarget(text);
      if (target) break;
    }
    if (!target) return fail(400, 'Name the website or server to check, such as https://example.com or example.com, or give the uptime figures to work out');
    if ('error' in target) return fail(400, target.error);

    const askedHistory = /\bhistor|(last|past)\s+\d+\s+(days|weeks|months)|(last|past)\s+(day|week|month|quarter|year)|over\s+the\s+(last|past)|uptime\s+percent/i.test(question ?? '');
    const key = `${askedHistory ? 'h' : 'n'}:${target.url.toString()}`;
    const hit = this.cache.get(key);
    if (hit && this.now() - hit.at < 30_000) return hit.result;
    const result = await this.live(target, askedHistory);
    this.cache.set(key, { at: this.now(), result });
    if (this.cache.size > 300) this.cache.clear();
    return result;
  }

  /** GET with redirects followed (each hop checked like the first), at most 5. */
  private async attempt(start: URL): Promise<Attempt> {
    const t0 = this.now();
    const hops: Hop[] = [];
    let url = start;
    for (let i = 0; i <= 5; i++) {
      const probe = await this.probe(url, this.timeoutMs);
      if (!probe.ok || ![301, 302, 303, 307, 308].includes(probe.status) || !probe.location || i === 5) {
        return { probe, url, hops, totalMs: this.now() - t0 };
      }
      hops.push({ url: url.toString(), status: probe.status });
      const next = readTarget(new URL(probe.location, url).toString());
      if (!next || 'error' in next) {
        return { probe: { ok: false, stage: 'blocked', code: 'EREDIRECT', message: `it redirects to an address Argus will not follow (${next && 'error' in next ? next.error : probe.location})`, ip: null }, url, hops, totalMs: this.now() - t0 };
      }
      url = next.url;
    }
    throw new Error('unreachable');
  }

  private async live(target: Target, askedHistory: boolean): Promise<Result> {
    const startedAt = this.now();
    const pagePromise = this.statusPage(target.url.hostname).catch(() => null);
    let a = await this.attempt(target.url);
    // No scheme given and nothing listens on 443: try plain http once.
    if (!a.probe.ok && !target.schemeGiven && a.probe.stage === 'connect') {
      const httpUrl = new URL(target.url.toString().replace(/^https:/, 'http:'));
      const b = await this.attempt(httpUrl);
      if (b.probe.ok) a = b;
    }
    const attempts: Attempt[] = [a];
    const failed = (x: Attempt) => !x.probe.ok || x.probe.status >= 500;
    // Never call a site down on one check: try again two seconds later (DNS and blocked answers are final).
    if (failed(a) && !(!a.probe.ok && (a.probe.stage === 'dns' || a.probe.stage === 'blocked'))) {
      await this.sleep(2000);
      attempts.push(await this.attempt(a.url));
    }
    const last = attempts[attempts.length - 1]!;
    const page = await pagePromise;
    return this.report(target, attempts, last, page, startedAt, askedHistory);
  }

  private report(target: Target, attempts: Attempt[], last: Attempt, page: StatusPage | null, startedAt: number, askedHistory: boolean): Result {
    const shown = target.url.toString().replace(/\/$/, '');
    const when = utcStamp(startedAt);
    const asOf = new Date(startedAt).toISOString();
    const pageNote = page ? ` Its status page (${page.url}) reports "${page.description}".` : '';
    const historyNote = askedHistory
      ? ' Argus checks a site live when asked and keeps no history for it, so it cannot give an uptime percentage over past days; this is the state right now.'
      : '';
    const common = {
      target: shown,
      checked_at: asOf,
      checked_from: [this.where],
      attempts: attempts.length,
      status_page: page,
      uptime_pct: null,
      source: 'live HTTP(S) request from Argus',
    };
    const p = last.probe;
    if (!p.ok) {
      if (p.stage === 'blocked' && p.code === 'EPRIVATE') return fail(400, `${target.url.hostname} ${why(p)}; Argus only checks public addresses`);
      const dnsFail = p.stage === 'dns';
      const answer = dnsFail
        ? `No, ${target.url.hostname} is unreachable: the name does not resolve in DNS (checked on ${when}).`
        : `No, ${shown} is down: ${attempts.length === 2 ? 'two checks two seconds apart both failed' : 'the check failed'} because ${why(p)} (checked on ${when} from ${this.where}).`;
      return {
        status: 200,
        body: {
          up: false,
          status: dnsFail ? 'unreachable' : 'down',
          http_status: null,
          response_ms: null,
          dns_resolves: !dnsFail,
          error_code: p.code,
          final_url: last.url.toString(),
          ip: p.ip,
          tls: null,
          ...common,
          answer: answer + pageNote + historyNote,
          confidence: attempts.length === 2 || dnsFail ? 1 : 0.9,
          explanation: `Argus sent a GET request to ${shown} from ${this.where}. ${dnsFail ? 'DNS returned no address for the name.' : `${attempts.length === 2 ? 'Both attempts' : 'The attempt'} failed at the ${p.stage} stage (${p.code}).`}${pageNote}`,
        },
      };
    }
    const status = p.status;
    const up = status < 500;
    const firstFailed = attempts.length === 2 && (!attempts[0]!.probe.ok || attempts[0]!.probe.status >= 500);
    const label = `HTTP ${status}${p.statusText ? ` ${p.statusText}` : ''}`;
    const tlsPart = p.tls
      ? p.tls.valid
        ? `, and its TLS certificate is valid until ${p.tls.valid_to ? day(p.tls.valid_to) : 'an unknown date'}${p.tls.issuer ? ` (issued by ${p.tls.issuer})` : ''}`
        : `, but its TLS certificate is not trusted (${p.tls.error ?? 'verification failed'})`
      : last.url.protocol === 'http:'
        ? ' over plain HTTP (no TLS)'
        : '';
    const redir = last.hops.length ? ` after ${last.hops.length} redirect${last.hops.length === 1 ? '' : 's'} to ${last.url.toString()}` : '';
    let answer: string;
    if (!up) answer = `No, ${shown} is not working: it answered ${label} on ${attempts.length === 2 ? 'both of two checks' : 'the check'}${redir} on ${when} from ${this.where}${tlsPart}.`;
    else if (status >= 400) answer = `${shown} is up (the server is answering), but it returned ${label} in ${p.ttfbMs} ms${redir} when checked on ${when} from ${this.where}${tlsPart}.`;
    else answer = `Yes, ${shown} is up: it answered ${label} in ${p.ttfbMs} ms${redir} when checked on ${when} from ${this.where}${tlsPart}.`;
    if (firstFailed && up) answer += ' The first attempt failed and the second, two seconds later, succeeded.';
    const timings = [p.dnsMs !== null ? `DNS ${p.dnsMs} ms` : null, p.connectMs !== null ? `connect ${p.connectMs} ms` : null, p.tlsMs !== null ? `TLS ${p.tlsMs} ms` : null, `first byte ${p.ttfbMs} ms`]
      .filter(Boolean)
      .join(', ');
    return {
      status: 200,
      body: {
        up,
        status: up ? (status >= 400 ? 'up_with_errors' : 'up') : 'down',
        http_status: status,
        status_text: p.statusText || null,
        response_ms: p.ttfbMs,
        total_ms: last.totalMs,
        timings_ms: { dns: p.dnsMs, connect: p.connectMs, tls: p.tlsMs, first_byte: p.ttfbMs },
        dns_resolves: true,
        final_url: last.url.toString(),
        redirects: last.hops,
        ip: p.ip,
        tls: p.tls,
        ...common,
        answer: answer + pageNote + historyNote,
        confidence: firstFailed ? 0.9 : 1,
        explanation: `Argus sent a GET request to ${shown} from ${this.where} and got ${label} from ${p.ip}${redir} (${timings}).${p.tls ? ` TLS ${p.tls.protocol ?? ''} certificate for ${p.tls.subject ?? 'the host'}${p.tls.days_left !== null ? `, ${p.tls.days_left} days left` : ''}.` : ''} "Up" means the server answered with a status below 500.${pageNote}`,
      },
    };
  }
}

export function registerUptimeMiner(app: FastifyInstance, u: Uptime, opts: { yamls: Record<string, string>; logger: Logger; now?: () => number }): void {
  const route = plainRouter(app, { logger: opts.logger, tag: 'telegraph uptime request', ratePerSec: 5, now: opts.now });
  route('/telegraph/miner/uptime', (q) => u.check(q));
  app.get('/telegraph/miner/uptime/health', async () => ({ ok: true, intents: ['SERVER_UPTIME_MONITOR_GENERAL'], auth: 'none' }));
  serveYamls(app, UPTIME_YAMLS, opts.yamls);
}
