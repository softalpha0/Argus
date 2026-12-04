import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { FileDocStore } from '../src/db/DocStore.js';
import { Desk, type DeskMarket } from '../src/desk/Desk.js';
import type { DeskLimits } from '../src/desk/guardrails.js';
import { verifyDecision } from '../src/desk/log.js';
import type { LlmClient } from '../src/desk/propose.js';
import { makeJobs } from './uniswapHelpers.js';

const limits: DeskLimits = { maxTradeUsd: 10, dailyUsd: 50, maxSlippageBps: 100, approvalAboveUsd: 8, cooldownSec: 90, targetSplit: 0.5, driftPct: 5 };
// 20 USDC + 0.002 WETH at $2500 -> WETH 20% of $25.
const market: DeskMarket = { balances: async () => ({ USDC: 20, WETH: 0.002 }), wethUsd: async () => 2500 };

const reply = (o: Record<string, unknown>): LlmClient => ({
  model: 'fake-claude',
  complete: async () => ({ text: JSON.stringify(o), stopReason: 'end_turn' }),
});
const TRADE = { action: 'trade', tokenIn: 'USDC', amountIn: '7.5', slices: 3, deadlineSec: 90, maxSlippageBps: 100, reason: 'WETH 20% vs 50%.' };
const WAIT = { action: 'wait', tokenIn: 'NONE', amountIn: '0', slices: 0, deadlineSec: 0, maxSlippageBps: 0, reason: 'Balanced.' };

function makeDesk(o: { llm?: LlmClient; market?: DeskMarket; dir?: string; confirm?: () => Promise<boolean> } = {}) {
  const jobs = makeJobs({ dir: o.dir });
  const desk = new Desk({
    jobs,
    market: o.market ?? market,
    llm: o.llm ?? reply(TRADE),
    limits,
    owner: '0xf76BA6280aAda755b3Be5e3d50ff8FE6e17E3BF5',
    intervalSec: 3600,
    db: o.dir ? new FileDocStore(o.dir) : undefined,
    confirm: o.confirm,
  });
  return { desk, jobs };
}

