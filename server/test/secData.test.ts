import { describe, expect, it } from 'vitest';
import { SecData } from '../src/telegraph/secData.js';

const NOW = Date.parse('2026-12-29T12:00:00Z');
const fake = (h: (url: string, body?: string) => unknown) =>
  (async (url: string | URL, init?: RequestInit) => {
    const out = h(String(url), init?.body ? String(init.body) : undefined);
    if (out === undefined) return new Response('{}', { status: 404 });
    return new Response(JSON.stringify(out), { status: 200 });
  }) as typeof fetch;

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
