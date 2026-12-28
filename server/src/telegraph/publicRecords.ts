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
 *   TOKEN_HOLDER_COUNT_GENERAL         GET /telegraph/miner/token-holders?token=USDT&chain=ethereum          -> holders_count (Ethplorer; Ethereum only)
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
/** Brands people say for companies registered under another name. */
const BRAND_TICKER: Record<string, string> = { google: 'GOOGL', alphabet: 'GOOGL', facebook: 'META', meta: 'META', instagram: 'META', whatsapp: 'META', amazon: 'AMZN', aws: 'AMZN', 'amazon com': 'AMZN', microsoft: 'MSFT', apple: 'AAPL', nvidia: 'NVDA', tesla: 'TSLA', netflix: 'NFLX', 'berkshire': 'BRK-B', 'jp morgan': 'JPM', jpmorgan: 'JPM', 'bank of america': 'BAC', walmart: 'WMT', disney: 'DIS', 'coca cola': 'KO', coke: 'KO', pepsi: 'PEP', pepsico: 'PEP', 'exxon': 'XOM', 'exxonmobil': 'XOM', 'exxon mobil': 'XOM', chevron: 'CVX', pfizer: 'PFE', 'johnson and johnson': 'JNJ', 'j and j': 'JNJ', boeing: 'BA', intel: 'INTC', amd: 'AMD', ibm: 'IBM', oracle: 'ORCL', salesforce: 'CRM', paypal: 'PYPL', uber: 'UBER', coinbase: 'COIN', microstrategy: 'MSTR', strategy: 'MSTR', 'goldman sachs': 'GS', 'morgan stanley': 'MS', 'wells fargo': 'WFC', citigroup: 'C', citi: 'C', visa: 'V', mastercard: 'MA', 'eli lilly': 'LLY', lilly: 'LLY', 'novo nordisk': 'NVO', 'procter and gamble': 'PG', 'p and g': 'PG', 'mcdonalds': 'MCD', starbucks: 'SBUX', nike: 'NKE', 'home depot': 'HD', costco: 'COST', 'at and t': 'T', verizon: 'VZ', 'general motors': 'GM', gm: 'GM', ford: 'F', 'general electric': 'GE', ge: 'GE', palantir: 'PLTR', broadcom: 'AVGO', adobe: 'ADBE', qualcomm: 'QCOM', 'snowflake': 'SNOW', airbnb: 'ABNB', spotify: 'SPOT', shopify: 'SHOP', 'robinhood': 'HOOD', openai: '' };

/** Form types named in an entity ("Tesla 10-K", "Apple annual reports") and the forms they mean. */
const FORM_WORDS: [RegExp, string[]][] = [
  [/\b(annual reports?|10-?ks?)\b/i, ['10-K', '10-K/A', '20-F', '40-F']],
  [/\b(quarterly reports?|10-?qs?)\b/i, ['10-Q', '10-Q/A']],
  [/\b(current reports?|8-?ks?)\b/i, ['8-K', '8-K/A', '6-K']],
  [/\b(proxy( statements?)?|def ?14a)\b/i, ['DEF 14A', 'DEFA14A', 'PRE 14A']],
  [/\b(insider (trades|trading|filings?)|form 4s?)\b/i, ['4', '4/A', '3', '5']],
  [/\b(13-?f)\b/i, ['13F-HR', '13F-HR/A']],
  [/\b(registration statements?|s-1)\b/i, ['S-1', 'S-1/A', 'S-3', 'S-4', 'F-1']],
];

const WORDS: Record<string, number> = { a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, eighteen: 18, twenty: 20, thirty: 30, sixty: 60, ninety: 90 };
const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];

