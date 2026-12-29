/**
 * Telegraph miner for questions about Telegraph itself, answered from Telegraph's own documentation.
 *
 *   TELEGRAPH_KNOWLEDGE_GENERAL  GET /telegraph/miner/telegraph-knowledge?question=... -> answer, sources
 *       The docs at anjoman.ai/docs are fetched (refreshed every 12 hours), split into sections by
 *       heading, ranked against the question with BM25, and the sentences that best match it are
 *       quoted with links to their pages. Nothing is generated: every sentence comes from the docs.
 *       A question that isn't about Telegraph is answered from the matching Wikipedia article's summary.
 */
import type { FastifyInstance, FastifyReply } from 'fastify';
import type { Logger } from 'pino';
import fs from 'node:fs';
import path from 'node:path';
import { makeRateLimiter } from './miner.js';

const UA = 'ArgusMiner/1.0 (+https://github.com/softalpha0/Argus)';
const DOCS = 'https://anjoman.ai';
type Fetch = typeof fetch;
type Result = { status: number; body: Record<string, unknown> };
const err = (status: number, error: string): Result => ({ status, body: { error } });
const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '');

export type Section = { url: string; page: string; heading: string; text: string };

const STOP = new Set(
  'a an the and or but if of to in on at by for with from into about as is are was were be been being do does did done how what which who whom whose why when where can could should would will shall may might must i you he she it we they me my your our their this that these those there here than then so not no yes any all some each every much many more most less least very just also only own same such too out up down over under again further once tell explain describe give list please telegraph protocol telegraphs'.split(
    ' ',
  ),
);

/** Words worth matching, lightly stemmed ("miners" -> "miner", "registering" -> "register"). */
export function terms(text: string): string[] {
  return (text.toLowerCase().match(/[a-z0-9$][a-z0-9_$-]*/g) ?? [])
    .filter((w) => !STOP.has(w) && w.length > 1)
    .map((w) => w.replace(/(ies)$/, 'y').replace(/(ing|ed)$/, '').replace(/([^s])s$/, '$1'));
}

