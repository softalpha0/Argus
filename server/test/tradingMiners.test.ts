import { describe, expect, it } from 'vitest';
import { RouteData, isEthUsdc, quoterCall } from '../src/telegraph/routeData.js';
import { WashData, verdict, washStats, type Trade } from '../src/telegraph/washData.js';
import { ResearchData, abstractText, pick } from '../src/telegraph/researchData.js';

const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status });

describe('execution route', () => {
  it('recognises the ETH to USDC pair and builds the quoter call', () => {
    expect(isEthUsdc('ETH/USDC')).toBe(true);
    expect(isEthUsdc('sell 1 WETH for USDC')).toBe(true);
    expect(isEthUsdc('USDC/ETH')).toBe(false);
    const c = quoterCall(10n ** 18n, 500);
    expect(c.slice(0, 10)).toBe('0xc6a5026a');
    expect(c.length).toBe(10 + 64 * 5);
    expect(c.slice(10 + 64 * 3, 10 + 64 * 4)).toBe('1f4'.padStart(64, '0'));
  });
  it('answers with the highest quote and keeps the rest', async () => {
    const amt = (n: number) => `0x${n.toString(16).padStart(64, '0')}${'0'.repeat(64 * 3)}`;
    const r = await new RouteData({
      fetchFn: (async (url: string | URL, init?: RequestInit) => {
        const u = String(url);
        if (u.includes('kyberswap')) return json({ data: { routeSummary: { amountOut: '1580000000', route: [[{ exchange: 'uniswapv3' }]] } } });
        if (u.includes('paraswap')) return json({ priceRoute: { destAmount: '1581000000', bestRoute: [{ swaps: [{ swapExchanges: [{ exchange: 'titan' }] }] }] } });
        const fee = String(init?.body).includes('1f4'.padStart(64, '0')) ? 500 : 3000;
        return json({ result: amt(fee === 500 ? 1579000000 : 1575000000) });
      }) as typeof fetch,
    }).route({ pair: 'ETH/USDC' });
    expect(r.body).toMatchObject({ amount_out: 1581000000, best_venue: 'ParaSwap', route: 'titan' });
    expect((r.body.quotes as unknown[]).length).toBe(4);
    expect(r.body.venue_spread_bps).toBeCloseTo(37.94, 1);
  });
  it('refuses other pairs and reports a total outage', async () => {
    const down = new RouteData({ fetchFn: (async () => json({}, 500)) as typeof fetch });
    expect((await down.route({ pair: 'BTC/USDT' })).status).toBe(422);
    expect((await down.route({ pair: 'ETH/USDC' })).status).toBe(503);
  });
});

