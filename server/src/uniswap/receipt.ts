// AMM receipt for a sliced Uniswap execution (argus.receipt.v1, venue "uniswap").
// Every slice's quote, amounts and tx link; average price; benchmark = one full-size quote at
// arrival; saving or cost in bps; the Argus fee; canonical JSON + SHA-256 so anyone can check it.

import crypto from 'node:crypto';
import { RECEIPT_SCHEMA } from '../api/receipt.js';
import type { ExecutionResult } from './executor.js';

export interface TokenInfo {
  address: string;
  symbol: string;
  decimals: number;
}

export interface ReceiptContext {
  chainId: number;
  network: string; // e.g. "base-sepolia"
  explorer: string; // e.g. "https://sepolia.basescan.org"
  wallet: string;
  tokenIn: TokenInfo;
  tokenOut: TokenInfo;
  /** Argus fee in bps of filled notional (in tokenIn). Not charged unless a payment rail is on. */
  feeBps: number;
  feeCharged: boolean;
  /** Other txs of the run (approvals), shown for completeness. */
  otherTxs?: { label: string; hash: string }[];
  id?: string;
  /** The x402 fee payment, when the order was paid for. */
  payment?: ReceiptPayment;
}

/** An x402 "upto" fee: the buyer signed `ceiling`; Argus settled `amount` (USDC atomic units). */
export interface ReceiptPayment {
  scheme: 'x402-upto';
  network: string;
  asset: string;
  payer: string;
  payTo: string;
  ceiling: string;
  amount: string;
  /** How `amount` was worked out. */
  basis: string;
  transaction: string | null;
  txUrl: string | null;
  error: string | null;
}

export interface AmmReceipt {
  schema: typeof RECEIPT_SCHEMA;
  object: 'receipt';
  id: string;
  venue: { exchange: 'uniswap'; network: string; chainId: number; explorer: string };
  wallet: string;
  tokenIn: TokenInfo;
  tokenOut: TokenInfo;
  plan: { amountIn: string; slices: number; deadlineSec: number; maxSlippageBps: number };
  outcome: ExecutionResult['status'];
  stoppedBy: string | null;
  startedAt: string;
  endedAt: string;
  benchmark: { amountIn: string; amountOut: string; price: string; source: string; at: string };
  limit: { amountOut: string; price: string };
  slices: {
    index: number;
    plannedAt: string;
    amountIn: string;
    minOut: string;
    status: string;
    quote: { amountOut: string; source: string; at: string } | null;
    fill: { amountOut: string; price: string; txHash: string; txUrl: string; at: string } | null;
    error: string | null;
  }[];
  filled: { amountIn: string; amountOut: string; avgPrice: string | null; pct: string };
  vsBenchmark: { benchmarkOutForFilled: string; differenceOut: string; bps: string } | null;
  fee: { bps: number; basis: 'filled notional in tokenIn'; amount: string; charged: boolean };
  payment?: ReceiptPayment;
  otherTxs: { label: string; hash: string; txUrl: string }[];
  hash: { alg: 'sha256'; of: 'canonical JSON of this receipt without "hash"'; value: string };
}

const iso = (ms: number) => new Date(ms).toISOString();

/** tokenOut per 1 tokenIn as a decimal string with 18 places (exact, floor). */
export function priceString(amountOut: bigint, amountIn: bigint, decIn: number, decOut: number): string {
  if (amountIn === 0n) throw new Error('amountIn is zero');
  const scaled = (amountOut * 10n ** BigInt(decIn + 18)) / (amountIn * 10n ** BigInt(decOut));
  return formatFixed(scaled, 18);
}

function formatFixed(v: bigint, places: number): string {
  const neg = v < 0n;
  const s = (neg ? -v : v).toString().padStart(places + 1, '0');
  return `${neg ? '-' : ''}${s.slice(0, -places)}.${s.slice(-places)}`;
}

/** (a − b) / b in bps, with 2 decimals, rounded toward zero. */
export function bpsString(a: bigint, b: bigint): string {
  if (b === 0n) throw new Error('benchmark is zero');
  return formatFixed(((a - b) * 1_000_000n) / b, 2);
}

/** Fee = feeBps/10,000 × filled amount, rounded up, at least 1 base unit when anything filled. */
export function feeAmount(filledIn: bigint, feeBps: number): bigint {
  if (filledIn === 0n || feeBps === 0) return 0n;
  const fee = (filledIn * BigInt(feeBps) + 9_999n) / 10_000n;
  return fee > 0n ? fee : 1n;
}

