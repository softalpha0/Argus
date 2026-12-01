import type { FastifyInstance } from 'fastify';

/** ERC-8004 Identity Registry on Base Sepolia (chain 84532), the network Argus pays Telegraph on. */
export const ERC8004_CHAIN_ID = 84532;
export const ERC8004_IDENTITY_REGISTRY = '0x8004A818BFB912233c491871b3d84c89A494BD9e';
export const ERC8004_REGISTRY_CAIP10 = `eip155:${ERC8004_CHAIN_ID}:${ERC8004_IDENTITY_REGISTRY}`;
export const AGENT_CARD_PATH = '/.well-known/agent-registration.json';

export interface AgentCardInput {
  /** Public base URL, e.g. https://tradeargusio.xyz */
  baseUrl: string;
  /** The ERC-8004 agent id, once registered (ERC8004_AGENT_ID). */
  agentId: number | null;
  /** The wallet Argus pays Telegraph miners from (x402, Base Sepolia); it also holds the identity. */
  payerAddress: string | null;
  /** Argus's Telegraph miner id and the Intent it serves. */
  minerId: string | null;
  symbols: string[];
  /** The risk check is also sold per request over x402 at /x402. */
  x402?: boolean;
}

/**
 * Argus's ERC-8004 registration file (agent card): who it is, the services other agents can use, and where its paid
 * Telegraph purchases and receipts are published. Served at /.well-known/agent-registration.json and used as the
 * agentURI of its registration.
 */
export function agentCard(i: AgentCardInput) {
  const base = i.baseUrl.replace(/\/$/, '');
  return {
    type: 'https://eips.ethereum.org/EIPS/eip-8004#registration-v1',
    name: 'Argus',
    description:
      `Execution layer for AI trading agents. Argus works ${i.symbols.join(', ')} orders as maker orders on Strike Finance's live order books. ` +
      'Before an order risks money it buys the price from independent Telegraph miners (x402), plans from liquidity, and re-checks before any market order; every payment has a public receipt. ' +
      'It also sells Strike order-book prices to the Telegraph network as a CRYPTO_PRICE_USD miner. Testnet payments (Base Sepolia test USDC).',
    image: `${base}/argus-logo.png`,
    services: [
      { name: 'web', endpoint: base },
      { name: 'MCP', endpoint: `${base}/mcp`, version: '2025-06-18' },
      { name: 'REST', endpoint: `${base}/v1/executions` },
      { name: 'risk-check', endpoint: `${base}/v1/risk-check` },
      ...(i.x402 ? [{ name: 'risk-check-x402', endpoint: `${base}/x402` }] : []),
      ...(i.minerId ? [{ name: 'telegraph-miner', endpoint: `${base}/telegraph/miner.yaml`, version: 'CRYPTO_PRICE_USD', minerId: i.minerId }] : []),
      { name: 'telegraph-receipts', endpoint: `${base}/api/telegraph/checks` },
      ...(i.payerAddress ? [{ name: 'agentWallet', endpoint: `eip155:${ERC8004_CHAIN_ID}:${i.payerAddress}` }] : []),
    ],
    registrations: i.agentId !== null ? [{ agentId: i.agentId, agentRegistry: ERC8004_REGISTRY_CAIP10 }] : [],
    supportedTrust: ['reputation'],
    x402Support: true,
    active: true,
  };
}

export function registerAgentCard(app: FastifyInstance, input: AgentCardInput): void {
  const send = async () => agentCard(input);
  app.get(AGENT_CARD_PATH, send);
  app.get('/api/agent', async () => ({
    ...agentCard(input),
    erc8004: {
      chainId: ERC8004_CHAIN_ID,
      identityRegistry: ERC8004_IDENTITY_REGISTRY,
      agentId: input.agentId,
      agentURI: `${input.baseUrl.replace(/\/$/, '')}${AGENT_CARD_PATH}`,
      explorer: input.agentId !== null ? `https://sepolia.basescan.org/token/${ERC8004_IDENTITY_REGISTRY}?a=${input.agentId}` : null,
    },
  }));
}
