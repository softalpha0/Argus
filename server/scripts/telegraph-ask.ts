/**
 * One paid Telegraph lookup, printed in full. Use it to prove the wallet, USDC and
 * x402 payment work before running Argus with TELEGRAPH_MODE set.
 *
 *   npm run telegraph:ask -w server            (BTC)
 *   npm run telegraph:ask -w server -- ETH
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
const symbol = (process.argv[2] ?? 'BTC').toUpperCase();
const account = privateKeyToAccount(key as `0x${string}`);

const paidFetch = wrapFetchWithPaymentFromConfig(fetch, {
  schemes: [{ network: BASE_SEPOLIA, client: new ExactEvmScheme(account) }],
  spendControls: { allowedAssets: [{ network: BASE_SEPOLIA, asset: BASE_SEPOLIA_USDC, maxAmountPerPayment: '20000' }] },
});

console.log(`Payer wallet: ${account.address}`);
console.log(`Asking ${node} for ${PRICE_INTENT} ${symbol} (max $0.02)...\n`);

const started = Date.now();
const res = await paidFetch(`${node}/engine/v1/ask`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ intent: PRICE_INTENT, params: { symbol } }),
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
