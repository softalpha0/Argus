// Argus Desk decision log: one JSON record per cycle, hashed like receipts
// (SHA-256 of canonical JSON) so anyone can check a decision was not changed later.
//
// The hash covers everything known at decision time: the facts, what the LLM proposed,
// every guardrail check and what the Desk did. The execution's outcome arrives later,
// so it sits in `outcome`, outside the hash; it carries the execution receipt's own hash.

import crypto from 'node:crypto';
import { canonicalJson, type ReceiptPayment } from '../uniswap/receipt.js';
import type { FeedbackRecord } from '../erc8004/feedback.js';
import type { Check, Proposal, Verdict } from './guardrails.js';

export const DECISION_SCHEMA = 'argus.desk.decision.v1';

export type DeskAction =
  | { type: 'none' }
  | { type: 'execution_started'; executionId: string }
  | { type: 'declined_by_operator' }
  /** The executor refused: the decision was older than its age limit when it reached it. */
  | { type: 'expired'; message: string }
  /** The kill switch is on (too many failed executions in a row); nothing was asked or started. */
  | { type: 'halted'; message: string }
  | { type: 'error'; message: string };

export interface DeskDecision {
  schema: typeof DECISION_SCHEMA;
  id: string;
  at: string;
  /** Where the facts came from failing (RPC down etc.) the cycle is logged as an error with no proposal. */
  snapshot: {
    balances: { USDC: number; WETH: number };
    usd: { USDC: number; WETH: number; total: number };
    wethUsd: number;
    wethSharePct: number;
    targetSharePct: number;
    spentTodayUsd: number;
    busy: boolean;
  } | null;
  llm: { model: string; source: 'llm' | 'fallback'; ms: number; error: string | null } | null;
  proposal: Proposal | null;
  tradeUsd: number | null;
  guardrails: { verdict: Verdict; summary: string; checks: Check[] } | null;
  action: DeskAction;
  /** Set when a person approved an earlier "needs approval" decision: that decision's id. Covered by `hash`. */
  approvalOf?: string;
  hash: { alg: 'sha256'; of: 'canonical JSON of this decision without "hash" and "outcome"'; value: string };
  /** Filled in when the execution ends. Not covered by `hash`. */
  outcome?: {
    state: string;
    outcome: string | null;
    filledIn: string;
    filledOut: string;
    receiptHash: string | null;
    error: string | null;
    endedAt: string | null;
    /** The x402 fee the Desk paid Argus for this execution, when it paid. */
    fee?: ReceiptPayment | null;
    /** The Desk's ERC-8004 rating of the Argus executor for this execution. */
    rating?: FeedbackRecord;
  };
}

export type DecisionBody = Omit<DeskDecision, 'schema' | 'id' | 'at' | 'hash' | 'outcome'>;

export function decisionHash(d: Omit<DeskDecision, 'hash' | 'outcome'> | DeskDecision): string {
  const { hash: _h, outcome: _o, ...body } = d as DeskDecision;
  return crypto.createHash('sha256').update(canonicalJson(body)).digest('hex');
}

export function buildDecision(body: DecisionBody, now: number, id = `dsk_${crypto.randomBytes(8).toString('hex')}`): DeskDecision {
  const head = { schema: DECISION_SCHEMA, id, at: new Date(now).toISOString(), ...body } as const;
  return { ...head, hash: { alg: 'sha256', of: 'canonical JSON of this decision without "hash" and "outcome"', value: decisionHash(head) } };
}

export function verifyDecision(d: DeskDecision): { ok: boolean; expected: string; actual: string } {
  const actual = decisionHash(d);
  return { ok: actual === d.hash?.value, expected: d.hash?.value, actual };
}
