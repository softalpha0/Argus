import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { x402Client } from '@x402/core/client';
import { decodePaymentRequiredHeader } from '@x402/core/http';
import type { FacilitatorClient } from '@x402/core/server';
import type { PaymentPayload, PaymentRequired, PaymentRequirements } from '@x402/core/types';
import { UptoEvmScheme } from '@x402/evm/upto/client';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { registerX402 } from '../src/api/x402.js';
import { Desk, type DeskMarket } from '../src/desk/Desk.js';
import type { DeskLimits } from '../src/desk/guardrails.js';
import { verifyDecision } from '../src/desk/log.js';
import { UniswapJobs, type JobVenue } from '../src/uniswap/jobs.js';
import { verifyReceipt } from '../src/uniswap/receipt.js';
import { actualFee, feeCeiling, X402Gate } from '../src/x402/gate.js';
import { X402Payer, type X402Response } from '../src/x402/payer.js';
import { X402Executions, type X402ExecuteBody } from '../src/x402/payments.js';
import { TOKENS, fakeVenueFactory } from './uniswapHelpers.js';

const NETWORK = 'eip155:84532';
const PAY_TO = '0x1111111111111111111111111111111111111111';
const FACILITATOR = '0xd407e409E34E0b9afb99EcCeb609bDbcD5e7f1bf';
const desk = privateKeyToAccount(generatePrivateKey());
const order: X402ExecuteBody = { tokenIn: 'USDC', amountIn: '3', slices: 3, deadlineSec: 30, maxSlippageBps: 100 };

/** Fake facilitator: supports upto on Base Sepolia, accepts any payload unless told not to, records settlements. */
function fakeFacilitator(o: { valid?: boolean; settleOk?: boolean } = {}) {
  const settled: { amount: string; payer: string }[] = [];
  const f: FacilitatorClient = {
    async getSupported() {
      return { kinds: [{ x402Version: 2, scheme: 'upto', network: NETWORK, extra: { facilitatorAddress: FACILITATOR } }], extensions: [], signers: {} };
    },
    async verify(p: PaymentPayload) {
      const from = (p.payload as { permit2Authorization: { from: string } }).permit2Authorization.from;
      return o.valid === false ? { isValid: false, invalidReason: 'invalid_signature' } : { isValid: true, payer: from };
    },
    async settle(p: PaymentPayload, req: PaymentRequirements) {
      const from = (p.payload as { permit2Authorization: { from: string } }).permit2Authorization.from;
      if (o.settleOk === false) return { success: false, errorReason: 'insufficient_allowance', transaction: '', network: req.network, payer: from };
      settled.push({ amount: req.amount, payer: from });
      return { success: true, transaction: `0x${'f'.repeat(64)}`, network: req.network, payer: from, amount: req.amount };
    },
  } as unknown as FacilitatorClient;
  return { f, settled };
}

/** Fake venue that can make slices from `skipFrom` on quote below their minimum (skipped). */
function venues(skipFrom?: number) {
  const base = fakeVenueFactory();
  return (tIn: { symbol: string }, tOut: { symbol: string }, max: bigint): JobVenue => {
    const v = base(tIn);
    let quotes = 0;
    const q = v.quote.bind(v);
    v.quote = async (amountIn) => {
      const r = await q(amountIn);
      quotes++; // quote 1 is the arrival benchmark, then one per slice
      return skipFrom !== undefined && quotes - 1 > skipFrom ? { ...r, amountOut: r.amountOut / 2n } : r;
    };
    void tOut;
    void max;
    return v;
  };
}

function setup(o: { skipFrom?: number; valid?: boolean; settleOk?: boolean; allowed?: string[]; now?: () => number } = {}) {
  const { f, settled } = fakeFacilitator(o);
  const jobs = new UniswapJobs({
    tokens: TOKENS,
    makeVenue: venues(o.skipFrom),
    wallet: desk.address,
    chainId: 84532,
    network: 'base-sepolia',
    explorer: 'https://sepolia.basescan.org',
    feeBps: 2,
    maxOrderUsd: 10,
    sleep: async () => {},
    now: o.now,
  });
  const gate = new X402Gate({ facilitator: f, network: NETWORK, payTo: PAY_TO, usdc: TOKENS.USDC.address, feeBps: 2 });
  const executions = new X402Executions({
    gate,
    jobs,
    allowedPayers: o.allowed ?? [desk.address.toLowerCase()],
    explorer: 'https://sepolia.basescan.org',
    resourceUrl: 'http://test/x402/execute',
  });
  const app = Fastify();
  registerX402(app, executions);
  const send = async (body: X402ExecuteBody, headers: Record<string, string>): Promise<X402Response> => {
    const r = await app.inject({ method: 'POST', url: '/x402/execute', payload: body, headers });
    return { status: r.statusCode, header: (n) => r.headers[n.toLowerCase()] as string | undefined, json: r.json() };
  };
  const client = new x402Client().register(NETWORK, new UptoEvmScheme(desk));
  const payer = new X402Payer({ client, send, network: NETWORK, usdc: TOKENS.USDC.address, payTo: PAY_TO, maxFee: 10_000n });
  return { app, jobs, settled, send, payer, client };
}

