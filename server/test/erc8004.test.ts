import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import { keccak256, toBytes } from 'viem';
import { registerAgent } from '../src/api/agent.js';
import { Desk, type DeskMarket } from '../src/desk/Desk.js';
import type { DeskLimits } from '../src/desk/guardrails.js';
import { verifyDecision } from '../src/desk/log.js';
import { Erc8004Rater, scoreFromReceipt, type GiveFeedbackArgs } from '../src/erc8004/feedback.js';
import { registrationFile } from '../src/erc8004/registration.js';
import type { StartRequest } from '../src/uniswap/jobs.js';
import { verifyReceipt, type AmmReceipt, type ReceiptPayment } from '../src/uniswap/receipt.js';
import { makeJobs } from './uniswapHelpers.js';

const IDENTITY = '0x8004A818BFB912233c491871b3d84c89A494BD9e';
const DESK = '0xf76BA6280aAda755b3Be5e3d50ff8FE6e17E3BF5';
const BASE = 'https://argus.test';

function rater(o: { fail?: boolean } = {}) {
  const calls: GiveFeedbackArgs[] = [];
  const r = new Erc8004Rater({
    agentId: 42n,
    chainId: 84532,
    identityRegistry: IDENTITY,
    client: DESK,
    baseUrl: BASE,
    explorer: 'https://sepolia.basescan.org',
    now: () => Date.parse('2026-12-05T10:00:00Z'),
    async giveFeedback(a) {
      calls.push(a);
      if (o.fail) throw new Error('execution reverted: Self-feedback not allowed\nmore detail');
      return { txHash: `0x${'e'.repeat(64)}`, feedbackIndex: 1n };
    },
  });
  return { r, calls };
}

const payment = (amount: string): ReceiptPayment => ({
  scheme: 'x402-upto',
  network: 'eip155:84532',
  asset: '0x036CbD53842c5426634e7929541eC2318f3dCF7e',
  payer: DESK,
  payTo: '0x09Ea478Aa8B6B5885586282CEf6fe4A3588C1F70',
  ceiling: '600',
  amount,
  basis: 'test',
  transaction: `0x${'f'.repeat(64)}`,
  txUrl: null,
  error: null,
});

/** A finished, paid Desk job with a real receipt. */
async function paidJob() {
  const jobs = makeJobs();
  const view = await jobs.start({ owner: DESK, tokenIn: 'USDC', amountIn: '3', slices: 3, deadlineSec: 30, maxSlippageBps: 100, source: 'desk', payment: { settle: async () => payment('600') } });
  await jobs.idle();
  const got = jobs.get(view.id)!;
  return { jobs, view: got.view, receipt: got.receipt! };
}

describe('ERC-8004 registration file', () => {
  it('follows registration-v1 and lists the x402 endpoint', () => {
    const f = registrationFile({ baseUrl: `${BASE}/`, chainId: 84532, identityRegistry: IDENTITY, agentId: 42n });
    expect(f.type).toBe('https://eips.ethereum.org/EIPS/eip-8004#registration-v1');
    expect(f.services).toContainEqual({ name: 'x402', endpoint: `${BASE}/x402/execute`, version: 'upto' });
    expect(f.x402Support).toBe(true);
    expect(f.registrations).toEqual([{ agentId: 42, agentRegistry: `eip155:84532:${IDENTITY}` }]);
    expect(f.supportedTrust).toEqual(['reputation']);
  });

  it('has no registrations before the agent exists', () => {
    expect(registrationFile({ baseUrl: BASE, chainId: 84532, identityRegistry: IDENTITY }).registrations).toEqual([]);
  });
});

