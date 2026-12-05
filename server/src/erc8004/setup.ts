// ERC-8004 from .env.
// - The registration file is served whenever the Identity Registry address is set.
// - Desk feedback runs only with ERC8004_FEEDBACK=true, an agent id, and a Desk wallet that is
//   neither the agent's owner nor an approved operator (the registry would refuse it).
// Registry addresses come from .env (copied from github.com/erc-8004/erc-8004-contracts).

import { createPublicClient, createWalletClient, decodeEventLog, http, isAddress, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { baseSepolia } from 'viem/chains';
import type { DocStore } from '../db/DocStore.js';
import { identityRegistryAbi, reputationRegistryAbi } from './abi.js';
import { Erc8004Rater, type GiveFeedbackArgs } from './feedback.js';
import type { RegistrationOptions } from './registration.js';

export interface Erc8004Setup {
  registration: RegistrationOptions;
  rater: Erc8004Rater | null;
  agentId: bigint | null;
  reputationRegistry: string;
}

export function publicBaseUrl(env: NodeJS.ProcessEnv): string {
  const get = (k: string) => env[k]?.trim() || '';
  return (get('PUBLIC_URL') || get('RENDER_EXTERNAL_URL') || `http://localhost:${Number(get('PORT') || 8080)}`).replace(/\/$/, '');
}

export async function erc8004FromEnv(env: NodeJS.ProcessEnv, db: DocStore | undefined, log: (msg: string) => void): Promise<Erc8004Setup | null> {
  const get = (k: string) => env[k]?.trim() || '';
  const identity = get('ERC8004_IDENTITY_REGISTRY');
  const reputation = get('ERC8004_REPUTATION_REGISTRY');
  if (!identity || !reputation) {
    log('ERC-8004 off (set ERC8004_IDENTITY_REGISTRY and ERC8004_REPUTATION_REGISTRY)');
    return null;
  }
  if (!isAddress(identity) || !isAddress(reputation)) throw new Error('ERC8004 registry address is not valid');
  const chainId = Number(get('EVM_CHAIN_ID') || 84532);
  if (chainId !== baseSepolia.id) throw new Error('ERC-8004 is set up for Base Sepolia (84532) only');
  const idRaw = get('ERC8004_AGENT_ID');
  if (idRaw && !/^\d+$/.test(idRaw)) throw new Error('ERC8004_AGENT_ID must be a whole number');
  const agentId = idRaw ? BigInt(idRaw) : null;
  const baseUrl = publicBaseUrl(env);
  const registration: RegistrationOptions = { baseUrl, chainId, identityRegistry: identity, agentId: agentId ?? undefined };

  let rater: Erc8004Rater | null = null;
  if (get('ERC8004_FEEDBACK') === 'true') {
    const rpc = get('EVM_RPC_URL');
    const pk = get('DESK_PRIVATE_KEY');
    if (agentId === null) throw new Error('ERC8004_FEEDBACK=true needs ERC8004_AGENT_ID (register first)');
    if (!rpc || !pk) throw new Error('ERC8004_FEEDBACK=true needs EVM_RPC_URL and DESK_PRIVATE_KEY');
    const account = privateKeyToAccount((pk.startsWith('0x') ? pk : `0x${pk}`) as Hex);
    const pub = createPublicClient({ chain: baseSepolia, transport: http(rpc) });
    const wallet = createWalletClient({ account, chain: baseSepolia, transport: http(rpc) });

    // The registry refuses self-feedback; check now rather than fail on every trade.
    const owner = await pub.readContract({ address: identity, abi: identityRegistryAbi, functionName: 'ownerOf', args: [agentId] });
    const [operator, approved] = await Promise.all([
      pub.readContract({ address: identity, abi: identityRegistryAbi, functionName: 'isApprovedForAll', args: [owner, account.address] }),
      pub.readContract({ address: identity, abi: identityRegistryAbi, functionName: 'getApproved', args: [agentId] }),
    ]);
    if (owner.toLowerCase() === account.address.toLowerCase() || operator || approved.toLowerCase() === account.address.toLowerCase())
      throw new Error(`The Desk wallet ${account.address} owns or operates agent ${agentId}; the registry would refuse its feedback`);

    const giveFeedback = async (a: GiveFeedbackArgs) => {
      const call = {
        address: reputation as Address,
        abi: reputationRegistryAbi,
        functionName: 'giveFeedback' as const,
        args: [a.agentId, a.value, a.valueDecimals, a.tag1, a.tag2, a.endpoint, a.feedbackURI, a.feedbackHash] as const,
        account,
      };
      await pub.simulateContract(call); // reverts here, not on-chain
      const txHash = await wallet.writeContract(call);
      const r = await pub.waitForTransactionReceipt({ hash: txHash });
      if (r.status !== 'success') throw new Error(`giveFeedback reverted (${txHash})`);
      let feedbackIndex: bigint | null = null;
      for (const l of r.logs) {
        if (l.address.toLowerCase() !== reputation.toLowerCase()) continue;
        try {
          const e = decodeEventLog({ abi: reputationRegistryAbi, data: l.data, topics: l.topics });
          if (e.eventName === 'NewFeedback') feedbackIndex = e.args.feedbackIndex;
        } catch {
          /* other event */
        }
      }
      return { txHash, feedbackIndex };
    };
    rater = new Erc8004Rater({
      agentId,
      chainId,
      identityRegistry: identity,
      client: account.address,
      baseUrl,
      explorer: get('BASESCAN_URL') || 'https://sepolia.basescan.org',
      giveFeedback,
      db,
      log,
    });
    await rater.init();
  }
  log(`ERC-8004 on (agent ${agentId ?? 'not registered yet'}, registration ${baseUrl}/agent/registration.json${rater ? ', the Desk rates paid executions' : ''})`);
  return { registration, rater, agentId, reputationRegistry: reputation };
}
