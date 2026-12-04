// Run one sliced Uniswap execution on Base Sepolia from the command line.
//
//   npm run exec:uniswap -w server -- <amount> <slices> <deadlineSec> <maxSlippageBps> [usdc-weth|weth-usdc] [--yes]
//   npm run exec:uniswap -w server -- 3 3 90 100              3 USDC -> WETH, 3 slices over 90 s, 1% limit
//
// Reads from .env: EVM_RPC_URL, USDC_ADDRESS, WETH_ADDRESS, DESK_PRIVATE_KEY, UNISWAP_V3_QUOTER,
// UNISWAP_V3_ROUTER, optional UNISWAP_API_KEY (API first, v3 fallback), BASESCAN_URL.
// Writes the full result to data/uniswap-runs/<time>.json.

import fs from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { createPublicClient, createWalletClient, erc20Abi, formatUnits, http, isAddress, parseUnits, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { baseSepolia } from 'viem/chains';
import { UniswapApi } from '../src/uniswap/api.js';
import { executeSliced, validatePlan, type ExecutionPlan } from '../src/uniswap/executor.js';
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
const venue = new UniswapVenue({ api, v3, wallet, receipts: publicClient, tokenIn, tokenOut, chainId: CHAIN_ID, log: (m) => console.log(`    ${m}`) });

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

  console.log(`\nStatus   ${result.status}${result.stoppedBy ? ` (stopped by ${result.stoppedBy})` : ''}`);
  console.log(`Filled   ${formatUnits(result.filledIn, decIn)} ${symIn} -> ${fmtOut(result.filledOut)} ${symOut}`);
  if (result.filledIn > 0n) {
    const benchFor = (result.benchmark.amountOut * result.filledIn) / result.plan.amountIn;
    const bps = Number(((result.filledOut - benchFor) * 10_000n) / benchFor);
    console.log(`vs one swap at arrival: ${bps >= 0 ? '+' : ''}${bps} bps`);
  }

  const dir = path.resolve('data', 'uniswap-runs');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${new Date(result.startedAt).toISOString().replace(/[:.]/g, '-')}.json`);
  fs.writeFileSync(file, JSON.stringify({ chainId: CHAIN_ID, wallet: account.address, tokenIn, tokenOut, decIn, decOut, txs: venue.txs, result }, (_k, v) => (typeof v === 'bigint' ? v.toString() : v), 2));
  console.log(`Saved    ${file}`);
}

main().catch((e) => {
  console.error(`\nFAILED: ${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
});
