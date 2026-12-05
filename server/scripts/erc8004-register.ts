// Register the Argus executor as a new ERC-8004 agent, from the Argus owner wallet.
// The agentURI is this server's registration file: <PUBLIC_URL>/agent/registration.json.
//
// Refuses if the owner wallet is the Desk wallet (the Desk could then never rate Argus).
// Shows what it will send and asks y/N first.
//
//   npm run erc8004:register -w server

import { createInterface } from 'node:readline/promises';
import { createPublicClient, createWalletClient, decodeEventLog, formatEther, http, isAddress, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { baseSepolia } from 'viem/chains';
import { identityRegistryAbi } from '../src/erc8004/abi.js';

const get = (k: string) => process.env[k]?.trim() || '';
const key = (pk: string) => (pk.startsWith('0x') ? pk : `0x${pk}`) as Hex;

async function main() {
  const rpc = get('EVM_RPC_URL');
  const identity = get('ERC8004_IDENTITY_REGISTRY');
  const ownerPk = get('ARGUS_OWNER_KEY');
  const base = get('PUBLIC_URL').replace(/\/$/, '');
  for (const [k, v] of Object.entries({ EVM_RPC_URL: rpc, ERC8004_IDENTITY_REGISTRY: identity, ARGUS_OWNER_KEY: ownerPk, PUBLIC_URL: base })) if (!v) throw new Error(`${k} is not set in .env`);
  if (!isAddress(identity)) throw new Error('ERC8004_IDENTITY_REGISTRY is not a valid address');
  if (get('ERC8004_AGENT_ID')) throw new Error(`ERC8004_AGENT_ID is already set (${get('ERC8004_AGENT_ID')}); not registering a second agent`);

  const owner = privateKeyToAccount(key(ownerPk));
  const desk = get('DESK_PRIVATE_KEY') ? privateKeyToAccount(key(get('DESK_PRIVATE_KEY'))).address : null;
  if (desk && desk.toLowerCase() === owner.address.toLowerCase()) throw new Error('ARGUS_OWNER_KEY is the Desk wallet; use a different wallet so the Desk can rate Argus');
  const agentURI = `${base}/agent/registration.json`;

  const pub = createPublicClient({ chain: baseSepolia, transport: http(rpc) });
  const wallet = createWalletClient({ account: owner, chain: baseSepolia, transport: http(rpc) });

  // The file the agent will point at must be reachable.
  const res = await fetch(agentURI, { signal: AbortSignal.timeout(90_000) }).catch((e: Error) => {
    throw new Error(`Could not fetch ${agentURI}: ${e.message}`);
  });
  if (!res.ok) throw new Error(`${agentURI} answered ${res.status}; deploy with ERC8004_IDENTITY_REGISTRY set first`);
  const file = (await res.json()) as { type?: string; name?: string };
  if (file.type !== 'https://eips.ethereum.org/EIPS/eip-8004#registration-v1') throw new Error(`${agentURI} is not an ERC-8004 registration file`);

  const balance = await pub.getBalance({ address: owner.address });
  console.log(`Owner wallet        ${owner.address} (${formatEther(balance)} ETH)`);
  console.log(`Desk wallet         ${desk ?? '(DESK_PRIVATE_KEY not set here)'}`);
  console.log(`Identity Registry   ${identity} (Base Sepolia)`);
  console.log(`agentURI            ${agentURI} -> "${file.name}"`);
  console.log('Will call register(agentURI): mints one agent NFT to the owner wallet.');
  if (balance === 0n) throw new Error('The owner wallet has no ETH for gas');

  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const ans = (await rl.question('Send this transaction? [y/N] ')).trim().toLowerCase();
  rl.close();
  if (ans !== 'y') {
    console.log('Not sent.');
    return;
  }
  const call = { address: identity as Address, abi: identityRegistryAbi, functionName: 'register' as const, args: [agentURI] as const, account: owner };
  await pub.simulateContract(call);
  const hash = await wallet.writeContract(call);
  console.log(`Sent ${hash}`);
  const r = await pub.waitForTransactionReceipt({ hash });
  let agentId: bigint | null = null;
  for (const l of r.logs) {
    if (l.address.toLowerCase() !== identity.toLowerCase()) continue;
    try {
      const e = decodeEventLog({ abi: identityRegistryAbi, data: l.data, topics: l.topics });
      if (e.eventName === 'Registered') agentId = e.args.agentId;
    } catch {
      /* other event */
    }
  }
  const explorer = get('BASESCAN_URL') || 'https://sepolia.basescan.org';
  console.log(`${r.status} in block ${r.blockNumber}: ${explorer}/tx/${hash}`);
  if (agentId === null) throw new Error('No Registered event found; check the transaction');
  const [nftOwner, uri] = await Promise.all([
    pub.readContract({ address: identity as Address, abi: identityRegistryAbi, functionName: 'ownerOf', args: [agentId] }),
    pub.readContract({ address: identity as Address, abi: identityRegistryAbi, functionName: 'tokenURI', args: [agentId] }),
  ]);
  console.log(`Agent id ${agentId}, owner ${nftOwner}, tokenURI ${uri}`);
  console.log(`Next: set ERC8004_AGENT_ID=${agentId} in .env and on Render.`);
}

main().catch((e) => {
  console.error((e as Error).message);
  process.exit(1);
});
