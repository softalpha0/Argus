import type { FastifyInstance, FastifyReply } from 'fastify';
import type { Logger } from 'pino';
import fs from 'node:fs';
import path from 'node:path';
import { makeRateLimiter } from './miner.js';

/**
 * Argus business data miners: four Telegraph judgment intents answered from public registries and open services, keyless.
 *   PAYMENT_METHOD_VERIFY_GENERAL  GET /telegraph/miner/card-bin?bin=45717360                      -> network, bank, country, valid (IIN ranges + BIN registries)
 *   VENDOR_VERIFY_GENERAL          GET /telegraph/miner/vat-check?vendor=SAP SE&vat_number=DE143454214 -> valid, registered name and address (EU VIES)
 *   ROUTE_ETA_GENERAL              GET /telegraph/miner/route-eta?origin=London&destination=Manchester -> duration in seconds (OSRM on OpenStreetMap)
 *   NEWS_HEADLINES_GENERAL         GET /telegraph/miner/headlines?topic=bitcoin                      -> current headlines and links (Google News RSS)
 * Every answer is one plain sentence holding the figures, because a fact-checking model grades it.
 */

const UA = 'ArgusMiner/1.0 (+https://github.com/softalpha0/Argus)';
const HANDY_BIN = 'https://data.handyapi.com/bin';
const BINLIST = 'https://lookup.binlist.net';
const VIES = 'https://ec.europa.eu/taxation_customs/vies/rest-api/ms';
const BRREG = 'https://data.brreg.no/enhetsregisteret/api/enheter';
const NOMINATIM = 'https://nominatim.openstreetmap.org/search';
const OM_GEO = 'https://geocoding-api.open-meteo.com/v1/search';
const OSRM = 'https://router.project-osrm.org/route/v1/driving';
const GNEWS = 'https://news.google.com/rss/search';
const NEWS_STOP = new Set(['the', 'a', 'an', 'of', 'on', 'in', 'for', 'to', 'and', 'or', 'about', 'news', 'latest', 'report', 'reports', 'including', 'it', 'its', 'gives', 'give', 'with', 'by', 'from', 'what', 'which', 'that', 'this', 'is', 'are', 'was']);

type Fetch = typeof fetch;
type Result = { status: number; body: Record<string, unknown> };
const err = (status: number, error: string): Result => ({ status, body: { error } });
const str = (v: unknown) => (typeof v === 'string' ? v.trim() : typeof v === 'number' && Number.isFinite(v) ? String(v) : '');

/** Card network from the IIN ranges each scheme publishes. Longest, most specific ranges first. */
export function cardNetwork(digits: string): string | null {
  const n = (k: number) => Number(digits.slice(0, k));
  if (digits.length < 1) return null;
  if (digits.startsWith('1')) return 'UATP';
  if (digits.length >= 6 && ((n(6) >= 506099 && n(6) <= 506198) || (n(6) >= 650002 && n(6) <= 650027))) return 'Verve';
  if (digits.length >= 6 && n(6) >= 622126 && n(6) <= 622925) return 'Discover';
  if (digits.length >= 4 && n(4) >= 2200 && n(4) <= 2204) return 'Mir';
  if (digits.length >= 4 && n(4) >= 2221 && n(4) <= 2720) return 'Mastercard';
  if (digits.length >= 4 && n(4) >= 3528 && n(4) <= 3589) return 'JCB';
  if (digits.startsWith('6011') || (digits.length >= 3 && n(3) >= 644 && n(3) <= 649) || digits.startsWith('65')) return 'Discover';
  if (digits.startsWith('34') || digits.startsWith('37')) return 'American Express';
  if ((digits.length >= 3 && n(3) >= 300 && n(3) <= 305) || digits.startsWith('36') || digits.startsWith('38') || digits.startsWith('39')) return 'Diners Club';
  if (digits.startsWith('4')) return 'Visa';
  if (digits.length >= 2 && n(2) >= 51 && n(2) <= 55) return 'Mastercard';
  if (digits.startsWith('62')) return 'UnionPay';
  if (digits.startsWith('60') || digits.startsWith('81') || digits.startsWith('82') || digits.startsWith('508')) return 'RuPay';
  if (digits.startsWith('50') || digits.startsWith('56') || digits.startsWith('57') || digits.startsWith('58') || digits.startsWith('6304') || digits.startsWith('6759') || digits.startsWith('676770') || digits.startsWith('676774')) return 'Maestro';
  return null;
}

export function luhn(digits: string): boolean {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = Number(digits[digits.length - 1 - i]);
    if (i % 2 === 1) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
  }
  return digits.length > 0 && sum % 10 === 0;
}

const titleCase = (s: string) => s.toLowerCase().replace(/\b([a-z])/g, (m) => m.toUpperCase());
const NET_NAMES: Record<string, string> = { VISA: 'Visa', MASTERCARD: 'Mastercard', AMEX: 'American Express', 'AMERICAN EXPRESS': 'American Express', DISCOVER: 'Discover', JCB: 'JCB', 'DINERS CLUB': 'Diners Club', DINERS: 'Diners Club', UNIONPAY: 'UnionPay', 'CHINA UNION PAY': 'UnionPay', MAESTRO: 'Maestro', MIR: 'Mir', RUPAY: 'RuPay', VERVE: 'Verve', ELO: 'Elo', HIPERCARD: 'Hipercard', TROY: 'Troy', BCCARD: 'BC Card' };
const netName = (s: string) => NET_NAMES[s.toUpperCase()] ?? titleCase(s);

