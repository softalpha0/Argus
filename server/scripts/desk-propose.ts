// Ask Claude for one Desk decision on a made-up portfolio, then run the guardrails on it.
// No blockchain, no transactions: only one LLM call (a fraction of a cent).
//
//   npm run desk:propose -w server                         20 USDC + 0.002 WETH at $2500 (WETH 20%)
//   npm run desk:propose -w server -- 12 0.0052 2500        near 50/50: expect "wait"
//   npm run desk:propose -w server -- 20 0.002 2500 busy    another job running: expect "wait"
//
// Reads from .env: LLM_PROVIDER=anthropic, LLM_API_KEY, optional LLM_MODEL, DESK_* limits.

import { checkProposal, deskLimitsFromEnv } from '../src/desk/guardrails.js';
import { llmFromEnv, propose, type DeskSnapshot } from '../src/desk/propose.js';

const [usdcStr = '20', wethStr = '0.002', priceStr = '2500', flag] = process.argv.slice(2);
const usdc = Number(usdcStr);
const weth = Number(wethStr);
const price = Number(priceStr);
if (![usdc, weth, price].every((x) => Number.isFinite(x) && x >= 0)) {
  console.error('Usage: [usdc] [weth] [wethPriceUsd] [busy]');
  process.exit(1);
}

async function main() {
  const llm = llmFromEnv(process.env);
  if (!llm) throw new Error('Set LLM_PROVIDER=anthropic and LLM_API_KEY in .env');
  const limits = deskLimitsFromEnv(process.env);
  const snap: DeskSnapshot = {
    now: Date.now(),
    balances: { USDC: { amount: usdc, usd: usdc }, WETH: { amount: weth, usd: weth * price } },
    wethUsd: price,
    spentTodayUsd: 0,
    busy: flag === 'busy',
  };
  const total = usdc + weth * price;
  const share = total > 0 ? ((weth * price) / total) * 100 : 0;
  console.log(`Portfolio ${usdc} USDC + ${weth} WETH ($${price}) = $${total.toFixed(2)}, WETH ${share.toFixed(1)}% (target ${limits.targetSplit * 100}%)${snap.busy ? ', another job running' : ''}`);
  console.log(`Asking ${llm.model}...`);

  const r = await propose(snap, limits, llm);
  const p = r.proposal;
  console.log(`\nDecision (${r.source}, ${r.ms} ms)`);
  console.log(`  ${p.action.toUpperCase()}${p.action === 'trade' ? `: ${p.amountIn} ${p.tokenIn}, ${p.slices} slices over ${p.deadlineSec}s, max slippage ${p.maxSlippageBps} bps` : ''}`);
  console.log(`  Reason: ${p.reason}`);
  if (r.error) console.log(`  Error: ${r.error}`);

  if (p.action === 'trade') {
    const tradeUsd = p.tokenIn.toUpperCase() === 'WETH' ? Number(p.amountIn) * price : Number(p.amountIn);
    const g = checkProposal(p, { ...snap, tradeUsd }, limits);
    console.log(`\nGuardrails: ${g.verdict.toUpperCase()}  (${g.summary})`);
    for (const c of g.checks) console.log(`  ${c.pass ? 'pass' : 'FAIL'}  ${c.name.padEnd(18)} ${c.detail}`);
  }
}

main().catch((e) => {
  console.error(`\nFAILED: ${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
});
