/**
 * Evaluates an Argus risk-check delivery against Telegraph's own record, the way a buyer would before paying
 * (Telegraph use case #53). With no file, it takes Argus's latest real price check from the live proof page.
 * Add --tamper to change one miner's price and watch the evaluation reject it.
 * Usage: npm run telegraph:evaluate -w server [-- delivery.json] [-- --tamper]
 */
import fs from 'node:fs';
import { evaluateDelivery } from '../src/telegraph/evaluate.js';

const NODE = process.env.TELEGRAPH_NODE_URL?.trim() || 'https://devnode.telegraphprotocol.com';
const SITE = process.env.PUBLIC_URL?.trim() || 'https://tradeargusio.xyz';
const args = process.argv.slice(2);
const file = args.find((a) => !a.startsWith('-'));

interface Entry { kind: string; status: string; value: string | null; venueRef: string | null; deviationBps: string | null; limitBps: number | null; answers: { minerId: string | null; minerName: string | null; value: string | null; signalHash: string | null; receiptHash: string | null }[] }

async function latestFromSite() {
  const res = await fetch(`${SITE}/api/telegraph/checks?limit=200`);
  const { data } = (await res.json()) as { data: Entry[] };
  const e = data.find((x) => x.kind === 'pre-trade' && x.value && x.answers.filter((a) => a.value && a.signalHash).length >= 2);
  if (!e) throw new Error(`No priced check on ${SITE} yet`);
  console.log(`Latest price check from ${SITE}/#/telegraph`);
  return {
    verdict: e.status === 'pass' ? 'trade' : 'do_not_trade',
    price: {
      consensusPrice: e.value, venueMid: e.venueRef, deviationBps: e.deviationBps, maxDeviationBps: e.limitBps,
      answers: e.answers.filter((a) => a.value && a.signalHash).map((a) => ({ minerId: a.minerId, minerName: a.minerName, price: a.value, signalHash: a.signalHash, receiptHash: a.receiptHash })),
    },
  };
}

const delivery = file ? JSON.parse(fs.readFileSync(file, 'utf8')) : await latestFromSite();
if (args.includes('--tamper')) {
  const a = delivery.price?.answers?.[0] ?? delivery.price?.miners?.[0];
  if (a) { a.price = String(Number(a.price) + 250); console.log(`Tampered: changed ${a.minerName ?? a.miner}'s price to ${a.price}`); }
}
const ev = await evaluateDelivery(NODE, delivery);
console.log(`\nEvaluating against ${ev.node}\n`);
for (const r of ev.receipts) console.log(`  ${r.ok ? 'PASS' : r.unreachable ? '----' : 'FAIL'}  ${(r.minerName ?? '').padEnd(22).slice(0, 22)} ${r.statedPrice.padStart(14)}  ${r.signalHash.slice(0, 18)}…  ${r.error ?? ''}`);
console.log('');
for (const c of ev.checks) console.log(`  ${c.ok === true ? 'PASS' : c.ok === false ? 'FAIL' : '----'}  ${c.name.padEnd(9)} ${c.detail}`);
console.log(`\n${ev.decision.toUpperCase()}: ${ev.summary}`);
process.exit(ev.decision === 'accept' ? 0 : ev.decision === 'reject' ? 1 : 2);
