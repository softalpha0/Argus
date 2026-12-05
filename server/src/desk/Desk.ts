// Argus Desk: the buyer agent's loop.
// Each cycle: read the wallet and the WETH price -> ask the LLM -> run the guardrails ->
// if allowed, start a sliced Uniswap execution (source "desk") -> log the decision (hashed).
// One cycle at a time; the loop is off unless started.
// Kill switch: after `killAfter` failed executions in a row the Desk halts. The halt is saved,
// survives restarts, and only a person clears it (npm run desk:reset).

import { EventEmitter } from 'node:events';
import type { DocStore } from '../db/DocStore.js';
import { UniswapJobsError, type JobView, type StartRequest } from '../uniswap/jobs.js';
import type { AmmReceipt } from '../uniswap/receipt.js';
import type { FeedbackRecord } from '../erc8004/feedback.js';
import { checkProposal, spentToday, wethShare, type DeskLimits, type GuardContext } from './guardrails.js';
import { buildDecision, type DecisionBody, type DeskAction, type DeskDecision } from './log.js';
import { propose, type DeskSnapshot, type LlmClient, type ProposeResult } from './propose.js';

/** The part of UniswapJobs the Desk uses. */
export interface DeskJobs extends EventEmitter {
  readonly busy: boolean;
  start(req: StartRequest): Promise<JobView>;
}

export interface DeskMarket {
  /** Wallet balances in token units. */
  balances(): Promise<{ USDC: number; WETH: number }>;
  /** USD price of 1 WETH (live quote). */
  wethUsd(): Promise<number>;
}

export interface DeskDeps {
  jobs: DeskJobs;
  market: DeskMarket;
  llm: LlmClient;
  limits: DeskLimits;
  /** Owner recorded on the Desk's executions (the Desk wallet address). */
  owner: string;
  intervalSec: number;
  db?: DocStore;
  collection?: string;
  now?: () => number;
  log?: (msg: string) => void;
  /** Asked before a trade starts; return false to skip it. Default: yes. The CLI asks y/N. */
  confirm?: (d: { proposal: Extract<ProposeResult['proposal'], { action: 'trade' }>; tradeUsd: number }) => Promise<boolean>;
  llmTimeoutMs?: number;
  /** Halt after this many failed executions in a row (default 3). */
  killAfter?: number;
  /** How to start an execution. Default jobs.start; with x402 on, the Desk pays for it (X402Payer.start). */
  startExecution?: (req: StartRequest) => Promise<JobView>;
  /** Rate the executor on ERC-8004 after a paid execution ends (Erc8004Rater.rate). */
  rate?: (decisionId: string, view: JobView, receipt: AmmReceipt) => Promise<FeedbackRecord>;
}

/** Saved kill-switch state. */
export interface DeskHalt {
  consecutiveFailures: number;
  halted: boolean;
  reason: string | null;
  at: string | null;
}

const STATE_COLLECTION = 'desk-state';
const HALT_ID = 'kill-switch';
const CLEAR: DeskHalt = { consecutiveFailures: 0, halted: false, reason: null, at: null };

/** Read the saved kill-switch state straight from the store (for the reset script). */
export async function readHalt(db: DocStore): Promise<DeskHalt> {
  return { ...CLEAR, ...(await db.loadAll<DeskHalt>(STATE_COLLECTION)).get(HALT_ID) };
}

/** Clear the saved kill switch (for the reset script; a running server keeps its own copy until restarted). */
export async function clearHalt(db: DocStore): Promise<void> {
  await db.put(STATE_COLLECTION, HALT_ID, CLEAR);
}

export class Desk extends EventEmitter {
  private readonly decisions = new Map<string, DeskDecision>();
  /** Desk executions that ended before their decision was saved (a paid start can take a while to return). */
  private readonly endedEarly = new Map<string, { view: JobView; receipt: AmmReceipt | null }>();
  private readonly now: () => number;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private cycling: Promise<DeskDecision> | null = null;
  private running = false;
  private lastTradeAt: number | undefined;
  private halt: DeskHalt = { ...CLEAR };

