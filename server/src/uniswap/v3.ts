// Fallback venue: Uniswap v3 contracts (QuoterV2 for quotes, SwapRouter02 for swaps).
// Used when the Trading API cannot route (e.g. UpstreamTimeoutError on Base Sepolia).
// Addresses come from config (.env), copied from Uniswap's v3 deployments page.

import { encodeFunctionData, erc20Abi, parseAbi } from 'viem';
import type { Address, TxRequest } from './api.js';

export const FEE_TIERS = [100, 500, 3000, 10000] as const;

export const quoterAbi = parseAbi([
  'function quoteExactInputSingle((address tokenIn,address tokenOut,uint256 amountIn,uint24 fee,uint160 sqrtPriceLimitX96)) returns (uint256 amountOut,uint160 sqrtPriceX96After,uint32 initializedTicksCrossed,uint256 gasEstimate)',
]);

export const routerAbi = parseAbi([
  'function exactInputSingle((address tokenIn,address tokenOut,uint24 fee,address recipient,uint256 amountIn,uint256 amountOutMinimum,uint160 sqrtPriceLimitX96)) payable returns (uint256 amountOut)',
]);

/** The two viem calls this module needs, so tests can pass a fake. */
export interface ChainReader {
  simulateContract(args: { address: Address; abi: typeof quoterAbi; functionName: 'quoteExactInputSingle'; args: readonly [unknown] }): Promise<{ result: readonly [bigint, ...unknown[]] }>;
  readContract(args: { address: Address; abi: typeof erc20Abi; functionName: 'allowance'; args: readonly [Address, Address] }): Promise<bigint>;
}

export interface V3Quote {
  fee: number;
  amountOut: bigint;
  /** Output for every fee tier that answered; failed tiers are left out. */
  tiers: { fee: number; amountOut: bigint }[];
}

export interface V3Config {
  quoter: Address;
  router: Address;
  chainId: number;
}

export class UniswapV3 {
  constructor(
    private readonly chain: ChainReader,
    readonly cfg: V3Config,
  ) {}

  /** Quote every fee tier on-chain (eth_call, no tx) and keep the best. null if no pool fills. */
  async bestQuote(tokenIn: Address, tokenOut: Address, amountIn: bigint, fees: readonly number[] = FEE_TIERS): Promise<V3Quote | null> {
    const results = await Promise.all(
      fees.map(async (fee) => {
        try {
          const { result } = await this.chain.simulateContract({
            address: this.cfg.quoter,
            abi: quoterAbi,
            functionName: 'quoteExactInputSingle',
            args: [{ tokenIn, tokenOut, amountIn, fee, sqrtPriceLimitX96: 0n }],
          });
          return { fee, amountOut: result[0] };
        } catch {
          return null; // no pool at this tier, or not enough liquidity
        }
      }),
    );
    const tiers = results.filter((r): r is { fee: number; amountOut: bigint } => r !== null && r.amountOut > 0n);
    if (tiers.length === 0) return null;
    const best = tiers.reduce((a, b) => (b.amountOut > a.amountOut ? b : a));
    return { fee: best.fee, amountOut: best.amountOut, tiers };
  }

  allowance(token: Address, owner: Address): Promise<bigint> {
    return this.chain.readContract({ address: token, abi: erc20Abi, functionName: 'allowance', args: [owner, this.cfg.router] });
  }

  /** Approve the router for exactly `amount` (no unlimited approvals). */
  approveTx(token: Address, owner: Address, amount: bigint): TxRequest {
    return {
      to: token,
      from: owner,
      data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [this.cfg.router, amount] }),
      value: '0',
      chainId: this.cfg.chainId,
    };
  }

  /** Single-pool swap. amountOutMinimum is the price guard: the router reverts below it. */
  swapTx(p: { tokenIn: Address; tokenOut: Address; fee: number; recipient: Address; amountIn: bigint; minOut: bigint }): TxRequest {
    return {
      to: this.cfg.router,
      from: p.recipient,
      data: encodeFunctionData({
        abi: routerAbi,
        functionName: 'exactInputSingle',
        args: [{ tokenIn: p.tokenIn, tokenOut: p.tokenOut, fee: p.fee, recipient: p.recipient, amountIn: p.amountIn, amountOutMinimum: p.minOut, sqrtPriceLimitX96: 0n }],
      }),
      value: '0',
      chainId: this.cfg.chainId,
    };
  }
}

/** Smallest acceptable output for a quote: out × (1 − slippage), rounded down. */
export function minOutFor(amountOut: bigint, slippageBps: number): bigint {
  if (!Number.isInteger(slippageBps) || slippageBps < 0 || slippageBps > 10_000) throw new Error('slippageBps must be an integer from 0 to 10000');
  return (amountOut * BigInt(10_000 - slippageBps)) / 10_000n;
}
