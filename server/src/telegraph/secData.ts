/**
 * Telegraph miners for vulnerability data. Keyless public sources.
 *
 *   VULNERABILITY_TRIAGE_GENERAL  GET /telegraph/miner/vuln-triage?cve_id=CVE-2021-44228 -> cvss_base_score
 *       The NVD's primary CVSS v3.1 base score (the CVE miner's lookup), plus the FIRST EPSS
 *       exploitation probability and whether CISA lists it as known exploited, for ranking.
 */
import type { FastifyInstance, FastifyReply } from 'fastify';
import type { Logger } from 'pino';
import fs from 'node:fs';
import path from 'node:path';
import { makeRateLimiter } from './miner.js';

const UA = 'ArgusMiner/1.0 (+https://github.com/softalpha0/Argus)';
type Fetch = typeof fetch;
type Result = { status: number; body: Record<string, unknown> };
const err = (status: number, error: string): Result => ({ status, body: { error } });
const str = (v: unknown) => (typeof v === 'string' ? v.trim() : typeof v === 'number' && Number.isFinite(v) ? String(v) : '');

const EPSS = 'https://api.first.org/data/v1/epss';
const KEV = 'https://www.cisa.gov/sites/default/files/feeds/known_exploited_vulnerabilities.json';

export class SecData {
  private readonly fetchFn: Fetch;
  private readonly now: () => number;
  private readonly timeoutMs: number;
  private readonly cveFn?: (id: string) => Promise<Result>;
  private readonly cache = new Map<string, { at: number; v: unknown }>();

  constructor(o: { fetchFn?: Fetch; now?: () => number; timeoutMs?: number; cve?: (id: string) => Promise<Result> } = {}) {
    this.fetchFn = o.fetchFn ?? fetch;
    this.now = o.now ?? Date.now;
    this.timeoutMs = o.timeoutMs ?? 12_000;
    this.cveFn = o.cve;
  }

  private asOf() {
    return new Date(this.now()).toISOString();
  }

  private async req(url: string, init: RequestInit = {}): Promise<Response> {
    return this.fetchFn(url, { ...init, headers: { 'user-agent': UA, accept: 'application/json', ...(init.headers ?? {}) }, signal: AbortSignal.timeout(this.timeoutMs) });
  }

  private async json(url: string, init: RequestInit = {}): Promise<{ status: number; body: unknown }> {
    const r = await this.req(url, init);
    const t = await r.text();
    try {
      return { status: r.status, body: JSON.parse(t) };
    } catch {
      return { status: r.status, body: null };
    }
  }

  // ---- VULNERABILITY_TRIAGE_GENERAL ----
  async vulnTriage(q: { cve_id?: unknown }): Promise<Result> {
    const id = str(q.cve_id).toUpperCase().match(/CVE-\d{4}-\d{4,}/)?.[0];
    if (!id) return err(400, 'cve_id is required, e.g. CVE-2021-44228');
    if (!this.cveFn) return err(503, 'CVE lookup is not configured');
    const [base, epss, kev] = await Promise.all([this.cveFn(id), this.epss(id), this.kev()]);
    if (base.status !== 200) return base;
    const b = base.body;
    const score = b.cvss_score as number;
    const exploited = kev ? kev.has(id) : null;
    const priority = exploited || (epss && epss.p >= 0.5) || score >= 9 ? 'urgent' : score >= 7 || (epss && epss.p >= 0.1) ? 'high' : score >= 4 ? 'medium' : 'low';
    return {
      status: 200,
      body: {
        cve_id: id,
        cvss_base_score: score,
        cvss_version: b.cvss_version,
        severity: b.severity,
        vector: b.vector,
        epss_probability: epss?.p ?? null,
        epss_percentile: epss?.pct ?? null,
        known_exploited: exploited,
        priority,
        as_of: this.asOf(),
        answer: `${id}: CVSS v${b.cvss_version} base score ${score}${b.severity ? ` (${b.severity})` : ''}${epss ? `, EPSS ${(epss.p * 100).toFixed(2)}% chance of exploitation in the next 30 days` : ''}${exploited === true ? ', on CISA\'s Known Exploited Vulnerabilities list' : exploited === false ? ', not on CISA\'s Known Exploited Vulnerabilities list' : ''}. Triage priority: ${priority}.`,
        confidence: b.confidence ?? 1,
        explanation: `Base score from ${String(b.explanation ?? 'the NVD')} EPSS from FIRST (api.first.org), exploitation status from the CISA KEV catalog. Priority is urgent when exploited in the wild, EPSS >= 50% or CVSS >= 9; high when CVSS >= 7 or EPSS >= 10%.`,
        source: `https://nvd.nist.gov/vuln/detail/${id}`,
      },
    };
  }

