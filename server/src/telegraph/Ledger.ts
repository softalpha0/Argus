import { Decimal } from 'decimal.js';
import type { Logger } from 'pino';
import type { DocStore } from '../db/DocStore.js';
import { median } from './math.js';
import type { TelegraphAnswer, TelegraphCheck } from './Telegraph.js';
import type { LiquidityPlan } from './liquidity.js';
import type { VenueHealth } from './venueHealth.js';

/** Which of Argus's checks a ledger entry is. */
/** pre-trade/liquidity/pre-cross run around Argus's own orders; risk-check is the price check sold as a service. */
/** venue-health is the partner check (MONEY OWED's miner) that Strike's order-book API is up. */
export type LedgerKind = 'pre-trade' | 'liquidity' | 'pre-cross' | 'risk-check' | 'venue-health';

/** One paid (or attempted) Telegraph ask, as the public proof page shows it. */
export interface LedgerAnswer {
  requestedMinerId: string | null;
  minerId: string | null;
  minerName: string | null;
  /** The price (CRYPTO_PRICE_USD) or pool liquidity (LIQUIDITY_DEPTH_VERIFY_GENERAL) the miner answered. */
  value: string | null;
  ok: boolean;
  httpStatus: number | null;
  error: string | null;
  costUsd: number | null;
  signalHash: string | null;
  receiptHash: string | null;
  txHash: string | null;
  durationMs: number;
  /** Arrived after the re-check already had its price (still paid, so still listed). */
  late: boolean;
}

/** One check Argus paid for, what it found and what Argus did about it. */
export interface LedgerEntry {
  id: string;
  at: number;
  network: 'mainnet' | 'testnet';
  /** The execution it belongs to, or null when the order was refused before it started. */
  executionId: string | null;
  mode: 'paper' | 'live';
  /** The market, e.g. "ETH-USD". */
  symbol?: string;
  side: 'buy' | 'sell';
  size: string;
  kind: LedgerKind;
  intent: string;
  params: Record<string, unknown>;
  /** pass | blocked | unavailable for price checks; keep | patient | refuse for the liquidity plan. */
  status: string;
  /** What Argus did because of it, in plain words. */
  decision: string;
  /** True when this check stopped an order or a market order. */
  saved: boolean;
  reason: string | null;
  /** Consensus price, or the agreed pool liquidity. */
  value: string | null;
  /** The Strike price it was compared with. */
  venueRef: string | null;
  deviationBps: string | null;
  limitBps: number | null;
  consensus: string | null;
  quorum: { asked: number; answered: number; agreeing: number; required: number } | null;
  totalCostUsd: number;
  answers: LedgerAnswer[];
}

export interface OrderContext {
  executionId: string | null;
  network: 'mainnet' | 'testnet';
  mode: 'paper' | 'live';
  symbol?: string;
  side: 'buy' | 'sell';
  size: string;
}

export function ledgerAnswer(a: TelegraphAnswer, late = false): LedgerAnswer {
  const liq = (a.result as { liquidity_usd?: unknown } | null)?.liquidity_usd;
  return {
    requestedMinerId: a.requestedMinerId,
    minerId: a.minerId ?? a.requestedMinerId,
    minerName: a.minerName,
    value: a.price ?? (typeof liq === 'number' && Number.isFinite(liq) ? String(liq) : null),
    ok: a.ok,
    httpStatus: a.httpStatus,
    error: a.error,
    costUsd: a.costUsd,
    signalHash: a.signalHash,
    receiptHash: a.receiptHash,
    txHash: a.txHash,
    durationMs: a.durationMs,
    late,
  };
}

const sumCost = (answers: LedgerAnswer[]) => Number(answers.reduce((s, a) => s + (a.costUsd ?? 0), 0).toFixed(6));

/** A price check (pre-trade or re-check) as a ledger entry. */
export function priceEntry(id: string, kind: 'pre-trade' | 'pre-cross' | 'risk-check', c: TelegraphCheck, ctx: OrderContext, decision: string, saved: boolean): LedgerEntry {
  const answers = c.answers.map((a) => ledgerAnswer(a));
  return {
    id,
    at: c.checkedAt,
    ...ctx,
    kind,
    intent: c.intent,
    params: c.params,
    status: c.status,
    decision,
    saved,
    reason: c.reason,
    value: c.consensusPrice,
    venueRef: c.venueMid,
    deviationBps: c.deviationBps,
    limitBps: c.maxDeviationBps,
    consensus: c.consensus,
    quorum: c.quorum,
    totalCostUsd: sumCost(answers),
    answers,
  };
}

