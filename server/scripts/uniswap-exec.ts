// Run one sliced Uniswap execution on Base Sepolia from the command line.
//
//   npm run exec:uniswap -w server -- <amount> <slices> <deadlineSec> <maxSlippageBps> [usdc-weth|weth-usdc] [--yes]
//   npm run exec:uniswap -w server -- 3 3 90 100              3 USDC -> WETH, 3 slices over 90 s, 1% limit
//
// Reads from .env: EVM_RPC_URL, USDC_ADDRESS, WETH_ADDRESS, DESK_PRIVATE_KEY, UNISWAP_V3_QUOTER,
// UNISWAP_V3_ROUTER, optional UNISWAP_API_KEY (API first, v3 fallback), BASESCAN_URL.
// Writes the receipt (argus.receipt.v1 + SHA-256) to data/uniswap-runs/<receipt id>.json.

import fs from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { createPublicClient, createWalletClient, erc20Abi, formatUnits, http, isAddress, parseUnits, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { baseSepolia } from 'viem/chains';
import { UniswapApi } from '../src/uniswap/api.js';
import { executeSliced, validatePlan, type ExecutionPlan } from '../src/uniswap/executor.js';
import { buildReceipt } from '../src/uniswap/receipt.js';
import { UniswapV3 } from '../src/uniswap/v3.js';
import { UniswapVenue } from '../src/uniswap/venue.js';

const CHAIN_ID = 84532;

function need(name: string): string {
  const v = process.env[name]?.trim();
  if (!v) {
    console.error(`Missing ${name} in .env`);
    process.exit(1);
  }
  return v;
}
function needAddress(name: string): Address {
  const v = need(name);
  if (!isAddress(v)) {
    console.error(`${name} is not a valid address`);
    process.exit(1);
  }
  return v;
}

const args = process.argv.slice(2);
const autoYes = args.includes('--yes');
const [amountStr = '3', slicesStr = '3', deadlineStr = '90', slipStr = '100', direction = 'usdc-weth'] = args.filter((a) => !a.startsWith('--'));
if (!/^[0-9]+\.?[0-9]*$/.test(amountStr) || (direction !== 'usdc-weth' && direction !== 'weth-usdc')) {
  console.error('Usage: <amount> <slices> <deadlineSec> <maxSlippageBps> [usdc-weth|weth-usdc] [--yes]');
  process.exit(1);
}

const SCAN = (process.env.BASESCAN_URL?.trim() || 'https://sepolia.basescan.org').replace(/\/$/, '');
const RPC = need('EVM_RPC_URL');
const USDC = needAddress('USDC_ADDRESS');
const WETH = needAddress('WETH_ADDRESS');
const pk = need('DESK_PRIVATE_KEY');
const account = privateKeyToAccount((pk.startsWith('0x') ? pk : `0x${pk}`) as Hex);
const [tokenIn, tokenOut] = direction === 'usdc-weth' ? [USDC, WETH] : [WETH, USDC];

const publicClient = createPublicClient({ chain: baseSepolia, transport: http(RPC) });
const wallet = createWalletClient({ account, chain: baseSepolia, transport: http(RPC) });
const apiKey = process.env.UNISWAP_API_KEY?.trim();
const api = apiKey
  ? new UniswapApi({ apiKey, chainId: CHAIN_ID, baseUrl: process.env.UNISWAP_API_URL?.trim() || undefined, decisionOrigin: 'human_mediated', maxRetries: 1 })
  : undefined;
const v3 = new UniswapV3(publicClient, { quoter: needAddress('UNISWAP_V3_QUOTER'), router: needAddress('UNISWAP_V3_ROUTER'), chainId: CHAIN_ID });
const opt = (k: string) => (process.env[k]?.trim() || undefined) as Hex | undefined;
const makeVenue = (maxAmount: bigint) =>
  new UniswapVenue({
    api, v3, wallet, receipts: publicClient, tokenIn, tokenOut, chainId: CHAIN_ID, maxAmount,
    permit2: opt('UNISWAP_PERMIT2'), universalRouter: opt('UNISWAP_UNIVERSAL_ROUTER'),
    log: (m) => console.log(`    ${m}`),
  });

async function main() {
  const [decIn, decOut, symIn, symOut, balIn] = await Promise.all([
    publicClient.readContract({ address: tokenIn, abi: erc20Abi, functionName: 'decimals' }),
    publicClient.readContract({ address: tokenOut, abi: erc20Abi, functionName: 'decimals' }),
    publicClient.readContract({ address: tokenIn, abi: erc20Abi, functionName: 'symbol' }),
    publicClient.readContract({ address: tokenOut, abi: erc20Abi, functionName: 'symbol' }),
    publicClient.readContract({ address: tokenIn, abi: erc20Abi, functionName: 'balanceOf', args: [account.address] }),
  ]);
  const plan: ExecutionPlan = {
    amountIn: parseUnits(amountStr, decIn),
    slices: Number(slicesStr),
    deadlineSec: Number(deadlineStr),
    maxSlippageBps: Number(slipStr),
  };
  validatePlan(plan);
  const venue = makeVenue(plan.amountIn);
  if (balIn < plan.amountIn) throw new Error(`Not enough ${symIn}: have ${formatUnits(balIn, decIn)}`);

  console.log(`Wallet   ${account.address}`);
  console.log(`Order    ${amountStr} ${symIn} -> ${symOut}, ${plan.slices} slices over ${plan.deadlineSec}s, limit ${plan.maxSlippageBps / 100}% below the arrival quote`);
  console.log(`Venue    ${api ? 'Uniswap API first, v3 contracts if the API cannot route' : 'Uniswap v3 contracts (no UNISWAP_API_KEY)'}`);
  if (!autoYes) {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    const ok = (await rl.question('Start? This sends real Base Sepolia transactions. [y/N] ')).trim().toLowerCase() === 'y';
    rl.close();
    if (!ok) return console.log('Cancelled.');
  }

  // One approval for the whole run (v3 path), instead of one per slice.
  await venue.approveV3For(plan.amountIn);

  const fmtOut = (x: bigint) => formatUnits(x, decOut);
  const result = await executeSliced(plan, {
    venue,
    onEvent: (e) => {
      if (e.type === 'benchmark') console.log(`Arrival quote (full size): ${fmtOut(e.amountOut)} ${symOut}; limit ${fmtOut(e.limitOut)} ${symOut}`);
      else {
        const s = e.slice;
        const head = `Slice ${s.index + 1}/${plan.slices}: ${formatUnits(s.amountIn, decIn)} ${symIn}`;
        if (s.status === 'filled') console.log(`${head} -> ${fmtOut(s.fill!.amountOut)} ${symOut} via ${s.quote!.source}  ${SCAN}/tx/${s.fill!.txHash}`);
        else if (s.status === 'skipped_price') console.log(`${head} skipped: quote ${fmtOut(s.quote!.amountOut)} < limit ${fmtOut(s.minOut)}`);
        else console.log(`${head} ${s.status}${s.error ? `: ${s.error}` : ''}`);
      }
    },
  });

  const receipt = buildReceipt(result, {
    chainId: CHAIN_ID,
    network: 'base-sepolia',
    explorer: SCAN,
    wallet: account.address,
    tokenIn: { address: tokenIn, symbol: symIn, decimals: decIn },
    tokenOut: { address: tokenOut, symbol: symOut, decimals: decOut },
    feeBps: Number(process.env.ARGUS_FEE_BPS ?? 2),
    feeCharged: false, // no payment rail on this path yet
    otherTxs: venue.txs.filter((t) => !t.label.startsWith('swap')),
  });

  console.log(`\nReceipt  ${receipt.id}`);
  console.log(`Outcome  ${receipt.outcome}${receipt.stoppedBy ? ` (stopped by ${receipt.stoppedBy})` : ''}, ${receipt.filled.pct}% filled`);
  console.log(`Filled   ${formatUnits(result.filledIn, decIn)} ${symIn} -> ${fmtOut(result.filledOut)} ${symOut}`);
  if (receipt.filled.avgPrice) console.log(`Avg      1 ${symIn} = ${receipt.filled.avgPrice} ${symOut} (one swap at arrival: ${receipt.benchmark.price})`);
  if (receipt.vsBenchmark) console.log(`vs one swap at arrival: ${receipt.vsBenchmark.bps} bps`);
  console.log(`Fee      ${formatUnits(BigInt(receipt.fee.amount), decIn)} ${symIn} (${receipt.fee.bps} bps of filled, not charged)`);
  console.log(`SHA-256  ${receipt.hash.value}`);

  const dir = path.resolve('data', 'uniswap-runs');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${receipt.id}.json`);
  fs.writeFileSync(file, JSON.stringify(receipt, null, 2));
  console.log(`Saved    ${file}`);
  console.log(`Check it: npm run verify:receipt -w server -- ${path.relative(process.cwd(), file)}`);
}

main().catch((e) => {
  console.error(`\nFAILED: ${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
});
