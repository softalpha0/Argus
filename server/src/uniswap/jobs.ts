// Server-side Uniswap executions: start, follow, cancel, receipt.
// One job at a time (all jobs share one wallet, so parallel txs would race on the nonce).
// Executor-side limits: per-order USD cap, rolling 24-hour USD cap, and a maximum age for the
// decision behind an order. Finished jobs are stored with their receipt.

import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { formatUnits, parseUnits } from 'viem';
import type { DocStore } from '../db/DocStore.js';
import { executeSliced, validatePlan, type ExecutionPlan, type ExecutionResult, type SliceRecord, type SliceVenue } from './executor.js';
import { buildReceipt, type AmmReceipt, type ReceiptPayment, type TokenInfo } from './receipt.js';

export type TokenSymbol = 'USDC' | 'WETH';

export interface JobVenue extends SliceVenue {
  txs: { label: string; hash: string }[];
  approveV3For(total: bigint): Promise<void>;
}

export interface UniswapJobsDeps {
  tokens: Record<TokenSymbol, TokenInfo>;
  /** maxAmount: the order's total input; the venue refuses larger approvals or permits. */
  makeVenue(tokenIn: TokenInfo, tokenOut: TokenInfo, maxAmount: bigint): JobVenue;
  wallet: string;
  chainId: number;
  network: string;
  explorer: string;
  feeBps: number;
  maxOrderUsd: number;
  /** USD started over any rolling 24 hours (default: no limit). */
  dailyUsd?: number;
  /** Refuse orders whose decision is older than this (default 60 s). */
  maxDecisionAgeSec?: number;
  db?: DocStore;
  collection?: string;
  now?: () => number;
  /** Executor timing hooks, for tests. */
  sleep?: (ms: number) => Promise<void>;
  log?: (msg: string) => void;
}

export interface StartRequest {
  owner: string;
  tokenIn: string;
  amountIn: string;
  slices: number;
  deadlineSec: number;
  maxSlippageBps: number;
  clientRef?: string;
  /** Who started it: an API caller or the Desk. */
  source: 'api' | 'desk';
  /** When the decision behind this order was made (ms). Stale decisions are refused. */
  decidedAt?: number;
  /** A signed fee (x402 upto). Settled once the run ends, before the receipt is built. */
  payment?: JobPayment;
}

export interface JobPayment {
  /** Settle the fee for what filled. Must not throw: errors go in the record. */
  settle(filledIn: bigint, amountIn: bigint): Promise<ReceiptPayment>;
}

export type JobState = 'running' | 'done' | 'canceled' | 'failed';

export interface JobView {
  object: 'execution';
  id: string;
  venue: 'uniswap';
  network: string;
  state: JobState;
  outcome: ExecutionResult['status'] | null;
  tokenIn: string;
  tokenOut: string;
  amountIn: string;
  slices: number;
  deadlineSec: number;
  maxSlippageBps: number;
  slicesDone: number;
  filledIn: string;
  filledOut: string;
  createdAt: number;
  endedAt: number | null;
  clientRef: string | null;
  source: 'api' | 'desk';
  /** USD value when it started (counts toward the 24-hour limit). */
  usd?: number;
  error: string | null;
  receiptHash: string | null;
  /** The x402 fee, once settled. */
  payment?: ReceiptPayment | null;
  lastSlice: { index: number; status: string; txUrl: string | null } | null;
}

interface Job {
  id: string;
  owner: string;
  view: JobView;
  receipt: AmmReceipt | null;
  abort?: AbortController;
}

export class UniswapJobsError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code?: 'decision_expired' | 'daily_limit',
  ) {
    super(message);
  }
}

export class UniswapJobs extends EventEmitter {
  private readonly jobs = new Map<string, Job>();
  private running: Job | null = null;
  private readonly now: () => number;

  constructor(private readonly d: UniswapJobsDeps) {
    super();
    this.now = d.now ?? Date.now;
  }

  async init(): Promise<void> {
    if (!this.d.db) return;
    const stored = await this.d.db.loadAll<{ owner: string; view: JobView; receipt: AmmReceipt | null }>(this.collection);
    for (const [id, s] of stored) this.jobs.set(id, { id, owner: s.owner, view: s.view, receipt: s.receipt });
  }

  private get collection() {
    return this.d.collection ?? 'uniswap-jobs';
  }

  get busy(): boolean {
    return this.running !== null;
  }

  isUniswapId(id: string): boolean {
    return id.startsWith('uni_');
  }

