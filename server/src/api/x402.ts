// POST /x402/execute: a sliced Uniswap execution paid for with x402 "upto".
// No PAYMENT-SIGNATURE header: 402 with the fee ceiling in PAYMENT-REQUIRED (and the body).
// With one: verify, start the execution, 202. The fee for what filled is settled when it ends.

import type { FastifyInstance } from 'fastify';
import { decodePaymentSignatureHeader, encodePaymentRequiredHeader } from '@x402/core/http';
import type { PaymentPayload } from '@x402/core/types';
import { UniswapJobsError } from '../uniswap/jobs.js';
import { X402Error } from '../x402/gate.js';
import type { X402ExecuteBody, X402Executions } from '../x402/payments.js';

export function registerX402(app: FastifyInstance, x402: X402Executions | null): void {
  app.post('/x402/execute', async (req, reply) => {
    if (!x402) return reply.code(503).send({ error: { type: 'unavailable', message: 'x402 payments are not configured on this server' } });
    const header = req.headers['payment-signature'];
    let payment: PaymentPayload | null = null;
    if (typeof header === 'string' && header) {
      try {
        payment = decodePaymentSignatureHeader(header);
      } catch {
        return reply.code(400).send({ error: { type: 'invalid_request', message: 'PAYMENT-SIGNATURE is not a valid x402 payment' } });
      }
    }
    try {
      const r = await x402.handle(req.body as X402ExecuteBody, payment);
      if (r.status === 402) {
        return reply.code(402).header('PAYMENT-REQUIRED', encodePaymentRequiredHeader(r.paymentRequired)).send(r.paymentRequired);
      }
      return reply.code(202).send({ execution: r.execution, payment: { payer: r.payer, ceiling: r.ceiling, settles: 'when the execution ends, for what filled' } });
    } catch (e) {
      if (e instanceof UniswapJobsError) return reply.code(e.status).send({ error: { type: 'execution_refused', code: e.code ?? null, message: e.message } });
      if (e instanceof X402Error) return reply.code(e.status).send({ error: { type: 'payment', message: e.message } });
      req.log.error({ err: (e as Error).message }, 'x402 execute failed');
      return reply.code(500).send({ error: { type: 'server_error', message: 'x402 execute failed' } });
    }
  });
}
