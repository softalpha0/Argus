// Paid executions over x402 "upto".
//
// 1. A buyer asks to execute an order without paying: Argus answers 402 with the fee ceiling
//    (ARGUS_FEE_BPS of the order's USD value, in USDC) in PAYMENT-REQUIRED.
// 2. The buyer signs that ceiling (Permit2, no transaction) and sends it back in PAYMENT-SIGNATURE.
// 3. Argus checks it with the facilitator, starts the execution, and answers 202.
// 4. When the run ends Argus settles only the fee for what filled. It goes in the receipt.
//
// Only allowed payers may buy: an execution trades the Argus wallet's own funds, so this is not
// open to anyone yet (X402_ALLOWED_PAYERS).

import crypto from 'node:crypto';
import type { PaymentPayload, PaymentRequired, PaymentRequirements } from '@x402/core/types';
import type { DocStore } from '../db/DocStore.js';
import { UniswapJobsError, type JobView, type StartRequest, type UniswapJobs } from '../uniswap/jobs.js';
import type { ReceiptPayment } from '../uniswap/receipt.js';
import { actualFee, feeCeiling, X402Error, type X402Gate } from './gate.js';

export interface X402ExecuteBody {
  tokenIn: string;
  amountIn: string;
  slices: number;
  deadlineSec: number;
  maxSlippageBps: number;
  clientRef?: string;
  /** When the buyer's decision was made (ms). The executor refuses stale ones. */
  decidedAt?: number;
  source?: 'api' | 'desk';
}

export interface X402ExecutionsDeps {
  gate: X402Gate;
  jobs: Pick<UniswapJobs, 'start' | 'quoteUsd'>;
  /** Lower-case payer addresses allowed to buy executions. */
  allowedPayers: string[];
  explorer: string;
  /** Public URL of the endpoint, for the 402 body. */
  resourceUrl: string;
  db?: DocStore;
  now?: () => number;
  log?: (msg: string) => void;
}

export type X402Result =
  | { status: 402; paymentRequired: PaymentRequired }
  | { status: 202; execution: JobView; payer: string; ceiling: string };

/** The signed window: the order's deadline plus time to settle after it. */
export const SETTLE_MARGIN_SEC = 300;

const COLLECTION = 'x402-payments';

/** Issued ceilings, so a WETH order whose price moved between 402 and payment still matches. */
interface Issued {
  req: PaymentRequirements;
  until: number;
}

export class X402Executions {
  private readonly issued = new Map<string, Issued>();
  private readonly now: () => number;

  constructor(private readonly d: X402ExecutionsDeps) {
    this.now = d.now ?? Date.now;
  }

  /** Handle one request. `payment` is the decoded PAYMENT-SIGNATURE header, if any. */
  async handle(body: X402ExecuteBody, payment: PaymentPayload | null): Promise<X402Result> {
    const key = orderKey(body);
    const req = payment ? await this.requirementsFor(body, key, payment) : await this.issue(body, key);
    if (!payment) {
      return {
        status: 402,
        paymentRequired: await this.d.gate.paymentRequired(req, this.d.resourceUrl, `Argus sliced Uniswap execution: ${body.amountIn} ${body.tokenIn}, fee at most ${req.amount} USDC units`),
      };
    }

    const { payer } = await this.d.gate.verify(payment, req);
    if (!this.d.allowedPayers.includes(payer.toLowerCase())) throw new X402Error(403, `x402: payer ${payer} is not allowed to buy executions on this server`);

    const startReq: StartRequest = {
      owner: payer,
      tokenIn: body.tokenIn,
      amountIn: body.amountIn,
      slices: body.slices,
      deadlineSec: body.deadlineSec,
      maxSlippageBps: body.maxSlippageBps,
      clientRef: body.clientRef,
      source: body.source === 'desk' ? 'desk' : 'api',
      decidedAt: body.decidedAt,
      payment: { settle: (filledIn, amountIn) => this.settle(payment, req, payer, filledIn, amountIn) },
    };
    const execution = await this.d.jobs.start(startReq);
    this.issued.delete(key);
    await this.d.db?.put(COLLECTION, execution.id, { executionId: execution.id, payer, ceiling: req.amount, state: 'verified', at: new Date(this.now()).toISOString() });
    this.d.log?.(`x402: ${payer} paid up to ${req.amount} USDC units for ${execution.id}`);
    return { status: 202, execution, payer, ceiling: req.amount };
  }

