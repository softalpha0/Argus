# Argus

**The execution layer for AI trading agents. Argus won't let an agent trade on one exchange's word.**

An agent says "buy 0.5 ETH within 5 minutes". Argus does the rest:
1. **Checks before it trades:** it pays independent [Telegraph](https://anjoman.ai/docs) miners for the price (x402, $0.01 each), takes the median, and reads the liquidity.
2. **Works the order as maker orders** on Strike Finance's live L3 order book.
3. **Re-checks the price** before any emergency market order.
4. **Hands back a verifiable receipt.** Every paid check is public.

Argus also **sells** that intelligence: as a Telegraph miner, as a risk-check API, and as a seller on Virtuals ACP.

- **Live app:** https://tradeargusio.xyz (paper orders on Strike mainnet's real order book; Telegraph payments in test USDC on Base Sepolia)
- **Demo videos:** [Argus Execution](https://youtu.be/ENIOyVs6LUI) · [Argus Price Miner](https://youtu.be/dJeUEzJbCCw) · [Argus Risk Check](https://youtu.be/1k6gocYsOKg)
- **Every payment, public:** https://tradeargusio.xyz/#/telegraph
- **For developers:** https://tradeargusio.xyz/#/developers (API keys, REST, MCP)
- **Products:** [Argus Execution](https://tradeargusio.xyz/#/trade) · [Argus Price Miner #6262](https://tradeargusio.xyz/#/miner) · [Argus Risk Check](https://tradeargusio.xyz/#/agents), each submitted separately (see [Three products](#three-products))
- **Built for:** Telegraph Hackathon Season II, tracks **Apps & Agents** and **Miners**, mission 01 Exchange

![Argus landing page](docs/screenshots/landing.png)

> **Network status.** Testnet for Telegraph payments (Base Sepolia test USDC) and paper orders against Strike mainnet's live book. No real-money orders are placed by this deployment (`ARGUS_PAPER_ONLY`). The one exception is Virtuals ACP jobs, which settle in cents of USDC on Base mainnet.

---

## Three products

Argus is three products that share one codebase and one Strike order-book engine. Following the organizers' guidance, each is presented and submitted on its own, with its own demo, evidence and use cases; the integrations between them are noted, but each stands alone.

| | Product | Track | What it does | Live | Evidence |
|---|---|---|---|---|---|
| 1 | **Argus Execution** | Apps & Agents, mission 01 Exchange | An agent says "buy 0.5 ETH within 5 minutes"; Argus pays 3 Telegraph miners for the price, reads the liquidity, works maker orders on Strike, re-checks before any deadline market order, and returns a receipt | [Trade](https://tradeargusio.xyz/#/trade) · [Demo](https://youtu.be/ENIOyVs6LUI) · [Repo](https://github.com/softalpha0/argus-execution) | [Proof page](https://tradeargusio.xyz/#/telegraph): every paid Telegraph check, refused orders, deadline re-checks |
| 2 | **Argus Price Miner (#6262)** | Miners | Sells live BTC, ETH, SOL, XRP and BNB prices from Strike's mainnet perpetual books as a `CRYPTO_PRICE_USD` miner | [Miner page](https://tradeargusio.xyz/#/miner) · [Demo](https://youtu.be/dJeUEzJbCCw) · [Repo](https://github.com/softalpha0/argus-price-miner) | Registration [6262](https://devnode.telegraphprotocol.com/api/miners/6262) (active), requests served, MONEY OWED as a buyer |
| 3 | **Argus Risk Check** | Apps & Agents (agent-to-agent commerce) | Sells the pre-trade check to other agents on Virtuals ACP, by x402, REST and MCP; buyers verify it against Telegraph before paying | [Risk Check page](https://tradeargusio.xyz/#/agents) · [Demo](https://youtu.be/1k6gocYsOKg) · [Repo](https://github.com/softalpha0/argus-risk-check) | [11 ACP jobs on Base mainnet](#mainnet-transaction-evidence-base-real-usdc) with Basescan links, x402 sales, Kiosk as independent evaluator |

How they connect: Execution runs the same check that Risk Check sells, and both buy from other Telegraph miners. Execution never buys from Argus's own miner, so Argus can't vouch for itself.

Sections below by product:
- **Argus Execution:** [Product 1: Argus Execution](#product-1-argus-execution), [How it works](#how-it-works), [Guarantees](#guarantees), [Telegraph price check](#telegraph-price-check-telegraph-hackathon-season-ii), [Markets](#markets).
- **Argus Price Miner:** [Product 2: Argus Price Miner (#6262)](#product-2-argus-price-miner-6262).
- **Argus Risk Check:** [Product 3: Argus Risk Check](#product-3-argus-risk-check-sold-to-agents), [Mainnet transaction evidence](#mainnet-transaction-evidence-base-real-usdc), [Agent identity (ERC-8004)](#agent-identity-erc-8004).

---

## What we ship

| | What it is | Status |
|---|---|---|
| **Execution engine** | Maker-first orders on Strike's L3 book for BTC-USD, ETH-USD and SOL-USD: queue-aware placement, never past the limit, a deadline fallback, and a receipt per run | Live |
| **Telegraph price consensus** | Before every order: 3 independent miners paid by x402, median, outliers dropped, 2 must agree, gap to Strike checked | Live |
| **Liquidity plan** | Strike's own depth plus a paid on-chain pool read. Refuses what can't fill within the limit, works thin markets slowly, otherwise keeps the plan | Live |
| **Deadline re-check** | A fresh price from the two fastest miners, bought 20 s ahead, before any market order. A gap or no answer cancels instead of crossing | Live |
| **Public proof page** | Every paid check with miner, price, signal and receipt hash, plus a **Verify** button against Telegraph's own record. `npm run telegraph:verify` does the same for all of them | Live |
| **Miner scorecard** | Every miner Argus paid, scored on real orders: answer rate, how often it agreed with the consensus, median gap and time, what Argus paid, and the cost of one good answer. Best first, on the proof page and in `/api/telegraph/summary` | Live |
| **Pre-trade risk check (sold)** | The same checks for any agent's planned trade, no order placed: `POST /v1/risk-check`, MCP `argus_risk_check`, the Trade page button | Live |
| **Telegraph miner** | Argus sells Strike order-book prices for BTC, ETH, SOL, XRP, BNB as a `CRYPTO_PRICE_USD` miner (registration **6262**, active, approved) | Live |
| **Buyer-side verification (#53)** | Anyone can check an Argus risk-check result before paying for it or acting on it: every receipt is re-fetched from Telegraph's node and the consensus, gap and verdict are recomputed. `POST /api/telegraph/evaluate`, MCP `argus_verify_delivery`, `npm run telegraph:evaluate`, the Trade page, and the ACP buyer, which rejects a delivery that doesn't match | Live |
| **Pay-per-call over x402** | Any agent buys a risk check with one x402 payment, no account or API key: test USDC on **Base Sepolia** or **Solana devnet**, $0.05 each, charged only when the check succeeds. `POST /x402/risk-check`, details at `/x402` | Live |
| **Virtuals ACP seller** | Other agents buy `pre_trade_risk_check` for $0.01 on Virtuals' Agent Commerce Protocol | Live |
| **ERC-8004 agent identity** | Argus is agent **#11002** on Base Sepolia; its card lists its services, receipts and the wallet that pays Telegraph | Live |
| **Agent interfaces** | v1 REST API with API keys, idempotency, streaming and webhooks; an MCP server (9 tools), and x402 pay-per-call | Live |

---

## Product 1: Argus Execution

Pages: https://tradeargusio.xyz/#/trade (start a paper order) and https://tradeargusio.xyz/#/telegraph (every paid check). Track: Apps & Agents, mission 01 Exchange.

### How it works

```mermaid
flowchart LR
  Agent[AI agent<br/>REST · MCP · ACP · web] -->|buy 0.5 ETH in 5 min| API[Argus API]
  API --> G[Pre-trade checks]
  G -->|x402 $0.01 ×3| TG1[(Telegraph<br/>CRYPTO_PRICE_USD)]
  G -->|x402 $0.01 ×2| TG2[(Telegraph<br/>LIQUIDITY_DEPTH_VERIFY_GENERAL)]
  G -->|walk the book| BOOK[(Strike L3 book)]
  G -->|start · slow down · refuse| EX[Maker engine]
  EX -->|post-only orders| BOOK
  EX -->|deadline: re-check first| G
  G --> LEDGER[(Ledger · Postgres)]
  LEDGER --> PROOF[/Proof page + /api/telegraph/]
  BOOK --> MINER[Argus miner<br/>/telegraph/miner/price]
  NET[(Telegraph network)] -->|paid requests| MINER
```

```mermaid
sequenceDiagram
  participant A as Agent
  participant M as Argus
  participant T as Telegraph miners
  participant S as Strike
  A->>M: buy 0.5 ETH within 5 min
  par 3 miners, each paid by x402
    M->>T: CRYPTO_PRICE_USD (ETH)
  end
  M->>T: LIQUIDITY_DEPTH_VERIFY_GENERAL
  T-->>M: answers + receipts
  alt price off, no quorum, or book can't fill
    M-->>A: refused (reason + receipts)
  else checks pass
    M->>S: post-only maker orders, moving with the book
    Note over M,S: deadline reached, rest unfilled
    M->>T: re-check (two fastest miners)
    alt Strike disagrees or no answer
      M-->>A: market order refused, rest cancelled
    else agrees
      M->>S: market order for the rest
    end
  end
  M-->>A: receipt (fills, fees, saving, every Telegraph receipt)
```

---

## Guarantees

| Guarantee | How |
|---|---|
| No trade on one source's price | At least 2 of the paid miners must agree within 25 bps, and the consensus must be within 50 bps of Strike (mainnet) |
| No blind market order | The deadline re-check runs before any market order; a gap or a timeout cancels instead |
| No unfillable order | Strike's book is walked first; an order that can't fill within its limit is refused before any miner is paid |
| Bounded spending | Argus pays miners itself, capped per payment and per day; budget is reserved before parallel asks |
| Verifiable | Every paid answer has a `signal_hash` and `receipt_hash`, re-checkable against Telegraph (`/api/telegraph/verify/{hash}`, `npm run telegraph:verify`) |
| Never crosses by accident | Resting orders are post-only; at most 2 order actions per second per user |
| Can't withdraw your funds | Argus's key can trade but never withdraw (Strike Builder Connect) |

---

## Evidence

| What | Where |
|---|---|
| Every paid Telegraph check (pre-trade, liquidity, re-check, risk checks sold) | https://tradeargusio.xyz/#/telegraph · `GET /api/telegraph/checks` · `GET /api/telegraph/summary` |
| Re-verification against Telegraph | Verify buttons on the proof page; `npm run telegraph:verify -w server` |
| Telegraph miner | Registration 6262, `GET https://devnode.telegraphprotocol.com/api/miners/6262` (active; `CRYPTO_PRICE_USD` approved after 2 of 2 graded answers passed); YAML at [`/telegraph/miner.yaml`](https://tradeargusio.xyz/telegraph/miner.yaml) |
| ERC-8004 identity | Agent #11002 on Base Sepolia, [registration transaction](https://sepolia.basescan.org/tx/0x91a70b571a2d9ab8a2d1b7d5a024a4b5789f173bdd1a761a8a3724a14884cce3), card at [`/.well-known/agent-registration.json`](https://tradeargusio.xyz/.well-known/agent-registration.json) |
| Virtuals ACP | Agent "Argus", wallet `0x500fccb7b0a0343f4448a1c740da508c6362127e`, offering `pre_trade_risk_check`. Completed paid jobs **83123**, **83124**, and subscription jobs **83128** (activates the package) and **83129** (covered at $0) (USDC on Base mainnet), bought by a separate buyer agent (`0xfe474d03e0eb0b0cf8ebe21cfb5a3ac105e4d1c0`) that evaluated each delivery against Telegraph's record before paying |
| x402 sales | `GET /api/x402/sales`; first sales on Base Sepolia ([transaction](https://sepolia.basescan.org/tx/0x3bd4e93308bdafc2b2fe4acab7850243dd4b4754f977ce97c150e61bcea778af)) and Solana devnet ([transaction](https://explorer.solana.com/tx/4ZfM2U8xS6fENMFP5QQjR2sVJkh5EWsNr8SzMqMe5xGrjhZ9y3A8SiKd6CSDKtBj2yLo7vRBdfnWnRi6vuoZPPQD?cluster=devnet)) |
| Buyer-side verification (#53) | `npm run telegraph:evaluate -w server` (add `-- --tamper` to see a rejection); `POST /api/telegraph/evaluate`; MCP `argus_verify_delivery` |
| Collaborations with other builders | [Kiosk](https://github.com/nftkingiii/kiosk) (Argus hires it on ACP and evaluates the answer before paying; Kiosk can evaluate Argus jobs: `npm run acp:hire-kiosk`, `acp:buy -- --evaluator kiosk`) · [MONEY OWED](https://github.com/Jennycruzy/moneyowed), both ways: Argus pays its miner 6198 for Strike's API health and 24h uptime before each order, and MONEY OWED buys crypto prices from Argus's miner 6262 for bills paid in crypto ([their integration](https://github.com/Jennycruzy/moneyowed/commit/9bfe0ed), [live check](https://moneyowed.vercel.app/check/AhRRdbtQ)) |
| Tests | 265 server tests (`npm test`), typecheck clean (`npm run typecheck`) |

Real runs on 30 Nov 2026 (paper orders on Strike mainnet):
- Three miners agreed within 0.11 bps of Strike, and the order started.
- The deadline re-check came in at 4.59 bps, so the market order filled 1.5 BTC.
- A 20 BTC order was refused from Strike's book with $0 paid.
- Five of five price miners answered within 1 bps of the consensus.

First paid agent-to-agent jobs on Virtuals ACP, 1 Dec 2026 (USDC on Base mainnet):
- **Job 83124:** a buyer agent paid $0.01 for a risk check on buying 0.05 ETH. Argus paid three Telegraph miners (LiveCert $1,709.69, Breadwinner $1,709.71, ChainSight $1,710.42), took the consensus $1,709.71 against Strike's $1,708.85 (5.03 bps, limit 50), found the book deep (0.29 bps slippage) and answered `trade`. The buyer re-fetched all three receipts from the Telegraph node, recomputed the consensus, the gap and the verdict (4 of 4 checks passed), and only then completed the job and released payment.
- **Job 83123:** the same request while the server was redeploying; Argus saw no live depth within 10 bps and answered `do_not_trade` without paying any miner. The buyer accepted it (nothing paid to verify) and completed the job.

### Mainnet transaction evidence (Base, real USDC)

Every Virtuals ACP job below ran on **Base mainnet** through the ACP contract [`0x238E…2BDb3`](https://basescan.org/address/0x238E541BfefD82238730D00a2208E5497F1832E0). The buyer funds the job into escrow; on completion the escrow pays Argus 90%, the evaluator 5% and the platform 5%; on rejection it refunds the buyer in full. Read from the chain on 6 Dec 2026.

| Job | Date | What | Funded (USDC) | Outcome | Transactions |
|---|---|---|---|---|---|
| 83123 | 2026-12-01 | ETH risk check (`do_not_trade`, server redeploying) | 0.01 | Completed: Argus paid 0.009 USDC | [fund](https://basescan.org/tx/0x08c795b081bcd796a6ad5f0de3ac28a11f6a87d06c7c28e0ad6ac9c3c6097e43) · [settle](https://basescan.org/tx/0x8d66dd289d56293ed803223155a08a8c6cf012ccd2eef58462810ee19f7421e8) |
| 83124 | 2026-12-01 | ETH risk check, buyer re-checked 3 receipts | 0.01 | Completed: Argus paid 0.009 USDC | [fund](https://basescan.org/tx/0x384de2223ee1af8ba4fc198587c7ca731adc3398eb42ab9f9e4172a7c719eabe) · [settle](https://basescan.org/tx/0xc5994478a77a1ba93ef978b115153591021647014d102e3a9f917b9e67550fd1) |
| 83128 | 2026-12-01 | Subscription: offering $0.01 + 7-day package $0.05 | 0.06 | Completed: Argus paid 0.054 USDC | [fund](https://basescan.org/tx/0x7031de6628e1ca4c72b7b9caae6092d6534d753ab8e40dfeb2d070e3ff5aee54) · [settle](https://basescan.org/tx/0x3e004a7572aa354fd30e2a38abc49a69dc2a61b7ddcc57718040a74b186ee21e) |
| 83129 | 2026-12-01 | Covered by the subscription | 0 | Completed, $0 (subscription active) | — · [settle](https://basescan.org/tx/0xc9a75e47475467979a6369f131c47149fd86a5d0eb3887ffe10208abce96e63b) |
| 83138 | 2026-12-03 | ETH risk check, Kiosk evaluator | 0.01 | Completed: Argus paid 0.009 USDC, evaluator Kiosk | [fund](https://basescan.org/tx/0xb891ab2cd24f8b1512d008733df01e7331e4ce3f0c457ebf2d7a251d75fabe1d) · [settle](https://basescan.org/tx/0x7ffad02847395b0a27bded081a6d2bd786c908e95489e3f2e730b0d168ee0a5b) |
| 83139 | 2026-12-03 | BTC, Kiosk checker bug | 0.01 | Rejected: 0.01 USDC refunded to the buyer | [fund](https://basescan.org/tx/0x6d8288eb88193d4f274a48856162b17908e9d3d3ac10f935601cd26e8f1be0e2) · [refund](https://basescan.org/tx/0x161e790ecbe1abe243f6c0ba1dedfe4e0cac6a1312f652ce52395398d14ae5a7) |
| 83140 | 2026-12-03 | ETH, one price raised 1% on purpose | 0.01 | Rejected: 0.01 USDC refunded to the buyer | [fund](https://basescan.org/tx/0xd9272787cdc954c355318901decfae3470a30f1fb6e89eb04e2e933ef28077ee) · [refund](https://basescan.org/tx/0xa3ad95070f246d8804f2269f581ad0f108b1cd218c8dec9feb737fccea3e1509) |
| 83141 | 2026-12-03 | BTC, Kiosk checker bug | 0.01 | Rejected: 0.01 USDC refunded to the buyer | [fund](https://basescan.org/tx/0x646143d4a67b0ea7d8dcfba8566875cf5cbffafcf50ad7fb4bcb56669877db3b) · [refund](https://basescan.org/tx/0x96b3351cefac21b1da2fd8ee8a58786d752cacee768479c5aa387d7c3b13a649) |
| 83142 | 2026-12-03 | BTC, Kiosk strict rule (relaxed later) | 0.01 | Rejected: 0.01 USDC refunded to the buyer | [fund](https://basescan.org/tx/0x8b03124dd4f6c7f7a210d2a7f76bb6ca2e3236f87666b8dd3f965f477761ad7f) · [refund](https://basescan.org/tx/0xee82304c3d3cd2d75964f6d8ae5b2fed496fb50184bc08500c6a5fbed10df276) |
| 83143 | 2026-12-03 | BTC, Kiosk strict rule (relaxed later) | 0.01 | Rejected: 0.01 USDC refunded to the buyer | [fund](https://basescan.org/tx/0x9dc292e7fe0e669bd079748c790e71025e1f300057b956948ceaa0fd9461c6d4) · [refund](https://basescan.org/tx/0x972d4bb4f86be843c19ef9ac858927a1de25a780f2573c11634eb23425ddc136) |
| 83144 | 2026-12-03 | BTC risk check, Kiosk evaluator | 0.01 | Completed: Argus paid 0.009 USDC, evaluator Kiosk | [fund](https://basescan.org/tx/0x21f825a1a1157591852c8f85daafdff7aba339c37256192f34819d8bb10f8e01) · [settle](https://basescan.org/tx/0x1166f60445cf37d40ac9bbc4b989ed29e79df6b26d18716e4d4f1d2dcf06a714) |

- **Revenue:** 0.09 USDC received by Argus's ACP wallet [`0x500f…127e`](https://basescan.org/address/0x500fccb7b0a0343f4448a1c740da508c6362127e) (4 × 0.009 + 0.054), which is its whole USDC balance.
- **Independent verification:** in 83138 and 83144 the 5% evaluator fee went to Kiosk's evaluator `0x3f4a…e697`, so a different team's agent decided that Argus got paid. In the others the buyer agent evaluated.
- **Rejected deliveries and refunds:** 5 jobs rejected, 0.05 USDC refunded in full. 83140 was rejected because we altered a price on purpose; 83139 and 83141 to 83143 were rejected by bugs in Kiosk's checker that Kiosk fixed, after which 83144 completed.
- **Recurring purchase:** 83128 bought a 7-day package; 83129 from the same buyer settled at $0 and still got a fresh, fully paid check.
- **Margin, honestly:** an ACP check earns Argus 0.009 USDC and costs about $0.03 in Telegraph fees (testnet USDC today), so ACP is priced to win buyers, not for margin. The x402 sale ($0.05) and the subscription (0.054 USDC a week) are where the margin is.

---

## Commercial summary

- **Who it's for:** builders and funds running AI trading agents.
- **What it improves:**
  - No trades on a broken, stale or manipulated venue price.
  - No market orders into a gap.
  - Lower costs: maker fills earn the rebate instead of paying the taker fee.
- **Revenue:**
  - A 2 bps builder fee on executed volume.
  - Paid risk checks: the fulfilment cost is about $0.05 of Telegraph intelligence, sold at $0.01 on ACP for now.
  - Miner earnings from the Telegraph network.
- **Why adopt:** one REST or MCP call, verifiable receipts, and a public proof of every check.
- **Try it:** https://tradeargusio.xyz/#/trade. Pick a market, press **Check risk first**, then start a paper order.

### Telegraph Season II commercial use cases covered

| Use case | How Argus covers it |
|---|---|
| #57 Animoca: trading-risk and digital-asset intelligence as a reusable tool | Risk check via REST, MCP and ACP, backed by a registered Telegraph provider |
| #56 Virtuals: recurring intelligence business on ACP | `pre_trade_risk_check` sold on ACP at a known fulfilment cost, with subscription packages (first job activates, later jobs covered), on Base and Solana |
| #48 P2P.org: blockchain intelligence sold as a Telegraph provider | The `CRYPTO_PRICE_USD` miner (registration 6262) selling Strike order-book prices |
| #50 Ethereum: agents discovering and buying intelligence by x402 with receipts | ERC-8004 agent #11002; the same wallet pays Telegraph by x402; public receipts |
| #53 Independently evaluated agentic commerce | Buyers evaluate an Argus delivery against Telegraph's public signal record before paying; the ACP buyer completes only on a match and rejects otherwise |
| #55 Funded workflows between independently developed agents | Paid ACP jobs on Base mainnet between Argus and Kiosk (another team's agent): Kiosk evaluates Argus's risk checks against Telegraph before Argus is paid (83138 and 83144 completed, deliberate mismatch 83140 rejected), and Argus can hire Kiosk the same way (`acp:hire-kiosk`) |
| #22 Measuring competing intelligence providers (partial) | The miner scorecard measures each Telegraph miner Argus pays on its real work: answer rate, agreement with the consensus, gap, speed and cost per good answer. It covers price and liquidity miners, not enterprise AI models |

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

## Telegraph price check (Telegraph Hackathon Season II)

Before Argus places any order, it buys independent opinions on the price. It asks the three best-ranked Telegraph miners for the Intent `CRYPTO_PRICE_USD` in parallel, pays each one itself with an x402 payment in test USDC on Base Sepolia, and compares their consensus with Strike's mid.

- **Consensus:** Argus takes the median of the answers and ignores any miner more than `TELEGRAPH_OUTLIER_BPS` (25) from it. At least two miners must agree, so no single miner can move the price Argus trusts. Miners are ranked by the node's leaderboard; Argus never asks its own miner.
- **Close enough** (within `TELEGRAPH_MAX_DEVIATION_BPS`): the order starts, and every paid answer goes on the execution and its receipt (each miner's price, cost, `signal_hash` and `receipt_hash`, the median, outliers and the gap in bps).
- **Too far apart, no quorum, or Telegraph can't answer:** in `enforce` mode the order is refused with the reason. In `record` mode it starts anyway, with the result on the receipt.

- **Re-check before an emergency market order:** when the deadline arrives with part of the order unfilled and the fallback is a market order, Argus first cancels its resting order, then compares a fresh Telegraph price with the price the market order would take. That price is bought 20 s before the deadline (`TELEGRAPH_PRECROSS_TIMEOUT_MS`) from the two fastest miners at once, and the first answer is used, so one slow miner or a slow network can't make the order miss its deadline. If they disagree, or Telegraph doesn't answer in time, enforce mode refuses the market order and cancels the rest ("Deadline reached; refused the market order: …"). The re-check is on the receipt as `telegraph.preCross`.

- **Liquidity check:** at the same time, Argus walks Strike's own order book for the order size (depth within 10 bps of the mid, average fill, slippage), and buys a market-wide liquidity read for an on-chain reference pool, WBTC/USDC 0.3% on Uniswap v3 (Ethereum), with the Intent `LIQUIDITY_DEPTH_VERIFY_GENERAL` from two miners that must agree within 10%. The plan: a market fill that would move Strike's price past the order's limit is **refused** (enforce mode; Strike's book decides this first, so no miner is paid for an order it refuses); an order over 20% of Strike's 10 bps depth, or an on-chain market thinner than $5M, is **worked patiently**; otherwise the chosen style is kept. The plan, its reasons and each paid answer are on the receipt as `telegraph.liquidity`. Telegraph's liquidity Intent measures DEX pools, not Strike's order book, so it is a market-wide gauge; Strike's own depth comes from Argus's live L3 book. On 30 Nov a miner auto-routed for "BTC-USD" answered with an unrelated $81k pool, which is why Argus names one exact pool and requires agreement.

The limit is 50 bps on Strike mainnet. Strike **testnet** prices drift several percent from the real market (30 Nov: testnet BTC ask $64,197 against $59,640 from Telegraph), so testnet defaults to 1500 bps. A public demo can instead paper trade on mainnet's real order book with `STRIKE_ENV=mainnet` and `ARGUS_PAPER_ONLY=true`, which refuses every live order.

No person approves a payment. Argus's own wallet pays per request, capped per payment (`TELEGRAPH_MAX_PAYMENT_MICRO_USDC`) and per day (`TELEGRAPH_DAILY_LIMIT_MICRO_USDC`); budget is reserved before parallel asks are sent, so they can't overspend. Every check is also added as one line to `data/telegraph/checks.jsonl`.

**Public proof.** Every check is kept in a ledger (the `telegraph-checks` collection, in Postgres on Render) and shown at [`#/telegraph`](https://tradeargusio.xyz/#/telegraph) ("Proof" in the menu), with no sign-in:

- **Summary tiles:** paid requests, test USDC spent, orders stopped, and market orders refused at the deadline.
- **Miners table:** each miner Argus paid, how often it answered, its median gap to the consensus, and its median answer time.
- **Checks table:** every check with what Argus did because of it. Each miner's answer links to its signal on the Telegraph node. **Verify** fetches the signal again and checks that it exists, that the node's commitment check passed, and that the miner and value match what Argus recorded.
- **Order pages:** each order's page and report show its own Telegraph panel.

The data is public JSON:

| Endpoint | What it returns |
|---|---|
| `GET /api/telegraph/checks?limit=100` | Every check, newest first (no wallet or key; live order ids withheld) |
| `GET /api/telegraph/summary` | Totals, refusals and per-miner statistics |
| `GET /api/telegraph/verify/{signalHash}` | The re-check of one answer Argus paid for |

To re-check every payment yourself, run `npm run telegraph:verify -w server` against the same store. It prints a pass/fail table and exits 1 if any answer differs from the node. An answer the node is too slow to return (after three tries) is shown as NOT CHECKED, not as a failure, and makes the script exit 2.

| | |
|---|---|
| Mission | 01 Exchange |
| Intents | `CRYPTO_PRICE_USD` (`{"symbol":"BTC"}`, answer `result.price_usd`) and `LIQUIDITY_DEPTH_VERIFY_GENERAL` (`{"pool":"0x99ac…abc35","chain":"ethereum"}`, answer `result.liquidity_usd`) |
| Payment | x402, Circle test USDC `0x036CbD53842c5426634e7929541eC2318f3dCF7e`, Base Sepolia (`eip155:84532`) |
| Node | `https://devnode.telegraphprotocol.com/engine/v1/ask/{minerId}` (one direct ask per miner) |
| Cost | $0.05 per order (three price asks and two liquidity asks at 10000 micro-USDC each), plus about $0.02 if the deadline market order runs (two miners are raced; the slower answer is still paid) |
| Network status | Telegraph payments on testnet (Base Sepolia test USDC). Paper orders against Strike mainnet's live book, or Strike testnet. Virtuals ACP jobs settle in real USDC on Base mainnet |

**Try it**

1. Create a fresh test wallet and get Base Sepolia USDC from https://faucet.circle.com.
2. In `.env`, set `STRIKE_ENV=testnet` and `TELEGRAPH_PRIVATE_KEY=0x...`.
3. Run `npm run telegraph:ask -w server` to buy one price on its own and print the receipt, or `npm run telegraph:check -w server` to run the full three-miner consensus against Strike's book ($0.03).
4. Run `npm run dev` and start a paper order. The Telegraph check shows on `GET /v1/executions/{id}` and the receipt.
5. To see a refusal, set `TELEGRAPH_MAX_DEVIATION_BPS=0.01` and start another order. It's refused with HTTP 409 and the gap.

---

### Venue health, checked by MONEY OWED

A price can agree and the book can look deep while the exchange itself is failing. So before each order and each risk check, Argus also pays [MONEY OWED](https://github.com/Jennycruzy/moneyowed)'s Telegraph miner (`moneyowed-sla`, registration id `6198`) $0.01 for `API_HEALTH_CHECK_GENERAL`, plus $0.01 for Strike's 24h uptime (below), on the exact Strike endpoint Argus depends on: the L3 order-book snapshot for the market being traded. It runs in parallel with the price and liquidity checks.

| MONEY OWED reports | What Argus does |
|---|---|
| healthy (HTTP 2xx, fast, valid JSON) | goes ahead; the receipt says "Venue health checked by MONEY OWED" with the HTTP status, latency and signal hash |
| degraded (answering, but not healthy) | goes ahead and notes it |
| down (no answer, or HTTP 5xx) | refuses the order in enforce mode (HTTP 503) and says `do_not_trade` on a risk check; record mode goes ahead and notes it |
| no answer from the miner | goes ahead on the other checks: one outside source being unreachable is not a reason to refuse |

Each check is on the proof page as "Venue health, checked by MONEY OWED", on the order's receipt (`telegraph.venue`), in the API and x402 risk-check answers (`venue`), and in the ACP delivery (`venue.miners[]` and `venue.uptime`, with receipts and signals).

**How the ask works.** The node has no input schema for `API_HEALTH_CHECK_GENERAL` yet (it answers `400 no_input_schema` to `params`), so Argus sends the URL inside a free-form `query` ("Is this API healthy? <url>"), which the node routes to the miner. MONEY OWED's builder found this route on 3 Dec. Through Telegraph the miner answers with one sentence ("<url> is healthy: it answered HTTP 200 in 137 ms ..."), which Argus parses. If the paid ask ever fails, Argus asks MONEY OWED's public endpoint (`moneyowed.vercel.app/api-health`) for the same check and labels the result **"directly ... unpaid, no receipt"** (this was the only route on 2 Dec).

**Strike's 24h uptime.** In the same check Argus also pays MONEY OWED's `SLA_COMPLIANCE_GENERAL` miner (`service: "strike finance api"`, `period: "last 24 hours"`). Since 15:04 UTC on 3 Dec, MONEY OWED probes Strike's order-book snapshot once a minute; a minute is down on no answer within 8 s, a non-200 status or invalid JSON. Strike publishes no SLA, so the target is a 99.9% reference. The figure is informational: it goes on the receipt and doesn't stop an order on its own. Every probe is public at [moneyowed.vercel.app/miner/probes/strike](https://moneyowed.vercel.app/miner/probes/strike).

**Proven live on 3 Dec 2026:** a BTC risk check paid miner 6198 twice through Telegraph: health `healthy`, HTTP 200 in 153 ms (signal `0x270dcf5a66a12247d81c473c3696e75ab6f26eb13c128f27a41f370b8d6efcf4`), and 24h uptime 100% against 99.9% (signal `0xa0e77cf82eed3e7438bd63ba17ff63b506a88a14b326a99e4d72fa9d1c07bcff`).

**The other way round:** MONEY OWED buys from Argus. When a vendor bill was paid in BTC, ETH, SOL, XRP or BNB, MONEY OWED asks Argus's miner 6262 (`CRYPTO_PRICE_USD`, $0.01) for the dollar value at check time and shows Argus's price, the miner and the answer hash on its check page ([integration](https://github.com/Jennycruzy/moneyowed/commit/9bfe0ed), [live example](https://moneyowed.vercel.app/check/AhRRdbtQ)). Argus is listed in MONEY OWED's README both ways ([commit](https://github.com/Jennycruzy/moneyowed/commit/4c91c86)).

Agreed with MONEY OWED's builder on 2–3 Dec 2026. `TELEGRAPH_VENUE_HEALTH_MINER=off` turns the check off; `TELEGRAPH_VENUE_UPTIME_SERVICE=off` turns off the uptime ask; `TELEGRAPH_VENUE_HEALTH_DIRECT=off` turns off the direct fallback.

## Product 3: Argus Risk Check (sold to agents)

Page: https://tradeargusio.xyz/#/agents. Its own repo (submitted separately): https://github.com/softalpha0/argus-risk-check. Use cases #50, #53, #55, #56 and #57.

### What it checks

Any agent can ask Argus whether a planned trade is safe before it trades, without placing an order. It's an API call (`POST /v1/risk-check` with `side`, `size`, `symbol`, `maxSlippageBps`) or the MCP tool `argus_risk_check`. Argus then:
1. Walks Strike's live book for the size. An unfillable size is refused here, with no miner paid.
2. Otherwise buys Telegraph's consensus price from independent miners and the liquidity read.
3. Answers with a verdict, the reasons, every paid answer with its receipt, and what it cost Argus to fulfil (`fulfilmentCostUsd`, about $0.05 in test USDC).

The verdicts:

| Verdict | Meaning |
|---|---|
| `trade` | Price verified and the book is deep |
| `work_slowly` | Thin; use a patient maker order |
| `do_not_trade` | Strike disagrees with Telegraph, or the book can't fill the size |
| `unverified` | No consensus price |

### Check a delivery before you pay (use case #53)

A buyer shouldn't have to trust Argus's word either. `POST /api/telegraph/evaluate` (no sign-in, ten per visitor per 10 minutes), the MCP tool `argus_verify_delivery`, or `npm run telegraph:evaluate -w server` takes a risk-check result in any of its shapes (the API response or the ACP deliverable) and:
1. re-fetches every receipt from the Telegraph node and checks the miner, intent and price match, and that the node's commitment check passed;
2. recomputes the consensus price from the verified answers (median, outliers dropped);
3. recomputes the gap to Strike's stated price;
4. checks the verdict follows from the gap and the limit.

It answers `accept`, `reject` (with each failed check) or `inconclusive` (the node didn't answer; nothing is called wrong). The Trade page runs it after every risk check, and the ACP buyer (`npm run acp:buy`) runs it before releasing payment: it completes the job only on `accept` and rejects it otherwise. `npm run telegraph:evaluate -w server` checks Argus's latest real price check from the live proof page; add `-- --tamper` to change one miner's price and see it rejected. One limit: Strike's price is Argus's own order-book reading, which Telegraph's record can't confirm, so the gap is checked for consistency, not against an outside source.

Each check is recorded on the proof page as "Risk check, sold to an agent". This is the same check Argus runs before its own orders, packaged so trading agents on any framework (MCP, REST, agent marketplaces) can buy it repeatedly.

### Pay per call over x402 (Base and Solana)

Any agent can buy the risk check without an account: it calls `POST /x402/risk-check` with `{"symbol":"ETH-USD","side":"buy","size":"0.5","maxSlippageBps":10}`, gets a `402` with the payment requirements, pays with any x402 client, and receives the verdict with every Telegraph receipt.
- **Networks:** test USDC on Base Sepolia (`eip155:84532`) and Solana devnet; the x402 facilitator settles both, and pays the Solana fees.
- **Price:** $0.05 per check (`X402_SELL_PRICE`); Argus's own Telegraph cost is about $0.03.
- **Fair charging:** the payment is verified before the check runs and settled only after it succeeds, so a failed check is never charged.
- **Receiving:** public addresses only (`X402_SELL_EVM_PAY_TO`, defaulting to the ACP wallet, and `X402_SELL_SOLANA_PAY_TO`); no key is needed on the server.
- **Proof:** every sale is listed on the proof page and at `GET /api/x402/sales`, with the payment transaction.
- **First sale (1 Dec 2026):** an agent paid $0.05 in test USDC on Base Sepolia ([transaction](https://sepolia.basescan.org/tx/0x3bd4e93308bdafc2b2fe4acab7850243dd4b4754f977ce97c150e61bcea778af)) for a check on buying 0.05 ETH: verdict `trade`, gap 13.29 bps, and all 3 receipts matched Telegraph's record when the buyer checked them.
- **First Solana sale (1 Dec 2026):** the same check paid with $0.05 of devnet USDC on Solana ([transaction](https://explorer.solana.com/tx/4ZfM2U8xS6fENMFP5QQjR2sVJkh5EWsNr8SzMqMe5xGrjhZ9y3A8SiKd6CSDKtBj2yLo7vRBdfnWnRi6vuoZPPQD?cluster=devnet)), fees paid by the facilitator: verdict `trade`, gap 9.49 bps, 3 of 3 receipts matched.
- **Try it:** `npm run x402:buy -w server` pays from `TELEGRAPH_PRIVATE_KEY` on Base Sepolia; add `-- --solana` to pay from a Solana devnet wallet (`npm run solana:wallets -w server` creates one and saves its key to `.env`). Both scripts then check the answer against Telegraph before trusting it.

### Sold on Virtuals ACP

Argus also sells the pre-trade risk check to other agents on Virtuals' Agent Commerce Protocol (ACP):
- **Agent:** Argus, wallet `0x500fccb7b0a0343f4448a1c740da508c6362127e`.
- **Offering:** `pre_trade_risk_check`, at $0.01 USDC.
- **Request:** `{"symbol":"ETH-USD","side":"buy","size":"0.5","maxSlippageBps":10}`.

How a job runs:
1. A buyer agent creates the job with its request.
2. Argus quotes the job.
3. The buyer funds it.
4. Argus runs the risk check (paying Telegraph miners on Base Sepolia) and submits the verdict with each miner's price and receipt and a link to the proof page.
5. The buyer evaluates the delivery against Telegraph's record and completes the job only if it matches; otherwise it rejects it.

**Subscriptions (recurring business).** The offering can carry subscription packages registered on Virtuals. A buyer that creates a job with a package pays the offering price plus the subscription fee once, which activates the package on-chain; while it is active, Argus checks `isSubscriptionActive` and quotes later jobs from that buyer at $0. `npm run acp:buy -w server -- --subscribe` buys with the first package. **Proven on 1 Dec 2026:** job 83128 bought the 7-day `daily_risk_desk` package ($0.05 plus the $0.01 offering) and activated it; job 83129 from the same buyer was quoted $0 (`active: true, amount: 0` in the seller log) and still got a fresh check with three paid Telegraph miners, 4 of 4 checks passed by the buyer before completing.

**On Solana too.** With `ACP_SOLANA_WALLET_ADDRESS` and `ACP_SOLANA_WALLET_ID` set (Argus's Privy Solana wallet on Virtuals; the same signer key, with a Solana policy), the seller also listens on Solana ACP (mainnet) and sells the same check there. `npm run acp:buy -w server -- --solana` buys one from a buyer agent's Solana wallet.

**Working with another builder's agent: Kiosk.** [Kiosk](https://github.com/nftkingiii/kiosk), by NFT KING, sells single Telegraph answers on ACP (agent `0x3f4aa4864a6a189bbbf1e60cf5fa85f56793e697`, offering `telegraph_ask`, $0.01). The collaboration goes both ways, agreed with its builder on 2 Dec:

- **Argus buys from Kiosk.** `npm run acp:hire-kiosk -w server [-- CRYPTO_PRICE_USD '{"symbol":"ETH"}']` has Argus's own agent hire Kiosk for one answer and pay only after checking it against Telegraph's record (`server/src/telegraph/kiosk.ts`): the same intent and params, a receipt and a signal hash, the same miner on the signal, and an answer grounded in the response Telegraph recorded. Anything else is rejected with the reason.
- **Kiosk evaluates Argus.** `npm run acp:buy -w server -- --evaluator kiosk` names Kiosk as the job's evaluator, so Kiosk, not Argus's buyer, checks the delivery's receipts and signals and decides whether Argus is paid. Each delivery (`schema: "argus/1"`) lists every paid answer with its intent, miner id, receipt and signal hash for exactly this. Kiosk's evaluator went live on 3 Dec, and these Base mainnet jobs were evaluated by Kiosk, not by Argus's buyer:

| Job | What was sent | Kiosk's decision |
|---|---|---|
| 83138 | ETH risk check, normal | Completed: every receipt, price, consensus and gap matched Telegraph's record |
| 83140 | ETH risk check with `--mismatch` (one price raised 1%, labelled in `evaluatorTest`) | Rejected, as intended: "Breadwinner: delivery says 1629.55, Telegraph recorded 1613.42" |
| 83139, 83141, 83142, 83143 | BTC risk checks, normal | Rejected by Kiosk's checker, not by Argus's data: first it expected a price on liquidity entries ("liquidity.market.miners[0] VerifyWire Exact Pool Liquidity: no price in the delivery"), then a stricter rule that Kiosk relaxed at 06:00 UTC. Kiosk's builder confirmed Argus's deliveries were valid; every value matched Telegraph's record |
| 83144 | BTC risk check, normal, after Kiosk's fix | Completed: prices, consensus, gap and both liquidity answers (`liquidityUsd` per entry) matched Telegraph's record |

`-- --evaluator kiosk --mismatch` asks Argus for an evaluator test like 83140. Argus does this only when the buyer asks; normal deliveries are never altered.

The seller acts only on jobs where Argus is the provider, so the same wallet can also hire other agents.

The seller runs inside the server when `ACP_WALLET_ADDRESS`, `ACP_WALLET_ID` and `ACP_SIGNER_KEY` are set. Its signer key is limited to Virtuals contracts. `npm run acp:buy -w server` runs a complete job from a second (buyer) agent.

**Network:** ACP jobs settle in **USDC on Base mainnet** (a cent per check; gas is sponsored by Virtuals), while Argus's own Telegraph payments stay on testnet.

## Agent identity (ERC-8004)

Other Ethereum agents can discover Argus on-chain:
- **Agent card:** an ERC-8004 registration file at [`/.well-known/agent-registration.json`](https://tradeargusio.xyz/.well-known/agent-registration.json). It lists the web app, the MCP endpoint, the v1 REST API, the Telegraph miner (`CRYPTO_PRICE_USD`), the public Telegraph receipts (`/api/telegraph/checks`), and its `agentWallet`.
- **Registration:** the card is registered on the ERC-8004 Identity Registry on Base Sepolia (`0x8004A818BFB912233c491871b3d84c89A494BD9e`) with `npm run erc8004:register -w server` (a dry run; add `-- --send` to send).
- **One address for everything:** registration is done from the same wallet that pays Telegraph miners by x402, so the agent's identity, its payments and its receipts all point to one address.
- **Proof page:** the agent id goes in `ERC8004_AGENT_ID` and is shown on the proof page. `GET /api/agent` returns the card with the registry details.

Registered on 30 Nov 2026 as **agent #11002** ([transaction](https://sepolia.basescan.org/tx/0x91a70b571a2d9ab8a2d1b7d5a024a4b5789f173bdd1a761a8a3724a14884cce3)). The owner is the Telegraph payment wallet `0x834b827fdd9DDe99E96e80066bd666A726fB8C10`, and the `tokenURI` is the agent card above.

## Markets

Argus trades **BTC-USD, ETH-USD and SOL-USD** perpetuals on Strike, each on its own live L3 book (`SYMBOLS`, the primary `SYMBOL` first). Pick the market with `"symbol": "ETH-USD"` in `POST /v1/executions`, the `symbol` argument of the MCP tools, or the market picker on the Trade page. Each order gets that market's rules, paper fills, Telegraph price check, liquidity plan and deadline re-check. The on-chain pool read is a BTC gauge (WBTC/USDC), so ETH and SOL orders plan from Strike's own book. `GET /api/market?symbol=ETH` returns one market's book.

## Product 2: Argus Price Miner (#6262)

Page: https://tradeargusio.xyz/#/miner. Track: Miners. Use case #48 (blockchain intelligence sold as a Telegraph provider).


Argus also sells data to the Telegraph network. It is a miner for `CRYPTO_PRICE_USD` (YAML: [`telegraph/miner.yaml`](telegraph/miner.yaml), served at `/telegraph/miner.yaml`). It answers with the live USD price of BTC, ETH, SOL, XRP or BNB, taken from Strike Finance's mainnet perpetual order books. That is a different source from the spot-exchange miners Argus itself pays.

- **Endpoint:** `GET /telegraph/miner/price?symbol=BTC` with the header `X-API-Key` (Telegraph installs the key after registration; set the same value as `TELEGRAPH_MINER_API_KEY`).
- **Answer:** `price_usd` (the mid of the best bid and ask), `best_bid`, `best_ask`, `spread_bps`, `as_of`, `confidence` and a plain-language `explanation`.
- **Where the price comes from:** BTC comes from Argus's own live, in-sequence L3 book when the deployment follows mainnet. The other assets come from Strike's public L3 snapshot, cached for 1.5 s. It always reads mainnet, because testnet prices drift from the real market.
- **Refusals:** a one-sided, crossed or stale book is refused with HTTP 503, and an unsupported symbol with 400, never a guess. Confidence drops for a wide, old or resyncing book.
- **Protection:** a per-caller rate limit (HTTP 429).
- **Proof:** requests served are counted on the proof page (`argusMiner` in `/api/telegraph/summary`).
- **No self-checking:** Argus never asks its own miner (id `6262`) during its own price checks.

On 30 Nov the endpoint's answers were within 15 to 24 bps of CoinGecko spot for all five assets; Telegraph scores this intent with a 100 bps tolerance. Registered on 30 Nov 2026 from the owner's wallet at https://anjoman.ai/dashboard/earn: **registration ID `6262`**, which is its miner id since the node retired YAML ids on 2 Dec (YAML id `7311042`, slug `argus-strike-price`, floor $0.01, YAML hash `0x40175ef9…e36790`). Status: **active**, `CRYPTO_PRICE_USD` approved and routable after Telegraph graded its first answers (2 asked, 2 passed). Check it with `GET https://devnode.telegraphprotocol.com/api/miners/6262`.

**Hackathon entry.** Miners are entered through Telegraph's signed submission API, not the website form. `npm run hackathon:miner -w server` opens a local page with one Sign button for the wallet that registered miner 6262 (MetaMask signs the exact message), checks the signature locally against that wallet, and sends the entry (`-- --dry-run` shows every answer first; `-- --edit ID` updates it). No private key is used. **Submitted on 6 Dec 2026** (Track MINER, item 6262, entry `747bb9a5-bae8-4e82-aee2-665d2015ffeb`).

## On-chain pool liquidity miner

Season II Part 2, mission #189 (Exchange). A second Telegraph miner, for `LIQUIDITY_DEPTH_VERIFY_GENERAL`: the total liquidity in US dollars of one DEX pool. YAML: [`telegraph/miner-liquidity.yaml`](telegraph/miner-liquidity.yaml), served at `/telegraph/miner-liquidity.yaml`. Code: `server/src/telegraph/poolLiquidity.ts` and `server/src/telegraph/poolIndex.ts`.

- **Endpoint:** `GET /telegraph/miner/pool-liquidity?pool=…&chain=…` with the header `X-API-Key`. `pool` is a pool address or a name such as `WETH/USDC 0.05% Uniswap v3` or `Aerodrome DEGEN/WETH`.
- **On-chain first (Ethereum, Base, Arbitrum):** Argus finds the pool through the DEX factories (Uniswap v2/v3, SushiSwap, PancakeSwap v3, Aerodrome and Slipstream, Curve-style), reads the token balances the pool contract holds at a pinned block, prices them with Chainlink's on-chain USD feeds, and confirms the balances on a second, independent RPC at the same block. Confidence up to 1. If the two RPCs disagree, it refuses instead of answering.
- **Pool index fallback:** for Solana, Avalanche, BNB Chain, Polygon and OP Mainnet, and for tokens with no on-chain price feed (such as DEGEN, BRETT or LDO), the answer comes from the DexScreener pool index. Token symbols are first resolved to addresses with CoinGecko's token lists, so a look-alike token that copies a symbol (and often fakes its liquidity) is never picked. These answers name their source and carry confidence 0.8.
- **Refusals:** a pool that can't be found on the named DEX, or a chain neither method covers, gets a 4xx with the reason. Never a guess.

**Registration.** Registration `6498` (19 Dec 2026) was rejected on 20 Dec: Telegraph's three test questions were `Aerodrome DEGEN/WETH` on Base, `WETH/LDO Uniswap V2` on Ethereum and a Solana Orca pool, and the first version only knew a fixed list of tokens on three chains, so it refused all three. The pool index fallback was added for exactly that; the same three questions now return the right pools (Aerodrome DEGEN/WETH `0x2C49…aBf3`, the Uniswap v2 LDO/WETH pair `0x454F…7B13`, and the Orca JupSOL/JitoSOL pool). It was re-registered as `6666` on 20 Dec, which passed validation on 22 Dec (3 asked, 3 answered, 3 passed) and is live and routable. Status: `GET https://devnode.telegraphprotocol.com/api/miners/6666`.

**Paid sale (evidence).** On 22 Dec 2026 a paid Telegraph ask went straight to miner `6666` through the Telegraph MCP (`telegraph_ask_miner`), for `WETH/LDO Uniswap V2` on Ethereum.
- Answer: the Uniswap v2 pair `0x454F…7B13` holds $6,962.45 (17,359 LDO + 2.3642 WETH), with confidence 0.8. LDO has no on-chain price feed in the miner, so the figure came from the DexScreener index, and the answer says so.
- Cost: $0.01 (10,000 µUSDC, escrow rail, epoch 249).
- Receipt `0x093c230f29e33951c8235aeefb0bf6feaaa13c840f276cbf38c61b8111dc3499`
- Signal `0x4888022d180ff57882461c15520fa72b846bd940ce065de9f1191359c71812ab`, which anyone can look up at `GET https://devnode.telegraphprotocol.com/engine/v1/signal/{signal_hash}`.

**Evaluation pool material.** `telegraph/eval/liquidity-depth-verify.jsonl` holds 32 preference pairs for this intent (16 Ethereum, 8 Base, 6 Arbitrum, 2 wrong-chain cases), each with the truth read on-chain by this miner and a confidently wrong answer of the kinds miners actually give (24h volume, ±2% depth, a whole-DEX TVL, one token's side, cents read as dollars). Built by `npm run telegraph:eval-material -w server`. Uploaded on 20 Dec 2026: 32 stored, 0 refused.

## ASX market data miner

Season II Part 2, mission #189 (Exchange), built for the "Follow the Money" part of Telegraph Cascade. A third Telegraph miner, for `FINANCIAL_DATA_GENERAL`, specialised in companies listed on the Australian Securities Exchange. YAML: [`telegraph/miner-asx.yaml`](telegraph/miner-asx.yaml), served at `/telegraph/miner-asx.yaml`. Code: `server/src/telegraph/asxFinancial.ts`.

- **Endpoint:** `GET /telegraph/miner/asx-financial?asset=…`, no API key (it reads public data only). `asset` is a company name or ASX code: `Woolworths Group`, `NAB`, `WOW.AX`, `ASX: QAN`.
- **Graded figures:** `market_cap_usd` and `volume_24h_usd`, from the ASX's own market data (asx.com.au), converted at the live AUD/USD rate.
- **`metrics`:**
  - the share-price change over 1, 5 and 20 trading days, next to the S&P/ASX 200 over the same days;
  - the largest one-day fall of the last 30 trading days, with its date;
  - recent price-sensitive or cyber-incident ASX announcements, with dates.

  It reports moves, never their cause.
- **Brands:** a well-known unlisted brand is answered for its listed owner, and the answer says so: Bunnings, Kmart and Officeworks for Wesfarmers, Big W for Woolworths, Optus for Singtel.
- **Off the ASX:** top-100 tokens come from CoinGecko, and shares listed elsewhere from Yahoo Finance (price times the shares on issue in the latest report). The company name must match the question. These answers carry confidence 0.8 and name their source.
- **Refusals:** an asset none of these sources can find gets a 404 with the reason, and a missing exchange rate a 503. Never a guess.

Example (22 Dec 2026): `Woolworths Group`
- market cap A$44.10B (US$28.68B at AUD/USD 0.6504);
- down 14.71% over 20 trading days while the ASX 200 rose 1.88%;
- largest one-day fall -4.72% on 14 Dec;
- ASX announcement "Further update on criminal cyber incidents" on 16 Dec.

`Bunnings` answers for Wesfarmers, which filed "Wesfarmers cyber security update" on 10 and 14 Dec.

**Registration.** The first registration (`6894`, 22 Dec 2026) was rejected: it couldn't answer questions written as "Apple (AAPL)". That's fixed, and the miner was registered again on 23 Dec 2026 as `7063` (slug `argus-asx-market-data`, owner `0x75FB8d9331861efA58c33e31e8DeC87690546De8`). On 24 Dec it answered 4 of 5 test questions, with market caps matching Yahoo Finance, but none was graded as passing. After an edit on 25 Dec it answered 0 of 5, most likely because the edit dropped its API key, so it is now keyless. Keyless, on 27 Dec it answered 3 of 4, but again none passed. The Telegraph team traced why: the questions ask for specific reported figures (a company's cash balance, its year-end total assets, its revenue change between two years), and the YAML passed only the company name. The YAML now also passes the figure, the year or years and the question itself. When a question names a figure, the answer leads with it from the company's reported financial statements, for example "AT&T Inc.: total assets at fiscal year-end 2024-12-31 (fiscal 2024) was USD 394.80B" or "LTC Properties, Inc.: revenue for the fiscal year ended 2023-12-31 was USD 197.24M, and for the fiscal year ended 2024-12-31 USD 209.85M, a change of +USD 12.60M (+6.39%)." At the time, no miner had passed `FINANCIAL_DATA_GENERAL`'s graded test since 22 Dec; we've asked the Telegraph team about it. Status: `GET https://devnode.telegraphprotocol.com/api/miners/7063`.

## ASX share price miner

A fourth miner, for `STOCK_PRICE_ASX_EQUITY`, the ASX share price intent another Season II builder registered on 23 Dec 2026. It is a separate YAML on the same server: [`telegraph/miner-asx-price.yaml`](telegraph/miner-asx-price.yaml), served at `https://tradeargusio.xyz/telegraph/miner-asx-price.yaml`.

- **Endpoint:** `GET /telegraph/miner/asx-price?ticker=BHP` (POST with `{"ticker":"BHP"}` also works), no API key. `ASX:BHP` and `BHP.AX` are accepted.
- **Scored figure:** `price_aud`, the last traded price from the ASX's own quote service (asx.com.au), delayed about 20 minutes. If that is down, Yahoo Finance's AUD quote for `CODE.AX` is used, with confidence 0.9 and the source named.
- **Also returned:** bid, ask, the day's change, the company name, the source URL and the fetch time.
- **Refusals:** an unknown code gets a 404, a malformed ticker a 400, and both sources down a 503. Never a guess.

Example (26 Dec 2026): BHP A$58.66, CBA A$161.10, CSL A$199.85, NAB A$35.87, WBC A$33.90, the same figures as an independent ASX truth source for this intent.

**Registration.** Registered on 26 Dec 2026 as `7308` (slug `argus-asx-share-price`, owner `0x75FB8d9331861efA58c33e31e8DeC87690546De8`). It passed Telegraph's graded test the same minute (4 asked, 4 answered, 4 passed) and is live. Status: `GET https://devnode.telegraphprotocol.com/api/miners/7308`.

## Market quote miners

Five more miners, for the exact-answer intents where an answer passes if it's within a set margin of the reference. They run on the same server with no API key, and each has its own YAML:

| Intent | Endpoint | YAML | Answer |
|---|---|---|---|
| `STOCK_PRICE_US_EQUITY` | `GET /telegraph/miner/us-stock-price?ticker=AAPL` | [`miner-us-stock-price.yaml`](telegraph/miner-us-stock-price.yaml) | `price_usd`, the last regular-session price (Yahoo Finance) |
| `FX_NOW_EUR` | `GET /telegraph/miner/fx-rate?currency=EUR` | [`miner-fx-eur.yaml`](telegraph/miner-fx-eur.yaml) | `rate`, euros per US dollar |
| `FX_NOW_CAD` | `GET /telegraph/miner/fx-rate?currency=CAD` | [`miner-fx-cad.yaml`](telegraph/miner-fx-cad.yaml) | `rate`, Canadian dollars per US dollar |
| `FX_NOW_SEK` | `GET /telegraph/miner/fx-rate?currency=SEK` | [`miner-fx-sek.yaml`](telegraph/miner-fx-sek.yaml) | `rate`, kronor per US dollar |
| `CURRENCY_EXCHANGE_CONVERT` | `GET /telegraph/miner/convert?from_currency=USD&to_currency=EUR&amount=100` | [`miner-fx-convert.yaml`](telegraph/miner-fx-convert.yaml) | `converted_amount` |

- Each YAML is served at `https://tradeargusio.xyz/telegraph/<file>`.
- **Sources:** share prices and currency rates come from Yahoo Finance. If Yahoo is down, currency rates fall back to open.er-api.com's daily reference rates, with confidence 0.9 and the source named.
- **Conversions** between two non-USD currencies are crossed through USD.
- **Refusals:** an unknown ticker or currency gets a 404, bad input a 400, and both sources down a 503. Never a guess.

Check on 26 Dec 2026 against the intents' own test questions:
- AAPL US$345.67, MSFT 466.63, GOOGL 292.91, AMZN 274.21, NVDA 141.83.
- USD/EUR 0.9342, USD/CAD 1.4341, USD/SEK 10.4963.
- 100 USD = 93.42 EUR, 78.15 GBP, 16,180 JPY.
- Every currency figure was within 0.1% of open.er-api.com's rate.

**Registration.** Registered on 27 Dec 2026, owner `0x75FB8d9331861efA58c33e31e8DeC87690546De8`. Status: `GET https://devnode.telegraphprotocol.com/api/miners/<id>`.
- `7311` US stock price: passed (2 asked, 2 answered, 2 passed), live.
- `7312` USD/EUR: passed (1 of 1), live.
- `7313` USD/SEK: passed (1 of 1), live.
- `7314` currency converter: passed (1 of 1), live.
- `7315` USD/CAD: passed (1 of 1), live.

## Public data miners

Four more exact-answer miners, keyless, on the same server, each with its own YAML served at `https://tradeargusio.xyz/telegraph/<file>`:

| Intent | Endpoint | YAML | Answer and sources |
|---|---|---|---|
| `CRYPTO_PRICE_USD` | `GET /telegraph/miner/crypto-price?symbol=BTC` | [`miner-crypto-price.yaml`](telegraph/miner-crypto-price.yaml) | `price_usd` from Yahoo Finance, CoinPaprika as fallback |
| `WEATHER_CHECK_TEMPERATURE` | `GET /telegraph/miner/weather?location=London` | [`miner-weather.yaml`](telegraph/miner-weather.yaml) | `temperature_c` from Open-Meteo, then MET Norway, then wttr.in |
| `SSL_VERIFICATION_CERT` | `GET /telegraph/miner/tls-cert?host=github.com` | [`miner-tls-cert.yaml`](telegraph/miner-tls-cert.yaml) | `certificate_valid` from a live TLS handshake checked against the Mozilla root store |
| `CVE_LOOKUP_CVSS` | `GET /telegraph/miner/cve?cve_id=CVE-2021-44228` | [`miner-cve.yaml`](telegraph/miner-cve.yaml) | `cvss_score`, NVD's own CVSS v3 score, then the CVE record via CIRCL |

- **Weather places** are found with Open-Meteo's geocoder, with OpenStreetMap Nominatim as a fallback. `latitude,longitude` also works.
- **Certificates:** a certificate counts as valid only if it chains to a trusted root, matches the host and is in date. Otherwise the answer gives the reason, such as `CERT_HAS_EXPIRED` or `DEPTH_ZERO_SELF_SIGNED_CERT`. Hosts that resolve to private or internal addresses are refused.
- **Fallbacks:** answers from a fallback source carry lower confidence and name the source.
- **Refusals:** an unknown symbol, place or CVE gets a 404. Never a guess.

Check on 26 Dec 2026 against the intents' own test questions:
- BTC US$49,251.83, ETH 1,575.82, SOL 59.96, BNB 466.10, XRP 0.8029.
- London 6.9 °C, Karachi 8.9 °C, Tokyo -0.1 °C.
- CVE-2021-44228 10.0, CVE-2024-3094 10.0, CVE-2014-0160 7.5, CVE-2017-0144 8.8.

**Registration.** Registered on 27 Dec 2026, owner `0x75FB8d9331861efA58c33e31e8DeC87690546De8`. All four passed Telegraph's test the same hour and are live:
- `7316` crypto price
- `7317` temperature
- `7318` TLS certificate check
- `7319` CVE score

## Chain and network miners

Six more miners, keyless, on the same server. Each answer is read from the source itself: public blockchain nodes by JSON-RPC (several per chain, the first good answer wins), DNS-over-HTTPS, and IP geolocation databases. YAMLs are served at `https://tradeargusio.xyz/telegraph/<file>`:

| Intent | Endpoint | YAML | Answer and sources |
|---|---|---|---|
| `GAS_PRICE_GENERAL` | `GET /telegraph/miner/gas-price?chain=ethereum` | [`miner-gas-price.yaml`](telegraph/miner-gas-price.yaml) | `gas_price_gwei` from `eth_gasPrice` on Ethereum, Base, Arbitrum, OP, Polygon, BNB Chain or Avalanche, plus the USD cost of a plain transfer |
| `ONCHAIN_METRIC_VERIFY_GENERAL` | `GET /telegraph/miner/onchain-balance?address=0x…&block=17000000` | [`miner-onchain-balance.yaml`](telegraph/miner-onchain-balance.yaml) | `balance_gwei` and `tx_count` at that exact block, from archive nodes on Ethereum, Polygon and Arbitrum; block numbers sent in scientific notation (`1.5221969e+07`), as Telegraph's node does, are read as whole numbers |
| `WALLET_BALANCE_CHECK_GENERAL` | `GET /telegraph/miner/wallet-balance?address=vitalik.eth&chain=ethereum&token=USDC` | [`miner-wallet-balance.yaml`](telegraph/miner-wallet-balance.yaml) | `balance` in whole units: native coin or a token by symbol or contract, ENS names resolved; also BTC and SOL |
| `DNS_RECORD_LOOKUP_GENERAL` | `GET /telegraph/miner/dns-lookup?name=gmail.com&record_type=MX` | [`miner-dns-lookup.yaml`](telegraph/miner-dns-lookup.yaml) | `has_record`, plus the records, from Cloudflare 1.1.1.1 and then Google 8.8.8.8 |
| `EMAIL_SECURITY_GENERAL` | `GET /telegraph/miner/email-dns?domain=google.com&record_type=MX` | [`miner-email-dns.yaml`](telegraph/miner-email-dns.yaml) | `lookup_ok` (DNS status NOERROR), plus SPF and the DMARC policy |
| `IP_GEOLOCATION_GENERAL` | `GET /telegraph/miner/ip-geo?ip=8.8.8.8` | [`miner-ip-geo.yaml`](telegraph/miner-ip-geo.yaml) | `latitude`, `longitude`, country, city and ISP from ipwho.is, then ip-api.com |

Check on 27 Dec 2026, live:
- **Gas:** Ethereum 0.070 gwei (a transfer costs about $0.0023), Polygon 280 gwei, Avalanche 20 gwei.
- **Balance at a block:** `0xd8dA…6045` held 5,149.62 ETH and had sent 1,055 transactions at Ethereum block 17,000,000.
- **Wallet balance:** vitalik.eth held 5.99 ETH and 55.40 USDC.
- **DNS:** gmail.com has 5 MX records; a made-up domain returns NXDOMAIN; google.com has SPF and DMARC `p=reject`.
- **IP location:** 8.8.8.8 is in San Jose, US (37.34, -121.89). Private addresses are refused.

**Registration.** 27 Dec 2026, owner `0x75FB8d9331861efA58c33e31e8DeC87690546De8`. Status on 28 Dec: all six **live**
- `7323` gas price, `7387` wallet balance, `7388` DNS lookup, `7389` email DNS, `7390` IP location
- `7324` balance at a block, live after a retest. The first test sent block heights in scientific notation (`1.5221969e+07`), which the miner refused; it now reads them

## Chain and economic data miners

Six more keyless miners on the same server, each answering from the primary source. YAMLs are served at `https://tradeargusio.xyz/telegraph/<file>`:

| Intent | Endpoint | YAML | Answer and sources |
|---|---|---|---|
| `TVL_LOOKUP_GENERAL` | `GET /telegraph/miner/tvl?protocol=aave` | [`miner-tvl.yaml`](telegraph/miner-tvl.yaml) | `tvl_usd` for a protocol or a chain, from DefiLlama |
| `TOKEN_TOTAL_SUPPLY_VERIFY_GENERAL` | `GET /telegraph/miner/token-supply?token=USDC on base` | [`miner-token-supply.yaml`](telegraph/miner-token-supply.yaml) | `total_supply` from the contract's `totalSupply()` when a chain is named, otherwise CoinGecko's cross-chain total |
| `ONCHAIN_TX_LOOKUP_GENERAL` | `GET /telegraph/miner/tx-lookup?tx_hash=0x…&chain=ethereum` | [`miner-tx-lookup.yaml`](telegraph/miner-tx-lookup.yaml) | `block_number`, status (`confirmed`, `reverted`, `pending` or `not_found`, the intent's own words), sender, recipient and value, from chain nodes (seven EVM chains), mempool.space and Solana RPC; a hash no node has is answered `not_found` rather than refused |
| `MINING_HASHPRICE_VERIFY_GENERAL` | `GET /telegraph/miner/hashprice?block_height=880000` | [`miner-hashprice.yaml`](telegraph/miner-hashprice.yaml) | `hashprice_sats_per_ph_day` = block reward x 144 / hashrate implied by difficulty, from mempool.space |
| `VALIDATOR_PERFORMANCE_VERIFY_GENERAL` | `GET /telegraph/miner/validator?validator_index=1` | [`miner-validator.yaml`](telegraph/miner-validator.yaml) | `effective_balance` in gwei, plus balance and status, from the beacon state at head |
| `MACRO_ECONOMIC_INDICATOR_GENERAL` | `GET /telegraph/miner/unemployment?indicator=unemployment rate&country=DE&year=2020` | [`miner-unemployment.yaml`](telegraph/miner-unemployment.yaml) | `rate_pct`, World Bank SL.UEM.TOTL.ZS |

Check on 27 Dec 2026, live:
- **TVL:** Aave $14.51B, Lido $15.46B, Ethereum (whole chain) $34.06B.
- **Token supply:** USDC on Ethereum 46.98B, USDC on Base 4.21B, LINK 1B.
- **Transaction lookup:** an Ethereum transaction resolved to block 17,000,000; Bitcoin's genesis coinbase to block 0.
- **Bitcoin hashprice:** 57,248.88 sats/PH/day at block 880,000 (790.65 EH/s).
- **Validator 1:** effective balance 32,000,000,000 gwei, active.
- **Unemployment:** US 4.198% (2025), Germany 3.881% (2020).

**Registration.** 27 Dec 2026, owner `0x75FB8d9331861efA58c33e31e8DeC87690546De8`:
- `7394` Bitcoin hashprice: **live** (passed validation)
- `7395` validator balance: **live** (passed validation)
- `7393` transaction lookup: rejected twice. The first test failed on status words (we said `success`, the intent wants `confirmed`/`reverted`) and on a made-up hash; both fixed. The retest answered 4 of 4 but only 1 was graded good, although every block number and status matches a second RPC (drpc). We've asked the Telegraph team what the reference answers were
- `7392` token supply: **live**. It now reads Solana and Tron tokens directly
- `7391` TVL: rejected (answered 3 of 5, 2 graded good enough; needs 3)
- `7396` unemployment rate: rejected twice. The first test asked for "World", "Euro area" and "the Netherlands", which the miner now reads (World 5.23%, Euro area 6.73% for 2022); the second gave no answer to 4 of 4, though every country answers in under a second now. To be resubmitted

## World data miners

Six more keyless miners on the same server. YAMLs are served at `https://tradeargusio.xyz/telegraph/<file>`:

| Intent | Endpoint | YAML | Answer and sources |
|---|---|---|---|
| `CRYPTO_YIELD_RATE_GENERAL` | `GET /telegraph/miner/lending-yield?project=aave-v3&symbol=USDC&chain=Ethereum` | [`miner-lending-yield.yaml`](telegraph/miner-lending-yield.yaml) | `supply_apy` in basis points, from DefiLlama yields (largest matching pool; rewards shown separately) |
| `WEATHER_FORECAST_GENERAL` | `GET /telegraph/miner/forecast?location=London&window_hours=24` | [`miner-forecast.yaml`](telegraph/miner-forecast.yaml) | `temp_max_c`, low, rain chance and condition, from Open-Meteo, with MET Norway as fallback |
| `SANCTIONS_SCREENING_MATCH_GENERAL` | `GET /telegraph/miner/sanctions?name=Lazarus Group` | [`miner-sanctions.yaml`](telegraph/miner-sanctions.yaml) | `matched` against the US Treasury OFAC SDN list and the UN Security Council consolidated list, with aliases; word order, accents and legal suffixes are ignored, a surname alone matches a listed person, and common transliterations (Hezbollah, Hizballah) match; 0.9 or more is a match |
| `CORPORATE_REGISTRY_LOOKUP_GENERAL` | `GET /telegraph/miner/company-registry?company=Siemens AG&jurisdiction=Germany` | [`miner-company-registry.yaml`](telegraph/miner-company-registry.yaml) | `active`, legal name, LEI, address and creation date, from the GLEIF register |
| `GAME_RESULT_GENERAL` | `GET /telegraph/miner/game-result?game=Patriots at Chiefs 2026-12-21` | [`miner-game-result.yaml`](telegraph/miner-game-result.yaml) | final scores and winner, from ESPN scoreboards (NFL, NBA, NHL, MLB, WNBA, NCAA, five European football leagues, Champions League, MLS); games not finished yet are refused |
| `SPORTS_SCORE_GENERAL` | `GET /telegraph/miner/sports-score?game=Chelsea vs Coventry` | [`miner-sports-score.yaml`](telegraph/miner-sports-score.yaml) | live or final score with status, same source; without a date it searches the last four days, then the latest meeting this season (or the next one, if they haven't met) from ESPN team schedules |

Live check on 27 Dec 2026:
- **Lending yield:** Aave v3 USDC on Ethereum 359.13 bps (3.59%); WETH on Base 132.38 bps.
- **Forecast:** London next 24h high 11.6 °C, low 8.5 °C; Lagos next 48h high 31.9 °C, 76% rain chance.
- **Sanctions:** Lazarus Group, Vladimir Putin and Banco Nacional de Cuba match; Apple Inc and John Smith don't. Tornado Cash doesn't either, because it was removed from the list in 2025.
- **Company registry:** Siemens AG → Siemens Aktiengesellschaft (LEI W38RGI023J3WT1HWRP32), active; Apple Inc. → HWUPKR0MPOU8FGXBT394, active.
- **Games:** Patriots 23, Chiefs 20 (21 Dec, final); Chelsea 3, Coventry 1 (27 Dec, final).

**Registration.** 27 Dec 2026, owner `0x75FB8d9331861efA58c33e31e8DeC87690546De8`. Status on 28 Dec:
- `7397` lending yield: **live**
- `7398` weather forecast: **live**
- `7401` game result: **live**
- `7399` sanctions screening: **live** after a retest (4 of 5 graded good). The first test failed on names only on the UN list, surnames alone and transliterations (Hezbollah, Hizballah); the UN Security Council list and fuzzy matching were added
- `7400` company registry: **live**, after US states, Canadian provinces and the Australian Business Register were added
- `7402` sports score: rejected twice (2 of 5 graded good). The questions named two teams with no date, playoff games ("NBA Finals 2025 game 7") and clubs in other leagues; the miner now reads both teams' schedules, playoffs and more leagues

## Public records miners

Five miners for intents that a fact-checking model grades, so every answer is one plain sentence holding the figures and naming the source. Keyless, same server:

| Intent | Endpoint | YAML | Answer and sources |
|---|---|---|---|
| `WEATHER_FORECAST_VERIFY_GENERAL` | `GET /telegraph/miner/weather-history?location=London&date=2026-12-20` | [`miner-weather-history.yaml`](telegraph/miner-weather-history.yaml) | recorded high, low, rain and condition on a past day, from the Open-Meteo archive (ERA5); the last five days come from Open-Meteo's observed past days |
| `STORM_ALERT_GENERAL` | `GET /telegraph/miner/storm-risk?location=Reykjavik&window_hours=72` | [`miner-storm-risk.yaml`](telegraph/miner-storm-risk.yaml) | `risk_score` 0 to 1 from forecast gusts, rain and thunderstorm hours (Open-Meteo); the formula is in every answer |
| `REGULATORY_FILING_MONITOR_GENERAL` | `GET /telegraph/miner/sec-filings?entity=Tesla&period=last 12 months` | [`miner-sec-filings.yaml`](telegraph/miner-sec-filings.yaml) | `filing_count`, titles and links, from SEC EDGAR; brands map to their registrant (Google is Alphabet), a form in the question filters by it ("Tesla 10-K"), and a product or concern that isn't a company is counted by full-text search. Periods like "last quarter", "past six months" or "Q3 2025" are understood; one that isn't is answered for the last 12 months, and the answer says so |
| `TOKEN_HOLDER_COUNT_GENERAL` | `GET /telegraph/miner/token-holders?token=USDT&chain=ethereum` | [`miner-token-holders.yaml`](telegraph/miner-token-holders.yaml) | `holders_count` from Ethplorer, Ethereum tokens only; other chains are refused, because the free holder indexes for them (Blockscout, Routescan) block servers or do not cover them |
| `ACADEMIC_SEARCH_GENERAL` | `GET /telegraph/miner/papers?query=CRISPR off-target effects` | [`miner-papers.yaml`](telegraph/miner-papers.yaml) | the five most relevant papers with authors, year, venue, citations and DOIs, and the total match count, from OpenAlex |

Live check on 27 Dec 2026:
- **Weather history:** London on 20 Dec 2026, high 8.2 °C and low 5.6 °C; Paris on 14 Jul 2020, high 22.9 °C.
- **Storm risk:** Reykjavik next 72 hours moderate (0.402), gusts 86.4 km/h; Miami low (0.041).
- **SEC filings:** Tesla 69 filings in the last 12 months; Apple 25 in Q1 2026; "Ozempic" mentioned in 59 filings in the last 6 months.
- **Token holders:** USDT on Ethereum 15,583,225 addresses; LINK 935,733.
- **Papers:** "CRISPR off-target effects" 136,294 matches, top paper "Quantifying CRISPR off-target effects" (2019).

**Registration.** 27 Dec 2026, owner `0x75FB8d9331861efA58c33e31e8DeC87690546De8`. Status on 28 Dec:
- `7403` weather history: **live**
- `7404` storm risk: **live**
- `7406` paper search: **live**
- `7405` SEC filings: rejected twice (1 of 4 graded good). Its questions gave a CIK in brackets, dates written out, "latest" and a bare period-of-report date; all are now read. What the grader counts as a filing for "latest" isn't clear, so it hasn't been resubmitted again

The token holders miner is built but not registered, because it can only answer for Ethereum tokens.

## Business data miners

Four miners for intents graded by a fact-checking model. Each answer is one plain sentence holding the figures and naming its source. Keyless, same server:

| Intent | Endpoint | YAML | Answer and sources |
|---|---|---|---|
| `PAYMENT_METHOD_VERIFY_GENERAL` | `GET /telegraph/miner/card-bin?bin=45717360` | [`miner-card-bin.yaml`](telegraph/miner-card-bin.yaml) | network from the published IIN ranges; issuing bank, country and card type from BIN registries (handyapi, then binlist); `valid` when the prefix sits in a network's range or a registry lists it. A full card number is Luhn-checked, never stored, and only its first six digits are logged |
| `VENDOR_VERIFY_GENERAL` | `GET /telegraph/miner/vat-check?vendor=Google Ireland Limited&vat_number=IE6388047V` | [`miner-vat-check.yaml`](telegraph/miner-vat-check.yaml) | EU and Northern Ireland numbers live from the European Commission VIES register, with registered name and address where the member state publishes them; Norway from the Brønnøysund register; UK, Swiss, Australian and US numbers by their check digits only, with lower confidence and a note that the register wasn't read |
| `ROUTE_ETA_GENERAL` | `GET /telegraph/miner/route-eta?origin=London&destination=Manchester` | [`miner-route-eta.yaml`](telegraph/miner-route-eta.yaml) | `duration` in seconds and distance from OSRM on OpenStreetMap roads, at free-flow speeds (no live traffic). Places are geocoded with Nominatim; ends with no road between them (Paris to New York) are refused |
| `NEWS_HEADLINES_GENERAL` | `GET /telegraph/miner/headlines?topic=bitcoin` | [`miner-headlines.yaml`](telegraph/miner-headlines.yaml) | up to ten headlines from Google News for the last 24 hours, or 7 days when news is thin, newest first, with publisher, date and link |

Live check on 28 Dec 2026:
- **Card BIN:** 45717360 is a Visa debit card from Jyske Bank, Denmark; 539981 is a Mastercard debit card from Standard Chartered Bank Malaysia; 4111111111111112 fails Luhn.
- **VAT:** IE6388047V valid, Google Ireland Limited, Gordon House, Dublin 4; DE143454214 (SAP) valid, Germany doesn't publish the name; DE000000000 invalid; Equinor 923609016 registered for MVA in Norway.
- **Route ETA:** London to Manchester 14,182 s (3 h 56 min), 317 km; Berlin to Munich 5 h 53 min.
- **Headlines:** bitcoin and Nigeria, ten headlines each from the last 24 hours.

**Registration.** 28 Dec 2026, owner `0x75FB8d9331861efA58c33e31e8DeC87690546De8`:
- `7540` news headlines: passed (3 of 3 graded good)
- `7539` driving ETA: **live** after a resubmit. The first test failed on "Banff Townsite" and "Zocalo to Chapultepec Park" (read as two towns 400 km apart); unindexed words are now dropped and ambiguous names resolve to nearby places
- `7536` card BIN and `7537` VAT check: **live** (activated on 29 Dec)


## Rates and threat miners

Seven more keyless miners on the same server, for intents a fact-checking model grades, so each answer is one sentence that holds the figure and names the source:

| Intent | Endpoint | YAML | Answer and sources |
|---|---|---|---|
| `GRID_POWER_PRICE_GENERAL` | `GET /telegraph/miner/grid-price?node_or_zone=NP15&interval_start=2026-12-28T10:00:00-08:00` | [`miner-grid-price.yaml`](telegraph/miner-grid-price.yaml) | `lmp_usd_per_mwh`, the CAISO day-ahead LMP for that node and hour, from CAISO OASIS. Hubs (NP15, SP15, ZP26) and utility areas (PG&E, SCE, SDG&E) are mapped to their node ids; a time without a zone is Pacific. European bidding zones (DE-LU, FR, CH, NL and others) answer the day-ahead price in EUR from Energy-Charts, and GB the Elexon market index price in GBP, each in the currency the market publishes. Other grids are refused |
| `LOAN_INTEREST_RATE_QUOTE_GENERAL` | `GET /telegraph/miner/loan-rate?rate=30-year fixed mortgage` | [`miner-loan-rate.yaml`](telegraph/miner-loan-rate.yaml) | `rate_pct`, the latest published value from FRED: Freddie Mac mortgage averages, jumbo/FHA/VA rates, prime, fed funds, SOFR, IORB, Treasury yields, card, auto and personal loan rates, ECB rates |
| `URL_SCAN_VERDICT` | `GET /telegraph/miner/url-scan?url=https://example.com` | [`miner-url-scan.yaml`](telegraph/miner-url-scan.yaml) | `safe`, from the OpenPhish feed, the Phishing Army blocklist and URLhaus online malware domains. A URL on none of them is called safe, which these lists can't prove, so confidence is lower |
| `THREAT_INTELLIGENCE_INDICATOR` | `GET /telegraph/miner/threat-intel?indicator=CVE-2021-44228` | [`miner-threat-intel.yaml`](telegraph/miner-threat-intel.yaml) | `malicious`: IPs against IPsum (3+ blocklists), Spamhaus DROP and Tor exits; domains against the phishing and malware lists; CVEs against CISA's Known Exploited Vulnerabilities. File hashes and actor names are refused |
| `URL_SAFE_GENERAL` | `GET /telegraph/miner/url-scan?url=https://example.com` | [`miner-url-safe.yaml`](telegraph/miner-url-safe.yaml) | `detections`, the number of those threat feeds that list the URL or its domain, and a `Safe` or `Malicious` verdict |
| `EVENT_OUTCOME_RESOLUTION_GENERAL` | `GET /telegraph/miner/event-outcome?event=Who won Super Bowl LIX?` | [`miner-event-outcome.yaml`](telegraph/miner-event-outcome.yaml) | `resolved_yes`, the outcome and the winner. A Fed rate level on a date is checked against FRED's target range, a fixture ("Rennes v Clermont, 2024-02-18") against ESPN's final score, a past champion against Wikidata's recorded winner, and anything else against the closest Polymarket market and its UMA oracle resolution. A year or number in the question must match the market's; with no close market the miner says so rather than guess |
| `MALWARE_DETECTION_HASH` | `GET /telegraph/miner/malware-hash?indicator=<sha256>` | [`miner-malware-hash.yaml`](telegraph/miner-malware-hash.yaml) | `malicious` for a file hash from CIRCL hashlookup (known malware, or known legitimate software); an unknown hash is reported as not flagged with low confidence, never as proven safe |
| `ASSET_RESERVE_ATTESTATION_GENERAL` | `GET /telegraph/miner/reserve?asset=WBTC` | [`miner-reserve.yaml`](telegraph/miner-reserve.yaml) | `attested_reserve` in micro-units, read live from the asset's Chainlink Proof of Reserve feed on Ethereum, Arbitrum, Base, BNB Chain, Avalanche, Polygon or Optimism, with the block number. USDC and EURC have no reserve feed, so they come from Circle's published circulation, labelled as the issuer's figure. An asset with no feed (BAUSD, for example) gets a 404 |
| `NEWS_SEARCH_GENERAL` | `GET /telegraph/miner/news-search?query=Federal Reserve` | [`miner-news-search.yaml`](telegraph/miner-news-search.yaml) | Google News coverage ranked by relevance (so a 2024 event is still found), the source count, links, a one-line brief (at most 80 characters) and a Wikipedia background line when one article clearly matches |

Live check on 28 Dec 2026:
- **Grid price:** NP15 at 10:00 PST on 28 Dec $43.19/MWh; SP15 at 09:00 PST on 27 Dec −$6.50/MWh.
- **Rates:** 30-year mortgage 7.21% (24 Dec), SOFR 4.22%, 10-year Treasury 5.02%, ECB deposit rate 2.75%.
- **URL safety:** Google's Safe Browsing test page is unsafe; google.com is safe.
- **Threats:** CVE-2021-44228 (Log4Shell) exploited; 8.8.8.8 clean; a Tor exit on 2 blocklists is reported as a Tor exit, not as malicious.
- **Event outcomes:** "Who won the 2024 US presidential election?" Donald Trump; "Who won Super Bowl LIX?" Eagles; "Did Joe Biden win the 2024 presidential election?" no.

**Registration.** 28 Dec 2026, owner `0x75FB8d9331861efA58c33e31e8DeC87690546De8`:
- `7573` interest rates, `7574` URL scan, `7578` URL threat feeds: **live**
- `7575` threat intelligence (4 of 4 passed), `7583` malware hash (2 of 2): **live**
- `7572` grid price: **live** after a resubmit (4 of 4 graded good). The first test asked for European zones (GB, DE-LU, Switzerland) and CAISO OASIS throttled parallel requests; European day-ahead prices (Energy-Charts) and GB (Elexon) were added and OASIS now fetches a day at a time with retries
- `7576` event outcome: rejected. Most questions weren't prediction markets (a Fed rate level on a date, a Ligue 1 fixture, the 2020 World Series); FRED, ESPN and Wikidata were added. To be resubmitted
- `7577` news search: rejected (2 of 5 graded good). It searched only the last 24 hours, so "2024 Hualien earthquake" got unrelated news; it now ranks by relevance. To be resubmitted
- `7584` proof of reserve: rejected twice. The first test asked for USDC and BAUSD, which have no Chainlink feed on Ethereum; feeds on six more chains and Circle's USDC/EURC figures were added. The retest on 29 Dec answered 0 of 4, so it asked for assets that still have no feed; being diagnosed from the server logs

## Operations miners

Two more keyless miners on the same server ([`server/src/telegraph/opsData.ts`](server/src/telegraph/opsData.ts)).

| Intent | Endpoint | YAML | Answer |
|---|---|---|---|
| `SLA_COMPLIANCE_GENERAL` | `GET /telegraph/miner/sla?service=GitHub Actions&period=last 30 days` | [`miner-sla.yaml`](telegraph/miner-sla.yaml) | `uptime_pct` from the service's public Statuspage incident history, scored the way Statuspage scores uptime (major outage in full, partial outage at 30%, degraded performance not counted), plus `compliant` against the SLA (99.9% unless the question names one). A component in the name narrows it. When the public history doesn't reach back to the period, the miner says so instead of reporting 100% |
| `CROSS_CHAIN_STATE_VERIFY_GENERAL` | `GET /telegraph/miner/cross-chain?reference=0x...&chains=ethereum to arbitrum` | [`miner-cross-chain.yaml`](telegraph/miner-cross-chain.yaml) | `consistent`: for a bridge transaction hash, whether LayerZero Scan, Wormholescan or Across shows it completed on the destination chain; for a contract address, whether the same bytecode is deployed on every EVM chain named |

**Registration.** 28 Dec 2026: `7585` SLA uptime and `7586` cross-chain state were both rejected (no answer to 4 of 5 questions). Being diagnosed from the server logs.

## Security miners

Two more keyless miners on the same server ([`server/src/telegraph/secData.ts`](server/src/telegraph/secData.ts)).

| Intent | Endpoint | YAML | Answer |
|---|---|---|---|
| `VULNERABILITY_TRIAGE_GENERAL` | `GET /telegraph/miner/vuln-triage?cve_id=CVE-2021-44228` | [`miner-vuln-triage.yaml`](telegraph/miner-vuln-triage.yaml) | `cvss_base_score`, the NVD's primary CVSS v3.1 score (the same lookup as the CVE miner), plus FIRST's EPSS probability of exploitation in the next 30 days, whether CISA lists the CVE as known exploited, and a triage priority built from the three |
| `SECURITY_REVIEW_GENERAL` | `GET /telegraph/miner/security-review?target=lodash@4.17.20` | [`miner-security-review.yaml`](telegraph/miner-security-review.yaml) | `verdict` (Secure, Needs changes, Insecure), `vulnerability_count` and `issues`, most serious first. A package release (npm, PyPI, Maven, Go, crates.io, RubyGems, Packagist, NuGet) or a short dependency list is checked against OSV.dev, with one flaw counted once across its GHSA, PYSEC and CVE ids. The registry is read to find the ecosystem and the release. A website gets a passive check of HTTPS, its certificate and security headers. Source code and smart contracts are refused rather than guessed |

Live check on 29 Dec 2026:
- **Triage:** CVE-2021-44228 scores 10, EPSS 100%, on CISA's list; CVE-2023-4863 scores 8.8, also exploited.
- **Review:** lodash 4.17.20 is Insecure with 4 advisories; Django 3.2 Insecure with 44; express 4.17.1 Needs changes with 2; serde 1.0.200 Secure; log4j-core 2.14.1 Insecure with 8, Log4Shell among them.

**Registration.** 29 Dec 2026: `7598` CVE triage **live** (3 of 3 passed). `7599` security review rejected: it answered 1 of 5, so most questions weren't package releases or websites; being diagnosed from the server logs.

## Text miners

Two keyless miners that don't use an AI model ([`server/src/telegraph/textData.ts`](server/src/telegraph/textData.ts)):

| Intent | Endpoint | YAML | Answer |
|---|---|---|---|
| `LANGUAGE_TRANSLATION_GENERAL` | `GET /telegraph/miner/translate?text=Where is the station?&target_language=French` | [`miner-translate.yaml`](telegraph/miner-translate.yaml) | `translation`, with the source language detected. MyMemory (translated.net) first; Google Translate's public endpoint when MyMemory has no good match, the text is over 480 bytes, or its free daily quota is spent. About 70 languages, named in English or by ISO code |
| `SENTIMENT_ANALYSIS_GENERAL` | `GET /telegraph/miner/sentiment?text=The food was great but the waiter was rude` | [`miner-sentiment.yaml`](telegraph/miner-sentiment.yaml) | `sentiment` (Positive, Negative, Neutral, Mixed), `score` from -1 to 1 and the words behind it, from the AFINN-165 word list with negation ("not good" counts as negative) and the clause after "but" weighted above the one before. Word-list scoring misses sarcasm and context a model would catch |

Texts sent to these two are never logged, only their length.

Live check on 29 Dec 2026: "Please send the invoice by Friday." into Japanese is 金曜日までに請求書を送ってください。; "Wo ist der Bahnhof?" is detected as German. "The service was not good at all" is Negative; "The package arrived on Tuesday" Neutral.

**Registration.** 29 Dec 2026: `7645` translation **live** (5 of 5 passed). `7648` sentiment rejected: it answered 5 of 5 but only 1 was graded good, which is the limit of word-list scoring against a model's reading. Left as is.

## Telegraph knowledge miner

`TELEGRAPH_KNOWLEDGE_GENERAL`: `GET /telegraph/miner/telegraph-knowledge?question=How does miner validation work?` ([`miner-telegraph-knowledge.yaml`](telegraph/miner-telegraph-knowledge.yaml), [`server/src/telegraph/knowledgeData.ts`](server/src/telegraph/knowledgeData.ts)).

It answers questions about Telegraph by quoting Telegraph's own documentation. The docs at anjoman.ai/docs (44 pages), the Telegraph guide and the main site's "why", "earn" and whitepaper pages are fetched every 12 hours and split into about 490 sections by heading. The sections are ranked against the question with BM25, and the sentences that best match it are quoted with links to their pages. Navigation, link stubs and code samples are filtered out. Nothing is generated, so an answer is only as good as the docs: Alexandria is barely described there, and the Explorer not at all. A question that isn't about Telegraph (`knowledge_topic: general`) gets the opening of the best-matching Wikipedia article.

Live check on 29 Dec 2026: "What is the native token of Telegraph?" gives "MACHINA is the native token of the Telegraph protocol" from the tokenomics page; "What is the bond required to register a miner?" quotes "$1 for the first, $0.10 each up to 9, then $0.07 each" from the registration page.

**Registration.** 29 Dec 2026 as `7653`: rejected, 5 of 5 answered and 1 graded good. Quoting the docs isn't enough for most of the test's questions.

## Trading miners

Two more miners that fit what Argus does ([`server/src/telegraph/routeData.ts`](server/src/telegraph/routeData.ts), [`server/src/telegraph/washData.ts`](server/src/telegraph/washData.ts)).

**Best route, `OPTIMAL_EXECUTION_ROUTE_GENERAL`:** `GET /telegraph/miner/execution-route?pair=ETH/USDC` ([`miner-execution-route.yaml`](telegraph/miner-execution-route.yaml)). The intent asks one thing: how much USDC selling exactly 1 ETH on Ethereum gets. Argus asks KyberSwap and ParaSwap for a route and reads the Uniswap v3 QuoterV2 contract for the 0.05% and 0.3% WETH/USDC pools, all at the same moment. The highest quote is `amount_out` (USDC base units), and every quote is listed with the spread between them. Gas is not deducted. Live check on 29 Dec 2026: ParaSwap 1,580.78 USDC, KyberSwap 1,580.50, Uniswap 0.05% 1,580.39, Uniswap 0.3% 1,576.04 (30 bps apart).

**Wash trading, `WASH_TRADING_DETECTION_GENERAL`:** `GET /telegraph/miner/wash-trading?subject=PEPE` ([`miner-wash-trading.yaml`](telegraph/miner-wash-trading.yaml)). The subject (symbol, pair or address) is matched to its deepest pool on GeckoTerminal; ranking by volume would pick exactly the pools that wash trading inflates. Argus reads the pool's last 300 trades and groups them by the wallet that sent each one. `wash_volume_pct` is the volume that went round trip, twice the smaller of each wallet's buys and sells. The signals also count same-block buy and sell pairs and the share of volume from the 5 busiest wallets. Arbitrage bots round-trip in every busy pool, so the thresholds are high: at least 50% round trips, or 35% with the top 5 wallets above 60%, for "likely". The summary says when bots could explain the pattern. It's a heuristic on public trades, not proof of intent.

**Registration.** 29 Dec 2026: `7654` best route rejected (answered 1 of 5) and `7655` wash trading rejected (answered 3 of 5, 1 graded good). Both answer on the live site, so the failed questions are being read from the server logs.

## Research miner

`RESEARCH_QUERY_GENERAL`: `GET /telegraph/miner/research?question=What causes inflation?` ([`miner-research.yaml`](telegraph/miner-research.yaml), [`server/src/telegraph/researchData.ts`](server/src/telegraph/researchData.ts)).

The answer quotes sources instead of writing new text. Argus searches Wikipedia on the question's subject words, ranks articles whose titles name the subject first, and reads the full text of the top three. It also reads the abstracts of the five most relevant papers on OpenAlex. The answer opens with the subject article's first two sentences, adds the sentences anywhere that share the most question words, and ends with at most one paper finding ("found", "suggests", ...). All sources are listed. When the answer sits under a different topic than the question's words (for example "Why is the sky blue?", which needs Rayleigh scattering), it misses.

**Registration.** 29 Dec 2026 as `7656`: rejected, 2 of 5 answered, both graded good. The other three found no matching sentence; being diagnosed from the server logs.

## Run it yourself

Requires Node.js 20 or newer. Works on Windows, macOS and Linux.

```powershell
git clone -b telegraph-s2 https://github.com/softalpha0/Argus
cd Argus
npm install
copy .env.example .env      # macOS/Linux: cp .env.example .env
npm run dev                 # http://localhost:5173
```

Paper mode works with no extra setup. Live mode needs `BUILDER_CODE` and `ARGUS_MASTER_KEY` in `.env`.

| Script | What it does |
|---|---|
| `npm run dev` | Server and web app with hot reload |
| `npm test` | Unit tests (96) |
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

- **Three markets:** BTC-USD, ETH-USD and SOL-USD. The on-chain pool read is a BTC gauge, so ETH and SOL plan liquidity from Strike's own book.
- **Testnet payments.** Telegraph payments use test USDC on Base Sepolia; this deployment places paper orders only.
- **Free Render plan:** an uptime monitor keeps the server awake for the miner's hourly checks.
- **Maker orders aren't guaranteed to fill.** When few takers trade, an order can wait the whole time and finish with the fallback. Reports show it.
- **Waiting has a cost.** Price can move while your order rests.
- L3 order IDs are public IDs. Argus links your order to its L3 entry by side, price, size and timing.

---

## What's next

1. Live trading on Strike mainnet, with the Telegraph checks enforced at mainnet limits (50 bps).
2. An on-chain venue (a Uniswap pool) behind the same API, and a pool-liquidity miner.
3. Subscriptions for the risk check on ACP, and a buyer that verifies each delivery's receipts before paying.
4. **Maker Vault:** a Strike vault, run by Argus, that keeps maker orders on the book and shares the rebates and spread with depositors.
5. Ethereum wallets through Builder Connect.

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
