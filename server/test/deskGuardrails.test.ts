import { describe, expect, it } from 'vitest';
import { checkProposal, deskLimitsFromEnv, spentToday, wethShare, type DeskLimits, type GuardContext, type Proposal } from '../src/desk/guardrails.js';

const NOW = Date.UTC(2026, 11, 5, 10, 0, 0);
const limits: DeskLimits = { maxTradeUsd: 10, dailyUsd: 50, maxSlippageBps: 100, approvalAboveUsd: 8, cooldownSec: 90, targetSplit: 0.5, driftPct: 5 };

// Portfolio: 20 USDC ($20) and 0.002 WETH ($5) -> WETH share 20%, target 50%: buy WETH with USDC.
const ctx: GuardContext = {
  now: NOW,
  tradeUsd: 5,
  balances: { USDC: { amount: 20, usd: 20 }, WETH: { amount: 0.002, usd: 5 } },
  spentTodayUsd: 0,
  busy: false,
};
const trade: Proposal = { action: 'trade', tokenIn: 'USDC', amountIn: '5', slices: 3, deadlineSec: 90, maxSlippageBps: 100, reason: 'WETH is under target' };

const failed = (r: ReturnType<typeof checkProposal>) => r.checks.filter((c) => !c.pass).map((c) => c.name);

describe('Desk guardrails', () => {
  it('allows a good trade and shows every check', () => {
    const r = checkProposal(trade, ctx, limits);
    expect(r.verdict).toBe('allow');
    expect(r.checks.map((c) => c.name)).toEqual(['pair', 'balance', 'max trade size', 'daily budget', 'slippage limit', 'plan', 'drift', 'no overshoot', 'one job at a time', 'cooldown', 'approval']);
    expect(r.summary).toBe('All 11 checks passed');
  });

  it('a wait proposal is a wait, with no checks', () => {
    expect(checkProposal({ action: 'wait', reason: 'balanced' }, ctx, limits)).toMatchObject({ verdict: 'wait', checks: [] });
  });

  it('blocks a token outside USDC/WETH', () => {
    const r = checkProposal({ ...trade, tokenIn: 'DAI' }, ctx, limits);
    expect(r.verdict).toBe('blocked');
    expect(r.summary).toMatch(/^Blocked by pair/);
  });

  it('blocks more than the wallet holds, and non-numbers', () => {
    expect(failed(checkProposal({ ...trade, amountIn: '25' }, ctx, limits))).toContain('balance');
    expect(failed(checkProposal({ ...trade, amountIn: 'all' }, ctx, limits))).toContain('balance');
    expect(failed(checkProposal({ ...trade, amountIn: '0' }, ctx, limits))).toContain('balance');
  });

  it('blocks a trade over the per-trade size', () => {
    const r = checkProposal({ ...trade, amountIn: '11' }, { ...ctx, tradeUsd: 11, balances: { USDC: { amount: 40, usd: 40 }, WETH: { amount: 0.002, usd: 5 } } }, limits);
    expect(r.verdict).toBe('blocked');
    expect(r.summary).toBe('Blocked by max trade size: $11.00 vs limit $10.00');
  });

  it('blocks a trade that would break the daily budget', () => {
    const r = checkProposal(trade, { ...ctx, spentTodayUsd: 47 }, limits);
    expect(r.summary).toBe('Blocked by daily budget: $47.00 spent in the last 24h + $5.00 = $52.00 vs $50.00');
    expect(checkProposal(trade, { ...ctx, spentTodayUsd: 45 }, limits).verdict).toBe('allow'); // exactly $50 is fine
  });

  it('blocks a slippage limit above the cap, zero or fractional', () => {
    expect(failed(checkProposal({ ...trade, maxSlippageBps: 500 }, ctx, limits))).toEqual(['slippage limit']);
    expect(failed(checkProposal({ ...trade, maxSlippageBps: 0 }, ctx, limits))).toEqual(['slippage limit']);
    expect(failed(checkProposal({ ...trade, maxSlippageBps: 50.5 }, ctx, limits))).toEqual(['slippage limit']);
  });

  it('blocks a bad plan', () => {
    expect(failed(checkProposal({ ...trade, slices: 0 }, ctx, limits))).toEqual(['plan']);
    expect(failed(checkProposal({ ...trade, slices: 50 }, ctx, limits))).toEqual(['plan']);
    expect(failed(checkProposal({ ...trade, deadlineSec: 5 }, ctx, limits))).toEqual(['plan']);
  });

  it('blocks when the portfolio is already near target', () => {
    const balanced = { USDC: { amount: 12, usd: 12 }, WETH: { amount: 0.0052, usd: 13 } }; // 52% WETH
    const r = checkProposal(trade, { ...ctx, balances: balanced }, limits);
    expect(r.verdict).toBe('blocked');
    expect(r.summary).toBe('Blocked by drift: WETH share 52.0% is within 5 pts of 50%');
  });

  it('blocks a trade in the wrong direction', () => {
    const r = checkProposal({ ...trade, tokenIn: 'WETH', amountIn: '0.001' }, { ...ctx, tradeUsd: 2.5 }, limits);
    expect(r.summary).toBe('Blocked by drift: WETH share 20.0% vs target 50%: should sell USDC, not WETH');
  });

  it('blocks a trade that would overshoot the target', () => {
    const small = { USDC: { amount: 10, usd: 10 }, WETH: { amount: 0.0002, usd: 0.5 } }; // ~4.8% WETH of $10.50; buying $10 of WETH -> ~100%, further from 50% than before
    const r = checkProposal({ ...trade, amountIn: '10' }, { ...ctx, tradeUsd: 10, balances: small }, limits);
    expect(failed(r)).toEqual(['no overshoot']);
  });

  it('blocks while another execution is running', () => {
    expect(checkProposal(trade, { ...ctx, busy: true }, limits).summary).toBe('Blocked by one job at a time: another Uniswap execution is running');
  });

  it('blocks inside the cooldown, allows after it', () => {
    expect(checkProposal(trade, { ...ctx, lastTradeAt: NOW - 30_000 }, limits).summary).toBe('Blocked by cooldown: 30s since last trade vs 90s');
    expect(checkProposal(trade, { ...ctx, lastTradeAt: NOW - 90_000 }, limits).verdict).toBe('allow');
  });

  it('asks for a human above the approval threshold, then allows once approved', () => {
    const big = { ...ctx, tradeUsd: 9, balances: { USDC: { amount: 30, usd: 30 }, WETH: { amount: 0.002, usd: 5 } } };
    const p = { ...trade, amountIn: '9' };
    const r = checkProposal(p, big, limits);
    expect(r.verdict).toBe('needs_approval');
    expect(r.summary).toBe('$9.00 is above $8.00: needs a human approval');
    expect(checkProposal(p, { ...big, approved: true }, limits).verdict).toBe('allow');
  });

  it('approval never unblocks a failed check', () => {
    expect(checkProposal(trade, { ...ctx, busy: true, approved: true }, limits).verdict).toBe('blocked');
  });

  it('lists every failure, not just the first', () => {
    const r = checkProposal({ ...trade, maxSlippageBps: 900 }, { ...ctx, busy: true, spentTodayUsd: 49 }, limits);
    expect(failed(r)).toEqual(['daily budget', 'slippage limit', 'one job at a time']);
  });
});

