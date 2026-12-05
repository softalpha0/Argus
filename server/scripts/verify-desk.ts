// Check saved Argus Desk runs (files written by desk:once: { decision, receipt }).
// For each file: recompute the decision's SHA-256, recompute the receipt's SHA-256 (if there is one),
// and check that the decision's outcome points at that exact receipt.
//
//   npm run verify:desk -w server -- ../evidence/desk/*.json
//   npm run verify:desk -w server -- ../evidence/desk          (every .json in a folder)

import fs from 'node:fs';
import path from 'node:path';
import { verifyDecision, type DeskDecision } from '../src/desk/log.js';
import { verifyReceipt, type AmmReceipt } from '../src/uniswap/receipt.js';

const args = process.argv.slice(2);
if (!args.length) {
  console.error('Usage: npm run verify:desk -w server -- <run.json | folder> [...]');
  process.exit(1);
}

const files = args.flatMap((a) =>
  fs.statSync(a).isDirectory()
    ? fs.readdirSync(a).filter((f) => f.startsWith('dsk_') && f.endsWith('.json')).sort().map((f) => path.join(a, f))
    : [a],
);

let bad = 0;
for (const file of files) {
  const { decision, receipt } = JSON.parse(fs.readFileSync(file, 'utf8')) as { decision: DeskDecision; receipt: AmmReceipt | null };
  const problems: string[] = [];

  const d = verifyDecision(decision);
  if (!d.ok) problems.push(`decision hash: stored ${d.expected}, computed ${d.actual}`);

  if (receipt) {
    const r = verifyReceipt(receipt);
    if (!r.ok) problems.push(`receipt hash: stored ${r.expected}, computed ${r.actual}`);
    if (decision.action.type !== 'execution_started' || decision.action.executionId !== receipt.id)
      problems.push(`receipt ${receipt.id} does not belong to this decision`);
    if (decision.outcome?.receiptHash !== receipt.hash.value) problems.push('decision outcome does not point at this receipt hash');
  } else if (decision.action.type === 'execution_started') {
    problems.push('decision started an execution but the file has no receipt');
  }

  const what =
    decision.action.type === 'execution_started'
      ? `traded (${decision.outcome?.outcome ?? 'no outcome'})`
      : decision.action.type === 'none'
        ? (decision.guardrails?.verdict.replace('_', ' ') ?? decision.proposal?.action ?? 'none')
        : decision.action.type.replace(/_/g, ' ');
  console.log(`${problems.length ? 'FAIL' : 'OK  '} ${decision.id}  ${what.padEnd(16)} decision ${decision.hash.value.slice(0, 12)}…${receipt ? `  receipt ${receipt.hash.value.slice(0, 12)}…` : ''}`);
  for (const p of problems) console.log(`       ${p}`);
  if (problems.length) bad++;
}

console.log(bad ? `\n${bad} of ${files.length} file(s) FAILED: changed after they were made.` : `\nAll ${files.length} file(s) match their hashes.`);
process.exit(bad ? 2 : 0);