  constructor(private readonly d: DeskDeps) {
    super();
    this.now = d.now ?? Date.now;
    d.jobs.on('done', (view: JobView, receipt: AmmReceipt | null) => void this.onJobDone(view, receipt));
  }

  private get collection() {
    return this.d.collection ?? 'desk-decisions';
  }

  async init(): Promise<void> {
    if (!this.d.db) return;
    for (const [id, dec] of await this.d.db.loadAll<DeskDecision>(this.collection)) this.decisions.set(id, dec);
    const ends = this.list(1000)
      .filter((x) => x.action.type === 'execution_started')
      .map((x) => (x.outcome?.endedAt ? Date.parse(x.outcome.endedAt) : Date.parse(x.at)));
    if (ends.length) this.lastTradeAt = Math.max(...ends);
    const saved = (await this.d.db.loadAll<DeskHalt>(STATE_COLLECTION)).get(HALT_ID);
    if (saved) this.halt = { ...CLEAR, ...saved };
  }

  get killAfter(): number {
    return this.d.killAfter ?? 3;
  }

  /** Kill-switch state. */
  haltState(): DeskHalt {
    return { ...this.halt };
  }

  /** Clear the kill switch. Run by a person (npm run desk:reset); the loop stays off until restarted. */
  async resetHalt(): Promise<void> {
    this.halt = { ...CLEAR };
    await this.d.db?.put(STATE_COLLECTION, HALT_ID, this.halt);
    this.d.log?.('Desk kill switch cleared');
  }

  private async countExecution(failed: boolean, why: string): Promise<void> {
    if (!failed) {
      if (this.halt.consecutiveFailures === 0) return;
      this.halt.consecutiveFailures = 0;
    } else {
      this.halt.consecutiveFailures++;
      if (!this.halt.halted && this.halt.consecutiveFailures >= this.killAfter) {
        this.halt.halted = true;
        this.halt.reason = `${this.halt.consecutiveFailures} failed executions in a row (last: ${why})`;
        this.halt.at = new Date(this.now()).toISOString();
        this.d.log?.(`Desk HALTED: ${this.halt.reason}. Run npm run desk:reset to clear.`);
        if (this.running) this.stop();
        this.emit('halted', this.haltState());
      }
    }
    await this.d.db?.put(STATE_COLLECTION, HALT_ID, this.halt);
  }

  /** Public settings for the feed. */
  info() {
    return {
      model: this.d.llm.model,
      wallet: this.d.owner,
      intervalSec: this.d.intervalSec,
      limits: this.d.limits,
      running: this.running,
      halted: this.halt.halted,
      haltReason: this.halt.reason,
      killAfter: this.killAfter,
      paysWithX402: !!this.d.startExecution,
      ratesOnErc8004: !!this.d.rate,
    };
  }

  get isRunning(): boolean {
    return this.running;
  }

  /** Start the loop: one cycle now, then one every intervalSec after the previous ends. */
  start(): void {
    if (this.running) return;
    if (this.halt.halted) {
      this.d.log?.(`Desk is halted (${this.halt.reason}); not starting. Run npm run desk:reset to clear.`);
      return;
    }
    this.running = true;
    this.d.log?.(`Desk loop on (every ${this.d.intervalSec}s, model ${this.d.llm.model})`);
    const tick = async () => {
      if (!this.running) return;
      await this.cycle().catch((e) => this.d.log?.(`desk cycle failed: ${e instanceof Error ? e.message : String(e)}`));
      if (this.running) this.timer = setTimeout(tick, this.d.intervalSec * 1000);
    };
    void tick();
  }

  stop(): void {
    this.running = false;
    clearTimeout(this.timer);
    this.d.log?.('Desk loop off');
  }

