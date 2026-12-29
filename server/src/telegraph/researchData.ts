/**
 * Telegraph miner for research questions, answered from Wikipedia and published papers.
 *
 *   RESEARCH_QUERY_GENERAL  GET /telegraph/miner/research?question=... -> answer, source_count, sources, brief
 *       The three best-matching Wikipedia articles (full plain text) and the five most relevant papers on
 *       OpenAlex (with abstracts) are read in parallel. Their sentences are ranked against the question
 *       and the best ones are quoted, with each source listed. Nothing is generated, so the answer is only
 *       as good as what those sources say.
 */
import type { FastifyInstance, FastifyReply } from 'fastify';
import type { Logger } from 'pino';
import fs from 'node:fs';
import path from 'node:path';
import { makeRateLimiter } from './miner.js';
import { brief, sentences, terms } from './knowledgeData.js';

const UA = 'ArgusMiner/1.0 (+https://github.com/softalpha0/Argus)';
type Fetch = typeof fetch;
type Result = { status: number; body: Record<string, unknown> };
const err = (status: number, error: string): Result => ({ status, body: { error } });

export type Doc = { title: string; url: string; text: string; kind: 'wikipedia' | 'paper'; year?: number };

/** OpenAlex stores abstracts as {word: [positions]}. */
export function abstractText(inv: Record<string, number[]> | null | undefined): string {
  if (!inv) return '';
  const words: string[] = [];
  for (const [w, ps] of Object.entries(inv)) for (const p of ps) words[p] = w;
  return words.filter(Boolean).join(' ');
}

/** Words reduced to a 5-letter prefix, so "causes", "caused" and "causing" match. */
const stems = (t: string) => new Set(terms(t).map((w) => (w.length > 5 ? w.slice(0, 5) : w)));
/** Common question words that say nothing about the subject. */
const VAGUE = new Set(['main', 'major', 'effect', 'affec', 'work', 'cause', 'cau', 'cau', 'reaso', 'impac', 'role', 'key', 'diffe', 'betwe', 'benef', 'use', 'mean', 'happe', 'impor', 'expla', 'descr']);

/**
 * Pick the answer's sentences: the opening of the best Wikipedia article (it defines the subject),
 * then the sentences anywhere that share the most question words, then at most one paper finding.
 */
export function pick(docs: Doc[], question: string, max = 4): { text: string; doc: Doc; score: number }[] {
  const q = [...stems(question)];
  const core = q.filter((w) => !VAGUE.has(w));
  if (!q.length) return [];
  const all = docs.flatMap((d, di) => sentences(d.text).map((t, i) => ({ t, d, di, i, ts: stems(t) })));
  const df = new Map(q.map((w) => [w, all.filter((s) => s.ts.has(w)).length]));
  const idf = (w: string) => Math.log(1 + all.length / (1 + (df.get(w) ?? 0)));
  const scored = all.map((s) => {
    const hits = q.filter((w) => s.ts.has(w));
    return { ...s, hits, coreHits: hits.filter((w) => core.includes(w)).length, score: hits.reduce((n, w) => n + idf(w), 0) - s.di * 0.3 };
  });
  const chosen: typeof scored = [];
  const wiki = docs.find((d) => d.kind === 'wikipedia' && core.some((w) => stems(d.title).has(w))) ?? docs.find((d) => d.kind === 'wikipedia');
  if (wiki) chosen.push(...scored.filter((s) => s.d === wiki && s.i < 2));
  const need = Math.min(2, Math.max(1, core.length));
  for (const s of [...scored].filter((x) => x.d.kind === 'wikipedia').sort((a, b) => b.score - a.score)) {
    if (chosen.length >= max - 1) break;
    if (s.coreHits < need || chosen.some((c) => c.t === s.t)) continue;
    chosen.push(s);
  }
  const finding = /\b(found|find|show|shows|showed|suggest|suggests|indicate|indicates|conclude|concluded|associated|reduced|increased|results)\b/i;
  const paper = [...scored]
    .filter((x) => x.d.kind === 'paper' && x.coreHits >= Math.min(2, core.length || 1) && finding.test(x.t))
    .sort((a, b) => b.score - a.score)[0];
  if (paper) chosen.push(paper);
  return chosen.map((c) => ({ text: c.t, doc: c.d, score: c.score }));
}

