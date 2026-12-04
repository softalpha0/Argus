// x402 "upto" payments for Argus executions (seller side).
//
// The buyer signs a fee ceiling (Permit2, no transaction). Argus verifies it with the facilitator,
// runs the execution, then settles only the actual fee: the ceiling times the filled share of the
// order. A partial fill pays less than it signed for; an unfilled order pays nothing.
//
// The ceiling is ARGUS_FEE_BPS of the order's USD value, paid in USDC. Every address comes from
// .env: the USDC token, the payee and the facilitator URL.

import { x402ResourceServer, type FacilitatorClient } from '@x402/core/server';
import type { Network, PaymentPayload, PaymentRequired, PaymentRequirements, SettleResponse } from '@x402/core/types';
import { UptoEvmScheme } from '@x402/evm/upto/server';

export interface X402GateOptions {
  facilitator: FacilitatorClient;
  /** CAIP-2 network, e.g. eip155:84532 (Base Sepolia). */
  network: Network;
  /** Who receives the fees. */
  payTo: string;
  /** USDC on this network (from .env). */
  usdc: string;
  feeBps: number;
}

export class X402Error extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** USDC has 6 decimals. Fee ceiling for an order worth `usd`, rounded up to the next micro-USDC. */
export function feeCeiling(usd: number, feeBps: number): bigint {
  if (!(usd > 0) || !Number.isFinite(usd)) return 0n;
  return BigInt(Math.ceil((usd * feeBps * 1e6) / 10_000 - 1e-9));
}

/** The fee actually owed: the ceiling times the filled share of the order, rounded up, never above the ceiling. */
export function actualFee(ceiling: bigint, filledIn: bigint, amountIn: bigint): bigint {
  if (amountIn <= 0n || filledIn <= 0n) return 0n;
  if (filledIn >= amountIn) return ceiling;
  const fee = (ceiling * filledIn + amountIn - 1n) / amountIn;
  return fee > ceiling ? ceiling : fee;
}

export class X402Gate {
  private readonly server: x402ResourceServer;
  private ready: Promise<void> | null = null;

  constructor(private readonly o: X402GateOptions) {
    this.server = new x402ResourceServer(o.facilitator).register(o.network, new UptoEvmScheme());
  }

  get payTo(): string {
    return this.o.payTo;
  }

  get feeBps(): number {
    return this.o.feeBps;
  }

  /** Asks the facilitator what it supports (once). Needed for the upto facilitator address. */
  init(): Promise<void> {
    this.ready ??= this.server.initialize().catch((e) => {
      this.ready = null;
      throw e;
    });
    return this.ready;
  }

  /** Requirements for one order: pay at most `ceiling` USDC (atomic units), valid for `validSec`. */
  async requirements(ceiling: bigint, validSec: number): Promise<PaymentRequirements> {
    await this.init();
    const [req] = await this.server.buildPaymentRequirements({
      scheme: 'upto',
      payTo: this.o.payTo,
      price: { asset: this.o.usdc, amount: ceiling.toString() },
      network: this.o.network,
      maxTimeoutSeconds: validSec,
    });
    if (!req) throw new X402Error(503, 'x402: the facilitator does not support upto on this network');
    return req;
  }

  /** The 402 body (and PAYMENT-REQUIRED header content). */
  paymentRequired(req: PaymentRequirements, url: string, description: string, error?: string): Promise<PaymentRequired> {
    return this.server.createPaymentRequiredResponse([req], { url, description, mimeType: 'application/json' }, error);
  }

  /** Checks the signed payload is for exactly these requirements and that the facilitator accepts it. */
  async verify(payload: PaymentPayload, req: PaymentRequirements): Promise<{ payer: string }> {
    const match = this.server.findMatchingRequirements([req], payload);
    if (!match) throw new X402Error(402, 'x402: the payment does not match this order (amount, payee, token or network)');
    const v = await this.server.verifyPayment(payload, match);
    if (!v.isValid) throw new X402Error(402, `x402: payment rejected (${v.invalidReason ?? 'invalid'}${v.invalidMessage ? `: ${v.invalidMessage}` : ''})`);
    if (!v.payer) throw new X402Error(402, 'x402: the facilitator did not return the payer');
    return { payer: v.payer };
  }

  /** Settles `amount` (≤ the signed ceiling). 0 settles nothing on-chain. */
  settle(payload: PaymentPayload, req: PaymentRequirements, amount: bigint): Promise<SettleResponse> {
    if (amount > BigInt(req.amount)) throw new X402Error(500, `x402: refusing to settle ${amount}, more than the signed ${req.amount}`);
    return this.server.settlePayment(payload, req, undefined, undefined, { amount: amount.toString() });
  }
}