/** The liquidity plan as a ledger entry (with no paid answers when Strike's book alone refused the order). */
export function liquidityEntry(id: string, at: number, p: LiquidityPlan, ctx: OrderContext, decision: string, saved: boolean): LedgerEntry {
  const answers = (p.market?.answers ?? []).map((a) => ledgerAnswer(a));
  return {
    id,
    at,
    ...ctx,
    kind: 'liquidity',
    intent: p.market?.intent ?? 'LIQUIDITY_DEPTH_VERIFY_GENERAL',
    params: p.market?.params ?? {},
    status: p.action,
    decision,
    saved,
    reason: p.reasons.join('; '),
    value: p.market?.liquidityUsd ?? null,
    venueRef: null,
    deviationBps: p.strike.slippageBps,
    limitBps: null,
    consensus: p.market?.consensus ?? null,
    quorum: null,
    totalCostUsd: sumCost(answers),
    answers,
  };
}

/** The venue health check as a ledger entry: the partner miner's answer, with its status as the value. */
export function venueHealthEntry(id: string, v: VenueHealth, ctx: OrderContext, decision: string, saved: boolean): LedgerEntry {
  const answers: LedgerAnswer[] = v.answer ? [{ ...ledgerAnswer(v.answer), minerName: v.answer.minerName ?? v.partner, value: v.answer.ok && v.status !== 'unavailable' ? v.status : null }] : [];
  // Strike's 24-hour uptime from the same partner (SLA_COMPLIANCE_GENERAL), listed as its own paid answer.
  const up = v.uptime;
  if (up?.answer) answers.push({ ...ledgerAnswer(up.answer), minerName: `${up.answer.minerName ?? v.partner} (24h uptime)`, value: up.uptimePct !== null ? `${up.uptimePct}% uptime` : null });
  return {
    id,
    at: v.checkedAt,
    ...ctx,
    kind: 'venue-health',
    intent: v.intent,
    params: v.params,
    status: v.status,
    decision,
    saved,
    reason: v.reason,
    value: null,
    venueRef: v.statusCode === null ? null : `HTTP ${v.statusCode}${v.latencyMs !== null ? `, ${v.latencyMs} ms` : ''}`,
    deviationBps: null,
    limitBps: null,
    consensus: null,
    quorum: null,
    totalCostUsd: sumCost(answers),
    answers,
  };
}

/** What the public API shows: no wallet, no keys, and live executions stay private (their id is withheld). */
export function publicEntry(e: LedgerEntry) {
  return { ...e, executionId: e.mode === 'paper' ? e.executionId : null };
}

const bpsBetween = (a: Decimal, ref: Decimal) => a.minus(ref).abs().div(ref).mul(10_000);
/** An answer "agrees" when it's this close to the consensus: the price outlier band, and the pool-liquidity agreement band (10%). */
const AGREE_BPS: Record<string, number> = { CRYPTO_PRICE_USD: 25, LIQUIDITY_DEPTH_VERIFY_GENERAL: 1000 };

/**
 * Every Telegraph check Argus paid for, kept in the DocStore (Postgres on Render), so the proof page and
 * `npm run telegraph:verify` can show and re-check each payment.
 */
export class TelegraphLedger {
  private entries = new Map<string, LedgerEntry>();
  /** Late answers that arrived before their entry was written. */
  private pendingLate = new Map<string, LedgerAnswer[]>();
  /** Requests Argus's own miner endpoint served (F5). */
  private served = 0;

  constructor(
    private readonly db: DocStore,
    private readonly collection: string,
    private readonly logger: Logger,
  ) {}

  async init(): Promise<void> {
    this.entries = await this.db.loadAll<LedgerEntry>(this.collection);
  }

  record(entry: LedgerEntry): void {
    const late = this.pendingLate.get(entry.id);
    if (late) {
      this.pendingLate.delete(entry.id);
      entry = { ...entry, answers: [...entry.answers, ...late] };
      entry.totalCostUsd = sumCost(entry.answers);
    }
    this.entries.set(entry.id, entry);
    void this.db.put(this.collection, entry.id, entry).catch((err: Error) => this.logger.error({ err: err.message, id: entry.id }, 'failed to save Telegraph ledger entry'));
  }

  /** Updates an entry already recorded (e.g. the re-check's decision at the deadline). */
  update(id: string, patch: Partial<LedgerEntry>): void {
    const e = this.entries.get(id);
    if (e) this.record({ ...e, ...patch });
  }

  /** Adds a paid answer that came back after its check had decided (the slower miner of the raced re-check). */
  addLate(id: string, a: TelegraphAnswer): void {
    const la = ledgerAnswer(a, true);
    const e = this.entries.get(id);
    if (!e) {
      this.pendingLate.set(id, [...(this.pendingLate.get(id) ?? []), la]);
      return;
    }
    const answers = [...e.answers, la];
    this.record({ ...e, answers, totalCostUsd: sumCost(answers) });
  }

  noteServed(): void {
    this.served++;
  }

  get(id: string): LedgerEntry | undefined {
    return this.entries.get(id);
  }