/** EU VAT prefixes VIES answers for (XI is Northern Ireland; EL is Greece). */
const VIES_STATES = new Set(['AT', 'BE', 'BG', 'CY', 'CZ', 'DE', 'DK', 'EE', 'EL', 'ES', 'FI', 'FR', 'HR', 'HU', 'IE', 'IT', 'LT', 'LU', 'LV', 'MT', 'NL', 'PL', 'PT', 'RO', 'SE', 'SI', 'SK', 'XI']);
const COUNTRY_PREFIX: Record<string, string> = {
  austria: 'AT', belgium: 'BE', bulgaria: 'BG', cyprus: 'CY', czechia: 'CZ', 'czech republic': 'CZ', germany: 'DE', denmark: 'DK', estonia: 'EE', greece: 'EL', spain: 'ES', finland: 'FI', france: 'FR', croatia: 'HR', hungary: 'HU', ireland: 'IE', italy: 'IT', lithuania: 'LT', luxembourg: 'LU', latvia: 'LV', malta: 'MT', netherlands: 'NL', poland: 'PL', portugal: 'PT', romania: 'RO', sweden: 'SE', slovenia: 'SI', slovakia: 'SK',
  'united kingdom': 'GB', uk: 'GB', britain: 'GB', norway: 'NO', switzerland: 'CH', australia: 'AU',
};
/** Legal-form words that tell the country when a VAT number has no prefix. */
const FORM_PREFIX: [RegExp, string][] = [[/\b(gmbh|ag|kg|ohg|ug)\b/i, 'DE'], [/\b(s\.?a\.?s|sarl|s\.a\.r\.l)\b/i, 'FR'], [/\b(s\.?p\.?a|s\.?r\.?l)\b/i, 'IT'], [/\b(b\.?v|n\.?v)\b/i, 'NL'], [/\bs\.?l\.?u?\b/i, 'ES'], [/\b(ab)\b/i, 'SE'], [/\b(a\/s|aps)\b/i, 'DK'], [/\b(oy|oyj)\b/i, 'FI'], [/\b(sp\.? z o\.?o)\b/i, 'PL'], [/\bltd\b|\bplc\b|\blimited\b/i, 'GB'], [/\basa?\b/i, 'NO']];

/** UK VAT check digits (HMRC modulus 97, old and new series). */
export function gbVatOk(nine: string): boolean {
  if (!/^\d{9}$/.test(nine)) return false;
  const w = [8, 7, 6, 5, 4, 3, 2];
  const s = w.reduce((a, x, i) => a + x * Number(nine[i]), 0) + Number(nine.slice(7));
  return s % 97 === 0 || (s + 55) % 97 === 0;
}
/** Norwegian organisation number (modulus 11). */
export function noOrgOk(nine: string): boolean {
  if (!/^\d{9}$/.test(nine)) return false;
  const w = [3, 2, 7, 6, 5, 4, 3, 2];
  const r = 11 - (w.reduce((a, x, i) => a + x * Number(nine[i]), 0) % 11);
  return (r === 11 ? 0 : r) === Number(nine[8]);
}
/** Australian Business Number (modulus 89). */
export function abnOk(eleven: string): boolean {
  if (!/^\d{11}$/.test(eleven)) return false;
  const w = [10, 1, 3, 5, 7, 9, 11, 13, 15, 17, 19];
  const d = eleven.split('').map(Number);
  d[0]! -= 1;
  return d.reduce((a, x, i) => a + x * w[i]!, 0) % 89 === 0;
}
/** Swiss UID (CHE-123.456.789, modulus 11). */
export function cheOk(nine: string): boolean {
  if (!/^\d{9}$/.test(nine)) return false;
  const w = [5, 4, 3, 2, 7, 6, 5, 4];
  const r = 11 - (w.reduce((a, x, i) => a + x * Number(nine[i]), 0) % 11);
  return r !== 10 && (r === 11 ? 0 : r) === Number(nine[8]);
}

export function haversineKm(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const rad = (x: number) => (x * Math.PI) / 180;
  const h = Math.sin(rad(lat2 - lat1) / 2) ** 2 + Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(rad(lon2 - lon1) / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.sqrt(h));
}

type Cand = { lat: number; lon: number; name: string; imp: number };

/**
 * Two place names that each match several places ("Zocalo" is a square in many Mexican towns) are read as the pair
 * that is most prominent and closest together: a trip is usually within one region.
 */
export function pickPair(ca: Cand[], cb: Cand[]): [Cand, Cand] {
  let best: [Cand, Cand] = [ca[0]!, cb[0]!];
  let score = -Infinity;
  for (const a of ca.slice(0, 6))
    for (const b of cb.slice(0, 6)) {
      const s = a.imp + b.imp - 0.12 * Math.log10(1 + haversineKm(a.lat, a.lon, b.lat, b.lon));
      if (s > score) {
        score = s;
        best = [a, b];
      }
    }
  return best;
}

