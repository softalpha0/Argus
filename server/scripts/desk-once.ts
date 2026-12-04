// Run ONE Argus Desk cycle for real: read the Desk wallet on Base Sepolia, ask Claude,
// run the guardrails, and (only if you type y) start a sliced Uniswap execution.
//
//   npm run desk:once -w server
//
// Reads .env (Base Sepolia, Uniswap, DESK_*, LLM_*). Decisions are kept under data/
// (so the cooldown and the daily budget carry over between runs) and each run is also
// written to data/desk-runs/<decision id>.json with the execution receipt.

import fs from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { FileDocStore } from '../src/db/DocStore.js';
import { deskFromEnv } from '../src/desk/setup.js';
import { verifyDecision } from '../src/desk/log.js';
import { uniswapFromEnv } from '../src/uniswap/setup.js';
import type { JobView } from '../src/uniswap/jobs.js';

const autoYes = process.argv.includes('--yes');

async function main() {
  const db = new FileDocStore(path.resolve(process.env.DATA_DIR?.trim() || 'data'));
  const quiet = () => {};
  const uniswap = await uniswapFromEnv(process.env, db, quiet);
  if (!uniswap) throw new Error('Uniswap venue is not configured (see .env.example)');
  const desk = await deskFromEnv(process.env, uniswap, db, quiet, {
    confirm: async ({ proposal, tradeUsd }) => {
      if (autoYes) return true;
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      const a = await rl.question(
        `\nGuardrails allow: ${proposal.amountIn} ${proposal.tokenIn} (~$${tradeUsd.toFixed(2)}), ${proposal.slices} slices over ${proposal.deadlineSec}s.\nStart it? This sends real Base Sepolia transactions. [y/N] `,
      );
      rl.close();
      return a.trim().toLowerCase() === 'y';
    },
  });
  if (!desk) throw new Error('Desk is not configured: set LLM_PROVIDER=anthropic and LLM_API_KEY');

  console.log(`Desk wallet ${uniswap.wallet}`);
  console.log('Reading the wallet and price, then asking Claude...');
  const d = await desk.cycle();

  if (d.snapshot) {
    const s = d.snapshot;
    console.log(`\nWallet   ${s.balances.USDC} USDC + ${s.balances.WETH} WETH (WETH $${s.wethUsd}) = $${s.usd.total}`);
    console.log(`Split    WETH ${s.wethSharePct}% (target ${s.targetSharePct}%), spent in the last 24h $${s.spentTodayUsd}`);
  }
  if (d.llm) console.log(`LLM      ${d.llm.model}, ${d.llm.source}, ${d.llm.ms} ms${d.llm.error ? `, error: ${d.llm.error}` : ''}`);
  if (d.proposal) {
    const p = d.proposal;
    console.log(`Proposal ${p.action.toUpperCase()}${p.action === 'trade' ? ` ${p.amountIn} ${p.tokenIn}, ${p.slices} slices / ${p.deadlineSec}s, max ${p.maxSlippageBps} bps` : ''}`);
    console.log(`Reason   ${p.reason}`);
  }
  if (d.guardrails) {
    console.log(`Guards   ${d.guardrails.verdict.toUpperCase()} (${d.guardrails.summary})`);
    for (const c of d.guardrails.checks.filter((c) => !c.pass)) console.log(`         FAIL ${c.name}: ${c.detail}`);
  }
  console.log(`Action   ${d.action.type}${d.action.type === 'execution_started' ? ` ${d.action.executionId}` : 'message' in d.action ? `: ${d.action.message}` : ''}`);

  let receipt = null;
  if (d.action.type === 'execution_started') {
    const id = d.action.executionId;
    console.log('\nExecuting on Uniswap (Base Sepolia)...');
    let shown = -1;
    uniswap.jobs.on('update', (v: JobView) => {
      if (v.id !== id || !v.lastSlice || v.lastSlice.index === shown) return;
      shown = v.lastSlice.index;
      console.log(`  slice ${v.lastSlice.index + 1}/${v.slices}: ${v.lastSlice.status}${v.lastSlice.txUrl ? `  ${v.lastSlice.txUrl}` : ''}`);
    });
    await uniswap.jobs.idle();
    const job = uniswap.jobs.get(id)!;
    receipt = job.receipt;
    console.log(`Outcome  ${job.view.state}, ${job.view.outcome ?? '-'}: ${job.view.filledIn} ${job.view.tokenIn} -> ${job.view.filledOut} ${job.view.tokenOut}${job.view.error ? ` (${job.view.error})` : ''}`);
    if (receipt) console.log(`Receipt  ${receipt.id}  SHA-256 ${receipt.hash.value}`);
  }

  const final = desk.get(d.id)!;
  console.log(`\nDecision ${final.id}  SHA-256 ${final.hash.value}  (${verifyDecision(final).ok ? 'verifies' : 'DOES NOT VERIFY'})`);
  const dir = path.resolve('data', 'desk-runs');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${final.id}.json`);
  fs.writeFileSync(file, JSON.stringify({ decision: final, receipt }, null, 2));
  console.log(`Saved    ${file}`);
  await db.close();
}

main().catch((e) => {
  console.error(`\nFAILED: ${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
});
