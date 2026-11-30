# AGENTS.md: Argus × Telegraph (Hackathon Season II)

Briefing for any coding agent working in this repo (Claude Code reads it through CLAUDE.md). Read all of it before you change anything.

---

## 0. Working rules (mandatory)

1. **Branch:** work on `telegraph-s2`. Never push to `main`.
2. **The owner is a beginner with Claude Code, on Windows + PowerShell.** Do one step at a time. Explain each step in plain language, give PowerShell commands (not bash), and confirm it works before moving on.
3. **Commit and push** after setup, after each feature below, after important fixes, before big changes, and at the end of each session. Use descriptive messages and check that each push landed (`git log origin/telegraph-s2 -1`).
4. **No secrets in Git.** Keys go in `.env` (ignored). Only `.env.example` is committed. Never print a private key in logs, the UI or the README.
5. **One README.** Keep `README.md` up to date. Don't add new doc files unless the owner asks. This file and `CLAUDE.md` are the exceptions.
6. Keep every existing test passing (`npm test`) and typecheck clean (`npm run typecheck`). Add tests for each feature.
7. Build the riskiest part first. If you're stuck for 30 minutes, simplify or cut, and tell the owner.
8. Before relying on an Intent's fields, fetch its schema (section 3) and adapt. Don't guess field names in final code.

---

## 1. The event

