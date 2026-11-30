/**
 * Registers Argus on the ERC-8004 Identity Registry (Base Sepolia) from the wallet that pays Telegraph miners, with
 * its agent card (https://tradeargusio.xyz/.well-known/agent-registration.json) as the agentURI. Prints the agent id
 * to put in ERC8004_AGENT_ID. Needs a little Base Sepolia ETH in that wallet for gas.
 * Usage: npm run erc8004:register -w server            (dry run: checks everything, sends nothing)
 *        npm run erc8004:register -w server -- --send  (sends the transaction)
 */
import { createPublicClient, createWalletClient, http, parseEventLogs, formatEther } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { baseSepolia } from 'viem/chains';
import { loadConfig } from '../src/config.js';
import { AGENT_CARD_PATH, ERC8004_IDENTITY_REGISTRY } from '../src/telegraph/erc8004.js';

const abi = [
  { type: 'function', name: 'register', stateMutability: 'nonpayable', inputs: [{ name: 'agentURI', type: 'string' }], outputs: [{ name: 'agentId', type: 'uint256' }] },
  { type: 'event', name: 'Registered', inputs: [{ name: 'agentId', type: 'uint256', indexed: true }, { name: 'agentURI', type: 'string', indexed: false }, { name: 'owner', type: 'address', indexed: true }] },
] as const;

const config = loadConfig();
if (!config.telegraph.privateKey) {
  console.error('Set TELEGRAPH_PRIVATE_KEY in .env (the wallet that pays Telegraph miners).');
  process.exit(1);
}
const account = privateKeyToAccount(config.telegraph.privateKey);
const agentURI = `${config.publicUrl}${AGENT_CARD_PATH}`;
const transport = http(process.env.BASE_SEPOLIA_RPC || 'https://sepolia.base.org');
const pub = createPublicClient({ chain: baseSepolia, transport });

console.log(`Wallet:    ${account.address}`);
console.log(`Registry:  ${ERC8004_IDENTITY_REGISTRY} (Base Sepolia)`);
console.log(`agentURI:  ${agentURI}`);

const card = await fetch(agentURI).then((r) => (r.ok ? r.json() : Promise.reject(new Error(`agent card answered ${r.status}`)))).catch((e: Error) => {
  console.error(`The agent card is not reachable yet: ${e.message}. Deploy first.`);
  process.exit(1);
});
console.log(`Card:      ${(card as { name?: string }).name} · ${((card as { services?: unknown[] }).services ?? []).length} services`);

const balance = await pub.getBalance({ address: account.address });
console.log(`Gas:       ${formatEther(balance)} ETH on Base Sepolia`);
const sim = await pub.simulateContract({ account, address: ERC8004_IDENTITY_REGISTRY, abi, functionName: 'register', args: [agentURI] }).catch((e: Error & { shortMessage?: string }) => {
  console.error(`Simulation failed: ${e.shortMessage ?? e.message}`);
  if (balance === 0n) console.error('The wallet has no Base Sepolia ETH. Get some from a faucet, then run this again.');
  process.exit(1);
});
console.log(`Simulated: register() would return agent id ${sim.result}`);

if (!process.argv.includes('--send')) {
  console.log('\nDry run only. Run again with -- --send to register.');
  process.exit(0);
}
if (balance === 0n) {
  console.error(`\nThe wallet has no Base Sepolia ETH for the transaction fee. Send a little to ${account.address}`);
  console.error('(Coinbase faucet: portal.cdp.coinbase.com/products/faucet, or console.optimism.io/faucet), then run this again.');
  process.exit(1);
}
const wallet = createWalletClient({ account, chain: baseSepolia, transport });
const hash = await wallet.writeContract(sim.request);
console.log(`Sent:      ${hash}`);
const receipt = await pub.waitForTransactionReceipt({ hash });
const [ev] = parseEventLogs({ abi, logs: receipt.logs, eventName: 'Registered' });
if (!ev) {
  console.error(`No Registered event in the receipt (status ${receipt.status}).`);
  process.exit(1);
}
console.log(`\nRegistered: agent id ${ev.args.agentId}`);
console.log(`Explorer:   https://sepolia.basescan.org/tx/${hash}`);
console.log(`\nNext: set ERC8004_AGENT_ID=${ev.args.agentId} on Render (and in .env).`);
