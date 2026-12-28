import type { FastifyInstance, FastifyReply } from 'fastify';
import type { Logger } from 'pino';
import fs from 'node:fs';
import path from 'node:path';
import { makeRateLimiter } from './miner.js';
import { CHAINS } from './chainNet.js';

/**
 * Argus rates and threat miners: four Telegraph judgment intents answered from official or community public sources, keyless.
 *   GRID_POWER_PRICE_GENERAL          GET /telegraph/miner/grid-price?node_or_zone=NP15&interval_start=2026-12-28T10:00-08:00 -> lmp_usd_per_mwh (CAISO OASIS day-ahead LMP)
 *   LOAN_INTEREST_RATE_QUOTE_GENERAL  GET /telegraph/miner/loan-rate?rate=30-year fixed mortgage  -> rate_pct (FRED: Freddie Mac PMMS, Fed, Treasury, ECB)
 *   URL_SCAN_VERDICT                  GET /telegraph/miner/url-scan?url=http://example.com          -> safe (OpenPhish, Phishing Army, URLhaus domain filter)
 *   THREAT_INTELLIGENCE_INDICATOR     GET /telegraph/miner/threat-intel?indicator=185.220.101.1     -> malicious (IPsum, Spamhaus DROP, Tor exits, phishing and malware domain lists, CISA KEV)
 * Every answer is one plain sentence holding the figures and naming the source, because a fact-checking model grades it.
 */

const UA = 'ArgusMiner/1.0 (+https://github.com/softalpha0/Argus)';
const OASIS = 'https://oasis.caiso.com/oasisapi/SingleZip';
const FRED = 'https://fred.stlouisfed.org/graph/fredgraph.csv';
const HASHLOOKUP = 'https://hashlookup.circl.lu/lookup';
const POR_DIRECTORIES: [string, string][] = [
  ['ethereum', 'feeds-mainnet'], ['arbitrum', 'feeds-ethereum-mainnet-arbitrum-1'], ['base', 'feeds-ethereum-mainnet-base-1'], ['bsc', 'feeds-bsc-mainnet'],
  ['avalanche', 'feeds-avalanche-mainnet'], ['polygon', 'feeds-matic-mainnet'], ['optimism', 'feeds-ethereum-mainnet-optimism-1'],
];
const ETH_RPCS = ['https://ethereum-rpc.publicnode.com', 'https://eth.drpc.org', 'https://cloudflare-eth.com'];
/** The EICAR anti-virus test file: every scanner flags it on purpose. */
const EICAR = new Set(['275a021bbfb6489e54d471899f7db9d1663fc695ec2fe2a2c4538aabf651fd0f', '3395856ce81f2b7382dee72602f798b642f14140', '44d88612fea8a8f36de82e1278abb02f']);
const RESERVE_ALIASES: Record<string, string> = { 'wrapped bitcoin': 'wbtc', 'wrapped btc': 'wbtc', 'coinbase wrapped btc': 'cbbtc', 'lido staked eth': 'steth', 'lido staked ether': 'steth', trueusd: 'tusd', 'true usd': 'tusd', 'kinesis gold': 'kau', 'kinesis silver': 'kag', 'ether.fi eeth': 'eeth', 'ether.fi': 'eeth', 'swell eth': 'swell eth', sweth: 'swell eth', rsweth: 'swell restaked eth', 'lombard btc': 'lombard', lbtc: 'lombard', 'solv btc': 'solvbtc' };
/** The asset a Chainlink reserve feed name covers ("WBTC Proof of Reserves" -> wbtc). */
export function reserveKey(name: string): string {
  const base = /POR-Datalink/i.test(name) ? name.split('/')[0]! : name.replace(/\s*\/\s*proof of reserves?/i, ' ');
  return base.toLowerCase().replace(/\b(proof of reserves?|total reserves?|reserves?|por)\b/g, ' ').replace(/\s+/g, ' ').trim();
}
const POLYMARKET = 'https://gamma-api.polymarket.com/public-search';
const EVENT_STOP = new Set(['will', 'the', 'a', 'an', 'of', 'in', 'on', 'by', 'for', 'to', 'be', 'is', 'was', 'did', 'does', 'do', 'who', 'which', 'what', 'won', 'win', 'wins', 'winner', 'happen', 'happened', 'resolve', 'resolved', 'outcome', 'event', 'and', 'or', 'at', 'it', 'yes', 'no', 'before', 'after']);
/** The words of an event question that identify it ("Will Donald Trump win the 2024 US election?" -> donald trump 2024 election). */
export function eventTokens(s: string): string[] {
  return s.replace(/(\d),(?=\d{3}\b)/g, '$1').replace(/\$?(\d+(?:\.\d+)?)\s*k\b/gi, (_m, n: string) => String(Math.round(Number(n) * 1000))).normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').split(/\s+/).filter((t) => t && !EVENT_STOP.has(t));
}
const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
/** The calendar day an event question names (2023-12-19, "December 19, 2023", "19 Dec 2023"), as YYYY-MM-DD. */
export function eventDate(s: string): string | null {
  const iso = /\b(\d{4})-(\d{2})-(\d{2})\b/.exec(s);
  if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`;
  const mon = (w: string) => MONTHS.findIndex((m) => m.startsWith(w.toLowerCase().slice(0, 3)));
  const a = /\b([A-Za-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})\b/.exec(s);
  const b = /\b(\d{1,2})(?:st|nd|rd|th)?\s+([A-Za-z]{3,9})\.?,?\s+(\d{4})\b/.exec(s);
  const [mo, d, y] = a && mon(a[1]!) >= 0 ? [mon(a[1]!), +a[2]!, a[3]!] : b && mon(b[2]!) >= 0 ? [mon(b[2]!), +b[1]!, b[3]!] : [-1, 0, ''];
  if (mo < 0 || d < 1 || d > 31) return null;
  return `${y}-${String(mo + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}
/** Side markets on an event ("who will attend", "goal scorers") that a "who won" question is not about. */
const SIDE_MARKET = /\b(attend|perform|halftime|commercial|announcer|sing|anthem|mvp|scorers?|goals?|cards?|corners?|assists?|props?|exact score|margin|spread|over\/under|o\/u)\b/i;
const FEEDS = {
  openphish: 'https://openphish.com/feed.txt',
  phishingArmy: 'https://phishing.army/download/phishing_army_blocklist.txt',
  urlhausDomains: 'https://malware-filter.gitlab.io/malware-filter/urlhaus-filter-domains-online.txt',
  ipsum: 'https://raw.githubusercontent.com/stamparm/ipsum/master/ipsum.txt',
  drop: 'https://www.spamhaus.org/drop/drop.txt',
  tor: 'https://check.torproject.org/torbulkexitlist',
  kev: 'https://www.cisa.gov/sites/default/files/feeds/known_exploited_vulnerabilities.json',
} as const;
type FeedName = keyof typeof FEEDS;

type Fetch = typeof fetch;
type Result = { status: number; body: Record<string, unknown> };
const err = (status: number, error: string): Result => ({ status, body: { error } });
const str = (v: unknown) => (typeof v === 'string' ? v.trim() : typeof v === 'number' && Number.isFinite(v) ? String(v) : '');

// ---------- grid price ----------

/** CAISO trading hubs and default load aggregation points by the names people use. */
const CAISO_NODES: [RegExp, string][] = [
  [/\bnp[\s-]?15\b/i, 'TH_NP15_GEN-APND'],
  [/\bsp[\s-]?15\b/i, 'TH_SP15_GEN-APND'],
  [/\bzp[\s-]?26\b/i, 'TH_ZP26_GEN-APND'],
  [/\b(pg&?e|pgae|pacific gas)\b/i, 'DLAP_PGAE-APND'],
  [/\b(sce|southern california edison)\b/i, 'DLAP_SCE-APND'],
  [/\b(sdg&?e|sdge|san diego gas)\b/i, 'DLAP_SDGE-APND'],
  [/\b(vea|valley electric)\b/i, 'DLAP_VEA-APND'],
];

export function caisoNode(raw: string): string | null {
  const s = raw.trim();
  const exact = /\b([A-Z0-9_]+-APND|[A-Z0-9_]{6,}_[A-Z0-9_]+)\b/.exec(s.toUpperCase());
  if (exact && /[_-]/.test(exact[1]!) && !/^(CAISO)$/.test(exact[1]!)) return exact[1]!;
  for (const [re, node] of CAISO_NODES) if (re.test(s)) return node;
  return null;
}

/** Minutes east of UTC for America/Los_Angeles at a UTC instant (-480 in winter, -420 in summer). */
function laOffsetMin(utcMs: number): number {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).formatToParts(new Date(utcMs));
  const g = (t: string) => Number(parts.find((p) => p.type === t)!.value);
  return Math.round((Date.UTC(g('year'), g('month') - 1, g('day'), g('hour'), g('minute')) - utcMs) / 60000);
}

/** Minutes a time zone is ahead of UTC at an instant. */
export function tzOffsetMin(utcMs: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).formatToParts(new Date(utcMs));
  const g = (t: string) => Number(parts.find((p) => p.type === t)!.value);
  return Math.round((Date.UTC(g('year'), g('month') - 1, g('day'), g('hour'), g('minute')) - utcMs) / 60000);
}

