/**
 * Submit Argus Price Miner (registration 6262) to Telegraph Hackathon Season II.
 *
 *   npm run hackathon:miner -w server              (submit)
 *   npm run hackathon:miner -w server -- --dry-run (print what would be sent)
 *   npm run hackathon:miner -w server -- --edit ID (update an existing entry)
 *
 * No private key is used. The script opens a local page with one Sign button; MetaMask (with the
 * wallet that registered the miner) signs the exact message. --paste signs elsewhere and pastes instead.
 * It checks the signature locally before sending anything.
 * Contact details come from HACKATHON_CONTACT_NAME, HACKATHON_CONTACT_EMAIL and HACKATHON_DISCORD
 * in .env, or are asked for. Nothing is written to disk.
 */
import { createInterface } from 'node:readline/promises';
import { createServer } from 'node:http';
import { exec } from 'node:child_process';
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

// Signing: a local page asks MetaMask to sign the exact message (no copy and paste). --paste keeps the manual way.
let signature: `0x${string}`;
if (args.includes('--paste')) {
  console.log(`\nSign this exact message (6 lines) with ${MINER_OWNER}, then paste the signature. You have 10 minutes.\n`);
  console.log(message + '\n');
  signature = (await ask('Paste the signature (starts with 0x)')) as `0x${string}`;
  rl.close();
} else {
  rl.close();
  signature = await signInBrowser(message);
}
if (!/^0x[0-9a-fA-F]{130}$/.test(signature)) {
  console.error('That does not look like a signature (0x followed by 130 hex characters).');
  process.exit(1);
}
const valid = await verifyMessage({ address: MINER_OWNER, message, signature }).catch(() => false);
if (!valid) {
  console.error(`The signature is not from ${MINER_OWNER} over this exact message. Make sure MetaMask is on the miner's wallet, then run the script again.`);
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

/** Serves a one-button page on 127.0.0.1 that asks the browser wallet to personal_sign the message, and returns the signature. */
function signInBrowser(msg: string): Promise<`0x${string}`> {
  const hex = '0x' + Buffer.from(msg, 'utf8').toString('hex');
  const page = `<!doctype html><meta charset="utf-8"><title>Sign the Argus miner entry</title>
<body style="font:16px system-ui;background:#07090a;color:#e8efe9;max-width:640px;margin:60px auto;padding:0 16px">
<h1 style="font-size:22px">Sign the hackathon entry for miner 6262</h1>
<p>Use the wallet <b>${MINER_OWNER}</b>. MetaMask will show this message:</p>
<pre style="background:#111816;padding:14px;border-radius:8px;white-space:pre-wrap">${msg.replace(/</g, '&lt;')}</pre>
<button id="b" style="font:600 18px system-ui;padding:12px 28px;border:0;border-radius:8px;background:#2fd39a;color:#07090a;cursor:pointer">Sign</button>
<p id="s"></p>
<script>
const s = document.getElementById('s');
document.getElementById('b').onclick = async () => {
  try {
    if (!window.ethereum) { s.textContent = 'No wallet found. Open this page in the browser where MetaMask is installed.'; return; }
    const [acct] = await window.ethereum.request({ method: 'eth_requestAccounts' });
    if (acct.toLowerCase() !== '${MINER_OWNER}') { s.textContent = 'MetaMask is on ' + acct + '. Switch to ${MINER_OWNER} in MetaMask, then press Sign again.'; return; }
    s.textContent = 'Check MetaMask and press Confirm...';
    const sig = await window.ethereum.request({ method: 'personal_sign', params: ['${hex}', acct] });
    await fetch('/sig', { method: 'POST', body: sig });
    s.textContent = 'Signed. Go back to PowerShell; you can close this tab.';
  } catch (e) { s.textContent = 'Not signed: ' + (e.message || e); }
};
</script>`;
  return new Promise((resolve) => {
    const server = createServer((req, res) => {
      if (req.method === 'POST' && req.url === '/sig') {
        let body = '';
        req.on('data', (c) => (body += c));
        req.on('end', () => {
          res.end('ok');
          const sig = body.trim();
          if (/^0x[0-9a-fA-F]{130}$/.test(sig)) {
            server.close();
            resolve(sig as `0x${string}`);
          }
        });
        return;
      }
      res.setHeader('content-type', 'text/html; charset=utf-8');
      res.end(page);
    });
    server.listen(5199, '127.0.0.1', () => {
      const link = 'http://127.0.0.1:5199';
      console.log(`\nA page is opening in your browser: ${link}`);
      console.log('Press the green Sign button there and confirm in MetaMask. (If no page opens, paste that link into the browser.)');
      console.log('Waiting for the signature... (you have 10 minutes; Ctrl+C to stop)\n');
      const cmd = process.platform === 'win32' ? `start "" "${link}"` : process.platform === 'darwin' ? `open "${link}"` : `xdg-open "${link}"`;
      exec(cmd, () => undefined);
    });
  });
}