describe('Desk cycle', () => {
  it('trade: LLM proposes, guardrails allow, a Uniswap execution runs, the decision gets its outcome', async () => {
    const { desk, jobs } = makeDesk();
    const d = await desk.cycle();
    expect(d.id).toMatch(/^dsk_[0-9a-f]{16}$/);
    expect(d.snapshot).toMatchObject({ balances: { USDC: 20, WETH: 0.002 }, usd: { USDC: 20, WETH: 5, total: 25 }, wethSharePct: 20, targetSharePct: 50, busy: false });
    expect(d.llm).toMatchObject({ model: 'fake-claude', source: 'llm', error: null });
    expect(d.guardrails!.verdict).toBe('allow');
    expect(d.tradeUsd).toBe(7.5);
    expect(d.action.type).toBe('execution_started');
    expect(verifyDecision(d).ok).toBe(true);

    await jobs.idle();
    const after = desk.get(d.id)!;
    const id = (d.action as { executionId: string }).executionId;
    const job = jobs.get(id)!;
    expect(job.view).toMatchObject({ source: 'desk', state: 'done', outcome: 'filled', amountIn: '7.5', tokenIn: 'USDC' });
    expect(after.outcome).toMatchObject({ state: 'done', outcome: 'filled', filledIn: '7.5', receiptHash: job.receipt!.hash.value });
    expect(verifyDecision(after).ok).toBe(true); // the outcome is outside the hash
    expect(desk.spentTodayUsd()).toBe(7.5);
  });

  it('wait: logged, nothing started', async () => {
    const { desk, jobs } = makeDesk({ llm: reply(WAIT) });
    const d = await desk.cycle();
    expect(d).toMatchObject({ proposal: { action: 'wait', reason: 'Balanced.' }, guardrails: null, action: { type: 'none' } });
    expect(jobs.list()).toEqual([]);
  });

  it('blocked: an oversized trade is logged with the failed checks, nothing started', async () => {
    const { desk, jobs } = makeDesk({ llm: reply({ ...TRADE, amountIn: '20' }) });
    const d = await desk.cycle();
    expect(d.guardrails!.verdict).toBe('blocked');
    expect(d.guardrails!.summary).toBe('Blocked by max trade size: $20.00 vs limit $10.00');
    expect(d.action).toEqual({ type: 'none' });
    expect(jobs.list()).toEqual([]);
  });

  it('needs approval: logged, nothing started', async () => {
    const { desk, jobs } = makeDesk({ llm: reply({ ...TRADE, amountIn: '9' }), market: { balances: async () => ({ USDC: 30, WETH: 0.002 }), wethUsd: async () => 2500 } });
    const d = await desk.cycle();
    expect(d.guardrails!.verdict).toBe('needs_approval');
    expect(jobs.list()).toEqual([]);
  });

  it('the operator can say no before a trade starts', async () => {
    const { desk, jobs } = makeDesk({ confirm: async () => false });
    const d = await desk.cycle();
    expect(d.guardrails!.verdict).toBe('allow');
    expect(d.action).toEqual({ type: 'declined_by_operator' });
    expect(jobs.list()).toEqual([]);
  });

  it('LLM failure means wait, logged with the error', async () => {
    const { desk } = makeDesk({ llm: { model: 'm', complete: async () => ({ text: 'not json', stopReason: 'end_turn' }) } });
    const d = await desk.cycle();
    expect(d.llm).toMatchObject({ source: 'fallback', error: 'the LLM reply was not valid JSON' });
    expect(d.action).toEqual({ type: 'none' });
  });

  it('wallet or price read failure is logged as an error, the LLM is not asked', async () => {
    let asked = false;
    const { desk } = makeDesk({
      market: { balances: async () => { throw new Error('RPC timeout'); }, wethUsd: async () => 2500 },
      llm: { model: 'm', complete: async () => { asked = true; return { text: '{}', stopReason: 'end_turn' }; } },
    });
    const d = await desk.cycle();
    expect(d.action).toEqual({ type: 'error', message: 'could not read the wallet or price: RPC timeout' });
    expect(asked).toBe(false);
    expect(verifyDecision(d).ok).toBe(true);
  });

  it('the next cycle right after a trade is blocked by the cooldown', async () => {
    const { desk, jobs } = makeDesk();
    await desk.cycle();
    await jobs.idle();
    const d = await desk.cycle();
    expect(d.guardrails!.verdict).toBe('blocked');
    expect(d.guardrails!.summary).toMatch(/^Blocked by cooldown: \d+s since last trade vs 90s$/);
  });

  it('concurrent calls share one cycle', async () => {
    const { desk } = makeDesk({ llm: reply(WAIT) });
    const [a, b] = await Promise.all([desk.cycle(), desk.cycle()]);
    expect(a.id).toBe(b.id);
    expect(desk.list()).toHaveLength(1);
  });

  it('a changed decision no longer verifies', async () => {
    const { desk } = makeDesk({ llm: reply({ ...TRADE, amountIn: '20' }) });
    const d = JSON.parse(JSON.stringify(await desk.cycle()));
    expect(verifyDecision(d).ok).toBe(true);
    d.guardrails.verdict = 'allow';
    expect(verifyDecision(d).ok).toBe(false);
  });

  it('decisions survive a restart, with the cooldown and daily spend', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-desk-'));
    const first = makeDesk({ dir });
    const d = await first.desk.cycle();
    await first.jobs.idle();
    const again = makeDesk({ dir, llm: reply(TRADE) });
    await again.desk.init();
    expect(again.desk.get(d.id)!.outcome!.outcome).toBe('filled');
    expect(again.desk.spentTodayUsd()).toBe(7.5);
    const next = await again.desk.cycle();
    expect(next.guardrails!.summary).toMatch(/^Blocked by cooldown/);
  });
});

describe('Desk loop', () => {
  it('start runs a cycle at once, stop ends the loop', async () => {
    const { desk } = makeDesk({ llm: reply(WAIT) });
    const got = new Promise((r) => desk.once('decision', r));
    desk.start();
    expect(desk.isRunning).toBe(true);
    await got;
    desk.stop();
    expect(desk.isRunning).toBe(false);
    expect(desk.list()).toHaveLength(1);
  });
});
