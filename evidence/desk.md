# Argus Desk runs (Base Sepolia, chainId 84532)

Four real Desk cycles on Dec 4, 2026, run with `npm run desk:once -w server`. Desk wallet
`0xf76BA6280aAda755b3Be5e3d50ff8FE6e17E3BF5`. LLM: Anthropic `claude-opus-5-5`.
Limits: target 50% WETH ± 5 points, max $10 per trade, $50 per day, max 100 bps slippage,
human approval above $8, 90 s cooldown.

Each file in `evidence/desk/` holds the hashed decision and, for trades, the hashed Uniswap receipt.
Check all four:

```
npm run verify:desk -w server -- ../evidence/desk
```

It recomputes both SHA-256 hashes and checks that each decision points at its exact receipt.

| # | Time (UTC) | Decision | Wallet before | Claude proposed | Guardrails | Result |
|---|---|---|---|---|---|---|
| 1 | 11:00:35 | [`dsk_8c2e8e2ab221e17a`](desk/dsk_8c2e8e2ab221e17a.json) | 33 USDC + 0.002657 WETH = $43.87, WETH 24.77% | Trade 10 USDC → WETH | needs approval ($10 > $8) | Nothing sent |
| 2 | 11:02:58 | [`dsk_2f42aec08d5ad77d`](desk/dsk_2f42aec08d5ad77d.json) | same | Trade 8 USDC → WETH | allow (11/11) | Partial: 5.333332 USDC → 0.001830906 WETH |
| 3 | 11:23:00 | [`dsk_0434b984eb5ed768`](desk/dsk_0434b984eb5ed768.json) | 27.67 USDC + 0.004488 WETH = $46.02, WETH 39.88% | Trade 4.65 USDC → WETH | allow (11/11) | Partial: 3.1 USDC → 0.001020481 WETH |
| 4 | 11:30:06 | [`dsk_1d356bec5d03679f`](desk/dsk_1d356bec5d03679f.json) | 24.57 USDC + 0.005508 WETH = $47.09, WETH 47.83% | Wait (2.17 points off target) | not needed | Nothing sent |

Claude's reasons, word for word:

1. "WETH share is 24.77% against a 50% target, past the 5-point drift limit. Swapping 10 USDC for WETH (the $10 per-trade max, well inside the $50 daily budget) lifts it to about 47.6% without overshooting."
2. "WETH is 24.77% of the $43.87 portfolio, more than 5 points below the 50% target, so sell 8 USDC for WETH. Reaching target would take about $11.07, so $8 is used to stay at the $8 approval threshold and under the $10 max trade."
3. "WETH share is 39.88% against a 50% target, beyond the 5-point drift band, so selling 4.65 USDC for WETH brings it back to about 50% of the $46.02 portfolio. The trade is under the $8 approval threshold and the $42 remaining daily budget."
4. "WETH share is 47.83% against a 50% target, a drift of 2.17 points, which is within the allowed 5 points. No rebalance is needed, so I am waiting."

Run 1 shows the code overruling the model: Claude's proposal was within the $10 cap, but the
approval rule (plain code, checked after the model) stopped it. Claude was then given the $8
line in its fact sheet, and run 2 stayed under it.

## Run 2: execution `uni_faf5555a4d1d33dd`

Decision SHA-256 `35237602e5d347386f98e336799272aa454845ab452b45b68ed29cdd0e2afacf`,
receipt SHA-256 `29b5a55c48493b13821e0bd6262a1f7ff837bfc48c388cc78dacc46327bbc57d`.

| Step | Tx | Block | WETH received |
|---|---|---|---|
| Approve SwapRouter02 | [0xaecd40ed…](https://sepolia.basescan.org/tx/0xaecd40ed0297c17a43470c784437aab6bc8d642cbb4ee7d618fa7eb2d51c74f5) | 67301652 | — |
| Slice 1: 2.666666 USDC | [0x072f826e…](https://sepolia.basescan.org/tx/0x072f826e227fd260a177e230d3dc2eca273ebd2022d3269b428e3a1bc9f6e499) | 67301685 | 0.000926626838277859 |
| Slice 2: 2.666666 USDC | [0x835986fd…](https://sepolia.basescan.org/tx/0x835986fd655262ea8393b12edc784acf49edfd2bd8d245716fa1e6409c417f1a) | 67301818 | 0.000904279316112127 |
| Slice 3: 2.666668 USDC | skipped: quote below the limit | — | — |

- Arrival quote, one swap of 8 USDC: 0.002711078 WETH (0.000338885 WETH per USDC). Limit (1% lower): 0.000335496 WETH per USDC.
- Filled 66.66%: 5.333332 USDC → 0.001830906 WETH, average 0.000343295 WETH per USDC.

## Run 3: execution `uni_f333b0d081cb68b9`

Decision SHA-256 `11d96efa45a4af7be1c0159aef3015b907a464753992a1406d2df75a44779df5`,
receipt SHA-256 `2c432ed04801592afa200e913c51b1b6ac2b701f5448326d3d5d4f22e3a99be4`.

| Step | Tx | Block | WETH received |
|---|---|---|---|
| Approve SwapRouter02 | [0x3a92db8e…](https://sepolia.basescan.org/tx/0x3a92db8e96eabe3c99ef54545bb72babba3eb7f2f148b53113e6865ea9480e65) | 67307610 | — |
| Slice 1: 1.55 USDC | [0xc6b3ac28…](https://sepolia.basescan.org/tx/0xc6b3ac28e7ca0b731f2262acb69fb840633f9cf4836816bc10878eb9a4cf370b) | 67307636 | 0.000515095533995638 |
| Slice 2: 1.55 USDC | [0xb8107df0…](https://sepolia.basescan.org/tx/0xb8107df0ce6c6ab16a4795daf27a3436483bc560949b3dfea12436678567ca1b) | 67307775 | 0.000505385797955779 |
| Slice 3: 1.55 USDC | skipped: quote below the limit | — | — |

- Arrival quote, one swap of 4.65 USDC: 0.001516244 WETH (0.000326074 WETH per USDC). Limit: 0.000322813 WETH per USDC.
- Filled 66.66%: 3.1 USDC → 0.001020481 WETH, average 0.000329188 WETH per USDC.

All six transactions above were checked on-chain: status success, sent from the Desk wallet.

## Reading the "vs one swap" number

The receipt compares the filled amount with the arrival quote's average price:
run 2 shows +130.13 bps, run 3 shows +95.48 bps. Run 2, step by step:

1. One swap at arrival: 0.000338885 WETH per USDC, so 5.333332 USDC → 0.001807385 WETH.
2. Slices got 0.001830906 WETH.
3. (0.001830906 − 0.001807385) ÷ 0.001807385 = 0.0130, which is 130 bps.

This flatters a partial fill. A single swap's average includes its last, most expensive part, and
the skipped slice is exactly that part. A fair reading: the slices filled at better prices than one
large swap would have averaged, and Argus refused the remaining third instead of paying past the
1% limit. On this thin testnet pool each slice moves the price and nobody trades back in between,
so slice 3 hit the limit in both runs. Both orders stopped as partial fills, which is the price guard working.

## Cost

Claude call per decision: about 900 input + 300 output tokens. At $4 per million input and $20 per
million output tokens: 900 × $4/1M + 300 × $20/1M = $0.0036 + $0.006 ≈ $0.01.
Model latency in these runs: 2.9–3.5 s.
