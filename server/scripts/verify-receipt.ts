// Recompute a receipt's SHA-256 and compare it with the hash stored in the receipt.
//   npm run verify:receipt -w server -- data/uniswap-runs/<id>.json
import fs from 'node:fs';
import { verifyReceipt, type AmmReceipt } from '../src/uniswap/receipt.js';

const file = process.argv[2];
if (!file) {
  console.error('Usage: npm run verify:receipt -w server -- <receipt.json>');
  process.exit(1);
}
const receipt = JSON.parse(fs.readFileSync(file, 'utf8')) as AmmReceipt;
const v = verifyReceipt(receipt);
console.log(`Receipt   ${receipt.id}`);
console.log(`Stored    ${v.expected}`);
console.log(`Computed  ${v.actual}`);
console.log(v.ok ? 'MATCH: the receipt has not been changed.' : 'MISMATCH: the receipt was changed after it was made.');
process.exit(v.ok ? 0 : 2);
