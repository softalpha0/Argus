import type { FastifyInstance } from 'fastify';
import type { Logger } from 'pino';
import { paymentMiddleware, x402ResourceServer } from '@x402/fastify';
import { HTTPFacilitatorClient } from '@x402/core/server';
import type { FacilitatorClient } from '@x402/core/server';
import { decodePaymentResponseHeader } from '@x402/core/http';
import { ExactEvmScheme } from '@x402/evm/exact/server';
import { ExactSvmScheme } from '@x402/svm/exact/server';
import type { DocStore } from '../db/DocStore.js';
import type { ExecutionManager } from '../engine/ExecutionManager.js';
import { parseExecutionBody } from '../api/routes.js';
import { liquidityView, telegraphView, venueView } from '../api/receipt.js';

/** Base Sepolia, and Solana devnet (by its genesis hash), as x402 names them. */
export const X402_BASE_SEPOLIA = 'eip155:84532';
export const X402_SOLANA_DEVNET = 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1';
export const X402_RISK_PATH = '/x402/risk-check';

export interface X402SellSettings {
  /** Price per risk check, e.g. "$0.05" (paid in USDC). */
  price: string;
  facilitatorUrl: string;
  /** Where Base Sepolia payments go (an EVM address), or null to not accept them. */
  evmPayTo: string | null;
  /** Where Solana devnet payments go (a Solana address with a USDC account), or null. */
  solanaPayTo: string | null;
}

/** One risk check an agent bought with x402. */
export interface X402Sale {
  id: string;
  at: number;
  network: string;
  payer: string | null;
  transaction: string | null;
  price: string;
  symbol: string;
  side: string;
  size: string;
  verdict: string;
  riskCheckId: string;
}

const NETWORK_NAME: Record<string, string> = { [X402_BASE_SEPOLIA]: 'Base Sepolia', [X402_SOLANA_DEVNET]: 'Solana devnet' };
const usd = (p: string) => Number(p.replace(/[^0-9.]/g, '')) || 0;

/** Every risk check sold over x402, kept in the DocStore so the proof page can list them. */
export class X402SalesLedger {
  private sales = new Map<string, X402Sale>();
  constructor(
    private readonly db: DocStore,
    private readonly collection: string,
    private readonly logger: Logger,
  ) {}

  async init(): Promise<void> {
    this.sales = await this.db.loadAll<X402Sale>(this.collection);
  }

  record(s: X402Sale): void {
    this.sales.set(s.id, s);
    void this.db.put(this.collection, s.id, s).catch((err: Error) => this.logger.error({ err: err.message }, 'failed to save x402 sale'));
  }

  list(limit = 50): X402Sale[] {
    return [...this.sales.values()].sort((a, b) => b.at - a.at).slice(0, Math.max(1, Math.min(limit, 500)));
  }

  summary() {
    const all = [...this.sales.values()];
    const byNetwork: Record<string, number> = {};
    for (const s of all) byNetwork[NETWORK_NAME[s.network] ?? s.network] = (byNetwork[NETWORK_NAME[s.network] ?? s.network] ?? 0) + 1;
    return { sold: all.length, revenueUsd: Number(all.reduce((t, s) => t + usd(s.price), 0).toFixed(6)), byNetwork, lastAt: all.length ? Math.max(...all.map((s) => s.at)) : null };
  }
}

export interface X402SalesDeps {
  manager: ExecutionManager;
  settings: X402SellSettings;
  ledger: X402SalesLedger;
  venue: { exchange: string; network: string };
  /** Replaced in tests. */
  facilitator?: FacilitatorClient;
  syncFacilitatorOnStart?: boolean;
}

/** The accepted payments for one risk check, in the order buyers should try them. */
export function acceptedPayments(s: X402SellSettings) {
  return [
    ...(s.evmPayTo ? [{ scheme: 'exact' as const, price: s.price, network: X402_BASE_SEPOLIA as `${string}:${string}`, payTo: s.evmPayTo }] : []),
    ...(s.solanaPayTo ? [{ scheme: 'exact' as const, price: s.price, network: X402_SOLANA_DEVNET as `${string}:${string}`, payTo: s.solanaPayTo }] : []),
  ];
}

/**
 * Argus's pre-trade risk check, sold per request over x402: any agent pays with USDC on Base Sepolia or Solana devnet
 * and gets the verdict with Telegraph receipts. No account or API key. The buyer is only charged when the check
 * succeeds: payment is verified first and settled after the answer is ready.
 */