describe('ERC-8004 feedback', () => {
  it('scores the filled share in hundredths of a percent', () => {
    expect(scoreFromReceipt({ filled: { pct: '66.66' } } as AmmReceipt)).toBe(6666n);
    expect(scoreFromReceipt({ filled: { pct: '100.00' } } as AmmReceipt)).toBe(10000n);
    expect(scoreFromReceipt({ filled: { pct: '0.00' } } as AmmReceipt)).toBe(0n);
  });

  it('builds the feedback file, hashes the exact bytes, and calls giveFeedback with them', async () => {
    const { view, receipt } = await paidJob();
    const { r, calls } = rater();
    const rec = await r.rate('dsk_1', view, receipt);
    const json = r.file(view.id)!;
    const file = JSON.parse(json);
    expect(file).toMatchObject({
      agentRegistry: `eip155:84532:${IDENTITY}`,
      agentId: 42,
      clientAddress: `eip155:84532:${DESK}`,
      value: 10000,
      valueDecimals: 2,
      tag1: 'fillRate',
      tag2: 'x402-upto',
      endpoint: `${BASE}/x402/execute`,
      proofOfPayment: { fromAddress: DESK, chainId: '84532', txHash: `0x${'f'.repeat(64)}` },
      argus: { decisionId: 'dsk_1', executionId: view.id, receipt: { id: receipt.id, hash: receipt.hash.value, url: `${BASE}/api/receipts/${receipt.id}` }, fee: { ceiling: '600', settled: '600' } },
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ agentId: 42n, value: 10000n, valueDecimals: 2, tag1: 'fillRate', tag2: 'x402-upto', feedbackURI: `${BASE}/agent/feedback/${view.id}.json` });
    expect(calls[0]!.feedbackHash).toBe(keccak256(toBytes(json)));
    expect(rec).toMatchObject({ agentId: '42', feedbackIndex: '1', transaction: `0x${'e'.repeat(64)}`, error: null, feedbackHash: calls[0]!.feedbackHash });
  });

  it('rates an execution once only', async () => {
    const { view, receipt } = await paidJob();
    const { r, calls } = rater();
    await r.rate('dsk_1', view, receipt);
    await r.rate('dsk_1', view, receipt);
    expect(calls).toHaveLength(1);
  });

  it('records a failed transaction instead of throwing', async () => {
    const { view, receipt } = await paidJob();
    const { r } = rater({ fail: true });
    const rec = await r.rate('dsk_1', view, receipt);
    expect(rec).toMatchObject({ transaction: null, error: 'execution reverted: Self-feedback not allowed' });
  });

  it('serves the feedback file byte for byte, the registration file, and public Desk receipts', async () => {
    const { jobs, view, receipt } = await paidJob();
    const { r, calls } = rater();
    await r.rate('dsk_1', view, receipt);
    const app = Fastify();
    registerAgent(app, { registration: { baseUrl: BASE, chainId: 84532, identityRegistry: IDENTITY, agentId: 42n }, rater: r, jobs });

    const fb = await app.inject({ url: `/agent/feedback/${view.id}.json` });
    expect(fb.statusCode).toBe(200);
    expect(keccak256(toBytes(fb.body))).toBe(calls[0]!.feedbackHash);

    const reg = await app.inject({ url: '/.well-known/agent-registration.json' });
    expect(reg.json().registrations[0].agentId).toBe(42);

    const rc = await app.inject({ url: `/api/receipts/${receipt.id}` });
    expect(verifyReceipt(rc.json()).ok).toBe(true);
    expect(rc.json().hash.value).toBe(JSON.parse(fb.body).argus.receipt.hash);

    // API (non-Desk) receipts stay private.
    const api = await jobs.start({ owner: 'W1', tokenIn: 'USDC', amountIn: '1', slices: 1, deadlineSec: 30, maxSlippageBps: 100, source: 'api' });
    await jobs.idle();
    expect((await app.inject({ url: `/api/receipts/${api.id}` })).statusCode).toBe(404);
    expect((await app.inject({ url: '/agent/feedback/uni_nope.json' })).statusCode).toBe(404);
  });

  it('404s without ERC-8004 configured', async () => {
    const app = Fastify();
    registerAgent(app, { registration: null, rater: null, jobs: null });
    expect((await app.inject({ url: '/agent/registration.json' })).statusCode).toBe(404);
  });
});

describe('Desk rating the executor', () => {
  const limits: DeskLimits = { maxTradeUsd: 10, dailyUsd: 50, maxSlippageBps: 100, approvalAboveUsd: 8, cooldownSec: 90, targetSplit: 0.5, driftPct: 5 };
  const market: DeskMarket = { balances: async () => ({ USDC: 20, WETH: 0.002 }), wethUsd: async () => 2500 };
  const TRADE = { action: 'trade', tokenIn: 'USDC', amountIn: '3', slices: 3, deadlineSec: 30, maxSlippageBps: 100, reason: 'WETH 20% vs 50%.' };
  const llm = { model: 'fake-claude', complete: async () => ({ text: JSON.stringify(TRADE), stopReason: 'end_turn' }) };

  function desk(paid: boolean) {
    const jobs = makeJobs();
    const { r, calls } = rater();
    const d = new Desk({
      jobs,
      market,
      llm,
      limits,
      owner: DESK,
      intervalSec: 3600,
      startExecution: (req: StartRequest) => jobs.start(paid ? { ...req, payment: { settle: async () => payment('600') } } : req),
      rate: (id, view, receipt) => r.rate(id, view, receipt),
    });
    return { d, jobs, calls };
  }

  it('after a paid execution the decision outcome carries the rating; the decision hash still verifies', async () => {
    const { d, jobs, calls } = desk(true);
    expect(d.info().ratesOnErc8004).toBe(true);
    const dec = await d.cycle();
    await jobs.idle();
    await new Promise((res) => setImmediate(res));
    const after = d.get(dec.id)!;
    expect(calls).toHaveLength(1);
    expect(after.outcome).toMatchObject({ outcome: 'filled', fee: { amount: '600' }, rating: { agentId: '42', value: '10000', feedbackIndex: '1' } });
    expect(verifyDecision(after).ok).toBe(true);
  });

  it('does not rate an unpaid execution', async () => {
    const { d, jobs, calls } = desk(false);
    await d.cycle();
    await jobs.idle();
    await new Promise((res) => setImmediate(res));
    expect(calls).toHaveLength(0);
  });
});
