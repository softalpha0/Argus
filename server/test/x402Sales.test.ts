import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import pino from 'pino';
import { wrapFetchWithPaymentFromConfig, decodePaymentResponseHeader } from '@x402/fetch';
import { ExactEvmScheme } from '@x402/evm';
import { privateKeyToAccount, generatePrivateKey } from 'viem/accounts';
import { FileDocStore } from '../src/db/DocStore.js';
import { registerX402Sales, X402SalesLedger, X402_BASE_SEPOLIA, X402_SOLANA_DEVNET, acceptedPayments } from '../src/x402/sales.js';
import { loadConfig } from '../src/config.js';

const log = pino({ level: 'silent' });
const EVM_PAY_TO = '0x500fccb7b0a0343f4448a1c740da508c6362127e';
const SOL_PAY_TO = 'CKPKJWNdJEqa81x7CkZ14BVPiY6y16Sxs7owznqtWYp5';
const BASE_SEPOLIA_USDC = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';

function fakeFacilitator() {
  return {
    verify: vi.fn(async (p: { payload?: { authorization?: { from?: string } } }) => ({ isValid: true, payer: p.payload?.authorization?.from })),
    settle: vi.fn(async (p: { payload?: { authorization?: { from?: string } } }, r: { network: string }) => ({ success: true, transaction: '0xabc123', network: r.network, payer: p.payload?.authorization?.from })),
    getSupported: vi.fn(async () => ({
      kinds: [
        { x402Version: 2, scheme: 'exact', network: X402_BASE_SEPOLIA },
        { x402Version: 2, scheme: 'exact', network: X402_SOLANA_DEVNET, extra: { feePayer: SOL_PAY_TO } },
      ],
      extensions: [],
      signers: {},
    })),
  };
}

async function setup(opts: { fail?: boolean; solana?: boolean } = {}) {
  const app = Fastify();
  const ledger = new X402SalesLedger(new FileDocStore(fs.mkdtempSync(path.join(os.tmpdir(), 'argus-x402-'))), 'x402-sales', log);
  await ledger.init();
  const riskCheck = vi.fn(async (q: { symbol?: string; side: string; size: { toString(): string } }) => {
    if (opts.fail) throw new Error('book not live');
    return { id: 'risk-1', checkedAt: 0, symbol: q.symbol ?? 'BTC-USD', side: q.side, size: q.size.toString(), maxSlippageBps: 10, verdict: 'trade', reasons: ['ok'], telegraph: null, liquidity: undefined, fulfilmentCostUsd: 0.03 };
  });
  const facilitator = fakeFacilitator();
  registerX402Sales(app, {
    manager: { riskCheck } as never,
    settings: { price: '$0.05', facilitatorUrl: 'https://x402.org/facilitator', evmPayTo: EVM_PAY_TO, solanaPayTo: opts.solana ? SOL_PAY_TO : null },
    ledger,
    venue: { exchange: 'strike', network: 'mainnet' },
    facilitator: facilitator as never,
    syncFacilitatorOnStart: true,
  });
  await app.ready();
  // fetch that goes straight into Fastify, so a real x402 client can pay this app
  const fetchApp = async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = input instanceof Request ? input : new Request(String(input), init);
    const res = await app.inject({ method: req.method as 'POST', url: new URL(req.url).pathname, headers: Object.fromEntries(req.headers.entries()), payload: req.method === 'GET' ? undefined : await req.text() });
    return new Response(res.body, { status: res.statusCode, headers: res.headers as Record<string, string> });
  };
  return { app, ledger, riskCheck, facilitator, fetchApp };
}

const body = JSON.stringify({ symbol: 'ETH-USD', side: 'buy', size: '0.05' });

