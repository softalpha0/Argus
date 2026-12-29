/**
 * Telegraph miners for vulnerability data. Keyless public sources.
 *
 *   VULNERABILITY_TRIAGE_GENERAL  GET /telegraph/miner/vuln-triage?cve_id=CVE-2021-44228 -> cvss_base_score
 *       The NVD's primary CVSS v3.1 base score (the CVE miner's lookup), plus the FIRST EPSS
 *       exploitation probability and whether CISA lists it as known exploited, for ranking.
 *   SECURITY_REVIEW_GENERAL       GET /telegraph/miner/security-review?target=lodash@4.17.20 -> verdict, vulnerability_count
 *       A package (npm, PyPI, Maven, Go, crates.io, RubyGems, Packagist, NuGet) checked against
 *       OSV.dev, the open vulnerability database that merges GitHub advisories, PyPA, Go, RustSec
 *       and others; a short dependency list the same way; a website's HTTPS and security headers.
 */
import type { FastifyInstance, FastifyReply } from 'fastify';
import type { Logger } from 'pino';
import fs from 'node:fs';
import path from 'node:path';
import dns from 'node:dns/promises';
import { makeRateLimiter } from './miner.js';
import { isPublicIp } from './publicIntel.js';

const UA = 'ArgusMiner/1.0 (+https://github.com/softalpha0/Argus)';
type Fetch = typeof fetch;
type Result = { status: number; body: Record<string, unknown> };
const err = (status: number, error: string): Result => ({ status, body: { error } });
const str = (v: unknown) => (typeof v === 'string' ? v.trim() : typeof v === 'number' && Number.isFinite(v) ? String(v) : '');

const OSV = 'https://api.osv.dev/v1/query';
const EPSS = 'https://api.first.org/data/v1/epss';
const KEV = 'https://www.cisa.gov/sites/default/files/feeds/known_exploited_vulnerabilities.json';

/** Meta-packages whose advisories are filed under their component packages, released in lockstep. */
const META: Record<string, string[]> = {
  'RubyGems|rails': ['rails', 'actionpack', 'actionview', 'activerecord', 'activesupport', 'activestorage', 'actionmailer', 'actioncable', 'activemodel', 'activejob', 'railties', 'actiontext', 'actionmailbox'],
};

export type Ecosystem = 'npm' | 'PyPI' | 'Maven' | 'Go' | 'crates.io' | 'RubyGems' | 'Packagist' | 'NuGet';
export type Pkg = { name: string; version: string | null; ecosystem: Ecosystem | null };

