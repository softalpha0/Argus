// The Desk as an x402 buyer: it pays Argus for each execution instead of starting it directly.
// It asks POST /x402/execute, gets the 402, checks the terms, signs the fee ceiling (Permit2,
// no transaction) and sends the order again with PAYMENT-SIGNATURE.
//
// Before signing, the terms are checked here, deny by default: scheme upto, our network, USDC
// from .env, the payee from .env, at most X402_MAX_FEE_USDC, a signed window no longer than the
// order needs. Anything else is refused and nothing is signed.

import type { x402Client } from '@x402/core/client';
import { decodePaymentRequiredHeader, encodePaymentSignatureHeader } from '@x402/core/http';
import type { PaymentRequired } from '@x402/core/types';
import { UniswapJobsError, type JobView, type StartRequest } from '../uniswap/jobs.js';
import { SETTLE_MARGIN_SEC, type X402ExecuteBody } from './payments.js';

export interface X402Response {
  status: number;
  header(name: string): string | undefined;
  json: unknown;
}

export interface X402PayerOptions {
  client: Pick<x402Client, 'createPaymentPayload'>;
  /** POST the body to /x402/execute with these headers. */
  send(body: X402ExecuteBody, headers: Record<string, string>): Promise<X402Response>;
  network: string;
  usdc: string;
  payTo: string;
  /** The most the Desk will sign for one execution (USDC atomic units). */
  maxFee: bigint;
  log?: (msg: string) => void;
}

export class X402PayerError extends Error {}

const eq = (a: unknown, b: string) => typeof a === 'string' && a.toLowerCase() === b.toLowerCase();

export class X402Payer {
  constructor(private readonly o: X402PayerOptions) {}

  /** Same contract as UniswapJobs.start, but paid. */
  async start(req: StartRequest): Promise<JobView> {
    const body: X402ExecuteBody = {
      tokenIn: req.tokenIn,
      amountIn: req.amountIn,
      slices: req.slices,
      deadlineSec: req.deadlineSec,
      maxSlippageBps: req.maxSlippageBps,
      clientRef: req.clientRef,
      decidedAt: req.decidedAt,
      source: req.source,
    };
    const first = await this.o.send(body, {});
    if (first.status !== 402) throw this.errorOf(first, 'expected 402 Payment Required');
    const pr = this.paymentRequired(first);
    const accept = this.check(pr, req.deadlineSec);
    const payload = await this.o.client.createPaymentPayload({ ...pr, accepts: [accept] });
    this.o.log?.(`x402: signed a fee of at most ${accept.amount} USDC units to ${accept.payTo}`);
    const second = await this.o.send(body, { 'PAYMENT-SIGNATURE': encodePaymentSignatureHeader(payload) });
    if (second.status !== 202) throw this.errorOf(second, 'payment not accepted');
    const execution = (second.json as { execution?: JobView })?.execution;
    if (!execution?.id) throw new X402PayerError('x402: 202 without an execution');
    return execution;
  }

  private paymentRequired(r: X402Response): PaymentRequired {
    const h = r.header('payment-required');
    if (h) return decodePaymentRequiredHeader(h);
    if (r.json && typeof r.json === 'object' && 'accepts' in r.json) return r.json as PaymentRequired;
    throw new X402PayerError('x402: 402 without PAYMENT-REQUIRED');
  }

  /** The one offer the Desk accepts, or an error. Nothing is signed if this throws. */
  check(pr: PaymentRequired, deadlineSec: number) {
    const why: string[] = [];
    const ok = pr.accepts.find((a) => {
      const bad: string[] = [];
      if (a.scheme !== 'upto') bad.push(`scheme ${a.scheme}`);
      if (a.network !== this.o.network) bad.push(`network ${a.network}`);
      if (!eq(a.asset, this.o.usdc)) bad.push(`asset ${a.asset}`);
      if (!eq(a.payTo, this.o.payTo)) bad.push(`payee ${a.payTo}`);
      if (!/^\d+$/.test(a.amount) || BigInt(a.amount) <= 0n) bad.push(`amount ${a.amount}`);
      else if (BigInt(a.amount) > this.o.maxFee) bad.push(`fee ${a.amount} over the ${this.o.maxFee} limit`);
      if (!(a.maxTimeoutSeconds > 0) || a.maxTimeoutSeconds > deadlineSec + SETTLE_MARGIN_SEC) bad.push(`window ${a.maxTimeoutSeconds}s`);
      why.push(bad.join(', '));
      return bad.length === 0;
    });
    if (!ok) throw new X402PayerError(`x402: refused to sign (${why.filter(Boolean).join('; ') || 'no offers'})`);
    return ok;
  }

  private errorOf(r: X402Response, what: string): Error {
    const err = (r.json as { error?: { type?: string; code?: string | null; message?: string } })?.error;
    const msg = err?.message ?? `HTTP ${r.status}`;
    if (err?.type === 'execution_refused') return new UniswapJobsError(r.status, msg, (err.code ?? undefined) as 'decision_expired' | 'daily_limit' | undefined);
    return new X402PayerError(`x402: ${what}: ${msg}`);
  }
}

/** send() over HTTP with fetch. */
export function httpSend(url: string, timeoutMs = 30_000): X402PayerOptions['send'] {
  return async (body, headers) => {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    let json: unknown = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = { error: { message: text.slice(0, 200) } };
    }
    return { status: res.status, header: (n) => res.headers.get(n) ?? undefined, json };
  };
}