/** JSON with sorted keys, no whitespace; bigints as decimal strings; undefined dropped. */
export function canonicalJson(v: unknown): string {
  const canon = (x: unknown): unknown => {
    if (typeof x === 'bigint') return x.toString();
    if (Array.isArray(x)) return x.map(canon);
    if (x && typeof x === 'object') {
      return Object.fromEntries(
        Object.keys(x)
          .sort()
          .filter((k) => (x as Record<string, unknown>)[k] !== undefined)
          .map((k) => [k, canon((x as Record<string, unknown>)[k])]),
      );
    }
    return x;
  };
  return JSON.stringify(canon(v));
}

export function receiptHash(r: Omit<AmmReceipt, 'hash'> | AmmReceipt): string {
  const { hash: _h, ...body } = r as AmmReceipt;
  return crypto.createHash('sha256').update(canonicalJson(body)).digest('hex');
}

/** Recompute the hash and compare. */
export function verifyReceipt(r: AmmReceipt): { ok: boolean; expected: string; actual: string } {
  const actual = receiptHash(r);
  return { ok: actual === r.hash?.value, expected: r.hash?.value, actual };
}

export function buildReceipt(res: ExecutionResult, ctx: ReceiptContext): AmmReceipt {
  const { decimals: decIn } = ctx.tokenIn;
  const { decimals: decOut } = ctx.tokenOut;
  const txUrl = (h: string) => `${ctx.explorer.replace(/\/$/, '')}/tx/${h}`;
  const benchFor = res.filledIn > 0n ? (res.benchmark.amountOut * res.filledIn) / res.plan.amountIn : 0n;

  const body: Omit<AmmReceipt, 'hash'> = {
    schema: RECEIPT_SCHEMA,
    object: 'receipt',
    id: ctx.id ?? `uni_${crypto.createHash('sha256').update(`${ctx.wallet}:${res.startedAt}:${res.plan.amountIn}`).digest('hex').slice(0, 16)}`,
    venue: { exchange: 'uniswap', network: ctx.network, chainId: ctx.chainId, explorer: ctx.explorer },
    wallet: ctx.wallet,
    tokenIn: ctx.tokenIn,
    tokenOut: ctx.tokenOut,
    plan: { amountIn: res.plan.amountIn.toString(), slices: res.plan.slices, deadlineSec: res.plan.deadlineSec, maxSlippageBps: res.plan.maxSlippageBps },
    outcome: res.status,
    stoppedBy: res.stoppedBy ?? null,
    startedAt: iso(res.startedAt),
    endedAt: iso(res.endedAt),
    benchmark: {
      amountIn: res.benchmark.amountIn.toString(),
      amountOut: res.benchmark.amountOut.toString(),
      price: priceString(res.benchmark.amountOut, res.benchmark.amountIn, decIn, decOut),
      source: res.benchmark.source,
      at: iso(res.benchmark.at),
    },
    limit: { amountOut: res.limitOut.toString(), price: priceString(res.limitOut, res.plan.amountIn, decIn, decOut) },
    slices: res.slices.map((s) => ({
      index: s.index,
      plannedAt: iso(s.plannedAt),
      amountIn: s.amountIn.toString(),
      minOut: s.minOut.toString(),
      status: s.status,
      quote: s.quote ? { amountOut: s.quote.amountOut.toString(), source: s.quote.source, at: iso(s.quote.at) } : null,
      fill: s.fill
        ? {
            amountOut: s.fill.amountOut.toString(),
            price: priceString(s.fill.amountOut, s.fill.amountIn, decIn, decOut),
            txHash: s.fill.txHash,
            txUrl: txUrl(s.fill.txHash),
            at: iso(s.fill.at),
          }
        : null,
      error: s.error ?? null,
    })),
    filled: {
      amountIn: res.filledIn.toString(),
      amountOut: res.filledOut.toString(),
      avgPrice: res.filledIn > 0n ? priceString(res.filledOut, res.filledIn, decIn, decOut) : null,
      pct: formatFixed((res.filledIn * 10_000n) / res.plan.amountIn, 2),
    },
    vsBenchmark:
      res.filledIn > 0n
        ? { benchmarkOutForFilled: benchFor.toString(), differenceOut: (res.filledOut - benchFor).toString(), bps: bpsString(res.filledOut, benchFor) }
        : null,
    fee: { bps: ctx.feeBps, basis: 'filled notional in tokenIn', amount: feeAmount(res.filledIn, ctx.feeBps).toString(), charged: ctx.feeCharged },
    payment: ctx.payment,
    otherTxs: (ctx.otherTxs ?? []).map((t) => ({ ...t, txUrl: txUrl(t.hash) })),
  };
  return { ...body, hash: { alg: 'sha256', of: 'canonical JSON of this receipt without "hash"', value: receiptHash(body) } };
}