describe('helpers', () => {
  it('wethShare and spentToday (rolling 24 hours)', () => {
    expect(wethShare(ctx.balances)).toBeCloseTo(0.2);
    expect(wethShare({ USDC: { amount: 0, usd: 0 }, WETH: { amount: 0, usd: 0 } })).toBe(0);
    const trades = [
      { at: NOW - 3_600_000, usd: 5 }, // 1 hour ago
      { at: Date.UTC(2026, 11, 4, 23, 59, 59), usd: 7 }, // yesterday, 10 hours ago: still counts
      { at: NOW - 24 * 3_600_000 + 1, usd: 3 }, // just under 24 hours ago
      { at: NOW - 24 * 3_600_000, usd: 11 }, // exactly 24 hours ago: dropped
    ];
    expect(spentToday(trades, NOW)).toBe(15);
  });

  it('reads limits from env with defaults, and rejects bad values', () => {
    expect(deskLimitsFromEnv({})).toEqual({ maxTradeUsd: 10, dailyUsd: 50, maxSlippageBps: 100, approvalAboveUsd: 8, cooldownSec: 90, targetSplit: 0.5, driftPct: 5 });
    expect(deskLimitsFromEnv({ DESK_INTERVAL_SEC: '120', DESK_MAX_TRADE_USD: '4' })).toMatchObject({ cooldownSec: 120, maxTradeUsd: 4 });
    expect(() => deskLimitsFromEnv({ DESK_TARGET_SPLIT: '2' })).toThrow('DESK_TARGET_SPLIT');
    expect(() => deskLimitsFromEnv({ DESK_MAX_SLIPPAGE_BPS: 'lots' })).toThrow('DESK_MAX_SLIPPAGE_BPS');
  });
});
