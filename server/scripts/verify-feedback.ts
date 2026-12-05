// Check an ERC-8004 feedback entry end to end, from its transaction hash alone:
// 1. Read the NewFeedback event from the transaction.
// 2. Fetch the feedback file at feedbackURI; its keccak256 must equal feedbackHash.
// 3. Fetch the receipt the file points to; its SHA-256 must verify and equal the file's receipt hash.
// 4. Read the feedback back from the Reputation Registry; value and tags must match.
//
//   npm run verify:feedback -w server -- <txHash>

import { createPublicClient, decodeEventLog, http, keccak256, toBytes, type Address, type Hex } from 'viem';
import { baseSepolia } from 'viem/chains';
import { reputationRegistryAbi } from '../src/erc8004/abi.js';
import { verifyReceipt, type AmmReceipt } from '../src/uniswap/receipt.js';

const get = (k: string) => process.env[k]?.trim() || '';

interface FeedbackEvent {
  agentId: bigint;
  clientAddress: Address;
  feedbackIndex: bigint;
  value: bigint;
  valueDecimals: number;
  tag1: string;
  tag2: string;
  feedbackURI: string;
  feedbackHash: Hex;
}

async function main() {
  const tx = process.argv[2] as Hex | undefined;
  if (!tx || !/^0x[0-9a-fA-F]{64}$/.test(tx)) throw new Error('Usage: verify:feedback -- <txHash>');
  const reputation = get('ERC8004_REPUTATION_REGISTRY');
  if (!reputation) throw new Error('ERC8004_REPUTATION_REGISTRY is not set in .env');
  const pub = createPublicClient({ chain: baseSepolia, transport: http(get('EVM_RPC_URL') || undefined) });
  const r = await pub.getTransactionReceipt({ hash: tx });
  const ok = (b: boolean, what: string) => {
    console.log(`${b ? 'OK  ' : 'FAIL'} ${what}`);
    if (!b) process.exitCode = 1;
  };
  ok(r.status === 'success', `transaction ${tx} succeeded`);

  let ev = null as FeedbackEvent | null;
  for (const l of r.logs) {
    if (l.address.toLowerCase() !== reputation.toLowerCase()) continue;
    try {
      const e = decodeEventLog({ abi: reputationRegistryAbi, data: l.data, topics: l.topics });
      if (e.eventName === 'NewFeedback') ev = e.args as unknown as FeedbackEvent;
    } catch {
      /* other event */
    }
  }
  if (!ev) throw new Error('No NewFeedback event from the Reputation Registry in this transaction');
  console.log(`     agent ${ev.agentId}, client ${ev.clientAddress}, index ${ev.feedbackIndex}, value ${ev.value} (${ev.valueDecimals} decimals), tags ${ev.tag1}/${ev.tag2}`);

  const fileText = await (await fetch(ev.feedbackURI, { signal: AbortSignal.timeout(90_000) })).text();
  ok(keccak256(toBytes(fileText)) === ev.feedbackHash, `keccak256 of ${ev.feedbackURI} equals feedbackHash ${ev.feedbackHash.slice(0, 18)}…`);
  const file = JSON.parse(fileText) as { agentId: number; value: number; argus: { receipt: { hash: string; url: string }; executionId: string } };
  ok(BigInt(file.agentId) === ev.agentId && BigInt(file.value) === ev.value, 'the file names the same agent and value');

  const receipt = (await (await fetch(file.argus.receipt.url, { signal: AbortSignal.timeout(90_000) })).json()) as AmmReceipt;
  const v = verifyReceipt(receipt);
  ok(v.ok, `receipt ${receipt.id} matches its own SHA-256 (${v.actual.slice(0, 12)}…)`);
  ok(receipt.hash?.value === file.argus.receipt.hash, 'the feedback file points to this exact receipt hash');

  const [value, decimals, tag1, tag2, revoked] = await pub.readContract({
    address: reputation as Address,
    abi: reputationRegistryAbi,
    functionName: 'readFeedback',
    args: [ev.agentId, ev.clientAddress, ev.feedbackIndex],
  });
  ok(value === ev.value && decimals === ev.valueDecimals && tag1 === ev.tag1 && tag2 === ev.tag2 && !revoked, 'readFeedback on the registry returns the same entry, not revoked');
  if (receipt.payment?.transaction) console.log(`     x402 fee: ${receipt.payment.amount} of ${receipt.payment.ceiling} USDC units, tx ${receipt.payment.transaction}`);
}

main().catch((e) => {
  console.error((e as Error).message);
  process.exit(1);
});
