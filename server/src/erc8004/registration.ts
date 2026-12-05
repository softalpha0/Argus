// The Argus executor's ERC-8004 registration file (the agentURI target), in the spec's
// registration-v1 shape. Served at /agent/registration.json and /.well-known/agent-registration.json.

export interface RegistrationOptions {
  baseUrl: string;
  chainId: number;
  identityRegistry: string;
  /** Set once registered; before that the file has no registrations. */
  agentId?: bigint;
}

const ICON =
  "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'%3E%3Crect width='32' height='32' rx='7' fill='%2307090a'/%3E%3Crect x='6' y='9' width='20' height='3' rx='1.5' fill='%23f0627e'/%3E%3Crect x='6' y='15' width='14' height='3' rx='1.5' fill='%23f5b94a'/%3E%3Crect x='6' y='21' width='20' height='3' rx='1.5' fill='%232fd39a'/%3E%3C/svg%3E";

export function registrationFile(o: RegistrationOptions) {
  const base = o.baseUrl.replace(/\/$/, '');
  return {
    type: 'https://eips.ethereum.org/EIPS/eip-8004#registration-v1',
    name: 'Argus Executor',
    description:
      'Executes token orders on Uniswap (Base Sepolia) by slicing them over a deadline inside a price limit, and returns a SHA-256 hashed receipt of every slice. Paid per fill with x402 "upto": the buyer signs a fee ceiling (2 bps of the order) and Argus settles only the fee for what filled.',
    image: ICON,
    services: [
      { name: 'web', endpoint: `${base}/#/desk` },
      { name: 'x402', endpoint: `${base}/x402/execute`, version: 'upto' },
      { name: 'MCP', endpoint: `${base}/mcp` },
      { name: 'api', endpoint: `${base}/v1` },
    ],
    x402Support: true,
    active: true,
    registrations: o.agentId !== undefined ? [{ agentId: Number(o.agentId), agentRegistry: `eip155:${o.chainId}:${o.identityRegistry}` }] : [],
    supportedTrust: ['reputation'],
  };
}
