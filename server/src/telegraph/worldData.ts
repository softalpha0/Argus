import type { FastifyInstance, FastifyReply } from 'fastify';
import type { Logger } from 'pino';
import fs from 'node:fs';
import path from 'node:path';
import { makeRateLimiter } from './miner.js';

/**
 * Argus world-data miners: six more Telegraph intents, keyless, from primary public sources.
 *   CRYPTO_YIELD_RATE_GENERAL          GET /telegraph/miner/lending-yield?project=aave-v3&symbol=USDC&chain=Ethereum -> supply_apy (bps)
 *   WEATHER_FORECAST_GENERAL           GET /telegraph/miner/forecast?location=London                                 -> temp_max_c
 *   SANCTIONS_SCREENING_MATCH_GENERAL  GET /telegraph/miner/sanctions?name=...                                       -> matched
 *   CORPORATE_REGISTRY_LOOKUP_GENERAL  GET /telegraph/miner/company-registry?company=Apple Inc.&jurisdiction=US     -> active
 *   GAME_RESULT_GENERAL / SPORTS_SCORE_GENERAL  GET /telegraph/miner/game?game=Patriots at Chiefs 2026-12-21        -> home_score
 * Sources: DefiLlama yields, Open-Meteo (MET Norway fallback), the US Treasury OFAC SDN list, GLEIF, ESPN scoreboards.
 */

const UA = 'ArgusMiner/1.0 (+https://github.com/softalpha0/Argus)';
const YIELDS = 'https://yields.llama.fi/pools';
const OM_GEO = 'https://geocoding-api.open-meteo.com/v1/search';
const OM_FORECAST = 'https://api.open-meteo.com/v1/forecast';
const NOMINATIM = 'https://nominatim.openstreetmap.org/search';
const METNO = 'https://api.met.no/weatherapi/locationforecast/2.0/compact';
const OFAC_SDN = 'https://www.treasury.gov/ofac/downloads/sdn.csv';
const OFAC_ALT = 'https://www.treasury.gov/ofac/downloads/alt.csv';
const UN_LIST = 'https://scsanctions.un.org/resources/xml/en/consolidated.xml';
const GLEIF = 'https://api.gleif.org/api/v1';
const ESPN_HOSTS = ['https://site.api.espn.com/apis/site/v2/sports', 'https://site.web.api.espn.com/apis/site/v2/sports'];

type Fetch = typeof fetch;
type Result = { status: number; body: Record<string, unknown> };
const err = (status: number, error: string): Result => ({ status, body: { error } });
const str = (v: unknown) => (typeof v === 'string' ? v.trim() : typeof v === 'number' ? String(v) : '');

// ---------- name matching (sanctions) ----------

const STOP = new Set(['the', 'of', 'and', 'ltd', 'llc', 'inc', 'incorporated', 'co', 'company', 'limited', 'corp', 'corporation', 'sa', 'jsc', 'pjsc', 'ojsc', 'gmbh', 'plc', 'ag', 'se', 'aktiengesellschaft', 'gesellschaft', 'mit', 'beschrankter', 'haftung', 'nv', 'bv', 'ab', 'asa', 'oyj', 'spa', 'srl', 'kk', 'sas', 'lp', 'llp', 'pte', 'pvt', 'bhd', 'sdn', 'fze', 'fzco']);

const LEGAL_FORMS: [RegExp, string[]][] = [
  [/\bAG$/i, ['Aktiengesellschaft']],
  [/\bGmbH$/i, ['Gesellschaft mit beschränkter Haftung']],
  [/\bInc\.?$/i, ['Inc.', 'Inc', 'Incorporated']],
  [/\bLtd\.?$/i, ['Limited', 'Ltd', 'Ltd.']],
  [/\bCorp\.?$/i, ['Corporation', 'Corp.']],
  [/\bCo\.?$/i, ['Company', 'Co.']],
  [/\bPLC$/i, ['PLC', 'public limited company']],
  [/\bLLC$/i, ['LLC', 'L.L.C.']],
];

/** The name as given, plus the same name with its legal form spelled the other common ways (GLEIF's name filter is exact). */
export function nameVariants(company: string): string[] {
  const out = new Set([company]);
  for (const [re, forms] of LEGAL_FORMS) if (re.test(company)) for (const f of forms) out.add(company.replace(re, f));
  if (!/\b(inc|ltd|corp|ag|gmbh|plc|llc|sa|se|nv|bv|co)\.?$/i.test(company)) for (const f of ['Inc.', 'Limited', 'Corporation', 'AG', 'Aktiengesellschaft', 'SE', 'plc']) out.add(`${company} ${f}`);
  return [...out].slice(0, 8);
}
export function nameTokens(s: string): string[] {
  return s
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9 ]+/g, ' ')
    .split(/\s+/)
    .filter((t) => t && !STOP.has(t));
}

/** Token-set similarity, 0 to 1: Dice coefficient over tokens, with near-equal tokens (one edit) counted as equal. */
export function nameScore(a: string[], b: string[]): number {
  if (!a.length || !b.length) return 0;
  // Equal, one typo apart, or the same consonants in a long word (transliterations: Hezbollah/Hizballah, Qaeda/Qaida).
  const skel = (x: string) => x.replace(/[aeiouy]/g, '').replace(/(.)\1+/g, '$1');
  const near = (x: string, y: string) => x === y || (x.length > 3 && y.length > 3 && Math.abs(x.length - y.length) <= 1 && edit1(x, y)) || (x.length >= 6 && y.length >= 6 && x[0] === y[0] && skel(x).length >= 4 && skel(x) === skel(y));
  const used = new Set<number>();
  let hits = 0;
  for (const x of a) {
    const j = b.findIndex((y, i) => !used.has(i) && near(x, y));
    if (j >= 0) {
      used.add(j);
      hits++;
    }
  }
  return Math.round(((2 * hits) / (a.length + b.length)) * 1000) / 1000;
}

function edit1(a: string, b: string): boolean {
  if (a.length === b.length) {
    let d = 0;
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i] && ++d > 1) return false;
    return true;
  }
  const [s, l] = a.length < b.length ? [a, b] : [b, a];
  for (let i = 0, j = 0, d = 0; i < s.length; i++, j++) {
    if (s[i] !== l[j]) {
      if (++d > 1) return false;
      i--;
    }
  }
  return true;
}

/** One CSV line, quoted fields allowed. */
export function csvLine(line: string): string[] {
  const out: string[] = [];
  let cur = '';
  let q = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i]!;
    if (q) {
      if (c === '"' && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else if (c === '"') q = false;
      else cur += c;
    } else if (c === '"') q = true;
    else if (c === ',') {
      out.push(cur.trim());
      cur = '';
    } else cur += c;
  }
  out.push(cur.trim());
  return out;
}