const decode = (s: string) =>
  s
    .replace(/&#39;|&#x27;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&');
const plain = (html: string) => decode(html.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>|<pre[\s\S]*?<\/pre>|<nav[\s\S]*?<\/nav>|<footer[\s\S]*?<\/footer>/g, ' ').replace(/<\/(p|li|td|th|tr|h\d|div|pre)>/g, '. ').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').replace(/\s+([.,;:!?)])/g, '$1').replace(/\(\s+/g, '(').replace(/([.!?])(\s*\.)+/g, '$1').trim();

/** A docs page's article, split into sections at each h2/h3. */
export function splitPage(html: string, url: string): Section[] {
  const a = /<article[\s\S]*?<\/article>/.exec(html)?.[0] ?? /<main[\s\S]*?<\/main>/.exec(html)?.[0] ?? /<body[\s\S]*?<\/body>/.exec(html)?.[0] ?? '';
  if (!a) return [];
  const page = plain(/<h1[^>]*>([\s\S]*?)<\/h1>/.exec(a)?.[1] ?? '') || plain(/<title>([\s\S]*?)<\/title>/.exec(html)?.[1] ?? '') || url;
  const body = a.replace(/<h1[^>]*>[\s\S]*?<\/h1>/, '');
  const parts = body.split(/(?=<h[23][^>]*>)/);
  return parts
    .map((p) => {
      const heading = plain(/^<h[23][^>]*>([\s\S]*?)<\/h[23]>/.exec(p)?.[1] ?? page);
      const text = plain(p.replace(/^<h[23][^>]*>[\s\S]*?<\/h[23]>/, '')).replace(/^\d+ min read Updated [A-Z][a-z]+ \d+, \d{4} Suggest an edit Copy page\s*/, '');
      return { url, page, heading, text };
    })
    .filter((s) => s.text.length > 40);
}

/** BM25 ranking of sections for a question; the heading and page title count as part of the section. */
export function rank(sections: Section[], question: string): { s: Section; score: number }[] {
  const q = [...new Set(terms(question))];
  if (!q.length) return [];
  const docs = sections.map((s) => terms(`${s.page} ${s.heading} ${s.heading} ${s.text}`));
  const N = docs.length;
  const avg = docs.reduce((n, d) => n + d.length, 0) / Math.max(1, N);
  const df = new Map<string, number>();
  for (const d of docs) for (const w of new Set(d)) df.set(w, (df.get(w) ?? 0) + 1);
  return sections
    .map((s, i) => {
      const d = docs[i]!;
      const tf = new Map<string, number>();
      for (const w of d) tf.set(w, (tf.get(w) ?? 0) + 1);
      let score = 0;
      for (const w of q) {
        const f = tf.get(w) ?? 0;
        if (!f) continue;
        const idf = Math.log(1 + (N - (df.get(w) ?? 0) + 0.5) / ((df.get(w) ?? 0) + 0.5));
        score += (idf * f * 2.2) / (f + 1.2 * (0.25 + 0.75 * (d.length / avg)));
      }
      return { s, score };
    })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score);
}

/** Sentences worth quoting: not link stubs ("See Your Miner Id."), navigation or code. */
export function sentences(t: string): string[] {
  return t
    .split(/(?<=[.!?])\s+(?=[A-Z0-9`"(])/)
    .map((x) => x.trim().replace(/^[.,;:·→\s]+/, '').replace(/\s*→.*$/, ''))
    .filter((x) => x.length > 30 && x.length < 450)
    .filter((x) => !/^(see|previous|next|on this page|copy page|suggest an edit)\b/i.test(x) && !/,\s*see [^.]+\.$/i.test(x))
    .filter((x) => !/[{}]|\b(GET|POST|PUT) \//.test(x))
    .filter((x) => (x.match(/[a-z]/gi) ?? []).length / x.length > 0.6)
    .filter((x) => x.split(' ').length >= 6);
}

/** The sentences of the top sections that best match the question, in reading order. */
export function bestSentences(top: Section[], question: string, max = 3, idf: Map<string, number> = new Map()): { text: string; url: string }[] {
  const q = new Set(terms(question));
  const w = (t: string) => [...new Set(terms(t).filter((x) => q.has(x)))].reduce((n, x) => n + (idf.get(x) ?? 1), 0);
  const cands = top.flatMap((s, si) => sentences(s.text).map((t, i) => ({ t, url: s.url, order: si * 1000 + i, hit: w(t) + (si === 0 ? 0.3 : 0) + (i === 0 ? 0.2 : 0) })));
  const best = Math.max(0, ...cands.map((c) => c.hit));
  const chosen = cands.filter((c) => c.hit >= 1 && c.hit >= best * 0.35).sort((a, b) => b.hit - a.hit).slice(0, max);
  if (!chosen.length && cands.length) chosen.push(cands[0]!);
  return chosen.sort((a, b) => a.order - b.order).map((c) => ({ text: c.t, url: c.url }));
}

const TELEGRAPH_WORDS = /\b(telegraph|anjoman|miners?|intents?|x402|escrow|epochs?|bount(y|ies)|hackathon|alexandria|explorer|daemon|signals?|adapters?|evaluators?|tokenomics|\$?tel|bond|yaml|registration|register|devnode|updateminer|requalify|scoring module|lora|leaderboard|signal_hash|receipt_hash|erc-?8183|mcp server|engine\/v1)\b/i;

/** One plain sentence of at most 80 characters. */
export function brief(text: string): string {
  const first = sentences(text)[0] ?? text;
  if (first.length <= 80) return first;
  const cut = first.slice(0, 79);
  return `${cut.slice(0, cut.lastIndexOf(' ') > 40 ? cut.lastIndexOf(' ') : 79).replace(/[,;:]$/, '')}.`;
}

export class KnowledgeData {
  private readonly fetchFn: Fetch;
  private readonly now: () => number;
  private readonly timeoutMs: number;
  private docs: { at: number; sections: Section[] } | null = null;
  private loading: Promise<Section[]> | null = null;

  constructor(o: { fetchFn?: Fetch; now?: () => number; timeoutMs?: number } = {}) {
    this.fetchFn = o.fetchFn ?? fetch;
    this.now = o.now ?? Date.now;
    this.timeoutMs = o.timeoutMs ?? 15_000;
  }

  private async text(url: string, accept = 'text/html'): Promise<{ status: number; text: string }> {
    const r = await this.fetchFn(url, { headers: { 'user-agent': UA, accept }, signal: AbortSignal.timeout(this.timeoutMs) });
    return { status: r.status, text: await r.text() };
  }

  /** All docs sections, fetched once and refreshed every 12 hours; a failed refresh keeps the old copy. */
  async sections(): Promise<Section[]> {
    if (this.docs && this.now() - this.docs.at < 12 * 3600_000) return this.docs.sections;
    this.loading ??= (async () => {
      try {
        const home = await this.text(`${DOCS}/docs/introduction`);
        if (home.status !== 200) throw new Error(`HTTP ${home.status}`);
        const links = [...new Set([...home.text.matchAll(/href="(\/docs\/[a-z0-9/-]+)"/g)].map((m) => m[1]!))].slice(0, 80);
        const out: Section[] = [...splitPage(home.text, `${DOCS}/docs/introduction`)];
        for (let i = 0; i < links.length; i += 6) {
          const batch = await Promise.all(
            links.slice(i, i + 6).filter((l) => l !== '/docs/introduction').map(async (l) => {
              try {
                const r = await this.text(DOCS + l);
                return r.status === 200 ? splitPage(r.text, DOCS + l) : [];
              } catch {
                return [];
              }
            }),
          );
          out.push(...batch.flat());
        }
        // The guide and the main site cover Alexandria, the Explorer and the case for Telegraph.
        const extra = ['https://telegraphprotocol.com/why', 'https://telegraphprotocol.com/earn', 'https://telegraphprotocol.com/whitepaper', 'https://guide.telegraphprotocol.com/'];
        try {
          const g = await this.text('https://guide.telegraphprotocol.com/');
          for (const m of g.text.matchAll(/href="(\/[a-z0-9][a-z0-9/-]*)"/g)) extra.push(`https://guide.telegraphprotocol.com${m[1]}`);
        } catch {
          /* guide down */
        }
        const more = await Promise.all(
          [...new Set(extra)].slice(0, 30).map(async (u) => {
            try {
              const r = await this.text(u);
              return r.status === 200 ? splitPage(r.text, u) : [];
            } catch {
              return [];
            }
          }),
        );
        out.push(...more.flat());
        if (out.length < 3) throw new Error(`only ${out.length} sections`);
        this.docs = { at: this.now(), sections: out };
        return out;
      } catch (e) {
        if (this.docs) return this.docs.sections;
        throw e;
      } finally {
        this.loading = null;
      }
    })();
    return this.loading;
  }

  // ---- TELEGRAPH_KNOWLEDGE_GENERAL ----
  async ask(q: { question?: unknown }): Promise<Result> {
    const question = str(q.question);
    if (!question) return err(400, 'question is required');
    if (question.length > 1000) return err(400, 'question is too long: at most 1,000 characters');
    let secs: Section[];
    try {
      secs = await this.sections();
    } catch (e) {
      return err(503, `The Telegraph docs are unavailable right now (${(e as Error).message})`);
    }
    const ranked = rank(secs, question);
    const aboutTelegraph = TELEGRAPH_WORDS.test(question) || (ranked[0]?.score ?? 0) >= 9;
    if (!aboutTelegraph) return this.general(question);
    if (!ranked.length) return err(404, `Nothing in the Telegraph docs matches "${question.slice(0, 80)}"`);
    const top = ranked.slice(0, 3).filter((x, i) => i === 0 || x.score >= ranked[0]!.score * 0.6).map((x) => x.s);
    const idf = new Map<string, number>();
    const N = secs.length;
    for (const sec of secs) for (const t of new Set(terms(`${sec.heading} ${sec.text}`))) idf.set(t, (idf.get(t) ?? 0) + 1);
    for (const [k, n] of idf) idf.set(k, Math.log(1 + N / n));
    const picked = bestSentences(top, question, 3, idf);
    if (!picked.length) return err(404, `Nothing in the Telegraph docs answers "${question.slice(0, 80)}"`);
    const answer = picked.map((p) => p.text).join(' ');
    const sources = [...new Set(picked.map((p) => p.url))];
    const strength = ranked[0]!.score;
    return {
      status: 200,
      body: {
        answer,
        knowledge_topic: 'telegraph',
        sources,
        brief: brief(picked.map((p) => p.text).sort((a, b) => a.length - b.length).find((t) => t.length <= 80) ?? picked[0]!.text),
        sections: top.map((s) => `${s.page}: ${s.heading}`),
        as_of: new Date(this.now()).toISOString(),
        confidence: strength >= 12 ? 0.85 : strength >= 6 ? 0.7 : 0.5,
        explanation: `Quoted from the Telegraph documentation (${top.map((s) => `"${s.page}" › "${s.heading}"`).join('; ')}), the sections that best match the question. Nothing is paraphrased or invented.`,
        source: sources[0],
      },
    };
  }

  /** A general-knowledge question: the summary of the best-matching Wikipedia article. */
  private async general(question: string): Promise<Result> {
    const words = terms(question).slice(0, 8).join(' ');
    if (!words) return err(400, 'The question has no searchable words');
    try {
      const s = await this.text(`https://en.wikipedia.org/w/api.php?action=query&list=search&format=json&srlimit=1&srsearch=${encodeURIComponent(question.slice(0, 200))}`, 'application/json');
      const title = (JSON.parse(s.text) as { query?: { search?: { title: string }[] } }).query?.search?.[0]?.title;
      if (!title) return err(404, `Not a question about Telegraph, and no Wikipedia article matches "${question.slice(0, 80)}"`);
      const r = await this.text(`https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(title.replace(/ /g, '_'))}`, 'application/json');
      const j = JSON.parse(r.text) as { extract?: string; content_urls?: { desktop?: { page?: string } } };
      if (!j.extract) return err(404, `No summary for the Wikipedia article "${title}"`);
      const answer = sentences(j.extract).slice(0, 3).join(' ') || j.extract;
      const url = j.content_urls?.desktop?.page ?? `https://en.wikipedia.org/wiki/${encodeURIComponent(title)}`;
      return {
        status: 200,
        body: {
          answer,
          knowledge_topic: 'general',
          sources: [url],
          brief: brief(answer),
          as_of: new Date(this.now()).toISOString(),
          confidence: 0.6,
          explanation: `Not a question about Telegraph, so this is the opening of the Wikipedia article "${title}", the best search match.`,
          source: url,
        },
      };
    } catch (e) {
      return err(503, `Wikipedia is unavailable right now (${(e as Error).message})`);
    }
  }
}

