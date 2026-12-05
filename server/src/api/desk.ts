// Public Argus Desk feed: every decision (facts, the LLM's reason, each guardrail
// check, what the Desk did) with its execution's slices, BaseScan links and both hashes.

// The one write is approving a "needs approval" decision, which takes the secret DESK_APPROVAL_TOKEN.

import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { DeskApprovalError, type Desk } from '../desk/Desk.js';
import type { DeskDecision } from '../desk/log.js';
import type { UniswapJobs } from '../uniswap/jobs.js';

export interface DeskFeedDeps {
  desk: Desk | null;
  jobs: UniswapJobs | null;
  /** Secret that allows approvals. Unset: approving is off. */
  approvalToken?: string;
  /** The Argus executor's ERC-8004 identity, when registered. */
  agent?: { id: string; identityRegistry: string; reputationRegistry: string; registrationUrl: string } | null;
}

function withExecution(d: DeskDecision, jobs: UniswapJobs | null) {
  if (d.action.type !== 'execution_started' || !jobs) return { ...d, execution: null };
  const got = jobs.get(d.action.executionId);
  if (!got) return { ...d, execution: null };
  const { view, receipt } = got;
  return {
    ...d,
    execution: {
      view,
      receipt: receipt
        ? {
            id: receipt.id,
            hash: receipt.hash.value,
            outcome: receipt.outcome,
            benchmark: receipt.benchmark,
            limit: receipt.limit,
            filled: receipt.filled,
            vsBenchmark: receipt.vsBenchmark,
            fee: receipt.fee,
            slices: receipt.slices.map((s) => ({ index: s.index, status: s.status, amountIn: s.amountIn, minOut: s.minOut, quote: s.quote, fill: s.fill, error: s.error })),
            otherTxs: receipt.otherTxs,
            tokenIn: receipt.tokenIn,
            tokenOut: receipt.tokenOut,
          }
        : null,
    },
  };
}

/** Shorter secrets could be guessed, so they leave approving off. */
const MIN_TOKEN_LENGTH = 32;

const digest = (s: string) => crypto.createHash('sha256').update(s).digest();

export function registerDesk(app: FastifyInstance, d: DeskFeedDeps): void {
  const secret = d.approvalToken && d.approvalToken.length >= MIN_TOKEN_LENGTH ? d.approvalToken : null;
  if (d.approvalToken && !secret) app.log.warn(`DESK_APPROVAL_TOKEN is shorter than ${MIN_TOKEN_LENGTH} characters: approving is off`);
  const entry = (x: DeskDecision) => ({ ...withExecution(x, d.jobs), approval: d.desk!.approvalState(x) });

  app.post('/api/desk/decisions/:id/approve', async (req, reply) => {
    if (!d.desk || !secret) return reply.code(404).send({ error: 'Approving is not enabled on this server' });
    const given = req.headers['x-approval-token'];
    if (typeof given !== 'string' || !crypto.timingSafeEqual(digest(given), digest(secret))) return reply.code(401).send({ error: 'Wrong approval token' });
    const { id } = req.params as { id: string };
    try {
      return { decision: await d.desk.approve(id) };
    } catch (e) {
      if (e instanceof DeskApprovalError) return reply.code(e.status).send({ error: e.message });
      throw e;
    }
  });

  app.get('/api/desk/feed', async (req) => {
    if (!d.desk) return { enabled: false, decisions: [] };
    const q = req.query as { limit?: string };
    const limit = Math.min(Math.max(Number(q.limit) || 20, 1), 100);
    return { enabled: true, ...d.desk.info(), agent: d.agent ?? null, approvals: !!secret, decisions: d.desk.list(limit).map(entry) };
  });

  app.get('/api/desk/decisions/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    const dec = d.desk?.get(id);
    if (!dec) return reply.code(404).send({ error: 'No such decision' });
    const full = d.jobs && dec.action.type === 'execution_started' ? d.jobs.get(dec.action.executionId)?.receipt ?? null : null;
    return { decision: dec, receipt: full };
  });
}
