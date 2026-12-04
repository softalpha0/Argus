import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { FileDocStore } from '../src/db/DocStore.js';
import { Desk, type DeskMarket } from '../src/desk/Desk.js';
import { UniswapJobs } from '../src/uniswap/jobs.js';
import type { DeskLimits } from '../src/desk/guardrails.js';
import { verifyDecision } from '../src/desk/log.js';
import type { LlmClient } from '../src/desk/propose.js';
import { TOKENS, makeJobs } from './uniswapHelpers.js';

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

describe('Desk: decision expiry', () => {
  it('a decision that is too old when it reaches the executor is logged as expired, nothing runs', async () => {
    const t = 1_800_000_000_000;
    const jobs = makeJobs({ now: () => t });
    // The cycle started 61 s before the executor saw the order (a slow LLM call, say).
    const desk = new Desk({ jobs, market, llm: reply(TRADE), limits, owner: '0xf76BA6280aAda755b3Be5e3d50ff8FE6e17E3BF5', intervalSec: 3600, now: () => t - 61_000 });
    const d = await desk.cycle();
    expect(d.guardrails!.verdict).toBe('allow');
    expect(d.action).toEqual({ type: 'expired', message: 'Decision is 61s old, over the 60s limit; not executed' });
    expect(verifyDecision(d).ok).toBe(true);
    expect(jobs.list()).toEqual([]);
    expect(desk.haltState().consecutiveFailures).toBe(0); // a refusal is not a failed execution
  });
});

describe('Desk: kill switch', () => {
  const lim = { ...limits, cooldownSec: 0 };
  /** Jobs whose venue fails (gas) until `ok` is set. */
  function flakyJobs() {
    const state = { ok: false };
    const jobs = new UniswapJobs({
      tokens: TOKENS,
      wallet: '0xf76BA6280aAda755b3Be5e3d50ff8FE6e17E3BF5',
      chainId: 84532,
      network: 'base-sepolia',
      explorer: 'x',
      feeBps: 2,
      maxOrderUsd: 10,
      sleep: async () => {},
      makeVenue: () => ({
        txs: [],
        approveV3For: async () => {
          if (!state.ok) throw new Error('insufficient funds for gas');
        },
        quote: async (a) => ({ amountIn: a, amountOut: a * 400_000_000n, source: 'uniswap-v3' }),
        execute: async (q) => ({ txHash: `0x${'1'.repeat(64)}`, amountIn: q.amountIn, amountOut: q.amountOut }),
      }),
    });
    return { jobs, state };
  }
  const deskWith = (jobs: UniswapJobs, dir?: string) =>
    new Desk({ jobs, market, llm: reply(TRADE), limits: lim, owner: '0xf76BA6280aAda755b3Be5e3d50ff8FE6e17E3BF5', intervalSec: 3600, killAfter: 3, db: dir ? new FileDocStore(dir) : undefined });

  it('halts after 3 failed executions in a row, stays halted after a restart, and only a reset clears it', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-kill-'));
    const { jobs } = flakyJobs();
    const desk = deskWith(jobs, dir);
    await desk.init();
    for (let i = 0; i < 3; i++) {
      expect((await desk.cycle()).action.type).toBe('execution_started');
      await jobs.idle();
    }
    await new Promise((r) => setImmediate(r)); // let the last outcome land
    expect(desk.haltState()).toMatchObject({ consecutiveFailures: 3, halted: true, reason: '3 failed executions in a row (last: insufficient funds for gas)' });
    expect(desk.info()).toMatchObject({ halted: true, killAfter: 3 });

    // Halted: nothing is asked or started.
    const d = await desk.cycle();
    expect(d).toMatchObject({ llm: null, proposal: null, action: { type: 'halted' } });
    expect(jobs.list()).toHaveLength(3);
    desk.start();
    expect(desk.isRunning).toBe(false);

    // Survives a restart.
    const again = deskWith(flakyJobs().jobs, dir);
    await again.init();
    expect(again.haltState().halted).toBe(true);

    // A person clears it.
    await again.resetHalt();
    const fresh = deskWith(flakyJobs().jobs, dir);
    await fresh.init();
    expect(fresh.haltState()).toEqual({ consecutiveFailures: 0, halted: false, reason: null, at: null });
  });

  it('a successful execution resets the count', async () => {
    const { jobs, state } = flakyJobs();
    const desk = deskWith(jobs);
    for (let i = 0; i < 2; i++) {
      await desk.cycle();
      await jobs.idle();
    }
    await new Promise((r) => setImmediate(r));
    expect(desk.haltState().consecutiveFailures).toBe(2);
    state.ok = true;
    await desk.cycle();
    await jobs.idle();
    await new Promise((r) => setImmediate(r));
    expect(desk.haltState()).toMatchObject({ consecutiveFailures: 0, halted: false });
  });

  it('stops a running loop when it halts', async () => {
    const { jobs } = flakyJobs();
    const desk = new Desk({ jobs, market, llm: reply(TRADE), limits: lim, owner: '0xf76BA6280aAda755b3Be5e3d50ff8FE6e17E3BF5', intervalSec: 0, killAfter: 1 });
    const halted = new Promise((r) => desk.once('halted', r));
    desk.start();
    await halted;
    expect(desk.isRunning).toBe(false);
  });
});
