import { describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { Desk } from '../src/desk/Desk.js';
import type { DeskLimits } from '../src/desk/guardrails.js';
import { makeJobs } from './uniswapHelpers.js';

const limits: DeskLimits = { maxTradeUsd: 10, dailyUsd: 50, maxSlippageBps: 100, approvalAboveUsd: 8, cooldownSec: 90, targetSplit: 0.5, driftPct: 5 };
const config = loadConfig({ STRIKE_ENV: 'testnet' });

describe('GET /api/desk/feed', () => {
  it('says disabled when there is no Desk', async () => {
    const app = await buildApp(config, { logger: false });
    const r = await app.inject('/api/desk/feed');
    expect(r.json()).toEqual({ enabled: false, decisions: [] });
  });

  it('lists decisions newest first, with the execution slices, links and both hashes', async () => {
    const jobs = makeJobs();
    let reply: Record<string, unknown> = { action: 'trade', tokenIn: 'USDC', amountIn: '7.5', slices: 3, deadlineSec: 90, maxSlippageBps: 100, reason: 'WETH 20% vs 50%.' };
    const desk = new Desk({
      jobs,
      market: { balances: async () => ({ USDC: 20, WETH: 0.002 }), wethUsd: async () => 2500 },
      llm: { model: 'fake-claude', complete: async () => ({ text: JSON.stringify(reply), stopReason: 'end_turn' }) },
      limits,
      owner: '0xf76BA6280aAda755b3Be5e3d50ff8FE6e17E3BF5',
      intervalSec: 90,
    });
    const trade = await desk.cycle();
    await jobs.idle();
    reply = { action: 'wait', tokenIn: 'NONE', amountIn: '0', slices: 0, deadlineSec: 0, maxSlippageBps: 0, reason: 'Cooling down.' };
    await new Promise((r) => setTimeout(r, 5)); // distinct timestamps
    const wait = await desk.cycle();

    const app = await buildApp(config, { logger: false, desk, uniswap: { jobs, allowed: () => false } });
    const feed = (await app.inject('/api/desk/feed')).json();
    expect(feed).toMatchObject({ enabled: true, model: 'fake-claude', wallet: '0xf76BA6280aAda755b3Be5e3d50ff8FE6e17E3BF5', intervalSec: 90, running: false, limits: { maxTradeUsd: 10 } });
    expect(feed.decisions.map((x: { id: string }) => x.id)).toEqual([wait.id, trade.id]);
    expect(feed.decisions[0].execution).toBeNull();
    const t = feed.decisions[1];
    expect(t.hash.value).toBe(trade.hash.value);
    expect(t.outcome).toMatchObject({ state: 'done', outcome: 'filled' });
    expect(t.execution.view).toMatchObject({ venue: 'uniswap', source: 'desk', slicesDone: 3 });
    expect(t.execution.receipt.hash).toBe(t.outcome.receiptHash);
    expect(t.execution.receipt.slices).toHaveLength(3);
    expect(t.execution.receipt.slices[0].fill.txUrl).toMatch(/^https:\/\/sepolia\.basescan\.org\/tx\/0x/);

    const one = (await app.inject(`/api/desk/decisions/${trade.id}`)).json();
    expect(one.decision.id).toBe(trade.id);
    expect(one.receipt.hash.value).toBe(t.outcome.receiptHash);
    expect((await app.inject('/api/desk/decisions/dsk_nope')).statusCode).toBe(404);
    expect((await app.inject('/api/desk/feed?limit=1')).json().decisions).toHaveLength(1);
  });
});
