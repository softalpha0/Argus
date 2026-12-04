// Phase 1 spike: one small swap on Base Sepolia through the Uniswap Trading API.
// Flow: /check_approval -> /quote -> (sign Permit2 if asked) -> /swap -> send tx with viem.
//
// Usage (from the repo root):
//   npm run spike:uniswap -w server -- --quote-only          quote only, spends nothing
//   npm run spike:uniswap -w server -- 1 usdc-weth           swap 1 USDC for WETH
//   npm run spike:uniswap -w server -- 0.0005 weth-usdc      swap 0.0005 WETH for USDC
//   npm run spike:uniswap -w server -- --probe               try several quote variants, spends nothing
//   npm run spike:uniswap -w server -- 1 usdc-weth --direct  skip the API, swap on Uniswap v3 contracts
//   add --yes to skip the "send this transaction?" prompts
//
// Follows the Uniswap AI swap-integration skill: /swap body = the quote response spread
// (not wrapped), permitData omitted when null, chain IDs as strings, validate before send.
//
// Reads from .env: EVM_RPC_URL, USDC_ADDRESS, WETH_ADDRESS, UNISWAP_API_KEY,
// DESK_PRIVATE_KEY, optional UNISWAP_API_URL, BASESCAN_URL.
// Fallback (only used when the API cannot quote): UNISWAP_V3_QUOTER (QuoterV2) and
// UNISWAP_V3_ROUTER (SwapRouter02), copied from Uniswap's v3 Base deployments page.

