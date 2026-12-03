import type { ExecutionReport } from '../report/Report.js';
import type { RecordedFill } from '../engine/Execution.js';
import type { TelegraphCheck } from '../telegraph/Telegraph.js';
import type { LiquidityPlan } from '../telegraph/liquidity.js';
import { VENUE_UPTIME_PROBES, type VenueHealth } from '../telegraph/venueHealth.js';

export const RECEIPT_SCHEMA = 'argus.receipt.v1';

/** What the v1 views read from a running execution's toJSON() or a stored record (same fields). */
export interface ExecutionSnapshot {
  id: string;
  mode: 'paper' | 'live';
  /** The market, e.g. "ETH-USD" (absent on records from before multi-market). */
  symbol?: string | null;
  side: 'buy' | 'sell';
  size: string;
  deadlineSec?: number;
  maxSlippageBps?: number;
  preset?: string;
  fallback?: string;
  state: string;
  createdAt: number;
  endedAt: number | null;
  deadline?: number;
  timeLeftSec?: number;
  arrivalMid?: string | null;
  limitPrice?: string | null;
  filled?: string;
  working?: { id: string; price: string; size: string; filled: string; queue: { place: number | null; sizeAhead: string; estimating: boolean; etaSec: number | null } | null } | null;
  status?: string | null;
  fills?: RecordedFill[];
  error?: string | null;
  report?: ExecutionReport | null;
  audit?: unknown;
}

export interface VenueInfo {
  exchange: string;
  network: 'mainnet' | 'testnet';
  symbol: string;
}

export interface ExecutionMeta {
  apiKeyId?: string;
  clientRef?: string;
  telegraph?: TelegraphCheck;
  telegraphPreCross?: TelegraphCheck;
  telegraphLiquidity?: LiquidityPlan;
  telegraphVenue?: VenueHealth;
}

/** The Telegraph price check as v1 reports it: what was bought, from whom, for how much, and how it compared. */
export function telegraphView(t: TelegraphCheck | undefined) {
  if (!t) return null;
  return {
    intent: t.intent,
    params: t.params,
    status: t.status,
    reason: t.reason,
    network: t.network,
    checkedAt: t.checkedAt,
    consensus: t.consensus ?? 'single_source',
    telegraphPrice: t.telegraphPrice,
    consensusPrice: t.consensusPrice ?? t.telegraphPrice,
    venueMid: t.venueMid,
    deviationBps: t.deviationBps,
    maxDeviationBps: t.maxDeviationBps,
    quorum: t.quorum ?? null,
    outlierBps: t.outlierBps ?? null,
    outliers: t.outliers ?? [],
    // Each paid ask: who answered, what it said, what it cost and its own receipt.
    answers: (t.answers ?? []).map((a) => ({
      requestedMinerId: a.requestedMinerId,
      minerId: a.minerId,
      minerName: a.minerName,
      price: a.price,
      ok: a.ok,
      error: a.error,
      costUsd: a.costUsd,
      signalHash: a.signalHash,
      receiptHash: a.receiptHash,
      txHash: a.txHash,
      durationMs: a.durationMs,
    })),
    costUsd: t.costUsd,
    totalCostUsd: t.totalCostUsd ?? t.costUsd,
    provider: { minerId: t.minerId, minerName: t.minerName },
    signalHash: t.signalHash,
    receiptHash: t.receiptHash,
    txHash: t.txHash,
    receipt: t.receipt,
  };
}

/** The pre-trade consensus check, with the deadline re-check (if one ran) as `preCross`. */
export function telegraphWithPreCross(meta: ExecutionMeta) {
  const main = telegraphView(meta.telegraph);
  const preCross = telegraphView(meta.telegraphPreCross);
  const liquidity = liquidityView(meta.telegraphLiquidity);
  const venue = venueView(meta.telegraphVenue);
  if (!main && !preCross && !liquidity && !venue) return null;
  return { ...(main ?? {}), preCross, liquidity, venue };
}

