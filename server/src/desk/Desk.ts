// Argus Desk: the buyer agent's loop.
// Each cycle: read the wallet and the WETH price -> ask the LLM -> run the guardrails ->
// if allowed, start a sliced Uniswap execution (source "desk") -> log the decision (hashed).
// One cycle at a time; the loop is off unless started.

import { EventEmitter } from 'node:events';
import type { DocStore } from '../db/DocStore.js';
import type { JobView, StartRequest } from '../uniswap/jobs.js';
import type { AmmReceipt } from '../uniswap/receipt.js';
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
}

export class Desk extends EventEmitter {
  private readonly decisions = new Map<string, DeskDecision>();
  private readonly now: () => number;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private cycling: Promise<DeskDecision> | null = null;
  private running = false;
  private lastTradeAt: number | undefined;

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
  }

  /** Public settings for the feed. */
  info() {
    return { model: this.d.llm.model, wallet: this.d.owner, intervalSec: this.d.intervalSec, limits: this.d.limits, running: this.running };
  }

  get isRunning(): boolean {
    return this.running;
  }

  /** Start the loop: one cycle now, then one every intervalSec after the previous ends. */
  start(): void {
    if (this.running) return;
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

  /** USD the Desk has committed today (trades it started). */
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
          const job = await this.d.jobs.start({
            owner: this.d.owner,
            tokenIn: prop.tokenIn,
            amountIn: prop.amountIn,
            slices: prop.slices,
            deadlineSec: prop.deadlineSec,
            maxSlippageBps: prop.maxSlippageBps,
            source: 'desk',
          });
          action = { type: 'execution_started', executionId: job.id };
          this.lastTradeAt = now;
        } catch (e) {
          action = { type: 'error', message: `execution did not start: ${errMsg(e)}` };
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
      `desk ${dec.id}: ${dec.proposal?.action ?? 'error'}${dec.guardrails ? ` -> ${dec.guardrails.verdict}` : ''}${a.type === 'execution_started' ? ` -> ${a.executionId}` : a.type === 'error' ? ` (${a.message})` : ''}`,
    );
    this.emit('decision', dec);
    return dec;
  }

  private async onJobDone(view: JobView, receipt: AmmReceipt | null): Promise<void> {
    if (view.source !== 'desk') return;
    const dec = [...this.decisions.values()].find((x) => x.action.type === 'execution_started' && x.action.executionId === view.id);
    if (!dec) return;
    dec.outcome = {
      state: view.state,
      outcome: view.outcome,
      filledIn: view.filledIn,
      filledOut: view.filledOut,
      receiptHash: receipt?.hash.value ?? null,
      error: view.error,
      endedAt: view.endedAt ? new Date(view.endedAt).toISOString() : null,
    };
    if (view.endedAt) this.lastTradeAt = view.endedAt;
    await this.d.db?.put(this.collection, dec.id, dec);
    this.emit('decision', dec);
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