  /** Newest first. */
  list(limit = 100): LedgerEntry[] {
    return [...this.entries.values()].sort((a, b) => b.at - a.at || b.id.localeCompare(a.id)).slice(0, Math.max(1, Math.min(limit, 1000)));
  }

  /** The answer with this signal hash, with its entry (only hashes Argus paid for can be verified through Argus). */
  findSignal(signalHash: string): { entry: LedgerEntry; answer: LedgerAnswer } | null {
    for (const entry of this.entries.values()) {
      const answer = entry.answers.find((a) => a.signalHash === signalHash);
      if (answer) return { entry, answer };
    }
    return null;
  }

  summary() {
    const all = [...this.entries.values()];
    const answers = all.flatMap((e) => e.answers.map((a) => ({ e, a })));
    const paid = answers.filter(({ a }) => a.ok && (a.costUsd ?? 0) > 0);
    const byKind = (kind: LedgerKind) => {
      const es = all.filter((e) => e.kind === kind);
      const counts: Record<string, number> = {};
      for (const e of es) counts[e.status] = (counts[e.status] ?? 0) + 1;
      return { total: es.length, ...counts };
    };
    // Per miner: how often it answered, and how far its prices were from the consensus it was part of.
    // The scorecard: answer rate, agreement with the consensus, gap, speed, and what a good answer cost Argus.
    const miners = new Map<string, { minerId: string; minerName: string | null; intents: Set<string>; asked: number; answered: number; compared: number; agreed: number; paidUsd: number; devs: Decimal[]; ms: number[] }>();
    for (const { e, a } of answers) {
      const id = a.minerId ?? a.requestedMinerId;
      if (!id) continue;
      const m = miners.get(id) ?? { minerId: id, minerName: a.minerName, intents: new Set<string>(), asked: 0, answered: 0, compared: 0, agreed: 0, paidUsd: 0, devs: [], ms: [] };
      m.minerName = m.minerName ?? a.minerName;
      m.intents.add(e.intent);
      m.asked++;
      if (a.ok && (a.costUsd ?? 0) > 0) m.paidUsd += a.costUsd!;
      if (a.value !== null) {
        m.answered++;
        m.ms.push(a.durationMs);
        if (e.value && Number(e.value) > 0) {
          const dev = bpsBetween(new Decimal(a.value), new Decimal(e.value));
          m.devs.push(dev);
          m.compared++;
          if (dev.lte(AGREE_BPS[e.intent] ?? AGREE_BPS.CRYPTO_PRICE_USD!)) m.agreed++;
        }
      }
      miners.set(id, m);
    }
    const times = all.map((e) => e.at);
    return {
      paidRequests: paid.length,
      failedRequests: answers.length - paid.length,
      spentUsd: Number(paid.reduce((s, { a }) => s + (a.costUsd ?? 0), 0).toFixed(6)),
      checks: { total: all.length, preTrade: byKind('pre-trade'), liquidity: byKind('liquidity'), preCross: byKind('pre-cross'), riskCheck: byKind('risk-check'), venueHealth: byKind('venue-health') },
      riskChecksSold: all.filter((e) => e.kind === 'risk-check').length,
      ordersRefused: all.filter((e) => e.saved && e.kind !== 'pre-cross').length,
      marketOrdersRefused: all.filter((e) => e.saved && e.kind === 'pre-cross').length,
      workedPatiently: all.filter((e) => e.kind === 'liquidity' && e.status === 'patient').length,
      executions: new Set(all.map((e) => e.executionId).filter(Boolean)).size,
      miners: [...miners.values()]
        .map((m) => ({
          minerId: m.minerId,
          minerName: m.minerName,
          intents: [...m.intents],
          asked: m.asked,
          answered: m.answered,
          medianDeviationBps: m.devs.length ? median(m.devs).toDecimalPlaces(2).toString() : null,
          medianMs: m.ms.length ? Number(median(m.ms.map((x) => new Decimal(x))).toFixed(0)) : null,
          answerRate: m.asked ? Number((m.answered / m.asked).toFixed(3)) : null,
          compared: m.compared,
          agreed: m.agreed,
          agreementRate: m.compared ? Number((m.agreed / m.compared).toFixed(3)) : null,
          paidUsd: Number(m.paidUsd.toFixed(6)),
          costPerGoodAnswerUsd: m.agreed ? Number((m.paidUsd / m.agreed).toFixed(4)) : null,
        }))
        // Best first: agrees with the consensus most often, then the smallest gap, then the fastest.
        .sort((a, b) => (b.agreementRate ?? -1) - (a.agreementRate ?? -1) || Number(a.medianDeviationBps ?? 1e9) - Number(b.medianDeviationBps ?? 1e9) || (a.medianMs ?? 1e9) - (b.medianMs ?? 1e9) || a.minerId.localeCompare(b.minerId)),
      argusMiner: { servedRequests: this.served },
      firstAt: times.length ? Math.min(...times) : null,
      lastAt: times.length ? Math.max(...times) : null,
    };
  }
}