describe('x402 fee math', () => {
  it('ceiling is fee bps of the USD value in micro-USDC, rounded up', () => {
    expect(feeCeiling(3, 2)).toBe(600n); // $3 x 0.02% = $0.0006
    expect(feeCeiling(7.5, 2)).toBe(1500n);
    expect(feeCeiling(0.01, 2)).toBe(2n);
    expect(feeCeiling(0, 2)).toBe(0n);
    expect(feeCeiling(Number.NaN, 2)).toBe(0n);
  });

  it('actual fee follows the filled share and never passes the ceiling', () => {
    expect(actualFee(600n, 3_000_000n, 3_000_000n)).toBe(600n);
    expect(actualFee(600n, 2_000_000n, 3_000_000n)).toBe(400n);
    expect(actualFee(600n, 1n, 3_000_000n)).toBe(1n); // rounded up
    expect(actualFee(600n, 0n, 3_000_000n)).toBe(0n);
    expect(actualFee(600n, 4_000_000n, 3_000_000n)).toBe(600n);
  });
});

describe('POST /x402/execute', () => {
  it('without payment: 402 with the upto terms in PAYMENT-REQUIRED and the body', async () => {
    const { send, jobs } = setup();
    const r = await send(order, {});
    expect(r.status).toBe(402);
    const pr = decodePaymentRequiredHeader(r.header('payment-required')!);
    expect(pr.accepts).toHaveLength(1);
    expect(pr.accepts[0]).toMatchObject({ scheme: 'upto', network: NETWORK, asset: TOKENS.USDC.address, payTo: PAY_TO, amount: '600', maxTimeoutSeconds: 330 });
    expect(pr.accepts[0]!.extra).toMatchObject({ facilitatorAddress: FACILITATOR });
    expect((r.json as PaymentRequired).accepts[0]!.amount).toBe('600');
    expect(jobs.list()).toEqual([]);
  });

  it('paid, fully filled: settles the whole ceiling and puts the payment in the receipt', async () => {
    const { payer, jobs, settled } = setup();
    const started = await payer.start({ owner: desk.address, ...order, source: 'desk' });
    expect(started).toMatchObject({ state: 'running', source: 'desk' });
    await jobs.idle();
    const { view, receipt } = jobs.get(started.id)!;
    expect(view.outcome).toBe('filled');
    expect(settled).toEqual([{ amount: '600', payer: desk.address }]);
    expect(receipt!.payment).toMatchObject({ scheme: 'x402-upto', payer: desk.address, payTo: PAY_TO, ceiling: '600', amount: '600', error: null });
    expect(receipt!.payment!.txUrl).toBe(`https://sepolia.basescan.org/tx/0x${'f'.repeat(64)}`);
    expect(receipt!.fee.charged).toBe(true);
    expect(view.payment).toEqual(receipt!.payment);
    expect(verifyReceipt(receipt!).ok).toBe(true);
  });

  it('paid, partly filled: settles only the filled share (400 of 600)', async () => {
    const { payer, jobs, settled } = setup({ skipFrom: 2 });
    const started = await payer.start({ owner: desk.address, ...order, source: 'desk' });
    await jobs.idle();
    const { view, receipt } = jobs.get(started.id)!;
    expect(view).toMatchObject({ outcome: 'partial', filledIn: '2' });
    expect(settled).toEqual([{ amount: '400', payer: desk.address }]);
    expect(receipt!.payment).toMatchObject({ ceiling: '600', amount: '400' });
    expect(verifyReceipt(receipt!).ok).toBe(true);
  });

  it('paid, nothing filled: settles nothing', async () => {
    const { payer, jobs, settled } = setup({ skipFrom: 0 });
    const started = await payer.start({ owner: desk.address, ...order, source: 'desk' });
    await jobs.idle();
    const { receipt } = jobs.get(started.id)!;
    expect(settled).toEqual([]);
    expect(receipt!.payment).toMatchObject({ amount: '0', transaction: null });
    expect(receipt!.fee.charged).toBe(false);
  });

  it('a settlement failure is recorded; the execution still finishes', async () => {
    const { payer, jobs } = setup({ settleOk: false });
    const started = await payer.start({ owner: desk.address, ...order, source: 'desk' });
    await jobs.idle();
    const { view, receipt } = jobs.get(started.id)!;
    expect(view.state).toBe('done');
    expect(receipt!.payment!.error).toBe('insufficient_allowance');
    expect(receipt!.fee.charged).toBe(false);
  });

  it('a payer not on the list is refused and nothing starts', async () => {
    const { payer, jobs } = setup({ allowed: ['0x2222222222222222222222222222222222222222'] });
    await expect(payer.start({ owner: desk.address, ...order, source: 'desk' })).rejects.toThrow(/not allowed/);
    expect(jobs.list()).toEqual([]);
  });

  it('a payment the facilitator rejects is refused and nothing starts', async () => {
    const { payer, jobs } = setup({ valid: false });
    await expect(payer.start({ owner: desk.address, ...order, source: 'desk' })).rejects.toThrow(/invalid_signature/);
    expect(jobs.list()).toEqual([]);
  });

  it('a payment signed for a different order does not match', async () => {
    const { send, client, jobs } = setup();
    const r = await send(order, {});
    const pr = decodePaymentRequiredHeader(r.header('payment-required')!);
    const payload = await client.createPaymentPayload(pr);
    const { encodePaymentSignatureHeader } = await import('@x402/core/http');
    const bigger = await send({ ...order, amountIn: '6' }, { 'PAYMENT-SIGNATURE': encodePaymentSignatureHeader(payload) });
    expect(bigger.status).toBe(402);
    expect(JSON.stringify(bigger.json)).toMatch(/does not match/);
    expect(jobs.list()).toEqual([]);
  });

  it('a garbled PAYMENT-SIGNATURE is a 400', async () => {
    const { send } = setup();
    const r = await send(order, { 'PAYMENT-SIGNATURE': 'not-base64-json' });
    expect(r.status).toBe(400);
  });

  it("an executor refusal keeps its code through the payer (expired decision)", async () => {
    const t = 1_000_000_000_000;
    const { payer, jobs } = setup({ now: () => t });
    await expect(payer.start({ owner: desk.address, ...order, source: 'desk', decidedAt: t - 61_000 })).rejects.toMatchObject({ status: 409, code: 'decision_expired' });
    expect(jobs.list()).toEqual([]);
  });

  it('503 when x402 is not configured', async () => {
    const app = Fastify();
    registerX402(app, null);
    const r = await app.inject({ method: 'POST', url: '/x402/execute', payload: order });
    expect(r.statusCode).toBe(503);
  });
});

