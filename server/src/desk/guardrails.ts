// Argus Desk guardrails: plain code that decides if a proposed trade may run.
// The LLM only proposes. Nothing it says can change these limits, and every check
// is returned (pass or fail) so the Desk's decision log shows why.

export type DeskToken = 'USDC' | 'WETH';

export interface DeskLimits {
  /** Largest single trade in USD. */
  maxTradeUsd: number;
  /** Most the Desk may trade over any rolling 24 hours, in USD. */
  dailyUsd: number;
  /** Largest slippage limit a trade may carry (bps below the arrival quote). */
  maxSlippageBps: number;
  /** Trades above this USD size wait for a human approval. */
  approvalAboveUsd: number;
  /** Minimum seconds between two trades. */
  cooldownSec: number;
  /** Target WETH share of the portfolio by USD value, 0..1 (0.5 = half and half). */
  targetSplit: number;
  /** Only trade when the WETH share is more than this many percentage points off target. */
  driftPct: number;
}

/** What the LLM proposes, after its JSON has been parsed and shape-checked. */
export type Proposal =
  | { action: 'wait'; reason: string }
  | {
      action: 'trade';
      tokenIn: string;
      amountIn: string; // decimal string, in tokenIn units
      slices: number;
      deadlineSec: number;
      maxSlippageBps: number;
      reason: string;
    };

export interface GuardContext {
  now: number; // ms
  /** USD value of the proposed trade (the Desk prices it with a live quote). */
  tradeUsd: number;
  /** Balances in token units, and their USD values. */
  balances: Record<DeskToken, { amount: number; usd: number }>;
  /** USD of trades started in the last 24 hours (see spentToday). */
  spentTodayUsd: number;
  /** End time (ms) of the last Desk trade, if any. */
  lastTradeAt?: number;
  /** Another Uniswap execution is running. */
  busy: boolean;
  /** A human approved this exact proposal. */
  approved?: boolean;
}

export interface Check {
  name: string;
  pass: boolean;
  detail: string;
}

export type Verdict = 'allow' | 'wait' | 'blocked' | 'needs_approval';

export interface GuardResult {
  verdict: Verdict;
  checks: Check[];
  /** Short reason for the feed: the first failed check, or why it is allowed. */
  summary: string;
}

const usd = (x: number) => `$${x.toFixed(2)}`;

/** WETH share of the portfolio by USD value (0..1). 0 when the portfolio is empty. */
export function wethShare(b: GuardContext['balances']): number {
  const total = b.USDC.usd + b.WETH.usd;
  return total > 0 ? b.WETH.usd / total : 0;
}

/** USD traded in the 24 hours before `now` (rolling, not a calendar day). */
export function spentToday(trades: { at: number; usd: number }[], now: number): number {
  return trades.filter((t) => t.at <= now && now - t.at < 24 * 60 * 60 * 1000).reduce((s, t) => s + t.usd, 0);
}

