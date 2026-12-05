# Argus

**The execution layer for AI trading agents. Your agent decides; Argus executes.**

[![CI](https://github.com/softalpha0/Argus/actions/workflows/ci.yml/badge.svg)](https://github.com/softalpha0/Argus/actions/workflows/ci.yml)

An AI agent can decide what to trade. Doing the trade safely is the hard part: one big swap overpays on thin liquidity, a model can get a size wrong, and afterwards nobody can check what happened. Argus sits between the agent and the market. **Argus Desk**, an AI treasury agent built on Claude, proposes trades; plain-code guardrails check every proposal; Argus runs the allowed ones as sliced, price-guarded swaps on **Uniswap (Base Sepolia)**; and every decision and every execution is hashed so anyone can recheck it. The Desk **pays Argus per fill with x402 `upto`**: it signs a fee ceiling before the run and Argus settles only the part that filled. After each paid trade the Desk **rates Argus on ERC-8004** (Argus is agent #11066), and the rating points at the hashed receipt of that trade.

- **Demo video:** link added at submission
- **Live Desk feed:** https://argus-desk.onrender.com/#/desk (built from `main`, one cycle every 10 minutes; free plan, so the first load can take a minute and the loop pauses while nobody visits)
- **Strike app:** https://tradeargusio.xyz (public beta)
- **Evidence:** [evidence/desk.md](evidence/desk.md) (4 Desk runs by hand, then 13 cycles of the live loop) · [evidence/uniswap-executions.md](evidence/uniswap-executions.md) · [evidence/x402/](evidence/x402) (first paid fee) · [evidence/erc8004/](evidence/erc8004) (first rating, with its receipt and feedback file)
- **Argus on ERC-8004:** agent [#11066](https://sepolia.basescan.org/nft/0x8004A818BFB912233c491871b3d84c89A494BD9e/11066) on Base Sepolia · [registration file](https://argus-desk.onrender.com/agent/registration.json)
- **Built at ETHGlobal Agentic Markets (Dec 2026).** Everything after the `pre-ethglobal` tag is event work: [compare `pre-ethglobal...main`](https://github.com/softalpha0/Argus/compare/pre-ethglobal...main)

## Contents

1. [The problem](#the-problem)
2. [What it does](#what-it-does)
3. [Try it](#try-it)
4. [How it works](#how-it-works)
5. [Guarantees](#guarantees)
6. [Verified on-chain evidence](#verified-on-chain-evidence)
7. [Fee and cost maths](#fee-and-cost-maths)
8. [Strike venue (built before this event)](#strike-venue-built-before-this-event)
9. [Run it yourself](#run-it-yourself)
10. [API](#api)
11. [Testing](#testing)
12. [Project layout](#project-layout)
13. [Known limitations](#known-limitations)
14. [What's next](#whats-next)
15. [Build log](#build-log)
16. [Tech stack and credits](#tech-stack-and-credits)

---

## The problem

1. **Agents are bad at execution.** An agent that swaps its whole order at once pays for its own price impact, and on a thin pool that can be a lot.
2. **Models make mistakes.** A language model can propose the wrong size, the wrong token or a trade it has no budget for. "The prompt said not to" is not a control.
3. **Nobody can check afterwards.** Logs can be edited. If an agent trades with real money, the owner needs a record that shows what the agent saw, what it asked for, what was allowed and what filled.

## What it does

| Part | What it does |
|---|---|
| **Argus Desk** | An AI treasury agent for one wallet. Each cycle it reads the wallet (USDC and WETH) and a live WETH price, asks Claude for a trade or a wait, runs 11 guardrails in plain code, and starts an Argus execution only if they all pass. Trades above a set size wait for a person |
| **Hashed decision log** | Every Desk cycle is saved as `argus.desk.decision.v1`: the facts, Claude's proposal and reason, every guardrail check, what the Desk did, and the receipt hash of the trade. SHA-256 over canonical JSON |
| **Uniswap venue (Base Sepolia)** | Splits an order into slices over a deadline, re-quotes before each slice, skips slices priced past the limit, and puts an on-chain minimum output on every swap. Uniswap Trading API first, v3 contracts as fallback |
| **Receipts** | `argus.receipt.v1` for every run: each slice's quote, fill and BaseScan link, average price, comparison with one swap at arrival, fee, SHA-256 |
| **x402 `upto` fees** | `POST /x402/execute` answers 402 with a fee ceiling (2 bps of the order). The buyer signs it; after the run Argus settles only the share that filled, through the x402 facilitator. The payment goes into the receipt before it is hashed |
| **ERC-8004 rating** | Argus is registered as an ERC-8004 agent. After each paid trade the Desk calls `giveFeedback` with the fill rate, and the feedback file links the payment and the receipt hash |
| **Desk feed** | A public page (`/#/desk`) that shows each decision as it happens: facts, Claude's reason, guardrail checks, slices with BaseScan links, the x402 fee, the ERC-8004 rating, the hashes |
| **One API** | `POST /v1/executions` takes `venue: "uniswap"`; agents can also use the MCP server |
| **Strike venue** | The original venue: maker orders on Strike's L3 order book. See [Strike venue](#strike-venue-built-before-this-event) |

![Argus Desk feed](docs/screenshots/desk.png)

## Try it

PowerShell, from the repo root, after `npm install` and filling `.env` from `.env.example` (Base Sepolia RPC, token and router addresses, a **new** Desk wallet with test USDC, and `LLM_API_KEY`):

```powershell
npm run desk:propose -w server -- 33 0.0026 4089 # ask Claude about a made-up wallet; sends nothing
npm run desk:once -w server                      # one real Desk cycle; asks y/N before any transaction
npm run verify:desk -w server -- ../evidence/desk
npm run dev                                      # then open http://localhost:5173/#/desk
```

`verify:desk` needs no keys: it recomputes the hashes of the four saved runs and checks that each decision points at its receipt.

The fee and the rating, from the transaction hash alone (reads the event, fetches the feedback file and the receipt, checks both hashes, reads the registry back):

```powershell
npm run verify:feedback -w server -- 0x49ba06dd15916a7d855b70d2830b01b12f6a17e121eebe985d5f10e395bdbb28
```

The Uniswap venue on its own:

```powershell
npm run spike:uniswap -w server -- --quote-only        # quote only, spends nothing
npm run exec:uniswap -w server -- 3 3 90 100           # 3 USDC -> WETH, 3 slices, 90 s, 1% limit
npm run verify:receipt -w server -- ../evidence/receipts/uni_62ca585712b45c66.json
```

---

## How it works

### Architecture

```mermaid
flowchart LR
  subgraph Desk[Argus Desk]
    F[Facts<br/>balances + WETH price] --> L[Claude<br/>proposes trade or wait]
    L --> G[11 guardrails<br/>plain code]
  end
  G -->|allow| J[Uniswap jobs<br/>one at a time]
  A[Agent or API caller] -->|POST /v1/executions| J
  J --> E[Sliced executor]
  E --> V{Uniswap venue}
  V -->|1st choice| API[Uniswap Trading API]
  V -->|API cannot route| V3[v3 QuoterV2 + SwapRouter02]
  API --> B[(Base Sepolia)]
  V3 --> B
  E --> R[Receipt + SHA-256]
  G --> D[Decision log + SHA-256]
  R --> D
  D --> W[Desk feed /#/desk]
```

### One Desk cycle

```mermaid
sequenceDiagram
  participant D as Desk
  participant C as Base Sepolia
  participant M as Claude
  participant G as Guardrails
  participant X as Uniswap executor
  D->>C: balanceOf USDC, WETH; v3 quote for WETH price
  D->>M: fact sheet + limits (structured output, 30 s timeout)
  M-->>D: {action, tokenIn, amountIn, slices, deadlineSec, maxSlippageBps, reason}
  alt wait, or Claude failed
    D->>D: log decision (wait)
  else trade
    D->>G: proposal + context
    G-->>D: allow / blocked / needs approval
    opt allow
      D->>X: start execution (source "desk")
      X->>C: sliced swaps
      X-->>D: receipt hash (added to the decision)
    end
    D->>D: log decision with every check
  end
```

1. **Facts.** Wallet balances from the token contracts, and the WETH price from a v3 quote (0.001 WETH × 1000).
2. **Claude proposes.** The model gets a short fact sheet (balances, USD values, WETH share, target, spent today, limits) and must answer in a fixed JSON schema. Invalid JSON, a refusal, an API error or no answer within 30 seconds all become a **wait**. The model never touches a key or a transaction.
3. **Guardrails decide.** Plain TypeScript, no model involved. See the table below.
4. **Act.** Allowed trades start a normal Argus execution. The CLI asks y/N first; the server loop runs only with `DESK_ENABLED=true`.
5. **Log.** The decision is hashed when it is made. When the execution ends, its outcome and receipt hash are attached. The outcome is kept outside the decision hash, so the hash proves what was decided before anyone knew the result.

### The guardrails

Checked in this order on every trade proposal. A failure in checks 1–10 blocks the trade; check 11 runs only if the others pass.

| # | Check | Passes when |
|---|---|---|
| 1 | pair | USDC → WETH or WETH → USDC |
| 2 | balance | the wallet holds the amount |
| 3 | max trade size | trade USD ≤ `DESK_MAX_TRADE_USD` ($10) |
| 4 | daily budget | spent in the last 24 hours + trade ≤ `DESK_DAILY_USD` ($50) |
| 5 | slippage limit | proposed slippage ≤ `DESK_MAX_SLIPPAGE_BPS` (100) |
| 6 | plan | 1–20 slices, 10–3600 s |
| 7 | drift | WETH share is more than `DESK_DRIFT_PCT` (5) points from `DESK_TARGET_SPLIT` (50%), and the trade goes the right way |
| 8 | no overshoot | after the trade the WETH share is closer to the target than before |
| 9 | one job at a time | no execution is running |
| 10 | cooldown | at least `DESK_COOLDOWN_SEC` since the last trade |
| 11 | approval | trade USD ≤ `DESK_APPROVAL_ABOVE_USD` ($8); above that the result is **needs approval** and nothing is sent |

### Checks in the executor

The Desk's guardrails decide whether to trade. The executor does not trust that: it runs its own checks before anything is signed, so a bug in the Desk (or a bad API response) still cannot get past them. Everything is deny by default.

| Check | What happens |
|---|---|
| Decision age | An order carries the time its decision was made. Older than `MAX_DECISION_AGE_SEC` (60 s) and the executor refuses it; the Desk logs it as **expired**. Checked again after the arrival quote |
| Rolling 24h cap | The executor adds up every order started in the last 24 hours and refuses one that would pass `UNISWAP_DAILY_USD` ($50). This is separate from the Desk's own budget |
| Allowed contracts | A transaction may only go to the order's token (and only `approve`), the v3 router or the Universal Router. Anything else is refused. No ETH value, our wallet only, this chain only |
| Approvals | Only to a known spender (v3 router, Permit2, Universal Router), and never more than the order amount |
| Permit2 messages | Signed only if the verifying contract is Permit2 on this chain, the token is the order's token, the spender is the Universal Router, the amount is at most the order, the signature expires within 1 hour and the allowance within 30 days |
| Simulation | Every transaction is run first with `eth_call`. If it would revert, it is not sent |
| Kill switch | After `DESK_KILL_AFTER` (3) failed executions in a row the Desk halts. The halt is saved, survives restarts, shows on the feed, and only a person clears it with `npm run desk:reset -w server` |

If a Trading API transaction fails these checks, that slice runs on the v3 contracts instead. The Permit2 and Universal Router addresses come from `.env` (copied from Uniswap's docs), never from the API response. The API path stays off until both are set.

### Sliced Uniswap execution

1. **Benchmark.** At arrival, one quote for the full size: what a single swap would get.
2. **Limit.** The worst acceptable output is the benchmark minus `maxSlippageBps`, shared pro rata across slices.
3. **Slices.** The order is split into equal slices spread over `deadlineSec`. Before each slice Argus re-quotes. If the quote is below the slice's share of the limit, the slice is **skipped**, not traded.
4. **On-chain guard.** Each swap carries a minimum output (the tighter of the limit and the fresh quote minus 0.5%), so the swap reverts instead of filling at a worse price.
5. **Deadline.** At the deadline Argus stops. Slices not started stay unfilled; nothing is forced.
6. **Receipt.** Every slice's quote, fill and BaseScan link, the average price, the comparison with the benchmark in bps, and the Argus fee, hashed.

```mermaid
stateDiagram-v2
  [*] --> not_started
  not_started --> quoted: slice time reached
  not_started --> [*]: deadline or cancel (left unfilled)
  quoted --> skipped_price: quote below the slice limit
  quoted --> filled: swap with on-chain minimum output
  quoted --> failed: quote or swap error
  skipped_price --> [*]
  filled --> [*]
  failed --> [*]
```

**Uniswap Trading API first, v3 contracts as fallback.** Argus calls the Trading API (`/check_approval`, `/quote`, `/swap`, Permit2, request rules from the Uniswap AI `swap-integration` skill). On Base Sepolia the API's V3 routing currently times out (`UpstreamTimeoutError`) while the same request routes on Base mainnet in about a second (see [evidence](evidence/spike.md)). When the API cannot route, Argus quotes every v3 fee tier with QuoterV2 (an `eth_call`, no transaction) and swaps the best pool through SwapRouter02. A bad API key is an error, never a silent fallback. Each receipt says which path filled each slice.

### x402 `upto`: pay for what filled

```mermaid
sequenceDiagram
  participant D as Desk (buyer)
  participant A as Argus /x402/execute
  participant F as x402 facilitator
  participant U as Uniswap executor
  D->>A: POST order (no payment)
  A-->>D: 402 PAYMENT-REQUIRED: upto, USDC, ceiling, payTo, window
  D->>D: check terms (payTo, asset, ceiling ≤ X402_MAX_FEE_USDC)
  D->>A: POST order + PAYMENT-SIGNATURE (Permit2 upto)
  A->>F: verify
  A->>U: start the sliced execution
  U-->>A: filled amount
  A->>F: settle ceiling × filled ÷ order, rounded up
  F-->>A: settlement tx
  A->>A: put the payment in the receipt, then hash it
```

1. **Ceiling.** `ceil(order USD × ARGUS_FEE_BPS ÷ 10,000 × 10^6)` in USDC base units. For a 3.97 USDC order at 2 bps: 794.
2. **Check before signing.** The Desk signs only if the terms name the expected `payTo`, USDC on Base Sepolia, the `upto` scheme and a ceiling under `X402_MAX_FEE_USDC`.
3. **Verify, then run.** Argus verifies the signature with the facilitator before anything trades. A payer not in `X402_ALLOWED_PAYERS` (default: the Desk wallet only) is refused, because an execution trades this server's own wallet.
4. **Settle what filled.** After the run Argus settles `ceil(ceiling × filled ÷ order)`. Nothing filled, nothing settled. A failed settlement is written into the receipt; the trade result stays.
5. **In the receipt.** The receipt's `payment` field (ceiling, settled amount, settlement tx) is added before the SHA-256, so the fee is covered by the same hash as the fills.

The Desk pays over HTTP to its own server (`X402_DESK_PAYS=true`), so it goes through the same 402 flow as any other buyer.

### ERC-8004: a rating tied to a receipt

1. **Identity.** `npm run erc8004:register -w server` calls `register(agentURI)` on the Identity Registry from the Argus owner wallet. The agentURI is `/agent/registration.json` (type `registration-v1`, lists the x402 endpoint). The script refuses if the owner is the Desk wallet, because the registry blocks self-feedback.
2. **Feedback file.** After a paid trade the Desk writes a file with the agent, the score, `proofOfPayment` (the x402 settlement tx) and `argus.receipt` (id, SHA-256, public URL). It is served byte for byte at `/agent/feedback/<execution>.json`.
3. **On-chain.** The Desk wallet calls `giveFeedback(agentId, value, 2, "fillRate", "x402-upto", endpoint, feedbackURI, keccak256(file))` on the Reputation Registry. The score is the filled share with 2 decimals (100.00% = 10000).
4. **Once per trade.** Each execution is rated once. A failed transaction is logged in the decision outcome; it never stops the Desk.
5. **Check it.** `verify:feedback` starts from the transaction hash and checks the event, the file hash, the receipt hash, and `readFeedback` on the registry.

---

## Guarantees

| Guarantee | How |
|---|---|
| The model cannot move money on its own | Claude only returns JSON. Keys, sizes and sending live in code; 11 checks run after the model, and the executor checks again |
| Only expected contracts | Deny by default: the token (approve only), the v3 router or the Universal Router. Permit2 messages are checked field by field before signing |
| No transaction that would revert | Each one is simulated with `eth_call` first |
| No stale decisions | The executor refuses a decision older than 60 s |
| Stops after repeated failures | 3 failed executions in a row halt the Desk until a person resets it |
| Big trades wait for a person | Above `DESK_APPROVAL_ABOVE_USD` the verdict is **needs approval** and nothing is sent |
| A broken model answer means no trade | Invalid JSON, wrong shape, refusal, API error or timeout → wait |
| Never worse than your limit | Slices below the limit are skipped; every swap has an on-chain `amountOutMinimum` |
| No forced fill | At the deadline, remaining slices are left unfilled |
| Exact approvals | The router is approved for the order amount only, never unlimited |
| Fills measured, not assumed | Amounts come from the ERC-20 `Transfer` logs of each swap |
| Tamper-evident records | Decisions and receipts are SHA-256 over canonical JSON; `verify:desk` and `verify:receipt` recompute them |
| One job at a time | All jobs share one wallet, so they never race on the nonce |
| Fee only on what filled | x402 `upto`: the buyer signs a ceiling; Argus settles `ceiling × filled ÷ order`, nothing if nothing filled |
| No trade without a valid payment | When the Desk pays with x402, the signature is verified with the facilitator before the execution starts |
| The buyer checks before signing | The Desk signs only for the expected payee, USDC on Base Sepolia, `upto`, and a ceiling under `X402_MAX_FEE_USDC` |
| Fee and rating are checkable | The fee is inside the receipt hash; the ERC-8004 feedback hash is the keccak256 of a file that names the receipt hash and the payment tx |
| Capped | Per-trade and rolling 24h USD limits in the Desk, and again in the executor (`UNISWAP_MAX_ORDER_USD` $10 per order, `UNISWAP_DAILY_USD` $50 per 24h) |

## Verified on-chain evidence

All transactions below were checked on-chain: status success, sent from the Desk wallet `0xf76BA6280aAda755b3Be5e3d50ff8FE6e17E3BF5`.

**Argus Desk, 4 real cycles on Dec 4** ([full write-up](evidence/desk.md), files in [evidence/desk/](evidence/desk)):

| Decision | Claude proposed | Guardrails | Result |
|---|---|---|---|
| `dsk_8c2e8e2ab221e17a` | Trade 10 USDC → WETH | needs approval ($10 > $8) | nothing sent |
| `dsk_2f42aec08d5ad77d` | Trade 8 USDC → WETH | allow (11/11) | 5.333332 USDC → 0.001830906 WETH ([slice 1](https://sepolia.basescan.org/tx/0x072f826e227fd260a177e230d3dc2eca273ebd2022d3269b428e3a1bc9f6e499) · [slice 2](https://sepolia.basescan.org/tx/0x835986fd655262ea8393b12edc784acf49edfd2bd8d245716fa1e6409c417f1a); slice 3 skipped by the price limit) |
| `dsk_0434b984eb5ed768` | Trade 4.65 USDC → WETH | allow (11/11) | 3.1 USDC → 0.001020481 WETH ([slice 1](https://sepolia.basescan.org/tx/0xc6b3ac28e7ca0b731f2262acb69fb840633f9cf4836816bc10878eb9a4cf370b) · [slice 2](https://sepolia.basescan.org/tx/0xb8107df0ce6c6ab16a4795daf27a3436483bc560949b3dfea12436678567ca1b); slice 3 skipped by the price limit) |
| `dsk_1d356bec5d03679f` | Wait (2.17 points off target) | not needed | nothing sent |

**Argus Desk, live loop on Render, 13 cycles with no person in the loop** ([write-up](evidence/desk.md#live-loop-on-render-dec-4-1333-1353-utc), files in [evidence/desk-live/](evidence/desk-live)). Target 60% WETH:

| Decision | Claude proposed | Guardrails | Result |
|---|---|---|---|
| `dsk_34139d2d10343ef1` | Trade 5.73 USDC → WETH (WETH 47.83% vs 60%) | allow (11/11) | 3.82 USDC → 0.001205013 WETH ([slice 1](https://sepolia.basescan.org/tx/0xc48cebbca2c6f3c38439a207e2f208b8f8aa6b551263ea1a4de8350815bb008f) · [slice 2](https://sepolia.basescan.org/tx/0x05580294730f3414f093a10af0833206e3dd215bf2404f686dcda1672f561dc2); slice 3 skipped by the price limit) |
| 12 more cycles | Wait (WETH 56.95%, 3.05 points off) | not needed | nothing sent |

**x402 fees and ERC-8004 rating, Dec 4–5** (files in [evidence/x402/](evidence/x402) and [evidence/erc8004/](evidence/erc8004)):

| What | Result | Transaction |
|---|---|---|
| One-time Permit2 approval for the Desk's fees | 1 USDC | [0xc88e6b91…](https://sepolia.basescan.org/tx/0xc88e6b91a73179f0d814f882ea88864ed981540a3461b09006f7f57150097ad8) |
| First paid trade `dsk_40e738dbe660250b` (partial fill, 2.646666 of 3.97 USDC) | fee signed up to 794, settled **530** (USDC base units) | [0x2c79618b…](https://sepolia.basescan.org/tx/0x2c79618b16cac6bc3b7868e5404661d2a01db226c2d0a35add23bb032bc11948) |
| Argus registered on ERC-8004 (owner `0x09Ea…1F70`, block 67628618) | agent **#11066** | [0x4c879c3c…](https://sepolia.basescan.org/tx/0x4c879c3ca751e19029194e083af766c21762a70708042841bcf233ad7ec89ad9) |
| Paid trade `dsk_e9c9f699400e2a82` (full fill, 3.67 USDC → 0.001001522 WETH) | fee 734 of 734 | [0x8dd7173f…](https://sepolia.basescan.org/tx/0x8dd7173fedfae30ccafe7e7470220d36f0d3cccd4d75ba5671d48005c19091a8) |
| Desk rates Argus for that trade | `fillRate` 100.00%, feedback #1, file keccak `0x34b87bcb…e948` → receipt `db64a166…8cf5` | [0x49ba06dd…](https://sepolia.basescan.org/tx/0x49ba06dd15916a7d855b70d2830b01b12f6a17e121eebe985d5f10e395bdbb28) |

`verify:feedback` on the last transaction passes all 6 checks. The fee and rating transactions are sent from the Desk wallet; the registration from the owner wallet.

**Uniswap venue** ([all runs](evidence/uniswap-executions.md)):

| What | Link |
|---|---|
| First swap (spike), 1 USDC → WETH via v3 | [0x971df178…](https://sepolia.basescan.org/tx/0x971df1781c5ee55337a5fea84a2f30ec710d53b7b9814601c9b6fe7935bd191e) |
| Sliced run 1: 3 USDC, 3 slices over 90 s, all filled | [slice 1](https://sepolia.basescan.org/tx/0x65b51c7e2e5e77fc44ee546566f05ee5c507c4d18d40f04eaa46143f2dff1d02) · [slice 2](https://sepolia.basescan.org/tx/0x695d0588efd299242a67f3aba889300c1a98f308cbf0bc2386b2c850596dc057) · [slice 3](https://sepolia.basescan.org/tx/0x172f0c01df0f8b768d63176c1ac3377f0d6d50b7b5f08a6383ef6ddfe3e438ce) |
| Sliced run 2 with receipt `uni_62ca585712b45c66` | [slice 1](https://sepolia.basescan.org/tx/0xce3c8eb5cdd3778329cf9db24608c0deae632aef379c05b4b5f48654589adc63) · [slice 2](https://sepolia.basescan.org/tx/0xd735a42664e2869ac63a7f9c394e1146a839be0b586039b757cb90ac0f2875a8) · [slice 3](https://sepolia.basescan.org/tx/0x56a590f2187b9f180d89898b6abcd0c0adbb8b53d1ce383b4cde28d008c7148a) · [receipt JSON](evidence/receipts/uni_62ca585712b45c66.json) |
| Trading API probe: Base Sepolia times out, Base mainnet routes | [evidence/spike.md](evidence/spike.md) |

## Fee and cost maths

**Argus fee.** `ARGUS_FEE_BPS` (2) of the **filled** amount, in the input token:

```
fee = ceil(filled × 2 / 10,000), at least 1 base unit if anything filled
3 USDC filled:   3,000,000 × 2 / 10,000 = 600 base units = 0.0006 USDC
nothing filled:  0
```

When the Desk pays with x402 (`X402_DESK_PAYS=true`) the fee is charged in USDC through the facilitator and the receipt shows `charged: true` plus the `payment` record. The ceiling is worked out from the order's USD value; the amount settled follows the fill:

```
order 3.97 USDC:  ceiling = ceil(3.97 × 2 / 10,000 × 1,000,000) = 794
filled 2.646666:  settled = ceil(794 × 2,646,666 / 3,970,000)   = 530   ($0.00053)
```

Runs started without x402 show the fee with `charged: false`.

**Claude per Desk decision.** About 900 input and 300 output tokens:

```
900 × $4 / 1,000,000   = $0.0036
300 × $20 / 1,000,000  = $0.0060
total                  ≈ $0.01 per decision
```

At one cycle every 90 seconds that is 40 cycles an hour, about $0.40 an hour while the loop runs.

**Reading "vs one swap at arrival".** Run `dsk_2f42aec08d5ad77d`, step by step:

1. Arrival quote for 8 USDC: 0.000338885 WETH per USDC. For the 5.333332 USDC that filled: 5.333332 × 0.000338885 = 0.001807385 WETH.
2. The two slices got 0.001830906 WETH.
3. (0.001830906 − 0.001807385) ÷ 0.001807385 = 0.0130 = **+130 bps**.

This flatters a partial fill: a single swap's average includes its last and most expensive part, which is the part Argus skipped. The fair reading is that the slices filled better than one large swap would have averaged, and Argus refused the last third rather than pay past the 1% limit.

---

## Strike venue (built before this event)

Argus started at the Strike Hackathon as an execution engine for Strike Finance (tag `pre-ethglobal`, commit `08ac8ac`). That venue still runs in the live app.

Argus turns every order an agent sends into a maker order on Strike's live L3 order book: it reads the queue order by order to decide where to wait, moves when outbid but never past the agent's limit, and finishes at the deadline if it must. Every run ends with a verifiable receipt, and every order carries Strike's Builder Code.

### What it does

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



### The math (example)

A $10,000 BTC buy at Strike's base tier, with Argus's 2 bps fee, filled fully as maker at the arrival price:

| Step | Market order | Through Argus |
|---|---|---|
| 1. Strike fee | 10,000 × 0.0005 = **$5.00 paid** | 10,000 × (−0.00005) = **$0.50 rebate** |
| 2. Argus fee | none | 10,000 × 0.0002 = **$2.00** |
| 3. Net fees | **$5.00** | 2.00 − 0.50 = **$1.50** |
| 4. You save | | 5.00 − 1.50 = **$3.50 (3.5 bps)** |

A market order also pays the spread and walks the book. Price can also move while a maker order waits, so every report compares against a market order **at the moment you started**, including price change, not just fees.


### How it uses Strike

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


### Security

- Argus's key for your account can trade but can't withdraw. Withdrawals always need your own wallet's signature and Strike sends them only to the wallet you connected.
- Stored keys are encrypted with AES-256-GCM, with the wallet address bound in.
- Sessions are httpOnly, SameSite=Lax cookies; only token hashes are stored. Mainnet and testnet sign-ins are separate.
- API keys are stored as SHA-256 hashes and checked in constant time. Keys are limited per order and per day, and can be revoked at any time.
- Every order is post-only unless the deadline fallback runs. At most 2 order actions per second per user.
- You can stop any execution at any time, and revoke Argus's key in Strike's app.


### Strike limits

- **BTC-USD only for now.** Strike's L3 feed currently covers one market.
- **Maker orders aren't guaranteed to fill.** When few takers trade, an order can wait the whole time and finish with the fallback. Reports show it.
- **Waiting has a cost.** Price can move while your order rests.
- L3 order IDs are public IDs. Argus links your order to its L3 entry by side, price, size and timing.


### Notes on Strike's behavior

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

#### Checking the L3 sync yourself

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
| `npm test` | Unit tests (293, including the Uniswap venue, the Desk, x402 and ERC-8004) |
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

#### Base Sepolia, Uniswap and Desk settings

Copy token and contract addresses from official docs only (USDC from Circle's docs, Uniswap v3 from developers.uniswap.org). Use a **new** wallet made for testing as the Desk wallet.

| Variable | Default | Meaning |
|---|---|---|
| `EVM_CHAIN_ID` / `EVM_RPC_URL` | `84532` / none | Base Sepolia chain and RPC |
| `USDC_ADDRESS` / `WETH_ADDRESS` | none | Token contracts |
| `UNISWAP_API_KEY` | none | Uniswap Trading API key (developers.uniswap.org) |
| `UNISWAP_V3_QUOTER` / `UNISWAP_V3_ROUTER` | none | QuoterV2 and SwapRouter02, used when the API cannot route |
| `UNISWAP_PERMIT2` / `UNISWAP_UNIVERSAL_ROUTER` | none | Needed for the Trading API path (copy from Uniswap's Base Sepolia deployments). Without them, v3 only |
| `UNISWAP_MAX_ORDER_USD` | `10` | Cap per Uniswap order |
| `UNISWAP_DAILY_USD` | `50` | Executor cap over any rolling 24 hours |
| `MAX_DECISION_AGE_SEC` | `60` | The executor refuses decisions older than this |
| `UNISWAP_API_OWNERS` | empty | Wallets allowed to start Uniswap runs over `/v1` (empty = Desk only) |
| `DESK_PRIVATE_KEY` | none | The Desk wallet's key |
| `DESK_ENABLED` | `false` | `true` starts the Desk loop with the server |
| `DESK_INTERVAL_SEC` | `90` | Seconds between cycles |
| `DESK_TARGET_SPLIT` / `DESK_DRIFT_PCT` | `0.5` / `5` | Target WETH share and the band around it, in points |
| `DESK_MAX_TRADE_USD` / `DESK_DAILY_USD` | `10` / `50` | Per-trade and rolling 24h limits |
| `DESK_KILL_AFTER` | `3` | Halt after this many failed executions in a row |
| `DESK_APPROVAL_ABOVE_USD` | `8` | Above this a trade needs a person |
| `DESK_MAX_SLIPPAGE_BPS` | `100` | Highest slippage the Desk may ask for |
| `DESK_COOLDOWN_SEC` | `DESK_INTERVAL_SEC` | Minimum time between two trades |
| `LLM_PROVIDER` / `LLM_MODEL` / `LLM_API_KEY` | `anthropic` / `claude-opus-5-5` / none | The Desk's model (Claude). Key from console.anthropic.com |

#### x402 and ERC-8004 settings

Copy the ERC-8004 registry addresses from the [erc-8004-contracts README](https://github.com/erc-8004/erc-8004-contracts) (Base Sepolia).

| Variable | Default | Meaning |
|---|---|---|
| `X402_PAY_TO` | none | Address that receives fees (the Argus owner wallet, not the Desk wallet). x402 is off while unset |
| `X402_FACILITATOR_URL` | `https://x402.org/facilitator` | Verifies and settles payments |
| `X402_ALLOWED_PAYERS` | Desk wallet | Who may buy executions |
| `X402_DESK_PAYS` | `false` | `true`: the Desk pays for each execution through `/x402/execute` |
| `X402_MAX_FEE_USDC` | `0.01` | The most the Desk signs for one execution |
| `X402_APPROVE_USDC` | `1` | One-time Permit2 approval for fees (`npm run x402:approve -w server`), max 5 |
| `ERC8004_IDENTITY_REGISTRY` / `ERC8004_REPUTATION_REGISTRY` | none | Registry contracts |
| `PUBLIC_URL` | `RENDER_EXTERNAL_URL` | Public base URL for the registration and feedback files |
| `ARGUS_OWNER_KEY` | none | Local only, for `erc8004:register`. Must not be the Desk wallet. Never on Render |
| `ERC8004_AGENT_ID` | none | Set after registering |
| `ERC8004_FEEDBACK` | `false` | `true`: the Desk rates Argus after each paid execution (one transaction each) |

### Testing live mode for free on testnet

Strike's testnet takes Cardano Preprod test ADA. Get some from the [Cardano faucet](https://docs.cardano.org/cardano-testnets/tools/faucet), deposit it on testnet.strikefinance.org from a Cardano wallet on Preprod, register your builder code there, set `STRIKE_ENV=testnet`, and connect that wallet in Argus. The testnet book is thin and its minimum order is $100, so orders mostly rest unfilled, but each one still shows your builder code and fee on Strike.

### Deploy to Render

`render.yaml` defines one web service on Render's free plan, running against Strike testnet.

1. Push this repo to GitHub.
2. In Render, choose **New → Blueprint** and pick the repo.
3. Set `BUILDER_CODE` and `ARGUS_MASTER_KEY` when prompted. Generate the key with `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`.
4. For the Desk, also set the Base Sepolia, Uniswap, `DESK_*` and `LLM_*` variables above (secrets in Render, never in Git). Leave `DESK_ENABLED=false` to show the feed without trading.
5. Deploy. The app is served at the Render URL; `/healthz` returns `{"ok":true}`.

The free plan sleeps after 15 minutes without visitors (the first visit after that takes about 30 seconds) and has no disk, so run history, connected wallets and API keys reset on each restart unless you set `DATABASE_URL`. Open the site before a demo to wake it. To keep data, create a Render Postgres database and set `DATABASE_URL` on the service to its internal connection string; for an always-on server, also set `plan: starter`.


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
| `GET /api/desk/feed?limit=` | Desk settings and recent decisions, each with its execution and receipt summary (public) |
| `GET /api/desk/decisions/:id` | One Desk decision and its full receipt |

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

#### Uniswap venue over the API

The owner must be listed in `UNISWAP_API_OWNERS`:

```bash
curl -X POST https://tradeargusio.xyz/v1/executions \
  -H "Authorization: Bearer $ARGUS_KEY" -H "Content-Type: application/json" \
  -d '{"venue":"uniswap","tokenIn":"USDC","amountIn":"3","slices":3,"deadlineSec":90,"maxSlippageBps":100}'
# then GET /v1/executions/{id}, /v1/executions/{id}/events (SSE), /v1/executions/{id}/receipt
```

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

## Testing

| What | Command | Result |
|---|---|---|
| Unit tests (37 files) | `npm test` | 293 passing |
| Types, server and web | `npm run typecheck` | clean |
| CI on every push to `main` | GitHub Actions: install, typecheck, test, build | badge at the top |
| Saved Desk runs | `npm run verify:desk -w server -- ../evidence/desk` | 4 of 4 match their hashes |
| Live loop run | `npm run verify:desk -w server -- ../evidence/desk-live` | 13 of 13 match their hashes |
| A saved receipt | `npm run verify:receipt -w server -- ../evidence/receipts/uni_62ca585712b45c66.json` | match |
| x402 and ERC-8004 runs | `npm run verify:desk -w server -- ../evidence/x402` and `../evidence/erc8004` | 1 of 1 each |
| The rating, from its tx hash | `npm run verify:feedback -w server -- 0x49ba06dd…` | 6 of 6 checks OK |

What the Desk tests cover, with a fake model, fake market and fake executor (no keys, no network):

1. **Guardrails** (18 tests): each check passing and failing, the order they run in, needs approval only after all else passes.
2. **Proposals** (16 tests): the fact sheet, the JSON schema (no nulls, which the API rejects with enums), and every failure turning into a wait: bad JSON, wrong shape, refusal, cut-off answer, API error, timeout.
3. **The loop** (16 tests): trade, wait, blocked, needs approval, operator says no, model failure, wallet read failure, cooldown, two cycles at once, a changed decision failing its hash, restart from saved decisions, the timer, an expired decision, and the kill switch (halts after 3 failures, survives a restart, a success resets the count, only a reset clears it).
4. **Feed** (2 tests): the endpoint with no Desk, and with a trade and a wait, links and hashes.

And the executor checks:

1. **Transaction and Permit2 rules** (6 tests): allowed contracts and approvals pass; unknown contracts, other calls on the token, unknown spenders, too-large approvals, ETH value, another chain or sender fail; every wrong Permit2 field fails.
2. **Venue** (8 new tests): every transaction is simulated, a reverting one is not sent, a bad API swap, approval or unlimited approval falls back to v3, a matching permit is signed, a permit for another spender is never signed, no API path without the addresses.
3. **Jobs** (2 new tests): the rolling 24h cap, and a decision older than 60 s is refused.

x402 and ERC-8004 (fake facilitator and fake registry, no network):

1. **x402** (22 tests): the ceiling and settle maths; the 402 answer; full, partial and empty fills settle 100%, the filled share, nothing; a failed settlement is recorded and the trade still finishes; an unknown payer, a rejected payment, a payment for another order and a garbled header are refused before anything starts; the Desk's terms check; the Desk paying for its own execution.
2. **ERC-8004** (10 tests): the registration file; the score; the feedback file hashed byte for byte and served unchanged; rated once only; a failed transaction recorded, not thrown; public receipts for Desk runs only; the Desk rates after a paid trade and not after an unpaid one, and the decision hash still verifies.

## Project layout

```
Argus/
├── server/                 Fastify API, engines, venues (TypeScript)
│   ├── src/
│   │   ├── desk/           Argus Desk: guardrails, Claude proposals, loop, hashed decision log
│   │   ├── uniswap/        Uniswap venue: Trading API client, v3 fallback, transaction policy, sliced executor, receipts, jobs
│   │   ├── x402/           x402 upto: 402 terms, verify and settle, the Desk's payer
│   │   ├── erc8004/        ERC-8004: registry ABIs, registration file, feedback file and giveFeedback
│   │   ├── api/            HTTP routes (incl. /v1/executions and /api/desk/feed)
│   │   ├── mcp/            MCP server for AI agents
│   │   ├── strike/ book/ engine/ exchange/ fairness/ report/   Strike venue
│   │   └── db/ store/ users/ webhooks/
│   ├── scripts/            desk-propose, desk-once, desk-reset, verify-desk, uniswap-spike, uniswap-exec, verify-receipt,
│   │                       x402-approve, erc8004-register, verify-feedback, soak
│   └── test/               293 unit tests (Vitest)
├── web/                    React + Vite + Tailwind app (Desk feed at /#/desk)
├── evidence/               Real runs: desk/, desk-live/, x402/, erc8004/ (decisions, receipts, feedback file), receipts/, write-ups
├── examples/               quickstart.mjs for the v1 API
├── docs/screenshots/
├── .github/workflows/      CI
├── .env.example            Every setting, no secrets
└── render.yaml             One-click Render deploy
```

## Known limitations

- **Thin testnet pools.** The best USDC/WETH pool holds about 155 USDC. Each slice moves its price and nobody trades in between, so in both Desk trades the third slice hit the price limit and was skipped. The guard worked; the orders ended as partial fills. Slicing shows its value on deeper or busier pools.
- **"vs one swap" flatters partial fills.** See [Fee and cost maths](#fee-and-cost-maths).
- **Trading API routing on Base Sepolia times out** for V3 (reported in the Uniswap partner Discord with request IDs). Argus falls back to the v3 contracts until it recovers.
- **No independent price check.** The Desk prices WETH from the same Uniswap pool it trades in. On testnet that pool's price is not a real market price, and there is not enough history for a TWAP, so a second source would not mean much. On mainnet the next step is to compare with a TWAP or an oracle before trading.
- **The Permit2 path is tested with unit tests only.** The Trading API times out on Base Sepolia (below), so every real trade so far went through the v3 contracts. The Permit2 checks run on fake API responses in the tests.
- **Approval is a rule, not a button yet.** A trade above the approval line is logged as **needs approval** and not sent. There is no approve button; a person would run it by hand.
- **The live loop runs on Render's free plan.** It sleeps after about 15 minutes with no visitors, so the loop pauses until someone opens the page. Decisions and the kill switch are kept in Postgres, so nothing is lost when it sleeps.
- **One wallet, server-held key.** For the demo the server signs with the Desk wallet. A production version would use a smart account or a signer the owner controls, never a raw key on a server.
- **USDC/WETH only, Base Sepolia only.** UniswapX is mainnet-only, so it is out of scope on testnet.
- **Only allowed payers can buy executions.** An execution trades the server's own wallet, so `/x402/execute` serves the Desk wallet (and any address in `X402_ALLOWED_PAYERS`) only. Selling execution to outside agents needs them to trade their own wallets.
- **The x402 fee rounds up** to the next USDC base unit, so a tiny fill pays at least 1 unit ($0.000001).
- **The ERC-8004 score is the fill rate only.** Price against the arrival quote is in the feedback file but not in the on-chain value.
- **Fee approval and the Trading API share Permit2.** A Trading API swap's Permit2 approval for USDC could replace the fee allowance. That path does not run on Base Sepolia today (the API times out); on mainnet the fee approval would need to be topped up after it.
- **Strike venue limits** are listed under [Strike limits](#strike-limits).

## What's next

1. An approve button on the Desk feed for trades above the approval line.
2. More pairs and Base mainnet for the Uniswap venue, with UniswapX where it routes.
3. The Desk as a template: other agents plug in their own model and keep the same guardrails, log and execution.
4. Ethereum wallets through Builder Connect, more Strike markets as L3 covers them, and the Strike Maker Vault.

## Build log

ETHGlobal Agentic Markets, December 2026. Earlier history is the Strike Hackathon build (tag `pre-ethglobal`).

| When (Dec 2026) | What |
|---|---|
| Dec 4 | Tags `v-strike` and `pre-ethglobal` on `08ac8ac`. `.env.example` for Base Sepolia, Uniswap and the Desk |
| Dec 4 | Spike: Trading API flow. V3 quotes time out on Base Sepolia; probe shows mainnet routes. v3 fallback; first swap on BaseScan |
| Dec 4 | Uniswap venue: typed API client, v3 module, sliced executor, venue with fallback, receipts with SHA-256, `exec:uniswap`, `verify:receipt` |
| Dec 4 | Two sliced runs on Base Sepolia with BaseScan links and a hashed receipt |
| Dec 4 | Server jobs manager and `/v1/executions` with `venue: "uniswap"` |
| Dec 4 | Desk guardrails (11 checks, 18 tests) |
| Dec 4 | Desk proposals with Claude: structured output, every failure becomes a wait; `desk:propose`. Fixed a schema the API rejected (nulls with enums) |
| Dec 4 | Desk loop and hashed decision log; `desk:once`. First real cycle: Claude asked for $10, the approval rule stopped it. Added the $8 line to Claude's fact sheet |
| Dec 4 | Two real Desk trades (partial fills, slice 3 skipped by the price limit) and a real wait |
| Dec 4 | Desk feed: `/api/desk/feed` and the `/#/desk` page |
| Dec 4 | `verify:desk`, evidence for 4 runs, all 6 transactions checked on-chain. CI |
| Dec 4 | Live Desk feed on Render (`argus-desk`, loop off) |
| Dec 4 | Live loop on Render for 20 minutes with the executor checks on: 13 cycles, 1 trade (partial, slice 3 skipped by the price limit), 12 waits. Then one cycle every 10 minutes, on its own Postgres database |
| Dec 4 | Guardrail review with Julio M Cruz. Added executor-side checks: decision expiry (60 s), allowed contracts and approvals, Permit2 message checks, `eth_call` simulation before every send, a rolling 24h cap, and a kill switch with `desk:reset`. The Desk budget moved from a UTC day to a rolling 24 hours |
| Dec 4 | x402 `upto`: `/x402/execute` with the facilitator, settle for what filled, payment inside the receipt hash. The Desk pays over HTTP and checks the terms before signing. One-time Permit2 approval (`x402:approve`) |
| Dec 4 | First live x402 fee on Render: partial fill, 530 of 794 settled |
| Dec 5 | ERC-8004: registration file, `erc8004:register`, Argus registered as agent #11066 from a separate owner wallet. The Desk rates Argus after each paid trade; feedback file links the payment and the receipt |
| Dec 5 | First rating on Render: full fill, fee 734 of 734, `fillRate` 100.00%. `verify:feedback` checks it from the tx hash |
| Dec 5 | Desk feed shows the fee (ceiling and settled), the rating with links, and the agent id |

**AI use.** Benjamin directed the work, made the product and safety calls, and ran every on-chain transaction from their own machine, approving each one. Claude Code (Anthropic) wrote the code, tests and docs for the event work step by step, checked transactions on-chain, and read the Uniswap docs and the Uniswap AI `swap-integration` skill for the API rules, the x402 packages and docs, and the ERC-8004 spec and contracts README (registry addresses were copied from that README, not from memory). Inside the product, the Desk uses Claude (`claude-opus-5-5`) to propose trades; plain code decides whether they run.

## Tech stack and credits

Thanks to **Julio M Cruz** (JulioMCruz on the ETHGlobal Discord) for reviewing the Desk's guardrails during the event. His points became the executor checks above: decision expiry, simulate before signing, checked Permit2 messages, a kill switch, and limits that live in the executor, deny by default.

| Area | Used |
|---|---|
| Server | Node.js, TypeScript, Fastify, Vitest, zod, decimal.js, pino |
| Web | React, Vite, Tailwind CSS |
| EVM | viem, Base Sepolia, Uniswap Trading API, Uniswap v3 (QuoterV2, SwapRouter02), Permit2 |
| Payments and trust | x402 (`@x402/core`, `@x402/evm`, `upto` scheme, x402.org facilitator), ERC-8004 Identity and Reputation registries |
| AI | Anthropic Claude via `@anthropic-ai/sdk` (structured outputs); MCP server for agents |
| Strike venue | Strike Finance API (L3 feed, Builder Connect, Builder Codes), @noble/ed25519, Phantom and CIP-30 wallet APIs |
| Hosting | Render, optional Postgres |

Thanks to ETHGlobal, Uniswap Labs (Trading API, v3 contracts and the `swap-integration` skill), the x402 and ERC-8004 teams, Base, Anthropic and Strike Finance.