export function registerX402Sales(app: FastifyInstance, d: X402SalesDeps): void {
  const accepts = acceptedPayments(d.settings);
  if (!accepts.length) return;
  const facilitator = d.facilitator ?? new HTTPFacilitatorClient({ url: d.settings.facilitatorUrl });
  const server = new x402ResourceServer(facilitator);
  if (d.settings.evmPayTo) server.register(X402_BASE_SEPOLIA, new ExactEvmScheme());
  if (d.settings.solanaPayTo) server.register(X402_SOLANA_DEVNET, new ExactSvmScheme());

  paymentMiddleware(
    app,
    {
      [`POST ${X402_RISK_PATH}`]: {
        accepts,
        description: 'Argus pre-trade risk check: Telegraph consensus price and Strike liquidity for a planned trade, with receipts. Body: {"symbol":"ETH-USD","side":"buy","size":"0.5","maxSlippageBps":10}',
        mimeType: 'application/json',
      },
    },
    server,
    undefined,
    undefined,
    d.syncFacilitatorOnStart ?? true,
  );

  app.post(X402_RISK_PATH, async (req) => {
    const p = parseExecutionBody({ ...((req.body ?? {}) as Record<string, unknown>), mode: 'paper' });
    const r = await d.manager.riskCheck({ symbol: p.symbol, side: p.side, size: p.size, maxSlippageBps: p.maxSlippageBps });
    (req as unknown as { riskSale?: unknown }).riskSale = { symbol: r.symbol, side: r.side, size: r.size, verdict: r.verdict, riskCheckId: r.id };
    return {
      object: 'risk_check',
      id: r.id,
      checkedAt: new Date(r.checkedAt).toISOString(),
      market: { exchange: d.venue.exchange, network: d.venue.network, symbol: r.symbol },
      request: { side: r.side, size: r.size, maxSlippageBps: r.maxSlippageBps },
      verdict: r.verdict,
      reasons: r.reasons,
      price: telegraphView(r.telegraph ?? undefined),
      liquidity: liquidityView(r.liquidity),
      venue: venueView(r.venue ?? undefined),
      fulfilmentCostUsd: r.fulfilmentCostUsd,
      verify: 'POST this body to /api/telegraph/evaluate (or MCP argus_verify_delivery) to check every receipt against Telegraph before relying on it.',
    };
  });

  // Record the sale once the payment has settled (its receipt is in the PAYMENT-RESPONSE header).
  app.addHook('onResponse', async (req, reply) => {
    if (req.method !== 'POST' || !req.url.startsWith(X402_RISK_PATH) || reply.statusCode !== 200) return;
    const header = reply.getHeader('payment-response') ?? reply.getHeader('PAYMENT-RESPONSE');
    const sale = (req as unknown as { riskSale?: Omit<X402Sale, 'id' | 'at' | 'network' | 'payer' | 'transaction' | 'price'> }).riskSale;
    if (!header || !sale) return;
    let settled: { network?: string; payer?: string; transaction?: string } = {};
    try {
      settled = decodePaymentResponseHeader(String(header)) as typeof settled;
    } catch {
      /* keep what we have */
    }
    const at = Date.now();
    d.ledger.record({ id: `x402-${at}-${sale.riskCheckId}`, at, network: settled.network ?? 'unknown', payer: settled.payer ?? null, transaction: settled.transaction ?? null, price: d.settings.price, ...sale });
    req.log.info({ network: settled.network, payer: settled.payer, tx: settled.transaction, verdict: sale.verdict }, 'x402: sold a risk check');
  });

  // What an agent needs to buy one, without trying first.
  app.get('/x402', async () => ({
    service: 'Argus pre-trade risk check',
    endpoint: X402_RISK_PATH,
    method: 'POST',
    price: d.settings.price,
    accepts: accepts.map((a) => ({ network: a.network, name: NETWORK_NAME[a.network], payTo: a.payTo, asset: 'USDC', scheme: a.scheme })),
    body: { symbol: 'ETH-USD', side: 'buy', size: '0.5', maxSlippageBps: 10 },
    notes: ['Pay with any x402 client; the first request returns 402 with the payment requirements.', 'You are charged only when the check succeeds.', 'Testnet: Base Sepolia and Solana devnet test USDC.'],
  }));

  app.get<{ Querystring: { limit?: string } }>('/api/x402/sales', async (req) => ({ ...d.ledger.summary(), price: d.settings.price, data: d.ledger.list(Number(req.query.limit ?? 50) || 50) }));
}
