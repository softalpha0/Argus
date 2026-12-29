import { describe, expect, it } from 'vitest';
import { SecData, groupVulns, parseDependencyList, parsePackage, verdictFor } from '../src/telegraph/secData.js';

const NOW = Date.parse('2026-12-29T12:00:00Z');
const fake = (h: (url: string, body?: string) => unknown) =>
  (async (url: string | URL, init?: RequestInit) => {
    const out = h(String(url), init?.body ? String(init.body) : undefined);
    if (out === undefined) return new Response('{}', { status: 404 });
    return new Response(JSON.stringify(out), { status: 200 });
  }) as typeof fetch;

describe('package parsing', () => {
  it('reads common spellings', () => {
    expect(parsePackage('lodash@4.17.20')).toEqual({ name: 'lodash', version: '4.17.20', ecosystem: null });
    expect(parsePackage('django==3.2.0')).toMatchObject({ name: 'django', version: '3.2.0' });
    expect(parsePackage('npm package express version 4.17.1')).toEqual({ name: 'express', version: '4.17.1', ecosystem: 'npm' });
    expect(parsePackage('org.apache.logging.log4j:log4j-core:2.14.1')).toEqual({ name: 'org.apache.logging.log4j:log4j-core', version: '2.14.1', ecosystem: 'Maven' });
    expect(parsePackage('pkg:pypi/pyyaml@5.3')).toEqual({ name: 'pyyaml', version: '5.3', ecosystem: 'PyPI' });
    expect(parsePackage('github.com/gin-gonic/gin v1.6.0')).toEqual({ name: 'github.com/gin-gonic/gin', version: 'v1.6.0', ecosystem: 'Go' });
    expect(parsePackage('@babel/traverse@7.22.0')).toEqual({ name: '@babel/traverse', version: '7.22.0', ecosystem: 'npm' });
    expect(parsePackage('rails 5.2.0')).toEqual({ name: 'rails', version: '5.2.0', ecosystem: 'RubyGems' });
  });
  it('reads dependency lists', () => {
    expect(parseDependencyList('requests==2.19.0, flask==0.12')).toHaveLength(2);
    expect(parseDependencyList('{"lodash": "^4.17.20", "axios": "0.21.0"}')).toEqual([
      { name: 'lodash', version: '4.17.20', ecosystem: 'npm' },
      { name: 'axios', version: '0.21.0', ecosystem: 'npm' },
    ]);
  });
});

describe('advisories', () => {
  it('counts one flaw once across GHSA, PYSEC and CVE ids', () => {
    const g = groupVulns([
      { id: 'PYSEC-2021-1', aliases: ['CVE-2021-1'] },
      { id: 'GHSA-aaaa', aliases: ['CVE-2021-1'], database_specific: { severity: 'HIGH' } },
      { id: 'GHSA-bbbb', aliases: ['CVE-2021-2'], database_specific: { severity: 'LOW' } },
    ]);
    expect(g.map((x) => [x.id, x.severity])).toEqual([['CVE-2021-1', 'HIGH'], ['CVE-2021-2', 'LOW']]);
  });
  it('gives a verdict by the worst severity', () => {
    expect(verdictFor([])).toBe('Secure');
    expect(verdictFor([{ severity: 'MODERATE' }])).toBe('Needs changes');
    expect(verdictFor([{ severity: 'LOW' }, { severity: 'CRITICAL' }])).toBe('Insecure');
  });
});