export const KNOWLEDGE_DATA_YAMLS = ['miner-telegraph-knowledge.yaml'] as const;

export function loadKnowledgeDataYamls(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const f of KNOWLEDGE_DATA_YAMLS) {
    try {
      out[f] = fs.readFileSync(path.join(dir, f), 'utf8');
    } catch {
      /* not on this deployment */
    }
  }
  return out;
}

export function registerKnowledgeDataMiners(
  app: FastifyInstance,
  p: KnowledgeData,
  opts: { yamls: Record<string, string>; logger: Logger; ratePerSec?: number; now?: () => number },
): void {
  const allow = makeRateLimiter(opts.ratePerSec ?? 10, opts.now ?? Date.now);
  type Q = Record<string, unknown>;
  const handle = async (q: Q, ip: string, reply: FastifyReply) => {
    if (!allow(ip)) return reply.code(429).send({ error: 'Too many requests; slow down' });
    const r = await p.ask({ question: q.question ?? q.q ?? q.query });
    opts.logger.info({ what: '/telegraph/miner/telegraph-knowledge', input: q, status: r.status, error: r.status >= 400 ? r.body.error : undefined }, 'telegraph knowledge request');
    return reply.code(r.status).send(r.body);
  };
  app.get<{ Querystring: Q }>('/telegraph/miner/telegraph-knowledge', (req, reply) => handle(req.query ?? {}, req.ip, reply));
  app.post('/telegraph/miner/telegraph-knowledge', (req, reply) => handle(req.body && typeof req.body === 'object' ? (req.body as Q) : {}, req.ip, reply));

  for (const f of KNOWLEDGE_DATA_YAMLS) {
    app.get(`/telegraph/${f}`, async (_req, reply) => {
      const y = opts.yamls[f];
      if (!y) return reply.code(404).send({ error: `No ${f} on this deployment` });
      return reply.type('text/yaml; charset=utf-8').send(y);
    });
  }
}
