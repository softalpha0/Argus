import type { FastifyInstance, FastifyReply } from 'fastify';
import type { Logger } from 'pino';
import fs from 'node:fs';
import path from 'node:path';
import { makeRateLimiter } from './miner.js';
import { CHAINS } from './chainNet.js';

/**
 * Argus public-records miners: five Telegraph judgment intents answered from primary public records, keyless.
 *   WEATHER_FORECAST_VERIFY_GENERAL    GET /telegraph/miner/weather-history?location=London&date=2026-12-20 -> temp_max_c (Open-Meteo archive)
 *   STORM_ALERT_GENERAL                GET /telegraph/miner/storm-risk?location=Miami&window_hours=24      -> risk_score (Open-Meteo hourly gusts, rain, thunder)
 *   REGULATORY_FILING_MONITOR_GENERAL  GET /telegraph/miner/sec-filings?entity=Tesla&period=last 12 months  -> filing_count (SEC EDGAR)
 *   TOKEN_HOLDER_COUNT_GENERAL         GET /telegraph/miner/token-holders?token=USDT&chain=ethereum          -> holders_count (Ethplorer, Blockscout)
 *   ACADEMIC_SEARCH_GENERAL            GET /telegraph/miner/papers?query=transformer attention               -> paper titles and DOIs (OpenAlex)
 * These intents are graded by a fact-checking model against reference data, so every answer is one plain sentence holding the figures.
 */

const UA = 'ArgusMiner/1.0 (+https://github.com/softalpha0/Argus)';
/** SEC asks automated clients to name themselves; it refuses generic agents. Company name and site, no personal contact. */
const SEC_UA = 'Argus Miner tradeargusio.xyz';
const OM_GEO = 'https://geocoding-api.open-meteo.com/v1/search';
const OM_ARCHIVE = 'https://archive-api.open-meteo.com/v1/archive';
const OM_FORECAST = 'https://api.open-meteo.com/v1/forecast';
const NOMINATIM = 'https://nominatim.openstreetmap.org/search';
const SEC_TICKERS = 'https://www.sec.gov/files/company_tickers.json';
const SEC_SUBMISSIONS = 'https://data.sec.gov/submissions';
const SEC_FTS = 'https://efts.sec.gov/LATEST/search-index';
const ETHPLORER = 'https://api.ethplorer.io';
const COINGECKO = 'https://api.coingecko.com/api/v3';
const OPENALEX = 'https://api.openalex.org/works';

type Fetch = typeof fetch;
type Result = { status: number; body: Record<string, unknown> };
const err = (status: number, error: string): Result => ({ status, body: { error } });
const str = (v: unknown) => (typeof v === 'string' ? v.trim() : typeof v === 'number' ? String(v) : '');
const day = (t: number) => new Date(t).toISOString().slice(0, 10);