export class ResearchData {
  private readonly fetchFn: Fetch;
  private readonly now: () => number;
  private readonly timeoutMs: number;

  constructor(o: { fetchFn?: Fetch; now?: () => number; timeoutMs?: number } = {}) {
    this.fetchFn = o.fetchFn ?? fetch;
    this.now = o.now ?? Date.now;
    this.timeoutMs = o.timeoutMs ?? 10_000;
  }

  private async json<T>(url: string): Promise<T> {
    const r = await this.fetchFn(url, { headers: { 'user-agent': UA, accept: 'application/json' }, signal: AbortSignal.timeout(this.timeoutMs) });
    if (r.status !== 200) throw new Error(`HTTP ${r.status}`);
    return (await r.json()) as T;
  }

  private async wikipedia(question: string): Promise<Doc[]> {
    // Search on the subject words only, then rank titles that name the subject first:
    // "What causes inflation?" should land on Inflation, not Consumer price index.
    const words = terms(question).filter((w) => !VAGUE.has(w.length > 5 ? w.slice(0, 5) : w));
    const core = new Set(words.map((w) => (w.length > 5 ? w.slice(0, 5) : w)));
    const s = await this.json<{ query?: { search?: { title: string }[] } }>(`https://en.wikipedia.org/w/api.php?action=query&list=search&format=json&srlimit=8&srsearch=${encodeURIComponent((words.join(' ') || question).slice(0, 250))}`);
    const found = (s.query?.search ?? []).map((x, i) => {
      const t = stems(x.title);
      const inTitle = [...t].filter((w) => core.has(w)).length;
      return { title: x.title, score: inTitle * 2 - [...t].filter((w) => !core.has(w)).length * 0.5 - i * 0.3 - (/\(disambiguation\)|^List of/i.test(x.title) ? 9 : 0) };
    });
    const titles = found.sort((a, b) => b.score - a.score).slice(0, 3).map((x) => x.title);
    if (!titles.length) return [];
    // Full-text extracts come back for one page per request, so fetch each article on its own.
    const pages = await Promise.all(
      titles.map(async (t) => {
        try {
          const j = await this.json<{ query?: { pages?: Record<string, { title: string; extract?: string }> } }>(
            `https://en.wikipedia.org/w/api.php?action=query&prop=extracts&explaintext=1&exsectionformat=plain&format=json&redirects=1&titles=${encodeURIComponent(t)}`,
          );
          return Object.values(j.query?.pages ?? {})[0];
        } catch {
          return undefined;
        }
      }),
    );
    return pages
      .filter((p): p is { title: string; extract: string } => !!p?.extract)
      .map((p) => ({ title: p.title, url: `https://en.wikipedia.org/wiki/${encodeURIComponent(p.title.replace(/ /g, '_'))}`, text: p.extract.split(/\n\s*(See also|References|External links|Notes|Further reading)\s*\n/)[0]!.slice(0, 60_000).split('\n').filter((l) => /[.!?:"')\]]\s*$/.test(l.trim())).join(' '), kind: 'wikipedia' as const }));
  }

  private async papers(question: string): Promise<Doc[]> {
    const j = await this.json<{ results?: { title?: string; doi?: string; id: string; publication_year?: number; abstract_inverted_index?: Record<string, number[]> }[] }>(
      `https://api.openalex.org/works?search=${encodeURIComponent((terms(question).join(' ') || question).slice(0, 250))}&per_page=5&select=id,title,doi,publication_year,abstract_inverted_index`,
    );
    return (j.results ?? [])
      .map((w) => ({ title: `${w.title ?? 'Untitled'}${w.publication_year ? ` (${w.publication_year})` : ''}`, url: w.doi ?? w.id, text: abstractText(w.abstract_inverted_index), kind: 'paper' as const, year: w.publication_year }))
      .filter((d) => d.text.length > 100);
  }

  async ask(q: { question?: unknown }): Promise<Result> {
    const question = typeof q.question === 'string' ? q.question.trim() : '';
    if (!question) return err(400, 'question is required');
    const [w, p] = await Promise.allSettled([this.wikipedia(question), this.papers(question)]);
    const docs = [...(w.status === 'fulfilled' ? w.value : []), ...(p.status === 'fulfilled' ? p.value : [])];
    if (!docs.length) {
      if (w.status === 'rejected' && p.status === 'rejected') return err(503, `Wikipedia and OpenAlex both failed: ${(w.reason as Error).message}`);
      return err(404, `No Wikipedia article or paper matches "${question.slice(0, 80)}"`);
    }
    const chosen = pick(docs, question);
    if (!chosen.length) return err(404, `Nothing in the matching sources answers "${question.slice(0, 80)}"`);
    // Encyclopedia first, then papers, each in the order of its score.
    const ordered = chosen;
    const answer = ordered.map((c) => (c.doc.kind === 'paper' ? `A paper, "${c.doc.title}", reports: ${c.text}` : c.text)).join(' ');
    const used = [...new Map(ordered.map((c) => [c.doc.url, c.doc])).values()];
    const short = [...ordered].sort((a, b) => a.text.length - b.text.length).find((c) => c.text.length <= 80)?.text ?? ordered[0]!.text;
    return {
      status: 200,
      body: {
        answer,
        source_count: used.length,
        sources: used.map((d) => d.url),
        brief: brief(short),
        cited: used.map((d) => ({ title: d.title, url: d.url, kind: d.kind })),
        as_of: new Date(this.now()).toISOString(),
        confidence: used.some((d) => d.kind === 'wikipedia') ? (used.length >= 2 ? 0.7 : 0.6) : 0.5,
        explanation: `Quoted from ${used.length} of ${docs.length} sources read (${docs.filter((d) => d.kind === 'wikipedia').length} Wikipedia articles, ${docs.filter((d) => d.kind === 'paper').length} paper abstracts from OpenAlex), choosing the sentences that best match the question. Nothing is paraphrased.`,
        source: 'https://en.wikipedia.org, https://openalex.org',
      },
    };
  }
}

export const RESEARCH_DATA_YAMLS = ['miner-research.yaml'] as const;

export function loadResearchDataYamls(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const f of RESEARCH_DATA_YAMLS) {
    try {
      out[f] = fs.readFileSync(path.join(dir, f), 'utf8');
    } catch {
      /* not on this deployment */
    }
  }
  return out;
}

export function registerResearchDataMiners(
  app: FastifyInstance,
  p: ResearchData,
  opts: { yamls: Record<string, string>; logger: Logger; ratePerSec?: number; now?: () => number },
): void {
  const allow = makeRateLimiter(opts.ratePerSec ?? 10, opts.now ?? Date.now);
  type Q = Record<string, unknown>;
  const handle = async (q: Q, ip: string, reply: FastifyReply) => {
    if (!allow(ip)) return reply.code(429).send({ error: 'Too many requests; slow down' });
    const r = await p.ask({ question: q.question ?? q.q ?? q.query });
    opts.logger.info({ what: '/telegraph/miner/research', input: q, status: r.status, error: r.status >= 400 ? r.body.error : undefined }, 'telegraph research request');
    return reply.code(r.status).send(r.body);
  };
  app.get<{ Querystring: Q }>('/telegraph/miner/research', (req, reply) => handle(req.query ?? {}, req.ip, reply));
  app.post('/telegraph/miner/research', (req, reply) => handle(req.body && typeof req.body === 'object' ? (req.body as Q) : {}, req.ip, reply));

  for (const f of RESEARCH_DATA_YAMLS) {
    app.get(`/telegraph/${f}`, async (_req, reply) => {
      const y = opts.yamls[f];
      if (!y) return reply.code(404).send({ error: `No ${f} on this deployment` });
      return reply.type('text/yaml; charset=utf-8').send(y);
    });
  }
}