/** European day-ahead bidding zones (Energy-Charts codes), and Great Britain (Elexon). */
const EU_ZONES: [RegExp, string][] = [
  [/\b(gb|uk|great britain|united kingdom|britain|england|n2ex|apx)\b/i, 'GB'],
  [/\b(de[-_ ]?lu|de|germany|deutschland|german|luxembourg|lu)\b/i, 'DE-LU'],
  [/\b(at|austria)\b/i, 'AT'], [/\b(be|belgium)\b/i, 'BE'], [/\b(ch|switzerland|swiss)\b/i, 'CH'], [/\b(cz|czech\w*)\b/i, 'CZ'],
  [/\bdk2\b/i, 'DK2'], [/\b(dk1?|denmark)\b/i, 'DK1'], [/\b(fr|france)\b/i, 'FR'], [/\b(hu|hungary)\b/i, 'HU'],
  [/\b(it[-_ ]?north|it[-_ ]?nord|italy|it)\b/i, 'IT-North'], [/\b(nl|netherlands|holland|dutch)\b/i, 'NL'],
  [/\bno([1-5])\b/i, 'NO$1'], [/\b(no|norway)\b/i, 'NO1'], [/\b(pl|poland)\b/i, 'PL'], [/\bse([1-4])\b/i, 'SE$1'], [/\b(se|sweden)\b/i, 'SE3'],
  [/\b(si|slovenia)\b/i, 'SI'], [/\b(es|spain)\b/i, 'ES'], [/\b(pt|portugal)\b/i, 'PT'], [/\b(fi|finland)\b/i, 'FI'], [/\b(ee|estonia)\b/i, 'EE'],
];
/** The European zone a name or code stands for, or null. */
export function euZone(raw: string): string | null {
  const paren = /\(([A-Za-z]{2}(?:[-_][A-Za-z]{2,5})?\d?)\)/.exec(raw)?.[1];
  for (const t of [paren, raw].filter((x): x is string => !!x)) {
    for (const [re, code] of EU_ZONES) {
      const m = re.exec(t);
      if (m) return code.replace('$1', m[1] ?? '');
    }
  }
  return null;
}

/** A start time in a zone's local clock (a bare date is local midnight, a bare "HH:MM" is today), as a UTC instant. */
export function localStart(raw: string, now: number, timeZone: string): number | null {
  const s = raw.trim();
  if (!s || /^(now|current|latest|today)$/i.test(s)) return now;
  const toUtc = (y: number, mo: number, d: number, h: number, mi: number) => {
    const guess = Date.UTC(y, mo, d, h, mi);
    return guess - tzOffsetMin(guess - tzOffsetMin(guess, timeZone) * 60_000, timeZone) * 60_000;
  };
  const hm = /^(\d{1,2}):(\d{2})$/.exec(s);
  if (hm) {
    const local = new Date(now + tzOffsetMin(now, timeZone) * 60_000);
    return toUtc(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate(), +hm[1]!, +hm[2]!);
  }
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{1,2})(?::(\d{2}))?(?::\d{2}(?:\.\d+)?)?)?\s*(Z|UTC|GMT|[+-]\d{2}:?\d{2})?$/i.exec(s);
  if (!m) {
    const t = Date.parse(s);
    return Number.isFinite(t) ? t : null;
  }
  if (!m[6]) return toUtc(+m[1]!, +m[2]! - 1, +m[3]!, +(m[4] ?? 0), +(m[5] ?? 0));
  const local = Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!, +(m[4] ?? 0), +(m[5] ?? 0));
  if (/^(z|utc|gmt)$/i.test(m[6])) return local;
  const sign = m[6].startsWith('-') ? -1 : 1;
  return local - sign * (Number(m[6].slice(1, 3)) * 60 + Number(m[6].replace(':', '').slice(3, 5))) * 60_000;
}

/** An interval start as a UTC instant, on the hour. A time without a zone is Pacific time, CAISO's operating clock. */
export function intervalStart(raw: string, now: number): number | null {
  const s = raw.trim();
  if (!s || /^(now|current|latest|today)$/i.test(s)) return Math.floor(now / 3600_000) * 3600_000;
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{1,2})(?::(\d{2}))?(?::\d{2}(?:\.\d+)?)?)?\s*(Z|UTC|GMT|[+-]\d{2}:?\d{2})?$/i.exec(s);
  if (!m) {
    const t = Date.parse(s);
    return Number.isFinite(t) ? Math.floor(t / 3600_000) * 3600_000 : null;
  }
  const local = Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!, +(m[4] ?? 0), +(m[5] ?? 0));
  let utc: number;
  if (!m[6]) utc = local - laOffsetMin(local - 8 * 3600_000) * 60_000;
  else if (/^(z|utc|gmt)$/i.test(m[6])) utc = local;
  else {
    const sign = m[6].startsWith('-') ? -1 : 1;
    const hh = Number(m[6].slice(1, 3));
    const mm = Number(m[6].replace(':', '').slice(3, 5));
    utc = local - sign * (hh * 60 + mm) * 60_000;
  }
  return Math.floor(utc / 3600_000) * 3600_000;
}

const oasisTime = (ms: number) => {
  const d = new Date(ms).toISOString();
  return `${d.slice(0, 4)}${d.slice(5, 7)}${d.slice(8, 10)}T${d.slice(11, 16)}-0000`;
};

/** The first file of a zip archive (CAISO OASIS returns one CSV), stored or deflated. */
async function unzipFirst(buf: Uint8Array): Promise<string> {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  if (dv.getUint32(0, true) !== 0x04034b50) throw new Error('not a zip archive');
  const method = dv.getUint16(8, true);
  let size = dv.getUint32(18, true);
  const nameLen = dv.getUint16(26, true);
  const extraLen = dv.getUint16(28, true);
  const start = 30 + nameLen + extraLen;
  if (!size) {
    // Size in a data descriptor: read it from the central directory.
    const cd = buf.findIndex((_b, i) => i > start && dv.getUint32(i, true) === 0x02014b50);
    size = cd > 0 ? dv.getUint32(cd + 20, true) : buf.length - start;
  }
  const data = buf.subarray(start, start + size);
  if (method === 0) return new TextDecoder().decode(data);
  const ds = new DecompressionStream('deflate-raw');
  const out = await new Response(new Blob([data.slice()]).stream().pipeThrough(ds)).arrayBuffer();
  return new TextDecoder().decode(out);
}

// ---------- loan rates ----------

/** Published rates on FRED, matched by the words people use for them. First match wins, so specific names come first. */
const RATES: { re: RegExp; id: string; name: string; publisher: string; freq: string }[] = [
  { re: /\bjumbo\b/i, id: 'OBMMIJUMBO30YF', name: '30-year fixed jumbo mortgage rate', publisher: 'Optimal Blue Mortgage Market Indices', freq: 'daily' },
  { re: /\bfha\b/i, id: 'OBMMIFHA30YF', name: '30-year fixed FHA mortgage rate', publisher: 'Optimal Blue Mortgage Market Indices', freq: 'daily' },
  { re: /\bva\b.*mortgage|mortgage.*\bva\b|\bva loan/i, id: 'OBMMIVA30YF', name: '30-year fixed VA mortgage rate', publisher: 'Optimal Blue Mortgage Market Indices', freq: 'daily' },
  { re: /\b15[\s-]*(year|yr)\b.*mortgage|mortgage.*\b15[\s-]*(year|yr)\b/i, id: 'MORTGAGE15US', name: '15-year fixed mortgage average', publisher: 'Freddie Mac Primary Mortgage Market Survey', freq: 'weekly' },
  { re: /mortgage|home loan|\b30[\s-]*(year|yr) fixed\b/i, id: 'MORTGAGE30US', name: '30-year fixed mortgage average', publisher: 'Freddie Mac Primary Mortgage Market Survey', freq: 'weekly' },
  { re: /\bprime\b/i, id: 'DPRIME', name: 'bank prime loan rate', publisher: 'Federal Reserve (H.15)', freq: 'daily' },
  { re: /\bsofr\b|secured overnight/i, id: 'SOFR', name: 'Secured Overnight Financing Rate', publisher: 'Federal Reserve Bank of New York', freq: 'daily' },
  { re: /(fed(eral)? funds?|ffr).*(target|upper)|target.*fed(eral)? funds?/i, id: 'DFEDTARU', name: 'federal funds target range upper limit', publisher: 'Federal Reserve', freq: 'daily' },
  { re: /(fed(eral)? funds?|ffr).*lower/i, id: 'DFEDTARL', name: 'federal funds target range lower limit', publisher: 'Federal Reserve', freq: 'daily' },
  { re: /fed(eral)? funds?|\beffr\b|\bffr\b/i, id: 'DFF', name: 'effective federal funds rate', publisher: 'Federal Reserve Bank of New York', freq: 'daily' },
  { re: /\biorb\b|interest on reserve/i, id: 'IORB', name: 'interest rate on reserve balances', publisher: 'Federal Reserve', freq: 'daily' },
  { re: /discount rate|primary credit/i, id: 'DPCREDIT', name: 'discount window primary credit rate', publisher: 'Federal Reserve', freq: 'daily' },
  { re: /(treasury|t-?bill|t-?note|yield).*\b(1[\s-]*month|1m|4[\s-]*week)\b|\b(1[\s-]*month|1m|4[\s-]*week)\b.*(treasury|t-?bill)/i, id: 'DGS1MO', name: '1-month Treasury constant maturity yield', publisher: 'Federal Reserve (H.15)', freq: 'daily' },
  { re: /(treasury|t-?bill|yield).*\b(3[\s-]*month|3m|13[\s-]*week)\b|\b(3[\s-]*month|3m|13[\s-]*week)\b.*(treasury|t-?bill)/i, id: 'DGS3MO', name: '3-month Treasury constant maturity yield', publisher: 'Federal Reserve (H.15)', freq: 'daily' },
  { re: /(treasury|t-?bill|yield).*\b(6[\s-]*month|6m)\b|\b(6[\s-]*month|6m)\b.*(treasury|t-?bill)/i, id: 'DGS6MO', name: '6-month Treasury constant maturity yield', publisher: 'Federal Reserve (H.15)', freq: 'daily' },
  { re: /(treasury|t-?note|yield).*\b(2[\s-]*(year|yr)|2y)\b|\b(2[\s-]*(year|yr)|2y)\b.*(treasury|note|yield)/i, id: 'DGS2', name: '2-year Treasury constant maturity yield', publisher: 'Federal Reserve (H.15)', freq: 'daily' },
  { re: /(treasury|t-?note|yield).*\b(5[\s-]*(year|yr)|5y)\b|\b(5[\s-]*(year|yr)|5y)\b.*(treasury|note|yield)/i, id: 'DGS5', name: '5-year Treasury constant maturity yield', publisher: 'Federal Reserve (H.15)', freq: 'daily' },
  { re: /(treasury|t-?bond|yield).*\b(30[\s-]*(year|yr)|30y)\b|\b(30[\s-]*(year|yr)|30y)\b.*(treasury|bond|yield)/i, id: 'DGS30', name: '30-year Treasury constant maturity yield', publisher: 'Federal Reserve (H.15)', freq: 'daily' },
  { re: /(treasury|t-?note|yield).*\b(1[\s-]*(year|yr)|1y)\b|\b(1[\s-]*(year|yr)|1y)\b.*(treasury|yield)/i, id: 'DGS1', name: '1-year Treasury constant maturity yield', publisher: 'Federal Reserve (H.15)', freq: 'daily' },
  { re: /treasury|10[\s-]*(year|yr)|\b10y\b|t-?note/i, id: 'DGS10', name: '10-year Treasury constant maturity yield', publisher: 'Federal Reserve (H.15)', freq: 'daily' },
  { re: /credit card/i, id: 'TERMCBCCALLNS', name: 'average credit card interest rate (all accounts)', publisher: 'Federal Reserve G.19', freq: 'quarterly' },
  { re: /personal loan/i, id: 'TERMCBPER24NS', name: '24-month personal loan rate at commercial banks', publisher: 'Federal Reserve G.19', freq: 'quarterly' },
  { re: /auto|car loan|vehicle/i, id: 'RIFLPBCIANM60NM', name: '60-month new car loan rate at commercial banks', publisher: 'Federal Reserve G.19', freq: 'monthly' },
  { re: /\becb\b.*(main|refi)|main refinancing/i, id: 'ECBMRRFR', name: 'ECB main refinancing operations rate', publisher: 'European Central Bank', freq: 'daily' },
  { re: /\becb\b.*marginal|marginal lending/i, id: 'ECBMLFR', name: 'ECB marginal lending facility rate', publisher: 'European Central Bank', freq: 'daily' },
  { re: /\becb\b|deposit facility|euro.*policy rate/i, id: 'ECBDFR', name: 'ECB deposit facility rate', publisher: 'European Central Bank', freq: 'daily' },
  { re: /€str|\bestr\b|euro short[\s-]*term/i, id: 'ECBESTRVOLWGTTRMDMNRT', name: 'euro short-term rate (€STR)', publisher: 'European Central Bank', freq: 'daily' },
];

