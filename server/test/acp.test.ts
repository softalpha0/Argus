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

  it('delivers the verdict with each paid answer\'s intent, miner id, receipt and signal, so anyone can evaluate it', () => {
    const r = {
      id: 'risk-1', checkedAt: 0, symbol: 'ETH-USD', side: 'buy', size: '0.5', maxSlippageBps: 10, verdict: 'trade', reasons: ['Deep enough'], fulfilmentCostUsd: 0.05,
      telegraph: {
        intent: 'CRYPTO_PRICE_USD', params: { symbol: 'ETH' }, consensusPrice: '1625.1', venueMid: '1625', deviationBps: '0.6', maxDeviationBps: 50,
        answers: [
          { ok: true, minerName: 'Coinbase', minerId: '2864', requestedMinerId: '2864', price: '1625.1', receiptHash: '0xr', signalHash: '0xs' },
          { ok: false, minerName: null, minerId: null, requestedMinerId: '6236', price: null, receiptHash: null, signalHash: null },
        ],
      },
      liquidity: {
        action: 'keep', strike: { depthUsd10bps: '359428', slippageBps: '0.2' },
        market: { intent: 'LIQUIDITY_DEPTH_VERIFY_GENERAL', params: { pool: '0xpool', chain: 'ethereum' }, liquidityUsd: '18551422', answers: [{ ok: true, minerName: 'VerifyWire', minerId: null, requestedMinerId: '5059', receiptHash: '0xlr', signalHash: '0xls', result: { liquidity_usd: 18551422.4 } }] },
      },
    } as unknown as RiskCheckResult;
    const d = JSON.parse(deliverable(r, 'https://tradeargusio.xyz'));
    expect(d).toMatchObject({
      schema: 'argus/1', verdict: 'trade', market: 'ETH-USD on Strike Finance', proof: 'https://tradeargusio.xyz/#/telegraph',
      price: { intent: 'CRYPTO_PRICE_USD', params: { symbol: 'ETH' }, gapBps: '0.6', miners: [{ miner: 'Coinbase', minerId: '2864', price: '1625.1', receipt: '0xr', signal: '0xs' }] },
      liquidity: { action: 'keep', market: { intent: 'LIQUIDITY_DEPTH_VERIFY_GENERAL', liquidityUsd: '18551422', miners: [{ miner: 'VerifyWire', liquidityUsd: '18551422.4', minerId: '5059', receipt: '0xlr', signal: '0xls' }] } },
    });
    expect(d.price.miners).toHaveLength(1); // a failed ask has no receipt to check, so it isn't listed
    expect(d.evaluatorTest).toBeUndefined();
    // Evaluator test, only when the buyer asks: one price off by 1%, labelled, everything else unchanged.
    const t = JSON.parse(deliverable(r, 'https://tradeargusio.xyz', { mismatch: true }));
    expect(t.price.miners[0]).toMatchObject({ price: '1641.35', receipt: '0xr', signal: '0xs' });
    expect(t.price.telegraphConsensus).toBe('1625.1');
    expect(t.evaluatorTest).toMatchObject({ kind: 'mismatch', note: expect.stringMatching(/raised 1% from what Telegraph recorded \(1625\.1\)/) });
    expect(parseRequirement('{"side":"buy","size":"1","evaluatorTest":"mismatch"}')).toMatchObject({ evaluatorTest: 'mismatch' });
    expect(parseRequirement('{"side":"buy","size":"1","evaluatorTest":"other"}')).not.toHaveProperty('evaluatorTest');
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