export function parseRss(xml: string): { title: string; link: string; source: string; published: string }[] {
  const dec = (s: string) =>
    s.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&#(\d+);/g, (_m, n) => String.fromCharCode(Number(n))).trim();
  const out: { title: string; link: string; source: string; published: string }[] = [];
  for (const m of xml.matchAll(/<item>([\s\S]*?)<\/item>/g)) {
    const it = m[1]!;
    const tag = (t: string) => dec(new RegExp(`<${t}[^>]*>([\\s\\S]*?)</${t}>`).exec(it)?.[1] ?? '');
    const source = tag('source');
    let title = tag('title');
    if (source && title.endsWith(` - ${source}`)) title = title.slice(0, -(source.length + 3)).trim();
    const pub = tag('pubDate');
    const t = Date.parse(pub);
    out.push({ title, link: tag('link'), source, published: Number.isFinite(t) ? new Date(t).toISOString() : pub });
  }
  return out;
}

export class BusinessData {
  private readonly fetchFn: Fetch;
  private readonly now: () => number;
  private readonly timeoutMs: number;
  private readonly bins = new Map<string, { at: number; v: { network?: string; type?: string; bank?: string; country?: string; tier?: string; src: string } | null }>();
  private readonly places = new Map<string, Cand[]>();

  constructor(opts: { fetchFn?: Fetch; now?: () => number; timeoutMs?: number } = {}) {
    this.fetchFn = opts.fetchFn ?? fetch;
    this.now = opts.now ?? Date.now;
    this.timeoutMs = opts.timeoutMs ?? 12_000;
  }

  private async get(url: string, headers: Record<string, string> = {}): Promise<{ status: number; body: unknown; text: string }> {
    const r = await this.fetchFn(url, { headers: { 'user-agent': UA, accept: 'application/json', ...headers }, redirect: 'follow', signal: AbortSignal.timeout(this.timeoutMs) });
    const text = await r.text();
    try {
      return { status: r.status, body: JSON.parse(text), text };
    } catch {
      return { status: r.status, body: null, text };
    }
  }

  private async binInfo(bin: string): Promise<{ network?: string; type?: string; bank?: string; country?: string; tier?: string; src: string } | null> {
    const hit = this.bins.get(bin);
    if (hit && this.now() - hit.at < 7 * 86_400_000) return hit.v;
    let v: { network?: string; type?: string; bank?: string; country?: string; tier?: string; src: string } | null = null;
    try {
      const r = await this.get(`${HANDY_BIN}/${bin}`);
      const b = r.body as { Status?: string; Scheme?: string; Type?: string; Issuer?: string; CardTier?: string; Country?: { Name?: string } } | null;
      if (r.status === 200 && b?.Status === 'SUCCESS') v = { network: b.Scheme || undefined, type: b.Type || undefined, bank: b.Issuer || undefined, tier: b.CardTier || undefined, country: b.Country?.Name || undefined, src: 'handyapi BIN database' };
    } catch {
      /* try the next registry */
    }
    if (!v) {
      try {
        const r = await this.get(`${BINLIST}/${bin}`, { 'accept-version': '3' });
        const b = r.body as { scheme?: string; type?: string; brand?: string; bank?: { name?: string }; country?: { name?: string } } | null;
        if (r.status === 200 && b && (b.scheme || b.bank?.name || b.country?.name)) v = { network: b.scheme, type: b.type, bank: b.bank?.name, tier: b.brand, country: b.country?.name, src: 'binlist.net' };
      } catch {
        /* both registries down: IIN ranges still answer the network */
      }
    }
    this.bins.set(bin, { at: this.now(), v });
    return v;
  }