export function wmo(code: number): string {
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

/**
 * Storm risk from 0 to 1. Gusts weigh most (Beaufort gale 62 km/h, storm 89 km/h, hurricane 118 km/h),
 * then rain over the window, then thunderstorm codes (95-99).
 */
export function stormRisk(peakGustKmh: number, precipMm: number, thunderHours: number): { score: number; level: string } {
  const gust = Math.min(1, Math.max(0, (peakGustKmh - 30) / (118 - 30)));
  const rain = Math.min(1, precipMm / 80);
  const thunder = Math.min(1, thunderHours / 6);
  const score = Math.round(Math.min(1, 0.6 * gust + 0.25 * rain + 0.15 * thunder + (peakGustKmh >= 118 ? 0.2 : 0)) * 1000) / 1000;
  const level = score >= 0.75 ? 'severe' : score >= 0.5 ? 'high' : score >= 0.25 ? 'moderate' : 'low';
  return { score, level };
}

/** "last 12 months", "past 30 days", "2025", "Q1 2026", "2025-01-01 to 2025-06-30", "YTD" -> [from, to] ISO dates. */
export function parsePeriod(raw: string, now: number): { from: string; to: string; label: string } | null {
  const s = raw.trim().toLowerCase();
  const today = day(now);
  const rel = /^(?:last|past|previous|the last|the past)?\s*(\d+)?\s*(day|week|month|year)s?$/.exec(s);
  if (rel) {
    const n = Number(rel[1] ?? 1);
    const unit = rel[2]!;
    const d = new Date(now);
    if (unit === 'day') d.setUTCDate(d.getUTCDate() - n);
    if (unit === 'week') d.setUTCDate(d.getUTCDate() - 7 * n);
    if (unit === 'month') d.setUTCMonth(d.getUTCMonth() - n);
    if (unit === 'year') d.setUTCFullYear(d.getUTCFullYear() - n);
    return { from: day(d.getTime()), to: today, label: `${day(d.getTime())} to ${today}` };
  }
  if (/^(ytd|year to date|this year)$/.test(s)) {
    const y = new Date(now).getUTCFullYear();
    return { from: `${y}-01-01`, to: today, label: `${y}-01-01 to ${today}` };
  }
  const y = /^(?:fy|calendar year )?\s*((?:19|20)\d{2})$/.exec(s);
  if (y) return { from: `${y[1]}-01-01`, to: `${y[1]}-12-31` > today ? today : `${y[1]}-12-31`, label: y[1]! };
  const q = /^q([1-4])\s*((?:19|20)\d{2})$|^((?:19|20)\d{2})\s*q([1-4])$/.exec(s);
  if (q) {
    const qn = Number(q[1] ?? q[4]);
    const yr = q[2] ?? q[3];
    const m0 = (qn - 1) * 3 + 1;
    const end = new Date(Date.UTC(Number(yr), m0 + 2, 0));
    return { from: `${yr}-${String(m0).padStart(2, '0')}-01`, to: day(end.getTime()), label: `Q${qn} ${yr}` };
  }
  const r = /^(\d{4}-\d{2}-\d{2})\s*(?:to|-|–|through|until)\s*(\d{4}-\d{2}-\d{2})$/.exec(s);
  if (r) return { from: r[1]!, to: r[2]!, label: `${r[1]} to ${r[2]}` };
  return null;
}

/** OpenAlex stores abstracts as an inverted index; rebuild the first words. */
export function abstractText(inv: Record<string, number[]> | null | undefined, words = 40): string {
  if (!inv) return '';
  const pos: string[] = [];
  for (const [w, idx] of Object.entries(inv)) for (const i of idx) pos[i] = w;
  return pos.filter(Boolean).slice(0, words).join(' ');
}

const CG_PLATFORM: Record<string, string> = { ethereum: 'ethereum', base: 'base', arbitrum: 'arbitrum-one', optimism: 'optimistic-ethereum', polygon: 'polygon-pos', bsc: 'binance-smart-chain', avalanche: 'avalanche' };
const BLOCKSCOUT: Record<string, string> = { ethereum: 'https://eth.blockscout.com', base: 'https://base.blockscout.com', arbitrum: 'https://arbitrum.blockscout.com', optimism: 'https://optimism.blockscout.com', polygon: 'https://polygon.blockscout.com' };
const CHAIN_ALIAS: Record<string, string> = { eth: 'ethereum', mainnet: 'ethereum', 'ethereum mainnet': 'ethereum', erc20: 'ethereum', 'erc-20': 'ethereum', arb: 'arbitrum', 'arbitrum one': 'arbitrum', op: 'optimism', 'op mainnet': 'optimism', matic: 'polygon', 'polygon pos': 'polygon', bnb: 'bsc', 'bnb chain': 'bsc', 'bnb smart chain': 'bsc', avax: 'avalanche', 'avalanche c-chain': 'avalanche' };

export class PublicRecords {
  private readonly fetchFn: Fetch;
  private readonly now: () => number;
  private readonly timeoutMs: number;
  private readonly geo = new Map<string, { lat: number; lon: number; name: string }>();
  private tickers: { at: number; list: { cik: number; ticker: string; title: string }[] } | null = null;

  constructor(opts: { fetchFn?: Fetch; now?: () => number; timeoutMs?: number } = {}) {
    this.fetchFn = opts.fetchFn ?? fetch;
    this.now = opts.now ?? Date.now;
    this.timeoutMs = opts.timeoutMs ?? 15_000;
  }

  private asOf() {
    return new Date(this.now()).toISOString();
  }

  private async get(url: string, headers: Record<string, string> = {}): Promise<{ status: number; body: unknown }> {
    const r = await this.fetchFn(url, { headers: { 'user-agent': UA, accept: 'application/json', ...headers }, redirect: 'follow', signal: AbortSignal.timeout(this.timeoutMs) });
    const text = await r.text();
    try {
      return { status: r.status, body: JSON.parse(text) };
    } catch {
      return { status: r.status, body: null };
    }
  }

  private async place(q: string): Promise<{ lat: number; lon: number; name: string } | null> {
    const k = q.toLowerCase();
    const hit = this.geo.get(k);
    if (hit) return hit;
    const ll = /^\s*(-?\d{1,2}(?:\.\d+)?)\s*,\s*(-?\d{1,3}(?:\.\d+)?)\s*$/.exec(q);
    if (ll) return { lat: Number(ll[1]), lon: Number(ll[2]), name: q.trim() };
    const city = q.split(',')[0]!.trim();
    const rest = q.split(',').slice(1).join(',').trim().toLowerCase();
    try {
      const r = await this.get(`${OM_GEO}?name=${encodeURIComponent(city)}&count=5&language=en&format=json`);
      const rows = (r.body as { results?: { name: string; latitude: number; longitude: number; country?: string; country_code?: string; admin1?: string }[] })?.results ?? [];
      const pick = (rest ? rows.find((x) => [x.country, x.country_code, x.admin1].some((v) => (v ?? '').toLowerCase() === rest || (rest.length > 3 && (v ?? '').toLowerCase().includes(rest)))) : null) ?? rows[0];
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

  // ---- WEATHER_FORECAST_VERIFY_GENERAL ----
  async weatherHistory(q: { location?: unknown; date?: unknown }): Promise<Result> {
    const loc = str(q.location);
    const date = str(q.date).slice(0, 10);
    if (!loc || loc.length > 100) return err(400, 'location is required: a city or place name');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(date))) return err(400, 'date must be a past date, YYYY-MM-DD');
    if (date >= day(this.now())) return err(400, `${date} is not in the past; the recorded weather is only known for past days`);
    if (date < '1940-01-01') return err(400, 'Records start on 1940-01-01');
    const p = await this.place(loc);
    if (!p) return err(404, `"${loc}" could not be found as a place`);
    // The archive (ERA5) lags about five days; for the last few days the forecast API serves the past days it already observed.
    const recent = Date.parse(date) > this.now() - 6 * 86_400_000;
    const base = recent ? OM_FORECAST : OM_ARCHIVE;
    const url = `${base}?latitude=${p.lat}&longitude=${p.lon}&start_date=${date}&end_date=${date}&daily=temperature_2m_max,temperature_2m_min,precipitation_sum,weather_code&timezone=auto`;
    let d: { time?: string[]; temperature_2m_max?: (number | null)[]; temperature_2m_min?: (number | null)[]; precipitation_sum?: (number | null)[]; weather_code?: (number | null)[] } | undefined;
    try {
      const r = await this.get(url);
      d = (r.body as { daily?: typeof d })?.daily;
    } catch {
      return err(503, 'Open-Meteo is unavailable right now');
    }
    const hi = d?.temperature_2m_max?.[0];
    if (typeof hi !== 'number') return err(503, `No recorded weather for ${p.name} on ${date} yet`);
    const lo = d!.temperature_2m_min?.[0] ?? null;
    const pr = d!.precipitation_sum?.[0] ?? null;
    const cond = typeof d!.weather_code?.[0] === 'number' ? wmo(d!.weather_code[0]!) : 'n/a';
    return {
      status: 200,
      body: {
        location: p.name, date, temp_max_c: hi, temp_min_c: lo, precipitation_mm: pr, condition: cond, latitude: p.lat, longitude: p.lon, as_of: this.asOf(),
        answer: `On ${date} in ${p.name} the recorded high was ${hi} °C and the low ${lo} °C, with ${pr} mm of precipitation (${cond}).`,
        confidence: recent ? 0.9 : 1,
        explanation: `${recent ? 'Open-Meteo observed past-day data (the ERA5 archive lags about five days)' : 'Open-Meteo historical archive (ERA5 reanalysis)'} for ${p.lat.toFixed(3)}, ${p.lon.toFixed(3)}, local day ${date}.`,
        source: url,
      },
    };
  }

  // ---- STORM_ALERT_GENERAL ----
  async stormRisk(q: { location?: unknown; window_hours?: unknown }): Promise<Result> {
    const loc = str(q.location);
    if (!loc || loc.length > 100) return err(400, 'location is required: a city or place name');
    const wh = str(q.window_hours) ? Number(str(q.window_hours)) : 24;
    if (!Number.isFinite(wh) || wh < 1 || wh > 168) return err(400, 'window_hours must be between 1 and 168');
    const p = await this.place(loc);
    if (!p) return err(404, `"${loc}" could not be found as a place`);
    let h: { time: string[]; wind_gusts_10m: (number | null)[]; precipitation: (number | null)[]; weather_code: (number | null)[] } | undefined;
    try {
      const r = await this.get(`${OM_FORECAST}?latitude=${p.lat}&longitude=${p.lon}&hourly=wind_gusts_10m,precipitation,weather_code&forecast_hours=${Math.round(wh)}&wind_speed_unit=kmh&timezone=UTC`);
      h = (r.body as { hourly?: typeof h })?.hourly;
    } catch {
      return err(503, 'Open-Meteo is unavailable right now');
    }
    if (!h?.time?.length) return err(503, 'Open-Meteo returned no forecast');
    const gusts = h.wind_gusts_10m.filter((x): x is number => typeof x === 'number');
    const peak = gusts.length ? Math.max(...gusts) : 0;
    const rain = Math.round(h.precipitation.reduce<number>((a, x) => a + (x ?? 0), 0) * 10) / 10;
    const thunder = h.weather_code.filter((c) => typeof c === 'number' && c >= 95).length;
    const { score, level } = stormRisk(peak, rain, thunder);
    const window = `next ${wh} hours (${h.time[0]} to ${h.time[h.time.length - 1]} UTC)`;
    return {
      status: 200,
      body: {
        location: p.name, risk_score: score, risk_level: level, peak_gust_kmh: peak, precipitation_mm: rain, thunderstorm_hours: thunder, window, as_of: this.asOf(),
        answer: `Storm risk for ${p.name} over the ${window} is ${level} (${score}): peak gusts ${peak} km/h, ${rain} mm of rain${thunder ? `, thunderstorms forecast in ${thunder} hours` : ', no thunderstorms forecast'}.`,
        confidence: 0.85,
        explanation: `Open-Meteo hourly forecast. Score = 0.6 x gust factor (30 km/h = 0, 118 km/h hurricane force = 1) + 0.25 x rain (80 mm = 1) + 0.15 x thunderstorm hours (6 h = 1), plus 0.2 at hurricane-force gusts; low < 0.25 <= moderate < 0.5 <= high < 0.75 <= severe.`,
        source: 'Open-Meteo',
      },
    };
  }

  // ---- REGULATORY_FILING_MONITOR_GENERAL ----
  private async secCompany(entity: string): Promise<{ cik: number; ticker: string; title: string } | null> {
    if (!this.tickers || this.now() - this.tickers.at > 86_400_000) {
      const r = await this.get(SEC_TICKERS, { 'user-agent': SEC_UA });
      const rows = r.body && typeof r.body === 'object' ? Object.values(r.body as Record<string, { cik_str: number; ticker: string; title: string }>) : [];
      if (!rows.length) throw new Error('SEC company list unavailable');
      this.tickers = { at: this.now(), list: rows.map((x) => ({ cik: x.cik_str, ticker: x.ticker, title: x.title })) };
    }
    const k = entity.toLowerCase().replace(/[.,]/g, '').replace(/\s+(inc|corp|corporation|co|ltd|plc|company|holdings?)$/g, '').trim();
    const norm = (t: string) => t.toLowerCase().replace(/[.,]/g, '').replace(/\s+(inc|corp|corporation|co|ltd|plc|company|holdings?)(\s|$).*$/, '').trim();
    const L = this.tickers.list;
    return L.find((x) => x.ticker.toLowerCase() === k) ?? L.find((x) => norm(x.title) === k) ?? L.find((x) => x.title.toLowerCase().replace(/[.,]/g, '') === entity.toLowerCase().replace(/[.,]/g, '')) ?? L.find((x) => norm(x.title).startsWith(`${k} `)) ?? null;
  }

  async secFilings(q: { entity?: unknown; period?: unknown }): Promise<Result> {
    const entity = str(q.entity);
    if (!entity || entity.length > 120) return err(400, 'entity is required: a company, product or concern');
    const per = parsePeriod(str(q.period) || 'last 12 months', this.now());
    if (!per) return err(400, 'period must be like "last 12 months", "last 30 days", "2025", "Q1 2026" or "2025-01-01 to 2025-06-30"');
    let co: { cik: number; ticker: string; title: string } | null = null;
    try {
      co = await this.secCompany(entity);
    } catch {
      return err(503, 'SEC EDGAR is unavailable right now');
    }
    if (co) {
      const cik = String(co.cik).padStart(10, '0');
      const r = await this.get(`${SEC_SUBMISSIONS}/CIK${cik}.json`, { 'user-agent': SEC_UA }).catch(() => null);
      const rec = (r?.body as { filings?: { recent?: Record<string, string[]> } })?.filings?.recent;
      if (!rec?.form) return err(503, 'SEC EDGAR is unavailable right now');
      const rows = rec.form
        .map((form, i) => ({ form, date: rec.filingDate![i]!, acc: rec.accessionNumber![i]!, doc: rec.primaryDocument![i]!, desc: rec.primaryDocDescription?.[i] ?? '' }))
        .filter((x) => x.date >= per.from && x.date <= per.to);
      const oldest = rec.filingDate![rec.filingDate!.length - 1]!;
      const covered = oldest <= per.from;
      const titles = rows.map((x) => `${/^\d/.test(x.form) ? `Form ${x.form}` : x.form}${x.desc && x.desc !== x.form ? ` (${x.desc})` : ''}, filed ${x.date}`);
      const urls = rows.map((x) => `https://www.sec.gov/Archives/edgar/data/${co!.cik}/${x.acc.replace(/-/g, '')}/${x.doc}`);
      const byForm = Object.entries(rows.reduce<Record<string, number>>((a, x) => ((a[x.form] = (a[x.form] ?? 0) + 1), a), {})).sort((a, b) => b[1] - a[1]).slice(0, 5).map(([f, n]) => `${n} ${/^\d/.test(f) ? `Form ${f}` : f}`).join(', ');
      return {
        status: 200,
        body: {
          entity: co.title, cik: co.cik, ticker: co.ticker, period: per.label, filing_count: rows.length, filings: titles.slice(0, 25), urls: urls.slice(0, 25), by_form: byForm, as_of: this.asOf(),
          answer: `${co.title} (CIK ${co.cik}) made ${rows.length} SEC filings from ${per.from} to ${per.to}${byForm ? `: ${byForm}` : ''}${rows[0] ? `; the newest is ${titles[0]}` : ''}.`,
          confidence: covered ? 1 : 0.8,
          explanation: `SEC EDGAR filings index for CIK ${co.cik}, every form type, by filing date.${covered ? '' : ` EDGAR's recent list only reaches back to ${oldest}, so earlier filings are not counted.`}`,
          source: `https://www.sec.gov/cgi-bin/browse-edgar?action=getcompany&CIK=${co.cik}`,
        },
      };
    }
    // Not a listed company name: a product or concern, searched across the full text of filings.
    const r = await this.get(`${SEC_FTS}?q=${encodeURIComponent(`"${entity}"`)}&dateRange=custom&startdt=${per.from}&enddt=${per.to}`, { 'user-agent': SEC_UA }).catch(() => null);
    const hits = (r?.body as { hits?: { total?: { value: number; relation: string }; hits?: { _id: string; _source: { display_names?: string[]; form?: string; file_date?: string; ciks?: string[] } }[] } })?.hits;
    if (!hits?.total) return err(503, 'SEC EDGAR full-text search is unavailable right now');
    const list = (hits.hits ?? []).map((h) => {
      const [acc, doc] = h._id.split(':');
      const cik = Number(h._source.ciks?.[0] ?? 0);
      return { title: `${h._source.form ?? 'filing'} by ${(h._source.display_names?.[0] ?? 'unknown').replace(/\s*\(CIK.*$/, '')}, filed ${h._source.file_date ?? '?'}`, url: `https://www.sec.gov/Archives/edgar/data/${cik}/${(acc ?? '').replace(/-/g, '')}/${doc ?? ''}`, date: h._source.file_date ?? '' };
    }).sort((a, b) => (a.date < b.date ? 1 : -1));
    const n = hits.total.value;
    const atLeast = hits.total.relation !== 'eq';
    return {
      status: 200,
      body: {
        entity, period: per.label, filing_count: n, filings: list.map((x) => x.title), urls: list.map((x) => x.url), as_of: this.asOf(),
        answer: `${atLeast ? 'At least ' : ''}${n} SEC filings from ${per.from} to ${per.to} mention "${entity}"${list[0] ? `; the newest shown is ${list[0].title}` : ''}.`,
        confidence: 0.85,
        explanation: `"${entity}" is not an SEC-registered company name or ticker, so this counts filings whose full text mentions it (SEC EDGAR full-text search, exact phrase, all forms).`,
        source: `https://efts.sec.gov/LATEST/search-index?q=%22${encodeURIComponent(entity)}%22&dateRange=custom&startdt=${per.from}&enddt=${per.to}`,
      },
    };
  }

  // ---- TOKEN_HOLDER_COUNT_GENERAL ----
  async tokenHolders(q: { token?: unknown; chain?: unknown }): Promise<Result> {
    const token = str(q.token);
    let chainRaw = str(q.chain).toLowerCase();
    if (!token || token.length > 80) return err(400, 'token is required: a contract address or a token name or symbol');
    chainRaw = CHAIN_ALIAS[chainRaw] ?? chainRaw;
    const chain = CHAINS.find((c) => c.id === chainRaw || c.name.toLowerCase() === chainRaw);
    if (!chain) return err(400, `Chain "${q.chain}" is not covered; holder counts are given for ${CHAINS.map((c) => c.id).join(', ')}`);
    let address = /^0x[0-9a-fA-F]{40}$/.test(token) ? token : null;
    if (!address) {
      const known = Object.entries(chain.tokens).find(([s]) => s.toLowerCase() === token.toLowerCase());
      if (known) address = known[1];
    }
    if (!address) {
      try {
        const s = await this.get(`${COINGECKO}/search?query=${encodeURIComponent(token)}`);
        const coins = ((s.body as { coins?: { id: string; symbol: string; name: string; market_cap_rank: number | null }[] })?.coins ?? []).filter((c) => c.symbol.toLowerCase() === token.toLowerCase() || c.name.toLowerCase() === token.toLowerCase());
        coins.sort((a, b) => (a.market_cap_rank ?? 1e9) - (b.market_cap_rank ?? 1e9));
        for (const c of coins.slice(0, 2)) {
          const d = await this.get(`${COINGECKO}/coins/${c.id}?localization=false&tickers=false&market_data=false&community_data=false&developer_data=false`);
          const a = (d.body as { platforms?: Record<string, string> })?.platforms?.[CG_PLATFORM[chain.id] ?? chain.id];
          if (a && /^0x[0-9a-fA-F]{40}$/.test(a)) {
            address = a;
            break;
          }
        }
      } catch {
        return err(503, 'CoinGecko is unavailable right now, so the token name cannot be resolved; pass the contract address');
      }
      if (!address) return err(404, `No ${chain.name} contract found for "${token}"; pass the contract address`);
    }
    let holders: number | null = null;
    let symbol = '';
    let name = '';
    let source = '';
    if (chain.id === 'ethereum') {
      const r = await this.get(`${ETHPLORER}/getTokenInfo/${address}?apiKey=freekey`).catch(() => null);
      const b = r?.body as { holdersCount?: number; symbol?: string; name?: string; error?: { message: string } } | null;
      if (b?.error) return err(404, `${address} on Ethereum: ${b.error.message}`);
      if (typeof b?.holdersCount === 'number') {
        holders = b.holdersCount;
        symbol = b.symbol ?? '';
        name = b.name ?? '';
        source = `https://ethplorer.io/address/${address}`;
      }
    }
    if (holders === null && BLOCKSCOUT[chain.id]) {
      const r = await this.get(`${BLOCKSCOUT[chain.id]}/api/v2/tokens/${address}`).catch(() => null);
      const b = r?.body as { holders_count?: string; holders?: string; symbol?: string; name?: string } | null;
      const n = Number(b?.holders_count ?? b?.holders);
      if (r?.status === 404) return err(404, `${address} is not a token on ${chain.name}`);
      if (Number.isFinite(n) && n > 0) {
        holders = n;
        symbol = b?.symbol ?? '';
        name = b?.name ?? '';
        source = `${BLOCKSCOUT[chain.id]}/token/${address}`;
      }
    }
    if (holders === null) return err(503, `No holder count available for ${address} on ${chain.name} right now (${chain.id === 'ethereum' ? 'Ethplorer and Blockscout' : BLOCKSCOUT[chain.id] ? 'Blockscout' : 'no indexer covers this chain'})`);
    return {
      status: 200,
      body: {
        token: address, chain: chain.name, holders_count: holders, token_symbol: symbol, token_name: name, as_of: this.asOf(),
        answer: `${name || symbol || address} (${symbol}) on ${chain.name}, contract ${address}, is held by ${holders.toLocaleString('en-US')} distinct addresses.`,
        confidence: 0.95,
        explanation: `Holder count from ${source.includes('ethplorer') ? 'Ethplorer' : 'Blockscout'}'s token index (addresses with a non-zero balance) for ${address} on ${chain.name}.`,
        source,
      },
    };
  }

  // ---- ACADEMIC_SEARCH_GENERAL ----
  async papers(q: { query?: unknown }): Promise<Result> {
    const query = str(q.query);
    if (!query || query.length > 300) return err(400, 'query is required: a topic or question to search papers for');
    type Works = { meta?: { count: number }; results?: { title: string; doi: string | null; publication_year: number; cited_by_count: number; authorships?: { author: { display_name: string } }[]; abstract_inverted_index?: Record<string, number[]> | null; primary_location?: { source?: { display_name?: string } | null } | null }[] } | null;
    let d: Works | null = null;
    try {
      const r = await this.get(`${OPENALEX}?search=${encodeURIComponent(query)}&per_page=5&select=title,doi,publication_year,cited_by_count,authorships,abstract_inverted_index,primary_location`);
      d = r.body as Works | null;
      if (r.status !== 200 || !d?.results) return err(503, 'OpenAlex is unavailable right now');
    } catch {
      return err(503, 'OpenAlex is unavailable right now');
    }
    const works: Works = d!;
    const res = (works.results ?? []).filter((w) => w.title);
    const total = works.meta?.count ?? res.length;
    if (!res.length) return err(404, `No scholarly papers found for "${query}"`);
    const doi = (x: string | null) => (x ? x.replace(/^https?:\/\/doi\.org\//, '') : null);
    const lines = res.map((w, i) => {
      const au = w.authorships?.[0]?.author.display_name;
      return `${i + 1}. "${w.title}" (${au ? `${au}${(w.authorships?.length ?? 0) > 1 ? ' et al.' : ''}, ` : ''}${w.publication_year}${w.primary_location?.source?.display_name ? `, ${w.primary_location.source.display_name}` : ''}; ${w.cited_by_count} citations${w.doi ? `; doi ${doi(w.doi)}` : ''})`;
    });
    const top = res[0]!;
    return {
      status: 200,
      body: {
        query, total_matches: total, paper_titles: res.map((w) => w.title), dois: res.map((w) => doi(w.doi)), as_of: this.asOf(),
        answer: `OpenAlex finds ${total.toLocaleString('en-US')} papers for "${query}". The most relevant: ${lines.join(' ')}`,
        brief: `Top paper: ${top.title}`.slice(0, 80),
        top_abstract: abstractText(top.abstract_inverted_index),
        confidence: 0.9,
        explanation: 'OpenAlex works search (titles, abstracts and full text), ranked by relevance; citation counts and DOIs as OpenAlex records them.',
        source: `https://openalex.org/works?search=${encodeURIComponent(query)}`,
      },
    };
  }
}

export const PUBLIC_RECORD_YAMLS = ['miner-weather-history.yaml', 'miner-storm-risk.yaml', 'miner-sec-filings.yaml', 'miner-token-holders.yaml', 'miner-papers.yaml'] as const;

export function loadPublicRecordYamls(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const f of PUBLIC_RECORD_YAMLS) {
    try {
      out[f] = fs.readFileSync(path.join(dir, f), 'utf8');
    } catch {
      /* not shipped */
    }
  }
  return out;
}

export function registerPublicRecordMiners(
  app: FastifyInstance,
  p: PublicRecords,
  opts: { yamls: Record<string, string>; logger: Logger; ratePerSec?: number; now?: () => number },
): void {
  const allow = makeRateLimiter(opts.ratePerSec ?? 10, opts.now ?? Date.now);
  type Q = Record<string, unknown>;
  const route = (url: string, run: (q: Q) => Promise<Result>) => {
    const handle = async (q: Q, ip: string, reply: FastifyReply) => {
      if (!allow(ip)) return reply.code(429).send({ error: 'Too many requests; slow down' });
      const r = await run(q);
      opts.logger.info({ what: url, input: q, status: r.status, error: r.status >= 400 ? r.body.error : undefined }, 'telegraph public records request');
      return reply.code(r.status).send(r.body);
    };
    app.get<{ Querystring: Q }>(url, (req, reply) => handle(req.query ?? {}, req.ip, reply));
    app.post(url, (req, reply) => handle(req.body && typeof req.body === 'object' ? (req.body as Q) : {}, req.ip, reply));
  };
  const pick = (q: Q, ...keys: string[]) => keys.map((k) => q[k]).find((v) => v !== undefined && v !== '');
  route('/telegraph/miner/weather-history', (q) => p.weatherHistory({ location: pick(q, 'location', 'city', 'place'), date: pick(q, 'date', 'day') }));
  route('/telegraph/miner/storm-risk', (q) => p.stormRisk({ location: pick(q, 'location', 'city', 'place'), window_hours: pick(q, 'window_hours', 'hours') }));
  route('/telegraph/miner/sec-filings', (q) => p.secFilings({ entity: pick(q, 'entity', 'company', 'name'), period: pick(q, 'period', 'window') }));
  route('/telegraph/miner/token-holders', (q) => p.tokenHolders({ token: pick(q, 'token', 'contract', 'address'), chain: pick(q, 'chain', 'network') }));
  route('/telegraph/miner/papers', (q) => p.papers({ query: pick(q, 'query', 'q', 'topic') }));

  app.get('/telegraph/miner/public-records/health', async () => ({
    ok: true,
    intents: ['WEATHER_FORECAST_VERIFY_GENERAL', 'STORM_ALERT_GENERAL', 'REGULATORY_FILING_MONITOR_GENERAL', 'TOKEN_HOLDER_COUNT_GENERAL', 'ACADEMIC_SEARCH_GENERAL'],
    auth: 'none',
  }));

  for (const f of PUBLIC_RECORD_YAMLS) {
    app.get(`/telegraph/${f}`, async (_req, reply) => {
      const y = opts.yamls[f];
      if (!y) return reply.code(404).send({ error: `No ${f} on this deployment` });
      return reply.type('text/yaml; charset=utf-8').send(y);
    });
  }
}
