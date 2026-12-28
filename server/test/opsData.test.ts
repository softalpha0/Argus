import { describe, expect, it } from 'vitest';
import { OpsData, chainList, slaWindow } from '../src/telegraph/opsData.js';

const NOW = Date.parse('2026-12-28T12:00:00Z');
const fake = (h: (url: string, body?: string) => unknown) =>
  (async (url: string | URL, init?: RequestInit) => {
    const out = h(String(url), init?.body ? String(init.body) : undefined);
    if (out === undefined) return new Response('{}', { status: 404 });
    return new Response(JSON.stringify(out), { status: 200 });
  }) as typeof fetch;
const ops = (h: (url: string, body?: string) => unknown) => new OpsData({ fetchFn: fake(h), now: () => NOW });

describe('helpers', () => {
  it('reads periods', () => {
    expect(slaWindow('last 30 days', NOW)[2]).toBe('last 30 days');
    expect(slaWindow('past week', NOW)[2]).toBe('last 7 days');
    expect(slaWindow('November 2026', NOW).slice(0, 2)).toEqual([Date.UTC(2026, 10, 1), Date.UTC(2026, 11, 1)]);
    expect(slaWindow('', NOW)[2]).toBe('last 30 days');
  });
  it('lists chains in order', () => {
    expect(chainList('Ethereum to Arbitrum')).toEqual(['ethereum', 'arbitrum']);
    expect(chainList('base, eth and op')).toEqual(['base', 'ethereum', 'optimism']);
  });
});

describe('sla', () => {
  const incidents = {
    page: { name: 'GitHub' },
    incidents: [
      { name: 'Actions down', impact: 'critical', created_at: '2026-12-20T10:00:00Z', resolved_at: '2026-12-20T11:00:00Z', components: [{ name: 'Actions' }] },
      { name: 'Pages slow', impact: 'major', created_at: '2026-12-21T10:00:00Z', resolved_at: '2026-12-21T12:00:00Z', components: [{ name: 'Pages' }] },
      { name: 'Search degraded', impact: 'minor', created_at: '2026-12-22T10:00:00Z', resolved_at: '2026-12-22T20:00:00Z', components: [{ name: 'Search' }] },
    ],
  };
  it('scores outages the Statuspage way', async () => {
    const r = await ops((u) => (u.includes('githubstatus.com/api/v2/incidents') ? incidents : undefined)).sla({ service: 'GitHub', period: 'last 30 days' });
    // 60 min in full + 120 min at 30% = 96 min of 43,200
    expect(r.body).toMatchObject({ downtime_minutes: 96, compliant: false });
    expect(r.body.uptime_pct).toBeCloseTo(99.7778, 3);
  });
  it('narrows to a named component', async () => {
    const r = await ops((u) => (u.includes('incidents') ? incidents : undefined)).sla({ service: 'GitHub Pages', period: 'last 30 days' });
    expect(r.body).toMatchObject({ component: 'Pages', downtime_minutes: 36 });
  });
  it('404s for an unknown service', async () => {
    expect((await ops(() => undefined).sla({ service: 'Nonexistent Thing', period: 'last 30 days' })).status).toBe(404);
  });
});

describe('cross-chain', () => {
  const tx = `0x${'ab'.repeat(32)}`;
  it('reads a LayerZero transfer', async () => {
    const r = await ops((u) => (u.includes('layerzero') ? { data: [{ status: { name: 'DELIVERED' }, pathway: { sender: { chain: 'ethereum' }, receiver: { chain: 'arbitrum' } } }] } : undefined)).crossChain({ reference: tx, chains: 'ethereum to arbitrum' });
    expect(r.body).toMatchObject({ consistent: true, chains: ['ethereum', 'arbitrum'] });
  });
  it('reads a Wormhole transfer awaiting redeem', async () => {
    const r = await ops((u) => (u.includes('wormholescan') ? { operations: [{ sourceChain: { chainId: 2, status: 'confirmed' }, targetChain: null, content: { standarizedProperties: { toChain: 30 } } }] } : undefined)).crossChain({ reference: tx, chains: '' });
    expect(r.body).toMatchObject({ consistent: false, chains: ['ethereum', 'base'] });
  });
  it('compares contract bytecode across chains', async () => {
    const r = await ops((_u, body) => (body ? { result: '0x6080' } : undefined)).crossChain({ reference: `0x${'cA11'.repeat(10)}`, chains: 'ethereum, base' });
    expect(r.body).toMatchObject({ consistent: true, deployed_on: ['ethereum', 'base'] });
  });
  it('rejects a reference that is neither', async () => {
    expect((await ops(() => undefined).crossChain({ reference: 'hello', chains: 'eth' })).status).toBe(400);
  });
});