const HINTS: [RegExp, Ecosystem][] = [
  [/\b(npm|node(js)?|javascript|typescript|yarn)\b/i, 'npm'],
  [/\b(pypi|pip|python|py)\b/i, 'PyPI'],
  [/\b(maven|java|gradle|kotlin)\b/i, 'Maven'],
  [/\b(golang|go module|go)\b/i, 'Go'],
  [/\b(cargo|crates?(\.io)?|rust)\b/i, 'crates.io'],
  [/\b(gem|ruby|rubygems|rails)\b/i, 'RubyGems'],
  [/\b(composer|php|packagist)\b/i, 'Packagist'],
  [/\b(nuget|dotnet|\.net|c#)\b/i, 'NuGet'],
];
const PURL: Record<string, Ecosystem> = { npm: 'npm', pypi: 'PyPI', maven: 'Maven', golang: 'Go', cargo: 'crates.io', gem: 'RubyGems', composer: 'Packagist', nuget: 'NuGet' };
const FILLER = /\b(the|package|library|lib|module|dependency|dependencies|version|ver|release|review|security|check|audit|is|safe|of|for|in|on|at|from|npm|node(js)?|javascript|typescript|yarn|pypi|pip|python|py|maven|java|gradle|kotlin|golang|go module|cargo|crates?(\.io)?|rust|gem|ruby|rubygems|composer|php|packagist|nuget|dotnet|\.net|c#)\b/gi;

/** A package name, version and ecosystem read from free text ("lodash@4.17.20", "django==3.2.0", "pkg:npm/x@1", "org.apache.logging.log4j:log4j-core:2.14.1"). */
export function parsePackage(raw: string): Pkg | null {
  const s = raw.trim();
  const purl = /^pkg:([a-z]+)\/(.+?)(?:@([^?#\s]+))?$/i.exec(s);
  if (purl) {
    const eco = PURL[purl[1]!.toLowerCase()];
    if (!eco) return null;
    const name = decodeURIComponent(purl[2]!).replace(/^([^/]+)\/(.+)$/, eco === 'Maven' ? '$1:$2' : '$1/$2');
    return { name, version: purl[3] ?? null, ecosystem: eco };
  }
  const hinted = HINTS.find(([re]) => re.test(s))?.[1] ?? null;
  const maven = /\b([a-z][\w.-]*\.[\w.-]+):([\w.-]+)(?:[:@ ]v?(\d[\w.-]*))?/i.exec(s);
  if (maven) return { name: `${maven[1]}:${maven[2]}`, version: maven[3] ?? null, ecosystem: 'Maven' };
  const gomod = /\b((?:github\.com|golang\.org|gopkg\.in|go\.etcd\.io|k8s\.io|google\.golang\.org)\/[\w./-]+?)(?:@|\s+)?(v\d[\w.+-]*)?$/i.exec(s);
  if (gomod) return { name: gomod[1]!.replace(/\/$/, ''), version: gomod[2] ?? null, ecosystem: 'Go' };
  const rest = s.replace(FILLER, ' ').replace(/[,;()]/g, ' ').replace(/\s+/g, ' ').trim();
  const m =
    /^(@?[\w.-]+(?:\/[\w.-]+)?)\s*(?:@|==|===|~=|>=|\s|:)\s*v?(\d[\w.+-]*)$/i.exec(rest) ??
    /^(@?[\w.-]+(?:\/[\w.-]+)?)$/i.exec(rest);
  if (!m) return null;
  let eco = hinted;
  if (!eco && /^[\w.-]+\/[\w.-]+$/.test(m[1]!) && !m[1]!.startsWith('@')) eco = 'Packagist';
  if (!eco && m[1]!.startsWith('@')) eco = 'npm';
  return { name: m[1]!, version: m[2] ?? null, ecosystem: eco };
}

/** Several "name==1.2" / "name@1.2" entries (a requirements.txt or package.json fragment). */
export function parseDependencyList(raw: string): Pkg[] {
  const out: Pkg[] = [];
  const json = /"(@?[\w.-]+(?:\/[\w.-]+)?)"\s*:\s*"[\^~>=v ]*(\d[\w.+-]*)"/g;
  for (let m; (m = json.exec(raw)); ) out.push({ name: m[1]!, version: m[2]!, ecosystem: 'npm' });
  if (out.length) return out;
  const parts = raw.split(/[\n,;]+/).map((x) => x.trim()).filter(Boolean);
  if (parts.length < 2) return [];
  for (const p of parts) {
    const k = parsePackage(p);
    if (k) out.push(k);
  }
  return out;
}

type Osv = { id: string; aliases?: string[]; summary?: string; database_specific?: { severity?: string }; severity?: { type: string; score: string }[] };
const SEV_RANK: Record<string, number> = { CRITICAL: 4, HIGH: 3, MODERATE: 2, MEDIUM: 2, LOW: 1 };

/** One entry per vulnerability: OSV lists the same flaw under several ids (GHSA, PYSEC, CVE), so records sharing an id or alias are merged. */
export function groupVulns(list: Osv[]): { id: string; ids: string[]; severity: string | null; summary: string }[] {
  const groups: { keys: Set<string>; recs: Osv[] }[] = [];
  for (const v of list) {
    const keys = new Set([v.id, ...(v.aliases ?? [])]);
    const hit = groups.filter((g) => [...keys].some((k) => g.keys.has(k)));
    const into = hit[0] ?? { keys: new Set<string>(), recs: [] };
    if (!hit.length) groups.push(into);
    for (const g of hit.slice(1)) {
      g.keys.forEach((k) => into.keys.add(k));
      into.recs.push(...g.recs);
      groups.splice(groups.indexOf(g), 1);
    }
    keys.forEach((k) => into.keys.add(k));
    into.recs.push(v);
  }
  return groups
    .map((g) => {
      const ids = [...g.keys];
      const sev = g.recs.map((r) => r.database_specific?.severity?.toUpperCase()).filter((x): x is string => !!x && x in SEV_RANK).sort((a, b) => SEV_RANK[b]! - SEV_RANK[a]!)[0] ?? null;
      return {
        id: ids.find((x) => x.startsWith('CVE-')) ?? ids.find((x) => x.startsWith('GHSA-')) ?? ids[0]!,
        ids,
        severity: sev === 'MEDIUM' ? 'MODERATE' : sev,
        summary: g.recs.find((r) => r.summary)?.summary ?? '',
      };
    })
    .sort((a, b) => (SEV_RANK[b.severity ?? ''] ?? 0) - (SEV_RANK[a.severity ?? ''] ?? 0));
}

export function verdictFor(vulns: { severity: string | null }[]): 'Secure' | 'Needs changes' | 'Insecure' {
  if (!vulns.length) return 'Secure';
  return vulns.some((v) => v.severity === 'HIGH' || v.severity === 'CRITICAL') ? 'Insecure' : 'Needs changes';
}

export class SecData {
  private readonly fetchFn: Fetch;
  private readonly now: () => number;
  private readonly timeoutMs: number;
  private readonly cveFn?: (id: string) => Promise<Result>;
  private readonly resolve: (host: string) => Promise<string[]>;
  private readonly cache = new Map<string, { at: number; v: unknown }>();

  constructor(o: { fetchFn?: Fetch; now?: () => number; timeoutMs?: number; cve?: (id: string) => Promise<Result>; resolve?: (host: string) => Promise<string[]> } = {}) {
    this.fetchFn = o.fetchFn ?? fetch;
    this.now = o.now ?? Date.now;
    this.timeoutMs = o.timeoutMs ?? 12_000;
    this.cveFn = o.cve;
    this.resolve = o.resolve ?? (async (h) => [...(await dns.resolve4(h).catch(() => [])), ...(await dns.resolve6(h).catch(() => []))]);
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

  // ---- SECURITY_REVIEW_GENERAL ----
  async securityReview(q: { target?: unknown }): Promise<Result> {
    const target = str(q.target);
    if (!target) return err(400, 'target is required: a package with its version (lodash@4.17.20, django==3.2.0), a short dependency list, or a website');
    if (target.length > 2000) return err(400, 'target is too long; send a package, a short dependency list or a site');
    if (/^0x[0-9a-f]{40}$/i.test(target)) return err(422, 'Smart contract review is not covered: this miner checks packages against OSV.dev and websites for HTTPS and security headers');
    const url = /^https?:\/\//i.test(target) ? target : /^(site|website|domain|url)\b/i.test(target) ? target.replace(/^\S+\s+/, '') : null;
    if (url) return this.siteReview(url, target);
    if (/^[a-z0-9-]+(\.[a-z0-9-]+)*\.(com|org|net|gov|edu|co|uk|de|fr|nl|eu|us|ca|au|in|jp|xyz|app|dev|info|biz)$/i.test(target)) return this.siteReview(target, target);
    const deps = parseDependencyList(target);
    if (deps.length >= 2) return this.depsReview(deps.slice(0, 20), target);
    const pkg = parsePackage(target);
    if (!pkg) {
      if (/^[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(target)) return this.siteReview(target, target);
      return err(422, `"${target.slice(0, 80)}" is not a package, dependency list or website this miner can check; source code review is not covered`);
    }
    const found = await this.locate(pkg);
    if (!found) {
      if (/^[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(target)) return this.siteReview(target, target);
      return err(404, `No package "${pkg.name}"${pkg.version ? ` version ${pkg.version}` : ''} found in ${pkg.ecosystem ?? 'npm, PyPI, crates.io, RubyGems or Packagist'}`);
    }
    let vulns: ReturnType<typeof groupVulns>;
    try {
      const parts = META[`${found.ecosystem}|${found.name.toLowerCase()}`];
      vulns = parts
        ? groupVulns((await Promise.all(parts.map((n) => this.osvRaw({ ...found, name: n })))).flat())
        : await this.osv(found);
    } catch (e) {
      return err(503, `OSV.dev is unavailable right now (${(e as Error).message})`);
    }
    const verdict = verdictFor(vulns);
    const label = `${found.name}${found.version ? ` ${found.version}` : ''} (${found.ecosystem})`;
    const top = vulns.slice(0, 3).map((v) => `${v.id}${v.severity ? ` ${v.severity.toLowerCase()}` : ''}`).join(', ');
    return {
      status: 200,
      body: {
        target,
        package: found.name,
        version: found.version,
        ecosystem: found.ecosystem,
        verdict,
        vulnerability_count: vulns.length,
        issues: vulns.map((v) => v.id),
        details: vulns.slice(0, 25).map((v) => ({ id: v.id, aliases: v.ids.filter((x) => x !== v.id), severity: v.severity, summary: v.summary })),
        summary: vulns.length
          ? `${label} has ${vulns.length} known ${vulns.length === 1 ? 'vulnerability' : 'vulnerabilities'} in OSV.dev (most serious: ${top}); verdict ${verdict}.`
          : `${label} has no known vulnerabilities in OSV.dev; verdict Secure.`,
        as_of: this.asOf(),
        confidence: found.version ? 0.9 : 0.75,
        explanation: `Checked against OSV.dev, which merges the GitHub Advisory Database, PyPA, RustSec, Go and other feeds; records for the same flaw under different ids are counted once. ${found.version ? '' : `No version was given, so the latest release (${found.latest ?? 'unknown'}) was checked. `}Insecure means at least one high or critical advisory, Needs changes means only moderate or low ones.`,
        source: `https://osv.dev/list?ecosystem=${encodeURIComponent(found.ecosystem)}&q=${encodeURIComponent(found.name)}`,
      },
    };
  }

  private async osv(p: { name: string; version: string | null; ecosystem: Ecosystem }): Promise<ReturnType<typeof groupVulns>> {
    const key = `osv|${p.ecosystem}|${p.name}|${p.version}`;
    const c = this.cache.get(key);
    if (c && this.now() - c.at < 3600_000) return c.v as ReturnType<typeof groupVulns>;
    const v = groupVulns(await this.osvRaw(p));
    this.cache.set(key, { at: this.now(), v });
    return v;
  }

  private async osvRaw(p: { name: string; version: string | null; ecosystem: Ecosystem }): Promise<Osv[]> {
    const all: Osv[] = [];
    let token: string | undefined;
    for (let i = 0; i < 5; i++) {
      const r = await this.json(OSV, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ package: { name: p.name, ecosystem: p.ecosystem }, ...(p.version ? { version: p.version } : {}), ...(token ? { page_token: token } : {}) }) });
      if (r.status !== 200) throw new Error(`HTTP ${r.status}`);
      const b = r.body as { vulns?: Osv[]; next_page_token?: string };
      all.push(...(b.vulns ?? []));
      token = b.next_page_token;
      if (!token) break;
    }
    // A malware advisory (MAL-) is about a different, malicious package of that name, not this release.
    return all.filter((x) => !x.id.startsWith('MAL-'));
  }

  /** Finds which registry the package is in and whether the version exists; fills in the latest version when none was given. */
  private async locate(p: Pkg): Promise<{ name: string; version: string | null; ecosystem: Ecosystem; latest?: string } | null> {
    const order: Ecosystem[] = p.ecosystem ? [p.ecosystem] : ['npm', 'PyPI', 'crates.io', 'RubyGems', 'Packagist'];
    const results = await Promise.all(order.map((e) => this.registry(e, p.name).catch(() => null)));
    const hits = order.map((e, i) => ({ e, r: results[i] })).filter((x) => x.r);
    // "3.2.0" and "3.2" are the same release; use the registry's own spelling.
    const norm = (v: string) => v.replace(/^v/i, '').replace(/(\.0)+$/, '');
    const match = (versions: string[] | null) => (versions === null ? p.version : versions.find((v) => norm(v) === norm(p.version!)) ?? null);
    const withVersion = p.version ? hits.map((x) => ({ ...x, v: match(x.r!.versions) })).find((x) => x.v) : hits[0] && { ...hits[0], v: null };
    const pick = withVersion ?? (p.ecosystem ? { e: p.ecosystem, r: { versions: null, latest: null }, v: p.version } : null);
    if (!pick) return null;
    const latest = pick.r!.latest ?? undefined;
    return { name: pick.r && 'name' in pick.r ? (pick.r as { name: string }).name : p.name, version: pick.v ?? latest ?? null, ecosystem: pick.e, latest };
  }

  private async registry(e: Ecosystem, name: string): Promise<{ versions: string[] | null; latest: string | null; name?: string } | null> {
    const enc = encodeURIComponent;
    if (e === 'npm') {
      const r = await this.json(`https://registry.npmjs.org/${name.startsWith('@') ? `@${enc(name.slice(1))}` : enc(name)}`.replace('%2F', '/'), { headers: { accept: 'application/vnd.npm.install-v1+json' } });
      if (r.status !== 200) return null;
      const b = r.body as { versions?: Record<string, unknown>; 'dist-tags'?: { latest?: string } };
      return { versions: Object.keys(b.versions ?? {}), latest: b['dist-tags']?.latest ?? null };
    }
    if (e === 'PyPI') {
      const r = await this.json(`https://pypi.org/pypi/${enc(name)}/json`);
      if (r.status !== 200) return null;
      const b = r.body as { info?: { version?: string; name?: string }; releases?: Record<string, unknown> };
      return { versions: Object.keys(b.releases ?? {}), latest: b.info?.version ?? null, name: b.info?.name ?? name };
    }
    if (e === 'crates.io') {
      const r = await this.json(`https://crates.io/api/v1/crates/${enc(name)}`);
      if (r.status !== 200) return null;
      const b = r.body as { versions?: { num: string }[]; crate?: { max_stable_version?: string; name?: string } };
      return { versions: (b.versions ?? []).map((v) => v.num), latest: b.crate?.max_stable_version ?? null, name: b.crate?.name ?? name };
    }
    if (e === 'RubyGems') {
      const r = await this.json(`https://rubygems.org/api/v1/versions/${enc(name)}.json`);
      if (r.status !== 200 || !Array.isArray(r.body)) return null;
      const list = (r.body as { number: string; prerelease?: boolean }[]).map((v) => v);
      return { versions: list.map((v) => v.number), latest: list.find((v) => !v.prerelease)?.number ?? null };
    }
    if (e === 'Packagist') {
      if (!name.includes('/')) return null;
      const r = await this.json(`https://repo.packagist.org/p2/${name.toLowerCase()}.json`);
      if (r.status !== 200) return null;
      const list = ((r.body as { packages?: Record<string, { version: string }[]> })?.packages?.[name.toLowerCase()] ?? []).map((v) => v.version.replace(/^v/, ''));
      return { versions: list.flatMap((v) => [v, `v${v}`]), latest: list.find((v) => /^\d+(\.\d+)*$/.test(v)) ?? null };
    }
    // Maven, Go and NuGet: OSV knows the names; versions are not checked against the registry.
    return { versions: null, latest: null };
  }

  private async depsReview(deps: Pkg[], target: string): Promise<Result> {
    const rows = await Promise.all(
      deps.map(async (d) => {
        const f = await this.locate(d).catch(() => null);
        if (!f) return { d, f: null, v: [] as ReturnType<typeof groupVulns> };
        return { d, f, v: await this.osv(f).catch(() => [] as ReturnType<typeof groupVulns>) };
      }),
    );
    const all = rows.flatMap((r) => r.v.map((v) => ({ ...v, pkg: `${r.f!.name}@${r.f!.version}` })));
    all.sort((a, b) => (SEV_RANK[b.severity ?? ''] ?? 0) - (SEV_RANK[a.severity ?? ''] ?? 0));
    const verdict = verdictFor(all);
    const missing = rows.filter((r) => !r.f).map((r) => r.d.name);
    return {
      status: 200,
      body: {
        target,
        verdict,
        vulnerability_count: all.length,
        issues: all.map((v) => v.id),
        packages: rows.filter((r) => r.f).map((r) => ({ package: r.f!.name, version: r.f!.version, ecosystem: r.f!.ecosystem, vulnerabilities: r.v.length })),
        summary: `${rows.length - missing.length} dependencies checked against OSV.dev: ${all.length} known ${all.length === 1 ? 'vulnerability' : 'vulnerabilities'}${all.length ? ` (most serious: ${all.slice(0, 3).map((v) => `${v.id} in ${v.pkg}`).join(', ')})` : ''}; verdict ${verdict}.`,
        as_of: this.asOf(),
        confidence: missing.length ? 0.6 : 0.85,
        explanation: `Each dependency was checked against OSV.dev with its pinned version.${missing.length ? ` Not found in any registry: ${missing.join(', ')}.` : ''}`,
        source: 'https://osv.dev',
      },
    };
  }

  private async siteReview(raw: string, target: string): Promise<Result> {
    let u: URL;
    try {
      u = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`);
    } catch {
      return err(400, `"${raw}" is not a URL`);
    }
    const host = u.hostname.toLowerCase();
    const addrs = await this.resolve(host).catch(() => [] as string[]);
    if (!addrs.length) return err(404, `${host} does not resolve in DNS`);
    if (!addrs.every(isPublicIp)) return err(400, `${host} is not a public host`);
    const issues: { id: string; sev: 'HIGH' | 'MODERATE' | 'LOW' }[] = [];
    let res: Response;
    try {
      res = await this.req(`https://${host}${u.pathname}${u.search}`, { redirect: 'manual', headers: { accept: 'text/html,*/*' } });
    } catch (e) {
      const m = (e as Error & { cause?: { code?: string } }).cause?.code ?? (e as Error).message;
      if (/CERT|SSL|TLS|SELF_SIGNED|UNABLE_TO_VERIFY/i.test(m)) issues.push({ id: `Invalid TLS certificate: ${m} (CWE-295)`, sev: 'HIGH' });
      else return err(503, `${host} did not answer over HTTPS (${m})`);
      res = new Response(null, { status: 0 as unknown as 200 });
    }
    // Plain HTTP should redirect to HTTPS.
    try {
      const h = await this.req(`http://${host}/`, { redirect: 'manual', headers: { accept: 'text/html,*/*' } });
      const loc = h.headers.get('location') ?? '';
      if (h.status < 300 || h.status >= 400 || !/^https:/i.test(loc)) issues.push({ id: 'Plain HTTP not redirected to HTTPS (CWE-319)', sev: 'MODERATE' });
    } catch {
      /* port 80 closed is fine */
    }
    const hd = res.headers;
    const hsts = hd.get('strict-transport-security');
    if (!hsts) issues.push({ id: 'Missing Strict-Transport-Security header (CWE-319)', sev: 'MODERATE' });
    const csp = hd.get('content-security-policy');
    if (!csp) issues.push({ id: 'Missing Content-Security-Policy (CWE-693, OWASP A05)', sev: 'LOW' });
    if (!hd.get('x-content-type-options')) issues.push({ id: 'Missing X-Content-Type-Options: nosniff (CWE-693)', sev: 'LOW' });
    if (!hd.get('x-frame-options') && !/frame-ancestors/i.test(csp ?? '')) issues.push({ id: 'No clickjacking protection: X-Frame-Options or CSP frame-ancestors (CWE-1021)', sev: 'LOW' });
    const server = `${hd.get('server') ?? ''} ${hd.get('x-powered-by') ?? ''}`;
    if (/\d+\.\d+/.test(server)) issues.push({ id: `Server version disclosed: ${server.trim()} (CWE-200)`, sev: 'LOW' });
    const cookies = (hd as Headers & { getSetCookie?: () => string[] }).getSetCookie?.() ?? [];
    if (cookies.some((c) => !/;\s*secure/i.test(c))) issues.push({ id: 'Cookie set without Secure flag (CWE-614)', sev: 'MODERATE' });
    if (cookies.some((c) => !/;\s*httponly/i.test(c))) issues.push({ id: 'Cookie set without HttpOnly flag (CWE-1004)', sev: 'LOW' });
    const rank = { HIGH: 3, MODERATE: 2, LOW: 1 };
    issues.sort((a, b) => rank[b.sev] - rank[a.sev]);
    const verdict = issues.some((i) => i.sev === 'HIGH') ? 'Insecure' : issues.some((i) => i.sev === 'MODERATE') || issues.length >= 3 ? 'Needs changes' : 'Secure';
    return {
      status: 200,
      body: {
        target,
        site: host,
        verdict,
        vulnerability_count: issues.length,
        issues: issues.map((i) => i.id),
        summary: issues.length ? `${host}: ${issues.length} transport or header weaknesses found (${issues.slice(0, 2).map((i) => i.id.replace(/ \(.*\)$/, '')).join('; ')}); verdict ${verdict}.` : `${host} serves HTTPS with HSTS, CSP and the standard security headers; verdict Secure.`,
        as_of: this.asOf(),
        confidence: 0.7,
        explanation: `A passive check of ${host}: the TLS certificate, the HTTP to HTTPS redirect, and the response headers (HSTS, CSP, X-Content-Type-Options, frame protection, version disclosure, cookie flags). No scanning or exploitation; application flaws behind the page are not tested.`,
        source: `https://${host}/`,
      },
    };
  }
}

export const SEC_DATA_YAMLS = ['miner-vuln-triage.yaml', 'miner-security-review.yaml'] as const;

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
  route('/telegraph/miner/security-review', (q) => p.securityReview({ target: pick(q, 'target', 'package', 'url') }));

  app.get('/telegraph/miner/sec-data/health', async () => ({ ok: true, intents: ['VULNERABILITY_TRIAGE_GENERAL', 'SECURITY_REVIEW_GENERAL'], auth: 'none' }));

  for (const f of SEC_DATA_YAMLS) {
    app.get(`/telegraph/${f}`, async (_req, reply) => {
      const y = opts.yamls[f];
      if (!y) return reply.code(404).send({ error: `No ${f} on this deployment` });
      return reply.type('text/yaml; charset=utf-8').send(y);
    });
  }
}