export function checkProposal(p: Proposal, ctx: GuardContext, lim: DeskLimits): GuardResult {
  if (p.action === 'wait') return { verdict: 'wait', checks: [], summary: 'The Desk chose to wait' };

  const checks: Check[] = [];
  const add = (name: string, pass: boolean, detail: string) => checks.push({ name, pass, detail });

  // 1. Pair: only USDC <-> WETH.
  const sym = String(p.tokenIn).toUpperCase();
  const pairOk = sym === 'USDC' || sym === 'WETH';
  add('pair', pairOk, pairOk ? `${sym} -> ${sym === 'USDC' ? 'WETH' : 'USDC'}` : `tokenIn "${p.tokenIn}" is not USDC or WETH`);
  const tokenIn = (pairOk ? sym : 'USDC') as DeskToken;

  // 2. Amount: a positive number the wallet actually holds.
  const amount = /^\d+(\.\d+)?$/.test(p.amountIn) ? Number(p.amountIn) : NaN;
  const bal = ctx.balances[tokenIn].amount;
  const amountOk = pairOk && amount > 0 && amount <= bal;
  add('balance', amountOk, Number.isNaN(amount) || amount <= 0 ? `amount "${p.amountIn}" is not a positive number` : `${p.amountIn} ${tokenIn} of ${bal} held`);

  // 3. Size per trade.
  add('max trade size', ctx.tradeUsd <= lim.maxTradeUsd, `${usd(ctx.tradeUsd)} vs limit ${usd(lim.maxTradeUsd)}`);

  // 4. Daily budget.
  const after = ctx.spentTodayUsd + ctx.tradeUsd;
  add('daily budget', after <= lim.dailyUsd, `${usd(ctx.spentTodayUsd)} spent in the last 24h + ${usd(ctx.tradeUsd)} = ${usd(after)} vs ${usd(lim.dailyUsd)}`);

  // 5. Slippage limit.
  const slipOk = Number.isInteger(p.maxSlippageBps) && p.maxSlippageBps > 0 && p.maxSlippageBps <= lim.maxSlippageBps;
  add('slippage limit', slipOk, `${p.maxSlippageBps} bps vs max ${lim.maxSlippageBps} bps`);

  // 6. Plan shape (the executor checks too; failing here gives a clear reason).
  const planOk = Number.isInteger(p.slices) && p.slices >= 1 && p.slices <= 20 && Number.isInteger(p.deadlineSec) && p.deadlineSec >= 10 && p.deadlineSec <= 3600;
  add('plan', planOk, `${p.slices} slices over ${p.deadlineSec}s (allowed: 1-20 slices, 10-3600s)`);

  // 7. Drift: only trade when off target, and only in the direction that moves back to it.
  const share = wethShare(ctx.balances);
  const target = lim.targetSplit;
  const driftPts = (share - target) * 100;
  const overweight: DeskToken = share > target ? 'WETH' : 'USDC';
  const driftOk = Math.abs(driftPts) > lim.driftPct && tokenIn === overweight;
  add(
    'drift',
    driftOk,
    Math.abs(driftPts) <= lim.driftPct
      ? `WETH share ${(share * 100).toFixed(1)}% is within ${lim.driftPct} pts of ${(target * 100).toFixed(0)}%`
      : `WETH share ${(share * 100).toFixed(1)}% vs target ${(target * 100).toFixed(0)}%: should sell ${overweight}${tokenIn === overweight ? '' : `, not ${tokenIn}`}`,
  );

  // 8. No overshoot: after the trade the portfolio must be closer to target than before.
  if (pairOk && driftOk) {
    const total = ctx.balances.USDC.usd + ctx.balances.WETH.usd;
    const wethAfter = ctx.balances.WETH.usd + (tokenIn === 'USDC' ? ctx.tradeUsd : -ctx.tradeUsd);
    const shareAfter = total > 0 ? wethAfter / total : 0;
    const closer = Math.abs(shareAfter - target) < Math.abs(share - target);
    add('no overshoot', closer, `WETH share ${(share * 100).toFixed(1)}% -> about ${(shareAfter * 100).toFixed(1)}%`);
  }

  // 9. One job at a time.
  add('one job at a time', !ctx.busy, ctx.busy ? 'another Uniswap execution is running' : 'no execution running');

  // 10. Cooldown between trades.
  const since = ctx.lastTradeAt === undefined ? Infinity : (ctx.now - ctx.lastTradeAt) / 1000;
  add('cooldown', since >= lim.cooldownSec, since === Infinity ? 'no earlier trade' : `${Math.floor(since)}s since last trade vs ${lim.cooldownSec}s`);

  const failed = checks.find((c) => !c.pass);
  if (failed) return { verdict: 'blocked', checks, summary: `Blocked by ${failed.name}: ${failed.detail}` };

  // 11. Approval threshold: everything else passed, but a big trade waits for a human.
  const needsHuman = ctx.tradeUsd > lim.approvalAboveUsd && !ctx.approved;
  add('approval', !needsHuman, needsHuman ? `${usd(ctx.tradeUsd)} is above ${usd(lim.approvalAboveUsd)}: needs a human approval` : ctx.approved ? 'approved by a human' : `${usd(ctx.tradeUsd)} is at or below ${usd(lim.approvalAboveUsd)}`);
  if (needsHuman) return { verdict: 'needs_approval', checks, summary: checks.at(-1)!.detail };

  return { verdict: 'allow', checks, summary: `All ${checks.length} checks passed` };
}

/** Read the limits from env (DESK_*). Missing values use the defaults in .env.example. */
export function deskLimitsFromEnv(env: Record<string, string | undefined>): DeskLimits {
  const num = (name: string, dflt: number, min: number, max: number) => {
    const raw = env[name]?.trim();
    const v = raw ? Number(raw) : dflt;
    if (!Number.isFinite(v) || v < min || v > max) throw new Error(`${name} must be a number from ${min} to ${max}`);
    return v;
  };
  const intervalSec = num('DESK_INTERVAL_SEC', 90, 10, 86_400);
  return {
    maxTradeUsd: num('DESK_MAX_TRADE_USD', 10, 0, 1_000_000),
    dailyUsd: num('DESK_DAILY_USD', 50, 0, 1_000_000),
    maxSlippageBps: num('DESK_MAX_SLIPPAGE_BPS', 100, 1, 5000),
    approvalAboveUsd: num('DESK_APPROVAL_ABOVE_USD', 8, 0, 1_000_000),
    cooldownSec: num('DESK_COOLDOWN_SEC', intervalSec, 0, 86_400),
    targetSplit: num('DESK_TARGET_SPLIT', 0.5, 0, 1),
    driftPct: num('DESK_DRIFT_PCT', 5, 0, 100),
  };
}