describe('X402Payer checks the terms before signing', () => {
  const pr = (over: Partial<PaymentRequirements>): PaymentRequired => ({
    x402Version: 2,
    resource: { url: 'http://test/x402/execute', description: '', mimeType: 'application/json' },
    accepts: [{ scheme: 'upto', network: NETWORK, asset: TOKENS.USDC.address, amount: '600', payTo: PAY_TO, maxTimeoutSeconds: 330, extra: { facilitatorAddress: FACILITATOR }, ...over }],
  });
  const make = () => {
    const createPaymentPayload = vi.fn();
    const send = vi.fn();
    const p = new X402Payer({ client: { createPaymentPayload }, send, network: NETWORK, usdc: TOKENS.USDC.address, payTo: PAY_TO, maxFee: 10_000n });
    return { p, createPaymentPayload };
  };

  it('accepts the expected terms', () => {
    expect(make().p.check(pr({}), 30).amount).toBe('600');
  });

  it.each([
    ['another payee', { payTo: '0x3333333333333333333333333333333333333333' }, /payee/],
    ['another token', { asset: '0x4200000000000000000000000000000000000006' }, /asset/],
    ['another network', { network: 'eip155:8453' }, /network/],
    ['another scheme', { scheme: 'exact' }, /scheme/],
    ['a fee over the limit', { amount: '10001' }, /over the 10000 limit/],
    ['a zero fee', { amount: '0' }, /amount/],
    ['a window longer than the order needs', { maxTimeoutSeconds: 3600 }, /window/],
  ])('refuses %s, and signs nothing', async (_n, over, re) => {
    const { p, createPaymentPayload } = make();
    expect(() => p.check(pr(over as Partial<PaymentRequirements>), 30)).toThrow(re);
    expect(createPaymentPayload).not.toHaveBeenCalled();
  });
});

describe('Desk paying with x402', () => {
  const limits: DeskLimits = { maxTradeUsd: 10, dailyUsd: 50, maxSlippageBps: 100, approvalAboveUsd: 8, cooldownSec: 90, targetSplit: 0.5, driftPct: 5 };
  const market: DeskMarket = { balances: async () => ({ USDC: 20, WETH: 0.002 }), wethUsd: async () => 2500 };
  const TRADE = { action: 'trade', tokenIn: 'USDC', amountIn: '3', slices: 3, deadlineSec: 30, maxSlippageBps: 100, reason: 'WETH 20% vs 50%.' };

  it('the Desk pays for its execution; the decision outcome carries the settled fee', async () => {
    const { payer, jobs, settled } = setup({ skipFrom: 2 });
    const d = new Desk({
      jobs,
      market,
      llm: { model: 'fake-claude', complete: async () => ({ text: JSON.stringify(TRADE), stopReason: 'end_turn' }) },
      limits,
      owner: desk.address,
      intervalSec: 3600,
      startExecution: (r) => payer.start(r),
    });
    expect(d.info().paysWithX402).toBe(true);
    const dec = await d.cycle();
    expect(dec.action.type).toBe('execution_started');
    await jobs.idle();
    const after = d.get(dec.id)!;
    expect(after.outcome).toMatchObject({ outcome: 'partial', fee: { ceiling: '600', amount: '400', payTo: PAY_TO } });
    expect(settled).toEqual([{ amount: '400', payer: desk.address }]);
    expect(verifyDecision(after).ok).toBe(true);
  });
});
