import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { UniswapJobs } from '../src/uniswap/jobs.js';
import { TOKENS, makeJobs } from './uniswapHelpers.js';
import { verifyReceipt } from '../src/uniswap/receipt.js';

const req = { owner: 'W1', tokenIn: 'USDC', amountIn: '3', slices: 3, deadlineSec: 30, maxSlippageBps: 100, source: 'api' as const };

describe('UniswapJobs', () => {
  it('runs a job to a verifiable receipt and stores it', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-uni-'));
    const jobs = makeJobs({ dir });
    const updates: string[] = [];
    jobs.on('update', (v) => updates.push(`${v.state}:${v.slicesDone}`));
    const started = await jobs.start(req);
    expect(started).toMatchObject({ venue: 'uniswap', state: 'running', tokenIn: 'USDC', tokenOut: 'WETH', amountIn: '3' });
    expect(started.id).toMatch(/^uni_[0-9a-f]{16}$/);
    await jobs.idle();
    const { view, receipt } = jobs.get(started.id, 'W1')!;
    expect(view).toMatchObject({ state: 'done', outcome: 'filled', slicesDone: 3, filledIn: '3', filledOut: '0.0012' });
    expect(receipt!.id).toBe(started.id);
    expect(verifyReceipt(receipt!).ok).toBe(true);
    expect(view.receiptHash).toBe(receipt!.hash.value);
    expect(receipt!.otherTxs).toHaveLength(1);
    expect(updates.at(-1)).toBe('done:3');

    // Survives a restart.
    const again = makeJobs({ dir });
    await again.init();
    expect(again.get(started.id, 'W1')!.receipt!.hash.value).toBe(receipt!.hash.value);
  });

  it("hides other owners' jobs", async () => {
    const jobs = makeJobs();
    const { id } = await jobs.start(req);
    await jobs.idle();
    expect(jobs.get(id, 'W2')).toBeUndefined();
    expect(jobs.list('W2')).toEqual([]);
    expect(jobs.list('W1')).toHaveLength(1);
  });

  it('validates input and enforces the USD cap (WETH valued by quote)', async () => {
    const jobs = makeJobs();
    await expect(jobs.start({ ...req, tokenIn: 'DAI' })).rejects.toMatchObject({ status: 400 });
    await expect(jobs.start({ ...req, amountIn: '-1' })).rejects.toMatchObject({ status: 400 });
    await expect(jobs.start({ ...req, slices: 0 })).rejects.toMatchObject({ status: 400 });
    await expect(jobs.start({ ...req, amountIn: '11' })).rejects.toMatchObject({ status: 403 });
    await expect(jobs.start({ ...req, tokenIn: 'WETH', amountIn: '0.005', slices: 1 })).rejects.toMatchObject({ status: 403 }); // $12.50
    const ok = await jobs.start({ ...req, tokenIn: 'weth', amountIn: '0.003', slices: 1 }); // $7.50
    expect(ok.tokenOut).toBe('USDC');
    await jobs.idle();
  });

  it('enforces a rolling 24-hour USD limit', async () => {
    let t = 1_000_000_000_000;
    const jobs = makeJobs({ now: () => t, dailyUsd: 10 });
    await jobs.start({ ...req, amountIn: '6' });
    await jobs.idle();
    await expect(jobs.start({ ...req, amountIn: '5' })).rejects.toMatchObject({ status: 403, code: 'daily_limit' });
    await jobs.start({ ...req, amountIn: '4' }); // 6 + 4 = 10, at the limit
    await jobs.idle();
    t += 23 * 3600 * 1000;
    await expect(jobs.start({ ...req, amountIn: '1' })).rejects.toMatchObject({ code: 'daily_limit' });
    t += 3600 * 1000; // the first two orders are now 24h old
    expect(jobs.usdLast24h()).toBe(0);
    await jobs.start({ ...req, amountIn: '5' });
    await jobs.idle();
  });

  it('refuses an order whose decision is too old', async () => {
    const t = 1_000_000_000_000;
    const jobs = makeJobs({ now: () => t });
    await expect(jobs.start({ ...req, decidedAt: t - 61_000 })).rejects.toMatchObject({ status: 409, code: 'decision_expired' });
    expect(jobs.list('W1')).toEqual([]);
    await jobs.start({ ...req, decidedAt: t - 59_000 });
    await jobs.idle();
  });

  it('runs one job at a time and can cancel', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const jobs = makeJobs({ gate });
    const first = await jobs.start(req);
    expect(jobs.busy).toBe(true);
    await expect(jobs.start(req)).rejects.toMatchObject({ status: 409 });
    expect(jobs.cancel(first.id, 'W2')).toBeUndefined();
    jobs.cancel(first.id, 'W1');
    release();
    await jobs.idle();
    const v = jobs.get(first.id)!.view;
    expect(v.state).toBe('canceled');
    expect(v.outcome).toBe('partial'); // the slice in flight finished, the rest did not start
    expect(jobs.busy).toBe(false);
  });

  it('marks a job failed when the venue throws before any slice', async () => {
    const jobs = new UniswapJobs({
      ...{ tokens: TOKENS, wallet: '0x1', chainId: 84532, network: 'base-sepolia', explorer: 'x', feeBps: 2, maxOrderUsd: 10, sleep: async () => {} },
      makeVenue: () => ({ txs: [], approveV3For: async () => { throw new Error('insufficient funds for gas'); }, quote: async (a) => ({ amountIn: a, amountOut: 1n, source: 'uniswap-v3' }), execute: async () => { throw new Error('no'); } }),
    });
    const { id } = await jobs.start(req);
    await jobs.idle();
    expect(jobs.get(id)!.view).toMatchObject({ state: 'failed', error: 'insufficient funds for gas' });
  });
});