/** The venue health check: who checked which endpoint, what they found, and the receipt. */
export function venueView(v: VenueHealth | undefined) {
  if (!v) return null;
  const a = v.answer;
  return {
    intent: v.intent,
    params: v.params,
    status: v.status,
    reason: v.reason,
    statusCode: v.statusCode,
    latencyMs: v.latencyMs,
    checkedBy: { partner: v.partner, minerId: a?.minerId ?? v.minerId },
    via: v.via ?? (a?.ok ? 'telegraph' : null),
    checkedAt: v.checkedAt,
    totalCostUsd: v.totalCostUsd,
    signalHash: a?.signalHash ?? null,
    receiptHash: a?.receiptHash ?? null,
    txHash: a?.txHash ?? null,
    uptime: v.uptime
      ? {
          intent: v.uptime.intent,
          params: v.uptime.params,
          uptimePct: v.uptime.uptimePct,
          targetPct: v.uptime.targetPct,
          compliant: v.uptime.compliant,
          costUsd: v.uptime.costUsd,
          signalHash: v.uptime.answer?.signalHash ?? null,
          receiptHash: v.uptime.answer?.receiptHash ?? null,
          probes: VENUE_UPTIME_PROBES,
        }
      : null,
  };
}

/** The liquidity plan, with each paid answer reduced to who answered, what and its receipt. */
export function liquidityView(l: LiquidityPlan | undefined) {
  if (!l) return null;
  return {
    action: l.action,
    reasons: l.reasons,
    presetBefore: l.presetBefore,
    presetAfter: l.presetAfter,
    strike: l.strike,
    thinDepthPct: l.thinDepthPct,
    minPoolLiquidityUsd: l.minPoolLiquidityUsd,
    market: l.market && {
      intent: l.market.intent,
      params: l.market.params,
      status: l.market.status,
      reason: l.market.reason,
      liquidityUsd: l.market.liquidityUsd,
      consensus: l.market.consensus,
      outliers: l.market.outliers,
      totalCostUsd: l.market.totalCostUsd,
      answers: l.market.answers.map((a) => ({
        requestedMinerId: a.requestedMinerId,
        minerId: a.minerId,
        minerName: a.minerName,
        liquidityUsd: (a.result as { liquidity_usd?: unknown } | null)?.liquidity_usd ?? null,
        ok: a.ok,
        error: a.error,
        costUsd: a.costUsd,
        signalHash: a.signalHash,
        receiptHash: a.receiptHash,
        txHash: a.txHash,
      })),
    },
  };
}

const FINISHED = new Set(['done', 'canceled', 'failed']);
export const isFinished = (j: { state: string }) => FINISHED.has(j.state);

/** How much of the order filled, once it has finished. */
function outcome(j: ExecutionSnapshot): 'filled' | 'partially_filled' | 'not_filled' | null {
  if (!isFinished(j)) return null;
  const filled = Number(j.report?.filledSize ?? j.filled ?? 0);
  const size = Number(j.size);
  if (filled <= 0) return 'not_filled';
  return filled >= size - 1e-12 ? 'filled' : 'partially_filled';
}

/** The v1 view of an execution: stable field names for programs, no UI-only detail. */
export function executionView(j: ExecutionSnapshot, venueIn: VenueInfo, meta: ExecutionMeta = {}) {
  const venue = j.symbol ? { ...venueIn, symbol: j.symbol } : venueIn;
  const w = j.working;
  return {
    object: 'execution' as const,
    id: j.id,
    clientRef: meta.clientRef ?? null,
    venue,
    mode: j.mode,
    side: j.side,
    size: j.size,
    params: { deadlineSec: j.deadlineSec ?? null, maxSlippageBps: j.maxSlippageBps ?? null, preset: j.preset ?? null, fallback: j.fallback ?? null },
    state: j.state,
    outcome: outcome(j),
    createdAt: j.createdAt,
    endedAt: j.endedAt,
    deadline: j.deadline ?? null,
    timeLeftSec: isFinished(j) ? 0 : (j.timeLeftSec ?? null),
    arrivalMid: j.arrivalMid ?? null,
    limitPrice: j.limitPrice ?? null,
    filled: j.report?.filledSize ?? j.filled ?? '0',
    workingOrder: w
      ? {
          price: w.price,
          size: w.size,
          filled: w.filled,
          queue: w.queue ? { place: w.queue.place, sizeAhead: w.queue.sizeAhead, estimating: w.queue.estimating, etaSec: w.queue.etaSec } : null,
        }
      : null,
    message: j.status ?? null,
    error: j.error ?? null,
    fillCount: j.fills?.length ?? 0,
    telegraph: telegraphWithPreCross(meta),
    receipt: isFinished(j) ? `/v1/executions/${j.id}/receipt` : null,
  };
}