/** Written-out dates ("1 July 2023", "July 1st, 2023", "31 Dec 2023", "2023/07/01") as 2023-07-01. */
export function isoDates(text: string): string {
  const mi = (m: string) => MONTHS.findIndex((x) => x.startsWith(m.toLowerCase().slice(0, 3))) + 1;
  const iso = (y: string, m: number, d: string) => (m > 0 && +d >= 1 && +d <= 31 ? `${y}-${String(m).padStart(2, '0')}-${d.padStart(2, '0')}` : null);
  const MON = '(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)';
  return text
    .replace(/\b((?:19|20)\d{2})[/.](\d{1,2})[/.](\d{1,2})\b/g, (a, y, m, d) => iso(y, +m, d) ?? a)
    .replace(new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+(?:of\\s+)?${MON}\\.?,?\\s+((?:19|20)\\d{2})\\b`, 'gi'), (a, d, m, y) => iso(y, mi(m), d) ?? a)
    .replace(new RegExp(`\\b${MON}\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?,?\\s+((?:19|20)\\d{2})\\b`, 'gi'), (a, m, d, y) => iso(y, mi(m), d) ?? a);
}

export function parsePeriod(raw: string, now: number): { from: string; to: string; label: string } | null {
  raw = isoDates(raw);
  const back = (iso: string, months: number) => {
    const d = new Date(`${iso}T00:00:00Z`);
    d.setUTCMonth(d.getUTCMonth() - months);
    d.setUTCDate(d.getUTCDate() + 1);
    return day(d.getTime());
  };
  const ending = /^(?:the\s+)?(?:(fiscal\s+)?(year|quarter|half|period|month|fiscal period|reporting period)s?\s+)?(?:ending|ended|end(?:ing)? on|through|thru|until|up to|as of|to)\s+(\d{4}-\d{2}-\d{2})$/i.exec(raw.trim());
  if (ending) {
    const unit = (ending[2] ?? '').toLowerCase();
    const months = unit === 'year' ? 12 : unit === 'half' ? 6 : unit === 'month' ? 1 : unit === 'quarter' || unit.includes('period') ? 3 : 12;
    const to = ending[3]!;
    return { from: back(to, months), to, label: `${back(to, months)} to ${to}` };
  }
  const sinceDay = /^(?:since|from|after)\s+(\d{4}-\d{2}-\d{2})$/i.exec(raw.trim());
  if (sinceDay) return { from: sinceDay[1]!, to: day(now), label: `${sinceDay[1]} to ${day(now)}` };
  const s = raw
    .trim()
    .toLowerCase()
    .replace(/[.,]/g, ' ')
    .replace(/^(?:in|within|over|during|for|since)\s+/, '')
    .replace(/\b(the|of)\b/g, ' ')
    .replace(/\b(a|an|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|eighteen|twenty|thirty|sixty|ninety)\b/g, (w) => String(WORDS[w]))
    .replace(/\s+/g, ' ')
    .trim();
  const today = day(now);
  const d0 = new Date(now);
  const yNow = d0.getUTCFullYear();
  const range = (from: string, to: string, label?: string) => ({ from, to: to > today ? today : to, label: label ?? `${from} to ${to > today ? today : to}` });
  if (/^(today|past day|last day|last 24 hours|past 24 hours)$/.test(s)) return range(day(now - 86_400_000), today);
  if (/^(yesterday)$/.test(s)) return range(day(now - 86_400_000), day(now - 86_400_000));
  if (/^(this|current) week$/.test(s)) return range(day(now - ((d0.getUTCDay() + 6) % 7) * 86_400_000), today);
  if (/^(this|current) month$|^month to date$|^mtd$/.test(s)) return range(`${today.slice(0, 7)}-01`, today);
  if (/^(this|current) quarter$|^quarter to date$|^qtd$/.test(s)) {
    const m0 = Math.floor(d0.getUTCMonth() / 3) * 3 + 1;
    return range(`${yNow}-${String(m0).padStart(2, '0')}-01`, today);
  }
  if (/^(last|previous|prior|past) quarter$/.test(s)) {
    const qi = Math.floor(d0.getUTCMonth() / 3) - 1;
    const yr = qi < 0 ? yNow - 1 : yNow;
    const m0 = ((qi + 4) % 4) * 3 + 1;
    return range(`${yr}-${String(m0).padStart(2, '0')}-01`, day(Date.UTC(yr, m0 + 2, 0)), `Q${((qi + 4) % 4) + 1} ${yr}`);
  }
  if (/^(last|previous|prior) (calendar |fiscal )?year$/.test(s)) return range(`${yNow - 1}-01-01`, `${yNow - 1}-12-31`, String(yNow - 1));
  if (/^(last|previous|prior) month$/.test(s)) {
    const m = d0.getUTCMonth();
    const yr = m === 0 ? yNow - 1 : yNow;
    const mm = m === 0 ? 12 : m;
    return range(`${yr}-${String(mm).padStart(2, '0')}-01`, day(Date.UTC(yr, mm, 0)));
  }
  const q2 = /^(\d+) (last|past|previous) quarters?$|^(?:last|past|previous) (\d+)? ?quarters$/.exec(s);
  if (q2) {
    const d = new Date(now);
    d.setUTCMonth(d.getUTCMonth() - 3 * Number(q2[1] ?? q2[3] ?? 1));
    return range(day(d.getTime()), today);
  }
  const mon = /^(january|february|march|april|may|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sep|sept|oct|nov|dec) ((?:19|20)\d{2})$/.exec(s);
  if (mon) {
    const mi = MONTHS.findIndex((m) => m.startsWith(mon[1]!.slice(0, 3)));
    const yr = Number(mon[2]);
    return range(`${yr}-${String(mi + 1).padStart(2, '0')}-01`, day(Date.UTC(yr, mi + 1, 0)));
  }
  const since = /^((?:19|20)\d{2})(?:-(\d{2})(?:-(\d{2}))?)?$/.exec(s);
  if (since && /^since\b/i.test(raw.trim())) return range(`${since[1]}-${since[2] ?? '01'}-${since[3] ?? '01'}`, today);
  const span = /^((?:19|20)\d{2}) ?(?:to|-|–|through|until) ?((?:19|20)\d{2})$/.exec(s);
  if (span) return range(`${span[1]}-01-01`, `${span[2]}-12-31`, `${span[1]} to ${span[2]}`);
  const rel = /^(?:last|past|previous|recent|most recent)?\s*(\d+)?\s*(day|week|month|year)s?$|^(\d+)\s*(day|week|month|year)s?\s*(?:ago|back)?$/.exec(s);
  if (rel) {
    const n = Number(rel[1] ?? rel[3] ?? 1);
    const unit = (rel[2] ?? rel[4])!;
    const d = new Date(now);
    if (unit === 'day') d.setUTCDate(d.getUTCDate() - n);
    if (unit === 'week') d.setUTCDate(d.getUTCDate() - 7 * n);
    if (unit === 'month') d.setUTCMonth(d.getUTCMonth() - n);
    if (unit === 'year') d.setUTCFullYear(d.getUTCFullYear() - n);
    return { from: day(d.getTime()), to: today, label: `${day(d.getTime())} to ${today}` };
  }
  if (/^(recent|recently|latest|newest|most recent|lately|recent months|current|latest filings?|newest filings?|most recent filings?)$/.test(s)) return range(day(now - 90 * 86_400_000), today, `${day(now - 90 * 86_400_000)} to ${today}`);
  if (/^(ytd|year to date|this year)$/.test(s)) {
    const y = new Date(now).getUTCFullYear();
    return { from: `${y}-01-01`, to: today, label: `${y}-01-01 to ${today}` };
  }
  const y = /^(?:fy|fiscal year|fiscal|calendar year|calendar|year)?\s*((?:19|20)\d{2})$/.exec(s);
  if (y) return { from: `${y[1]}-01-01`, to: `${y[1]}-12-31` > today ? today : `${y[1]}-12-31`, label: y[1]! };
  const q = /^(?:q|quarter )([1-4])\s*(?:fy)?\s*((?:19|20)\d{2})$|^(?:fy)?\s*((?:19|20)\d{2})\s*(?:q|quarter )([1-4])$/.exec(s.replace(/\b(first|1st)\b/, '1').replace(/\b(second|2nd)\b/, '2').replace(/\b(third|3rd)\b/, '3').replace(/\b(fourth|4th)\b/, '4').replace(/^([1-4]) quarter/, 'q$1'));
  if (q) {
    const qn = Number(q[1] ?? q[4]);
    const yr = q[2] ?? q[3];
    const m0 = (qn - 1) * 3 + 1;
    const end = new Date(Date.UTC(Number(yr), m0 + 2, 0));
    return { from: `${yr}-${String(m0).padStart(2, '0')}-01`, to: day(end.getTime()), label: `Q${qn} ${yr}` };
  }
  const r = /^(?:from |between )?(\d{4}-\d{2}-\d{2})\s*(?:to|-|–|through|until|and)\s*(\d{4}-\d{2}-\d{2})$/.exec(s);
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
    const L0 = this.tickers.list;
    // A CIK given outright ("CIK 0000320187", or the bare number) is the company.
    const cikM = /\bCIK\s*#?\s*0*(\d{1,10})\b/i.exec(entity) ?? (/^\s*0*(\d{1,10})\s*$/.exec(entity));
    if (cikM) {
      const cik = Number(cikM[1]);
      const known = L0.find((x) => x.cik === cik);
      if (known) return known;
      const r = await this.get(`${SEC_SUBMISSIONS}/CIK${String(cik).padStart(10, '0')}.json`, { 'user-agent': SEC_UA }).catch(() => null);
      const name = (r?.body as { name?: string } | null)?.name;
      if (r?.status === 200 && name) return { cik, ticker: '', title: name };
      if (/^\s*\d+\s*$/.test(entity)) return null;
    }
    // "NIKE, Inc. (NKE, …)": the ticker in brackets, else the name without them.
    const paren = /\(([A-Z.\-]{1,6})\b[^)]*\)/.exec(entity);
    if (paren) {
      const byTicker = L0.find((x) => x.ticker === paren[1]);
      if (byTicker) return byTicker;
    }
    entity = entity.replace(/\([^)]*\)/g, ' ').replace(/\s+/g, ' ').trim();
    const flat = (t: string) => t.toLowerCase().replace(/&/g, ' and ').replace(/[.,'’]/g, '').replace(/[-/]/g, ' ').replace(/\s+/g, ' ').trim();
    const k0 = flat(entity).replace(/\s+(inc|corp|corporation|co|ltd|plc|company|holdings?)$/g, '').trim();
    const k = BRAND_TICKER[k0] ? BRAND_TICKER[k0]!.toLowerCase() : k0;
    const norm = (t: string) => flat(t).replace(/\s+(inc|corp|corporation|co|ltd|plc|company|holdings?)(\s|$).*$/, '').trim();
    const L = this.tickers.list;
    const hit = L.find((x) => x.ticker.toLowerCase() === k) ?? L.find((x) => norm(x.title) === k) ?? L.find((x) => flat(x.title) === flat(entity)) ?? L.find((x) => norm(x.title).startsWith(`${k} `));
    if (hit) return hit;
    // Registrants without a listed ticker (new holding companies, funds, private issuers): EDGAR's own name index.
    if (k0.split(' ').length >= 2 || /\b(inc|corp|corporation|llc|ltd|plc|company|group|holdings?|trust|fund|lp)\b/i.test(entity)) {
      const r = await this.get(`${SEC_FTS}?keysTyped=${encodeURIComponent(entity)}`, { 'user-agent': SEC_UA }).catch(() => null);
      const ents = ((r?.body as { hits?: { hits?: { _id: string; _source: { entity: string } }[] } })?.hits?.hits ?? []).map((h) => ({ cik: Number(h._id), title: h._source.entity }));
      const same = ents.find((e) => norm(e.title) === k0);
      if (same && same.cik) return { cik: same.cik, ticker: '', title: same.title };
    }
    return null;
  }

  async secFilings(q: { entity?: unknown; period?: unknown }): Promise<Result> {
    const askedEntity = str(q.entity);
    if (!askedEntity || askedEntity.length > 120) return err(400, 'entity is required: a company, product or concern');
    const formRule = FORM_WORDS.find(([re]) => re.test(askedEntity));
    const stripped = formRule ? askedEntity.replace(formRule[0], ' ').replace(/\b(sec|filings?|forms?|reports?)\b/gi, ' ').replace(/[’']s\b/g, '').replace(/\s+/g, ' ').trim() : askedEntity.replace(/\s+(sec\s+)?filings?$/i, '').trim();
    const entity = stripped || askedEntity;
    const forms = formRule?.[1] ?? null;
    // A period this miner cannot read is answered for the last 12 months, and the answer says so, rather than refused.
    const asked = str(q.period);
    // A bare date ("2026-09-30") is a period of report, as EDGAR labels a 10-Q or 10-K: filings about that period, else the quarter ending on it.
    const reportDay = asked ? /^(\d{4}-\d{2}-\d{2})$/.exec(isoDates(asked).trim())?.[1] ?? null : null;
    const parsed = reportDay ? parsePeriod(`quarter ending ${reportDay}`, this.now()) : asked ? parsePeriod(asked, this.now()) : null;
    const per = parsed ?? parsePeriod('last 12 months', this.now())!;
    const note = asked && !parsed ? ` The period "${asked}" was not understood, so the last 12 months were used.` : '';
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
      const all = rec.form
        .map((form, i) => ({ form, date: rec.filingDate![i]!, report: rec.reportDate?.[i] ?? '', acc: rec.accessionNumber![i]!, doc: rec.primaryDocument![i]!, desc: rec.primaryDocDescription?.[i] ?? '' }))
        .filter((x) => !forms || forms.includes(x.form));
      const byReport = reportDay ? all.filter((x) => x.report === reportDay) : [];
      const rows = byReport.length ? byReport : all.filter((x) => x.date >= per.from && x.date <= per.to);
      const oldest = rec.filingDate![rec.filingDate!.length - 1]!;
      const covered = oldest <= per.from;
      const titles = rows.map((x) => `${/^\d/.test(x.form) ? `Form ${x.form}` : x.form}${x.desc && x.desc !== x.form ? ` (${x.desc})` : ''}, filed ${x.date}`);
      const urls = rows.map((x) => `https://www.sec.gov/Archives/edgar/data/${co!.cik}/${x.acc.replace(/-/g, '')}/${x.doc}`);
      const byForm = Object.entries(rows.reduce<Record<string, number>>((a, x) => ((a[x.form] = (a[x.form] ?? 0) + 1), a), {})).sort((a, b) => b[1] - a[1]).slice(0, 5).map(([f, n]) => `${n} ${/^\d/.test(f) ? `Form ${f}` : f}`).join(', ');
      return {
        status: 200,
        body: {
          entity: co.title, cik: co.cik, ticker: co.ticker, period: byReport.length ? `period of report ${reportDay}` : per.label, filing_count: rows.length, filings: titles.slice(0, 25), urls: urls.slice(0, 25), by_form: byForm, as_of: this.asOf(),
          answer: `${co.title} (CIK ${co.cik}) made ${rows.length} ${forms ? `${forms[0]} ` : ''}SEC filing${rows.length === 1 ? '' : 's'} ${byReport.length ? `for the period of report ${reportDay}` : `from ${per.from} to ${per.to}`}${byForm ? `: ${byForm}` : ''}${rows[0] ? `; the newest is ${titles[0]}` : ''}.`,
          confidence: note ? 0.6 : covered ? 1 : 0.8,
          explanation: `SEC EDGAR filings index for CIK ${co.cik}, ${forms ? `forms ${forms.join(', ')}` : 'every form type'}, ${byReport.length ? `whose period of report is ${reportDay}` : 'by filing date'}.${covered ? '' : ` EDGAR's recent list only reaches back to ${oldest}, so earlier filings are not counted.`}${note}`,
          source: `https://www.sec.gov/cgi-bin/browse-edgar?action=getcompany&CIK=${co.cik}`,
        },
      };
    }
    // Not a listed company name: a product or concern, searched across the full text of filings.
    // EDGAR full-text search sometimes refuses a first request from a cloud host and serves the next one; try three times.
    let r: { status: number; body: unknown } | null = null;
    for (let i = 0; i < 3 && !(r?.status === 200 && (r.body as { hits?: unknown })?.hits); i++) {
      if (i) await new Promise((ok) => setTimeout(ok, 800 * i));
      r = await this.get(`${SEC_FTS}?q=${encodeURIComponent(`"${entity}"`)}&dateRange=custom&startdt=${per.from}&enddt=${per.to}`, { 'user-agent': SEC_UA }).catch(() => null);
    }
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
        confidence: note ? 0.6 : 0.85,
        explanation: `"${entity}" is not an SEC-registered company name or ticker, so this counts filings whose full text mentions it (SEC EDGAR full-text search, exact phrase, all forms).${note}`,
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
    if (!chain) return err(400, `Chain "${q.chain}" is not one this miner knows`);
    // Holder counts need a token indexer. Ethplorer serves Ethereum without a key; the free indexers for other chains block servers.
    if (chain.id !== 'ethereum') return err(422, `Holder counts are only served for Ethereum tokens; ${chain.name} has no keyless holder index this miner can reach`);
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
    if (holders === null) return err(503, `Ethplorer has no holder count for ${address} right now`);
    return {
      status: 200,
      body: {
        token: address, chain: chain.name, holders_count: holders, token_symbol: symbol, token_name: name, as_of: this.asOf(),
        answer: `${name || symbol || address} (${symbol}) on ${chain.name}, contract ${address}, is held by ${holders.toLocaleString('en-US')} distinct addresses.`,
        confidence: 0.95,
        explanation: `Holder count from Ethplorer's token index (addresses with a non-zero balance) for ${address} on ${chain.name}.`,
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