import {
  createPublicClient,
  createWalletClient,
  erc20Abi,
  encodeFunctionData,
  formatUnits,
  http,
  parseAbi,
  isAddress,
  isHex,
  parseUnits,
  type Address,
  type Hex,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { baseSepolia } from 'viem/chains';
import { createInterface } from 'node:readline/promises';

const CHAIN_ID = 84532;
// Base Sepolia's Universal Router is 2.1.2 (developers.uniswap.org supported chains).
const ROUTER_VERSION = '2.1.2';
// A person runs this script and approves each transaction, so the origin is human_mediated.
const AGENT_INFO = JSON.stringify({ integration_name: 'argus', decision_origin: 'human_mediated', version: '0.1.0' });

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
function needAddress(name: string): Address {
  const v = need(name);
  if (!isAddress(v)) {
    console.error(`${name} is not a valid address`);
    process.exit(1);
  }
  return v;
}
const USDC = needAddress('USDC_ADDRESS');
const WETH = needAddress('WETH_ADDRESS');
const pk = need('DESK_PRIVATE_KEY');
const account = privateKeyToAccount((pk.startsWith('0x') ? pk : `0x${pk}`) as Hex);

const args = process.argv.slice(2);
const probe = args.includes('--probe');
const forceDirect = args.includes('--direct');
const quoteOnly = args.includes('--quote-only') || probe;
const autoYes = args.includes('--yes');
const rest = args.filter((a) => !a.startsWith('--'));
// --protocols=V3 or --protocols=V2,V3 narrows routing (default V2,V3,V4).
const protocolsArg = args.find((a) => a.startsWith('--protocols='))?.slice('--protocols='.length);
const protocols = (protocolsArg ?? 'V2,V3,V4').split(',').map((p) => p.trim().toUpperCase());
if (protocols.some((p) => !['V2', 'V3', 'V4'].includes(p))) {
  console.error('--protocols must be a comma list of V2, V3, V4');
  process.exit(1);
}
const amountHuman = rest[0] ?? '1';
if (!/^[0-9]+\.?[0-9]*$/.test(amountHuman) || Number(amountHuman) <= 0) {
  console.error('Amount must be a positive number, e.g. 1 or 0.5');
  process.exit(1);
}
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
    let res: Response;
    try {
      res = await fetch(`${API}${path}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-api-key': API_KEY,
          'x-universal-router-version': ROUTER_VERSION,
          'x-agent-info': AGENT_INFO,
        },
        body: JSON.stringify(body),
      });
    } catch (e) {
      // Network-level failure (DNS, TLS, firewall, proxy). Show the real cause.
      const cause = (e as { cause?: { code?: string; message?: string } }).cause;
      throw new Error(`${path}: could not reach ${API} (${cause?.code ?? ''} ${cause?.message ?? String(e)})`.trim());
    }
    const text = await res.text();
    // Retry: rate limit, server errors, and UpstreamTimeoutError (the only 404 the docs call retryable).
    const retryable = res.status === 429 || res.status >= 500 || text.includes('"UpstreamTimeoutError"');
    if (retryable && attempt < 4) {
      const wait = Math.min(500 * 2 ** attempt + Math.random() * 200, 10_000);
      console.log(`  ${path} -> ${res.status}, retrying in ${(wait / 1000).toFixed(1)}s`);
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

async function confirm(question: string): Promise<boolean> {
  if (autoYes) return true;
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const answer = await rl.question(`  ${question} [y/N] `);
  rl.close();
  return answer.trim().toLowerCase() === 'y';
}

// Pre-broadcast checks from the swap-integration skill.
function validateTx(label: string, tx: TxRequest): void {
  if (!tx.data || tx.data === '0x' || !isHex(tx.data)) throw new Error(`${label}: empty or invalid calldata (quote may have expired)`);
  if (!isAddress(tx.to)) throw new Error(`${label}: invalid "to" address`);
  if (tx.from && tx.from.toLowerCase() !== account.address.toLowerCase()) throw new Error(`${label}: "from" is not this wallet`);
  if (tx.chainId !== undefined && Number(tx.chainId) !== CHAIN_ID) throw new Error(`${label}: built for chain ${tx.chainId}`);
}

async function sendTx(label: string, tx: TxRequest): Promise<Hex> {
  validateTx(label, tx);
  const value = BigInt(tx.value ?? '0');
  if (!(await confirm(`Send ${label} tx to ${tx.to} on Base Sepolia (value ${formatUnits(value, 18)} ETH)?`))) {
    throw new Error(`${label} cancelled by you`);
  }
  const hash = await wallet.sendTransaction({
    to: tx.to,
    data: tx.data,
    value,
    // 20% buffer on the API's gas estimate; otherwise viem estimates.
    ...(tx.gasLimit ? { gas: (BigInt(tx.gasLimit) * 12n) / 10n } : {}),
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
  console.log(`Pools    ${protocols.join(', ')}`);
  console.log(`Swap     ${amountHuman} ${symIn} -> ${symOut} on Base Sepolia${quoteOnly ? ' (quote only)' : ''}`);
  if (!quoteOnly && balIn < amount) throw new Error(`Not enough ${symIn}: have ${formatUnits(balIn, decIn)}`);

  if (probe) return runProbe(amount, decOut, symOut);

  type ApiQuote = {
    routing: string;
    permitTransaction?: unknown;
    quote: { input: { amount: string }; output: { amount: string }; priceImpact?: number; gasFeeUSD?: string };
    permitData: { domain: Record<string, unknown>; types: Record<string, { name: string; type: string }[]>; values: Record<string, unknown> } | null;
  };
  const getQuote = () =>
    post<ApiQuote>('/quote', {
      type: 'EXACT_INPUT',
      amount: amount.toString(),
      tokenInChainId: String(CHAIN_ID),
      tokenOutChainId: String(CHAIN_ID),
      tokenIn,
      tokenOut,
      swapper: account.address,
      slippageTolerance: 1,
      routingPreference: 'BEST_PRICE',
      protocols,
    });

  // 1. Quote through the Uniswap API. If it can't route, fall back to the v3 contracts.
  if (forceDirect) return runDirect(amount, decIn, decOut, symIn, symOut, 'forced with --direct');
  console.log('1. /quote');
  let q: ApiQuote;
  try {
    q = await getQuote();
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (msg.includes('UpstreamTimeoutError') || msg.includes('NoRouteFoundError')) {
      console.log(`  API could not quote: ${msg.includes('UpstreamTimeoutError') ? 'UpstreamTimeoutError' : 'NoRouteFoundError'}`);
      return runDirect(amount, decIn, decOut, symIn, symOut, 'Uniswap API could not quote');
    }
    throw e;
  }

  // 2. Approval (token -> Permit2), then a fresh quote. null means already approved.
  if (!quoteOnly) {
    console.log('2. /check_approval');
    const ap = await post<{ approval: TxRequest | null; cancel: TxRequest | null }>('/check_approval', {
      walletAddress: account.address,
      token: tokenIn,
      amount: amount.toString(),
      chainId: CHAIN_ID,
    });
    if (ap.cancel) await sendTx('reset approval', ap.cancel);
    if (ap.approval) {
      await sendTx('approval', ap.approval);
      q = await getQuote(); // the first quote may be stale after waiting for the approval
    } else console.log('  already approved');
  }
  const out = BigInt(q.quote.output.amount);
  const price = Number(formatUnits(out, decOut)) / Number(amountHuman);
  console.log(`  routing ${q.routing}`);
  console.log(`  out     ${formatUnits(out, decOut)} ${symOut}  (1 ${symIn} = ${price} ${symOut})`);
  if (q.quote.priceImpact !== undefined) console.log(`  impact  ${q.quote.priceImpact}%`);
  if (q.quote.gasFeeUSD) console.log(`  gas     ~$${q.quote.gasFeeUSD}`);
  if (quoteOnly) return console.log('Quote only: nothing sent.');
  if (q.routing !== 'CLASSIC') throw new Error(`Unexpected routing ${q.routing}; only CLASSIC goes through /swap here`);

  // 3. Sign Permit2 if the quote asks for it, then build the swap.
  //    Body = the whole quote response spread in, minus permitData/permitTransaction.
  //    CLASSIC: signature and permitData go together, or neither is sent.
  console.log('3. /swap');
  const { permitData: _pd, permitTransaction: _pt, ...cleanQuote } = q;
  const body: Record<string, unknown> = { ...cleanQuote };
  if (q.permitData && typeof q.permitData === 'object') {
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

  // 4. Send it.
  console.log('4. send');
  const hash = await sendTx('swap', sw.swap);
  console.log(`\nDONE. BaseScan: ${SCAN}/tx/${hash}`);
}

// Fallback: quote and swap directly on Uniswap v3 (QuoterV2 + SwapRouter02).
const quoterAbi = parseAbi([
  'function quoteExactInputSingle((address tokenIn,address tokenOut,uint256 amountIn,uint24 fee,uint160 sqrtPriceLimitX96)) returns (uint256 amountOut,uint160 sqrtPriceX96After,uint32 initializedTicksCrossed,uint256 gasEstimate)',
]);
const routerAbi = parseAbi([
  'function exactInputSingle((address tokenIn,address tokenOut,uint24 fee,address recipient,uint256 amountIn,uint256 amountOutMinimum,uint160 sqrtPriceLimitX96)) payable returns (uint256 amountOut)',
]);
const SLIPPAGE_BPS = 100n;
// The Trading API's placeholder for native ETH (not a contract).
const NATIVE_ETH = '0x0000000000000000000000000000000000000000'; // 1%, same as the API path

async function runDirect(amount: bigint, decIn: number, decOut: number, symIn: string, symOut: string, why: string): Promise<void> {
  const quoter = needAddress('UNISWAP_V3_QUOTER');
  const router = needAddress('UNISWAP_V3_ROUTER');
  console.log(`Fallback: Uniswap v3 contracts (${why})`);

  // Quote every fee tier on-chain, keep the best.
  console.log('1. QuoterV2 (on-chain quote per fee tier)');
  let best: { fee: number; out: bigint } | null = null;
  for (const fee of [100, 500, 3000, 10000]) {
    try {
      const { result } = await publicClient.simulateContract({
        address: quoter,
        abi: quoterAbi,
        functionName: 'quoteExactInputSingle',
        args: [{ tokenIn, tokenOut, amountIn: amount, fee, sqrtPriceLimitX96: 0n }],
      });
      console.log(`  fee ${fee / 10000}%: ${formatUnits(result[0], decOut)} ${symOut}`);
      if (!best || result[0] > best.out) best = { fee, out: result[0] };
    } catch {
      console.log(`  fee ${fee / 10000}%: no pool`);
    }
  }
  if (!best || best.out === 0n) throw new Error('No v3 pool can fill this swap');
  const minOut = (best.out * (10_000n - SLIPPAGE_BPS)) / 10_000n;
  const price = Number(formatUnits(best.out, decOut)) / Number(formatUnits(amount, decIn));
  console.log(`  best    fee ${best.fee / 10000}%: ${formatUnits(best.out, decOut)} ${symOut} (1 ${symIn} = ${price} ${symOut})`);
  console.log(`  min out ${formatUnits(minOut, decOut)} ${symOut} (1% slippage)`);
  if (quoteOnly) return console.log('Quote only: nothing sent.');

  // Approve the router for exactly this amount if needed.
  console.log('2. approve SwapRouter02');
  const allowance = await publicClient.readContract({ address: tokenIn, abi: erc20Abi, functionName: 'allowance', args: [account.address, router] });
  if (allowance < amount) {
    const data = encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [router, amount] });
    await sendTx('approval', { to: tokenIn, from: account.address, data, value: '0', chainId: CHAIN_ID });
  } else console.log('  already approved');

  // Swap. amountOutMinimum is the price guard: if the price moved past it, the router reverts (no bad fill).
  console.log('3. exactInputSingle');
  const data = encodeFunctionData({
    abi: routerAbi,
    functionName: 'exactInputSingle',
    args: [{ tokenIn, tokenOut, fee: best.fee, recipient: account.address, amountIn: amount, amountOutMinimum: minOut, sqrtPriceLimitX96: 0n }],
  });
  const hash = await sendTx('swap', { to: router, from: account.address, data, value: '0', chainId: CHAIN_ID });
  console.log(`\nDONE (direct v3). BaseScan: ${SCAN}/tx/${hash}`);
}

// Diagnostic: send several variants of /quote and report which ones the API answers.
async function runProbe(amount: bigint, decOut: number, symOut: string): Promise<void> {
  const base = {
    type: 'EXACT_INPUT',
    amount: amount.toString(),
    tokenInChainId: String(CHAIN_ID),
    tokenOutChainId: String(CHAIN_ID),
    tokenIn,
    tokenOut,
    swapper: account.address,
    slippageTolerance: 1,
  };
  const variants: { name: string; body: Record<string, unknown>; headers?: Record<string, string | undefined> }[] = [
    { name: 'A V3, string chain ids', body: { ...base, routingPreference: 'BEST_PRICE', protocols: ['V3'] } },
    { name: 'B V3, number chain ids', body: { ...base, tokenInChainId: CHAIN_ID, tokenOutChainId: CHAIN_ID, routingPreference: 'BEST_PRICE', protocols: ['V3'] } },
    { name: 'C V3, no router header', body: { ...base, routingPreference: 'BEST_PRICE', protocols: ['V3'] }, headers: { 'x-universal-router-version': undefined } },
    { name: 'D no protocols, FASTEST', body: { ...base, routingPreference: 'FASTEST' } },
    { name: 'E V3, autoSlippage', body: { ...base, slippageTolerance: undefined, autoSlippage: 'DEFAULT', protocols: ['V3'] } },
    { name: 'F V4 only', body: { ...base, routingPreference: 'BEST_PRICE', protocols: ['V4'] } },
    // From Discord advice: rule out the wrap path and the amount size.
    { name: 'G V3, out = native ETH', body: { ...base, tokenOut: NATIVE_ETH, routingPreference: 'BEST_PRICE', protocols: ['V3'] } },
    { name: 'H V3, small amount (1/10)', body: { ...base, amount: (amount / 10n).toString(), routingPreference: 'BEST_PRICE', protocols: ['V3'] } },
  ];
  // Same pair on Base mainnet (quote only): shows whether the problem is testnet-only.
  const mUsdc = process.env.MAINNET_USDC_ADDRESS?.trim();
  const mWeth = process.env.MAINNET_WETH_ADDRESS?.trim();
  if (mUsdc && mWeth && isAddress(mUsdc) && isAddress(mWeth)) {
    const [mIn, mOut] = direction === 'usdc-weth' ? [mUsdc, mWeth] : [mWeth, mUsdc];
    const mainnet = { ...base, tokenInChainId: '8453', tokenOutChainId: '8453', tokenIn: mIn, tokenOut: mOut };
    variants.push(
      { name: 'I Base MAINNET, V3', body: { ...mainnet, routingPreference: 'BEST_PRICE', protocols: ['V3'] } },
      { name: 'J Base MAINNET, default', body: { ...mainnet, routingPreference: 'BEST_PRICE' } },
    );
  } else {
    console.log('  (set MAINNET_USDC_ADDRESS and MAINNET_WETH_ADDRESS in .env to add Base mainnet checks I and J)');
  }
  for (const v of variants) {
    const headers = Object.fromEntries(Object.entries(v.headers ?? {}).filter(([, val]) => val !== undefined)) as Record<string, string>;
    // Removing a default header: rebuild without it.
    const drop = Object.entries(v.headers ?? {}).filter(([, val]) => val === undefined).map(([k]) => k);
    try {
      const started = Date.now();
      const q = await postProbe(v.body, headers, drop);
      const out = (q as { quote?: { output?: { amount?: string } }; routing?: string });
      const amt = out.quote?.output?.amount ? formatUnits(BigInt(out.quote.output.amount), decOut) : '?';
      console.log(`  ${v.name}: OK routing ${out.routing} out ${amt} ${symOut} (${Date.now() - started} ms)`);
    } catch (e) {
      console.log(`  ${v.name}: ${e instanceof Error ? e.message.slice(0, 160) : String(e)}`);
    }
  }
}

async function postProbe(body: unknown, headers: Record<string, string>, drop: string[]): Promise<unknown> {
  const h: Record<string, string> = {
    'content-type': 'application/json',
    'x-api-key': API_KEY,
    'x-universal-router-version': ROUTER_VERSION,
    'x-agent-info': AGENT_INFO,
    ...headers,
  };
  for (const k of drop) delete h[k];
  const res = await fetch(`${API}/quote`, { method: 'POST', headers: h, body: JSON.stringify(body) });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${text}`);
  return JSON.parse(text);
}

main().catch((e) => {
  console.error(`\nFAILED: ${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
});
