// Sliced AMM executor.
// Splits amountIn into N slices spread evenly over deadlineSec. Before each slice it re-quotes;
// if the quote is worse than the limit it skips the slice. At the deadline it stops: no forced fill.
// The limit is the worst acceptable output for the whole order (limitOut), applied pro rata per slice.

import { minOutFor } from './v3.js';

export type QuoteSource = 'uniswap-api' | 'uniswap-v3';

export interface SliceQuote {
  amountIn: bigint;
  amountOut: bigint;
  source: QuoteSource;
  /** Venue-specific data needed to execute this quote (API quote response, v3 fee tier...). */
  ref?: unknown;
}

export interface SliceFill {
  txHash: `0x${string}`;
  amountIn: bigint;
  amountOut: bigint;
}

/** What the executor needs from a venue. The Uniswap venue implements it; tests use a fake. */
export interface SliceVenue {
  quote(amountIn: bigint): Promise<SliceQuote>;
  /** Execute the quote; the swap must revert if it would return less than minOut. */
  execute(quote: SliceQuote, minOut: bigint): Promise<SliceFill>;
}

export interface ExecutionPlan {
  amountIn: bigint;
  slices: number;
  deadlineSec: number;
  /** Worst acceptable price, as the slippage allowed below the arrival benchmark quote. */
  maxSlippageBps: number;
}

export type SliceStatus = 'filled' | 'skipped_price' | 'failed' | 'not_started';

export interface SliceRecord {
  index: number;
  plannedAt: number;
  amountIn: bigint;
  minOut: bigint;
  status: SliceStatus;
  quote?: { amountOut: bigint; source: QuoteSource; at: number };
  fill?: SliceFill & { at: number };
  error?: string;
}

export type ExecutionStatus = 'filled' | 'partial' | 'unfilled';

export interface ExecutionResult {
  status: ExecutionStatus;
  plan: ExecutionPlan;
  startedAt: number;
  endedAt: number;
  deadlineAt: number;
  /** One quote for the full size at arrival: what a single swap would have got. */
  benchmark: { amountIn: bigint; amountOut: bigint; source: QuoteSource; at: number };
  limitOut: bigint;
  slices: SliceRecord[];
  filledIn: bigint;
  filledOut: bigint;
  stoppedBy?: 'deadline' | 'cancelled';
}

export type ExecutorEvent =
  | { type: 'benchmark'; amountOut: bigint; limitOut: bigint }
  | { type: 'slice'; slice: SliceRecord };

export interface ExecutorDeps {
  venue: SliceVenue;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  onEvent?: (e: ExecutorEvent) => void;
  signal?: AbortSignal;
  /** Slippage allowed against each slice's own fresh quote (default 50 bps), on top of the limit. */
  sliceSlippageBps?: number;
}

export const MAX_SLICES = 20;

export function validatePlan(p: ExecutionPlan): void {
  if (p.amountIn <= 0n) throw new Error('amountIn must be positive');
  if (!Number.isInteger(p.slices) || p.slices < 1 || p.slices > MAX_SLICES) throw new Error(`slices must be 1-${MAX_SLICES}`);
  if (!Number.isFinite(p.deadlineSec) || p.deadlineSec < 0 || p.deadlineSec > 3600) throw new Error('deadlineSec must be 0-3600');
  if (!Number.isInteger(p.maxSlippageBps) || p.maxSlippageBps < 0 || p.maxSlippageBps > 5000) throw new Error('maxSlippageBps must be 0-5000');
  if (BigInt(p.slices) > p.amountIn) throw new Error('more slices than base units');
}

/** Split into n near-equal parts; the remainder goes to the last slice. Sum is exact. */
export function splitAmount(total: bigint, n: number): bigint[] {
  const base = total / BigInt(n);
  const parts = Array.from({ length: n }, () => base);
  parts[n - 1] = base + (total - base * BigInt(n));
  return parts;
}

/** Pro-rata share of the order's limit for a slice, rounded up (never looser than the limit). */
export function sliceLimit(sliceIn: bigint, totalIn: bigint, limitOut: bigint): bigint {
  return (sliceIn * limitOut + totalIn - 1n) / totalIn;
}

export async function executeSliced(plan: ExecutionPlan, deps: ExecutorDeps): Promise<ExecutionResult> {
  validatePlan(plan);
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const emit = deps.onEvent ?? (() => {});
  const sliceSlippage = deps.sliceSlippageBps ?? 50;

  const startedAt = now();
  const deadlineAt = startedAt + plan.deadlineSec * 1000;

  // Arrival benchmark: one quote for the full size.
  const b = await deps.venue.quote(plan.amountIn);
  const benchmark = { amountIn: plan.amountIn, amountOut: b.amountOut, source: b.source, at: now() };
  const limitOut = minOutFor(b.amountOut, plan.maxSlippageBps);
  emit({ type: 'benchmark', amountOut: b.amountOut, limitOut });

  const sizes = splitAmount(plan.amountIn, plan.slices);
  const interval = plan.slices > 1 ? (plan.deadlineSec * 1000) / plan.slices : 0;
  const slices: SliceRecord[] = sizes.map((amountIn, index) => ({
    index,
    plannedAt: Math.round(startedAt + index * interval),
    amountIn,
    minOut: sliceLimit(amountIn, plan.amountIn, limitOut),
    status: 'not_started' as SliceStatus,
  }));

  let stoppedBy: ExecutionResult['stoppedBy'];
  for (const s of slices) {
    if (deps.signal?.aborted) {
      stoppedBy = 'cancelled';
      break;
    }
    const wait = s.plannedAt - now();
    if (wait > 0) await sleep(wait);
    if (deps.signal?.aborted) {
      stoppedBy = 'cancelled';
      break;
    }
    // The first slice always runs; later ones must start before the deadline.
    if (s.index > 0 && now() >= deadlineAt) {
      stoppedBy = 'deadline';
      break;
    }

    try {
      const q = await deps.venue.quote(s.amountIn);
      s.quote = { amountOut: q.amountOut, source: q.source, at: now() };
      if (q.amountOut < s.minOut) {
        s.status = 'skipped_price';
      } else {
        // Guard on-chain with the tighter of: the order limit, or this quote minus slice slippage.
        const guard = minOutFor(q.amountOut, sliceSlippage);
        const minOut = guard > s.minOut ? guard : s.minOut;
        const fill = await deps.venue.execute(q, minOut);
        s.fill = { ...fill, at: now() };
        s.status = 'filled';
      }
    } catch (e) {
      s.status = 'failed';
      s.error = e instanceof Error ? e.message : String(e);
    }
    emit({ type: 'slice', slice: s });
  }

  const filled = slices.filter((s) => s.status === 'filled');
  const filledIn = filled.reduce((a, s) => a + s.fill!.amountIn, 0n);
  const filledOut = filled.reduce((a, s) => a + s.fill!.amountOut, 0n);
  const status: ExecutionStatus = filledIn === 0n ? 'unfilled' : filledIn >= plan.amountIn ? 'filled' : 'partial';
  return { status, plan, startedAt, endedAt: now(), deadlineAt, benchmark, limitOut, slices, filledIn, filledOut, ...(stoppedBy ? { stoppedBy } : {}) };
}