  /** Run one cycle (or join the one in progress). */
  cycle(): Promise<DeskDecision> {
    this.cycling ??= this.runCycle().finally(() => (this.cycling = null));
    return this.cycling;
  }

  /** USD the Desk has committed in the last 24 hours (trades it started). */
  spentTodayUsd(now = this.now()): number {
    const trades = this.list(1000)
      .filter((x) => x.action.type === 'execution_started' && x.tradeUsd !== null)
      .map((x) => ({ at: Date.parse(x.at), usd: x.tradeUsd! }));
    return spentToday(trades, now);
  }

  private async runCycle(): Promise<DeskDecision> {
    const now = this.now();
    const lim = this.d.limits;
    let body: DecisionBody;

    // 0. Kill switch: once halted, nothing is asked or started until a person clears it.
    if (this.halt.halted) {
      body = { snapshot: null, llm: null, proposal: null, tradeUsd: null, guardrails: null, action: { type: 'halted', message: `halted: ${this.halt.reason}` } };
      return this.record(body, now);
    }

    // 1. Facts.
    let snap: DeskSnapshot;
    try {
      const [bal, wethUsd] = await Promise.all([this.d.market.balances(), this.d.market.wethUsd()]);
      snap = {
        now,
        balances: { USDC: { amount: bal.USDC, usd: bal.USDC }, WETH: { amount: bal.WETH, usd: bal.WETH * wethUsd } },
        wethUsd,
        spentTodayUsd: this.spentTodayUsd(now),
        lastTradeAt: this.lastTradeAt,
        busy: this.d.jobs.busy,
      };
    } catch (e) {
      body = { snapshot: null, llm: null, proposal: null, tradeUsd: null, guardrails: null, action: { type: 'error', message: `could not read the wallet or price: ${errMsg(e)}` } };
      return this.record(body, now);
    }
    const usd = { USDC: r2(snap.balances.USDC.usd), WETH: r2(snap.balances.WETH.usd), total: r2(snap.balances.USDC.usd + snap.balances.WETH.usd) };
    const snapshot: DecisionBody['snapshot'] = {
      balances: { USDC: snap.balances.USDC.amount, WETH: snap.balances.WETH.amount },
      usd,
      wethUsd: r2(snap.wethUsd),
      wethSharePct: r2(wethShare(snap.balances) * 100),
      targetSharePct: r2(lim.targetSplit * 100),
      spentTodayUsd: r2(snap.spentTodayUsd),
      busy: snap.busy,
    };

    // 2. Ask the LLM.
    const p = await propose(snap, lim, this.d.llm, { timeoutMs: this.d.llmTimeoutMs });
    const llm = { model: p.model, source: p.source, ms: p.ms, error: p.error };
    if (p.proposal.action === 'wait') {
      body = { snapshot, llm, proposal: p.proposal, tradeUsd: null, guardrails: null, action: { type: 'none' } };
      return this.record(body, now);
    }

    // 3. Guardrails.
    const prop = p.proposal;
    const tradeUsd = r2(prop.tokenIn.toUpperCase() === 'WETH' ? Number(prop.amountIn) * snap.wethUsd : Number(prop.amountIn));
    const ctx: GuardContext = { ...snap, tradeUsd: Number.isFinite(tradeUsd) ? tradeUsd : Infinity, busy: this.d.jobs.busy };
    const g = checkProposal(prop, ctx, lim);
    const guardrails = { verdict: g.verdict, summary: g.summary, checks: g.checks };

    // 4. Act.
    let action: DeskAction = { type: 'none' };
    if (g.verdict === 'allow') {
      const ok = this.d.confirm ? await this.d.confirm({ proposal: prop, tradeUsd }) : true;
      if (!ok) action = { type: 'declined_by_operator' };
      else {
        try {
          const start = this.d.startExecution ?? ((r: StartRequest) => this.d.jobs.start(r));
          const job = await start({
            owner: this.d.owner,
            tokenIn: prop.tokenIn,
            amountIn: prop.amountIn,
            slices: prop.slices,
            deadlineSec: prop.deadlineSec,
            maxSlippageBps: prop.maxSlippageBps,
            source: 'desk',
            decidedAt: now, // the executor refuses it if this cycle took too long
          });
          action = { type: 'execution_started', executionId: job.id };
          this.lastTradeAt = now;
        } catch (e) {
          if (e instanceof UniswapJobsError && e.code === 'decision_expired') action = { type: 'expired', message: e.message };
          else {
            action = { type: 'error', message: `execution did not start: ${errMsg(e)}` };
            // A refusal by the executor's limits (4xx) is not a failed execution; anything else is.
            if (!(e instanceof UniswapJobsError)) await this.countExecution(true, errMsg(e));
          }
        }
      }
    }
    body = { snapshot, llm, proposal: prop, tradeUsd, guardrails, action };
    return this.record(body, now);
  }

