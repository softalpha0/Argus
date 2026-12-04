import { describe, expect, it } from 'vitest';
import { executeSliced, sliceLimit, splitAmount, validatePlan, type ExecutionPlan, type SliceQuote, type SliceVenue } from '../src/uniswap/executor.js';

/** Fake clock: sleep advances time instantly. */
function clock(start = 1_000_000) {
  let t = start;
  return { now: () => t, sleep: async (ms: number) => void (t += ms), advance: (ms: number) => void (t += ms) };
}

/**
 * Fake venue. `rate` = output per input unit at each quote call (index = call number, 0 is the benchmark).
 * Fills at the quoted amount unless that is below minOut (like an on-chain revert).
 */
function venue(rates: number[], opts: { failAt?: number; onQuote?: () => void } = {}) {
  let calls = 0;
  const executed: { quote: SliceQuote; minOut: bigint }[] = [];
  const v: SliceVenue = {
    async quote(amountIn) {
      opts.onQuote?.();
      const r = rates[Math.min(calls, rates.length - 1)]!;
      calls++;
      return { amountIn, amountOut: (amountIn * BigInt(Math.round(r * 1000))) / 1000n, source: 'uniswap-v3' };
    },
    async execute(quote, minOut) {
      executed.push({ quote, minOut });
      if (opts.failAt === executed.length) throw new Error('rpc down');
      if (quote.amountOut < minOut) throw new Error('Too little received');
      return { txHash: `0x${executed.length.toString(16).padStart(64, '0')}`, amountIn: quote.amountIn, amountOut: quote.amountOut };
    },
  };
  return { v, executed, calls: () => calls };
}

const plan = (p: Partial<ExecutionPlan> = {}): ExecutionPlan => ({ amountIn: 3_000_000n, slices: 3, deadlineSec: 90, maxSlippageBps: 100, ...p });

describe('splitAmount / sliceLimit / validatePlan', () => {
  it('splits exactly, remainder on the last slice', () => {
    expect(splitAmount(10n, 3)).toEqual([3n, 3n, 4n]);
    expect(splitAmount(3_000_000n, 3)).toEqual([1_000_000n, 1_000_000n, 1_000_000n]);
    expect(splitAmount(7n, 1)).toEqual([7n]);
  });
  it('slice limit is pro rata and rounds up', () => {
    expect(sliceLimit(1n, 3n, 10n)).toBe(4n); // 3.33 -> 4
    expect(sliceLimit(3n, 3n, 10n)).toBe(10n);
  });
  it('rejects bad plans', () => {
    expect(() => validatePlan(plan({ slices: 0 }))).toThrow();
    expect(() => validatePlan(plan({ slices: 21 }))).toThrow();
    expect(() => validatePlan(plan({ amountIn: 0n }))).toThrow();
    expect(() => validatePlan(plan({ maxSlippageBps: -1 }))).toThrow();
    expect(() => validatePlan(plan({ deadlineSec: 4000 }))).toThrow();
    expect(() => validatePlan(plan({ amountIn: 2n, slices: 3 }))).toThrow();
  });
});

describe('executeSliced', () => {
  it('fills every slice on schedule when the price holds', async () => {
    const c = clock();
    const { v, executed } = venue([1, 1, 1, 1]);
    const r = await executeSliced(plan(), { venue: v, now: c.now, sleep: c.sleep });
    expect(r.status).toBe('filled');
    expect(r.filledIn).toBe(3_000_000n);
    expect(r.filledOut).toBe(3_000_000n);
    expect(r.slices.map((s) => s.plannedAt - r.startedAt)).toEqual([0, 30_000, 60_000]);
    expect(r.slices.map((s) => s.fill!.at - r.startedAt)).toEqual([0, 30_000, 60_000]);
    expect(r.benchmark.amountOut).toBe(3_000_000n);
    expect(r.limitOut).toBe(2_970_000n);
    // On-chain guard = tighter of the limit (990,000) and quote - 50 bps (995,000).
    expect(executed.every((e) => e.minOut === 995_000n)).toBe(true);
  });

  it('skips a slice whose price is worse than the limit, and does not trade it', async () => {
    const c = clock();
    // benchmark 1.0, slice 1 at 0.98 (worse than the 1% limit), others 1.0
    const { v, executed } = venue([1, 1, 0.98, 1]);
    const r = await executeSliced(plan(), { venue: v, now: c.now, sleep: c.sleep });
    expect(r.slices.map((s) => s.status)).toEqual(['filled', 'skipped_price', 'filled']);
    expect(executed).toHaveLength(2);
    expect(r.status).toBe('partial');
    expect(r.filledIn).toBe(2_000_000n);
  });

  it('a slice within the limit still trades (0.995 vs 1% limit)', async () => {
    const c = clock();
    const { v } = venue([1, 0.995]);
    const r = await executeSliced(plan({ slices: 1 }), { venue: v, now: c.now, sleep: c.sleep });
    expect(r.status).toBe('filled');
  });

  it('stops at the deadline without forcing the remaining slices', async () => {
    const c = clock();
    // Each quote takes 40 s: benchmark ends at 40 s, slice 0 at 80 s, slice 1 starts at 80 s
    // (before the 90 s deadline) and ends at 120 s, so slice 2 is never started.
    const { v, executed } = venue([1], { onQuote: () => c.advance(40_000) });
    const r = await executeSliced(plan(), { venue: v, now: c.now, sleep: c.sleep });
    expect(r.stoppedBy).toBe('deadline');
    expect(r.slices.map((s) => s.status)).toEqual(['filled', 'filled', 'not_started']);
    expect(executed).toHaveLength(2);
    expect(r.status).toBe('partial');
  });

  it('records a failed slice and keeps going', async () => {
    const c = clock();
    const { v } = venue([1], { failAt: 2 });
    const r = await executeSliced(plan(), { venue: v, now: c.now, sleep: c.sleep });
    expect(r.slices.map((s) => s.status)).toEqual(['filled', 'failed', 'filled']);
    expect(r.slices[1]!.error).toBe('rpc down');
  });

  it('unfilled when the price is bad for every slice', async () => {
    const c = clock();
    const { v, executed } = venue([1, 0.5]);
    const r = await executeSliced(plan(), { venue: v, now: c.now, sleep: c.sleep });
    expect(r.status).toBe('unfilled');
    expect(executed).toHaveLength(0);
    expect(r.filledOut).toBe(0n);
  });

  it('stops when cancelled', async () => {
    const c = clock();
    const ac = new AbortController();
    const { v } = venue([1]);
    const r = await executeSliced(plan(), {
      venue: v,
      now: c.now,
      sleep: c.sleep,
      signal: ac.signal,
      onEvent: (e) => e.type === 'slice' && ac.abort(),
    });
    expect(r.stoppedBy).toBe('cancelled');
    expect(r.slices.filter((s) => s.status === 'filled')).toHaveLength(1);
  });

  it('emits the benchmark then one event per slice', async () => {
    const c = clock();
    const events: string[] = [];
    await executeSliced(plan(), { venue: venue([1]).v, now: c.now, sleep: c.sleep, onEvent: (e) => events.push(e.type) });
    expect(events).toEqual(['benchmark', 'slice', 'slice', 'slice']);
  });
});
