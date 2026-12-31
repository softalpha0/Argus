/**
 * Shared plumbing for the keyless miners that take a plain-English question as well as fields: GET and POST on the
 * same path, a per-IP rate limit, request logging that never records free text, and the YAML files they serve.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { FastifyInstance, FastifyReply } from 'fastify';
import type { Logger } from 'pino';
import { makeRateLimiter } from './miner.js';

export type Query = Record<string, unknown>;
export type Result = { status: number; body: Record<string, unknown> };

export const fail = (status: number, error: string): Result => ({ status, body: { error } });

/** First non-empty string among the given keys. */
export function pick(q: Query, ...keys: string[]): string | null {
  for (const k of keys) {
    const v = q[k];
    if (typeof v === 'string' && v.trim()) return v.trim();
    if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  }
  return null;
}

/** Strip surrounding quotes that a router sometimes leaves on a value. */
export function unquote(s: string): string {
  const t = s.trim();
  const m = /^(["'“‘`])([\s\S]*)(["'”’`])$/.exec(t);
  return m ? m[2]!.trim() : t;
}

export function loadYamls(dir: string, files: readonly string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const f of files) {
    try {
      out[f] = fs.readFileSync(path.join(dir, f), 'utf8');
    } catch {
      /* not on this deployment */
    }
  }
  return out;
}

/** Fields whose values are free text: logged by length only. */
const PRIVATE_FIELDS = new Set(['text', 'question', 'q', 'query']);

export function plainRouter(
  app: FastifyInstance,
  opts: { logger: Logger; tag: string; ratePerSec?: number; now?: () => number },
): (url: string, run: (q: Query) => Promise<Result>) => void {
  const allow = makeRateLimiter(opts.ratePerSec ?? 10, opts.now ?? Date.now);
  return (url, run) => {
    const handle = async (q: Query, ip: string, reply: FastifyReply) => {
      if (!allow(ip)) return reply.code(429).send({ error: 'Too many requests; slow down' });
      let r: Result;
      try {
        r = await run(q);
      } catch (e) {
        opts.logger.warn({ what: url, err: (e as Error).message }, `${opts.tag} failed`);
        r = fail(503, 'The check failed unexpectedly; try again shortly');
      }
      const shown = Object.fromEntries(
        Object.entries(q).map(([k, v]) => [k, PRIVATE_FIELDS.has(k) && typeof v === 'string' ? `<${v.length} chars>` : v]),
      );
      opts.logger.info({ what: url, input: shown, status: r.status, error: r.status >= 400 ? r.body.error : undefined }, opts.tag);
      return reply.code(r.status).send(r.body);
    };
    app.get<{ Querystring: Query }>(url, (req, reply) => handle(req.query ?? {}, req.ip, reply));
    app.post(url, (req, reply) => handle(req.body && typeof req.body === 'object' ? (req.body as Query) : {}, req.ip, reply));
  };
}

export function serveYamls(app: FastifyInstance, files: readonly string[], yamls: Record<string, string>): void {
  for (const f of files) {
    app.get(`/telegraph/${f}`, async (_req, reply) => {
      const y = yamls[f];
      if (!y) return reply.code(404).send({ error: `No ${f} on this deployment` });
      return reply.type('text/yaml; charset=utf-8').send(y);
    });
  }
}

/** "31 Dec 2026 at 14:05 UTC" */
export function utcStamp(ms: number): string {
  const d = new Date(ms);
  const mon = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][d.getUTCMonth()];
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  return `${d.getUTCDate()} ${mon} ${d.getUTCFullYear()} at ${hh}:${mm} UTC`;
}
