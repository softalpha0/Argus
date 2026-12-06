/**
 * Submit Argus Price Miner (registration 6262) to Telegraph Hackathon Season II.
 *
 *   npm run hackathon:miner -w server              (submit)
 *   npm run hackathon:miner -w server -- --dry-run (print what would be sent)
 *   npm run hackathon:miner -w server -- --edit ID (update an existing entry)
 *
 * No private key is used. The script prints a message; you sign it with the wallet that
 * registered the miner (for example at https://etherscan.io/verifiedSignatures, "Sign Message")
 * and paste the signature back. It checks the signature locally before sending anything.
 * Contact details come from HACKATHON_CONTACT_NAME, HACKATHON_CONTACT_EMAIL and HACKATHON_DISCORD
 * in .env, or are asked for. Nothing is written to disk.
 */
import { createInterface } from 'node:readline/promises';
import { verifyMessage, isAddress, getAddress } from 'viem';
import { MINER_OWNER, MINER_REGISTRATION_ID, PAIRS_VARIANTS, REPO_URL, SUBMISSION_API, minerAnswers, signedMessage } from '../src/hackathon/submission.js';

const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const editIdx = args.indexOf('--edit');
const editId = editIdx >= 0 ? args[editIdx + 1] : undefined;

const rl = createInterface({ input: process.stdin, output: process.stdout });
const ask = async (q: string, fallback?: string) => ((await rl.question(fallback ? `${q} [${fallback}]: ` : `${q}: `)).trim() || fallback || '');

const contact = {
  contactName: process.env.HACKATHON_CONTACT_NAME?.trim() || (dryRun ? 'Your name' : await ask('Contact name')),
  contactEmail: process.env.HACKATHON_CONTACT_EMAIL?.trim() || (dryRun ? 'you@example.com' : await ask('Contact email')),
  discordUsername: process.env.HACKATHON_DISCORD?.trim() || (dryRun ? 'your_discord' : await ask('Discord username')),
};
const demoUrl = process.env.HACKATHON_MINER_DEMO_URL?.trim() || undefined;
const answers = minerAnswers({ demoUrl });

if (dryRun) {
  console.log(JSON.stringify({ ...contact, ...answers }, null, 2));
  rl.close();
  process.exit(0);
}

const account = await ask('Wallet of your Anjoman account (the one you sign in to anjoman.ai with)', MINER_OWNER);
if (!isAddress(account)) {
  console.error('That is not a wallet address.');
  process.exit(1);
}
const action = editId ? 'edit' : 'submit';
const message = signedMessage({ action, track: 'MINER', item: MINER_REGISTRATION_ID, account: getAddress(account) });

console.log(`\nSign this exact message (6 lines) with the wallet that registered miner ${MINER_REGISTRATION_ID} (${MINER_OWNER}).`);
console.log('Easiest: https://etherscan.io/verifiedSignatures -> Sign Message -> connect that wallet -> paste -> Sign -> copy the signature hash.');
console.log('You have 10 minutes.\n');
console.log('----- copy from the next line -----');
console.log(message);
console.log('----- to the line above -----\n');

const signature = (await ask('Paste the signature (starts with 0x)')) as `0x${string}`;
rl.close();
if (!/^0x[0-9a-fA-F]{130}$/.test(signature)) {
  console.error('That does not look like a signature (0x followed by 130 hex characters).');
  process.exit(1);
}
const valid = await verifyMessage({ address: MINER_OWNER, message, signature }).catch(() => false);
if (!valid) {
  console.error(`The signature is not from ${MINER_OWNER} over this exact message. Check you used the miner's wallet and copied all 6 lines, then run the script again.`);
  process.exit(1);
}
console.log('Signature checked: it is from the miner wallet. Sending...\n');

const url = editId ? `${SUBMISSION_API}/hackathon/signed/submissions/${encodeURIComponent(editId)}` : `${SUBMISSION_API}/hackathon/signed/submissions`;
// The signature covers the message, not the answers, so a field the server rejects can be adjusted and resent.
const attempts: Record<string, unknown>[] = [];
for (const pairs of PAIRS_VARIANTS) attempts.push({ ...answers, details: { pairs } });
attempts.push({ ...answers, githubUrl: REPO_URL });

for (const [i, body] of attempts.entries()) {
  const res = await fetch(url, { method: editId ? 'PATCH' : 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ message, signature, ...contact, ...body }) });
  const text = await res.text();
  if (res.ok) {
    let id: unknown;
    try {
      id = (JSON.parse(text) as { id?: unknown }).id;
    } catch {
      /* not JSON */
    }
    console.log(`Done (HTTP ${res.status}). Entry id: ${String(id ?? '(see below)')}. Keep it to edit or withdraw later.`);
    console.log(text.slice(0, 2000));
    process.exit(0);
  }
  const fieldProblem = res.status === 400 && /pairs|details|githubUrl|github/i.test(text);
  console.log(`Attempt ${i + 1}: HTTP ${res.status} ${text.slice(0, 400)}`);
  if (!fieldProblem) process.exit(1);
}
console.error('Every variant was refused. Paste the messages above (they contain no secrets) so the fields can be fixed.');
process.exit(1);