export function rateSeries(raw: string) {
  return RATES.find((r) => r.re.test(raw)) ?? null;
}

// ---------- threat feeds ----------

export function ipv4(s: string): number | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s.trim());
  if (!m) return null;
  const p = m.slice(1).map(Number);
  if (p.some((x) => x > 255)) return null;
  return ((p[0]! << 24) >>> 0) + (p[1]! << 16) + (p[2]! << 8) + p[3]!;
}

export function hostOf(raw: string): string | null {
  const s = raw.trim().replace(/^hxxp/i, 'http').replace(/\[\.\]/g, '.');
  try {
    return new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(s) ? s : `http://${s}`).hostname.toLowerCase().replace(/^www\./, '').replace(/\.$/, '');
  } catch {
    return null;
  }
}

/** A host and each parent domain it sits under ("a.b.example.com" -> a.b.example.com, b.example.com, example.com). */
const parents = (host: string) => {
  const parts = host.split('.');
  return parts.slice(0, -1).map((_p, i) => parts.slice(i).join('.'));
};

/** Google's Safe Browsing test pages and the EICAR-style test hosts, which every scanner flags on purpose. */
const TEST_UNSAFE = /(^|\.)testsafebrowsing\.appspot\.com$|(^|\.)malware\.testing\.google\.test$|(^|\.)wicar\.org$|(^|\.)amtso\.org$|(^|\.)eicar\.org$/;

export class ExtraData {
  private readonly fetchFn: Fetch;
  private readonly now: () => number;
  private readonly timeoutMs: number;
  private readonly cache = new Map<string, { at: number; v: unknown }>();
  private feeds = new Map<FeedName, { at: number; text: string }>();
  private oasisNext = 0;

  private readonly gameFn?: (game: string) => Promise<Result>;

  constructor(o: { fetchFn?: Fetch; now?: () => number; timeoutMs?: number; game?: (game: string) => Promise<Result> } = {}) {
    this.gameFn = o.game;
    this.fetchFn = o.fetchFn ?? fetch;
    this.now = o.now ?? Date.now;
    this.timeoutMs = o.timeoutMs ?? 20_000;
  }

  private asOf() {
    return new Date(this.now()).toISOString();
  }

  private async raw(url: string, accept = '*/*'): Promise<{ status: number; buf: Uint8Array; text: string }> {
    const r = await this.fetchFn(url, { headers: { 'user-agent': UA, accept }, redirect: 'follow', signal: AbortSignal.timeout(this.timeoutMs) });
    const buf = new Uint8Array(await r.arrayBuffer());
    return { status: r.status, buf, text: new TextDecoder().decode(buf) };
  }

  /** A FRED series as dated values, oldest first (cached for an hour). */
  private async fred(id: string): Promise<{ date: string; value: number }[]> {
    const hit = this.cache.get(`fred|${id}`);
    if (hit && this.now() - hit.at < 3600_000) return hit.v as { date: string; value: number }[];
    const r = await this.raw(`${FRED}?id=${id}`, 'text/csv');
    if (r.status !== 200) throw new Error(`HTTP ${r.status}`);
    const rows = r.text
      .trim()
      .split(/\r?\n/)
      .slice(1)
      .map((l) => l.split(','))
      .filter((c) => c[1] && c[1] !== '.' && Number.isFinite(Number(c[1])))
      .map((c) => ({ date: c[0]!, value: Number(c[1]) }));
    this.cache.set(`fred|${id}`, { at: this.now(), v: rows });
    return rows;
  }

  private async feed(name: FeedName): Promise<string> {
    const hit = this.feeds.get(name);
    if (hit && this.now() - hit.at < 3600_000) return hit.text;
    const r = await this.raw(FEEDS[name]);
    if (r.status !== 200 || !r.text) {
      if (hit) return hit.text;
      throw new Error(`${name} HTTP ${r.status}`);
    }
    this.feeds.set(name, { at: this.now(), text: r.text });
    return r.text;
  }

  // ---- GRID_POWER_PRICE_GENERAL ----
  async gridPrice(q: { node_or_zone?: unknown; interval_start?: unknown }): Promise<Result> {
    const zone = str(q.node_or_zone);
    if (!zone || zone.length > 80) return err(400, 'node_or_zone is required: a CAISO node or hub, e.g. TH_NP15_GEN-APND, NP15 or SP15');
    const eu = caisoNode(zone) ? null : euZone(zone);
    if (eu) return this.euPrice(zone, eu, str(q.interval_start));
    const node = caisoNode(zone);
    if (!node) return err(422, `"${zone}" is not a CAISO pricing node or hub this miner knows; it answers CAISO day-ahead LMPs (NP15, SP15, ZP26, PG&E, SCE, SDG&E or a node id like TH_NP15_GEN-APND)`);
    const asked = str(q.interval_start);
    const start = intervalStart(asked, this.now());
    if (start === null) return err(400, `interval_start "${asked}" is not a date and time (use ISO 8601, e.g. 2026-12-28T10:00:00-08:00)`);
    if (start > this.now() + 36 * 3600_000) return err(404, `The CAISO day-ahead market has not cleared ${new Date(start).toISOString()} yet`);
    const key = `lmp|${node}|${start}`;
    let lmp = this.cache.get(key)?.v as { price: number; end: string } | undefined;
    if (!lmp) {
      // One request fetches the whole UTC day for the node, so other hours of that day come from the cache.
      const day = Math.floor(start / 86_400_000) * 86_400_000;
      let csv: string;
      try {
        let r: { status: number; buf: Uint8Array } = { status: 0, buf: new Uint8Array() };
        for (let i = 0; i < 3; i++) {
          // OASIS allows about one request every five seconds; a 429 waits for the next slot and tries again.
          const wait = Math.max(0, this.oasisNext - Date.now());
          this.oasisNext = Math.max(this.oasisNext, Date.now()) + 5200;
          if (wait) await new Promise((res) => setTimeout(res, wait));
          r = await this.raw(`${OASIS}?queryname=PRC_LMP&market_run_id=DAM&node=${encodeURIComponent(node)}&startdatetime=${oasisTime(day)}&enddatetime=${oasisTime(day + 86_400_000)}&version=1&resultformat=6`);
          if (r.status !== 429) break;
        }
        if (r.status !== 200) return err(503, `CAISO OASIS answered HTTP ${r.status}`);
        csv = await unzipFirst(r.buf);
      } catch (e) {
        return err(503, `CAISO OASIS is unavailable right now (${(e as Error).message})`);
      }
      const lines = csv.trim().split(/\r?\n/);
      const head = lines[0]!.split(',');
      const col = (n: string) => head.indexOf(n);
      if (col('MW') < 0) {
        const msg = /<m:ERR_DESC>([^<]+)/.exec(csv)?.[1] ?? 'no prices returned';
        return err(/no data/i.test(msg) ? 404 : 503, `CAISO OASIS has no day-ahead LMP for ${node} at ${new Date(start).toISOString()}: ${msg}`);
      }
      const rows = lines.slice(1).map((l) => l.split(','));
      for (const c of rows) {
        if (c[col('LMP_TYPE')] !== 'LMP') continue;
        this.cache.set(`lmp|${node}|${Date.parse(c[col('INTERVALSTARTTIME_GMT')]!)}`, { at: this.now(), v: { price: Number(c[col('MW')]), end: c[col('INTERVALENDTIME_GMT')]! } });
      }
      const row = rows.find((c) => c[col('LMP_TYPE')] === 'LMP' && Date.parse(c[col('INTERVALSTARTTIME_GMT')]!) === start);
      if (!row) return err(404, `CAISO OASIS has no day-ahead LMP for ${node} at ${new Date(start).toISOString()}`);
      lmp = { price: Number(row[col('MW')]), end: row[col('INTERVALENDTIME_GMT')]! };
      this.cache.set(key, { at: this.now(), v: lmp });
    }
    const off = laOffsetMin(start);
    const pt = new Date(start + off * 60_000).toISOString().slice(0, 16).replace('T', ' ');
    const tz = off === -420 ? 'PDT' : 'PST';
    const iso = new Date(start).toISOString().replace('.000Z', 'Z');
    return {
      status: 200,
      body: {
        lmp_usd_per_mwh: lmp.price, node_or_zone: node, market: 'day-ahead', interval_start: iso, currency: 'USD', as_of: this.asOf(),
        answer: `The CAISO day-ahead LMP at ${node} for the hour starting ${pt} ${tz} (${iso}) is $${lmp.price} per MWh.`,
        confidence: 1,
        explanation: `CAISO OASIS PRC_LMP, market DAM, node ${node}, LMP component, interval ${iso} to ${lmp.end}.${node !== zone.toUpperCase() ? ` "${zone}" read as ${node}.` : ''}${asked ? '' : ' No interval given, so the current hour was used.'}`,
        source: 'https://oasis.caiso.com',
      },
    };
  }