const COUNTRY: Map<string, string> = (() => {
  const m = new Map<string, string>();
  try {
    const dn = new Intl.DisplayNames(['en'], { type: 'region' });
    for (let a = 65; a <= 90; a++)
      for (let b = 65; b <= 90; b++) {
        const code = String.fromCharCode(a, b);
        const name = dn.of(code);
        if (name && name !== code) m.set(name.toLowerCase(), code);
      }
  } catch {
    /* no Intl data */
  }
  for (const [k, v] of Object.entries({ usa: 'US', 'united states of america': 'US', america: 'US', uk: 'GB', britain: 'GB', 'great britain': 'GB', england: 'GB', scotland: 'GB', wales: 'GB', uae: 'AE', 'south korea': 'KR', russia: 'RU', holland: 'NL' })) m.set(k, v);
  return m;
})();

const US_STATES: Record<string, string> = { alabama: 'AL', alaska: 'AK', arizona: 'AZ', arkansas: 'AR', california: 'CA', colorado: 'CO', connecticut: 'CT', delaware: 'DE', florida: 'FL', georgia: 'GA', hawaii: 'HI', idaho: 'ID', illinois: 'IL', indiana: 'IN', iowa: 'IA', kansas: 'KS', kentucky: 'KY', louisiana: 'LA', maine: 'ME', maryland: 'MD', massachusetts: 'MA', michigan: 'MI', minnesota: 'MN', mississippi: 'MS', missouri: 'MO', montana: 'MT', nebraska: 'NE', nevada: 'NV', 'new hampshire': 'NH', 'new jersey': 'NJ', 'new mexico': 'NM', 'new york': 'NY', 'north carolina': 'NC', 'north dakota': 'ND', ohio: 'OH', oklahoma: 'OK', oregon: 'OR', pennsylvania: 'PA', 'rhode island': 'RI', 'south carolina': 'SC', 'south dakota': 'SD', tennessee: 'TN', texas: 'TX', utah: 'UT', vermont: 'VT', virginia: 'VA', washington: 'WA', 'west virginia': 'WV', wisconsin: 'WI', wyoming: 'WY', 'district of columbia': 'DC' };
const CA_PROVINCES: Record<string, string> = { ontario: 'ON', quebec: 'QC', 'british columbia': 'BC', alberta: 'AB', manitoba: 'MB', saskatchewan: 'SK', 'nova scotia': 'NS', 'new brunswick': 'NB', 'newfoundland and labrador': 'NL', 'prince edward island': 'PE', yukon: 'YT', 'northwest territories': 'NT', nunavut: 'NU' };
const AU_STATES: Record<string, string> = { 'new south wales': 'NSW', victoria: 'VIC', queensland: 'QLD', 'western australia': 'WA', 'south australia': 'SA', tasmania: 'TAS', 'australian capital territory': 'ACT', 'northern territory': 'NT' };

/** A state or province ("Delaware", "Ontario", "Delaware, USA") as its country and the GLEIF sub-jurisdiction ("US-DE"). */
export function subJurisdiction(raw: string): { cc: string; sub: string | null } | null {
  const s = raw.toLowerCase().replace(/\b(state of|province of|usa|u\.s\.a?\.?|united states|us|canada|australia)\b/g, ' ').replace(/[^a-z ]/g, ' ').replace(/\s+/g, ' ').trim();
  if (US_STATES[s]) return { cc: 'US', sub: `US-${US_STATES[s]}` };
  if (CA_PROVINCES[s]) return { cc: 'CA', sub: `CA-${CA_PROVINCES[s]}` };
  if (AU_STATES[s]) return { cc: 'AU', sub: null };
  return null;
}

export function countryCode(raw: string): string | null {
  const s = raw.trim();
  if (/^[A-Za-z]{2}$/.test(s)) return s.toUpperCase() === 'UK' ? 'GB' : s.toUpperCase();
  const m = /^([A-Za-z]{2})-[A-Za-z0-9]{1,3}$/.exec(s);
  if (m) return m[1]!.toUpperCase();
  return COUNTRY.get(s.toLowerCase()) ?? null;
}

type SanctionEntry = { list: string; id: string; name: string; type: string; program: string; tokens: string[] };

/** Screening score: the name similarity, raised to 0.9 when every word asked for appears in a listed name (see below). */
export function screenScore(q: string[], entry: string[], type = 'entity'): number {
  const s = nameScore(q, entry);
  if (s >= 0.9 || !q.length) return s;
  const all = q.every((t) => entry.includes(t));
  const strong = q.some((t) => t.length >= 4);
  // Several words all inside a listed name match; one word alone only matches a person's short name (a surname), never a business name.
  if (all && strong && (q.length >= 2 || (type === 'individual' && entry.length <= 3))) return Math.max(s, 0.9);
  return s;
}

/** UN Security Council consolidated list (XML): individuals and entities with their aliases. */
export function unEntries(xml: string): SanctionEntry[] {
  const out: SanctionEntry[] = [];
  const tag = (b: string, t: string) => [...b.matchAll(new RegExp(`<${t}>([^<]*)</${t}>`, 'g'))].map((m) => m[1]!.trim()).filter(Boolean);
  for (const m of xml.matchAll(/<(INDIVIDUAL|ENTITY)>([\s\S]*?)<\/\1>/g)) {
    const b = m[2]!;
    const name = ['FIRST_NAME', 'SECOND_NAME', 'THIRD_NAME', 'FOURTH_NAME'].flatMap((t) => tag(b, t)).join(' ');
    if (!name) continue;
    const id = tag(b, 'REFERENCE_NUMBER')[0] ?? tag(b, 'DATAID')[0] ?? '';
    const program = tag(b, 'UN_LIST_TYPE')[0] ?? '';
    const type = m[1] === 'INDIVIDUAL' ? 'individual' : 'entity';
    out.push({ list: 'UN Security Council', id, name, type, program, tokens: nameTokens(name) });
    for (const a of tag(b, 'ALIAS_NAME')) out.push({ list: 'UN Security Council', id, name: `${a} (a.k.a. of ${name})`, type, program, tokens: nameTokens(a) });
  }
  return out;
}

// ---------- sports ----------