  private async record(body: DecisionBody, now: number): Promise<DeskDecision> {
    const dec = buildDecision(body, now);
    this.decisions.set(dec.id, dec);
    await this.d.db?.put(this.collection, dec.id, dec);
    const a = dec.action;
    this.d.log?.(
      `desk ${dec.id}: ${dec.proposal?.action ?? a.type}${dec.guardrails ? ` -> ${dec.guardrails.verdict}` : ''}${a.type === 'execution_started' ? ` -> ${a.executionId}` : 'message' in a ? ` (${a.message})` : ''}`,
    );
    this.emit('decision', dec);
    const early = a.type === 'execution_started' ? this.endedEarly.get(a.executionId) : undefined;
    if (early && a.type === 'execution_started') {
      this.endedEarly.delete(a.executionId);
      await this.onJobDone(early.view, early.receipt);
    }
    return dec;
  }

  private async onJobDone(view: JobView, receipt: AmmReceipt | null): Promise<void> {
    if (view.source !== 'desk') return;
    const dec = [...this.decisions.values()].find((x) => x.action.type === 'execution_started' && x.action.executionId === view.id);
    if (!dec) {
      this.endedEarly.set(view.id, { view, receipt });
      return;
    }
    dec.outcome = {
      state: view.state,
      outcome: view.outcome,
      filledIn: view.filledIn,
      filledOut: view.filledOut,
      receiptHash: receipt?.hash.value ?? null,
      error: view.error,
      endedAt: view.endedAt ? new Date(view.endedAt).toISOString() : null,
      ...(view.payment !== undefined ? { fee: view.payment } : {}),
    };
    if (view.endedAt) this.lastTradeAt = view.endedAt;
    await this.d.db?.put(this.collection, dec.id, dec);
    this.emit('decision', dec);
    // ERC-8004: rate paid executions that produced a receipt. Never blocks the loop's bookkeeping.
    if (this.d.rate && view.payment && receipt) {
      let rating: FeedbackRecord | null = null;
      try {
        rating = await this.d.rate(dec.id, view, receipt);
      } catch (e) {
        this.d.log?.(`desk ${dec.id}: ERC-8004 rating failed: ${errMsg(e)}`);
      }
      if (rating && dec.outcome) {
        dec.outcome.rating = rating;
        await this.d.db?.put(this.collection, dec.id, dec);
        this.emit('decision', dec);
      }
    }
    // Kill switch: a failed or unfilled execution counts; a filled or partial one resets the count; a canceled one is neither.
    if (view.state !== 'canceled') await this.countExecution(view.state === 'failed' || view.outcome === 'unfilled', view.error ?? view.outcome ?? view.state);
  }

  get(id: string): DeskDecision | undefined {
    return this.decisions.get(id);
  }

  /** Newest first. */
  list(limit = 50): DeskDecision[] {
    return [...this.decisions.values()].sort((a, b) => b.at.localeCompare(a.at) || b.id.localeCompare(a.id)).slice(0, limit);
  }
}

const r2 = (x: number) => Math.round(x * 100) / 100;
const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));
