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

## Live loop on Render (Dec 4, 13:33–13:53 UTC)

The Desk running by itself on the server (https://argus-desk.onrender.com/#/desk), one cycle every
90 s, no person typing y. Same wallet, same model, target moved to **60% WETH ± 5 points** so there
was something to do. Executor checks on (decision expiry, allowed contracts, simulation, 24h cap,
kill switch). Files in `evidence/desk-live/`:

```
npm run verify:desk -w server -- ../evidence/desk-live
```

13 cycles: 1 trade, 12 waits, no errors, no halt. All 13 files match their hashes.

**The trade:** [`dsk_34139d2d10343ef1`](desk-live/dsk_34139d2d10343ef1.json) at 13:33:40.
Wallet 24.57 USDC + 0.005508 WETH = $47.09, WETH 47.83% vs 60%. Claude:

> "WETH share is 47.83% against a 60% target, a drift of 12.17 points that exceeds the 5-point limit, and closing it fully would take about $5.73 of USDC (60% of $47.09 is $28.25, minus $22.52 held). Selling 5.73 USDC for WETH stays under the $8 approval threshold, the $10 per-trade cap and the $50 daily budget, and should bring the share back to about 60%."

Guardrails: allow (11/11). The Trading API timed out on Base Sepolia again (`UpstreamTimeoutError`),
so every slice went through the v3 contracts. Execution `uni_5f59b7d51441f058`, receipt hash `93a1ab8c…`:

| Step | Tx | Block | WETH received |
|---|---|---|---|
| Approve SwapRouter02 (exactly 5.73 USDC) | [0x3d71362f…](https://sepolia.basescan.org/tx/0x3d71362f66ecee897b359dba32d44df0fffc29557465a68e8148606b67cfef50) | 67346786 | — |
| Slice 1: 1.91 USDC | [0xc48cebbc…](https://sepolia.basescan.org/tx/0xc48cebbca2c6f3c38439a207e2f208b8f8aa6b551263ea1a4de8350815bb008f) | 67346797 | 0.000609559301928075 |
| Slice 2: 1.91 USDC | [0x05580294…](https://sepolia.basescan.org/tx/0x05580294730f3414f093a10af0833206e3dd215bf2404f686dcda1672f561dc2) | 67346941 | 0.000595453199000332 |
| Slice 3: 1.91 USDC | skipped: quote 0.000581831 WETH below the 0.000589659 minimum | — | — |

- Arrival quote, one swap of 5.73 USDC: 0.001786844 WETH (0.000311840 WETH per USDC). Limit: 0.000308722 WETH per USDC.
- Filled 66.66%: 3.82 USDC → 0.001205013 WETH, average 0.000315448 WETH per USDC (+115.70 bps on the measure below).
- After the trade WETH was 56.95%, inside the band, so Claude waited every cycle after that.

All three transactions were checked on-chain: status success, sent from the Desk wallet, swaps to the
SwapRouter02 address set in `.env`.

**The 12 waits:**

| Time (UTC) | Decision | Claude's reason |
|---|---|---|
| 13:35:15 | [`dsk_0838b0ba7ca1b456`](desk-live/dsk_0838b0ba7ca1b456.json) | Wait: WETH share is 56.95% vs 60% target, a 3.05-point drift within the allowed 5 points, so no rebalance is needed. The cooldown also has 61 seconds left. |
| 13:36:47 | [`dsk_bbcca4cb4a2e19c7`](desk-live/dsk_bbcca4cb4a2e19c7.json) | Wait: WETH share is 56.95% against a 60% target, a drift of 3.05 points, which is within the allowed 5 points. No trade is needed on the $48.19 portfolio. |
| 13:38:19 | [`dsk_d707178318c24b41`](desk-live/dsk_d707178318c24b41.json) | Wait: WETH share is 56.95% against a 60% target, a drift of 3.05 points, which is within the allowed 5 points. No rebalance is needed. |
| 13:39:52 | [`dsk_5442f4299f487ed5`](desk-live/dsk_5442f4299f487ed5.json) | Wait: WETH share is 56.95% against a 60% target, a drift of 3.05 points, which is within the allowed 5 points. No rebalance is needed. |
| 13:41:24 | [`dsk_c75a3f178d456b21`](desk-live/dsk_c75a3f178d456b21.json) | Wait: WETH share is 56.95% against a 60% target, a drift of 3.05 points, which is within the allowed 5 points. No trade is needed. |
| 13:42:56 | [`dsk_4b3d608fae4ece73`](desk-live/dsk_4b3d608fae4ece73.json) | Wait: WETH share is 56.95% against a 60% target, a drift of 3.05 points, which is within the allowed 5 points. No rebalance is needed. |
| 13:44:29 | [`dsk_d1cb416b6ddae25c`](desk-live/dsk_d1cb416b6ddae25c.json) | Wait: WETH share is 56.95% against a 60% target, a drift of 3.05 points, which is within the allowed 5 points. No trade is needed. |
| 13:46:01 | [`dsk_b8a28b6578f95cdb`](desk-live/dsk_b8a28b6578f95cdb.json) | Wait: WETH share is 56.95% against a 60% target, a drift of 3.05 points, which is within the allowed 5 points. No trade is needed on the $48.19 portfolio. |
| 13:47:34 | [`dsk_77c00f5995dc61f3`](desk-live/dsk_77c00f5995dc61f3.json) | Wait: WETH share is 56.95% against a 60% target, a drift of 3.05 points, which is within the allowed 5 points. No rebalance is needed. |
| 13:49:06 | [`dsk_144c6b94c9a96051`](desk-live/dsk_144c6b94c9a96051.json) | Wait: WETH share is 56.95% against a 60% target, a drift of 3.05 points, which is within the allowed 5 points. No trade is needed on the $48.19 portfolio. |
| 13:50:38 | [`dsk_1be4c9be9ad0bff7`](desk-live/dsk_1be4c9be9ad0bff7.json) | Wait: WETH share is 56.95% against a 60% target, a drift of 3.05 points, which is within the allowed 5 points. No trade is needed. |
| 13:52:11 | [`dsk_5541cb7e0a7243bc`](desk-live/dsk_5541cb7e0a7243bc.json) | Wait: WETH is 56.95% of the $48.19 portfolio versus a 60% target, a drift of 3.05 points, which is within the allowed 5 points. No trade is needed. |

After this run the loop was slowed to one cycle every 10 minutes and moved to its own Postgres
database, so decisions and the kill switch survive restarts.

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
