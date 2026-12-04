// Clear the Argus Desk kill switch. Run by a person after checking why executions failed.
//
//   npm run desk:reset -w server
//
// Uses the same store as the server (DATABASE_URL if set, else files under DATA_DIR).
// Restart the server afterwards: a running server keeps its halt until it restarts.

import path from 'node:path';
import pino from 'pino';
import { openDocStore } from '../src/db/DocStore.js';
import { clearHalt, readHalt } from '../src/desk/Desk.js';

async function main() {
  const db = await openDocStore(
    { databaseUrl: process.env.DATABASE_URL?.trim() || null, dataDir: path.resolve(process.env.DATA_DIR?.trim() || 'data') },
    pino({ level: 'silent' }),
  );
  const h = await readHalt(db);
  if (!h.halted) {
    console.log(`Desk is not halted (failed executions in a row: ${h.consecutiveFailures}). Nothing to clear.`);
  } else {
    console.log(`Desk halted at ${h.at}: ${h.reason}`);
    await clearHalt(db);
    console.log('Kill switch cleared. Restart the server to run the loop again.');
  }
  await db.close();
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