  private async issue(body: X402ExecuteBody, key: string): Promise<PaymentRequirements> {
    checkBody(body);
    const usd = await this.d.jobs.quoteUsd(body.tokenIn, body.amountIn);
    const ceiling = feeCeiling(usd, this.d.gate.feeBps);
    if (ceiling <= 0n) throw new X402Error(400, 'x402: the order is too small to price');
    const validSec = body.deadlineSec + SETTLE_MARGIN_SEC;
    const req = await this.d.gate.requirements(ceiling, validSec);
    this.prune();
    this.issued.set(key, { req, until: this.now() + validSec * 1000 });
    return req;
  }

  /** The requirements this payment must match: the ones issued for this exact order, else fresh ones. */
  private async requirementsFor(body: X402ExecuteBody, key: string, payment: PaymentPayload): Promise<PaymentRequirements> {
    this.prune();
    const issued = this.issued.get(key);
    if (issued && payment.accepted?.amount === issued.req.amount) return issued.req;
    return this.issue(body, key);
  }

  private prune(): void {
    const now = this.now();
    for (const [k, v] of this.issued) if (v.until <= now) this.issued.delete(k);
  }

  private async settle(payment: PaymentPayload, req: PaymentRequirements, payer: string, filledIn: bigint, amountIn: bigint): Promise<ReceiptPayment> {
    const ceiling = BigInt(req.amount);
    const amount = actualFee(ceiling, filledIn, amountIn);
    const record: ReceiptPayment = {
      scheme: 'x402-upto',
      network: req.network,
      asset: req.asset,
      payer,
      payTo: req.payTo,
      ceiling: req.amount,
      amount: amount.toString(),
      basis: `ceiling × filled / order (${filledIn} / ${amountIn}), rounded up`,
      transaction: null,
      txUrl: null,
      error: null,
    };
    if (amount === 0n) return record; // nothing filled, nothing charged
    try {
      const r = await this.d.gate.settle(payment, req, amount);
      if (!r.success) record.error = r.errorMessage ?? r.errorReason ?? 'settlement failed';
      if (r.transaction) {
        record.transaction = r.transaction;
        record.txUrl = `${this.d.explorer.replace(/\/$/, '')}/tx/${r.transaction}`;
      }
      if (r.amount && r.success) record.amount = r.amount;
    } catch (e) {
      record.error = e instanceof Error ? e.message : String(e);
    }
    this.d.log?.(`x402: settled ${record.amount} of ${record.ceiling} USDC units from ${payer}${record.error ? ` (error: ${record.error})` : ` tx ${record.transaction}`}`);
    return record;
  }

  /** Called with the finished job: store the final payment record. */
  async recordDone(view: JobView): Promise<void> {
    if (!view.payment || !this.d.db) return;
    await this.d.db.put(COLLECTION, view.id, { executionId: view.id, ...view.payment, state: view.payment.error ? 'settle_failed' : 'settled', at: new Date(this.now()).toISOString() });
  }
}

function checkBody(b: X402ExecuteBody): void {
  if (!b || typeof b !== 'object') throw new X402Error(400, 'Body must be a JSON object');
  for (const k of ['slices', 'deadlineSec', 'maxSlippageBps'] as const) {
    if (!Number.isInteger(b[k])) throw new X402Error(400, `${k} must be an integer`);
  }
  if (b.decidedAt !== undefined && !Number.isFinite(b.decidedAt)) throw new X402Error(400, 'decidedAt must be a number (ms)');
}

/** Same order, same key: the fields that change the price or the run. */
export function orderKey(b: X402ExecuteBody): string {
  const s = JSON.stringify([b?.tokenIn?.toUpperCase?.(), b?.amountIn, b?.slices, b?.deadlineSec, b?.maxSlippageBps, b?.clientRef ?? null, b?.decidedAt ?? null]);
  return crypto.createHash('sha256').update(s).digest('hex');
}

export { UniswapJobsError };
