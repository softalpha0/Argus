/**
 * Telegraph miners for text. No AI model: a translation engine and a published word list.
 *
 *   LANGUAGE_TRANSLATION_GENERAL  GET /telegraph/miner/translate?text=...&target_language=French -> translation
 *       MyMemory (translated.net), with Google's public translate endpoint when MyMemory has no
 *       good match, the text is longer than MyMemory takes, or its free quota is used up.
 *   SENTIMENT_ANALYSIS_GENERAL    GET /telegraph/miner/sentiment?text=... -> sentiment, score
 *       The AFINN-165 word list (the `sentiment` package), with negation, and the clause after
 *       "but" weighted above the one before it, as VADER does.
 */
import type { FastifyInstance, FastifyReply } from 'fastify';
import type { Logger } from 'pino';
import fs from 'node:fs';
import path from 'node:path';
import Sentiment from 'sentiment';
import { makeRateLimiter } from './miner.js';

const UA = 'ArgusMiner/1.0 (+https://github.com/softalpha0/Argus)';
type Fetch = typeof fetch;
type Result = { status: number; body: Record<string, unknown> };
const err = (status: number, error: string): Result => ({ status, body: { error } });
const str = (v: unknown) => (typeof v === 'string' ? v.trim() : typeof v === 'number' && Number.isFinite(v) ? String(v) : '');

// ---------- translation ----------

const LANGS: [RegExp, string][] = [
  [/\b(simplified chinese|chinese \(simplified\)|mandarin|chinese|zh[-_]?cn|zh[-_]?hans|zh)\b/i, 'zh-CN'],
  [/\b(traditional chinese|chinese \(traditional\)|zh[-_]?tw|zh[-_]?hant|taiwanese)\b/i, 'zh-TW'],
  [/\b(brazilian portuguese|portuguese \(brazil\)|pt[-_]?br)\b/i, 'pt-BR'],
  [/\b(european portuguese|portuguese|pt[-_]?pt|pt)\b/i, 'pt'],
  [/\b(english|en)\b/i, 'en'], [/\b(french|français|francais|fr)\b/i, 'fr'], [/\b(spanish|español|espanol|castilian|es)\b/i, 'es'],
  [/\b(german|deutsch|de)\b/i, 'de'], [/\b(italian|italiano|it)\b/i, 'it'], [/\b(dutch|nederlands|flemish|nl)\b/i, 'nl'],
  [/\b(japanese|日本語|ja)\b/i, 'ja'], [/\b(korean|한국어|ko)\b/i, 'ko'], [/\b(russian|русский|ru)\b/i, 'ru'], [/\b(arabic|ar)\b/i, 'ar'],
  [/\b(hindi|hi)\b/i, 'hi'], [/\b(bengali|bangla|bn)\b/i, 'bn'], [/\b(urdu|ur)\b/i, 'ur'], [/\b(turkish|türkçe|tr)\b/i, 'tr'],
  [/\b(polish|polski|pl)\b/i, 'pl'], [/\b(ukrainian|uk)\b/i, 'uk'], [/\b(swedish|svenska|sv)\b/i, 'sv'], [/\b(norwegian|bokmål|nb|no)\b/i, 'no'],
  [/\b(danish|dansk|da)\b/i, 'da'], [/\b(finnish|suomi|fi)\b/i, 'fi'], [/\b(greek|el)\b/i, 'el'], [/\b(hebrew|he|iw)\b/i, 'he'],
  [/\b(czech|cs)\b/i, 'cs'], [/\b(slovak|sk)\b/i, 'sk'], [/\b(hungarian|magyar|hu)\b/i, 'hu'], [/\b(romanian|ro)\b/i, 'ro'],
  [/\b(bulgarian|bg)\b/i, 'bg'], [/\b(serbian|sr)\b/i, 'sr'], [/\b(croatian|hr)\b/i, 'hr'], [/\b(slovenian|slovene|sl)\b/i, 'sl'],
  [/\b(vietnamese|tiếng việt|vi)\b/i, 'vi'], [/\b(thai|th)\b/i, 'th'], [/\b(indonesian|bahasa indonesia|id)\b/i, 'id'], [/\b(malay|bahasa melayu|ms)\b/i, 'ms'],
  [/\b(filipino|tagalog|tl|fil)\b/i, 'tl'], [/\b(persian|farsi|fa)\b/i, 'fa'], [/\b(swahili|kiswahili|sw)\b/i, 'sw'], [/\b(yoruba|yo)\b/i, 'yo'],
  [/\b(igbo|ig)\b/i, 'ig'], [/\b(hausa|ha)\b/i, 'ha'], [/\b(amharic|am)\b/i, 'am'], [/\b(zulu|zu)\b/i, 'zu'], [/\b(afrikaans|af)\b/i, 'af'],
  [/\b(catalan|ca)\b/i, 'ca'], [/\b(basque|eu)\b/i, 'eu'], [/\b(galician|gl)\b/i, 'gl'], [/\b(irish|gaelic|ga)\b/i, 'ga'], [/\b(welsh|cy)\b/i, 'cy'],
  [/\b(icelandic|is)\b/i, 'is'], [/\b(estonian|et)\b/i, 'et'], [/\b(latvian|lv)\b/i, 'lv'], [/\b(lithuanian|lt)\b/i, 'lt'], [/\b(tamil|ta)\b/i, 'ta'],
  [/\b(telugu|te)\b/i, 'te'], [/\b(marathi|mr)\b/i, 'mr'], [/\b(gujarati|gu)\b/i, 'gu'], [/\b(punjabi|pa)\b/i, 'pa'], [/\b(nepali|ne)\b/i, 'ne'],
  [/\b(latin|la)\b/i, 'la'], [/\b(esperanto|eo)\b/i, 'eo'],
];

