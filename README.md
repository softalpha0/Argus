# Argus

**The execution layer for AI trading agents. Your agent decides; Argus executes.**

Argus turns every order an agent sends into a maker order on Strike's live L3 order book: it reads the queue order by order to decide where to wait, moves when outbid but never past the agent's limit, and finishes at the deadline if it must. Every run ends with a verifiable receipt, and every order carries Strike's Builder Code.

- **Live app:** https://tradeargusio.xyz (public beta on Strike testnet)
- **For developers:** https://tradeargusio.xyz/#/developers (API keys, quickstart, API reference)
- **Docs:** in the app under **Docs**, or [the source](web/src/pages/Docs.tsx)
- **New at ETHGlobal Agentic Markets:** a Uniswap venue on Base Sepolia. See [Uniswap venue](#uniswap-venue-base-sepolia).

![Argus landing page](docs/screenshots/landing.png)

---

## Uniswap venue (Base Sepolia)

Built during ETHGlobal Agentic Markets (December 2026). Everything after the `pre-ethglobal` tag is event work: [compare `pre-ethglobal...main`](https://github.com/softalpha0/Argus/compare/pre-ethglobal...main).

### Before vs new

| Before (Strike Hackathon, tag `pre-ethglobal`, commit `08ac8ac`) | New at Agentic Markets |
|---|---|
| One venue: Strike Finance (Cardano perps, BTC-USD order book) | Second venue: **Uniswap on Base Sepolia**, Argus's first EVM venue |
| Maker orders on an L3 order book | **Sliced AMM execution**: an order split into N slices over a deadline, each re-quoted and price-guarded |
| `argus.receipt.v1` for Strike fills | Same schema for Uniswap runs: per-slice BaseScan links, average price, benchmark, bps, **SHA-256 of the canonical JSON** |
| `/v1/executions` for Strike | `/v1/executions` also takes `venue: "uniswap"` |

### How it works

```mermaid
flowchart LR
  A[Agent or API caller] -->|POST /v1/executions venue uniswap| J[Uniswap jobs<br/>one at a time, USD cap]
  J --> E[Sliced executor<br/>N slices over deadlineSec]
  E -->|quote| V{Uniswap venue}
  V -->|1st choice| API[Uniswap Trading API<br/>/quote /check_approval /swap]
  V -->|API cannot route| V3[Uniswap v3 contracts<br/>QuoterV2 + SwapRouter02]
  API --> B[(Base Sepolia)]
  V3 --> B
  E --> R[Receipt JSON + SHA-256]
```

1. **Benchmark.** At arrival, one quote for the full size: what a single swap would get.
2. **Limit.** The worst acceptable output is the benchmark minus `maxSlippageBps`, shared pro rata across slices.
3. **Slices.** The order is split into `slices` equal parts spread over `deadlineSec`. Before each slice Argus re-quotes. If the quote is below the slice's share of the limit, the slice is **skipped**, not traded.
4. **On-chain guard.** Each swap carries a minimum output (the tighter of the limit and the fresh quote minus 0.5%), so the swap reverts instead of filling at a worse price.
5. **Deadline.** At the deadline Argus stops. Slices not started stay unfilled; nothing is forced.
6. **Receipt.** Every slice's quote, fill and BaseScan link, the average price, the comparison with the benchmark in bps, and the Argus fee. The receipt is hashed (SHA-256 over JSON with sorted keys) so anyone can check it was not changed.

**Uniswap Trading API first, v3 contracts as fallback.** Argus calls the Trading API (`/check_approval`, `/quote`, `/swap`, Permit2, request rules from the Uniswap AI `swap-integration` skill). On Base Sepolia the API's V3 routing currently times out (`UpstreamTimeoutError`) while the same request routes on Base mainnet in about a second (see [evidence](evidence/spike.md)). When the API cannot route, Argus quotes every v3 fee tier with QuoterV2 (an `eth_call`, no transaction) and swaps the best pool through SwapRouter02. A bad API key is an error, never a silent fallback. Each receipt says which path filled each slice.

### Guarantees

| Guarantee | How |
|---|---|
| Never worse than your limit | Slices below the limit are skipped; every swap has an on-chain `amountOutMinimum` |
| No forced fill | At the deadline, remaining slices are left unfilled |
| Exact approvals | The router is approved for the order amount only, never unlimited |
| Fills measured, not assumed | Amounts come from the ERC-20 `Transfer` logs of each swap |
| Tamper-evident receipts | SHA-256 of the canonical JSON; `npm run verify:receipt` recomputes it |
| One job at a time | All jobs share one wallet, so they never race on the nonce |
| Capped | `UNISWAP_MAX_ORDER_USD` per order (default $10); WETH is valued by a live quote |

### Verified on-chain evidence

| What | Link |
|---|---|
| First swap (spike), 1 USDC -> WETH via v3 | [0x971df178…](https://sepolia.basescan.org/tx/0x971df1781c5ee55337a5fea84a2f30ec710d53b7b9814601c9b6fe7935bd191e) |
| Sliced run 1: 3 USDC, 3 slices over 90 s, all filled | [slice 1](https://sepolia.basescan.org/tx/0x65b51c7e2e5e77fc44ee546566f05ee5c507c4d18d40f04eaa46143f2dff1d02) · [slice 2](https://sepolia.basescan.org/tx/0x695d0588efd299242a67f3aba889300c1a98f308cbf0bc2386b2c850596dc057) · [slice 3](https://sepolia.basescan.org/tx/0x172f0c01df0f8b768d63176c1ac3377f0d6d50b7b5f08a6383ef6ddfe3e438ce) |
| Sliced run 2 with receipt `uni_62ca585712b45c66` | [slice 1](https://sepolia.basescan.org/tx/0xce3c8eb5cdd3778329cf9db24608c0deae632aef379c05b4b5f48654589adc63) · [slice 2](https://sepolia.basescan.org/tx/0xd735a42664e2869ac63a7f9c394e1146a839be0b586039b757cb90ac0f2875a8) · [slice 3](https://sepolia.basescan.org/tx/0x56a590f2187b9f180d89898b6abcd0c0adbb8b53d1ce383b4cde28d008c7148a) · [receipt JSON](evidence/receipts/uni_62ca585712b45c66.json) |
| Trading API probe: Base Sepolia times out, Base mainnet routes | [evidence/spike.md](evidence/spike.md) |

All runs: [evidence/uniswap-executions.md](evidence/uniswap-executions.md).

### Fee maths

Argus's fee is `ARGUS_FEE_BPS` (2) of the **filled** amount, in the input token:

```
fee = ceil(filled × 2 / 10,000), at least 1 base unit if anything filled
3 USDC filled:   3,000,000 × 2 / 10,000 = 600 base units = 0.0006 USDC
nothing filled:  0
```

The fee is calculated and shown in every receipt with `charged: false`: no payment rail is switched on for this venue yet.

### Try it

PowerShell, from the repo root, after filling `.env` (see `.env.example`):

```powershell
npm run spike:uniswap -w server -- --quote-only        # quote only, spends nothing
npm run exec:uniswap -w server -- 3 3 90 100           # 3 USDC -> WETH, 3 slices, 90 s, 1% limit
npm run verify:receipt -w server -- ../evidence/receipts/uni_62ca585712b45c66.json
```

Over the API (owner must be in `UNISWAP_API_OWNERS`):

```bash
curl -X POST https://tradeargusio.xyz/v1/executions \
  -H "Authorization: Bearer $ARGUS_KEY" -H "Content-Type: application/json" \
  -d '{"venue":"uniswap","tokenIn":"USDC","amountIn":"3","slices":3,"deadlineSec":90,"maxSlippageBps":100}'
# then GET /v1/executions/{id}, /v1/executions/{id}/events (SSE), /v1/executions/{id}/receipt
```

### Known limitations

- **Trading API routing on Base Sepolia times out** for V3 (reported in the Uniswap partner Discord with request IDs). Argus falls back to the v3 contracts until it recovers.
- **Thin testnet pools.** The best USDC/WETH pool holds about 155 USDC. Each slice moves its price and nobody trades in between, so slicing matched a single swap (0 bps) in both runs. The runs show the mechanics, not a saving.
- **One wallet.** For the demo the server signs Uniswap swaps with the Desk wallet (`DESK_PRIVATE_KEY`, or `UNISWAP_WALLET_KEY`). A production version would never hold an agent's key.
- **USDC/WETH only, Base Sepolia only.** UniswapX is mainnet-only, so it is out of scope on testnet.

### Build log (ETHGlobal Agentic Markets)

| When (Dec 2026) | What |
|---|---|
| Dec 4 | Tags `v-strike` and `pre-ethglobal` on `08ac8ac`. `.env.example` for Base Sepolia, Uniswap and the Desk |
| Dec 4 | Spike: Trading API flow. V3 quotes time out on Base Sepolia; probe shows mainnet routes. v3 fallback; first swap on BaseScan |
| Dec 4 | Uniswap venue: typed API client, v3 module, sliced executor, venue with fallback, receipts with SHA-256, `exec:uniswap`, `verify:receipt` |
| Dec 4 | Two sliced runs on Base Sepolia with BaseScan links and a hashed receipt |
| Dec 4 | Server jobs manager and `/v1/executions` with `venue: "uniswap"` |

**AI use.** Benjamin directed the work and ran every on-chain transaction from their own machine. Claude Code (Anthropic) wrote the code, tests and docs in this section step by step, checked transactions on-chain, and read the Uniswap docs and the Uniswap AI `swap-integration` skill for the API rules.

---

## What it does

| | |
|---|---|
| **Queue-aware maker engine** | Reads Strike's L3 book order by order, joins the best bid or improves it by one tick, reprices when outbid, never past your limit |
| **Always post-only** | Resting orders can never take liquidity by accident |
| **Deadline safety net** | Finishes the rest with a market order, or cancels. If the order book is offline at the deadline, cancels instead of trading on stale data |
| **Paper mode on the real queue** | A pretend order joins the back of the live line and fills only when real trades reach it. No wallet needed |
| **Execution report** | Every number, step by step, against a market order at the moment you started |
| **Fairness receipt** | Each live fill checked: best price, first in line, on the public tape by trade ID |
| **Wallets** | Phantom (Solana) and CIP-30 Cardano wallets (Lace, Eternl, Nami) through Strike Builder Connect |
| **Deposit and withdraw** | Fund Strike and withdraw to your own wallet from inside Argus |

| Trade | Live execution |
|---|---|
| ![Trade](docs/screenshots/trade.png) | ![Execution](docs/screenshots/execution.png) |
| **Report** | **Stats** |
| ![Report](docs/screenshots/report.png) | ![Stats](docs/screenshots/stats.png) |

---

## The math (example)

A $10,000 BTC buy at Strike's base tier, with Argus's 2 bps fee, filled fully as maker at the arrival price:

| Step | Market order | Through Argus |
|---|---|---|
| 1. Strike fee | 10,000 × 0.0005 = **$5.00 paid** | 10,000 × (−0.00005) = **$0.50 rebate** |
| 2. Argus fee | none | 10,000 × 0.0002 = **$2.00** |
| 3. Net fees | **$5.00** | 2.00 − 0.50 = **$1.50** |
| 4. You save | | 5.00 − 1.50 = **$3.50 (3.5 bps)** |

A market order also pays the spread and walks the book. Price can also move while a maker order waits, so every report compares against a market order **at the moment you started**, including price change, not just fees.

---

## How it uses Strike

| Strike feature | How Argus uses it |
|---|---|
| L3 websocket + snapshot | Rebuilds the BTC-USD book order by order (snapshot, buffered replay, strict sequence checks) for queue position and fill speed |
| Trade stream | Fill rates and fairness checks; L3 `trade_id` equals the tape's `t` |
| Builder Connect | One-signature onboarding with a trade-only API wallet, from Phantom or any CIP-30 Cardano wallet |
| Builder Codes (`X-Builder-Fee-Bps`) | Argus's 2 bps fee on every order; each report lists the orders as Strike reports them, with their Builder code and fee |
| Orders API | Post-only limit orders, atomic replace, cancel, market with `slippage` |
| User websocket | Real fills, fees, rebates and the maker flag |
| Builder deposit and withdraw | Strike-built deposit transactions and wallet-signed withdrawals to the user's own wallet |
| Exchange info | Tick size, step size, minimum size and notional |

---

## Run it yourself

Requires Node.js 20 or newer. Works on Windows, macOS and Linux.

```powershell
git clone https://github.com/softalpha0/Argus
cd Argus
npm install
copy .env.example .env      # macOS/Linux: cp .env.example .env
npm run dev                 # http://localhost:5173
```

Paper mode works with no extra setup. Live mode needs `BUILDER_CODE` and `ARGUS_MASTER_KEY` in `.env`.

| Script | What it does |
|---|---|
| `npm run dev` | Server and web app with hot reload |
| `npm test` | Unit tests (193, including the Uniswap venue) |
| `npm run build` | Builds server and web |
| `npm start` | Production build on one port (`http://localhost:8080`) |

### Settings (`.env`)

| Variable | Default | Meaning |
|---|---|---|
| `STRIKE_ENV` | `mainnet` | `mainnet` or `testnet` |
| `SYMBOL` | `BTC-USD` | Market |
| `PORT` | `8080` | Server port |
| `DATA_DIR` | `./data` | Executions, reports, encrypted keys (when `DATABASE_URL` is unset) |
| `DATABASE_URL` | none | Postgres connection string. When set, all data is kept in Postgres instead of files |
| `BUILDER_CODE` | none | Your builder code, exactly as Strike stores it (mainnet `argus`, testnet `Argus` for this project) |
| `BUILDER_MAX_FEE_BPS` | `10` | Max fee users approve when connecting |
| `ARGUS_FEE_BPS` | `2` | Fee charged per order |
| `ARGUS_MASTER_KEY` | none | 32-byte hex key that encrypts stored API wallet keys |
| `TAKER_FEE` / `MAKER_FEE` | read from Strike | Pin the fees for paper mode and the baseline; unset reads Strike's base tier at startup |

### Testing live mode for free on testnet

Strike's testnet takes Cardano Preprod test ADA. Get some from the [Cardano faucet](https://docs.cardano.org/cardano-testnets/tools/faucet), deposit it on testnet.strikefinance.org from a Cardano wallet on Preprod, register your builder code there, set `STRIKE_ENV=testnet`, and connect that wallet in Argus. The testnet book is thin and its minimum order is $100, so orders mostly rest unfilled, but each one still shows your builder code and fee on Strike.

### Deploy to Render

`render.yaml` defines one web service on Render's free plan, running against Strike testnet.

1. Push this repo to GitHub.
2. In Render, choose **New → Blueprint** and pick the repo.
3. Set `BUILDER_CODE` and `ARGUS_MASTER_KEY` when prompted. Generate the key with `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`.
4. Deploy. The app is served at the Render URL; `/healthz` returns `{"ok":true}`.

The free plan sleeps after 15 minutes without visitors (the first visit after that takes about 30 seconds) and has no disk, so run history, connected wallets and API keys reset on each restart unless you set `DATABASE_URL`. Open the site before a demo to wake it. To keep data, create a Render Postgres database and set `DATABASE_URL` on the service to its internal connection string; for an always-on server, also set `plan: starter`.

---

## API

| Endpoint | Does |
|---|---|
| `GET /api/market` | Book with every order in queue order, spread, fill rates |
| `POST /api/connect/start`, `/finish`, `/logout` | Builder Connect sign-in |
| `GET /api/me` | Connected wallet, account and balance |
| `POST /api/executions` | Starts a paper or live execution |
| `GET /api/executions`, `/api/executions/:id` | Running and recent runs; live state, queue position, fills |
| `POST /api/executions/:id/cancel` | Stops and cancels |
| `GET /api/reports/:id` | Full report with every step of the math |
| `GET /api/stats` | Totals across all executions |
| `POST /api/funds/deposit/quote`, `/build`, `/confirm` | Deposits through Strike's Builder API |
| `POST /api/funds/withdraw/quote`, `/confirm` | Withdrawals to the connected wallet |
| `WS /live` | Live market, execution, fill and report updates |
| `GET /api/keys`, `POST /api/keys`, `DELETE /api/keys/:id` | List, create and revoke API keys (signed-in session only) |

### Using Argus from a program or an AI agent (v1 API)

The `/v1` API is the stable interface for programs and agents. Sign in on the site, then create an API key; the full key is shown once and Argus stores only its hash.

```bash
# While signed in (browser session cookie):
curl -X POST https://tradeargusio.xyz/api/keys -H 'content-type: application/json' \
  -b 'argus_session_testnet=...' -d '{"name":"my bot","maxOrderUsd":500,"dailyUsd":2000}'
# -> {"key":"argus_3f9c1a2b7d4e_...","apiKey":{...}}
```

Then try [`examples/quickstart.mjs`](examples/quickstart.mjs), which starts an execution, follows it live and prints the receipt (Node 18+, no dependencies). It uses https://tradeargusio.xyz unless you set `ARGUS_URL` to your own deployment:

```bash
ARGUS_KEY=argus_... node examples/quickstart.mjs --side buy --size 0.002 --deadline 120
```

| Endpoint | Does |
|---|---|
| `POST /v1/executions` | Starts an execution. Body: `mode` (`paper`/`live`), `side`, `size`, `deadlineSec`, `maxSlippageBps`, `preset`, `fallback`, optional `clientRef` (your own reference) |
| `GET /v1/executions` | Your executions, newest first (`?limit=` up to 100) |
| `GET /v1/executions/:id` | State, filled size, working order and its place in line, time left |
| `POST /v1/executions/:id/cancel` | Stops it; safe to repeat |
| `GET /v1/executions/:id/events` | Server-Sent Events: `execution` snapshots while it runs, `fill` per fill, then the final `execution` and the `receipt`, then the stream closes |
| `GET /v1/executions/:id/receipt` | Receipt once finished (`409 not_ready` before) |

- **Retries:** send an `Idempotency-Key` header on `POST /v1/executions`. A retry with the same key and body returns the execution already started (`200`, `Idempotent-Replayed: true`) instead of placing a second order. The same key with a different body gets `409 idempotency_key_reused`. Keys are kept for 24 hours; failed requests are not kept, so they can be retried.
- **Errors** are `{"error":{"type":"...","message":"..."}}` with `type` one of `invalid_request`, `unauthorized`, `forbidden`, `limit_exceeded`, `not_found`, `conflict`, `idempotency_key_reused`, `not_ready`, `unavailable`, `server_error`.
- **Receipt** (`schema: "argus.receipt.v1"`): requested parameters, `outcome` (`filled`, `partially_filled`, `not_filled`), timing, arrival mid and limit, result (filled size, average price, maker share), costs (price versus arrival, venue fees, builder fee, total), the benchmark (a market order for the filled size at arrival, with the taker fee) and the saving in USD and bps, every fill with its liquidity, fees and fairness checks, and the venue's own order records for live runs. Amounts are decimal strings in USD.
- **Keys and limits:** a key acts for the wallet that created it and can only start, follow and stop executions; it can't deposit, withdraw, or create or change keys. Each key has a per-order limit (`maxOrderUsd`, default $500) and a daily limit (`dailyUsd`, default $2,000) on live orders, measured at the mid when the order starts. Revoking a key stops every running execution it started. A wrong or revoked key gets `401`.

### AI agents over MCP

Argus is also an MCP server, so Claude and other MCP-capable agents can trade from plain-language instructions. Tools: `argus_market`, `argus_quote`, `argus_execute` (paper by default; can wait up to 120 s and return the receipt), `argus_status`, `argus_receipt`, `argus_cancel`, `argus_list`. Every call runs as your API key, with its limits.

```bash
# Remote (Streamable HTTP, stateless)
claude mcp add --transport http argus https://tradeargusio.xyz/mcp \
  --header "Authorization: Bearer $ARGUS_KEY"

# Local (stdio), after npm run build
ARGUS_KEY=argus_... ARGUS_URL=https://tradeargusio.xyz node server/dist/mcp/stdio.js
```

### Webhooks

Add an HTTPS endpoint on the Developers page (signed in; up to 5 per wallet). When an execution ends, Argus POSTs `{"id":"evt_...","type":"execution.finished","createdAt":...,"data":{"execution":{...},"receipt":{...}}}` with these headers:

- `Argus-Signature: t=<unix seconds>,v1=<hex>`: HMAC-SHA256 of `"<t>.<raw body>"` using the endpoint's `whsec_...` secret (shown once, stored encrypted).
- `Argus-Event-Id`: use it to ignore repeats.

Non-2xx responses and timeouts (5 s) are retried after 10 s, 1 min and 5 min. Redirects aren't followed, and endpoints that resolve to private networks are refused, both when the endpoint is added and at each send.

---

## Security

- Argus's key for your account can trade but can't withdraw. Withdrawals always need your own wallet's signature and Strike sends them only to the wallet you connected.
- Stored keys are encrypted with AES-256-GCM, with the wallet address bound in.
- Sessions are httpOnly, SameSite=Lax cookies; only token hashes are stored. Mainnet and testnet sign-ins are separate.
- API keys are stored as SHA-256 hashes and checked in constant time. Keys are limited per order and per day, and can be revoked at any time.
- Every order is post-only unless the deadline fallback runs. At most 2 order actions per second per user.
- You can stop any execution at any time, and revoke Argus's key in Strike's app.

---

## Limits

- **BTC-USD only for now.** Strike's L3 feed currently covers one market.
- **Maker orders aren't guaranteed to fill.** When few takers trade, an order can wait the whole time and finish with the fallback. Reports show it.
- **Waiting has a cost.** Price can move while your order rests.
- L3 order IDs are public IDs. Argus links your order to its L3 entry by side, price, size and timing.

---

## What's next

1. Ethereum wallets through Builder Connect.
2. More markets as Strike enables L3 for them.
3. **Maker Vault:** a Strike vault, run by Argus, that keeps maker orders on the book and shares the rebates and spread with depositors.
4. Strike mainnet for the execution API, and more venues behind the same API.

---

## Notes on Strike's behavior

Things observed against the live API while building, beyond what the docs say:

- L3 snapshot price strings aren't normalized: the same book can contain `"82630.0"` and `"82621"`. Argus keys every level by `new Decimal(p).toString()`.
- `GET /price/v2/exchangeInfo` lists several symbols (e.g. `XAU-USD`), but L3 covers BTC-USD only.
- BTC-USD rules (Oct 21, 2026): tick `1`, step and min size `0.00001` BTC, minimum order value `$10`, market orders capped at `120` BTC. A $10 order is enough, so no leverage is needed for a demo.
- The L3 feed is busy (roughly 150 updates per second, mostly quotes being placed and pulled), but actual trades are sparse: often under one per minute. Maker orders can take a while to fill, which is why the deadline fallback matters.
- Measured on Oct 21, 2026 (around 04:00–04:25 UTC): 4 trades in one 10-minute window and **0** in another. Ten paper executions over the same period got no maker fills, and eight finished with the deadline market order. When taker flow is this thin, a maker order mostly waits and then pays the taker fee anyway. Reports show this as it is.
- L3 `trade_id` is the same number as the trade stream's `t`, so fills can be matched to the public tape by ID, not just by price and size.
- A `post_only` order that would cross is cancelled rather than filled (Strike docs, Order Types).
- From Strike's builder reference: `POST /v2/order/replace` ignores `X-Builder-Fee-Bps`, so a replaced order carries no builder fee. Argus reprices with cancel then place.
- Each fill on the user stream carries `builder_fee`, charged separately from the commission and rounded down to the cent. Live reports use it.
- Testnet charges no maker commission (and pays no rebate), but does charge the 0.05% taker fee.
- Strike rejects request timestamps from the future; Argus corrects for a fast local clock using `GET /v2/time`.

### Checking the L3 sync yourself

```powershell
cd server
npx tsx scripts/soak.ts 10
```

Two more scripts exercise paper mode on the live book:

```powershell
npx tsx scripts/paper-live.ts 10        # rests a paper bid and ask, logs queue position and fills
npx tsx scripts/paper-runs.ts           # 10 paper executions with mixed settings, prints each report
```

`soak.ts` keeps the book in sync for 10 minutes. Every minute it rebuilds a second copy from a fresh snapshot plus the recorded updates, and checks both copies match order by order. It also counts how many tape trades match an L3 `trade_id`.

---

## Built with

Node.js, TypeScript, Fastify, React, Vite, Tailwind CSS, decimal.js, @noble/ed25519, Phantom and CIP-30 wallet APIs. Data and trading through Strike Finance's API.

Uniswap venue: viem, the Uniswap Trading API, Uniswap v3 (QuoterV2, SwapRouter02), Permit2, Base Sepolia.