| | |
|---|---|
| Event | Telegraph Hackathon Season II (hackathon.telegraphprotocol.com) |
| **Deadline** | **1 Dec 2026, 23:59 UTC** (00:59 WAT on 2 Dec). Aim to submit by 18:00 UTC on 1 Dec |
| Tracks we enter | **Apps & Agents** (main), **Miners** (second, distinct contribution: feature #5) |
| Mission | 01 Exchange (an execution venue / trading infra) |
| Submit via | Official H2 submission link (being announced on Discord). List the app at https://anjoman.ai/dashboard/apps/submit (listing alone isn't the entry). Checklist: https://anjoman.ai/dashboard/hackathon/season-2/rules |
| Must star | github.com/telegraphprotocol/bounties (record the GitHub username) |

**Apps & Agents scoring (out of 100, need ≥70):** technical quality & mainnet readiness 35 (need ≥24) · commercial viability 25 · adoption & retention 10 · Telegraph integration quality 5 · reproducibility & proof 5 · growth, education & developer activation 20 (needs ≥3 original public updates on separate dates).

**Hard requirements:** at least one genuinely autonomous machine-to-machine Telegraph purchase or sale, used for a meaningful task. A reviewer must be able to run a new input, check the result, inspect the Telegraph request and its evidence, try a failure case, and reproduce it. State honestly that this is testnet.

---

## 2. Product and done statement

**Argus** (already built, won the Strike Hackathon) is the execution layer for AI trading agents. An agent says "buy X BTC within N seconds" and Argus works it as maker orders on Strike's L3 order book, with a verifiable receipt. Live at https://tradeargusio.xyz (Strike testnet).

**Season II pitch:** *Argus won't let an AI agent trade on one exchange's word. Before it risks money, it pays several independent Telegraph miners to confirm the price, checks the liquidity, and checks again before any emergency market order. Every paid check has a public receipt. Argus also sells its own Strike liquidity data back to the network as a Telegraph miner.*

**Done statement:** A reviewer opens the live app, starts a paper order, and sees Argus autonomously pay three Telegraph miners (x402, Base Sepolia), take the median, buy a liquidity read, and adjust or refuse the order. The deadline fallback re-checks before any market order. Every payment shows on a public proof page with receipt hashes, and Argus is registered as a live Telegraph miner for `LIQUIDITY_DEPTH_VERIFY_GENERAL`.

---

## 3. Confirmed Telegraph facts (from the docs, 30 Nov 2026)

- **Node (testnet):** `https://devnode.telegraphprotocol.com`
- **Ask:** `POST /engine/v1/ask` (auto-routed) or `POST /engine/v1/ask/{minerId}` (a specific miner). Body: `{"intent":"CRYPTO_PRICE_USD","params":{"symbol":"BTC"}}`. Optional `deadline_ms` (2000–60000).
- **x402 on Base Sepolia:** network `eip155:84532`, Circle test USDC `0x036CbD53842c5426634e7929541eC2318f3dCF7e` (faucet.circle.com). Packages `@x402/fetch`, `@x402/evm`, `viem`. Use `wrapFetchWithPaymentFromConfig` with `spendControls.allowedAssets` (without it the payment is refused). Needs Node ≥20.
- First call returns `402` with a base64 `PAYMENT-REQUIRED` header. Read `payTo` from the challenge and never hardcode it. The client signs and retries with `PAYMENT-SIGNATURE`.
- **A 200 response has** `result`, `result_shape`, `cost_usd`, `signal_hash`, `miner_id`, `miner_name`, `field_status`, `duration_ms`, `fulfillment`. Headers: `PAYMENT-RESPONSE` (settlement) and `X-TELEGRAPH-RECEIPT` (base64 JSON). **Key records on `receipt_hash`, not `tx_hash`** (payments are batched).
- Look up any answer: `GET /engine/v1/signal/{signal_hash}`.
- **Price:** flat 10000 µUSDC ($0.01) per call. Failed or refused (400/429) calls aren't charged.
- **Base Sepolia limit:** do NOT send `max_budget_usdc` (multi-miner budgeted asks are refused with 400). For several miners, make **separate direct asks** to `/engine/v1/ask/{minerId}`, each its own $0.01 payment.
- On Base Sepolia, payments go to a Telegraph wallet and the receipt shows `epoch_id: 0`. That's expected.
- **Discovery:** `GET /api/miners?intent=CRYPTO_PRICE_USD`, `GET /engine/v1/intents/{name}/miners`, `/leaderboard/miners` (ranking from the last scored epoch).
- **Intent schemas:** `GET /engine/v1/intents/{name}`, then read `request.params` and `response.fields`. It returns 200 for any name, so check `miner_count > 0` and that `request` isn't null.
  - **First task:** fetch and save the schemas for `CRYPTO_PRICE_USD` and `LIQUIDITY_DEPTH_VERIFY_GENERAL` (and `OPTIMAL_EXECUTION_ROUTE_GENERAL` for reference) into `server/src/telegraph/schemas.json`.
- **Miners:** registration is on-chain and permissionless. Easiest path is **https://anjoman.ai/dashboard/earn** (it validates the YAML, sandbox-tests the endpoint, pins to IPFS and sends `registerMiner`). Refundable bond about 1 test USDC for the first intent (confirm with `quoteMinerBond`). Needs gas and a payout address. Activation takes about 10–15 minutes; check `/api/miners/{registrationId}`. Liveness spot checks run about hourly. Two failed spot checks → routing revoked; two epochs with no usable answer → disqualified for that intent. The YAML never holds the API key (installed after registration).
- Docs: https://anjoman.ai/docs (using/x402-inference, using/engine-ask, using/intent-schema, miners/miner-overview, miners/yaml-config, miners/miner-registration). Discord: discord.gg/telegraphprotocol.

---

## 4. What's already built on this branch (commit 4942a07)

- `server/src/telegraph/Telegraph.ts`: `TelegraphPriceCheck` buys `CRYPTO_PRICE_USD` with x402 (one auto-routed ask), compares it with Strike's mid, and returns a `TelegraphCheck` (status `pass | blocked | unavailable`, price, gap bps, cost, miner, signal/receipt/tx hash, decoded receipt). Has per-payment and daily µUSDC caps, and appends each check to `DATA_DIR/telegraph/checks.jsonl`. `extractPrice()` guesses the price field. **Replace it with the real schema field once known.**
- `server/src/config.ts`: `config.telegraph` from `TELEGRAPH_*` env vars (see `.env.example`). Mode is `off | record | enforce`, defaulting to `enforce` when a key is set.
- `server/src/engine/ExecutionManager.ts`: `setPriceCheck()`. `create()` runs the check before any venue is created. Enforce mode throws `UserError` 409 (gap) or 503 (Telegraph unavailable). The check is stored in `ExecutionMeta.telegraph` and persisted with the execution.
- `server/src/api/receipt.ts`: `telegraphView()` puts `telegraph` on the v1 execution view and the receipt.
- `server/src/index.ts`: wires it up when the mode isn't `off`.
- `server/scripts/telegraph-ask.ts`: `npm run telegraph:ask -w server [-- ETH]` makes one paid lookup and prints the body, receipt and settlement.
- `server/test/Telegraph.test.ts`: 10 tests. Whole suite: 149 passing.
- README section "Telegraph price check".

**Not yet verified against the live node.** The first real payment must be run on the owner's PC (section 7, step A).

---

## 5. Target architecture

```mermaid
flowchart LR
  Agent[AI agent / user<br/>REST v1 · MCP · web] -->|buy 0.01 BTC in 60s| API[Argus API]
  API --> EM[ExecutionManager]
  EM -->|1. pre-trade| PF[PreTradeGuard]
  PF -->|x402 $0.01 ×3| TG1[(Telegraph node<br/>/engine/v1/ask/minerId<br/>CRYPTO_PRICE_USD)]
  PF -->|x402 $0.01| TG2[(Telegraph node<br/>LIQUIDITY_DEPTH_VERIFY_GENERAL)]
  PF -->|median, outliers, depth| EM
  EM -->|2. start / adjust / refuse| EX[Execution<br/>maker engine]
  EX -->|post-only orders| Strike[(Strike L3 book)]
  EX -->|3. deadline: preCross re-check| PF
  PF --> LOG[(TelegraphLedger<br/>DocStore)]
  LOG --> PROOF[/telegraph proof page<br/>+ GET /api/telegraph/checks/]
  Strike --> BOOK[OrderBook L3]
  BOOK --> MINER[Argus Miner endpoint<br/>GET /telegraph/miner/liquidity]
  TGN[(Telegraph network)] -->|routed paid requests| MINER
```

```mermaid
sequenceDiagram
  participant A as Agent
  participant M as ExecutionManager
  participant G as PreTradeGuard
  participant T as Telegraph node
  participant S as Strike
  A->>M: create(buy 0.01 BTC, 60s)
  M->>G: preTrade(symbol, side, size, strikeMid)
  par 3 miners
    G->>T: ask/{m1} CRYPTO_PRICE_USD (x402)
    G->>T: ask/{m2} ...
    G->>T: ask/{m3} ...
  end
  G->>T: ask LIQUIDITY_DEPTH_VERIFY_GENERAL (x402)
  T-->>G: answers + X-TELEGRAPH-RECEIPT ×4
  G-->>M: consensus price, outliers, gap bps, depth → decision
  alt gap > limit or no quorum
    M-->>A: 409 refused (reason + receipts)
  else ok
    M->>S: maker orders (pace/size from liquidity)
    Note over M,S: deadline reached, fallback=market
    M->>G: preCross() fresh price (1 miner, timeout 4s)
    alt book disagrees
      M-->>A: cancel rest, "refused market order: Strike off by X bps"
    else ok
      M->>S: market order
    end
  end
```

**Check states:** `pending → pass | blocked | unavailable`. Consensus: `quorum_met | no_quorum`. Execution outcomes are unchanged, plus new refusal reasons.

---

## 6. Build plan: the five features

Do them in this order. Each one ends with tests, a commit and a push.

### F2. Consensus price from three miners (first, it reshapes the check)
**Goal:** no single miner can fool Argus.
- `server/src/telegraph/miners.ts`: `listMiners(intent)` uses `GET /engine/v1/intents/{intent}/miners` (fall back to `/api/miners?intent=`). Rank by `/leaderboard/miners` if available, otherwise by id. Cache for 5 minutes. Exclude Argus's own miner id (`TELEGRAPH_SELF_MINER_ID`).
- Refactor `Telegraph.ts`:
  - Split it into a `TelegraphClient` (paid `ask(intent, params, minerId?)` → `TelegraphAnswer`, which holds result, cost, miner, hashes and receipt) and a `PriceConsensus` that asks the top `TELEGRAPH_QUORUM` (default 3) miners **in parallel** with direct asks.
  - Take the median and mark outliers whose gap from the median is more than `TELEGRAPH_OUTLIER_BPS` (default 25).
  - Quorum is met when at least 2 non-outlier answers exist. Fall back to one auto-routed ask if fewer than 2 miners are listed.
- `TelegraphCheck` gets `answers: TelegraphAnswer[]`, `consensusPrice`, `outliers`, `quorum: {asked, answered, agreeing}`, `totalCostUsd`. The gap is measured against `consensusPrice`. No quorum is treated as `unavailable`.
- Spending caps apply to the sum of payments. With a $0.01 flat price and a quorum of 3 plus liquidity, that's about $0.04 per order.
- **Tests:** median with an odd or even count, an outlier flagged, no quorum, partial failure (one miner times out), and the cap stopping extra asks.

### F1. Re-check before the deadline market order
**Goal:** Telegraph protects the riskiest moment.
- In `Execution.ts`, add an optional `preCross?: (ref: Decimal) => Promise<{ ok: boolean; reason: string; check?: TelegraphCheck }>` to `ExecutionDeps`.
- In `act()`, case `'cross'`: after `cancelWorking()` and before `venue.cross`, call `preCross` with a hard timeout of `TELEGRAPH_PRECROSS_TIMEOUT_MS` (default 4000).
  - If not ok, finish `'done'` with a message like "Deadline reached; refused the market order: Strike's book is X bps from Telegraph's price. Cancelled the remaining N BTC."
  - On a timeout or error: in enforce mode, cancel the same way. In record mode, go ahead.
- `ExecutionManager` passes a `preCross` that runs a **single-miner** fast check (the top-ranked miner, not the full quorum, to stay fast). Store it in `meta.telegraphPreCross`, and show it on the view and receipt as `telegraph.preCross`.
- **Tests:** a cross is allowed when ok, refused when the prices disagree, and on a timeout it follows the mode. Paper venue: no market fill happens when refused.

### F3. Liquidity read that changes how the order runs
**Goal:** the intelligence changes the plan, not just yes/no.
- First fetch the `LIQUIDITY_DEPTH_VERIFY_GENERAL` schema. Ask with params like venue `strike` (or a CEX reference), pair `BTC-USD`, side and trade size in USD, following the schema.
- `PreTradeGuard` (new, wrapping F2 + F3) returns a `plan`:
  - Expected slippage above `maxSlippageBps` → refuse in enforce mode, with the reason.
  - Thin depth (the order is more than `TELEGRAPH_THIN_DEPTH_PCT`, default 20%, of the reported depth at 10 bps) → switch preset to `patient` and add an execution note: "Telegraph liquidity read: thin depth, working slowly".
  - Deep → keep the preset.
- Run the liquidity ask in parallel with the price asks.
- Put the plan on the receipt: `telegraph.liquidity = { answer, slippageBps, depthUsd, action }`.
- If the schema doesn't fit Strike (for example it only knows CEXs), use it as a **market-wide** liquidity reference and say so in the README. Don't fake it.
- **Tests:** each branch of the plan, plus a schema-mismatch fallback (liquidity unavailable → price check only, with a note).

### F4. Public proof page
**Goal:** judges verify every payment without running anything.
- `server/src/telegraph/Ledger.ts`: persist every `TelegraphAnswer` and check in the **DocStore** (collection `telegraph-checks`, scoped by env like api-keys) so Postgres on Render keeps them. Keep `checks.jsonl` as a local mirror.
- `GET /api/telegraph/checks?limit=100` (public, no auth): newest first, with execution id, time, intent, miner, price, gap, cost, signal_hash, receipt_hash, tx_hash, and status. No owner wallet, no keys.
- `GET /api/telegraph/summary`: total paid requests, total USDC spent, pass/blocked/unavailable counts, refusals that saved an order, per-miner answer count and median deviation, and Argus-miner requests served (F5).
- Web page `#/telegraph` (add it to the nav in `web/src/App.tsx`, new `web/src/pages/Telegraph.tsx`):
  - Summary tiles, a table of checks, and each `signal_hash` linking to `https://devnode.telegraphprotocol.com/engine/v1/signal/{hash}`.
  - A "Verify" button per row that re-fetches the signal and shows a ✓ when it matches.
  - Match the existing Argus design.
- `web/src/pages/Execution.tsx` and `Report.tsx`: a "Telegraph checks" panel showing the quorum answers, median, gap, liquidity action, pre-cross result, cost and receipt hashes.
- `server/scripts/verify-receipts.ts` (`npm run telegraph:verify -w server`): reads the ledger, re-fetches each signal, and prints a pass/fail table. This is the reproducibility proof.
- **Tests:** API shape, no secrets in the output, summary math.

### F5. Argus as a Telegraph Miner (Miners track)
**Goal:** Argus sells intelligence as well as buying it. This is a real, distinct second entry.
- **Intent:** `LIQUIDITY_DEPTH_VERIFY_GENERAL` (canonical, active). Argus has Strike's full L3 book, so it can answer depth, spread and slippage for a stated size on Strike perps exactly.
- Endpoint `GET /telegraph/miner/liquidity` with query `symbol` (BTC-USD), `side` (buy|sell) and `size_usd` (number), or whatever the schema's params require (map them with `param_map` in the YAML). It walks `market.book` and returns:
  `{ venue:"strike", symbol, as_of, mid, best_bid, best_ask, spread_bps, depth_usd_10bps, depth_usd_50bps, avg_fill_price, slippage_bps, levels_used, confidence, explanation }`
  - `confidence` is 1 when the book is live and in sequence, and lower when resyncing.
  - Return a 503 and an `error` field when the book isn't live.
  - The same function backs F3's self-check in tests.
- Auth: header `X-API-Key` checked against `TELEGRAPH_MINER_API_KEY` (installed on Telegraph after registration). Rate limit it.
- `telegraph/miner.yaml` in the repo, served at `/telegraph/miner.yaml`:
  - `version:"1"`, `kind: miner`, a unique numeric `id`, `slug: argus-strike-liquidity`, `base_url` set to the deployed URL, `auth` of type header `X-API-Key`.
  - An endpoint with `description`, `intents: [LIQUIDITY_DEPTH_VERIFY_GENERAL]` and `params`.
  - `intent_mapping` output paths, `semantics.signal_mapping` (`confidence_field: confidence`, `reason_field: explanation`), `semantics.supported_intents: [LIQUIDITY_DEPTH_VERIFY_GENERAL]`.
  - `errors.message_path: error`.
  - Follow https://anjoman.ai/docs/miners/yaml-config exactly; unlisted keys are rejected.
- Register at https://anjoman.ai/dashboard/earn with the owner's wallet (owner does this step; guide them). Record the `registrationId` and miner id in `.env` (`TELEGRAPH_SELF_MINER_ID`) and the README.
- **Evidence:** the miner shows `active` at `/api/miners/{registrationId}`, plus a log of served requests (count them in the summary). Make one paid external query to Argus's own miner from the `telegraph:ask` script (with `-- --intent LIQUIDITY_DEPTH_VERIFY_GENERAL --miner <id>`) to prove a paid sale.
- **Risk:** a scoring question may ask about a venue other than Strike. Then answer with a clear explanation that Argus only covers Strike, or use `limitations`. Don't fabricate.
- **Tests:** book walk math (depth, slippage, average price), resync → 503, auth rejects a missing key.

---

## 7. Order of work and timeline (UTC)

| When | Step |
|---|---|
| A. Now | Owner: fresh test wallet + Base Sepolia USDC. Pull branch, `npm install`, set `.env` (`STRIKE_ENV=testnet`, `TELEGRAPH_PRIVATE_KEY`), run `npm run telegraph:ask -w server`. Paste the output (no key) so `extractPrice` can be replaced with the real field. Fetch the schemas (section 3). |
| B. 30 Nov | F2 → F1 → commit/push. Owner posts update #1 on X (screenshot of a real receipt). |
| C. 30 Nov eve | F3, then F5 endpoint + YAML (code only). |
| D. 1 Dec, by 10:00 | F4 proof page + panels. Deploy to Render (tradeargusio.xyz), set env vars on the host. Register the miner on anjoman.ai/dashboard/earn. List the app on Anjoman. |
| E. 1 Dec, by 14:00 | **Feature freeze.** Run real orders on the live site to fill the proof page (about 20 checks, at least 1 refusal, at least 1 pre-cross). `telegraph:verify` passes. |
| F. 1 Dec, by 18:00 | README (cadence layout: pitch, demo + live links, problem, how it works with these Mermaid diagrams, guarantees table, evidence, run-it-yourself, limits). 2–5 min demo video. Owner posts update #2. **Submit.** Test every link in a private window. |
| G. 1 Dec, 18:00–23:59 | Buffer only. |

If time runs short, cut in this order: F3's preset change (keep slippage refusal only) → F4's verify button → F5 registration (keep the endpoint and YAML, register if possible).

---

## 8. Configuration (add to `.env.example`, commented)

```
TELEGRAPH_PRIVATE_KEY=0x...            # fresh test wallet, Base Sepolia USDC
TELEGRAPH_MODE=enforce                 # off | record | enforce
TELEGRAPH_NODE_URL=https://devnode.telegraphprotocol.com
TELEGRAPH_MAX_DEVIATION_BPS=50
TELEGRAPH_QUORUM=3
TELEGRAPH_OUTLIER_BPS=25
TELEGRAPH_THIN_DEPTH_PCT=20
TELEGRAPH_PRECROSS_TIMEOUT_MS=4000
TELEGRAPH_MAX_PAYMENT_MICRO_USDC=20000
TELEGRAPH_DAILY_LIMIT_MICRO_USDC=1000000
TELEGRAPH_TIMEOUT_MS=15000
TELEGRAPH_SELF_MINER_ID=               # after registering (F5)
TELEGRAPH_MINER_API_KEY=               # key Telegraph sends to our miner endpoint
```

---

## 9. Submission package (what judges get)

- **Fields:** contact, track (Apps & Agents; separate Miners entry for F5), project name Argus, mission 01 Exchange, Intents `CRYPTO_PRICE_USD` + `LIQUIDITY_DEPTH_VERIFY_GENERAL`, live link https://tradeargusio.xyz, repo, GitHub username that starred bounties.
- **Demo (2–5 min):** problem (an agent trading on one venue's price) → order starts → three paid miners + median on screen → liquidity plan → a refused order with the gap → a deadline pre-cross → proof page with receipt hashes → how to try it.
- **Run guide:** prerequisites (Node 20, test wallet, faucet), `.env`, sample request (`curl` to `/v1/executions` paper mode), expected result, network (Base Sepolia + Strike testnet), costs (about $0.04 per order, capped), known limits.
- **Evidence:** `/telegraph` page, `GET /api/telegraph/checks`, `telegraph:verify` output, miner `registrationId` + status, test count.
- **Commercial summary, five answers:** who it's for (agent builders and funds running trading agents), what it improves (no trades on a broken or manipulated venue price; lower costs as maker), what it does today, why adopt (drop-in REST/MCP plus verifiable receipts), how to try it (the live link). Label everything as testnet.

---

## 10. Definition of done (check before submitting)

- [ ] Real x402 payments settled on Base Sepolia, visible on the proof page with receipt hashes
- [ ] Quorum of 3 + median working; one outlier case demonstrated or tested
- [ ] A refused order (gap) reproducible with `TELEGRAPH_MAX_DEVIATION_BPS=0.01`
- [ ] Pre-cross re-check shown on at least one execution receipt
- [ ] Liquidity plan on receipts
- [ ] Miner endpoint live; YAML valid; registration attempted and status recorded
- [ ] `npm test` and `npm run typecheck` pass; no secrets in the repo, UI or logs
- [ ] README updated (one file), demo video public/unlisted, all links opened in a private window
- [ ] Bounties repo starred; two public X updates posted
