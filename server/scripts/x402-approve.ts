// One-time setup for the Desk to pay x402 "upto" fees: let Permit2 move a small amount of the
// Desk wallet's USDC. The Desk then signs each fee (no transaction); the facilitator pulls only
// what Argus settles, never more than the signed ceiling.
//
// Bounded: approves X402_APPROVE_USDC (default 1 USDC), never unlimited. Asks y/N before sending.
// Addresses come from .env (USDC_ADDRESS, UNISWAP_PERMIT2) and must match the x402 package's Permit2.
//
//   npm run x402:approve -w server

import { createInterface } from 'node:readline/promises';
import { PERMIT2_ADDRESS } from '@x402/evm';
import { createPublicClient, createWalletClient, erc20Abi, formatUnits, http, isAddress, parseUnits, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { baseSepolia } from 'viem/chains';

const get = (k: string) => process.env[k]?.trim() || '';

async function main() {
  const rpc = get('EVM_RPC_URL');
  const usdc = get('USDC_ADDRESS');
  const permit2 = get('UNISWAP_PERMIT2');
  const pk = get('DESK_PRIVATE_KEY');
  for (const [k, v] of Object.entries({ EVM_RPC_URL: rpc, USDC_ADDRESS: usdc, UNISWAP_PERMIT2: permit2, DESK_PRIVATE_KEY: pk })) if (!v) throw new Error(`${k} is not set in .env`);
  if (!isAddress(usdc) || !isAddress(permit2)) throw new Error('USDC_ADDRESS or UNISWAP_PERMIT2 is not a valid address');
  if (permit2.toLowerCase() !== PERMIT2_ADDRESS.toLowerCase()) throw new Error(`UNISWAP_PERMIT2 (${permit2}) is not the Permit2 the x402 package uses (${PERMIT2_ADDRESS}); refusing`);
  const amount = parseUnits(get('X402_APPROVE_USDC') || '1', 6);
  if (amount > parseUnits('5', 6)) throw new Error('X402_APPROVE_USDC is capped at 5 USDC');

  const account = privateKeyToAccount((pk.startsWith('0x') ? pk : `0x${pk}`) as Hex);
  const pub = createPublicClient({ chain: baseSepolia, transport: http(rpc) });
  const wallet = createWalletClient({ account, chain: baseSepolia, transport: http(rpc) });
  const [balance, current] = await Promise.all([
    pub.readContract({ address: usdc as Address, abi: erc20Abi, functionName: 'balanceOf', args: [account.address] }),
    pub.readContract({ address: usdc as Address, abi: erc20Abi, functionName: 'allowance', args: [account.address, permit2 as Address] }),
  ]);
  console.log(`Desk wallet      ${account.address}`);
  console.log(`USDC balance     ${formatUnits(balance, 6)}`);
  console.log(`Permit2 allowance now  ${formatUnits(current, 6)} USDC`);
  console.log(`Will approve     ${formatUnits(amount, 6)} USDC to Permit2 ${permit2} (Base Sepolia)`);

  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const ans = (await rl.question('Send this transaction? [y/N] ')).trim().toLowerCase();
  rl.close();
  if (ans !== 'y') {
    console.log('Not sent.');
    return;
  }
  const call = { address: usdc as Address, abi: erc20Abi, functionName: 'approve' as const, args: [permit2 as Address, amount] as const, account };
  await pub.simulateContract(call); // reverts here instead of on-chain
  const hash = await wallet.writeContract(call);
  console.log(`Sent ${hash}`);
  const r = await pub.waitForTransactionReceipt({ hash });
  console.log(`${r.status} in block ${r.blockNumber}: ${get('BASESCAN_URL') || 'https://sepolia.basescan.org'}/tx/${hash}`);
}

main().catch((e) => {
  console.error((e as Error).message);
  process.exit(1);
});
