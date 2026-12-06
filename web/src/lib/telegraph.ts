/** Shapes of the Telegraph data the server returns (see server/src/api/receipt.ts and telegraph/Ledger.ts). */

export interface TgAnswer {
  requestedMinerId: string | null;
  minerId: string | null;
  minerName: string | null;
  price?: string | null;
  value?: string | number | null;
  liquidityUsd?: number | null;
  ok: boolean;
  error: string | null;
  costUsd: number | null;
  signalHash: string | null;
  receiptHash: string | null;
  txHash: string | null;
  durationMs?: number;
  late?: boolean;
}

export interface TgCheckView {
  intent: string;
  status: 'pass' | 'blocked' | 'unavailable';
  reason: string | null;
  consensus: string;
  consensusPrice: string | null;
  venueMid: string;
  deviationBps: string | null;
  maxDeviationBps: number;
  quorum: { asked: number; answered: number; agreeing: number; required: number } | null;
  outliers: string[];
  answers: TgAnswer[];
  totalCostUsd: number | null;
}

export interface TgLiquidityView {
  action: 'keep' | 'patient' | 'refuse';
  reasons: string[];
  presetBefore: string;
  presetAfter: string;
  strike: { depthUsd10bps: string; orderUsd: string; avgFillPrice: string | null; slippageBps: string | null; fullyCovered: boolean };
  market: { status: string; reason: string | null; liquidityUsd: string | null; consensus: string; totalCostUsd: number; params: { pool: string; chain: string }; answers: TgAnswer[] } | null;
}

/** The pre-trade check fields at the top level, plus the deadline re-check and the liquidity plan. */
/** Strike's order-book API, checked by a partner miner (MONEY OWED) before the order. */
export interface TgVenueView {
  intent: string;
  params: { url: string };
  status: 'healthy' | 'degraded' | 'down' | 'unavailable';
  reason: string;
  statusCode: number | null;
  latencyMs: number | null;
  checkedBy: { partner: string; minerId: string | null };
  /** telegraph: paid, with a receipt. direct: the partner's own endpoint, unpaid (the node can't route this intent yet). */
  via?: 'telegraph' | 'direct' | null;
  totalCostUsd: number;
  signalHash: string | null;
  receiptHash: string | null;
  /** Strike's API uptime over the last 24 hours from the partner's probes (SLA_COMPLIANCE_GENERAL, paid). */
  uptime?: { uptimePct: number | null; targetPct: number | null; compliant: boolean | null; costUsd: number; signalHash: string | null; receiptHash: string | null; probes: string } | null;
}

export type TgExecutionView = Partial<TgCheckView> & { preCross: TgCheckView | null; liquidity: TgLiquidityView | null; venue?: TgVenueView | null };

export interface LedgerEntry {
  id: string;
  at: number;
  network: string;
  executionId: string | null;
  mode: 'paper' | 'live';
  symbol?: string;
  side: 'buy' | 'sell';
  size: string;
  kind: 'pre-trade' | 'liquidity' | 'pre-cross' | 'risk-check' | 'venue-health';
  intent: string;
  params: Record<string, unknown>;
  status: string;
  decision: string;
  saved: boolean;
  reason: string | null;
  value: string | null;
  venueRef: string | null;
  deviationBps: string | null;
  limitBps: number | null;
  consensus: string | null;
  quorum: { asked: number; answered: number; agreeing: number; required: number } | null;
  totalCostUsd: number;
  answers: (TgAnswer & { value: string | null; httpStatus: number | null; late: boolean })[];
}

export interface LedgerSummary {
  node: string;
  paymentNetwork: string;
  venue: string;
  mode: string;
  paidRequests: number;
  failedRequests: number;
  spentUsd: number;
  checks: { total: number; preTrade: Record<string, number>; liquidity: Record<string, number>; preCross: Record<string, number>; riskCheck?: Record<string, number> };
  riskChecksSold?: number;
  ordersRefused: number;
  marketOrdersRefused: number;
  workedPatiently: number;
  executions: number;
  miners: { minerId: string; minerName: string | null; intents: string[]; asked: number; answered: number; medianDeviationBps: string | null; medianMs: number | null; answerRate?: number | null; compared?: number; agreed?: number; agreementRate?: number | null; paidUsd?: number; costPerGoodAnswerUsd?: number | null }[];
  argusMiner: { intent?: string; servedRequests: number; failedRequests?: number; bySymbol?: Record<string, number>; lastServedAt?: number | null };
  firstAt: number | null;
  lastAt: number | null;
}

export interface Verification {
  ok: boolean;
  unreachable?: boolean;
  found: boolean;
  verified: boolean | null;
  intent: boolean | null;
  miner: boolean | null;
  value: boolean | null;
  nodeValue: string | null;
  url: string;
  error: string | null;
}

export const DEFAULT_NODE = 'https://devnode.telegraphprotocol.com';
export const signalUrl = (hash: string, node = DEFAULT_NODE) => `${node.replace(/\/$/, '')}/engine/v1/signal/${hash}`;
export const shortHash = (h: string | null | undefined) => (h ? `${h.slice(0, 8)}…${h.slice(-4)}` : '—');
