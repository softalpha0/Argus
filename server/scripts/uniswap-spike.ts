// Phase 1 spike: one small swap on Base Sepolia through the Uniswap Trading API.
// Flow: /check_approval -> /quote -> (sign Permit2 if asked) -> /swap -> send tx with viem.
//
// Usage (from the repo root):
//   npm run spike:uniswap -w server -- --quote-only          quote only, spends nothing
//   npm run spike:uniswap -w server -- 1 usdc-weth           swap 1 USDC for WETH
//   npm run spike:uniswap -w server -- 0.0005 weth-usdc      swap 0.0005 WETH for USDC
//
// Reads from .env: EVM_RPC_URL, USDC_ADDRESS, WETH_ADDRESS, UNISWAP_API_KEY,
// DESK_PRIVATE_KEY, optional UNISWAP_API_URL, BASESCAN_URL.

import {
  createPublicClient,
  createWalletClient,
  erc20Abi,
  formatUnits,
  http,
  parseUnits,
  type Address,
  type Hex,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { baseSepolia } from 'viem/chains';

const CHAIN_ID = 84532;

function need(name: string): string {
  const v = process.env[name]?.trim();
  if (!v) {
    console.error(`Missing ${name} in .env`);
    process.exit(1);
  }
  return v;
}

const API = (process.env.UNISWAP_API_URL?.trim() || 'https://trade-api.gateway.uniswap.org/v1').replace(/\/$/, '');
const SCAN = (process.env.BASESCAN_URL?.trim() || 'https://sepolia.basescan.org').replace(/\/$/, '');
const API_KEY = need('UNISWAP_API_KEY');
const RPC = need('EVM_RPC_URL');
const USDC = need('USDC_ADDRESS') as Address;
const WETH = need('WETH_ADDRESS') as Address;
const pk = need('DESK_PRIVATE_KEY');
const account = privateKeyToAccount((pk.startsWith('0x') ? pk : `0x${pk}`) as Hex);

const args = process.argv.slice(2);
const quoteOnly = args.includes('--quote-only');
const rest = args.filter((a) => a !== '--quote-only');
const amountHuman = rest[0] ?? '1';
const direction = rest[1] ?? 'usdc-weth';
if (direction !== 'usdc-weth' && direction !== 'weth-usdc') {
  console.error('Direction must be usdc-weth or weth-usdc');
  process.exit(1);
}
const [tokenIn, tokenOut] = direction === 'usdc-weth' ? [USDC, WETH] : [WETH, USDC];

const publicClient = createPublicClient({ chain: baseSepolia, transport: http(RPC) });
const wallet = createWalletClient({ account, chain: baseSepolia, transport: http(RPC) });

async function post<T>(path: string, body: unknown): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(`${API}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': API_KEY },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    if ((res.status === 429 || res.status >= 500) && attempt < 4) {
      const wait = 2 ** attempt * 1000;
      console.log(`  ${path} -> ${res.status}, retrying in ${wait / 1000}s`);
      await new Promise((r) => setTimeout(r, wait));
      continue;
    }
    if (!res.ok) throw new Error(`${path} -> HTTP ${res.status}: ${text}`);
    return JSON.parse(text) as T;
  }
}

interface TxRequest {
  to: Address;
  from?: Address;
  data: Hex;
  value?: string;
  chainId?: number;
  gasLimit?: string;
}

async function sendTx(label: string, tx: TxRequest): Promise<Hex> {
  if (!tx.data || tx.data === '0x') throw new Error(`${label}: empty calldata, refusing to send`);
  const hash = await wallet.sendTransaction({
    to: tx.to,
    data: tx.data,
    value: BigInt(tx.value ?? '0'),
    ...(tx.gasLimit ? { gas: BigInt(tx.gasLimit) } : {}),
  });
  console.log(`  ${label} sent: ${SCAN}/tx/${hash}`);
  const receipt = await publicClient.waitForTransactionReceipt({ hash });
  if (receipt.status !== 'success') throw new Error(`${label} reverted: ${SCAN}/tx/${hash}`);
  console.log(`  ${label} confirmed in block ${receipt.blockNumber}`);
  return hash;
}

async function main() {
  const [decIn, decOut, symIn, symOut] = await Promise.all([
    publicClient.readContract({ address: tokenIn, abi: erc20Abi, functionName: 'decimals' }),
    publicClient.readContract({ address: tokenOut, abi: erc20Abi, functionName: 'decimals' }),
    publicClient.readContract({ address: tokenIn, abi: erc20Abi, functionName: 'symbol' }),
    publicClient.readContract({ address: tokenOut, abi: erc20Abi, functionName: 'symbol' }),
  ]);
  const amount = parseUnits(amountHuman, decIn);
  const [eth, balIn] = await Promise.all([
    publicClient.getBalance({ address: account.address }),
    publicClient.readContract({ address: tokenIn, abi: erc20Abi, functionName: 'balanceOf', args: [account.address] }),
  ]);

  console.log(`Wallet   ${account.address}`);
  console.log(`Balances ${formatUnits(eth, 18)} ETH, ${formatUnits(balIn, decIn)} ${symIn}`);
  console.log(`Swap     ${amountHuman} ${symIn} -> ${symOut} on Base Sepolia${quoteOnly ? ' (quote only)' : ''}`);
  if (!quoteOnly && balIn < amount) throw new Error(`Not enough ${symIn}: have ${formatUnits(balIn, decIn)}`);

  // 1. Approval (token -> Permit2). null means already approved.
  if (!quoteOnly) {
    console.log('1. /check_approval');
    const ap = await post<{ approval: TxRequest | null; cancel: TxRequest | null }>('/check_approval', {
      walletAddress: account.address,
      token: tokenIn,
      amount: amount.toString(),
      chainId: CHAIN_ID,
    });
    if (ap.cancel) await sendTx('reset approval', ap.cancel);
    if (ap.approval) await sendTx('approval', ap.approval);
    else console.log('  already approved');
  }

  // 2. Quote
  console.log('2. /quote');
  const q = await post<{
    routing: string;
    quote: { input: { amount: string }; output: { amount: string }; priceImpact?: number; gasFeeUSD?: string };
    permitData: { domain: Record<string, unknown>; types: Record<string, { name: string; type: string }[]>; values: Record<string, unknown> } | null;
  }>('/quote', {
    type: 'EXACT_INPUT',
    amount: amount.toString(),
    tokenInChainId: CHAIN_ID,
    tokenOutChainId: CHAIN_ID,
    tokenIn,
    tokenOut,
    swapper: account.address,
    slippageTolerance: 1,
    routingPreference: 'BEST_PRICE',
    protocols: ['V2', 'V3', 'V4'],
  });
  const out = BigInt(q.quote.output.amount);
  const price = Number(formatUnits(out, decOut)) / Number(amountHuman);
  console.log(`  routing ${q.routing}`);
  console.log(`  out     ${formatUnits(out, decOut)} ${symOut}  (1 ${symIn} = ${price} ${symOut})`);
  if (q.quote.priceImpact !== undefined) console.log(`  impact  ${q.quote.priceImpact}%`);
  if (q.quote.gasFeeUSD) console.log(`  gas     ~$${q.quote.gasFeeUSD}`);
  if (quoteOnly) return console.log('Quote only: nothing sent.');
  if (q.routing !== 'CLASSIC') throw new Error(`Unexpected routing ${q.routing}; only CLASSIC goes through /swap here`);

  // 3. Sign Permit2 if the quote asks for it, then build the swap.
  console.log('3. /swap');
  const body: Record<string, unknown> = { quote: q.quote };
  if (q.permitData) {
    const { EIP712Domain: _drop, ...types } = q.permitData.types;
    const typed = {
      domain: q.permitData.domain,
      types,
      primaryType: 'PermitSingle',
      message: q.permitData.values,
    };
    const signature = await wallet.signTypedData(typed as unknown as Parameters<typeof wallet.signTypedData>[0]);
    body.signature = signature;
    body.permitData = q.permitData;
    console.log('  Permit2 signed');
  }
  const sw = await post<{ swap: TxRequest }>('/swap', body);
  if (sw.swap.chainId && sw.swap.chainId !== CHAIN_ID) throw new Error(`swap tx is for chain ${sw.swap.chainId}`);

  // 4. Send it.
  console.log('4. send');
  const hash = await sendTx('swap', sw.swap);
  console.log(`\nDONE. BaseScan: ${SCAN}/tx/${hash}`);
}

main().catch((e) => {
  console.error(`\nFAILED: ${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
});
