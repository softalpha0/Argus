/**
 * Buys one Argus risk check over x402, like any agent would: no API key, just a payment. Then checks the answer
 * against Telegraph's record before trusting it.
 *   Base Sepolia (default): pays from TELEGRAPH_PRIVATE_KEY's wallet in test USDC.
 *   --solana: pays from X402_SOLANA_BUYER_SECRET's wallet in Solana devnet USDC (create it with npm run solana:wallets).
 * Usage: npm run x402:buy -w server [-- ETH-USD buy 0.05] [-- --solana]
 */
import { wrapFetchWithPaymentFromConfig, decodePaymentResponseHeader } from '@x402/fetch';
import { ExactEvmScheme } from '@x402/evm';
import { ExactSvmScheme, toClientSvmSigner, USDC_DEVNET_ADDRESS } from '@x402/svm';
import { createKeyPairSignerFromBytes } from '@solana/kit';
import { privateKeyToAccount } from 'viem/accounts';
import { evaluateDelivery } from '../src/telegraph/evaluate.js';

const BASE_SEPOLIA = 'eip155:84532';
const BASE_SEPOLIA_USDC = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';
const SOLANA_DEVNET = 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1';
const ARGUS = (process.env.ARGUS_URL?.trim() || 'https://tradeargusio.xyz').replace(/\/$/, '');
const NODE = process.env.TELEGRAPH_NODE_URL?.trim() || 'https://devnode.telegraphprotocol.com';
const args = process.argv.slice(2);
const solana = args.includes('--solana');
const [symbol = 'ETH-USD', side = 'buy', size = '0.05'] = args.filter((a) => !a.startsWith('-'));
const MAX = '100000'; // never pay more than $0.10 for one check

function b58decode(s: string): Uint8Array {
  const A = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  let n = 0n;
  for (const c of s) { const i = A.indexOf(c); if (i < 0) throw new Error('not base58'); n = n * 58n + BigInt(i); }
  const hex = n.toString(16).padStart(128, '0');
  return Uint8Array.from(Buffer.from(hex, 'hex'));
}

let paidFetch: typeof fetch;
if (solana) {
  const secret = process.env.X402_SOLANA_BUYER_SECRET?.trim();
  if (!secret) { console.error('Set X402_SOLANA_BUYER_SECRET in .env (run: npm run solana:wallets -w server)'); process.exit(1); }
  const signer = toClientSvmSigner(await createKeyPairSignerFromBytes(b58decode(secret)));
  console.log(`Paying from Solana devnet wallet ${signer.address}`);
  paidFetch = wrapFetchWithPaymentFromConfig(fetch, {
    schemes: [{ network: SOLANA_DEVNET, client: new ExactSvmScheme(signer) }],
    spendControls: { allowedAssets: [{ network: SOLANA_DEVNET, asset: USDC_DEVNET_ADDRESS, maxAmountPerPayment: MAX }] },
  });
} else {
  const key = process.env.TELEGRAPH_PRIVATE_KEY?.trim();
  if (!key) { console.error('Set TELEGRAPH_PRIVATE_KEY in .env'); process.exit(1); }
  const account = privateKeyToAccount(key as `0x${string}`);
  console.log(`Paying from Base Sepolia wallet ${account.address}`);
  paidFetch = wrapFetchWithPaymentFromConfig(fetch, {
    schemes: [{ network: BASE_SEPOLIA, client: new ExactEvmScheme(account) }],
    spendControls: { allowedAssets: [{ network: BASE_SEPOLIA, asset: BASE_SEPOLIA_USDC, maxAmountPerPayment: MAX }] },
  });
}

console.log(`Buying a risk check: ${side} ${size} ${symbol} from ${ARGUS}/x402/risk-check\n`);
const res = await paidFetch(`${ARGUS}/x402/risk-check`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ symbol, side, size, maxSlippageBps: 10 }) });
const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
if (!res.ok) { console.error(`Failed (${res.status}):`, JSON.stringify(body)); process.exit(1); }
const pr = res.headers.get('payment-response');
const settled = pr ? (decodePaymentResponseHeader(pr) as { transaction?: string; network?: string; payer?: string }) : null;
console.log(`Verdict: ${body.verdict}`);
for (const r of (body.reasons as string[]) ?? []) console.log(`  - ${r}`);
if (settled?.transaction) {
  const link = settled.network === SOLANA_DEVNET ? `https://explorer.solana.com/tx/${settled.transaction}?cluster=devnet` : `https://sepolia.basescan.org/tx/${settled.transaction}`;
  console.log(`\nPaid on ${settled.network}: ${settled.transaction}\n  ${link}`);
}
const ev = await evaluateDelivery(NODE, body);
console.log(`\nChecked against Telegraph (${ev.node}):`);
for (const c of ev.checks) console.log(`  ${c.ok === true ? 'PASS' : c.ok === false ? 'FAIL' : '----'}  ${c.name.padEnd(9)} ${c.detail}`);
console.log(`${ev.decision.toUpperCase()}: ${ev.summary}`);
