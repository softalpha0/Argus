# Uniswap sliced executions (Base Sepolia, chainId 84532)

## Run 1: 3 USDC -> WETH, 3 slices over 90 s, 1% limit (Dec 4, 09:47 UTC)

Command: `npm run exec:uniswap -w server -- 3 3 90 100`. Desk wallet `0xf76BA6280aAda755b3Be5e3d50ff8FE6e17E3BF5`.

The Uniswap API timed out (`UpstreamTimeoutError`, request `bcc318097f36973f86224eb72823e707`), so the venue used the v3 contracts.

| Step | Tx | Block time (UTC) | WETH received |
|---|---|---|---|
| Approve SwapRouter02 for 3 USDC | [0xffd0454f…](https://sepolia.basescan.org/tx/0xffd0454f29493dcbfb600a536a694e53ecbcf9fee42f7f58b1ca37fe934a60a8) | 09:47:45 | — |
| Slice 1: 1 USDC | [0x65b51c7e…](https://sepolia.basescan.org/tx/0x65b51c7e2e5e77fc44ee546566f05ee5c507c4d18d40f04eaa46143f2dff1d02) | 09:47:50 | 0.000385766139792865 |
| Slice 2: 1 USDC | [0x695d0588…](https://sepolia.basescan.org/tx/0x695d0588efd299242a67f3aba889300c1a98f308cbf0bc2386b2c850596dc057) | 09:48:18 | 0.000382594412099874 |
| Slice 3: 1 USDC | [0x172f0c01…](https://sepolia.basescan.org/tx/0x172f0c01df0f8b768d63176c1ac3377f0d6d50b7b5f08a6383ef6ddfe3e438ce) | 09:48:49 | 0.000379462478342594 |

- Arrival quote for the full 3 USDC: 0.001147823030235334 WETH. Limit (1% below): 0.00113634479993298 WETH.
- Filled 3 USDC -> 0.001147823030235333 WETH. Result vs one swap at arrival: 0 bps.
- All four txs checked on-chain: status success, WETH amounts read from the Transfer logs.

Note: the best pool (0.01%) is thin (~155 USDC). Each slice moved the price and nobody traded back
in between, so slicing matched a single swap. On a deeper or active pool, the time between slices
lets the price recover. This run shows the mechanics: schedule, re-quote, on-chain min-out guard.

## Run 2: same order, with a hashed receipt (Dec 4)

Receipt `uni_62ca585712b45c66`, SHA-256 `171bcf586b5b848c9de9b401442105875960f375604950db78e425acdb279ea4`
(file: `evidence/receipts/uni_62ca585712b45c66.json`; check with `npm run verify:receipt -w server -- ../evidence/receipts/uni_62ca585712b45c66.json`).
API request `28ca1217bf528a8b8efb3985a82b5f60` timed out, v3 used.

| Step | Tx | WETH received |
|---|---|---|
| Approve SwapRouter02 | [0xbade404f…](https://sepolia.basescan.org/tx/0xbade404f0e778c1b1b687876541852bf825decfa0f6545f6302c08bea075e4a5) | — |
| Slice 1: 1 USDC | [0xce3c8eb5…](https://sepolia.basescan.org/tx/0xce3c8eb5cdd3778329cf9db24608c0deae632aef379c05b4b5f48654589adc63) | 0.00037636842959922 |
| Slice 2: 1 USDC | [0xd735a426…](https://sepolia.basescan.org/tx/0xd735a42664e2869ac63a7f9c394e1146a839be0b586039b757cb90ac0f2875a8) | 0.000373311366618199 |
| Slice 3: 1 USDC | [0x56a590f2…](https://sepolia.basescan.org/tx/0x56a590f2187b9f180d89898b6abcd0c0adbb8b53d1ce383b4cde28d008c7148a) | 0.000370275610445857 |

Filled 100%: 3 USDC -> 0.001119955406663276 WETH, average 1 USDC = 0.000373318468887758 WETH,
0.00 bps vs one swap at arrival. Fee 0.0006 USDC (2 bps), not charged.