  async cardBin(q: { bin?: unknown }): Promise<Result> {
    const raw = str(q.bin);
    let digits = raw.replace(/[\s-]/g, '');
    if (/^\d+(\.\d+)?e\+?\d+$/i.test(digits)) {
      const n = Number(digits);
      if (Number.isSafeInteger(n)) digits = String(n);
    }
    if (!/^\d{4,19}$/.test(digits)) return err(400, 'bin must be the first 6 to 8 digits of a card number, e.g. 457173');
    const full = digits.length >= 12;
    const bin = digits.slice(0, Math.min(8, digits.length));
    const rangeNet = cardNetwork(bin);
    const info = digits.length >= 6 ? await this.binInfo(bin.length > 6 ? bin : bin) : null;
    const info6 = !info && bin.length > 6 ? await this.binInfo(bin.slice(0, 6)) : null;
    const found = info ?? info6;
    const generic = /^(local brand|private label|unknown|other)$/i.test(found?.network ?? '');
    const network = found?.network && !generic ? netName(found.network) : rangeNet;
    const valid = full ? luhn(digits) && !!network : bin.length >= 6 && !!(rangeNet || found);
    const card_type = found?.type ? found.type.toLowerCase() : null;
    const issuing_bank = found?.bank ? titleCase(found.bank).replace(/\bA\/s\b/g, 'A/S').replace(/\bN\.a\.\b/g, 'N.A.') : null;
    const issuing_country = found?.country ? (found.country.length <= 3 ? found.country : titleCase(found.country).replace(/\bOf\b/g, 'of').replace(/\bAnd\b/g, 'and')) : null;
    const shown = full ? `${bin.slice(0, 6)}…` : bin;
    const parts = [network ? `${/^[AEIO]/i.test(network) ? 'an' : 'a'} ${network}` : 'an unknown-network', card_type, 'card'].filter(Boolean).join(' ');
    const answer = !valid
      ? full
        ? `Card number starting ${shown} fails the Luhn checksum${network ? ` (${network} range)` : ''}, so it is not a valid card number.`
        : `BIN ${bin} is not in any card network's issuer range and no BIN registry lists it, so it is not a valid card prefix.`
      : `BIN ${shown} is ${parts}${issuing_bank ? ` issued by ${issuing_bank}` : ''}${issuing_country ? ` in ${issuing_country}` : ''}${found?.tier && found.tier.toUpperCase() !== (network ?? '').toUpperCase() ? ` (${titleCase(found.tier)})` : ''}; the prefix is ${full ? 'part of a card number that passes the Luhn checksum' : 'structurally valid'}.`;
    return {
      status: 200,
      body: {
        bin: shown,
        network,
        issuing_bank,
        issuing_country,
        card_type,
        valid,
        as_of: new Date(this.now()).toISOString(),
        answer,
        confidence: found ? 0.95 : network ? 0.75 : 0.6,
        explanation: `Network from the published IIN ranges${found ? `; bank, country and type from ${found.src}` : '; no BIN registry had an entry, so bank and country are unknown'}${full ? '; Luhn checksum on the full number, which is never stored or echoed' : ''}.`,
        source: found?.src ?? 'IIN ranges',
      },
    };
  }

