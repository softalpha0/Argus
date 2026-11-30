/**
 * One paid Telegraph lookup, printed in full. Use it to prove the wallet, USDC and
 * x402 payment work, or to see what a miner returns for an Intent.
 *
 *   npm run telegraph:ask -w server                                   (CRYPTO_PRICE_USD, BTC)
 *   npm run telegraph:ask -w server -- ETH
 *   npm run telegraph:ask -w server -- --intent LIQUIDITY_DEPTH_VERIFY_GENERAL --param pool=BTC-USD --param chain=coinbase --miner 190139
 */
import { wrapFetchWithPaymentFromConfig, decodePaymentResponseHeader } from '@x402/fetch';
import { ExactEvmScheme } from '@x402/evm';
import { privateKeyToAccount } from 'viem/accounts';
import { BASE_SEPOLIA, BASE_SEPOLIA_USDC, PRICE_INTENT } from '../src/telegraph/Telegraph.js';

const key = process.env.TELEGRAPH_PRIVATE_KEY?.trim();
if (!key || !/^0x[0-9a-fA-F]{64}$/.test(key)) {
  console.error('Set TELEGRAPH_PRIVATE_KEY in .env (0x followed by 64 hex characters). Use a fresh test wallet only.');
  process.exit(1);
}
const node = (process.env.TELEGRAPH_NODE_URL?.trim() || 'https://devnode.telegraphprotocol.com').replace(/\/$/, '');
// Flags: --intent NAME, --param key=value (repeatable), --miner ID. A bare word is the price symbol.
const args = process.argv.slice(2);
let intent = PRICE_INTENT;
let minerId: string | null = null;
const params: Record<string, string> = {};
let symbol = 'BTC';
for (let i = 0; i < args.length; i++) {
  const a = args[i]!;
  if (a === '--intent') intent = args[++i]!;
  else if (a === '--miner') minerId = args[++i]!;
  else if (a === '--param') {
    const [k, ...v] = args[++i]!.split('=');
    params[k!] = v.join('=');
  } else symbol = a.toUpperCase();
}
if (intent === PRICE_INTENT && !Object.keys(params).length) params.symbol = symbol;
const account = privateKeyToAccount(key as `0x${string}`);

const paidFetch = wrapFetchWithPaymentFromConfig(fetch, {
  schemes: [{ network: BASE_SEPOLIA, client: new ExactEvmScheme(account) }],
  spendControls: { allowedAssets: [{ network: BASE_SEPOLIA, asset: BASE_SEPOLIA_USDC, maxAmountPerPayment: '20000' }] },
});

console.log(`Payer wallet: ${account.address}`);
console.log(`Asking ${node} for ${intent} ${JSON.stringify(params)}${minerId ? ` from miner ${minerId}` : ' (auto-routed)'} (max $0.02)...\n`);

const started = Date.now();
const res = await paidFetch(`${node}/engine/v1/ask${minerId ? `/${encodeURIComponent(minerId)}` : ''}`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ intent, params }),
});
const text = await res.text();
console.log(`Status: ${res.status} in ${Date.now() - started} ms`);
try {
  console.log('Body:', JSON.stringify(JSON.parse(text), null, 2));
} catch {
  console.log('Body:', text);
}

const receipt = res.headers.get('x-telegraph-receipt');
if (receipt) console.log('\nTelegraph receipt:', JSON.stringify(JSON.parse(Buffer.from(receipt, 'base64').toString('utf8')), null, 2));
const payment = res.headers.get('payment-response');
if (payment) console.log('\nPayment settled:', JSON.stringify(decodePaymentResponseHeader(payment), null, 2));
if (!res.ok) process.exit(1);
