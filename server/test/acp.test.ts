import { describe, expect, it } from 'vitest';
import { deliverable, parseRequirement, quote } from '../src/acp/seller.js';
import type { RiskCheckResult } from '../src/engine/ExecutionManager.js';
import { loadConfig } from '../src/config.js';

describe('ACP seller', () => {
  it('reads a buyer requirement and refuses a bad one with a reason', () => {
    expect(parseRequirement('{"symbol":"eth","side":"BUY","size":"0.5"}')).toEqual({ symbol: 'ETH-USD', side: 'buy', size: '0.5', maxSlippageBps: 10 });
    expect(parseRequirement('{"side":"sell","size":"1","maxSlippageBps":25}')).toEqual({ symbol: undefined, side: 'sell', size: '1', maxSlippageBps: 25 });
    expect(parseRequirement('{"side":"buy","size":"1","masSlippageBps":30}')).toMatchObject({ maxSlippageBps: 30 });
    expect(parseRequirement('not json')).toMatchObject({ error: expect.stringMatching(/must be JSON/) });
    expect(parseRequirement('{"side":"hold","size":"1"}')).toMatchObject({ error: expect.stringMatching(/side/) });
    expect(parseRequirement('{"side":"buy","size":"-1"}')).toMatchObject({ error: expect.stringMatching(/size/) });
  });

  it('delivers the verdict with the miners, receipts and the proof page', () => {
    const r = {
      id: 'risk-1', checkedAt: 0, symbol: 'ETH-USD', side: 'buy', size: '0.5', maxSlippageBps: 10, verdict: 'trade', reasons: ['Deep enough'], fulfilmentCostUsd: 0.05,
      telegraph: { consensusPrice: '1625.1', venueMid: '1625', deviationBps: '0.6', maxDeviationBps: 50, answers: [{ minerName: 'Coinbase', minerId: '32002', price: '1625.1', receiptHash: '0xr', signalHash: '0xs' }] },
      liquidity: { action: 'keep', strike: { depthUsd10bps: '359428', slippageBps: '0.2' } },
    } as unknown as RiskCheckResult;
    const d = JSON.parse(deliverable(r, 'https://tradeargusio.xyz'));
    expect(d).toMatchObject({ verdict: 'trade', market: 'ETH-USD on Strike Finance', price: { gapBps: '0.6', miners: [{ miner: 'Coinbase', receipt: '0xr', signal: '0xs' }] }, proof: 'https://tradeargusio.xyz/#/telegraph' });
  });

  it('is on only when the wallet, wallet id and signer key are all set', () => {
    expect(loadConfig({}).acp).toBeNull();
    expect(loadConfig({ ACP_WALLET_ADDRESS: '0xabc', ACP_WALLET_ID: 'w1', ACP_SIGNER_KEY: 'k' }).acp).toMatchObject({ walletAddress: '0xabc', priceUsdc: 0.01, testnet: false });
  });

  it('prices a subscription: offering + package to activate it, nothing while it is active', () => {
    const pkg = { packageId: 7, name: 'Daily risk desk', price: 0.05, duration: 86400 };
    expect(quote(0.01, null, false)).toBe(0.01);
    expect(quote(0.01, pkg, false)).toBe(0.06);
    expect(quote(0.01, pkg, true)).toBe(0);
  });

  it('sells on Solana ACP too when the Solana wallet is set', () => {
    const base = { ACP_WALLET_ADDRESS: '0x500fccb7b0a0343f4448a1c740da508c6362127e', ACP_WALLET_ID: 'w', ACP_SIGNER_KEY: 'k' };
    expect(loadConfig(base).acp?.solana).toBeNull();
    expect(loadConfig({ ...base, ACP_SOLANA_WALLET_ADDRESS: 'AeQfSolanaAddr', ACP_SOLANA_WALLET_ID: 'svse' }).acp?.solana).toEqual({ walletAddress: 'AeQfSolanaAddr', walletId: 'svse', sponsored: false });
  });
});