  /** Validate and start a job. Resolves once it has started (not when it finishes). */
  async start(req: StartRequest): Promise<JobView> {
    const sym = req.tokenIn?.toUpperCase();
    if (sym !== 'USDC' && sym !== 'WETH') throw new UniswapJobsError(400, 'tokenIn must be "USDC" or "WETH"');
    const tokenIn = this.d.tokens[sym];
    const tokenOut = this.d.tokens[sym === 'USDC' ? 'WETH' : 'USDC'];
    if (typeof req.amountIn !== 'string' || !/^\d+(\.\d+)?$/.test(req.amountIn)) throw new UniswapJobsError(400, 'amountIn must be a decimal string, e.g. "3"');
    let plan: ExecutionPlan;
    try {
      plan = { amountIn: parseUnits(req.amountIn, tokenIn.decimals), slices: req.slices, deadlineSec: req.deadlineSec, maxSlippageBps: req.maxSlippageBps };
      validatePlan(plan);
    } catch (e) {
      throw new UniswapJobsError(400, (e as Error).message);
    }
    if (this.running) throw new UniswapJobsError(409, 'Another Uniswap execution is running; one at a time');
    this.checkDecisionAge(req);

    const venue = this.d.makeVenue(tokenIn, tokenOut, plan.amountIn);
    const usd = await this.usdOf(sym, plan.amountIn, venue);
    if (usd > this.d.maxOrderUsd) throw new UniswapJobsError(403, `Order is about $${usd.toFixed(2)}, over the $${this.d.maxOrderUsd} limit per order`);
    if (this.d.dailyUsd !== undefined) {
      const used = this.usdLast24h();
      if (used + usd > this.d.dailyUsd)
        throw new UniswapJobsError(403, `Order is about $${usd.toFixed(2)}; $${used.toFixed(2)} already started in the last 24 hours, limit $${this.d.dailyUsd}`, 'daily_limit');
    }
    if (this.running) throw new UniswapJobsError(409, 'Another Uniswap execution is running; one at a time');
    this.checkDecisionAge(req); // again: the quote above took time

    const id = `uni_${crypto.randomBytes(8).toString('hex')}`;
    const job: Job = {
      id,
      owner: req.owner,
      receipt: null,
      abort: new AbortController(),
      view: {
        object: 'execution',
        id,
        venue: 'uniswap',
        network: this.d.network,
        state: 'running',
        outcome: null,
        tokenIn: tokenIn.symbol,
        tokenOut: tokenOut.symbol,
        amountIn: req.amountIn,
        slices: plan.slices,
        deadlineSec: plan.deadlineSec,
        maxSlippageBps: plan.maxSlippageBps,
        slicesDone: 0,
        filledIn: '0',
        filledOut: '0',
        createdAt: this.now(),
        endedAt: null,
        clientRef: req.clientRef ?? null,
        source: req.source,
        usd: Math.round(usd * 100) / 100,
        error: null,
        receiptHash: null,
        lastSlice: null,
      },
    };
    this.jobs.set(id, job);
    this.running = job;
    this.emit('update', job.view);
    void this.run(job, plan, venue, tokenIn, tokenOut, req.payment);
    return { ...job.view };
  }

  /** USD value of an order: USDC counts 1:1; WETH is valued by a quote into USDC. */
  async quoteUsd(tokenIn: string, amountIn: string): Promise<number> {
    const sym = tokenIn?.toUpperCase();
    if (sym !== 'USDC' && sym !== 'WETH') throw new UniswapJobsError(400, 'tokenIn must be "USDC" or "WETH"');
    if (typeof amountIn !== 'string' || !/^\d+(\.\d+)?$/.test(amountIn)) throw new UniswapJobsError(400, 'amountIn must be a decimal string, e.g. "3"');
    const t = this.d.tokens[sym];
    const amount = parseUnits(amountIn, t.decimals);
    if (sym === 'USDC') return this.usdOf(sym, amount);
    return this.usdOf(sym, amount, this.d.makeVenue(t, this.d.tokens.USDC, amount));
  }

  private async usdOf(sym: TokenSymbol, amount: bigint, venue?: JobVenue): Promise<number> {
    if (sym === 'USDC') return Number(formatUnits(amount, this.d.tokens.USDC.decimals));
    return Number(formatUnits((await venue!.quote(amount)).amountOut, this.d.tokens.USDC.decimals));
  }

  private checkDecisionAge(req: StartRequest): void {
    if (req.decidedAt === undefined) return;
    const maxSec = this.d.maxDecisionAgeSec ?? 60;
    const ageSec = (this.now() - req.decidedAt) / 1000;
    if (ageSec > maxSec) throw new UniswapJobsError(409, `Decision is ${Math.round(ageSec)}s old, over the ${maxSec}s limit; not executed`, 'decision_expired');
  }

