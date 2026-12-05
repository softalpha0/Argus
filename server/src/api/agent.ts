// Public ERC-8004 files and receipts:
// - GET /agent/registration.json (and /.well-known/agent-registration.json): the agentURI target
// - GET /agent/feedback/:executionId.json: the feedback file, byte for byte as hashed on-chain
// - GET /api/receipts/:id: the full receipt of a Desk execution (Desk trades are public)

import type { FastifyInstance } from 'fastify';
import type { Erc8004Rater } from '../erc8004/feedback.js';
import { registrationFile, type RegistrationOptions } from '../erc8004/registration.js';
import type { UniswapJobs } from '../uniswap/jobs.js';

export interface AgentRoutesDeps {
  registration: RegistrationOptions | null;
  rater: Erc8004Rater | null;
  jobs: UniswapJobs | null;
}

export function registerAgent(app: FastifyInstance, d: AgentRoutesDeps): void {
  const reg = async (_req: unknown, reply: import('fastify').FastifyReply) => {
    if (!d.registration) return reply.code(404).send({ error: 'ERC-8004 is not configured on this server' });
    return reply.header('cache-control', 'public, max-age=60').send(registrationFile(d.registration));
  };
  app.get('/agent/registration.json', reg);
  app.get('/.well-known/agent-registration.json', reg);

  app.get('/agent/feedback/:file', async (req, reply) => {
    const id = (req.params as { file: string }).file.replace(/\.json$/, '');
    const json = d.rater?.file(id);
    if (!json) return reply.code(404).send({ error: 'No feedback file for this execution' });
    // Sent as stored: its keccak256 is the feedbackHash on-chain.
    return reply.type('application/json').header('cache-control', 'public, max-age=3600').send(json);
  });

  app.get('/api/receipts/:id', async (req, reply) => {
    const id = (req.params as { id: string }).id;
    const got = d.jobs?.get(id);
    if (!got || got.view.source !== 'desk' || !got.receipt) return reply.code(404).send({ error: 'No public receipt with this id' });
    return got.receipt;
  });
}