describe('x402 risk check sales', () => {
  it('turns on only with a receiving address, Base defaulting to the ACP wallet', () => {
    expect(loadConfig({}).x402Sell).toBeNull();
    expect(loadConfig({ ACP_WALLET_ADDRESS: EVM_PAY_TO }).x402Sell).toMatchObject({ evmPayTo: EVM_PAY_TO, solanaPayTo: null, price: '$0.05' });
    expect(loadConfig({ X402_SELL_SOLANA_PAY_TO: SOL_PAY_TO, X402_SELL_PRICE: '0.1' }).x402Sell).toMatchObject({ evmPayTo: null, solanaPayTo: SOL_PAY_TO, price: '$0.1' });
    expect(loadConfig({ ACP_WALLET_ADDRESS: EVM_PAY_TO, X402_SELL: 'off' }).x402Sell).toBeNull();
    expect(acceptedPayments({ price: '$0.05', facilitatorUrl: '', evmPayTo: EVM_PAY_TO, solanaPayTo: SOL_PAY_TO }).map((a) => a.network)).toEqual([X402_BASE_SEPOLIA, X402_SOLANA_DEVNET]);
  });

  it('asks for payment on Base Sepolia and Solana devnet before doing anything', async () => {
    const { app, riskCheck } = await setup({ solana: true });
    const res = await app.inject({ method: 'POST', url: '/x402/risk-check', payload: body, headers: { 'content-type': 'application/json' } });
    expect(res.statusCode).toBe(402);
    const required = JSON.parse(Buffer.from(String(res.headers['payment-required']), 'base64').toString());
    const nets = required.accepts.map((a: { network: string; payTo: string; amount: string }) => [a.network, a.payTo, a.amount]);
    expect(nets).toEqual([[X402_BASE_SEPOLIA, EVM_PAY_TO, '50000'], [X402_SOLANA_DEVNET, SOL_PAY_TO, '50000']]);
    expect(riskCheck).not.toHaveBeenCalled();
    const info = (await app.inject('/x402')).json();
    expect(info).toMatchObject({ endpoint: '/x402/risk-check', price: '$0.05' });
    expect(info.accepts.map((a: { name: string }) => a.name)).toEqual(['Base Sepolia', 'Solana devnet']);
  });

  it('sells a check to an agent that pays with x402, and records the sale', async () => {
    const { ledger, riskCheck, facilitator, fetchApp } = await setup();
    const buyer = privateKeyToAccount(generatePrivateKey());
    const paid = wrapFetchWithPaymentFromConfig(fetchApp as typeof fetch, {
      schemes: [{ network: X402_BASE_SEPOLIA, client: new ExactEvmScheme(buyer) }],
      spendControls: { allowedAssets: [{ network: X402_BASE_SEPOLIA, asset: BASE_SEPOLIA_USDC, maxAmountPerPayment: '100000' }] },
    });
    const res = await paid('http://argus.test/x402/risk-check', { method: 'POST', headers: { 'content-type': 'application/json' }, body });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ object: 'risk_check', verdict: 'trade', market: { symbol: 'ETH-USD' } });
    expect(riskCheck).toHaveBeenCalledTimes(1);
    expect(facilitator.verify).toHaveBeenCalledTimes(1);
    expect(facilitator.settle).toHaveBeenCalledTimes(1);
    expect(decodePaymentResponseHeader(res.headers.get('payment-response')!)).toMatchObject({ success: true, transaction: '0xabc123' });
    expect(ledger.summary()).toMatchObject({ sold: 1, revenueUsd: 0.05, byNetwork: { 'Base Sepolia': 1 } });
    expect(ledger.list()[0]).toMatchObject({ network: X402_BASE_SEPOLIA, payer: buyer.address, transaction: '0xabc123', verdict: 'trade', symbol: 'ETH-USD' });
  });

  it('does not charge the buyer when the check fails', async () => {
    const { ledger, facilitator, fetchApp } = await setup({ fail: true });
    const buyer = privateKeyToAccount(generatePrivateKey());
    const paid = wrapFetchWithPaymentFromConfig(fetchApp as typeof fetch, {
      schemes: [{ network: X402_BASE_SEPOLIA, client: new ExactEvmScheme(buyer) }],
      spendControls: { allowedAssets: [{ network: X402_BASE_SEPOLIA, asset: BASE_SEPOLIA_USDC, maxAmountPerPayment: '100000' }] },
    });
    const res = await paid('http://argus.test/x402/risk-check', { method: 'POST', headers: { 'content-type': 'application/json' }, body });
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(facilitator.settle).not.toHaveBeenCalled();
    expect(ledger.summary().sold).toBe(0);
  });
});
