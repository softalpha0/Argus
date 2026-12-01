import { Decimal } from 'decimal.js';
import { median } from './math.js';
import { verifySignal, type SignalVerification } from './verify.js';

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

const PRICE_INTENT = 'CRYPTO_PRICE_USD';
/** At most this many receipts are re-fetched per delivery (a risk check pays three to five miners). */
export const MAX_RECEIPTS = 8;
const DEFAULT_OUTLIER_BPS = 25;

/** One paid answer as a delivery states it. */
export interface StatedAnswer {
  miner: string | null;
  minerId: string | null;
  price: string;
  signalHash: string;
  receiptHash: string | null;
}

/** A risk-check delivery reduced to what can be checked, whichever shape it came in. */
export interface StatedDelivery {
  verdict: string | null;
  consensusPrice: string | null;
  strikePrice: string | null;
  gapBps: string | null;
  limitBps: number | null;
  outlierBps: number;
  answers: StatedAnswer[];
}

export type DeliveryDecision = 'accept' | 'reject' | 'inconclusive';

export interface DeliveryCheck {
  name: 'receipts' | 'consensus' | 'gap' | 'verdict';
  /** true passed, false failed, null could not be checked. */
  ok: boolean | null;
  detail: string;
}

export interface DeliveryEvaluation {
  decision: DeliveryDecision;
  summary: string;
  checkedAt: string;
  node: string;
  checks: DeliveryCheck[];
  receipts: (SignalVerification & { minerName: string | null; statedPrice: string; receiptHash: string | null })[];
  /** What this evaluation can't vouch for. */
  limits: string[];
}

const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : typeof v === 'number' && Number.isFinite(v) ? String(v) : null);
const num = (v: unknown): number | null => { const s = str(v); return s !== null && Number.isFinite(Number(s)) ? Number(s) : null; };
const HASH = /^0x[0-9a-fA-F]{64}$/;

/**
 * Reads a risk-check delivery in any of Argus's shapes: the v1 API (`price`), the website endpoint (`telegraph`), or
 * the Virtuals ACP deliverable (`price.miners`, `telegraphConsensus`). Returns null when it isn't a risk check.
 */
export function parseDelivery(input: unknown): StatedDelivery | null {
  let d = input;
  if (typeof d === 'string') { try { d = JSON.parse(d); } catch { return null; } }
  if (!d || typeof d !== 'object') return null;
  const o = d as Record<string, unknown>;
  const p = (o.price ?? o.telegraph ?? null) as Record<string, unknown> | null;
  const verdict = str(o.verdict);
  if (!p) return verdict ? { verdict, consensusPrice: null, strikePrice: null, gapBps: null, limitBps: null, outlierBps: DEFAULT_OUTLIER_BPS, answers: [] } : null;
  const raw = (Array.isArray(p.answers) ? p.answers : Array.isArray(p.miners) ? p.miners : []) as Record<string, unknown>[];
  const answers: StatedAnswer[] = [];
  for (const a of raw) {
    const signalHash = str(a.signalHash ?? a.signal);
    const price = str(a.price);
    if (!signalHash || !price || !HASH.test(signalHash)) continue;
    const minerId = str(a.minerId) ?? (/^\d+$/.test(str(a.miner) ?? '') ? str(a.miner) : null);
    answers.push({ miner: str(a.minerName ?? a.miner) ?? minerId, minerId, price, signalHash, receiptHash: str(a.receiptHash ?? a.receipt) });
  }
  return {
    verdict,
    consensusPrice: str(p.consensusPrice ?? p.telegraphConsensus ?? p.telegraphPrice),
    strikePrice: str(p.venueMid ?? p.strike),
    gapBps: str(p.deviationBps ?? p.gapBps),
    limitBps: num(p.maxDeviationBps ?? p.limitBps),
    outlierBps: num(p.outlierBps) ?? DEFAULT_OUTLIER_BPS,
    answers,
  };
}

const bps = (a: Decimal, ref: Decimal) => a.minus(ref).abs().div(ref).mul(10_000);

/**
 * Independently evaluates a delivery before the buyer pays for it (Telegraph use case #53): re-fetches every receipt
 * from the Telegraph node, recomputes the consensus price and the gap from the verified answers, and checks the
 * verdict follows from them. Accept only when everything checks out; reject on any mismatch; inconclusive when the
 * node couldn't be reached.
 */
