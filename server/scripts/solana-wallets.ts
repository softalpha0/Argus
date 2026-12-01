/**
 * Creates the two Solana devnet test wallets for selling and buying the risk check over x402, and saves their secret
 * keys into ../.env. Only the public addresses are printed. Run once; existing wallets are kept.
 *   X402_SOLANA_BUYER_SECRET   - a test buyer (pays for a risk check with devnet USDC)
 *   ARGUS_SOLANA_RECEIVER_SECRET - Argus's receiving wallet (put only its PUBLIC address on the server)
 * Usage: npm run solana:wallets -w server
 */
import fs from 'node:fs';
import path from 'node:path';
import { generateKeyPairSync } from 'node:crypto';

const ENV = path.resolve(import.meta.dirname, '../../.env');
const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function b58(bytes: Uint8Array): string {
  let n = BigInt('0x' + Buffer.from(bytes).toString('hex'));
  let out = '';
  while (n > 0n) { out = ALPHABET[Number(n % 58n)] + out; n /= 58n; }
  for (const b of bytes) { if (b === 0) out = '1' + out; else break; }
  return out;
}
function newWallet() {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const priv = privateKey.export({ format: 'der', type: 'pkcs8' }).subarray(-32);
  const pub = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32);
  return { secret: b58(Buffer.concat([priv, pub])), address: b58(pub) };
}
export function addressOf(secret: string): string {
  // The last 32 of the 64 secret bytes are the public key.
  let n = 0n;
  for (const c of secret) n = n * 58n + BigInt(ALPHABET.indexOf(c));
  const hex = n.toString(16).padStart(128, '0');
  return b58(Buffer.from(hex.slice(64), 'hex'));
}

let env = fs.existsSync(ENV) ? fs.readFileSync(ENV, 'utf8') : '';
const get = (k: string) => env.match(new RegExp(`^${k}=(.+)$`, 'm'))?.[1]?.trim();
const out: string[] = [];
for (const [key, label] of [['X402_SOLANA_BUYER_SECRET', 'Test buyer'], ['ARGUS_SOLANA_RECEIVER_SECRET', 'Argus receiving wallet']] as const) {
  let secret = get(key);
  if (!secret) {
    const w = newWallet();
    secret = w.secret;
    env += `${env.endsWith('\n') || !env ? '' : '\n'}${key}=${secret}\n`;
    out.push(`${label}: created`);
  } else out.push(`${label}: already in .env`);
  out.push(`  address: ${addressOf(secret)}`);
}
fs.writeFileSync(ENV, env);
console.log(out.join('\n'));
console.log('\nSecret keys were saved to .env only (never share them).');
console.log('Next: get devnet USDC for BOTH addresses at https://faucet.circle.com (choose Solana Devnet).');
console.log('Then set X402_SELL_SOLANA_PAY_TO=<Argus receiving wallet address> on the server (Render).');