/** The language code a name or code stands for ("Brazilian Portuguese" -> pt-BR, "fr" -> fr), or null. */
export function langCode(raw: string): string | null {
  const s = raw.trim();
  if (!s) return null;
  for (const [re, code] of LANGS) if (re.test(s)) return code;
  return null;
}

const names = new Intl.DisplayNames(['en'], { type: 'language' });
export function langName(code: string): string {
  try {
    return names.of(code) ?? code;
  } catch {
    return code;
  }
}

// ---------- sentiment ----------

const afinn = new Sentiment();

/** Polarity from -1 to 1 and a label, from AFINN word scores with negation; the clause after "but"/"however" counts 1.5x, the one before 0.5x. */
export function scoreSentiment(text: string): { sentiment: 'Positive' | 'Negative' | 'Neutral' | 'Mixed'; score: number; positive: string[]; negative: string[] } {
  const parts = text.split(/\b(?:but|however|though|although|yet)\b/i);
  const weighted = parts.length > 1 ? [{ t: parts.slice(0, -1).join(' '), w: 0.5 }, { t: parts[parts.length - 1]!, w: 1.5 }] : [{ t: text, w: 1 }];
  let pos = 0;
  let neg = 0;
  const posWords: string[] = [];
  const negWords: string[] = [];
  for (const { t, w } of weighted) {
    const r = afinn.analyze(t);
    for (const c of r.calculation as Record<string, number>[]) {
      const [word, v] = Object.entries(c)[0]!;
      if (v > 0) {
        pos += v * w;
        posWords.push(word);
      } else if (v < 0) {
        neg += -v * w;
        // A positive word turned negative by "not" is shown as "not good".
        negWords.push(afinn.analyze(word).score > 0 ? `not ${word}` : word);
      }
    }
  }
  // An exclamation mark strengthens whichever way the text already leans.
  const bang = Math.min((text.match(/!/g) ?? []).length, 3) * 0.3;
  if (pos > neg) pos += bang;
  else if (neg > pos) neg += bang;
  const total = pos + neg;
  const balance = total ? (pos - neg) / total : 0;
  const strength = Math.min(1, total / 6);
  const score = Math.round(balance * (0.4 + 0.6 * strength) * 1000) / 1000;
  const sentiment = !total ? 'Neutral' : pos > 0 && neg > 0 && Math.min(pos, neg) / Math.max(pos, neg) >= 0.5 ? 'Mixed' : Math.abs(score) < 0.15 ? 'Neutral' : score > 0 ? 'Positive' : 'Negative';
  return { sentiment, score, positive: [...new Set(posWords)], negative: [...new Set(negWords)] };
}