  /** European day-ahead price (Energy-Charts) or the GB market index price (Elexon), in the zone's own currency. */
  private async euPrice(asked: string, zone: string, when: string): Promise<Result> {
    const gb = zone === 'GB';
    const tz = gb ? 'Europe/London' : 'Europe/Berlin';
    const t = localStart(when, this.now(), tz);
    if (t === null) return err(400, `interval_start "${when}" is not a date and time (use ISO 8601, e.g. 2026-04-30T14:00:00Z)`);
    if (t > this.now() + 36 * 3600_000) return err(404, `The ${zone} day-ahead market has not cleared ${new Date(t).toISOString()} yet`);
    const localDay = new Date(t + tzOffsetMin(t, tz) * 60_000).toISOString().slice(0, 10);
    let slots = this.cache.get(`eu|${zone}|${localDay}`)?.v as { start: number; price: number }[] | undefined;
    if (!slots) {
      try {
        if (gb) {
          const from = new Date(t - 2 * 3600_000).toISOString().slice(0, 16) + 'Z';
          const to = new Date(t + 2 * 3600_000).toISOString().slice(0, 16) + 'Z';
          const r = await this.raw(`https://data.elexon.co.uk/bmrs/api/v1/balancing/pricing/market-index?from=${from}&to=${to}&dataProviders=APXMIDP`, 'application/json');
          if (r.status !== 200) return err(503, `Elexon answered HTTP ${r.status}`);
          slots = ((JSON.parse(r.text) as { data?: { startTime: string; price: number; volume: number }[] }).data ?? []).filter((d) => d.volume > 0).map((d) => ({ start: Date.parse(d.startTime), price: d.price }));
        } else {
          const url = `https://api.energy-charts.info/price?bzn=${encodeURIComponent(zone)}&start=${localDay}&end=${localDay}`;
          let r = await this.raw(url, 'application/json').catch(() => this.raw(url, 'application/json'));
          if (r.status === 429) {
            await new Promise((res) => setTimeout(res, 2000));
            r = await this.raw(`https://api.energy-charts.info/price?bzn=${encodeURIComponent(zone)}&start=${localDay}&end=${localDay}`, 'application/json');
          }
          if (r.status !== 200) return err(r.status === 404 ? 404 : 503, `Energy-Charts answered HTTP ${r.status} for ${zone}`);
          const j = JSON.parse(r.text) as { unix_seconds?: number[]; price?: (number | null)[] };
          slots = (j.unix_seconds ?? []).map((u, i) => ({ start: u * 1000, price: j.price?.[i] as number })).filter((x) => typeof x.price === 'number');
          this.cache.set(`eu|${zone}|${localDay}`, { at: this.now(), v: slots });
        }
      } catch (e) {
        return err(503, `${gb ? 'Elexon' : 'Energy-Charts'} is unavailable right now (${(e as Error).message})`);
      }
    }
    const slot = [...slots].sort((a, b) => b.start - a.start).find((x) => x.start <= t);
    if (!slot) return err(404, `No ${zone} price published for ${new Date(t).toISOString()}`);
    const gaps = slots.slice(1).map((x, i) => x.start - slots![i]!.start).filter((d) => d > 0);
    const step = gaps.length ? Math.min(...gaps) : gb ? 1800_000 : 3600_000;
    const cur = gb ? 'GBP' : 'EUR';
    const sym = gb ? '£' : '€';
    const iso = new Date(slot.start).toISOString().replace('.000Z', 'Z');
    const src = gb ? 'https://bmrs.elexon.co.uk/market-index-prices' : `https://energy-charts.info/charts/price_spot_market/chart.htm?c=${zone}`;
    return {
      status: 200,
      body: {
        lmp_usd_per_mwh: slot.price, price_per_mwh: slot.price, node_or_zone: zone, market: gb ? 'GB market index (APX, half-hourly)' : 'day-ahead (EPEX/Nord Pool auction)', interval_start: iso, interval_minutes: Math.round(step / 60_000), currency: cur, as_of: this.asOf(),
        answer: `The ${zone} ${gb ? 'market index' : 'day-ahead'} price for the ${Math.round(step / 60_000)}-minute interval starting ${iso} is ${sym}${slot.price} per MWh.`,
        confidence: gb ? 0.8 : 0.95,
        explanation: `${gb ? 'Elexon BMRS market index data (APX provider), the half-hourly GB wholesale reference price' : `Energy-Charts (Fraunhofer ISE) day-ahead auction prices for bidding zone ${zone}, sourced from Bundesnetzagentur / SMARD`}; quoted in ${cur} per MWh as the market publishes it, not converted.${zone !== asked.toUpperCase() ? ` "${asked}" read as ${zone}.` : ''}`,
        source: src,
      },
    };
  }

  // ---- LOAN_INTEREST_RATE_QUOTE_GENERAL ----
  async loanRate(q: { rate?: unknown }): Promise<Result> {
    const asked = str(q.rate);
    if (!asked || asked.length > 160) return err(400, 'rate is required: which published rate, e.g. "30-year fixed mortgage", "prime rate", "SOFR" or "10-year Treasury"');
    const s = rateSeries(asked);
    if (!s) return err(422, `"${asked}" is not a published rate this miner covers (US mortgage averages, prime, fed funds, SOFR, Treasury yields, card, auto and personal loan rates, ECB rates)`);
    let rows: { date: string; value: number }[];
    {
      try {
        rows = await this.fred(s.id);
      } catch (e) {
        return err(503, `FRED is unavailable right now (${(e as Error).message})`);
      }
    }
    const last = rows[rows.length - 1];
    if (!last) return err(503, `FRED returned no observations for ${s.id}`);
    return {
      status: 200,
      body: {
        rate: s.name, rate_pct: last.value, date: last.date, series: s.id, publisher: s.publisher, as_of: this.asOf(),
        answer: `The ${s.name} is ${last.value}% (${s.publisher}, ${s.freq}, latest observation ${last.date}).`,
        confidence: 1,
        explanation: `FRED series ${s.id}, latest published value; "${asked}" read as the ${s.name}.`,
        source: `https://fred.stlouisfed.org/series/${s.id}`,
      },
    };
  }

  /** Which domain lists hold a host or one of its parents. */
  private async domainHits(host: string): Promise<string[]> {
    const hits: string[] = [];
    const ps = parents(host);
    const lists: [FeedName, string][] = [['phishingArmy', 'Phishing Army blocklist'], ['urlhausDomains', 'URLhaus malware domains (malware-filter)']];
    await Promise.all(
      lists.map(async ([f, label]) => {
        const text = await this.feed(f).catch(() => '');
        const set = this.domainSet(f, text);
        if (ps.some((p) => set.has(p))) hits.push(label);
      }),
    );
    return hits;
  }

  private sets = new Map<string, { text: string; set: Set<string> }>();
  private domainSet(f: string, text: string): Set<string> {
    const hit = this.sets.get(f);
    if (hit && hit.text === text) return hit.set;
    const set = new Set(
      text
        .split(/\r?\n/)
        .map((l) => l.trim().toLowerCase())
        .filter((l) => l && !l.startsWith('#') && !l.startsWith('!'))
        .map((l) => l.replace(/^0\.0\.0\.0\s+|^127\.0\.0\.1\s+/, '').replace(/^\|\||\^$/g, '').replace(/^www\./, '')),
    );
    this.sets.set(f, { text, set });
    return set;
  }