describe('wash trading', () => {
  const t = (from: string, kind: 'buy' | 'sell', usd: number, block: number): Trade => ({ from, kind, usd, block, tx: `${from}${block}${kind}` });
  it('measures round trips, same-block flips and concentration', () => {
    const s = washStats([t('a', 'buy', 100, 1), t('a', 'sell', 100, 1), t('b', 'buy', 50, 2), t('c', 'sell', 50, 3)]);
    expect(s).toMatchObject({ trades: 4, wallets: 3, volumeUsd: 300, roundTripUsd: 200, washPct: 66.67, sameBlockFlips: 1, top5Pct: 100 });
    expect(s.topWallet).toMatchObject({ address: 'a', buys: 1, sells: 1 });
  });
  it('grades the verdict', () => {
    const base = { trades: 300, wallets: 100, volumeUsd: 50_000, roundTripUsd: 0, sameBlockFlips: 0, sameBlockUsd: 0, anomalousPct: 0 };
    expect(verdict({ ...base, washPct: 75, top5Pct: 30 })).toBe('wash_trading');
    expect(verdict({ ...base, washPct: 40, top5Pct: 65 })).toBe('likely_wash_trading');
    expect(verdict({ ...base, washPct: 20, top5Pct: 40 })).toBe('organic');
    expect(verdict({ ...base, trades: 5, volumeUsd: 50, washPct: 0, top5Pct: 100 })).toBe('inconclusive');
    expect(verdict({ ...base, trades: 4, volumeUsd: 2_000_000, washPct: 100, top5Pct: 100 })).toBe('likely_wash_trading');
  });
  it('resolves the deepest pool and reports it', async () => {
    const trades = Array.from({ length: 40 }, (_, i) => ({ attributes: { tx_from_address: i % 2 ? '0xA' : `0x${i}`, kind: i % 4 === 1 ? 'sell' : 'buy', volume_in_usd: '100', block_number: i, tx_hash: `0x${i}` } }));
    const w = new WashData({
      backoffMs: 1,
      fetchFn: (async (url: string | URL) => {
        const u = String(url);
        if (u.includes('/search/pools'))
          return json({ data: [
            { id: 'base_0xthin', attributes: { name: 'PEPE / WETH', address: '0xthin', reserve_in_usd: '1000', volume_usd: { h24: '9000000' } } },
            { id: 'eth_0xdeep', attributes: { name: 'PEPE / WETH', address: '0xdeep', reserve_in_usd: '20000000', volume_usd: { h24: '500000' } } },
          ] });
        if (u.includes('/eth/pools/0xdeep/trades')) return json({ data: trades });
        return json({}, 404);
      }) as typeof fetch,
    });
    const r = await w.detect({ subject: 'PEPE' });
    expect(r.status).toBe(200);
    expect(r.body.pool).toMatchObject({ network: 'eth', address: '0xdeep' });
    expect(['wash_trading', 'likely_wash_trading', 'inconclusive', 'organic']).toContain(r.body.verdict);
    expect(typeof r.body.summary).toBe('string');
    expect((await w.detect({})).status).toBe(400);
  });
});

describe('research', () => {
  it('rebuilds OpenAlex abstracts', () => {
    expect(abstractText({ caffeine: [0], reduces: [1], sleep: [2] })).toBe('caffeine reduces sleep');
  });
  it('opens with the subject article and adds matching sentences and a paper finding', () => {
    const docs = [
      { title: 'Inflation', url: 'w1', kind: 'wikipedia' as const, text: 'In economics, inflation is an increase in the average price of goods and services. Demand-pull inflation is caused when aggregate demand grows faster than supply in the economy. The weather was mild across the region that year and nothing else happened.' },
      { title: 'Money supply', url: 'w2', kind: 'wikipedia' as const, text: 'The money supply is the total volume of money held by the public at a particular point in time.' },
      { title: 'Paper (2020)', url: 'p1', kind: 'paper' as const, text: 'We found that money growth causes inflation over long horizons in most of the countries studied here.' },
    ];
    const got = pick(docs, 'What causes inflation?').map((c) => c.doc.url + ':' + c.text.slice(0, 20));
    expect(got[0]).toBe('w1:In economics, inflat');
    expect(got).toContain('w1:Demand-pull inflatio');
    expect(got.some((g) => g.startsWith('p1:'))).toBe(true);
    expect(got.some((g) => g.includes('weather'))).toBe(false);
  });
  it('answers end to end from mocked sources', async () => {
    const r = await new ResearchData({
      fetchFn: (async (url: string | URL) => {
        const u = String(url);
        if (u.includes('list=search')) return json({ query: { search: [{ title: 'Inflation' }] } });
        if (u.includes('prop=extracts')) return json({ query: { pages: { 1: { title: 'Inflation', extract: 'In economics, inflation is an increase in the average price of goods and services.\nCauses\nDemand-pull inflation is caused when aggregate demand grows faster than supply.' } } } });
        if (u.includes('openalex')) return json({ results: [] });
        return json({}, 404);
      }) as typeof fetch,
    }).ask({ question: 'What causes inflation?' });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ source_count: 1, sources: ['https://en.wikipedia.org/wiki/Inflation'] });
    expect(r.body.answer).toContain('Demand-pull inflation');
    expect(r.body.answer).not.toContain('Causes Demand');
    expect(String(r.body.brief).length).toBeLessThanOrEqual(80);
  });
});
