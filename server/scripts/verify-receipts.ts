/**
 * Re-checks every Telegraph payment Argus recorded against the Telegraph node: fetches each signal
 * (GET /engine/v1/signal/{hash}) and checks that it exists, that the node's commitment check passed, and that the
 * intent, miner and value match the ledger. Prints a pass/fail table; exits 1 if any answer fails.
 * Usage: npm run telegraph:verify -w server [-- --limit 50]
 * Reads the same store as the server (DATABASE_URL, or files under DATA_DIR).
 */
import pino from 'pino';
import { loadConfig } from '../src/config.js';
import { openDocStore, scoped } from '../src/db/DocStore.js';
import { TelegraphLedger } from '../src/telegraph/Ledger.js';
import { verifySignal } from '../src/telegraph/verify.js';

const config = loadConfig();
const logger = pino({ level: 'warn' });
const i = process.argv.indexOf('--limit');
const limit = i > 0 ? Number(process.argv[i + 1]) : 1000;

const db = await openDocStore(config, logger);
const ledger = new TelegraphLedger(db, scoped(config.env, 'telegraph-checks'), logger);
await ledger.init();
const rows = ledger
  .list(limit)
  .flatMap((e) => e.answers.filter((a) => a.signalHash).map((a) => ({ e, a })))
  .reverse();
if (!rows.length) {
  console.log(`No paid Telegraph answers recorded yet for Strike ${config.env}. Run a paper order first.`);
  process.exit(0);
}
console.log(`Verifying ${rows.length} paid answers against ${config.telegraph.nodeUrl} ...\n`);
const pad = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + '…' : s.padEnd(n));
console.log([pad('when (UTC)', 20), pad('check', 10), pad('miner', 22), pad('value', 16), pad('signal', 14), 'result'].join(' '));
let failed = 0;
let unreachable = 0;
// A few at a time, to be gentle with the node.
for (let k = 0; k < rows.length; k += 4) {
  const batch = rows.slice(k, k + 4);
  const results = await Promise.all(batch.map(({ e, a }) => verifySignal(config.telegraph.nodeUrl, { signalHash: a.signalHash!, intent: e.intent, minerId: a.minerId, value: a.value })));
  results.forEach((r, j) => {
    const { e, a } = batch[j]!;
    if (r.unreachable) unreachable++;
    else if (!r.ok) failed++;
    console.log(
      [
        pad(new Date(e.at).toISOString().slice(0, 19).replace('T', ' '), 20),
        pad(e.kind, 10),
        pad(`${a.minerId ?? '?'} ${a.minerName ?? ''}`, 22),
        pad(a.value ?? '-', 16),
        pad(a.signalHash!, 14),
        r.ok
          ? `PASS (node value ${r.nodeValue ?? 'n/a'}, verified ${r.verified ?? 'n/a'})`
          : r.unreachable
            ? `NOT CHECKED: ${r.error}`
            : `FAIL: ${r.error}`,
      ].join(' '),
    );
  });
}
const s = ledger.summary();
const passed = rows.length - failed - unreachable;
if (unreachable) console.log(`\n${unreachable} answer(s) could not be checked because the node didn't answer in time; run this again to check them.`);
console.log(`\n${passed} of ${rows.length} answers verified, ${failed} failed. ${s.paidRequests} paid requests, $${s.spentUsd.toFixed(2)} test USDC in total.`);
await db.close();
// 1: a real mismatch. 2: only some answers could not be checked.
process.exit(failed ? 1 : unreachable ? 2 : 0);