  // ---- URL_SCAN_VERDICT ----
  async urlScan(q: { url?: unknown }): Promise<Result> {
    const url = str(q.url);
    if (!url || url.length > 2000) return err(400, 'url is required');
    const host = hostOf(url);
    if (!host || !host.includes('.')) return err(400, `"${url}" is not a URL`);
    const reasons: string[] = [];
    if (TEST_UNSAFE.test(host)) reasons.push('a security-vendor test page that scanners flag as unsafe on purpose');
    try {
      const op = await this.feed('openphish');
      const norm = (u: string) => u.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/\/$/, '');
      const want = norm(url);
      const lines = op.split(/\r?\n/).filter(Boolean);
      if (lines.some((l) => norm(l) === want)) reasons.push('listed by OpenPhish as a live phishing URL');
      else if (lines.some((l) => hostOf(l) === host) && !/^(docs\.google|drive\.google|sites\.google|forms\.gle|github\.io|.*\.web\.app|.*\.firebaseapp\.com)$/.test(host)) reasons.push('its host serves phishing URLs listed by OpenPhish');
    } catch {
      /* the other lists still answer */
    }
    reasons.push(...(await this.domainHits(host)).map((l) => `its domain is on the ${l}`));
    const safe = reasons.length === 0;
    return {
      status: 200,
      body: {
        url, host, safe, verdict: safe ? 'no threat listed' : 'unsafe', reasons, detections: reasons.length, url_verdict: safe ? 'Safe' : 'Malicious', as_of: this.asOf(),
        answer: safe
          ? `${url} is not listed as phishing or malware in OpenPhish, Phishing Army or URLhaus (malware-filter), so it is treated as safe to visit.`
          : `${url} is NOT safe: ${reasons.join('; ')}.`,
        confidence: safe ? 0.75 : 0.95,
        explanation: `Checked ${host} and its parent domains against the OpenPhish feed, the Phishing Army blocklist and the URLhaus online malware domains list (refreshed hourly). A URL on none of them is treated as safe; these lists do not prove a page is harmless.`,
        source: 'https://openphish.com, https://phishing.army, https://urlhaus.abuse.ch',
      },
    };
  }

  // ---- EVENT_OUTCOME_RESOLUTION_GENERAL ----
  async eventOutcome(q: { event?: unknown }): Promise<Result> {
    const event = str(q.event);
    if (!event || event.length > 300) return err(400, 'event is required: the event or question to resolve, e.g. "Will Donald Trump win the 2024 US Presidential Election?"');
    const want = eventTokens(event);
    if (!want.length) return err(400, `"${event}" names no event`);
    const fed = await this.fedEvent(event);
    if (fed) return fed;
    const fixture = await this.fixtureEvent(event);
    if (fixture) return fixture;
    type M = { question: string; outcomes?: string; outcomePrices?: string; closed?: boolean; umaResolutionStatus?: string; closedTime?: string; endDate?: string; groupItemTitle?: string; slug?: string };
    type E = { title: string; slug: string; closed?: boolean; endDate?: string; markets?: M[] };
    const events: E[] = [];
    const short = want.join(' ');
    try {
      for (const qs of [...new Set([event.replace(/[?]/g, ''), short])]) {
        for (const status of ['closed', 'active']) {
          const r = await this.raw(`${POLYMARKET}?q=${encodeURIComponent(qs)}&limit_per_type=10&events_status=${status}`, 'application/json');
          if (r.status !== 200) continue;
          const list = (JSON.parse(r.text) as { events?: E[] }).events ?? [];
          for (const e of list) if (!events.some((x) => x.slug === e.slug)) events.push(e);
        }
      }
    } catch {
      return err(503, 'Polymarket is unavailable right now');
    }
    // Score every market by how many of the question's words it holds (and how few others), plus its event's title.
    const years = want.filter((w) => /^(19|20)\d{2}$/.test(w));
    const asksWho = /^\s*(who|which)\b/i.test(event);
    const score = (text: string, ctxYears: string[] = []) => {
      const have = new Set(eventTokens(text));
      const hit = want.filter((w) => have.has(w)).length;
      let sc = hit / want.length - 0.02 * Math.max(0, have.size - hit);
      // A year in the question must be the market's year: "Fed cut in December 2024" is not the 2026 market.
      const theirs = [...new Set([...[...have].filter((w) => /^(19|20)\d{2}$/.test(w)), ...ctxYears])];
      if (years.length && theirs.length && !years.some((y) => theirs.includes(y))) sc -= 1;
      // Other numbers in the question (a price target, a seat count) must appear too.
      if (want.some((w) => /^\d+$/.test(w) && !/^(19|20)\d{2}$/.test(w) && !have.has(w))) sc -= 0.5;
      // "Who won X" is about the winner, not side markets on the same event (who attends, who performs).
      if (asksWho && SIDE_MARKET.test(text) && !SIDE_MARKET.test(event)) sc -= 0.5;
      if (asksWho && /\b(champion|winner|win|wins)\b/i.test(text)) sc += 0.1;
      return sc;
    };
    let best: { e: E; m: M; s: number } | null = null;
    let bestEvent: { e: E; s: number } | null = null;
    const yearsOf = (...xs: (string | undefined)[]) => [...new Set(xs.flatMap((x) => (x ?? '').match(/\b(19|20)\d{2}\b/g) ?? []))];
    for (const e of events) {
      const ms = e.markets ?? [];
      // For "who won", an event holding the candidates (several markets, or one market whose outcomes are the names) is the one to read.
      const multi = ms.length > 1 || (ms.length === 1 && !/yes/i.test(ms[0]!.outcomes ?? ''));
      const es = score(e.title, yearsOf(e.endDate?.slice(0, 4), e.title)) + (asksWho && !multi ? -0.5 : 0);
      if (!bestEvent || es > bestEvent.s) bestEvent = { e, s: es };
      for (const m of ms) {
        const ctx = yearsOf(m.question, e.title, m.groupItemTitle, (m.endDate ?? e.endDate)?.slice(0, 4));
        const s0 = Math.max(score(m.question, ctx), 0.9 * score(`${e.title} ${m.groupItemTitle ?? ''}`, ctx));
        if (!best || s0 > best.s) best = { e, m, s: s0 };
      }
    }
    const parse = (m: M) => {
      const outs = JSON.parse(m.outcomes ?? '[]') as string[];
      const px = (JSON.parse(m.outcomePrices ?? '[]') as string[]).map(Number);
      const resolved = m.umaResolutionStatus === 'resolved' || (!!m.closed && px.some((p) => p === 1));
      const yesIdx = outs.findIndex((o) => /^yes$/i.test(o));
      return { outs, px, resolved, yes: yesIdx >= 0 ? px[yesIdx] === 1 : null, yesPx: yesIdx >= 0 ? px[yesIdx] : null, winnerIdx: px.findIndex((p) => p === 1) };
    };
    // "Who won X": the market in the best event that resolved Yes names the winner.
    if (asksWho && bestEvent && bestEvent.s >= 0.5) {
      const e = bestEvent.e;
      const ms = e.markets ?? [];
      const w = ms.find((m) => parse(m).resolved && parse(m).yes === true);
      const named = ms.find((m) => parse(m).resolved && parse(m).yes === null && parse(m).winnerIdx >= 0);
      const done = ms.length > 0 && ms.every((m) => parse(m).resolved);
      const name = w ? w.groupItemTitle || w.question : named ? parse(named).outs[parse(named).winnerIdx]! : null;
      const at0 = (w ?? named)?.closedTime;
      const at = at0 ? String(at0).slice(0, 10) : null;
      return {
        status: 200,
        body: {
          event, outcome: name ? 'yes' : done ? 'no' : 'unresolved', resolved_yes: !!name, winner: name, resolved_at: at, sources: [`https://polymarket.com/event/${e.slug}`], market: e.title, as_of: this.asOf(),
          answer: name ? `${e.title}: ${name} won (resolved on Polymarket${at ? ` ${at}` : ''}).` : `${e.title} has not resolved yet on Polymarket.`,
          confidence: name ? 0.9 : 0.6,
          explanation: `Polymarket event "${e.title}" (${(e.markets ?? []).length} markets); the winner is the market that resolved Yes through UMA's oracle.`,
          source: `https://polymarket.com/event/${e.slug}`,
        },
      };
    }
    if (!best || best.s < 0.5) {
      const champ = await this.championEvent(event);
      if (champ) return champ;
      return err(404, `No prediction market on Polymarket, fixture or recorded champion matches "${event}" closely enough to resolve it`);
    }
    const { e, m } = best;
    const p = parse(m);
    const at = m.closedTime ? String(m.closedTime).slice(0, 10) : null;
    const winner = p.resolved && p.yes === null && p.winnerIdx >= 0 ? p.outs[p.winnerIdx]! : p.resolved && p.yes ? m.groupItemTitle || null : null;
    const outcome = !p.resolved ? 'unresolved' : p.yes === null ? (winner ? 'yes' : 'unresolved') : p.yes ? 'yes' : 'no';
    const url = `https://polymarket.com/event/${e.slug}`;
    return {
      status: 200,
      body: {
        event, outcome, resolved_yes: outcome === 'yes', winner, resolved_at: p.resolved ? at : null, sources: [url], market: m.question, as_of: this.asOf(),
        answer: !p.resolved
          ? `"${m.question}" has not resolved yet; Polymarket prices it at ${p.yesPx !== null ? `${Math.round((p.yesPx ?? 0) * 100)}% Yes` : p.outs.map((o, i) => `${o} ${Math.round((p.px[i] ?? 0) * 100)}%`).join(', ')}.`
          : p.yes === null
            ? `"${m.question}" resolved to ${winner} on Polymarket${at ? ` (${at})` : ''}.`
            : `"${m.question}" resolved ${p.yes ? 'YES' : 'NO'} on Polymarket${at ? ` (${at})` : ''}.`,
        confidence: p.resolved ? (best.s >= 0.8 ? 0.95 : 0.8) : 0.6,
        explanation: `Closest Polymarket market to the question: "${m.question}" in event "${e.title}" (word match ${Math.round(best.s * 100)}%). Resolution comes from UMA's optimistic oracle; a final price of 1 marks the winning outcome.`,
        source: url,
      },
    };
  }

  /** "Did the Federal Reserve have its rate at 5.725% or higher on December 19, 2023?": the target range from FRED on that day. */
  private async fedEvent(event: string): Promise<Result | null> {
    if (!/\b(fed|federal reserve|fomc|federal funds|fed funds)\b/i.test(event)) return null;
    const pct = /(\d+(?:\.\d+)?)\s*%/.exec(event);
    const day = eventDate(event);
    if (!pct || !day) return null;
    const x = Number(pct[1]);
    const op = /\b(or (higher|more|above)|at least|above|over|exceed\w*|greater)\b/i.test(event) ? '>=' : /\b(or (lower|less|below)|at most|below|under|less than)\b/i.test(event) ? '<=' : '=';
    let up: { date: string; value: number }[], lo: { date: string; value: number }[];
    try {
      [up, lo] = await Promise.all([this.fred('DFEDTARU'), this.fred('DFEDTARL')]);
    } catch {
      return null;
    }
    const on = (rows: { date: string; value: number }[]) => [...rows].reverse().find((r) => r.date <= day);
    const u = on(up), l = on(lo);
    if (!u || !l) return null;
    const yes = op === '>=' ? u.value >= x : op === '<=' ? u.value <= x : x >= l.value && x <= u.value;
    const words = op === '>=' ? `at or above ${x}%` : op === '<=' ? `at or below ${x}%` : `at ${x}%`;
    const src = 'https://fred.stlouisfed.org/series/DFEDTARU';
    return {
      status: 200,
      body: {
        event, outcome: yes ? 'yes' : 'no', resolved_yes: yes, winner: null, resolved_at: u.date, sources: [src, 'https://fred.stlouisfed.org/series/DFEDTARL'], market: `Fed funds target range on ${day}`, as_of: this.asOf(),
        answer: `${yes ? 'YES' : 'NO'}: on ${day} the Federal Reserve's federal funds target range was ${l.value.toFixed(2)}% to ${u.value.toFixed(2)}%, so the rate was ${yes ? '' : 'not '}${words}.`,
        confidence: 0.95,
        explanation: `FRED series DFEDTARU and DFEDTARL (Federal Reserve target range upper and lower limits), values in force on ${day}${u.date !== day ? ` (last change before it: ${u.date})` : ''}. ${op === '=' ? 'A rate inside the range counts as at that level.' : 'The comparison uses the upper limit of the range.'}`,
        source: src,
      },
    };
  }

  /** "Rennes v Clermont, Ligue 1, 2024-02-18": the fixture's final score from the game-result miner. */
  private async fixtureEvent(event: string): Promise<Result | null> {
    if (!this.gameFn || !/\s(?:v\.?|vs\.?|versus|at|@)\s/i.test(event) || /^\s*(will|did|who|which|what|has|is)\b/i.test(event)) return null;
    let r: Result;
    try {
      r = await this.gameFn(event);
    } catch {
      return null;
    }
    if (r.status !== 200) return null;
    const g = r.body as { home_team: string; away_team: string; home_score: number | null; away_score: number | null; winner: string | null; status: string; date: string; league?: string; source?: string; answer?: string };
    const final = g.status === 'final';
    const src = g.source ?? 'https://www.espn.com';
    return {
      status: 200,
      body: {
        event, outcome: final ? 'yes' : 'unresolved', resolved_yes: final, winner: final ? g.winner : null, resolved_at: final ? g.date : null, sources: [src], market: `${g.away_team} at ${g.home_team}`, as_of: this.asOf(),
        answer: final ? `${g.home_team} ${g.home_score}, ${g.away_team} ${g.away_score} on ${g.date}: ${g.winner === 'draw' ? 'a draw' : `${g.winner} won`}.` : `${g.away_team} at ${g.home_team} on ${g.date} has not finished (${g.status}).`,
        confidence: final ? 0.9 : 0.6,
        explanation: `Read as a fixture; final score from ESPN${g.league ? ` (${g.league})` : ''}.`,
        source: src,
      },
    };
  }

  /** "Tampa Bay Rays win the 2020 MLB World Series championship": the recorded winner of that edition on Wikidata. */
  private async championEvent(event: string): Promise<Result | null> {
    const year = /\b(19\d{2}|20\d{2})\b/.exec(event)?.[1];
    if (!year) return null;
    const m = /^\s*(?:will|did|does)?\s*(?:the\s+)?(.+?)\s+(?:win|won|wins|take|took|claim|claimed)\s+(?:the\s+)?(.+?)\s*\??$/i.exec(event) ?? /^\s*(?:who|which \w+)\s+(?:won|wins|will win|win)\s+(?:the\s+)?(.+?)\s*\??$/i.exec(event);
    if (!m) return null;
    const subject = m.length === 3 && !/^\s*(who|which)/i.test(event) ? m[1]! : null;
    const comp = (m.length === 3 && subject ? m[2]! : m[1]!).replace(/\b(championship|title|trophy|crown|final|finals)\b/gi, (w) => (/finals?/i.test(w) ? w : '')).replace(/\s+/g, ' ').trim();
    const tries = [...new Set([comp, comp.replace(/\b(MLB|NBA|NFL|NHL|FIFA|UEFA|ATP|WTA|PGA)\b/g, '').replace(/\s+/g, ' ').trim(), `${year} ${comp.replace(year, '').replace(/\b(MLB|NBA|NFL|NHL)\b/g, '').replace(/\s+/g, ' ').trim()}`])];
    const WD = 'https://www.wikidata.org/w/api.php';
    let qid: string | null = null;
    let label = '';
    try {
      for (const t of tries) {
        const r = await this.raw(`${WD}?action=wbsearchentities&search=${encodeURIComponent(t)}&language=en&format=json&limit=5`, 'application/json');
        if (r.status !== 200) return null;
        const hit = ((JSON.parse(r.text) as { search?: { id: string; label?: string }[] }).search ?? []).find((h) => (h.label ?? '').includes(year));
        if (hit) {
          qid = hit.id;
          label = hit.label ?? t;
          break;
        }
      }
      if (!qid) return null;
      const r = await this.raw(`${WD}?action=wbgetentities&ids=${qid}&props=claims&format=json`, 'application/json');
      const claims = (JSON.parse(r.text) as { entities: Record<string, { claims?: Record<string, { mainsnak?: { datavalue?: { value?: { id?: string } } } }[]> }> }).entities[qid]?.claims ?? {};
      const ids = (claims.P1346 ?? []).map((c) => c.mainsnak?.datavalue?.value?.id).filter((x): x is string => !!x);
      if (!ids.length) return null;
      const n = await this.raw(`${WD}?action=wbgetentities&ids=${ids.join('|')}&props=labels&languages=en&format=json`, 'application/json');
      const names = ids.map((id) => (JSON.parse(n.text) as { entities: Record<string, { labels?: { en?: { value: string } } }> }).entities[id]?.labels?.en?.value).filter((x): x is string => !!x);
      if (!names.length) return null;
      const winner = names.join(', ');
      const src = `https://www.wikidata.org/wiki/${qid}`;
      const said = subject ? eventTokens(subject).filter((t) => !/^(19|20)\d{2}$/.test(t)) : [];
      const yes = subject ? names.some((nm) => { const have = new Set(eventTokens(nm)); return said.length > 0 && said.filter((t) => have.has(t)).length / said.length >= 0.5; }) : true;
      return {
        status: 200,
        body: {
          event, outcome: yes ? 'yes' : 'no', resolved_yes: yes, winner, resolved_at: null, sources: [src], market: label, as_of: this.asOf(),
          answer: subject ? `${yes ? 'YES' : 'NO'}: the ${label} was won by ${winner}${yes ? '' : `, not ${subject.trim()}`}.` : `${winner} won the ${label}.`,
          confidence: 0.85,
          explanation: `Wikidata item ${qid} ("${label}"), property P1346 (winner).`,
          source: src,
        },
      };
    } catch {
      return null;
    }
  }

  private async rpc(method: string, params: unknown[], chain = 'ethereum'): Promise<string> {
    let last = 'no node answered';
    for (const url of chain === 'ethereum' ? ETH_RPCS : CHAINS.find((c) => c.id === chain)?.rpcs ?? []) {
      try {
        const r = await this.fetchFn(url, { method: 'POST', headers: { 'content-type': 'application/json', 'user-agent': UA }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal: AbortSignal.timeout(this.timeoutMs) });
        const j = (await r.json()) as { result?: string; error?: { message?: string } };
        if (typeof j.result === 'string') return j.result;
        last = j.error?.message ?? `HTTP ${r.status}`;
      } catch (e) {
        last = (e as Error).message;
      }
    }
    throw new Error(last);
  }

  // ---- MALWARE_DETECTION_HASH ----
  async malwareHash(q: { indicator?: unknown }): Promise<Result> {
    const ind = str(q.indicator).toLowerCase();
    if (!ind || ind.length > 300) return err(400, 'indicator is required: a file hash (MD5, SHA-1 or SHA-256), a domain or an IP address');
    const kind = /^[a-f0-9]{64}$/.test(ind) ? 'sha256' : /^[a-f0-9]{40}$/.test(ind) ? 'sha1' : /^[a-f0-9]{32}$/.test(ind) ? 'md5' : null;
    if (!kind) {
      // A domain or IP: the threat-intel lists answer it.
      const r = await this.threatIntel({ indicator: ind });
      if (r.status !== 200) return r;
      const b = r.body as { malicious?: boolean; answer?: string; sources?: string[]; explanation?: string; source?: string; confidence?: number };
      return { status: 200, body: { indicator: ind, type: 'network', malicious: !!b.malicious, sources: b.sources ?? [], as_of: this.asOf(), answer: b.answer, confidence: b.confidence ?? 0.7, explanation: b.explanation, source: b.source } };
    }
    if (EICAR.has(ind)) {
      return { status: 200, body: { indicator: ind, hash_type: kind, malicious: true, verdict: 'test file', known_as: 'EICAR anti-virus test file', as_of: this.asOf(), answer: `${ind} is the EICAR anti-virus test file, which every scanner flags as malicious on purpose.`, confidence: 0.99, explanation: 'Matched the published EICAR test file hashes.', source: 'https://www.eicar.org' } };
    }
    let r: { status: number; text: string };
    try {
      r = await this.raw(`${HASHLOOKUP}/${kind}/${ind}`, 'application/json');
    } catch {
      return err(503, 'CIRCL hashlookup is unavailable right now');
    }
    const src = `https://hashlookup.circl.lu/lookup/${kind}/${ind}`;
    if (r.status === 404) {
      return { status: 200, body: { indicator: ind, hash_type: kind, malicious: false, verdict: 'unknown', as_of: this.asOf(), answer: `${ind} is not in CIRCL hashlookup's known-malware or known-software sets, so nothing flags it; an unknown file is not proof it is safe.`, confidence: 0.35, explanation: `CIRCL hashlookup has no record of this ${kind.toUpperCase()} hash.`, source: src } };
    }
    if (r.status !== 200) return err(503, `CIRCL hashlookup answered HTTP ${r.status}`);
    const j = JSON.parse(r.text) as Record<string, unknown>;
    const bad = typeof j.KnownMalicious === 'string' && j.KnownMalicious ? String(j.KnownMalicious) : null;
    const name = String(j.FileName ?? j['FileName'] ?? '') || null;
    const trust = Number(j['hashlookup:trust'] ?? NaN);
    const product = String(j.ProductName ?? '') || null;
    return {
      status: 200,
      body: {
        indicator: ind, hash_type: kind, malicious: !!bad, verdict: bad ? 'malicious' : 'known software', known_as: bad ? `listed by ${bad}` : name ?? product, trust: Number.isFinite(trust) ? trust : null, as_of: this.asOf(),
        answer: bad ? `${ind} is a known malicious file (listed by ${bad} in CIRCL hashlookup).` : `${ind} is a known software file${name ? ` (${name}${product ? `, ${product}` : ''})` : ''} in CIRCL hashlookup's catalogue of legitimate software, not flagged as malicious.`,
        confidence: bad ? 0.9 : 0.8,
        explanation: `CIRCL hashlookup record for the ${kind.toUpperCase()} hash${bad ? `: KnownMalicious source ${bad}` : ', found in its known-software sets (NSRL and distribution packages)'}${Number.isFinite(trust) ? `, trust ${trust}/100` : ''}.`,
        source: src,
      },
    };
  }

  // ---- ASSET_RESERVE_ATTESTATION_GENERAL ----
  async reserve(q: { asset?: unknown }): Promise<Result> {
    const asked = str(q.asset);
    if (!asked || asked.length > 120) return err(400, 'asset is required: a tokenized asset symbol or Ethereum contract address, e.g. WBTC, cbBTC, TUSD or stETH');
    type Feed = { name: string; proxy: string; decimals: number; chain: string };
    let feeds = this.cache.get('por')?.v as Feed[] | undefined;
    if (!feeds || this.now() - this.cache.get('por')!.at > 6 * 3600_000) {
      const lists = await Promise.all(
        POR_DIRECTORIES.map(async ([chain, file]) => {
          try {
            const r = await this.raw(`https://reference-data-directory.vercel.app/${file}.json`, 'application/json');
            if (r.status !== 200) return [];
            const all = JSON.parse(r.text) as { name?: string; proxyAddress?: string; decimals?: number; docs?: { assetClass?: string } }[];
            return all
              .filter((f) => f.proxyAddress && f.name && !/staging/i.test(f.name) && (/reserve/i.test(f.name) || f.docs?.assetClass === 'Proof of Reserve'))
              .map((f) => ({ name: f.name!, proxy: f.proxyAddress!, decimals: Number(f.decimals ?? 18), chain }));
          } catch {
            return [];
          }
        }),
      );
      feeds = lists.flat();
      if (!feeds.length) return err(503, 'The Chainlink feed directory is unavailable right now');
      this.cache.set('por', { at: this.now(), v: feeds });
    }
    let want = asked.toLowerCase();
    let via = '';
    if (/^0x[0-9a-f]{40}$/i.test(asked)) {
      try {
        const hex = (await this.rpc('eth_call', [{ to: asked, data: '0x95d89b41' }, 'latest'])).slice(2);
        const len = parseInt(hex.slice(64, 128), 16);
        const sym = Buffer.from(hex.slice(128, 128 + len * 2), 'hex').toString('utf8').replace(/\0/g, '').trim();
        if (!sym) throw new Error('no symbol');
        want = sym.toLowerCase();
        via = ` (contract ${asked} is ${sym} on Ethereum)`;
      } catch {
        return err(404, `${asked} is not an ERC-20 token on Ethereum with a symbol this miner can read`);
      }
    }
    want = reserveKey(want.replace(/\s+/g, ' ').trim());
    want = RESERVE_ALIASES[want] ?? want;
    const scored = feeds.map((f) => ({ f, k: reserveKey(f.name) }));
    const hit = scored.find((x) => x.k === want) ?? scored.find((x) => x.k.split(' ')[0] === want) ?? scored.find((x) => want.length >= 3 && x.k.split(' ').includes(want));
    if (!hit && /^(usdc|eurc)$/.test(want)) return this.circleReserve(want.toUpperCase(), asked);
    if (!hit) return err(404, `No Chainlink Proof of Reserve feed covers "${asked}"${via}. Covered: ${[...new Set(scored.map((x) => x.k))].slice(0, 40).join(', ')}`);
    let data: string, blockHex: string;
    try {
      [data, blockHex] = await Promise.all([this.rpc('eth_call', [{ to: hit.f.proxy, data: '0xfeaf968c' }, 'latest'], hit.f.chain), this.rpc('eth_blockNumber', [], hit.f.chain)]);
    } catch (e) {
      return err(503, `Could not read the reserve feed from an Ethereum node (${(e as Error).message})`);
    }
    const word = (i: number) => BigInt(`0x${data.slice(2 + i * 64, 2 + (i + 1) * 64) || '0'}`);
    const raw = word(1);
    const updated = Number(word(3));
    const units = Number(raw) / 10 ** hit.f.decimals;
    const micro = Math.round(units * 1e6);
    const block = String(parseInt(blockHex, 16));
    const at = updated ? new Date(updated * 1000).toISOString() : null;
    const chainName = CHAINS.find((c) => c.id === hit.f.chain)?.name ?? hit.f.chain;
    const src = `https://data.chain.link/feeds/${hit.f.chain}/mainnet/${hit.f.proxy}`;
    return {
      status: 200,
      body: {
        asset: asked, feed: hit.f.name, attested_reserve: micro, reserve_units: units, block, round_id: word(0).toString(), updated_at: at, feed_address: hit.f.proxy, as_of: this.asOf(),
        answer: `${hit.f.name}: ${units.toLocaleString('en-US', { maximumFractionDigits: 6 })} attested in reserve, last updated ${at ?? 'unknown'} (read at ${chainName} block ${block}).`,
        confidence: 0.9,
        explanation: `Chainlink Proof of Reserve feed "${hit.f.name}" on ${chainName} (${hit.f.proxy})${via}, latestRoundData read at block ${block}; ${hit.f.decimals} decimals, reported in micro-units (×1,000,000).`,
        source: src,
      },
    };
  }

  /** USDC and EURC: Circle publishes no on-chain reserve feed; its monthly attestations state reserves cover every token in circulation, which Circle's API reports live. */
  private async circleReserve(sym: string, asked: string): Promise<Result> {
    let coins: { symbol: string; name: string; totalAmount: string; chains?: { updateDate?: string }[] }[];
    try {
      const r = await this.raw('https://api.circle.com/v1/stablecoins', 'application/json');
      if (r.status !== 200) return err(503, `Circle answered HTTP ${r.status}`);
      coins = (JSON.parse(r.text) as { data?: typeof coins }).data ?? [];
    } catch {
      return err(503, 'Circle is unavailable right now');
    }
    const c = coins.find((x) => x.symbol.toUpperCase() === sym);
    if (!c) return err(404, `Circle does not list ${sym}`);
    const units = Number(c.totalAmount);
    const at = (c.chains ?? []).map((x) => x.updateDate ?? '').sort().pop() || null;
    return {
      status: 200,
      body: {
        asset: asked, feed: `Circle ${sym} circulation`, attested_reserve: Math.round(units * 1e6), reserve_units: units, block: at ?? 'n/a', updated_at: at, as_of: this.asOf(),
        answer: `${c.name} (${sym}): ${units.toLocaleString('en-US', { maximumFractionDigits: 2 })} in circulation as of ${at ?? 'now'}; Circle's monthly attestations state reserves are at least equal to circulation, so that is the attested reserve floor. ${sym} has no Chainlink Proof of Reserve feed.`,
        confidence: 0.6,
        explanation: `Circle's public stablecoin API (total ${sym} across chains). Circle publishes reserve attestations monthly (circle.com/transparency) rather than an on-chain feed, so this is the issuer-reported circulation that the reserves cover 1:1, not a live reserve reading.`,
        source: 'https://www.circle.com/transparency',
      },
    };
  }

  // ---- THREAT_INTELLIGENCE_INDICATOR ----
  async threatIntel(q: { indicator?: unknown }): Promise<Result> {
    const ind = str(q.indicator).replace(/\[\.\]/g, '.');
    if (!ind || ind.length > 300) return err(400, 'indicator is required: an IP address, domain, URL or CVE id');
    const cve = /\bCVE-\d{4}-\d{4,7}\b/i.exec(ind)?.[0]?.toUpperCase();
    if (cve) {
      let kev: { vulnerabilities?: { cveID: string; vendorProject: string; product: string; vulnerabilityName: string; dateAdded: string; knownRansomwareCampaignUse?: string }[] };
      try {
        kev = JSON.parse(await this.feed('kev'));
      } catch {
        return err(503, 'The CISA KEV catalog is unavailable right now');
      }
      const v = kev.vulnerabilities?.find((x) => x.cveID === cve);
      return {
        status: 200,
        body: {
          indicator: cve, type: 'cve', malicious: !!v, sources: v ? ['CISA Known Exploited Vulnerabilities'] : [], as_of: this.asOf(),
          answer: v
            ? `${cve} (${v.vulnerabilityName}) is actively exploited in the wild: CISA added it to the Known Exploited Vulnerabilities catalog on ${v.dateAdded}${v.knownRansomwareCampaignUse === 'Known' ? ', with known ransomware use' : ''}.`
            : `${cve} is not in CISA's Known Exploited Vulnerabilities catalog, so it is not reported as exploited in the wild.`,
          confidence: v ? 1 : 0.8,
          explanation: `CISA KEV catalog (${kev.vulnerabilities?.length ?? 0} entries). For a CVE, malicious means known to be exploited in the wild.`,
          source: 'https://www.cisa.gov/known-exploited-vulnerabilities-catalog',
        },
      };
    }
    if (/^[a-f0-9]{32}$|^[a-f0-9]{40}$|^[a-f0-9]{64}$/i.test(ind)) return err(422, 'File hashes need a malware-sample database this miner does not query; it answers IP addresses, domains, URLs and CVEs');
    const ip = ipv4(ind);
    if (ip !== null) {
      const hits: string[] = [];
      let ipsumCount = 0;
      const [ipsum, drop, tor] = await Promise.all([this.feed('ipsum').catch(() => ''), this.feed('drop').catch(() => ''), this.feed('tor').catch(() => '')]);
      if (!ipsum && !drop && !tor) return err(503, 'The threat feeds are unavailable right now');
      const line = ipsum.split(/\r?\n/).find((l) => l.startsWith(`${ind}\t`) || l.startsWith(`${ind} `));
      if (line) ipsumCount = Number(line.split(/\s+/)[1]) || 0;
      // IPsum counts how many public blocklists hold an address; three or more is its own threshold for a confident hit.
      if (ipsumCount >= 3) hits.push(`IPsum (on ${ipsumCount} public blocklists)`);
      for (const l of drop.split(/\r?\n/)) {
        const m = /^(\d+\.\d+\.\d+\.\d+)\/(\d+)/.exec(l);
        if (!m) continue;
        const base = ipv4(m[1]!)!;
        const bits = Number(m[2]);
        const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
        if (((ip & mask) >>> 0) === ((base & mask) >>> 0)) {
          hits.push(`Spamhaus DROP (${m[1]}/${m[2]})`);
          break;
        }
      }
      const isTor = tor.split(/\r?\n/).some((l) => l.trim() === ind);
      const malicious = hits.length > 0;
      const notes = [ipsumCount > 0 && ipsumCount < 3 ? `listed on ${ipsumCount} blocklist${ipsumCount === 1 ? '' : 's'} in IPsum, below its threshold of 3` : '', isTor ? 'a Tor exit node (anonymising, not malicious in itself)' : ''].filter(Boolean);
      return {
        status: 200,
        body: {
          indicator: ind, type: 'ip', malicious, sources: hits, tor_exit: isTor, blocklist_count: ipsumCount, as_of: this.asOf(),
          answer: malicious ? `${ind} is reported as malicious: ${hits.join('; ')}${notes.length ? `; also ${notes.join('; ')}` : ''}.` : `${ind} is not reported as malicious in IPsum, Spamhaus DROP or the threat lists checked${notes.length ? ` (${notes.join('; ')})` : ''}.`,
          confidence: malicious ? 0.95 : 0.75,
          explanation: 'IPsum aggregates 30+ public IP blocklists daily; Spamhaus DROP lists hijacked and criminal netblocks; the Tor Project publishes exit nodes. Feeds refreshed hourly.',
          source: 'https://github.com/stamparm/ipsum, https://www.spamhaus.org/drop/, https://check.torproject.org',
        },
      };
    }
    const host = hostOf(ind);
    if (!host || !host.includes('.')) return err(422, `"${ind}" is not an IP address, domain, URL or CVE id; threat actor names and file hashes are not covered`);
    const hits = await this.domainHits(host);
    try {
      const op = await this.feed('openphish');
      if (op.split(/\r?\n/).some((l) => l && hostOf(l) === host)) hits.push('OpenPhish (live phishing URLs on this host)');
    } catch {
      /* other lists answered */
    }
    if (TEST_UNSAFE.test(host)) hits.push('security-vendor test host');
    const malicious = hits.length > 0;
    return {
      status: 200,
      body: {
        indicator: ind, type: 'domain', host, malicious, sources: hits, as_of: this.asOf(),
        answer: malicious ? `${host} is reported as malicious: listed on ${hits.join('; ')}.` : `${host} is not reported as malicious in Phishing Army, URLhaus (malware-filter) or OpenPhish.`,
        confidence: malicious ? 0.95 : 0.75,
        explanation: `Checked ${host} and its parent domains against the Phishing Army blocklist, the URLhaus online malware domains list and the OpenPhish feed, refreshed hourly.`,
        source: 'https://phishing.army, https://urlhaus.abuse.ch, https://openphish.com',
      },
    };
  }
}

