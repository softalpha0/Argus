import { describe, expect, it } from 'vitest';
import type { ExecutionResult } from '../src/uniswap/executor.js';
import { bpsString, buildReceipt, canonicalJson, feeAmount, priceString, receiptHash, verifyReceipt, type ReceiptContext } from '../src/uniswap/receipt.js';

const H = (n: number) => `0x${n.toString(16).padStart(64, '0')}` as const;
const T0 = Date.UTC(2026, 11, 4, 9, 47, 45);

// Numbers from the real run on Dec 4 (evidence/uniswap-executions.md).
const result: ExecutionResult = {
  status: 'filled',
  plan: { amountIn: 3_000_000n, slices: 3, deadlineSec: 90, maxSlippageBps: 100 },
  startedAt: T0,
  endedAt: T0 + 64_000,
  deadlineAt: T0 + 90_000,
  benchmark: { amountIn: 3_000_000n, amountOut: 1147823030235334n, source: 'uniswap-v3', at: T0 + 1000 },
  limitOut: 1136344799932980n,
  slices: [
    { index: 0, plannedAt: T0, amountIn: 1_000_000n, minOut: 378781599977660n, status: 'filled', quote: { amountOut: 385766139792865n, source: 'uniswap-v3', at: T0 + 2000 }, fill: { txHash: H(1), amountIn: 1_000_000n, amountOut: 385766139792865n, at: T0 + 5000 } },
    { index: 1, plannedAt: T0 + 30_000, amountIn: 1_000_000n, minOut: 378781599977660n, status: 'filled', quote: { amountOut: 382594412099874n, source: 'uniswap-v3', at: T0 + 31_000 }, fill: { txHash: H(2), amountIn: 1_000_000n, amountOut: 382594412099874n, at: T0 + 33_000 } },
    { index: 2, plannedAt: T0 + 60_000, amountIn: 1_000_000n, minOut: 378781599977660n, status: 'filled', quote: { amountOut: 379462478342594n, source: 'uniswap-v3', at: T0 + 61_000 }, fill: { txHash: H(3), amountIn: 1_000_000n, amountOut: 379462478342594n, at: T0 + 64_000 } },
  ],
  filledIn: 3_000_000n,
  filledOut: 1147823030235333n,
};

const ctx: ReceiptContext = {
  chainId: 84532,
  network: 'base-sepolia',
  explorer: 'https://sepolia.basescan.org/',
  wallet: '0xf76BA6280aAda755b3Be5e3d50ff8FE6e17E3BF5',
  tokenIn: { address: '0x036CbD53842c5426634e7929541eC2318f3dCF7e', symbol: 'USDC', decimals: 6 },
  tokenOut: { address: '0x4200000000000000000000000000000000000006', symbol: 'WETH', decimals: 18 },
  feeBps: 2,
  feeCharged: false,
  otherTxs: [{ label: 'approve SwapRouter02', hash: H(9) }],
};

describe('maths', () => {
  it('price is tokenOut per 1 tokenIn with decimals handled', () => {
    expect(priceString(385766139792865n, 1_000_000n, 6, 18)).toBe('0.000385766139792865');
    expect(priceString(2_500_000n, 1n * 10n ** 18n, 18, 6)).toBe('2.500000000000000000'); // 1 WETH -> 2.5 USDC
  });
  it('bps: saving positive, cost negative', () => {
    expect(bpsString(10_050n, 10_000n)).toBe('50.00');
    expect(bpsString(9_900n, 10_000n)).toBe('-100.00');
    expect(bpsString(1147823030235333n, 1147823030235334n)).toBe('0.00');
  });
  it('fee rounds up with a 1-unit minimum, 0 when nothing filled', () => {
    expect(feeAmount(3_000_000n, 2)).toBe(600n); // 2 bps of 3 USDC = 0.0006 USDC
    expect(feeAmount(3_400_000n, 2)).toBe(680n); // plan example: $3.40 -> 680 units
    expect(feeAmount(1n, 2)).toBe(1n);
    expect(feeAmount(0n, 2)).toBe(0n);
  });
});

describe('canonicalJson', () => {
  it('sorts keys at every level, drops undefined, writes bigints as strings', () => {
    expect(canonicalJson({ b: 1, a: { d: [3n, { z: 1, y: 2 }], c: undefined } })).toBe('{"a":{"d":["3",{"y":2,"z":1}]},"b":1}');
  });
});

describe('buildReceipt', () => {
  const r = buildReceipt(result, ctx);

  it('has the run, the slices with links, the average price and the benchmark comparison', () => {
    expect(r).toMatchObject({ schema: 'argus.receipt.v1', object: 'receipt', outcome: 'filled', stoppedBy: null, venue: { exchange: 'uniswap', chainId: 84532 } });
    expect(r.id).toMatch(/^uni_[0-9a-f]{16}$/);
    expect(r.slices).toHaveLength(3);
    expect(r.slices[0]!.fill!.txUrl).toBe(`https://sepolia.basescan.org/tx/${H(1)}`);
    expect(r.slices[2]!.fill!.price).toBe('0.000379462478342594');
    expect(r.filled).toEqual({ amountIn: '3000000', amountOut: '1147823030235333', avgPrice: '0.000382607676745111', pct: '100.00' });
    expect(r.vsBenchmark).toEqual({ benchmarkOutForFilled: '1147823030235334', differenceOut: '-1', bps: '0.00' });
    expect(r.fee).toEqual({ bps: 2, basis: 'filled notional in tokenIn', amount: '600', charged: false });
    expect(r.otherTxs[0]!.txUrl).toBe(`https://sepolia.basescan.org/tx/${H(9)}`);
    expect(r.startedAt).toBe('2026-12-04T09:47:45.000Z');
  });

  it('hash verifies, is stable across key order, and breaks on any change', () => {
    expect(r.hash.value).toMatch(/^[0-9a-f]{64}$/);
    expect(verifyReceipt(r).ok).toBe(true);
    // Same content built again gives the same hash.
    expect(buildReceipt(result, ctx).hash.value).toBe(r.hash.value);
    // A JSON round trip (as a reader would do) still verifies.
    expect(verifyReceipt(JSON.parse(JSON.stringify(r))).ok).toBe(true);
    // Reordered keys still verify (canonical form).
    const reordered = Object.fromEntries(Object.entries(r).reverse()) as typeof r;
    expect(receiptHash(reordered)).toBe(r.hash.value);
    // Tampering with one slice amount is caught.
    const tampered = JSON.parse(JSON.stringify(r));
    tampered.slices[1].fill.amountOut = '999999999999999';
    expect(verifyReceipt(tampered).ok).toBe(false);
  });

  it('partial and unfilled runs', () => {
    const partial = buildReceipt({ ...result, status: 'partial', stoppedBy: 'deadline', filledIn: 1_000_000n, filledOut: 385766139792865n, slices: [result.slices[0]!, { ...result.slices[1]!, status: 'skipped_price', fill: undefined }, { ...result.slices[2]!, status: 'not_started', quote: undefined, fill: undefined }] }, ctx);
    expect(partial.filled.pct).toBe('33.33');
    expect(partial.stoppedBy).toBe('deadline');
    expect(partial.slices[1]!.fill).toBeNull();
    expect(partial.slices[2]!.quote).toBeNull();
    expect(partial.fee.amount).toBe('200');

    const none = buildReceipt({ ...result, status: 'unfilled', filledIn: 0n, filledOut: 0n, slices: [] }, ctx);
    expect(none.filled.avgPrice).toBeNull();
    expect(none.vsBenchmark).toBeNull();
    expect(none.fee.amount).toBe('0');
  });
});