const LEAGUES: [string, string][] = [
  ['football', 'nfl'], ['basketball', 'nba'], ['hockey', 'nhl'], ['baseball', 'mlb'], ['football', 'college-football'], ['basketball', 'mens-college-basketball'],
  ['soccer', 'eng.1'], ['soccer', 'esp.1'], ['soccer', 'ita.1'], ['soccer', 'ger.1'], ['soccer', 'fra.1'], ['soccer', 'uefa.champions'], ['soccer', 'usa.1'], ['basketball', 'wnba'],
  ['soccer', 'eng.2'], ['soccer', 'sco.1'], ['soccer', 'ned.1'], ['soccer', 'por.1'], ['soccer', 'uefa.europa'], ['soccer', 'mex.1'], ['soccer', 'bra.1'],
];
const LEAGUE_NAMES = 'NFL, NBA, NHL, MLB, WNBA, NCAA football and basketball, Premier League, Championship, La Liga, Serie A, Bundesliga, Ligue 1, Eredivisie, Primeira Liga, Scottish Premiership, Champions League, Europa League, MLS, Liga MX, Brasileirão';
/** Club tags that one source writes and another drops ("Stoke City FC" is ESPN's "Stoke City"). */
const CLUB_TAGS = new Set(['fc', 'cf', 'afc', 'sc', 'ac', 'club', 'ssc', 'calcio']);
const teamTokens = (s: string) => nameTokens(s).filter((t) => !CLUB_TAGS.has(t));
/** Competition words around the teams ("NBA Finals 2025 game 7, Thunder vs Pacers"). */
const COMPETITION_WORDS = /\b(nba|nfl|nhl|mlb|wnba|mls|epl|ncaa|finals?|playoffs?|post ?season|semi ?finals?|quarter ?finals?|conference|championship|series|round|week|matchday|leg|regular season|season|match|game|fixture)\b/gi;

