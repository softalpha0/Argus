import type { FastifyInstance } from 'fastify';
import { publicEntry, type TelegraphLedger } from '../telegraph/Ledger.js';
import { verifySignal, type SignalVerification } from '../telegraph/verify.js';
import { evaluateDelivery, parseDelivery } from '../telegraph/evaluate.js';
import type { MinerStats } from '../telegraph/miner.js';

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/**
 * The public Telegraph proof: every check Argus paid for, a summary, and a re-check of any recorded signal against
 * the Telegraph node. No sign-in; no wallet, key or live-execution id is ever returned.
 */
export function registerTelegraph(app: FastifyInstance, ledger: TelegraphLedger, opts: { nodeUrl: string; network: string; mode: string; fetch?: FetchLike; minerStats?: MinerStats }): void {
  const cache = new Map<string, { at: number; result: SignalVerification }>();

  app.get<{ Querystring: { limit?: string } }>('/api/telegraph/checks', async (req) => {
    const limit = Number(req.query.limit ?? 100);
    const data = ledger.list(Number.isFinite(limit) ? limit : 100).map(publicEntry);
    return { node: opts.nodeUrl, data };
  });

  app.get('/api/telegraph/summary', async () => ({
    node: opts.nodeUrl,
    paymentNetwork: 'Base Sepolia (eip155:84532), test USDC',
    venue: `Strike ${opts.network}`,
    mode: opts.mode,
    ...ledger.summary(),
    ...(opts.minerStats ? { argusMiner: { intent: 'CRYPTO_PRICE_USD', ...opts.minerStats.snapshot() } } : {}),
  }));

  // Use case #53: a buyer evaluates an Argus risk-check delivery against Telegraph's own record before paying for it.
  // It only ever reads the configured node, for well-formed signal hashes, a few per visitor per 10 minutes.
  const evalHits = new Map<string, number[]>();
  app.post('/api/telegraph/evaluate', async (req, reply) => {
    const now = Date.now();
    const hits = (evalHits.get(req.ip) ?? []).filter((t) => now - t < 10 * 60_000);
    if (hits.length >= 10) return reply.code(429).send({ error: 'Ten evaluations per 10 minutes from one visitor; try again shortly' });
    if (evalHits.size > 5000) evalHits.clear();
    evalHits.set(req.ip, [...hits, now]);
    const body = (req.body ?? {}) as Record<string, unknown>;
    const delivery = body.delivery ?? body;
    if (!parseDelivery(delivery)) return reply.code(400).send({ error: 'Send an Argus risk-check result (the API response or the ACP deliverable), as JSON or under "delivery"' });
    return evaluateDelivery(opts.nodeUrl, delivery, { fetch: opts.fetch });
  });

  // Only signals Argus paid for can be checked here, so this is not an open proxy to the node.
  app.get<{ Params: { hash: string } }>('/api/telegraph/verify/:hash', async (req, reply) => {
    const hash = req.params.hash;
    if (!/^0x[0-9a-fA-F]{64}$/.test(hash)) return reply.code(400).send({ error: 'Not a signal hash' });
    const found = ledger.findSignal(hash);
    if (!found) return reply.code(404).send({ error: 'Argus has no paid answer with this signal hash' });
    const hit = cache.get(hash);
    if (hit && Date.now() - hit.at < 10 * 60_000) return hit.result;
    const result = await verifySignal(opts.nodeUrl, { signalHash: hash, intent: found.entry.intent, minerId: found.answer.minerId, value: found.answer.value }, { fetch: opts.fetch });
    if (result.found) cache.set(hash, { at: Date.now(), result });
    return result;
  });
}