  private async epss(id: string): Promise<{ p: number; pct: number } | null> {
    try {
      const r = await this.json(`${EPSS}?cve=${id}`);
      const d = (r.body as { data?: { epss: string; percentile: string }[] })?.data?.[0];
      return d ? { p: Number(d.epss), pct: Number(d.percentile) } : null;
    } catch {
      return null;
    }
  }

  private async kev(): Promise<Set<string> | null> {
    const c = this.cache.get('kev');
    if (c && this.now() - c.at < 6 * 3600_000) return c.v as Set<string>;
    try {
      const r = await this.json(KEV);
      const list = (r.body as { vulnerabilities?: { cveID: string }[] })?.vulnerabilities;
      if (!list?.length) return (c?.v as Set<string>) ?? null;
      const s = new Set(list.map((x) => x.cveID));
      this.cache.set('kev', { at: this.now(), v: s });
      return s;
    } catch {
      return (c?.v as Set<string>) ?? null;
    }
  }

}

export const SEC_DATA_YAMLS = ['miner-vuln-triage.yaml'] as const;

export function loadSecDataYamls(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const f of SEC_DATA_YAMLS) {
    try {
      out[f] = fs.readFileSync(path.join(dir, f), 'utf8');
    } catch {
      /* not on this deployment */
    }
  }
  return out;
}

export function registerSecDataMiners(
  app: FastifyInstance,
  p: SecData,
  opts: { yamls: Record<string, string>; logger: Logger; ratePerSec?: number; now?: () => number },
): void {
  const allow = makeRateLimiter(opts.ratePerSec ?? 10, opts.now ?? Date.now);
  type Q = Record<string, unknown>;
  const route = (url: string, run: (q: Q) => Promise<Result>) => {
    const handle = async (q: Q, ip: string, reply: FastifyReply) => {
      if (!allow(ip)) return reply.code(429).send({ error: 'Too many requests; slow down' });
      const r = await run(q);
      opts.logger.info({ what: url, input: q, status: r.status, error: r.status >= 400 ? r.body.error : undefined }, 'telegraph sec data request');
      return reply.code(r.status).send(r.body);
    };
    app.get<{ Querystring: Q }>(url, (req, reply) => handle(req.query ?? {}, req.ip, reply));
    app.post(url, (req, reply) => handle(req.body && typeof req.body === 'object' ? (req.body as Q) : {}, req.ip, reply));
  };
  const pick = (q: Q, ...keys: string[]) => keys.map((k) => q[k]).find((v) => v !== undefined && v !== '');
  route('/telegraph/miner/vuln-triage', (q) => p.vulnTriage({ cve_id: pick(q, 'cve_id', 'cve', 'id') }));

  app.get('/telegraph/miner/sec-data/health', async () => ({ ok: true, intents: ['VULNERABILITY_TRIAGE_GENERAL'], auth: 'none' }));

  for (const f of SEC_DATA_YAMLS) {
    app.get(`/telegraph/${f}`, async (_req, reply) => {
      const y = opts.yamls[f];
      if (!y) return reply.code(404).send({ error: `No ${f} on this deployment` });
      return reply.type('text/yaml; charset=utf-8').send(y);
    });
  }
}