export async function evaluateDelivery(nodeUrl: string, input: unknown, opts: { fetch?: FetchLike; timeoutMs?: number; retries?: number; now?: () => number } = {}): Promise<DeliveryEvaluation> {
  const node = nodeUrl.replace(/\/$/, '');
  const checkedAt = new Date((opts.now ?? Date.now)()).toISOString();
  const limits = ["Strike's price is Argus's own order-book reading; Telegraph's record can't confirm it, so the gap is checked for consistency, not against an outside source."];
  const d = parseDelivery(input);
  if (!d) return { decision: 'reject', summary: 'Not an Argus risk-check delivery.', checkedAt, node, checks: [], receipts: [], limits };

  const checks: DeliveryCheck[] = [];
  const answers = d.answers.slice(0, MAX_RECEIPTS);
  const receipts = await Promise.all(
    answers.map(async (a) => ({
      ...(await verifySignal(node, { signalHash: a.signalHash, intent: PRICE_INTENT, minerId: a.minerId, value: a.price }, { fetch: opts.fetch, timeoutMs: opts.timeoutMs, retries: opts.retries })),
      minerName: a.miner,
      statedPrice: a.price,
      receiptHash: a.receiptHash,
    })),
  );
  const good = receipts.filter((r) => r.ok);
  const bad = receipts.filter((r) => !r.ok && !r.unreachable);
  const unreachable = receipts.filter((r) => r.unreachable);

  // 1. Every receipt exists on Telegraph and says what the delivery says.
  if (!receipts.length) checks.push({ name: 'receipts', ok: d.verdict === 'trade' || d.verdict === 'work_slowly' ? false : null, detail: 'The delivery lists no paid Telegraph answers.' });
  else if (bad.length) checks.push({ name: 'receipts', ok: false, detail: `${bad.length} of ${receipts.length} receipts don't match Telegraph's record (${bad.map((r) => `${r.minerName ?? r.signalHash.slice(0, 10)}: ${r.error}`).join('; ')}).` });
  else if (unreachable.length) checks.push({ name: 'receipts', ok: null, detail: `${good.length} of ${receipts.length} receipts verified; the Telegraph node didn't answer for ${unreachable.length}.` });
  else checks.push({ name: 'receipts', ok: true, detail: `All ${receipts.length} receipts are on Telegraph's record with the same miner, intent and price.` });

  // 2. The consensus price follows from the verified answers (median after dropping outliers).
  let consensus: Decimal | null = null;
  if (good.length) {
    const prices = good.map((r) => new Decimal(r.statedPrice));
    const mid = median(prices);
    const agreeing = prices.filter((x) => bps(x, mid).lte(d.outlierBps));
    consensus = agreeing.length >= 2 ? median(agreeing) : null;
    if (!d.consensusPrice) checks.push({ name: 'consensus', ok: consensus === null ? true : null, detail: consensus === null ? 'No consensus stated, and the verified answers don\'t make one.' : `The verified answers give ${consensus.toFixed(2)}, but the delivery states no consensus.` });
    else if (!consensus) checks.push({ name: 'consensus', ok: unreachable.length ? null : false, detail: `The delivery states ${d.consensusPrice}, but fewer than two verified answers agree.` });
    else {
      const diff = consensus.minus(d.consensusPrice).abs();
      const ok = diff.lte(0.01) || diff.div(consensus).lte(1e-6);
      checks.push({ name: 'consensus', ok, detail: ok ? `Recomputed from the verified answers: ${consensus.toFixed(2)} (stated ${new Decimal(d.consensusPrice).toFixed(2)}).` : `Recomputed ${consensus.toFixed(2)}, but the delivery states ${d.consensusPrice}.` });
    }
  } else if (receipts.length) checks.push({ name: 'consensus', ok: null, detail: 'No verified answers to recompute the consensus from.' });

  // 3. The gap to Strike follows from the consensus and Strike's stated price.
  const ref = consensus ?? (d.consensusPrice ? new Decimal(d.consensusPrice) : null);
  let gap: Decimal | null = null;
  if (ref && d.strikePrice && Number(d.strikePrice) > 0) {
    gap = bps(ref, new Decimal(d.strikePrice));
    if (d.gapBps !== null) {
      const ok = gap.minus(d.gapBps).abs().lte(0.05);
      checks.push({ name: 'gap', ok, detail: ok ? `Gap to Strike recomputed: ${gap.toFixed(2)} bps (stated ${d.gapBps}).` : `Gap recomputed as ${gap.toFixed(2)} bps, but the delivery states ${d.gapBps}.` });
    }
  }

  // 4. The verdict follows from the gap: a price outside the limit can't be called safe.
  if (d.verdict && gap && d.limitBps !== null) {
    const outside = gap.gt(d.limitBps);
    const saysSafe = d.verdict === 'trade' || d.verdict === 'work_slowly';
    const ok = !(outside && saysSafe);
    checks.push({ name: 'verdict', ok, detail: ok ? `Verdict "${d.verdict}" is consistent with a ${gap.toFixed(2)} bps gap (limit ${d.limitBps} bps).` : `Verdict "${d.verdict}" calls it safe, but the gap ${gap.toFixed(2)} bps is over the ${d.limitBps} bps limit.` });
  } else if (d.verdict === 'trade' && !consensus) checks.push({ name: 'verdict', ok: unreachable.length ? null : false, detail: 'Verdict "trade" without a verified consensus price.' });

  const failed = checks.filter((c) => c.ok === false);
  const open = checks.filter((c) => c.ok === null);
  const decision: DeliveryDecision = failed.length ? 'reject' : open.length && unreachable.length ? 'inconclusive' : 'accept';
  const summary =
    decision === 'accept'
      ? receipts.length
        ? `Verified against Telegraph: ${good.length}/${receipts.length} receipts match, and the price, gap and verdict follow from them.`
        : 'Nothing paid to verify: the verdict did not rely on Telegraph answers.'
      : decision === 'reject'
        ? `Rejected: ${failed.map((c) => c.detail).join(' ')}`
        : `Inconclusive: the Telegraph node didn't answer for ${unreachable.length} receipt${unreachable.length === 1 ? '' : 's'}; try again.`;
  return { decision, summary, checkedAt, node, checks, receipts, limits };
}