describe('security review', () => {
  it('checks a release against OSV', async () => {
    const x = new SecData({
      now: () => NOW,
      fetchFn: fake((u, body) => {
        if (u.includes('registry.npmjs.org/lodash')) return { versions: { '4.17.20': {}, '4.17.21': {} }, 'dist-tags': { latest: '4.17.21' } };
        if (u.includes('api.osv.dev')) {
          expect(JSON.parse(body!)).toMatchObject({ package: { name: 'lodash', ecosystem: 'npm' }, version: '4.17.20' });
          return { vulns: [{ id: 'GHSA-35jh', aliases: ['CVE-2021-23337'], database_specific: { severity: 'HIGH' } }, { id: 'GHSA-29mw', aliases: ['CVE-2020-28500'], database_specific: { severity: 'MODERATE' } }] };
        }
        return undefined;
      }),
    });
    const r = await x.securityReview({ target: 'lodash@4.17.20' });
    expect(r.body).toMatchObject({ verdict: 'Insecure', vulnerability_count: 2, issues: ['CVE-2021-23337', 'CVE-2020-28500'], ecosystem: 'npm' });
  });
  it('matches 3.2.0 to the registry release 3.2', async () => {
    const x = new SecData({
      fetchFn: fake((u, body) => (u.includes('pypi.org/pypi/django') ? { info: { name: 'Django', version: '5.1' }, releases: { '3.2': [], '5.1': [] } } : u.includes('api.osv.dev') ? (JSON.parse(body!).version === '3.2' ? { vulns: [] } : undefined) : undefined)),
    });
    expect((await x.securityReview({ target: 'django==3.2.0' })).body).toMatchObject({ package: 'Django', version: '3.2', verdict: 'Secure', vulnerability_count: 0 });
  });
  it('refuses a contract address and an unknown package', async () => {
    const x = new SecData({ fetchFn: fake(() => undefined) });
    expect((await x.securityReview({ target: '0x' + 'a'.repeat(40) })).status).toBe(422);
    expect((await x.securityReview({ target: 'no-such-pkg-zz 1.0.0' })).status).toBe(404);
  });
  it('flags missing headers on a site', async () => {
    const x = new SecData({
      resolve: async () => ['93.184.216.34'],
      fetchFn: (async (url: string | URL) => (String(url).startsWith('http://') ? new Response('', { status: 200 }) : new Response('', { status: 200, headers: { server: 'nginx/1.18.0' } }))) as typeof fetch,
    });
    const r = await x.securityReview({ target: 'https://example.com' });
    expect(r.body.verdict).toBe('Needs changes');
    expect(r.body.issues).toEqual(expect.arrayContaining(['Plain HTTP not redirected to HTTPS (CWE-319)', 'Missing Strict-Transport-Security header (CWE-319)', 'Server version disclosed: nginx/1.18.0 (CWE-200)']));
  });
  it('refuses a private host', async () => {
    const x = new SecData({ resolve: async () => ['10.0.0.5'], fetchFn: fake(() => undefined) });
    expect((await x.securityReview({ target: 'https://intranet.example.com' })).status).toBe(400);
  });
});

describe('cve triage', () => {
  it('adds EPSS and the KEV flag to the NVD score', async () => {
    const x = new SecData({
      now: () => NOW,
      cve: async () => ({ status: 200, body: { cvss_score: 10, cvss_version: '3.1', severity: 'CRITICAL', confidence: 1, explanation: 'the NVD.' } }),
      fetchFn: fake((u) => (u.includes('epss') ? { data: [{ epss: '0.97', percentile: '0.99' }] } : u.includes('cisa.gov') ? { vulnerabilities: [{ cveID: 'CVE-2021-44228' }] } : undefined)),
    });
    const r = await x.vulnTriage({ cve_id: 'cve-2021-44228' });
    expect(r.body).toMatchObject({ cve_id: 'CVE-2021-44228', cvss_base_score: 10, epss_probability: 0.97, known_exploited: true, priority: 'urgent' });
  });
  it('passes through a missing CVE', async () => {
    const x = new SecData({ cve: async () => ({ status: 404, body: { error: 'no score' } }), fetchFn: fake(() => undefined) });
    expect((await x.vulnTriage({ cve_id: 'CVE-2099-0001' })).status).toBe(404);
    expect((await x.vulnTriage({ cve_id: 'nope' })).status).toBe(400);
  });
});