export const EXTRA_DATA_YAMLS = ['miner-grid-price.yaml', 'miner-loan-rate.yaml', 'miner-url-scan.yaml', 'miner-threat-intel.yaml', 'miner-url-safe.yaml', 'miner-event-outcome.yaml', 'miner-malware-hash.yaml', 'miner-reserve.yaml'] as const;

export function loadExtraDataYamls(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const f of EXTRA_DATA_YAMLS) {
    try {
      out[f] = fs.readFileSync(path.join(dir, f), 'utf8');
    } catch {
      /* not shipped */
    }
  }
  return out;
}

export function registerExtraDataMiners(
  app: FastifyInstance,
  p: ExtraData,
  opts: { yamls: Record<string, string>; logger: Logger; ratePerSec?: number; now?: () => number },
): void {
  const allow = makeRateLimiter(opts.ratePerSec ?? 10, opts.now ?? Date.now);
  type Q = Record<string, unknown>;
  const route = (url: string, run: (q: Q) => Promise<Result>) => {
    const handle = async (q: Q, ip: string, reply: FastifyReply) => {
      if (!allow(ip)) return reply.code(429).send({ error: 'Too many requests; slow down' });
      const r = await run(q);
      opts.logger.info({ what: url, input: q, status: r.status, error: r.status >= 400 ? r.body.error : undefined }, 'telegraph extra data request');
      return reply.code(r.status).send(r.body);
    };
    app.get<{ Querystring: Q }>(url, (req, reply) => handle(req.query ?? {}, req.ip, reply));
    app.post(url, (req, reply) => handle(req.body && typeof req.body === 'object' ? (req.body as Q) : {}, req.ip, reply));
  };
  const pick = (q: Q, ...keys: string[]) => keys.map((k) => q[k]).find((v) => v !== undefined && v !== '');
  route('/telegraph/miner/grid-price', (q) => p.gridPrice({ node_or_zone: pick(q, 'node_or_zone', 'node', 'zone', 'hub'), interval_start: pick(q, 'interval_start', 'start', 'time') }));
  route('/telegraph/miner/loan-rate', (q) => p.loanRate({ rate: pick(q, 'rate', 'query', 'name') }));
  route('/telegraph/miner/url-scan', (q) => p.urlScan({ url: pick(q, 'url', 'link') }));
  route('/telegraph/miner/malware-hash', (q) => p.malwareHash({ indicator: pick(q, 'indicator', 'hash', 'sha256') }));
  route('/telegraph/miner/reserve', (q) => p.reserve({ asset: pick(q, 'asset', 'symbol', 'token') }));
  route('/telegraph/miner/event-outcome', (q) => p.eventOutcome({ event: pick(q, 'event', 'question', 'query') }));
  route('/telegraph/miner/threat-intel', (q) => p.threatIntel({ indicator: pick(q, 'indicator', 'ioc', 'ip', 'domain') }));

  app.get('/telegraph/miner/extra-data/health', async () => ({
    ok: true,
    intents: ['GRID_POWER_PRICE_GENERAL', 'LOAN_INTEREST_RATE_QUOTE_GENERAL', 'URL_SCAN_VERDICT', 'URL_SAFE_GENERAL', 'THREAT_INTELLIGENCE_INDICATOR', 'EVENT_OUTCOME_RESOLUTION_GENERAL', 'MALWARE_DETECTION_HASH', 'ASSET_RESERVE_ATTESTATION_GENERAL'],
    auth: 'none',
  }));

  for (const f of EXTRA_DATA_YAMLS) {
    app.get(`/telegraph/${f}`, async (_req, reply) => {
      const y = opts.yamls[f];
      if (!y) return reply.code(404).send({ error: `No ${f} on this deployment` });
      return reply.type('text/yaml; charset=utf-8').send(y);
    });
  }
}