export class TextData {
  private readonly fetchFn: Fetch;
  private readonly now: () => number;
  private readonly timeoutMs: number;

  constructor(o: { fetchFn?: Fetch; now?: () => number; timeoutMs?: number } = {}) {
    this.fetchFn = o.fetchFn ?? fetch;
    this.now = o.now ?? Date.now;
    this.timeoutMs = o.timeoutMs ?? 12_000;
  }

  private async json(url: string): Promise<{ status: number; body: unknown }> {
    const r = await this.fetchFn(url, { headers: { 'user-agent': UA, accept: 'application/json' }, signal: AbortSignal.timeout(this.timeoutMs) });
    const t = await r.text();
    try {
      return { status: r.status, body: JSON.parse(t) };
    } catch {
      return { status: r.status, body: null };
    }
  }

  // ---- LANGUAGE_TRANSLATION_GENERAL ----
  async translate(q: { text?: unknown; target_language?: unknown; source_language?: unknown }): Promise<Result> {
    const text = str(q.text);
    const target = str(q.target_language);
    if (!text) return err(400, 'text is required');
    if (text.length > 4500) return err(400, 'text is too long: at most 4,500 characters');
    if (!target) return err(400, 'target_language is required, e.g. French or fr');
    const tl = langCode(target);
    if (!tl) return err(422, `"${target}" is not a language this miner knows; name it in English (e.g. Japanese) or give its ISO code (ja)`);
    const asked = langCode(str(q.source_language));
    let out: { text: string; src: string | null; engine: string; url: string } | null = null;
    // MyMemory takes up to 500 bytes per request.
    if (Buffer.byteLength(text) <= 480) {
      try {
        const url = `https://api.mymemory.translated.net/get?q=${encodeURIComponent(text)}&langpair=${asked ?? 'autodetect'}|${tl}`;
        const r = await this.json(url);
        const b = r.body as { responseStatus?: number | string; quotaFinished?: boolean; responseData?: { translatedText?: string; match?: number; detectedLanguage?: string } };
        const t = b?.responseData?.translatedText;
        if (r.status === 200 && Number(b.responseStatus) === 200 && !b.quotaFinished && t && (b.responseData!.match ?? 0) >= 0.5 && !/MYMEMORY WARNING|INVALID/i.test(t)) {
          out = { text: t, src: asked ?? b.responseData!.detectedLanguage ?? null, engine: 'MyMemory (translated.net)', url: 'https://mymemory.translated.net' };
        }
      } catch {
        /* next */
      }
    }
    if (!out) {
      try {
        const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=${asked ?? 'auto'}&tl=${tl}&dt=t&q=${encodeURIComponent(text)}`;
        const r = await this.json(url);
        const b = r.body as [[string, string][] | null, unknown, string?] | null;
        if (r.status === 200 && Array.isArray(b?.[0])) {
          out = { text: b![0]!.map((s) => s[0]).join(''), src: asked ?? (typeof b![2] === 'string' ? b![2] : null), engine: 'Google Translate', url: 'https://translate.google.com' };
        }
      } catch {
        /* none */
      }
    }
    if (!out) return err(503, 'No translation engine answered right now (MyMemory and Google Translate)');
    const src = out.src ? out.src.split('-')[0]!.toLowerCase() : null;
    const translation = out.text.replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, '&').trim();
    return {
      status: 200,
      body: {
        translation,
        target_language: langName(tl),
        source_language: src ? langName(src) : 'unknown',
        target_code: tl,
        source_code: src,
        brief: translation.length <= 80 ? translation : translation.slice(0, 80),
        as_of: new Date(this.now()).toISOString(),
        confidence: out.engine.startsWith('MyMemory') ? 0.85 : 0.9,
        explanation: `Machine translation from ${src ? langName(src) : 'the detected language'} into ${langName(tl)} by ${out.engine}.${src === tl.split('-')[0] ? ' The text was already in the target language.' : ''}`,
        source: out.url,
      },
    };
  }

  // ---- SENTIMENT_ANALYSIS_GENERAL ----
  async sentiment(q: { text?: unknown }): Promise<Result> {
    const text = str(q.text);
    if (!text) return err(400, 'text is required');
    if (text.length > 5000) return err(400, 'text is too long: at most 5,000 characters');
    const r = scoreSentiment(text);
    const words = (l: string[]) => l.slice(0, 4).map((w) => `"${w}"`).join(', ');
    const reason =
      r.sentiment === 'Neutral' && !r.positive.length && !r.negative.length
        ? 'No words with a positive or negative charge; the text states facts.'
        : r.sentiment === 'Mixed'
          ? `Both positive (${words(r.positive)}) and negative (${words(r.negative)}) language of similar weight.`
          : r.sentiment === 'Positive'
            ? `Positive language (${words(r.positive)})${r.negative.length ? ` outweighs the negative (${words(r.negative)})` : ''}.`
            : r.sentiment === 'Negative'
              ? `Negative language (${words(r.negative)})${r.positive.length ? ` outweighs the positive (${words(r.positive)})` : ''}.`
              : 'Positive and negative language roughly cancel out.';
    return {
      status: 200,
      body: {
        sentiment: r.sentiment,
        score: r.score,
        reason,
        positive_words: r.positive,
        negative_words: r.negative,
        as_of: new Date(this.now()).toISOString(),
        confidence: r.positive.length + r.negative.length >= 2 ? 0.8 : 0.6,
        explanation: 'Lexicon scoring with the AFINN-165 word list (Finn Årup Nielsen), negation handled ("not good" counts as negative), and the clause after "but" or "however" weighted above the one before. Score is the balance of positive and negative weight, scaled by how strongly charged the text is.',
        source: 'https://github.com/fnielsen/afinn',
      },
    };
  }
}

export const TEXT_DATA_YAMLS = ['miner-translate.yaml', 'miner-sentiment.yaml'] as const;

export function loadTextDataYamls(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const f of TEXT_DATA_YAMLS) {
    try {
      out[f] = fs.readFileSync(path.join(dir, f), 'utf8');
    } catch {
      /* not on this deployment */
    }
  }
  return out;
}

export function registerTextDataMiners(
  app: FastifyInstance,
  p: TextData,
  opts: { yamls: Record<string, string>; logger: Logger; ratePerSec?: number; now?: () => number },
): void {
  const allow = makeRateLimiter(opts.ratePerSec ?? 10, opts.now ?? Date.now);
  type Q = Record<string, unknown>;
  const route = (url: string, run: (q: Q) => Promise<Result>) => {
    const handle = async (q: Q, ip: string, reply: FastifyReply) => {
      if (!allow(ip)) return reply.code(429).send({ error: 'Too many requests; slow down' });
      const r = await run(q);
      // Only the length of the text is logged, never the text.
      const shown = Object.fromEntries(Object.entries(q).map(([k, v]) => [k, k === 'text' && typeof v === 'string' ? `<${v.length} chars>` : v]));
      opts.logger.info({ what: url, input: shown, status: r.status, error: r.status >= 400 ? r.body.error : undefined }, 'telegraph text data request');
      return reply.code(r.status).send(r.body);
    };
    app.get<{ Querystring: Q }>(url, (req, reply) => handle(req.query ?? {}, req.ip, reply));
    app.post(url, (req, reply) => handle(req.body && typeof req.body === 'object' ? (req.body as Q) : {}, req.ip, reply));
  };
  const pick = (q: Q, ...keys: string[]) => keys.map((k) => q[k]).find((v) => v !== undefined && v !== '');
  route('/telegraph/miner/translate', (q) => p.translate({ text: pick(q, 'text', 'q'), target_language: pick(q, 'target_language', 'target', 'to'), source_language: pick(q, 'source_language', 'source', 'from') }));
  route('/telegraph/miner/sentiment', (q) => p.sentiment({ text: pick(q, 'text', 'q') }));

  app.get('/telegraph/miner/text-data/health', async () => ({ ok: true, intents: ['LANGUAGE_TRANSLATION_GENERAL', 'SENTIMENT_ANALYSIS_GENERAL'], auth: 'none' }));

  for (const f of TEXT_DATA_YAMLS) {
    app.get(`/telegraph/${f}`, async (_req, reply) => {
      const y = opts.yamls[f];
      if (!y) return reply.code(404).send({ error: `No ${f} on this deployment` });
      return reply.type('text/yaml; charset=utf-8').send(y);
    });
  }
}
