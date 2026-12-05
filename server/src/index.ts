import { loadConfig } from './config.js';
import { buildApp } from './app.js';
import pino from 'pino';
import { Store } from './store/Store.js';
import { ExecutionManager } from './engine/ExecutionManager.js';
import { Accounts } from './users/Accounts.js';
import { StrikeExchange } from './strike/StrikeExchange.js';
import { ApiKeys } from './users/ApiKeys.js';
import { openDocStore, scoped } from './db/DocStore.js';
import { Idempotency } from './api/idempotency.js';
import { Webhooks } from './webhooks/Webhooks.js';
import { uniswapFromEnv } from './uniswap/setup.js';
import { deskFromEnv } from './desk/setup.js';
import { x402FromEnv } from './x402/setup.js';
import { erc8004FromEnv } from './erc8004/setup.js';

async function main() {
  const config = loadConfig();
  const logger = pino({ level: config.production ? 'info' : 'debug' });
  const db = await openDocStore(config, logger);
  const store = await Store.open(db, (err, id) => logger.error({ err: err.message, exec: id }, 'failed to save execution'));
  const accounts = new Accounts(config, logger.child({ mod: 'accounts' }), db);
  await accounts.init();
  const apiKeys = new ApiKeys(db, scoped(config.env, 'api-keys'), Date.now, (err) => logger.error({ err: err.message }, 'failed to save API key'));
  await apiKeys.init();
  const idempotency = new Idempotency(db, scoped(config.env, 'idempotency'), Date.now, (err) => logger.error({ err: err.message }, 'failed to save idempotency key'));
  await idempotency.init();
  const webhooks = new Webhooks(db, scoped(config.env, 'webhooks'), logger.child({ mod: 'webhooks' }), { masterKeyHex: config.masterKey, allowInsecure: !config.production });
  await webhooks.init();
  const exchange = new StrikeExchange(config, accounts, logger);
  const manager = new ExecutionManager(config, exchange, store, logger.child({ mod: 'exec' }));
  await exchange.start();
  // Uniswap venue (Base Sepolia). A setup problem turns the venue off; it never stops Strike.
  const uniLog = logger.child({ mod: 'uniswap' });
  const uniswap = await uniswapFromEnv(process.env, db, (m) => uniLog.info(m)).catch((err) => {
    uniLog.error({ err: (err as Error).message }, 'Uniswap venue off');
    return null;
  });
  // x402 "upto" fees for executions. Off unless X402_PAY_TO is set.
  const x402Log = logger.child({ mod: 'x402' });
  let x402: ReturnType<typeof x402FromEnv> = null;
  try {
    x402 = x402FromEnv(process.env, uniswap, db, (m) => x402Log.info(m));
  } catch (err) {
    x402Log.error({ err: (err as Error).message }, 'x402 off');
  }
  // ERC-8004: registration file, and the Desk's ratings of paid executions (ERC8004_FEEDBACK=true).
  const ercLog = logger.child({ mod: 'erc8004' });
  const erc8004 = await erc8004FromEnv(process.env, db, (m) => ercLog.info(m)).catch((err) => {
    ercLog.error({ err: (err as Error).message }, 'ERC-8004 off');
    return null;
  });
  // Argus Desk (buyer agent). Off unless configured; the loop runs only with DESK_ENABLED=true.
  // With X402_DESK_PAYS=true it pays for each execution through /x402/execute.
  const deskLog = logger.child({ mod: 'desk' });
  const deskPayer = x402?.deskPayer;
  const desk = await deskFromEnv(process.env, uniswap, db, (m) => deskLog.info(m), {
    ...(deskPayer ? { startExecution: (r) => deskPayer.start(r) } : {}),
    ...(erc8004?.rater ? { rate: (id, view, receipt) => erc8004.rater!.rate(id, view, receipt) } : {}),
  }).catch((err) => {
    deskLog.error({ err: (err as Error).message }, 'Desk off');
    return null;
  });
  const app = await buildApp(config, { exchange, manager, store, accounts, apiKeys, idempotency, webhooks, uniswap: uniswap ?? undefined, desk: desk ?? undefined, deskApprovalToken: process.env.DESK_APPROVAL_TOKEN?.trim() || undefined, x402: x402?.executions, erc8004: erc8004 ?? undefined });

  if (!config.liveConfigured) app.log.warn(config.liveNotConfiguredReason);

  // Never crash on a stray async error; log it and keep serving.
  process.on('unhandledRejection', (err) => app.log.error({ err }, 'unhandled rejection'));
  process.on('uncaughtException', (err) => app.log.error({ err }, 'uncaught exception'));

  await app.listen({ port: config.port, host: '0.0.0.0' });
  // After listen: a paying Desk calls this server's own /x402/execute.
  if (desk && process.env.DESK_ENABLED?.trim() === 'true') desk.start();
  shutdownHook = async () => {
    desk?.stop();
    await manager.shutdown();
    if (uniswap?.jobs.busy) await Promise.race([uniswap.jobs.idle(), new Promise((r) => setTimeout(r, 3000))]);
    exchange.stop();
    accounts.stop();
    webhooks.stop();
    await app.close();
    await db.close();
  };
  app.log.info(`Argus on ${config.env} (${config.symbol}) via ${exchange.name} at http://localhost:${config.port}`);
}

let shutdownHook: (() => Promise<void>) | null = null;
const shutdown = () => {
  // Cancel working orders before exiting; give up after 5 s.
  setTimeout(() => process.exit(0), 5000).unref();
  void (shutdownHook?.() ?? Promise.resolve()).finally(() => process.exit(0));
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
