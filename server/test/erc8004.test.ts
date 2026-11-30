import { describe, expect, it } from 'vitest';
import Fastify from 'fastify';
import { AGENT_CARD_PATH, ERC8004_REGISTRY_CAIP10, agentCard, registerAgentCard } from '../src/telegraph/erc8004.js';
import { loadConfig } from '../src/config.js';

const input = { baseUrl: 'https://tradeargusio.xyz/', agentId: null as number | null, payerAddress: '0x834b827fdd9DDe99E96e80066bd666A726fB8C10', minerId: '7311042', symbols: ['BTC-USD', 'ETH-USD', 'SOL-USD'] };

describe('ERC-8004 agent card', () => {
  it('has the registration-v1 fields and lists the services other agents can use', () => {
    const c = agentCard(input);
    expect(c).toMatchObject({ type: 'https://eips.ethereum.org/EIPS/eip-8004#registration-v1', name: 'Argus', image: 'https://tradeargusio.xyz/argus-logo.svg', x402Support: true, active: true, supportedTrust: ['reputation'] });
    expect(c.services.map((s) => s.name)).toEqual(['web', 'MCP', 'REST', 'risk-check', 'telegraph-miner', 'telegraph-receipts', 'agentWallet']);
    expect(c.services.find((s) => s.name === 'agentWallet')!.endpoint).toBe('eip155:84532:0x834b827fdd9DDe99E96e80066bd666A726fB8C10');
    expect(c.registrations).toEqual([]);
    expect(c.description).toMatch(/BTC-USD, ETH-USD, SOL-USD/);
  });

  it('adds the registration once the agent id is known', () => {
    expect(agentCard({ ...input, agentId: 11000 }).registrations).toEqual([{ agentId: 11000, agentRegistry: ERC8004_REGISTRY_CAIP10 }]);
  });

  it('serves the card at the well-known path and never a key', async () => {
    const f = Fastify();
    registerAgentCard(f, { ...input, agentId: 11000 });
    const res = await f.inject(AGENT_CARD_PATH);
    expect(res.json()).toMatchObject({ name: 'Argus', registrations: [{ agentId: 11000 }] });
    const agent = (await f.inject('/api/agent')).json() as { erc8004: Record<string, unknown> };
    expect(agent.erc8004).toMatchObject({ chainId: 84532, agentId: 11000, agentURI: `https://tradeargusio.xyz${AGENT_CARD_PATH}` });
    expect(res.body + JSON.stringify(agent)).not.toMatch(/privateKey|PRIVATE_KEY/);
  });

  it('reads the agent id and public URL from the environment', () => {
    expect(loadConfig({ ERC8004_AGENT_ID: '11000', PUBLIC_URL: 'https://x.example/' })).toMatchObject({ erc8004AgentId: 11000, publicUrl: 'https://x.example' });
    expect(loadConfig({}).erc8004AgentId).toBeNull();
  });
});