  /** USD of orders started in the last 24 hours (all states: a started order counts). */
  usdLast24h(now = this.now()): number {
    let sum = 0;
    for (const j of this.jobs.values()) {
      if (now - j.view.createdAt >= 24 * 60 * 60 * 1000) continue;
      sum += j.view.usd ?? (j.view.tokenIn === 'USDC' ? Number(j.view.amountIn) : 0);
    }
    return sum;
  }

  private async run(job: Job, plan: ExecutionPlan, venue: JobVenue, tokenIn: TokenInfo, tokenOut: TokenInfo, payment?: JobPayment): Promise<void> {
    const fmt = (x: bigint, t: TokenInfo) => formatUnits(x, t.decimals);
    try {
      await venue.approveV3For(plan.amountIn);
      const result = await executeSliced(plan, {
        venue,
        now: this.now,
        sleep: this.d.sleep,
        signal: job.abort!.signal,
        onEvent: (e) => {
          if (e.type !== 'slice') return;
          this.onSlice(job, e.slice, tokenIn, tokenOut);
        },
      });
      // The fee for what filled (nothing filled: nothing is settled), recorded in the receipt.
      const paid = payment ? await this.settle(job, payment, result.filledIn, plan.amountIn) : undefined;
      job.receipt = buildReceipt(result, {
        id: job.id,
        chainId: this.d.chainId,
        network: this.d.network,
        explorer: this.d.explorer,
        wallet: this.d.wallet,
        tokenIn,
        tokenOut,
        feeBps: this.d.feeBps,
        feeCharged: !!paid && paid.error === null && BigInt(paid.amount) > 0n,
        otherTxs: venue.txs.filter((t) => !t.label.startsWith('swap')),
        payment: paid,
      });
      Object.assign(job.view, {
        state: result.stoppedBy === 'cancelled' ? 'canceled' : 'done',
        outcome: result.status,
        filledIn: fmt(result.filledIn, tokenIn),
        filledOut: fmt(result.filledOut, tokenOut),
        receiptHash: job.receipt.hash.value,
      });
    } catch (e) {
      job.view.state = 'failed';
      job.view.error = e instanceof Error ? e.message : String(e);
      this.d.log?.(`uniswap job ${job.id} failed: ${job.view.error}`);
    } finally {
      job.view.endedAt = this.now();
      job.abort = undefined;
      this.running = null;
      await this.d.db?.put(this.collection, job.id, { owner: job.owner, view: job.view, receipt: job.receipt });
      this.emit('update', job.view);
      this.emit('done', job.view, job.receipt);
    }
  }

  private async settle(job: Job, payment: JobPayment, filledIn: bigint, amountIn: bigint): Promise<ReceiptPayment | undefined> {
    try {
      const p = await payment.settle(filledIn, amountIn);
      job.view.payment = p;
      if (p.error) this.d.log?.(`uniswap job ${job.id}: fee not settled: ${p.error}`);
      return p;
    } catch (e) {
      this.d.log?.(`uniswap job ${job.id}: fee settlement threw: ${(e as Error).message}`);
      return undefined;
    }
  }

  private onSlice(job: Job, s: SliceRecord, tokenIn: TokenInfo, tokenOut: TokenInfo) {
    const v = job.view;
    v.slicesDone = s.index + 1;
    if (s.fill) {
      v.filledIn = formatUnits(parseUnits(v.filledIn, tokenIn.decimals) + s.fill.amountIn, tokenIn.decimals);
      v.filledOut = formatUnits(parseUnits(v.filledOut, tokenOut.decimals) + s.fill.amountOut, tokenOut.decimals);
    }
    v.lastSlice = { index: s.index, status: s.status, txUrl: s.fill ? `${this.d.explorer.replace(/\/$/, '')}/tx/${s.fill.txHash}` : null };
    this.emit('update', v);
  }

  /** The owner's job, or undefined (someone else's reads as missing). */
  get(id: string, owner?: string): { view: JobView; receipt: AmmReceipt | null } | undefined {
    const j = this.jobs.get(id);
    if (!j || (owner !== undefined && j.owner !== owner)) return undefined;
    return { view: { ...j.view }, receipt: j.receipt };
  }

  list(owner?: string, limit = 20): JobView[] {
    return [...this.jobs.values()]
      .filter((j) => owner === undefined || j.owner === owner)
      .map((j) => ({ ...j.view }))
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, limit);
  }

  cancel(id: string, owner?: string): JobView | undefined {
    const j = this.jobs.get(id);
    if (!j || (owner !== undefined && j.owner !== owner)) return undefined;
    j.abort?.abort();
    return { ...j.view };
  }

  /** Resolves when the running job (if any) has finished. */
  async idle(): Promise<void> {
    while (this.running) await new Promise((r) => this.once('done', r));
  }
}