type Check = 'pass' | 'fail' | 'unknown';

/** Fairness checks per fill (live only): each is "pass", "fail" or "unknown". */
function checks(c: Record<string, unknown> | undefined) {
  if (!c) return null;
  const pick = (k: string): Check | null => (c[k] === 'pass' || c[k] === 'fail' || c[k] === 'unknown' ? c[k] : null);
  return {
    pending: c.pending === true,
    bestPrice: pick('bestPrice'),
    firstInLine: pick('firstInLine'),
    onTape: pick('onTape'),
    linked: typeof c.linked === 'boolean' ? c.linked : null,
    note: typeof c.note === 'string' ? c.note : null,
  };
}

/** One fill as v1 reports it, on the event stream and in receipts. */
export function fillView(f: RecordedFill) {
  return {
    time: f.ts,
    size: f.size,
    price: f.price,
    liquidity: f.isMaker ? ('maker' as const) : ('taker' as const),
    venueFee: f.fee,
    builderFee: f.builderFee ?? null,
    tradeId: f.tradeId ?? null,
    checks: checks(f.checks),
  };
}

/**
 * Receipt v1: one self-contained record of what happened and what it cost, against
 * a market order placed at the moment the execution started. Amounts are decimal
 * strings in USD; sizes in the base asset.
 */
export function buildReceipt(j: ExecutionSnapshot, venueIn: VenueInfo, meta: ExecutionMeta = {}) {
  const venue = j.symbol ? { ...venueIn, symbol: j.symbol } : venueIn;
  const r = j.report ?? null;
  const fills = (j.fills ?? []).map(fillView);
  const orders = (j.audit as { orders?: unknown[] } | null | undefined)?.orders ?? null;
  return {
    schema: RECEIPT_SCHEMA,
    executionId: j.id,
    clientRef: meta.clientRef ?? null,
    apiKeyId: meta.apiKeyId ?? null,
    venue,
    mode: j.mode,
    side: j.side,
    requested: {
      size: j.size,
      deadlineSec: j.deadlineSec ?? null,
      maxSlippageBps: j.maxSlippageBps ?? null,
      preset: j.preset ?? null,
      fallback: j.fallback ?? null,
    },
    state: j.state,
    outcome: outcome(j),
    error: j.error ?? null,
    timing: { createdAt: j.createdAt, endedAt: j.endedAt, durationMs: j.endedAt ? j.endedAt - j.createdAt : null },
    arrival: { mid: r?.arrivalMid ?? j.arrivalMid ?? null, limitPrice: j.limitPrice ?? null },
    result: r
      ? { filledSize: r.filledSize, avgPrice: r.avgPrice, notional: r.notional, makerShare: r.makerShare, makerSize: r.makerSize }
      : null,
    costs: r ? { priceVsArrival: r.priceCost, venueFees: r.strikeFees, builderFee: r.argusFee, total: r.totalCost } : null,
    benchmark: r
      ? {
          description: 'Market order for the filled size, walked through the order book at arrival, plus the taker fee',
          avgPrice: r.baselineAvg,
          cost: r.baselineCost,
          saved: r.savings,
          savedBps: r.savingsBps,
        }
      : null,
    fills,
    venueOrders: orders,
    telegraph: telegraphWithPreCross(meta),
    notes: r?.notes ?? [],
  };
}

export type Receipt = ReturnType<typeof buildReceipt>;
export type ExecutionView = ReturnType<typeof executionView>;
