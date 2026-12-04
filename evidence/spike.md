# Phase 1 spike evidence (Base Sepolia, chainId 84532)

## Spike 1: Uniswap swap (Dec 4)

Script: `server/scripts/uniswap-spike.ts` (`npm run spike:uniswap -w server -- 1 usdc-weth`)
Desk wallet: `0xf76BA6280aAda755b3Be5e3d50ff8FE6e17E3BF5`

| Step | Result |
|---|---|
| Trading API `/quote` (V3, V3+V4, FASTEST, number or string chain IDs, with or without the router header) | `UpstreamTimeoutError` every time |
| Trading API `/quote` (V2 only, V4 only) | `NoRouteFoundError` |
| On-chain v3 pools USDC/WETH | 4 pools with liquidity; the 0.3% pool holds ~22.7k USDC / 7.77 WETH |
| Fallback: QuoterV2 per fee tier | best 0.01% pool: 1 USDC -> 0.000388977 WETH |
| Approve SwapRouter02 (exact 1 USDC) | [0x9521aa11…](https://sepolia.basescan.org/tx/0x9521aa11312aba13390fc58409ed57bf0b3a805393261d8415faf53dbef5aa6b), block 67151853 |
| Swap `exactInputSingle`, 1% min-out guard | [0x971df178…](https://sepolia.basescan.org/tx/0x971df1781c5ee55337a5fea84a2f30ec710d53b7b9814601c9b6fe7935bd191e), block 67151880 |

Swap logs checked on-chain: 1 USDC sent from the Desk wallet to pool `0x57183717…156c` (0.01%),
0.00038897703943137 WETH received. This is exactly the quoted amount (no slippage).

Contract addresses came from developers.uniswap.org (v3 deployments, Base Sepolia column),
Circle's USDC docs and Base's contracts page.

Uniswap API request IDs reported in the Uniswap partner Discord:
`7bda20974efd8c87310a4862c2b565fa`, `3ba25e79cd14c465271003abdf094bd8`, `dc42c2586c40133bd2bc774ca2b8304b`.

**Result: GO on Base Sepolia.** Uniswap API first; v3 contracts as the fallback while the API's Base Sepolia routing times out.

## Probe: testnet vs mainnet (Dec 5)

`npm run spike:uniswap -w server -- --probe` (quote only, same request shape, 1 USDC -> WETH):

| Variant | Base Sepolia (84532) | Base mainnet (8453) |
|---|---|---|
| V3, string or number chain IDs, with or without router header, autoSlippage | `UpstreamTimeoutError` | — |
| No protocols, FASTEST | `UpstreamTimeoutError` | — |
| Output native ETH instead of WETH | `UpstreamTimeoutError` | — |
| 0.1 USDC instead of 1 | `UpstreamTimeoutError` | — |
| V4 only | `NoRouteFoundError` | — |
| V3 | — | OK, CLASSIC, 0.000645 WETH, 1068 ms |
| Default protocols | — | OK, CLASSIC, 0.000646 WETH, 542 ms |

Same key, same request shape: mainnet routes in about 1 s, Base Sepolia V3 routing times out.
The problem is on the Trading API's Base Sepolia routing, not in our requests.