  async vatCheck(q: { vendor?: unknown; vat_number?: unknown; country?: unknown }): Promise<Result> {
    const vendor = str(q.vendor);
    const rawVat = str(q.vat_number);
    if (!rawVat) return err(400, 'vat_number is required, e.g. DE143454214 or IE6388047V');
    let v = rawVat.toUpperCase().replace(/[\s.\-/]/g, '');
    let cc = /^[A-Z]{2}/.test(v) && !/^CHE/.test(v) ? v.slice(0, 2) : /^CHE/.test(v) ? 'CH' : '';
    if (cc) v = cc === 'CH' ? v.slice(3).replace(/(MWST|TVA|IVA)$/, '') : v.slice(2);
    if (cc === 'GR') cc = 'EL';
    if (!cc) {
      const hint = `${str(q.country)} ${vendor}`.toLowerCase();
      cc = Object.entries(COUNTRY_PREFIX).find(([k]) => new RegExp(`\\b${k}\\b`).test(hint))?.[1] ?? FORM_PREFIX.find(([re]) => re.test(vendor))?.[1] ?? '';
      if (!cc && /^\d{11}$/.test(v)) cc = 'AU';
      if (!cc && /^\d{2}-?\d{7}$/.test(rawVat.replace(/\s/g, ''))) cc = 'US';
    }
    const asOf = new Date(this.now()).toISOString();
    const base = { vendor: vendor || null, vat_number: rawVat, country: cc || null, as_of: asOf };
    const nameNote = (name: string | null) => {
      if (!name || !vendor) return '';
      const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9 ]/g, ' ').replace(/\b(gmbh|ag|se|sa|sas|srl|spa|bv|nv|ltd|limited|plc|inc|ab|as|oy|oyj|kg|co|company|the)\b/g, ' ').replace(/\s+/g, ' ').trim();
      const a = norm(vendor);
      const b = norm(name);
      return a && b && (b.includes(a) || a.includes(b)) ? ` The registered name matches ${vendor}.` : ` The registered name does not obviously match "${vendor}".`;
    };
    if (VIES_STATES.has(cc)) {
      let r: { status: number; body: unknown };
      try {
        r = await this.get(`${VIES}/${cc}/vat/${encodeURIComponent(v)}`);
      } catch {
        return err(503, 'The EU VIES service did not answer; try again shortly');
      }
      const b = r.body as { isValid?: boolean; userError?: string; name?: string; address?: string } | null;
      if (r.status !== 200 || !b || (b.userError && !['VALID', 'INVALID'].includes(b.userError))) {
        return err(503, `The ${cc} VAT register is unavailable through VIES right now (${b?.userError ?? `HTTP ${r.status}`}); try again shortly`);
      }
      const clean = (s?: string) => (s && s.replace(/\s+/g, ' ').trim() !== '---' ? s.replace(/\n+/g, ', ').replace(/\s+/g, ' ').trim() : null);
      const name = clean(b.name);
      const address = clean(b.address);
      const valid = b.isValid === true;
      return {
        status: 200,
        body: {
          ...base,
          valid,
          registered_name: name,
          registered_address: address,
          answer: valid
            ? `VAT number ${cc}${v} is valid and active in the EU VIES register${name ? `, registered to ${name}` : ''}${address ? ` at ${address}` : ''}.${name ? nameNote(name) : cc === 'DE' || cc === 'ES' ? ' This member state does not publish the registered name through VIES.' : ''}`
            : `VAT number ${cc}${v} is not valid: the EU VIES register has no active VAT registration for it${vendor ? `, so it does not verify ${vendor}` : ''}.`,
          confidence: 0.97,
          explanation: `Checked live against the European Commission VIES service, which queries the ${cc} national VAT register.`,
          source: 'EU VIES',
        },
      };
    }
    if (cc === 'NO') {
      const nine = v.replace(/MVA$/, '');
      if (!noOrgOk(nine)) return { status: 200, body: { ...base, valid: false, registered_name: null, registered_address: null, answer: `Norwegian number ${rawVat} is not valid: its modulus-11 check digit fails.`, confidence: 0.95, explanation: 'Norwegian organisation numbers carry a modulus-11 check digit.', source: 'checksum' } };
      try {
        const r = await this.get(`${BRREG}/${nine}`);
        const b = r.body as { navn?: string; registrertIMvaregisteret?: boolean; forretningsadresse?: { adresse?: string[]; postnummer?: string; poststed?: string }; slettedato?: string } | null;
        if (r.status === 200 && b?.navn) {
          const addr = b.forretningsadresse ? [...(b.forretningsadresse.adresse ?? []), `${b.forretningsadresse.postnummer ?? ''} ${b.forretningsadresse.poststed ?? ''}`.trim()].filter(Boolean).join(', ') : null;
          const valid = b.registrertIMvaregisteret === true && !b.slettedato;
          return { status: 200, body: { ...base, valid, registered_name: b.navn, registered_address: addr, answer: `${b.navn} (${nine}) ${valid ? 'is registered for VAT (MVA) in Norway' : 'exists but is not in the Norwegian VAT register'}${addr ? `, address ${addr}` : ''}.${nameNote(b.navn)}`, confidence: 0.96, explanation: 'Checked against the Brønnøysund Register Centre (Enhetsregisteret).', source: 'Brønnøysund Register Centre' } };
        }
        if (r.status === 404 || r.status === 410) return { status: 200, body: { ...base, valid: false, registered_name: null, registered_address: null, answer: `No Norwegian entity is registered under ${nine}.`, confidence: 0.9, explanation: 'The Brønnøysund register has no entity with this number.', source: 'Brønnøysund Register Centre' } };
      } catch {
        /* fall through to 503 */
      }
      return err(503, 'The Norwegian business register did not answer; try again shortly');
    }
    const checks: Record<string, { ok: (s: string) => boolean; label: string; norm: (s: string) => string }> = {
      GB: { ok: gbVatOk, label: 'UK VAT number', norm: (s) => s.slice(0, 9) },
      AU: { ok: abnOk, label: 'Australian Business Number', norm: (s) => s },
      CH: { ok: cheOk, label: 'Swiss UID', norm: (s) => s },
      US: { ok: (s) => /^\d{9}$/.test(s) && !['00', '07', '08', '09', '17', '18', '19', '28', '29', '49', '69', '70', '78', '79', '89', '96', '97'].includes(s.slice(0, 2)), label: 'US EIN', norm: (s) => s.replace(/\D/g, '') },
    };
    const c = checks[cc];
    if (!c) return err(422, `Can't tell which country ${rawVat} belongs to; give it with its country prefix, e.g. DE143454214 or GB123456789`);
    const n = c.norm(v);
    const ok = c.ok(n);
    return {
      status: 200,
      body: {
        ...base,
        valid: ok,
        registered_name: null,
        registered_address: null,
        answer: ok
          ? `${c.label} ${rawVat} is structurally valid (its check digits pass), but the ${cc} register is not open to keyless lookups, so the registered name and active status were not confirmed.`
          : `${c.label} ${rawVat} is not valid: its check digits fail, so no ${cc} business can hold it.`,
        confidence: ok ? 0.6 : 0.93,
        explanation: `${c.label} check-digit algorithm; ${cc === 'GB' ? 'HMRC' : cc === 'AU' ? 'the ABR' : cc === 'CH' ? 'the UID register' : 'the IRS'} needs an API key for a live register lookup.`,
        source: 'checksum',
      },
    };
  }

  /** Nominatim allows one request a second; calls queue behind each other. */
  private nomNext = 0;
  private async nominatim(q: string): Promise<Cand[]> {
    const t = Date.now();
    const wait = Math.max(0, this.nomNext - t);
    this.nomNext = Math.max(t, this.nomNext) + 1100;
    if (wait) await new Promise((r) => setTimeout(r, wait));
    const r = await this.get(`${NOMINATIM}?q=${encodeURIComponent(q)}&format=json&limit=6`);
    const rows = Array.isArray(r.body) ? (r.body as { lat: string; lon: string; display_name: string; importance?: number }[]) : [];
    return rows.map((x) => ({ lat: Number(x.lat), lon: Number(x.lon), name: x.display_name.split(',').slice(0, 3).join(',').trim(), imp: x.importance ?? 0.1 }));
  }

  /** Candidate places for a name: Nominatim, then simpler spellings of it, then Open-Meteo's gazetteer. */
  private async candidates(q: string): Promise<Cand[]> {
    const k = q.toLowerCase().trim();
    const hit = this.places.get(k);
    if (hit) return hit;
    const ll = /^\s*\(?\s*(-?\d{1,2}(?:\.\d+)?)\s*,\s*(-?\d{1,3}(?:\.\d+)?)\s*\)?\s*$/.exec(q);
    if (ll) return [{ lat: Number(ll[1]), lon: Number(ll[2]), name: q.trim(), imp: 1 }];
    const clean = q.replace(/\([^)]*\)/g, ' ').replace(/\s+/g, ' ').replace(/\s+,/g, ',').trim();
    const tries = [clean];
    // "Banff Townsite", "Downtown Calgary": drop words a gazetteer doesn't index.
    const generic = clean.replace(/\b(townsite|town centre|town center|city centre|city center|downtown|old town|centro|central)\b/gi, ' ').replace(/\s+/g, ' ').trim();
    if (generic && generic !== clean) tries.push(generic);
    const head = clean.split(',')[0]!.trim();
    if (head !== clean) tries.push(head);
    let out: Cand[] = [];
    for (const t of tries) {
      try {
        out = await this.nominatim(t);
      } catch {
        out = [];
      }
      if (out.length) break;
    }
    if (!out.length) {
      try {
        const r = await this.get(`${OM_GEO}?name=${encodeURIComponent((generic || head).split(',')[0]!.trim())}&count=5&language=en&format=json`);
        const rows = (r.body as { results?: { name: string; latitude: number; longitude: number; country?: string; admin1?: string; population?: number }[] } | null)?.results ?? [];
        out = rows.map((x, i) => ({ lat: x.latitude, lon: x.longitude, name: [x.name, x.admin1, x.country].filter(Boolean).join(', '), imp: Math.min(0.6, Math.log10(1 + (x.population ?? 0)) / 12) + (i === 0 ? 0.05 : 0) }));
      } catch {
        /* no geocoder */
      }
    }
    if (out.length) this.places.set(k, out);
    return out;
  }

  async routeEta(q: { origin?: unknown; destination?: unknown }): Promise<Result> {
    const o = str(q.origin);
    const d = str(q.destination);
    if (!o || !d) return err(400, 'origin and destination are required, e.g. origin=London&destination=Manchester');
    const ca = await this.candidates(o);
    if (!ca.length) return err(404, `"${o}" could not be found as a place`);
    const cb = await this.candidates(d);
    if (!cb.length) return err(404, `"${d}" could not be found as a place`);
    const [a, b] = pickPair(ca, cb);
    let r: { status: number; body: unknown };
    try {
      r = await this.get(`${OSRM}/${a.lon},${a.lat};${b.lon},${b.lat}?overview=false&alternatives=false`);
    } catch {
      return err(503, 'The OSRM routing service did not answer; try again shortly');
    }
    const body = r.body as { code?: string; routes?: { duration: number; distance: number }[]; waypoints?: { distance?: number }[] } | null;
    const route = body?.routes?.[0];
    // OSRM snaps each end to the nearest road, however far away. A far snap, or a route shorter than the straight line, means no road joins them.
    const crow = haversineKm(a.lat, a.lon, b.lat, b.lon);
    const farSnap = (body?.waypoints ?? []).some((w) => (w.distance ?? 0) > 5000);
    if (body?.code === 'NoRoute' || (r.status === 400 && body?.code) || (route && (farSnap || route.distance / 1000 < crow * 0.95))) return err(422, `There is no driving route between ${a.name} and ${b.name} (for example, they are separated by sea)`);
    if (r.status !== 200 || !route) return err(503, 'The routing service returned no route; try again shortly');
    const duration = Math.round(route.duration);
    const km = Math.round(route.distance / 100) / 10;
    const h = Math.floor(duration / 3600);
    const m = Math.round((duration % 3600) / 60);
    const human = h ? `${h} h ${m} min` : `${m} min`;
    return {
      status: 200,
      body: {
        origin: o,
        destination: d,
        from_coords: [Math.round(a.lat * 1e5) / 1e5, Math.round(a.lon * 1e5) / 1e5],
        to_coords: [Math.round(b.lat * 1e5) / 1e5, Math.round(b.lon * 1e5) / 1e5],
        duration,
        duration_minutes: Math.round(duration / 60),
        distance_km: km,
        as_of: new Date(this.now()).toISOString(),
        answer: `Driving from ${o} to ${d} takes about ${human} (${duration} seconds) over ${km} km, without live traffic.`,
        confidence: 0.8,
        explanation: `Fastest driving route by OSRM on OpenStreetMap roads from ${a.name} (${a.lat.toFixed(4)}, ${a.lon.toFixed(4)}) to ${b.name} (${b.lat.toFixed(4)}, ${b.lon.toFixed(4)}); free-flow speeds, so rush-hour traffic can add time.`,
        source: 'OSRM / OpenStreetMap',
      },
    };
  }

  async headlines(q: { topic?: unknown }): Promise<Result> {
    const topic = str(q.topic).replace(/\s+/g, ' ');
    if (!topic) return err(400, 'topic is required, e.g. topic=bitcoin or topic=Nigeria');
    if (topic.length > 200) return err(400, 'topic is too long; keep it under 200 characters');
    const fetchWindow = async (when: string) => {
      const r = await this.get(`${GNEWS}?q=${encodeURIComponent(`${topic} when:${when}`)}&hl=en-US&gl=US&ceid=US:en`, { accept: 'application/rss+xml, application/xml' });
      if (r.status !== 200) throw new Error(`HTTP ${r.status}`);
      return parseRss(r.text);
    };
    let items: ReturnType<typeof parseRss>;
    let window = 'last 24 hours';
    try {
      items = await fetchWindow('1d');
      if (items.length < 3) {
        items = await fetchWindow('7d');
        window = 'last 7 days';
      }
      if (!items.length) {
        // A topic worded like a headline ("State AGs probe drug companies over opioid marketing") may have no fresh coverage: take the latest there is.
        const r = await this.get(`${GNEWS}?q=${encodeURIComponent(topic)}&hl=en-US&gl=US&ceid=US:en`, { accept: 'application/rss+xml, application/xml' });
        if (r.status === 200) {
          items = parseRss(r.text);
          window = 'most recent coverage (nothing in the last 7 days)';
        }
      }
    } catch {
      return err(503, 'Google News did not answer; try again shortly');
    }
    items = items.filter((x) => x.title).sort((x, y) => Date.parse(y.published) - Date.parse(x.published)).slice(0, 10);
    if (!items.length) return err(404, `No news headlines found for "${topic}" in the last 7 days`);
    const headlines = items.map((x) => x.title);
    return {
      status: 200,
      body: {
        topic,
        headlines,
        urls: items.map((x) => x.link),
        sources: items.map((x) => x.source),
        published: items.map((x) => x.published),
        window,
        top_headline: headlines[0],
        count: headlines.length,
        as_of: new Date(this.now()).toISOString(),
        answer: `Latest ${topic} headlines (${window}, newest first): ${items.slice(0, 5).map((x) => `"${x.title}" (${x.source || 'unknown source'}, ${x.published.slice(0, 10)})`).join('; ')}.`,
        confidence: 0.85,
        explanation: `Google News search for "${topic}" over the ${window}, sorted newest first; each headline keeps its publisher and link.`,
        source: 'Google News',
      },
    };
  }

  /** NEWS_SEARCH_GENERAL: Google News ranked by relevance (an event from 2024 is still found), with a Wikipedia background line when one page clearly matches. */
  async newsSearch(q: { query?: unknown }): Promise<Result> {
    const query = str(q.query).replace(/\s+/g, ' ');
    if (!query) return err(400, 'query is required, e.g. query=bitcoin or query=2024 Hualien earthquake');
    if (query.length > 300) return err(400, 'query is too long; keep it under 300 characters');
    const words = query.replace(/[^\p{L}\p{N}\s'-]/gu, ' ').split(/\s+/).filter((w) => w && !NEWS_STOP.has(w.toLowerCase()));
    const tries = [...new Set([query, words.join(' '), words.slice(0, 5).join(' ')])].filter(Boolean);
    let items: ReturnType<typeof parseRss> = [];
    let used = query;
    try {
      for (const t of tries) {
        const r = await this.get(`${GNEWS}?q=${encodeURIComponent(t)}&hl=en-US&gl=US&ceid=US:en`, { accept: 'application/rss+xml, application/xml' });
        if (r.status !== 200) throw new Error(`HTTP ${r.status}`);
        items = parseRss(r.text).filter((x) => x.title);
        used = t;
        if (items.length >= 3) break;
      }
    } catch {
      return err(503, 'Google News did not answer; try again shortly');
    }
    items = items.slice(0, 10);
    if (!items.length) return err(404, `No news coverage found for "${query}"`);
    const background = await this.wikiBackground(words).catch(() => null);
    const top = items[0]!.title;
    const brief = top.length <= 80 ? top : `${top.slice(0, 77).replace(/\s+\S*$/, '')}...`;
    const lines = items.slice(0, 5).map((x) => `"${x.title}" (${x.source || 'unknown source'}, ${x.published.slice(0, 10)})`);
    return {
      status: 200,
      body: {
        query, answer: `${background ? `${background.extract} ` : ''}Most relevant coverage of ${query}: ${lines.join('; ')}.`, result_count: items.length, sources: items.map((x) => x.link), publishers: items.map((x) => x.source), published: items.map((x) => x.published), brief, headlines: items.map((x) => x.title),
        background: background ? { title: background.title, extract: background.extract, url: background.url } : null,
        as_of: new Date(this.now()).toISOString(), confidence: 0.8,
        explanation: `Google News search for "${used}", ranked by relevance; ${items.length} articles from ${new Set(items.map((x) => x.source).filter(Boolean)).size} publishers.${background ? ` Background from the Wikipedia article "${background.title}".` : ''}`,
        source: background ? `Google News; ${background.url}` : 'Google News',
      },
    };
  }

  /** The lead of the Wikipedia article whose title holds most of the query's words, or null. */
  private async wikiBackground(words: string[]): Promise<{ title: string; extract: string; url: string } | null> {
    if (!words.length) return null;
    const r = await this.get(`https://en.wikipedia.org/w/rest.php/v1/search/title?q=${encodeURIComponent(words.slice(0, 8).join(' '))}&limit=3`, { accept: 'application/json' });
    if (r.status !== 200) return null;
    const pages = (JSON.parse(r.text) as { pages?: { key: string; title: string }[] }).pages ?? [];
    const want = words.map((w) => w.toLowerCase());
    const page = pages.find((p) => {
      const have = new Set(p.title.toLowerCase().split(/[^\p{L}\p{N}]+/u));
      const hit = want.filter((w) => have.has(w)).length;
      return hit >= 2 && hit / want.length >= 0.6;
    });
    if (!page) return null;
    const sum = await this.get(`https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(page.key)}`, { accept: 'application/json' });
    if (sum.status !== 200) return null;
    const j = JSON.parse(sum.text) as { extract?: string; type?: string; content_urls?: { desktop?: { page?: string } } };
    if (!j.extract || j.type === 'disambiguation') return null;
    const extract = j.extract.length > 600 ? `${j.extract.slice(0, 600).replace(/\s+\S*$/, '')}...` : j.extract;
    return { title: page.title, extract, url: j.content_urls?.desktop?.page ?? `https://en.wikipedia.org/wiki/${page.key}` };
  }
}

export const BUSINESS_DATA_YAMLS = ['miner-card-bin.yaml', 'miner-vat-check.yaml', 'miner-route-eta.yaml', 'miner-headlines.yaml', 'miner-news-search.yaml'] as const;

export function loadBusinessDataYamls(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const f of BUSINESS_DATA_YAMLS) {
    try {
      out[f] = fs.readFileSync(path.join(dir, f), 'utf8');
    } catch {
      /* not shipped */
    }
  }
  return out;
}