export function parseDate(text: string, now: number): string | null {
  const iso = /\b(20\d{2})-(\d{1,2})-(\d{1,2})\b/.exec(text);
  if (iso) return `${iso[1]}${iso[2]!.padStart(2, '0')}${iso[3]!.padStart(2, '0')}`;
  const months = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
  const md = /\b(\d{1,2})(?:st|nd|rd|th)?\s+(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?,?\s*(20\d{2})?\b/i.exec(text) ?? null;
  const dm = /\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s*(20\d{2})?\b/i.exec(text) ?? null;
  const hit = md ? { d: md[1]!, m: md[2]!, y: md[3] } : dm ? { d: dm[2]!, m: dm[1]!, y: dm[3] } : null;
  if (hit) {
    const y = hit.y ?? String(new Date(now).getUTCFullYear());
    const mi = months.indexOf(hit.m.toLowerCase().slice(0, 3)) + 1;
    return `${y}${String(mi).padStart(2, '0')}${hit.d.padStart(2, '0')}`;
  }
  return null;
}

const ymd = (t: number) => new Date(t).toISOString().slice(0, 10).replace(/-/g, '');

export class WorldData {
  private readonly fetchFn: Fetch;
  private readonly now: () => number;
  private readonly timeoutMs: number;
  private pools: { at: number; list: Record<string, any>[] } | null = null;
  private sdn: { at: number; list: SanctionEntry[] } | null = null;
  private readonly boards = new Map<string, { at: number; events: Record<string, any>[] }>();
  private readonly teams = new Map<string, { at: number; teams: Record<string, any>[] }>();
  private readonly geo = new Map<string, { lat: number; lon: number; name: string }>();

  constructor(opts: { fetchFn?: Fetch; now?: () => number; timeoutMs?: number } = {}) {
    this.fetchFn = opts.fetchFn ?? fetch;
    this.now = opts.now ?? Date.now;
    this.timeoutMs = opts.timeoutMs ?? 15_000;
  }

  private asOf() {
    return new Date(this.now()).toISOString();
  }

  private async get(url: string, headers: Record<string, string> = {}): Promise<{ status: number; body: unknown; text: string }> {
    const r = await this.fetchFn(url, { headers: { 'user-agent': UA, accept: 'application/json', ...headers }, redirect: 'follow', signal: AbortSignal.timeout(this.timeoutMs) });
    const text = await r.text();
    let body: unknown = null;
    try {
      body = JSON.parse(text);
    } catch {
      /* not JSON */
    }
    return { status: r.status, body, text };
  }

  // ---- CRYPTO_YIELD_RATE_GENERAL ----
  async lendingYield(q: { project?: unknown; symbol?: unknown; chain?: unknown }): Promise<Result> {
    const project = str(q.project).toLowerCase().replace(/\s+/g, '-');
    const symbol = str(q.symbol).toUpperCase();
    const chain = str(q.chain).toLowerCase();
    if (!project || !symbol || !chain) return err(400, 'project, symbol and chain are required, e.g. aave-v3, USDC, Ethereum');
    let list: Record<string, any>[];
    try {
      if (!this.pools || this.now() - this.pools.at > 300_000) {
        const r = await this.get(YIELDS);
        const data = (r.body as { data?: Record<string, any>[] })?.data;
        if (r.status !== 200 || !Array.isArray(data)) return err(503, 'DefiLlama yields is unavailable right now');
        this.pools = { at: this.now(), list: data };
      }
      list = this.pools.list;
    } catch {
      return err(503, 'DefiLlama yields is unavailable right now');
    }
    const chainKey = chain === 'eth' || chain === 'mainnet' ? 'ethereum' : chain === 'bsc' || chain === 'bnb' ? 'bsc' : chain === 'op' ? 'optimism' : chain === 'arb' ? 'arbitrum' : chain;
    const projOk = (p: string) => p === project || p === `${project}-v3` || p.replace(/-v\d+$/, '') === project;
    const cand = list.filter((p) => projOk(String(p.project)) && String(p.chain).toLowerCase() === chainKey && String(p.symbol).toUpperCase().split('-').includes(symbol) && typeof p.apy === 'number');
    const exact = cand.filter((p) => String(p.symbol).toUpperCase() === symbol);
    const pick = (exact.length ? exact : cand).sort((a, b) => (b.tvlUsd ?? 0) - (a.tvlUsd ?? 0))[0];
    if (!pick) return err(404, `No ${project} ${symbol} pool on ${q.chain} in DefiLlama's yields data`);
    const apy = pick.apyBase ?? pick.apy;
    const bps = Math.round(apy * 100 * 100) / 100;
    return {
      status: 200,
      body: {
        project: pick.project, symbol: pick.symbol, chain: pick.chain, supply_apy: bps, supply_apy_pct: Math.round(apy * 10000) / 10000,
        reward_apy_pct: pick.apyReward ?? null, total_apy_pct: pick.apy, tvl_usd: Math.round(pick.tvlUsd ?? 0), pool_id: pick.pool, as_of: this.asOf(),
        answer: `The ${pick.project} ${pick.symbol} pool on ${pick.chain} pays ${apy.toFixed(2)}% supply APY (${bps} bps)${pick.apyReward ? `, plus ${pick.apyReward.toFixed(2)}% in rewards` : ''}; pool TVL $${Math.round(pick.tvlUsd ?? 0).toLocaleString('en-US')}.`,
        confidence: 1,
        explanation: `DefiLlama yields, the largest ${pick.project} ${pick.symbol} pool on ${pick.chain} by TVL (pool ${pick.pool}); supply APY is the base lending rate${pick.apyReward ? ', rewards shown separately' : ''}.`,
        source: `https://defillama.com/yields/pool/${pick.pool}`,
      },
    };
  }

  // ---- WEATHER_FORECAST_GENERAL ----
  private async place(q: string): Promise<{ lat: number; lon: number; name: string } | null> {
    const k = q.toLowerCase();
    const hit = this.geo.get(k);
    if (hit) return hit;
    const ll = /^\s*(-?\d{1,2}(?:\.\d+)?)\s*,\s*(-?\d{1,3}(?:\.\d+)?)\s*$/.exec(q);
    if (ll) return { lat: Number(ll[1]), lon: Number(ll[2]), name: q.trim() };
    const city = q.split(',')[0]!.trim();
    try {
      const r = await this.get(`${OM_GEO}?name=${encodeURIComponent(city)}&count=5&language=en&format=json`);
      const rows = (r.body as { results?: { name: string; latitude: number; longitude: number; country?: string; country_code?: string; population?: number }[] })?.results ?? [];
      const rest = q.split(',').slice(1).join(',').trim().toLowerCase();
      const pick = (rest ? rows.find((x) => (x.country ?? '').toLowerCase().includes(rest) || (x.country_code ?? '').toLowerCase() === rest) : null) ?? rows[0];
      if (pick) {
        const p = { lat: pick.latitude, lon: pick.longitude, name: `${pick.name}${pick.country ? `, ${pick.country}` : ''}` };
        this.geo.set(k, p);
        return p;
      }
    } catch {
      /* next */
    }
    try {
      const r = await this.get(`${NOMINATIM}?q=${encodeURIComponent(q)}&format=json&limit=1`);
      const row = Array.isArray(r.body) ? (r.body[0] as { lat: string; lon: string; display_name: string } | undefined) : undefined;
      if (row) {
        const p = { lat: Number(row.lat), lon: Number(row.lon), name: row.display_name.split(',').slice(0, 2).join(',').trim() };
        this.geo.set(k, p);
        return p;
      }
    } catch {
      /* none */
    }
    return null;
  }

  async forecast(q: { location?: unknown; window_hours?: unknown }): Promise<Result> {
    const loc = str(q.location);
    if (!loc || loc.length > 100) return err(400, 'location is required: a city or place name, e.g. London');
    const wh = str(q.window_hours) ? Number(str(q.window_hours)) : 24;
    if (!Number.isFinite(wh) || wh < 1 || wh > 168) return err(400, 'window_hours must be between 1 and 168');
    const p = await this.place(loc);
    if (!p) return err(404, `"${loc}" could not be found as a place`);
    try {
      const r = await this.get(`${OM_FORECAST}?latitude=${p.lat}&longitude=${p.lon}&hourly=temperature_2m,precipitation_probability,weather_code&forecast_hours=${Math.round(wh)}&timezone=UTC`);
      const h = (r.body as { hourly?: { time: string[]; temperature_2m: number[]; precipitation_probability: (number | null)[]; weather_code: number[] } })?.hourly;
      if (r.status === 200 && h?.temperature_2m?.length) {
        const temps = h.temperature_2m.filter((x) => typeof x === 'number');
        const pp = h.precipitation_probability.filter((x): x is number => typeof x === 'number');
        const codes = h.weather_code ?? [];
        return this.forecastBody(p, wh, Math.max(...temps), Math.min(...temps), pp.length ? Math.max(...pp) : null, wmo(mode(codes)), h.time[0]!, h.time[h.time.length - 1]!, 'Open-Meteo', 1);
      }
    } catch {
      /* fallback */
    }
    try {
      const r = await this.get(`${METNO}?lat=${p.lat.toFixed(4)}&lon=${p.lon.toFixed(4)}`);
      const ts = (r.body as { properties?: { timeseries?: { time: string; data: { instant: { details: { air_temperature: number } }; next_1_hours?: { summary?: { symbol_code?: string } } } }[] } })?.properties?.timeseries ?? [];
      const end = this.now() + wh * 3600_000;
      const win = ts.filter((t) => Date.parse(t.time) >= this.now() - 3600_000 && Date.parse(t.time) <= end);
      if (win.length) {
        const temps = win.map((t) => t.data.instant.details.air_temperature);
        const cond = win.map((t) => t.data.next_1_hours?.summary?.symbol_code).find(Boolean)?.replace(/_/g, ' ').replace(/ (day|night|polartwilight)$/, '') ?? 'n/a';
        return this.forecastBody(p, wh, Math.max(...temps), Math.min(...temps), null, cond, win[0]!.time, win[win.length - 1]!.time, 'MET Norway', 0.9);
      }
    } catch {
      /* none */
    }
    return err(503, 'No forecast right now: Open-Meteo and MET Norway are both unavailable');
  }

  private forecastBody(p: { name: string; lat: number; lon: number }, wh: number, hi: number, lo: number, pp: number | null, cond: string, from: string, to: string, src: string, conf: number): Result {
    return {
      status: 200,
      body: {
        location: p.name, latitude: p.lat, longitude: p.lon, when: `next ${wh} hours (${from} to ${to} UTC)`, temp_max_c: hi, temp_min_c: lo, precipitation_probability_pct: pp, condition: cond, as_of: this.asOf(),
        answer: `${p.name}, next ${wh} hours: high ${hi} °C, low ${lo} °C, mostly ${cond}${pp !== null ? `, up to ${pp}% chance of precipitation` : ''}.`,
        confidence: conf,
        explanation: `Hourly forecast from ${src} for ${p.lat.toFixed(3)}, ${p.lon.toFixed(3)}; high and low are the extremes over the window.`,
        source: src,
      },
    };
  }

  // ---- SANCTIONS_SCREENING_MATCH_GENERAL ----
  private async sdnList(): Promise<SanctionEntry[]> {
    if (this.sdn && this.now() - this.sdn.at < 6 * 3600_000) return this.sdn.list;
    const [main, alt, un] = await Promise.all([
      this.get(OFAC_SDN, { accept: 'text/csv' }),
      this.get(OFAC_ALT, { accept: 'text/csv' }).catch(() => null),
      this.get(UN_LIST, { accept: 'application/xml' }).catch(() => null),
    ]);
    if (main.status !== 200 || main.text.length < 10_000) throw new Error('OFAC SDN list unavailable');
    const list: SanctionEntry[] = [];
    const byId = new Map<string, { type: string; program: string; name: string }>();
    for (const line of main.text.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const f = csvLine(line);
      const [id, name, type, program] = [f[0]!, f[1] ?? '', (f[2] ?? '').replace('-0-', 'entity') || 'entity', f[3] ?? ''];
      if (!name || name === '-0-') continue;
      byId.set(id, { type, program, name });
      list.push({ list: 'OFAC SDN', id, name, type, program, tokens: nameTokens(name) });
    }
    if (alt?.status === 200) {
      for (const line of alt.text.split(/\r?\n/)) {
        const f = csvLine(line);
        const base = byId.get(f[0] ?? '');
        if (!base || !f[3] || f[3] === '-0-') continue;
        list.push({ list: 'OFAC SDN', id: f[0]!, name: `${f[3]} (a.k.a. of ${base.name})`, type: base.type, program: base.program, tokens: nameTokens(f[3]) });
      }
    }
    if (un?.status === 200) list.push(...unEntries(un.text));
    this.sdn = { at: this.now(), list };
    return list;
  }

  async sanctions(raw: unknown): Promise<Result> {
    const name = str(raw);
    if (!name || name.length > 120) return err(400, 'name is required: a person or entity name');
    const q = nameTokens(name);
    if (!q.length) return err(400, 'name has no searchable words');
    let list;
    try {
      list = await this.sdnList();
    } catch {
      return err(503, 'The OFAC SDN list could not be downloaded right now');
    }
    const scored = list.map((e) => ({ e, s: screenScore(q, e.tokens, e.type) })).filter((x) => x.s >= 0.75).sort((a, b) => b.s - a.s);
    const best = scored[0]?.s ?? 0;
    const matched = best >= 0.9;
    const seen = new Set<string>();
    const matches = scored
      .filter((x) => !seen.has(`${x.e.list}|${x.e.id}`) && seen.add(`${x.e.list}|${x.e.id}`))
      .slice(0, 5)
      .map((x) => ({ name: x.e.name, list: x.e.list, id: x.e.id, type: x.e.type, program: x.e.program, score: x.s }));
    const listsChecked = [...new Set(list.map((e) => e.list))];
    const hitLists = [...new Set(matches.filter((m) => m.score >= 0.9).map((m) => m.list))];
    return {
      status: 200,
      body: {
        name, matched, match_score: best, matches, lists: matched ? hitLists : listsChecked, lists_checked: listsChecked, as_of: this.asOf(),
        answer: matched
          ? `"${name}" matches a sanctions list: ${matches[0]!.name} on the ${matches[0]!.list} list (program ${matches[0]!.program || 'n/a'}, score ${best}).`
          : `"${name}" does not match any entry on the ${listsChecked.join(' or ')} lists${best ? ` (closest: ${matches[0]!.name}, score ${best}, below the 0.9 match threshold)` : ''}.`,
        confidence: matched ? (best === 1 ? 1 : 0.9) : 0.95,
        explanation: `Screened against ${listsChecked.join(' and ')} (${list.length.toLocaleString('en-US')} names and aliases), with matching that ignores word order, accents and legal suffixes; a name whose words all appear in a listed name, or a near-identical name, scores 0.9 or more and counts as a match.`,
        source: 'https://sanctionssearch.ofac.treas.gov/',
      },
    };
  }

  // ---- CORPORATE_REGISTRY_LOOKUP_GENERAL ----
  /** Australian Business Register search (public page): an exact entity name, its ABN, status and state. */
  private async abr(company: string): Promise<Result | null> {
    const want = nameTokens(company).join(' ');
    for (const kind of ['ResultsActive', 'ResultsCancelled']) {
      const r = await this.get(`https://abr.business.gov.au/Search/${kind}?SearchText=${encodeURIComponent(company)}`, { accept: 'text/html' });
      if (r.status !== 200) continue;
      for (const row of r.text.match(/<tr>[\s\S]*?<\/tr>/g) ?? []) {
        const cells = [...row.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map((m) => m[1]!.replace(/<[^>]+>/g, ' ').replace(/&amp;/g, '&').replace(/&#39;/g, "'").replace(/\s+/g, ' ').trim());
        if (cells.length < 4 || nameTokens(cells[1]!).join(' ') !== want || !/entity name/i.test(cells[2]!)) continue;
        const abn = /^([\d ]{11,14})/.exec(cells[0]!)?.[1]?.trim() ?? '';
        const active = /active/i.test(cells[0]!) && kind === 'ResultsActive';
        const [postcode, state] = cells[3]!.split(' ');
        const address = [state, postcode, 'AU'].filter(Boolean).join(', ');
        return {
          status: 200,
          body: {
            legal_name: cells[1], registration_id: `ABN ${abn}`, active, entity_status: active ? 'ACTIVE' : 'CANCELLED', lei_status: null, jurisdiction: state ? `AU-${state}` : 'AU', registered_address: address, incorporated: null, registry: 'Australian Business Register', as_of: this.asOf(),
            answer: `${cells[1]} (ABN ${abn}, Australia) is ${active ? 'ACTIVE' : 'CANCELLED'} on the Australian Business Register; main business location ${address}.`,
            confidence: 0.9,
            explanation: `Not in the GLEIF LEI register; Australian Business Register entry ABN ${abn} (${cells[0]}). The ABR publishes the state and postcode, not the street address.`,
            source: `https://abr.business.gov.au/ABN/View?abn=${abn.replace(/\s/g, '')}`,
          },
        };
      }
    }
    return null;
  }

  async companyRegistry(q: { company?: unknown; jurisdiction?: unknown }): Promise<Result> {
    const company = str(q.company);
    if (!company || company.length > 150) return err(400, 'company is required: a company name or LEI');
    const jur = str(q.jurisdiction);
    const subJ = jur ? subJurisdiction(jur) : null;
    const cc = subJ?.cc ?? (jur ? countryCode(jur) : null);
    const sub = subJ?.sub ?? (jur && /^[A-Za-z]{2}-[A-Za-z0-9]{1,3}$/.test(jur.trim()) ? jur.trim().toUpperCase() : null);
    // A jurisdiction this miner can't place is searched worldwide rather than refused; the answer says so.
    const jurNote = jur && !cc ? ` The jurisdiction "${jur}" was not recognised, so every country was searched.` : '';
    let rows: Record<string, any>[] = [];
    try {
      if (/^[A-Z0-9]{18}\d{2}$/i.test(company)) {
        const r = await this.get(`${GLEIF}/lei-records/${company.toUpperCase()}`, { accept: 'application/vnd.api+json' });
        if (r.status === 404) return err(404, `LEI ${company} is not in the GLEIF register`);
        const d = (r.body as { data?: Record<string, any> })?.data;
        if (d) rows = [d];
      } else {
        const base = `${GLEIF}/lei-records?page[size]=20${cc ? `&filter[entity.legalAddress.country]=${cc}` : ''}`;
        const exact = await Promise.all(nameVariants(company).map((v) => this.get(`${base}&filter[entity.legalName]=${encodeURIComponent(v)}`, { accept: 'application/vnd.api+json' }).catch(() => null)));
        rows = exact.flatMap((r) => ((r?.body as { data?: Record<string, any>[] })?.data ?? []) as Record<string, any>[]);
        if (!rows.length) {
          const full = await this.get(`${base}&filter[fulltext]=${encodeURIComponent(company)}`, { accept: 'application/vnd.api+json' });
          if (full.status >= 500) return err(503, 'The GLEIF register is unavailable right now');
          rows = ((full.body as { data?: Record<string, any>[] })?.data ?? []) as Record<string, any>[];
        }
      }
    } catch {
      return err(503, 'The GLEIF register is unavailable right now');
    }
    const qt = nameTokens(company);
    const ranked = rows
      .map((d) => ({ d, s: nameScore(qt, nameTokens(String(d.attributes?.entity?.legalName?.name ?? ''))) }))
      .sort((a, b) => b.s - a.s || Number(b.d.attributes?.entity?.jurisdiction === sub) - Number(a.d.attributes?.entity?.jurisdiction === sub) || (a.d.attributes.entity.status === 'ACTIVE' ? -1 : 1) - (b.d.attributes.entity.status === 'ACTIVE' ? -1 : 1) || (a.d.attributes.entity.entityCategory === 'BRANCH' ? 1 : 0) - (b.d.attributes.entity.entityCategory === 'BRANCH' ? 1 : 0));
    const top = ranked[0];
    if ((!top || top.s < 0.6) && (cc === 'AU' || (!cc && /\b(pty|limited|ltd)\b/i.test(company)))) {
      // Many Australian companies hold no LEI: the Australian Business Register lists every registered entity.
      const au = await this.abr(company).catch(() => null);
      if (au) return au;
    }
    if (!top || (top.s < 0.6 && !/^[A-Z0-9]{20}$/i.test(company))) return err(404, `"${company}" was not found in the GLEIF register${cc ? ` for ${cc}` : ''}`);
    const a = top.d.attributes;
    const e = a.entity;
    const addr = e.legalAddress ?? {};
    const active = e.status === 'ACTIVE';
    const address = [...(addr.addressLines ?? []), addr.city, addr.region, addr.postalCode, addr.country].filter(Boolean).join(', ');
    return {
      status: 200,
      body: {
        legal_name: e.legalName?.name, registration_id: a.lei, active, entity_status: e.status, lei_status: a.registration?.status ?? null,
        jurisdiction: e.jurisdiction ?? addr.country, registered_address: address, incorporated: e.creationDate ? String(e.creationDate).slice(0, 10) : null,
        registry: e.registeredAs ? `${e.registeredAs}${e.registeredAt?.id ? ` (${e.registeredAt.id})` : ''}` : null, as_of: this.asOf(),
        answer: `${e.legalName?.name} (LEI ${a.lei}, ${e.jurisdiction ?? addr.country}) is ${active ? 'ACTIVE' : e.status}${e.creationDate ? `, created ${String(e.creationDate).slice(0, 10)}` : ''}; registered address ${address}.`,
        confidence: top.s === 1 ? 1 : 0.85,
        explanation: `GLEIF Legal Entity Identifier register record ${a.lei}; active means the entity status is ACTIVE (LEI registration status ${a.registration?.status ?? 'n/a'}).${top.s < 1 ? ` Closest name match to "${company}".` : ''}${jurNote}`,
        source: `https://search.gleif.org/#/record/${a.lei}`,
      },
    };
  }

  // ---- GAME_RESULT_GENERAL / SPORTS_SCORE_GENERAL ----
  private async board(sport: string, league: string, date: string) {
    const k = `${league}|${date}`;
    const hit = this.boards.get(k);
    const today = ymd(this.now());
    if (hit && this.now() - hit.at < (date === today ? 30_000 : 3600_000)) return hit.events;
    let last = 'no answer';
    for (const host of ESPN_HOSTS) {
      try {
        const r = await this.get(`${host}/${sport}/${league}/scoreboard?dates=${date}&limit=300`);
        const events = (r.body as { events?: Record<string, any>[] })?.events;
        if (r.status === 200 && Array.isArray(events)) {
          this.boards.set(k, { at: this.now(), events });
          return events;
        }
        last = `HTTP ${r.status}${r.status === 200 ? ' without events' : ''}`;
      } catch (e) {
        last = (e as Error).name === 'TimeoutError' ? 'timeout' : (e as Error).message;
      }
    }
    throw new Error(last);
  }

  private async espn(path: string): Promise<Record<string, any> | null> {
    for (const host of ESPN_HOSTS) {
      try {
        const r = await this.get(`${host}/${path}`);
        if (r.status === 200 && r.body && typeof r.body === 'object') return r.body as Record<string, any>;
      } catch {
        /* next host */
      }
    }
    return null;
  }

  private async leagueTeams(sport: string, league: string): Promise<Record<string, any>[]> {
    const hit = this.teams.get(league);
    if (hit && this.now() - hit.at < 24 * 3600_000) return hit.teams;
    const d = await this.espn(`${sport}/${league}/teams?limit=1000`);
    const teams = ((d?.sports?.[0]?.leagues?.[0]?.teams ?? []) as { team: Record<string, any> }[]).map((t) => t.team);
    if (teams.length) this.teams.set(league, { at: this.now(), teams });
    return teams;
  }

  /** Games between two teams from a team's season schedule (results and fixtures), for meetings outside the scoreboard days searched. */
  private async scheduleGames(a: string[], b: string[], hit: (toks: string[], team: Record<string, any>) => boolean, yearHint?: number) {
    const out: { ev: Record<string, any>; league: string; day: string }[] = [];
    await Promise.all(
      LEAGUES.map(async ([sport, league]) => {
        const teams = await this.leagueTeams(sport!, league!).catch(() => [] as Record<string, any>[]);
        // The other side may be in another league this season (relegated or promoted), so only the first side has to be here.
        // Prefer a team whose full name holds the words ("AC Milan" over Inter, whose location is Milan).
        const cands = teams.filter((t) => hit(a, t)).sort((x, y) => Number(teamTokens(String(y.displayName ?? '')).length === a.length) - Number(teamTokens(String(x.displayName ?? '')).length === a.length));
        const ta = cands[0];
        if (!ta) return;
        const soccer = sport === 'soccer';
        const y = new Date(this.now()).getUTCFullYear();
        const base = `${sport}/${league}/teams/${ta.id}/schedule`;
        // Current results and fixtures, the last three season labels (a team just back in its league last met the other two seasons ago)
        // and their playoffs; or, when the question names a year, that year's seasons.
        const seasons = yearHint ? [yearHint, yearHint + 1, yearHint - 1] : [y, y - 1, y - 2];
        const urls = yearHint ? [] : [base, soccer ? `${base}?fixture=true` : null];
        for (const sy of seasons) urls.push(`${base}?season=${sy}`, soccer ? null : `${base}?season=${sy}&seasontype=3`);
        const pages = await Promise.all(urls.map((u) => (u ? this.espn(u) : null)));
        for (const p of pages)
          for (const ev of (p?.events ?? []) as Record<string, any>[]) {
            const cs = ev.competitions?.[0]?.competitors ?? [];
            const mine = cs.find((c: any) => String(c.team?.id ?? c.id) === String(ta.id)) ?? cs.find((c: any) => hit(a, c.team ?? {}));
            const other = cs.find((c: any) => c !== mine);
            if (cs.length === 2 && mine && other && hit(b, other.team ?? {}) && !out.some((o) => o.ev.id === ev.id))
              out.push({ ev, league: league!, day: ymd(Date.parse(ev.date) - 5 * 3600_000) });
          }
      }),
    );
    return out;
  }

  async game(raw: unknown, mode: 'result' | 'score'): Promise<Result> {
    const g = str(raw);
    if (!g || g.length > 160) return err(400, 'game is required: the teams and, ideally, the date, e.g. "Patriots at Chiefs, 21 Dec 2026"');
    const date = parseDate(g, this.now());
    const yearM = date ? null : /\b(19[5-9]\d|20\d{2})\b/.exec(g);
    const yearHint = yearM ? Number(yearM[1]) : undefined;
    const teamPart = g.replace(/\b(20\d{2})-(\d{1,2})-(\d{1,2})\b/, ' ').replace(COMPETITION_WORDS, ' ').replace(/\b(on|game|match|final|score|result|of|the|today|yesterday|tonight)\b/gi, ' ');
    // "NBA Finals 2025 game 7, Thunder vs Pacers, June 22": the teams sit next to the "vs"; text across a comma is context.
    const rawSides = teamPart.split(/\s+(?:vs\.?|v\.?|versus|at|@|-|–)\s+/i);
    if (rawSides.length >= 2) {
      rawSides[0] = rawSides[0]!.split(/[,;:(]/).pop()!;
      rawSides[rawSides.length - 1] = rawSides[rawSides.length - 1]!.split(/[,;:(]/)[0]!;
    }
    const sides = rawSides.map((s) => teamTokens(s.replace(/\b\d+\b/g, ' ')).filter((t) => !/^(jan(uary)?|feb(ruary)?|mar(ch)?|apr(il)?|may|june?|july?|aug(ust)?|sept?(ember)?|oct(ober)?|nov(ember)?|dec(ember)?)$/.test(t)));
    if (sides.length < 2 || !sides[0]!.length || !sides[1]!.length) return err(400, 'game must name two teams, e.g. "Arsenal vs Chelsea" or "Lakers at Celtics"');
    const [a, b] = [sides[0]!, sides[1]!];
    const shift = (d: string, n: number) => ymd(Date.UTC(+d.slice(0, 4), +d.slice(4, 6) - 1, +d.slice(6, 8)) + n * 86_400_000);
    // A date in the question is the local game day; ESPN files late games under that US day, so the day itself comes first, then either side.
    const days = date ? [date, shift(date, -1), shift(date, 1)] : [0, 1, 2, 3].map((d) => ymd(this.now() - d * 86_400_000));
    const teamHit = (toks: string[], team: Record<string, any>) => {
      const names = [team.displayName, team.shortDisplayName, team.name, team.location, team.abbreviation].filter(Boolean).map((x: string) => teamTokens(x)).filter((n: string[]) => n.length);
      // Every word asked for is in one of the team's names, or a name is exactly the words asked for ("Miami" alone does not match "Inter Miami").
      return names.some((n: string[]) => toks.every((t) => n.includes(t)) || (n.length === toks.length && n.every((t) => toks.includes(t))));
    };
    let found: { ev: Record<string, any>; league: string; day: string } | null = null;
    let reached = 0;
    let failed = 0;
    let why = '';
    for (const day of yearHint ? [] : days) {
      const boards = await Promise.all(
        LEAGUES.map(([s, l]) =>
          this.board(s, l, day)
            .then((ev) => (reached++, { l, ev }))
            .catch((e: Error) => {
              failed++;
              why ||= e.message;
              return { l, ev: [] as Record<string, any>[] };
            }),
        ),
      );
      for (const { l, ev } of boards) {
        for (const e of ev) {
          const comps = e.competitions?.[0]?.competitors ?? [];
          const h = comps.find((c: any) => c.homeAway === 'home');
          const w = comps.find((c: any) => c.homeAway === 'away');
          if (!h || !w) continue;
          if ((teamHit(a, h.team) && teamHit(b, w.team)) || (teamHit(a, w.team) && teamHit(b, h.team))) {
            found = { ev: e, league: l, day };
            break;
          }
        }
        if (found) break;
      }
      if (found) break;
    }
    if (!found && !date) {
      // Not in the last four days: the latest finished meeting this season, else (for a score) one under way or the next one scheduled.
      const all = await this.scheduleGames(a, b, teamHit, yearHint).catch(() => []);
      // A named year narrows to games played in it.
      let games = yearHint ? all.filter((x) => x.day.startsWith(String(yearHint))) : all;
      // "Finals game 7", "playoffs": only postseason games, and the one whose note names that game number.
      const post = /\b(finals?|playoffs?|post ?season|semi ?finals?|quarter ?finals?|conference finals?)\b/i.test(g);
      const gameNo = /\bgame\s*(\d{1,2})\b/i.exec(g)?.[1];
      const note = (e: Record<string, any>) => String(e.competitions?.[0]?.notes?.map((n: any) => n.headline).join(' ') ?? '');
      if (post) {
        const p = games.filter((x) => Number(x.ev.seasonType?.type ?? x.ev.season?.type) === 3 || /final|playoff|round/i.test(note(x.ev)));
        if (p.length) games = p;
      }
      if (gameNo) {
        const n = games.filter((x) => new RegExp(`\\bgame\\s*${gameNo}\\b`, 'i').test(note(x.ev)));
        if (n.length) games = n;
      }
      const stOf = (e: Record<string, any>) => e.status?.type ?? e.competitions?.[0]?.status?.type ?? {};
      const done = games.filter((g) => stOf(g.ev).completed).sort((x, y) => Date.parse(y.ev.date) - Date.parse(x.ev.date));
      const live = games.filter((g) => stOf(g.ev).state === 'in');
      const next = games.filter((g) => stOf(g.ev).state === 'pre' && Date.parse(g.ev.date) > this.now()).sort((x, y) => Date.parse(x.ev.date) - Date.parse(y.ev.date));
      found = (mode === 'score' ? live[0] : undefined) ?? done[0] ?? (mode === 'score' ? next[0] : undefined) ?? null;
      if (found || yearHint) reached++;
    }
    if (!found) {
      if (!reached) return err(503, `ESPN scoreboards are unavailable right now (${why})`);
      const partial = failed ? ` (${failed} of ${failed + reached} scoreboards could not be read: ${why})` : '';
      return err(failed > reached ? 503 : 404, `No ${date ? `game on ${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6)}` : yearHint ? `game in ${yearHint}` : 'recent game'} between those teams in the leagues covered (${LEAGUE_NAMES})${partial}`);
    }
    const e = found.ev;
    const comps = e.competitions[0].competitors;
    const h = comps.find((c: any) => c.homeAway === 'home');
    const w = comps.find((c: any) => c.homeAway === 'away');
    const st = e.status?.type ?? e.competitions?.[0]?.status?.type ?? {};
    const score = (c: any) => Number(typeof c.score === 'object' && c.score ? c.score.value ?? c.score.displayValue : c.score);
    const status = st.completed ? 'final' : st.state === 'in' ? 'in progress' : st.state === 'pre' ? 'scheduled' : String(st.description ?? 'unknown').toLowerCase();
    const hs = st.state === 'pre' ? null : score(h);
    const as = st.state === 'pre' ? null : score(w);
    if (mode === 'result' && status !== 'final') return err(409, `${w.team.displayName} at ${h.team.displayName} is ${status}, not finished yet`);
    const winner = status === 'final' ? (h.winner || h.score?.winner ? h.team.displayName : w.winner || w.score?.winner ? w.team.displayName : hs! > as! ? h.team.displayName : as! > hs! ? w.team.displayName : 'draw') : null;
    const dt = `${found.day.slice(0, 4)}-${found.day.slice(4, 6)}-${found.day.slice(6)}`;
    return {
      status: 200,
      body: {
        home_team: h.team.displayName, away_team: w.team.displayName, home_score: hs, away_score: as, winner, status, date: dt, league: found.league, as_of: this.asOf(),
        answer: hs === null ? `${w.team.displayName} at ${h.team.displayName} on ${dt} is scheduled (${st.shortDetail ?? ''}).` : `${h.team.displayName} ${hs}, ${w.team.displayName} ${as} (${status}${status === 'in progress' && st.shortDetail ? `, ${st.shortDetail}` : ''}) on ${dt}${winner && winner !== 'draw' ? `; ${winner} won` : winner === 'draw' ? '; a draw' : ''}.`,
        confidence: 1,
        explanation: `ESPN ${found.league} ${date || found.day >= ymd(this.now() - 4 * 86_400_000) ? 'scoreboard' : `team schedule (latest meeting${yearHint ? ` in ${yearHint}` : ''})`} for ${dt} (US day; kick-off ${e.date} UTC), game ${e.id}: home ${h.team.displayName}, away ${w.team.displayName}.`,
        source: `https://www.espn.com/${found.league.includes('.') ? 'soccer/match/_/gameId' : `${found.league}/game/_/gameId`}/${e.id}`,
      },
    };
  }
}

function mode(xs: number[]): number {
  const c = new Map<number, number>();
  for (const x of xs) c.set(x, (c.get(x) ?? 0) + 1);
  return [...c.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? 0;
}

function wmo(code: number): string {
  if (code === 0) return 'clear sky';
  if (code <= 2) return 'partly cloudy';
  if (code === 3) return 'overcast';
  if (code <= 48) return 'fog';
  if (code <= 57) return 'drizzle';
  if (code <= 67) return 'rain';
  if (code <= 77) return 'snow';
  if (code <= 82) return 'rain showers';
  if (code <= 86) return 'snow showers';
  return 'thunderstorm';
}

export const WORLD_DATA_YAMLS = ['miner-lending-yield.yaml', 'miner-forecast.yaml', 'miner-sanctions.yaml', 'miner-company-registry.yaml', 'miner-game-result.yaml', 'miner-sports-score.yaml'] as const;

export function loadWorldDataYamls(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const f of WORLD_DATA_YAMLS) {
    try {
      out[f] = fs.readFileSync(path.join(dir, f), 'utf8');
    } catch {
      /* not shipped */
    }
  }
  return out;
}

export function registerWorldDataMiners(
  app: FastifyInstance,
  w: WorldData,
  opts: { yamls: Record<string, string>; logger: Logger; ratePerSec?: number; now?: () => number },
): void {
  const allow = makeRateLimiter(opts.ratePerSec ?? 10, opts.now ?? Date.now);
  type Q = Record<string, unknown>;
  const route = (url: string, run: (q: Q) => Promise<Result>) => {
    const handle = async (q: Q, ip: string, reply: FastifyReply) => {
      if (!allow(ip)) return reply.code(429).send({ error: 'Too many requests; slow down' });
      const r = await run(q);
      opts.logger.info({ what: url, input: q, status: r.status }, 'telegraph world data request');
      return reply.code(r.status).send(r.body);
    };
    app.get<{ Querystring: Q }>(url, (req, reply) => handle(req.query ?? {}, req.ip, reply));
    app.post(url, (req, reply) => handle(req.body && typeof req.body === 'object' ? (req.body as Q) : {}, req.ip, reply));
  };
  const pick = (q: Q, ...keys: string[]) => keys.map((k) => q[k]).find((v) => v !== undefined && v !== '');
  route('/telegraph/miner/lending-yield', (q) => w.lendingYield({ project: pick(q, 'project', 'protocol'), symbol: pick(q, 'symbol', 'asset', 'token'), chain: pick(q, 'chain', 'network') }));
  route('/telegraph/miner/forecast', (q) => w.forecast({ location: pick(q, 'location', 'city', 'place'), window_hours: pick(q, 'window_hours', 'hours') }));
  route('/telegraph/miner/sanctions', (q) => w.sanctions(pick(q, 'name', 'entity', 'person')));
  route('/telegraph/miner/company-registry', (q) => w.companyRegistry({ company: pick(q, 'company', 'name', 'lei'), jurisdiction: pick(q, 'jurisdiction', 'country') }));
  route('/telegraph/miner/game-result', (q) => w.game(pick(q, 'game', 'fixture', 'match'), 'result'));
  route('/telegraph/miner/sports-score', (q) => w.game(pick(q, 'game', 'fixture', 'match'), 'score'));

  app.get('/telegraph/miner/world-data/health', async () => ({
    ok: true,
    intents: ['CRYPTO_YIELD_RATE_GENERAL', 'WEATHER_FORECAST_GENERAL', 'SANCTIONS_SCREENING_MATCH_GENERAL', 'CORPORATE_REGISTRY_LOOKUP_GENERAL', 'GAME_RESULT_GENERAL', 'SPORTS_SCORE_GENERAL'],
    auth: 'none',
  }));

  for (const f of WORLD_DATA_YAMLS) {
    app.get(`/telegraph/${f}`, async (_req, reply) => {
      const y = opts.yamls[f];
      if (!y) return reply.code(404).send({ error: `No ${f} on this deployment` });
      return reply.type('text/yaml; charset=utf-8').send(y);
    });
  }
}
