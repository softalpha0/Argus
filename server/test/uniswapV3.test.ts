import { decodeFunctionData, erc20Abi } from 'viem';
import { describe, expect, it } from 'vitest';
import { UniswapV3, minOutFor, routerAbi, type ChainReader } from '../src/uniswap/v3.js';

const USDC = '0x036CbD53842c5426634e7929541eC2318f3dCF7e' as const;
const WETH = '0x4200000000000000000000000000000000000006' as const;
const ME = '0xf76BA6280aAda755b3Be5e3d50ff8FE6e17E3BF5' as const;
const cfg = { quoter: '0x00000000000000000000000000000000000000a1', router: '0x00000000000000000000000000000000000000b2', chainId: 84532 } as const;

function fakeChain(outByFee: Record<number, bigint | 'revert'>, allowance = 0n): ChainReader {
  return {
    async simulateContract({ args }) {
      const fee = (args[0] as { fee: number }).fee;
      const out = outByFee[fee];
      if (out === undefined || out === 'revert') throw new Error('execution reverted');
      return { result: [out, 0n, 0, 0n] };
    },
    async readContract() {
      return allowance;
    },
  };
}

describe('UniswapV3.bestQuote', () => {
  it('quotes every tier and keeps the best, skipping tiers with no pool', async () => {
    const v3 = new UniswapV3(fakeChain({ 100: 389n, 500: 275n, 3000: 'revert', 10000: 194n }), cfg);
    const q = await v3.bestQuote(USDC, WETH, 1_000_000n);
    expect(q).toEqual({
      fee: 100,
      amountOut: 389n,
      tiers: [
        { fee: 100, amountOut: 389n },
        { fee: 500, amountOut: 275n },
        { fee: 10000, amountOut: 194n },
      ],
    });
  });

  it('returns null when no tier can fill', async () => {
    const v3 = new UniswapV3(fakeChain({ 100: 'revert', 500: 0n }), cfg);
    expect(await v3.bestQuote(USDC, WETH, 1n)).toBeNull();
  });
});

describe('UniswapV3 transactions', () => {
  const v3 = new UniswapV3(fakeChain({}, 7n), cfg);

  it('approves the router for the exact amount', () => {
    const tx = v3.approveTx(USDC, ME, 1_000_000n);
    expect(tx).toMatchObject({ to: USDC, from: ME, value: '0', chainId: 84532 });
    const d = decodeFunctionData({ abi: erc20Abi, data: tx.data });
    expect(d.functionName).toBe('approve');
    expect(d.args).toEqual([cfg.router, 1_000_000n]);
  });

  it('encodes exactInputSingle with the min-out guard and our wallet as recipient', () => {
    const tx = v3.swapTx({ tokenIn: USDC, tokenOut: WETH, fee: 100, recipient: ME, amountIn: 1_000_000n, minOut: 385n });
    expect(tx.to).toBe(cfg.router);
    const d = decodeFunctionData({ abi: routerAbi, data: tx.data });
    expect(d.args[0]).toEqual({ tokenIn: USDC, tokenOut: WETH, fee: 100, recipient: ME, amountIn: 1_000_000n, amountOutMinimum: 385n, sqrtPriceLimitX96: 0n });
  });

  it('reads the allowance', async () => {
    expect(await v3.allowance(USDC, ME)).toBe(7n);
  });
});

describe('minOutFor', () => {
  it('applies slippage and rounds down', () => {
    expect(minOutFor(388977039431370n, 100)).toBe(385087269037056n); // matches the spike swap
    expect(minOutFor(999n, 50)).toBe(994n);
    expect(minOutFor(1000n, 0)).toBe(1000n);
  });
  it('rejects bad slippage', () => {
    expect(() => minOutFor(1n, -1)).toThrow();
    expect(() => minOutFor(1n, 10_001)).toThrow();
    expect(() => minOutFor(1n, 1.5)).toThrow();
  });
});
