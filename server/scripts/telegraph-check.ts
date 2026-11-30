/**
 * Runs one full Telegraph consensus check, exactly as Argus does before an order: asks the top-ranked miners
 * for the USD price in parallel (one $0.01 x402 payment each), takes the median, drops outliers and compares it
 * with Strike's mid. Usage: npm run telegraph:check -w server [-- ETH]
 */
import pino from 'pino';
import { Decimal } from 'decimal.js';
import { loadConfig } from '../src/config.js';
import { TelegraphPriceCheck } from '../src/telegraph/Telegraph.js';

const config = loadConfig();
if (!config.telegraph.privateKey) {
  console.error('Set TELEGRAPH_PRIVATE_KEY in .env (a fresh test wallet funded with Base Sepolia USDC).');
  process.exit(1);
}
const asset = (process.argv[2] ?? config.symbol.split('-')[0]!).toUpperCase();
const symbol = `${asset}-USD`;

const snap = (await (await fetch(`${config.hosts.rest}/v2/l3/snapshot?symbol=${symbol}`)).json()) as {
  bids?: { price: string }[];
  asks?: { price: string }[];
};
const bid = snap.bids?.[0]?.price;
const ask = snap.asks?.[0]?.price;
const mid = bid && ask ? new Decimal(bid).plus(ask).div(2) : new Decimal((bid ?? ask)!);
console.log(`Strike ${config.env} ${symbol}: bid ${bid ?? '-'} / ask ${ask ?? '-'} -> reference ${mid.toFixed(2)}${bid && ask ? '' : ' (one-sided book)'}`);
console.log(`Asking the top ${config.telegraph.quorum} Telegraph miners (limit ${config.telegraph.maxDeviationBps} bps, outliers past ${config.telegraph.outlierBps} bps)...\n`);

const pc = new TelegraphPriceCheck({ ...config.telegraph, logFile: null }, pino({ level: 'warn' }));
const c = await pc.check(symbol, mid);
for (const a of c.answers) {
  const flag = c.outliers.includes(a.minerId ?? a.requestedMinerId ?? '') ? '  OUTLIER' : '';
  console.log(`  miner ${a.requestedMinerId ?? 'auto'} ${a.minerName ?? ''}: ${a.price ?? a.error}  cost $${a.costUsd ?? 0}  receipt ${a.receiptHash ?? '-'}${flag}`);
}
console.log(`\nConsensus: ${c.consensus}  price ${c.consensusPrice ?? '-'}  (${c.quorum.agreeing} of ${c.quorum.asked} agree)`);
console.log(`Gap to Strike: ${c.deviationBps ?? '-'} bps  ->  ${c.status.toUpperCase()}${c.reason ? `: ${c.reason}` : ''}`);
console.log(`Paid: $${c.totalCostUsd.toFixed(2)} for ${c.answers.filter((a) => a.ok).length} answers`);