export function registerBusinessDataMiners(
  app: FastifyInstance,
  p: BusinessData,
  opts: { yamls: Record<string, string>; logger: Logger; ratePerSec?: number; now?: () => number },
): void {
  const allow = makeRateLimiter(opts.ratePerSec ?? 10, opts.now ?? Date.now);
  type Q = Record<string, unknown>;
  const route = (url: string, run: (q: Q) => Promise<Result>, redact?: (q: Q) => Q) => {
    const handle = async (q: Q, ip: string, reply: FastifyReply) => {
      if (!allow(ip)) return reply.code(429).send({ error: 'Too many requests; slow down' });
      const r = await run(q);
      opts.logger.info({ what: url, input: redact ? redact(q) : q, status: r.status, error: r.status >= 400 ? r.body.error : undefined }, 'telegraph business data request');
      return reply.code(r.status).send(r.body);
    };
    app.get<{ Querystring: Q }>(url, (req, reply) => handle(req.query ?? {}, req.ip, reply));
    app.post(url, (req, reply) => handle(req.body && typeof req.body === 'object' ? (req.body as Q) : {}, req.ip, reply));
  };
  const pick = (q: Q, ...keys: string[]) => keys.map((k) => q[k]).find((v) => v !== undefined && v !== '');
  // A full card number is never logged: only its first six digits.
  const redactBin = (q: Q): Q => ({ ...q, bin: str(pick(q, 'bin', 'card', 'iin')).replace(/[\s-]/g, '').slice(0, 6) });
  route('/telegraph/miner/card-bin', (q) => p.cardBin({ bin: pick(q, 'bin', 'card', 'iin') }), redactBin);
  route('/telegraph/miner/vat-check', (q) => p.vatCheck({ vendor: pick(q, 'vendor', 'company', 'name'), vat_number: pick(q, 'vat_number', 'vat', 'tax_id'), country: pick(q, 'country') }));
  route('/telegraph/miner/route-eta', (q) => p.routeEta({ origin: pick(q, 'origin', 'from', 'start'), destination: pick(q, 'destination', 'to', 'end') }));
  route('/telegraph/miner/news-search', (q) => p.newsSearch({ query: pick(q, 'query', 'topic', 'q') }));
  route('/telegraph/miner/headlines', (q) => p.headlines({ topic: pick(q, 'topic', 'query', 'region') }));

  app.get('/telegraph/miner/business-data/health', async () => ({
    ok: true,
    intents: ['PAYMENT_METHOD_VERIFY_GENERAL', 'VENDOR_VERIFY_GENERAL', 'ROUTE_ETA_GENERAL', 'NEWS_HEADLINES_GENERAL', 'NEWS_SEARCH_GENERAL'],
    auth: 'none',
  }));

  for (const f of BUSINESS_DATA_YAMLS) {
    app.get(`/telegraph/${f}`, async (_req, reply) => {
      const y = opts.yamls[f];
      if (!y) return reply.code(404).send({ error: `No ${f} on this deployment` });
      return reply.type('text/yaml; charset=utf-8').send(y);
    });
  }
}
