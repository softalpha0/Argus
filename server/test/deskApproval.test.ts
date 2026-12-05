import { describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { Desk } from '../src/desk/Desk.js';
import type { DeskLimits } from '../src/desk/guardrails.js';
import { verifyDecision } from '../src/desk/log.js';
import { makeJobs } from './uniswapHelpers.js';

const limits: DeskLimits = { maxTradeUsd: 10, dailyUsd: 50, maxSlippageBps: 100, approvalAboveUsd: 8, cooldownSec: 90, targetSplit: 0.5, driftPct: 5 };
const TRADE = { action: 'trade', tokenIn: 'USDC', amountIn: '9', slices: 3, deadlineSec: 90, maxSlippageBps: 100, reason: 'WETH low.' };
const TOKEN = 'x'.repeat(32);

function makeDesk() {
  const jobs = makeJobs();
  const clock = { now: Date.now() };
  const wallet = { USDC: 30, WETH: 0.002 };
  const desk = new Desk({
    jobs,
    market: { balances: async () => ({ ...wallet }), wethUsd: async () => 2500 },
    llm: { model: 'fake-claude', complete: async () => ({ text: JSON.stringify(TRADE), stopReason: 'end_turn' }) },
    limits,
    owner: '0xf76BA6280aAda755b3Be5e3d50ff8FE6e17E3BF5',
    intervalSec: 3600,
    now: () => clock.now,
  });
  return { desk, jobs, clock, wallet };
}

describe('Desk approval', () => {
  it('starts the trade as a new hashed decision, once only', async () => {
    const { desk, jobs } = makeDesk();
    const waiting = await desk.cycle();
    expect(desk.approvalState(waiting)).toBe('pending');
    const approved = await desk.approve(waiting.id);
    expect(approved.approvalOf).toBe(waiting.id);
    expect(approved.action.type).toBe('execution_started');
    expect(verifyDecision(approved).ok).toBe(true);
    expect(verifyDecision(desk.get(waiting.id)!).ok).toBe(true);
    expect(desk.approvalState(waiting)).toBe('used');
    await expect(desk.approve(waiting.id)).rejects.toThrow('already approved');
    await jobs.idle();
    expect(jobs.list()).toHaveLength(1);
  });

  it('two approvals at once start one trade', async () => {
    const { desk, jobs } = makeDesk();
    const waiting = await desk.cycle();
    const results = await Promise.allSettled([desk.approve(waiting.id), desk.approve(waiting.id)]);
    expect(results.map((r) => r.status)).toEqual(['fulfilled', 'rejected']);
    await jobs.idle();
    expect(jobs.list()).toHaveLength(1);
  });

  it('refuses an expired request', async () => {
    const { desk, jobs, clock } = makeDesk();
    const waiting = await desk.cycle();
    clock.now += 901_000;
    await expect(desk.approve(waiting.id)).rejects.toThrow('expired');
    expect(jobs.list()).toEqual([]);
  });

  it('runs the other guardrails again', async () => {
    const { desk, jobs, wallet } = makeDesk();
    const waiting = await desk.cycle();
    wallet.USDC = 1;
    const result = await desk.approve(waiting.id);
    expect(result.guardrails!.verdict).toBe('blocked');
    expect(jobs.list()).toEqual([]);
  });

  it('the route needs the token', async () => {
    const { desk, jobs } = makeDesk();
    const waiting = await desk.cycle();
    const config = loadConfig({ STRIKE_ENV: 'testnet' });
    const url = `/api/desk/decisions/${waiting.id}/approve`;

    const off = await buildApp(config, { logger: false, desk });
    expect((await off.inject({ method: 'POST', url, headers: { 'x-approval-token': TOKEN } })).statusCode).toBe(404);

    const app = await buildApp(config, { logger: false, desk, deskApprovalToken: TOKEN });
    expect((await app.inject({ method: 'POST', url })).statusCode).toBe(401);
    expect((await app.inject({ method: 'POST', url, headers: { 'x-approval-token': 'wrong' } })).statusCode).toBe(401);
    expect(jobs.list()).toEqual([]);
    expect((await app.inject({ method: 'POST', url, headers: { 'x-approval-token': TOKEN } })).statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url, headers: { 'x-approval-token': TOKEN } })).statusCode).toBe(409);
    await jobs.idle();
  });
});
