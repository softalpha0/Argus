// ERC-8004 feedback from the Desk (the client) to the Argus executor agent, after a paid execution.
//
// For each paid Desk execution:
// 1. Build an off-chain feedback file (the spec's shape): agent, client, score, the x402 payment
//    proof, and the execution receipt's id, hash and public URL.
// 2. Store it and serve it unchanged at /agent/feedback/<executionId>.json.
// 3. The Desk wallet calls giveFeedback(agentId, value, decimals, tag1, tag2, endpoint, uri, hash)
//    with hash = keccak256 of the exact file bytes.
//
// Score: the filled share of the order, in percent with 2 decimals (tag1 "fillRate").
// The Reputation Registry refuses feedback from the agent's owner or operators, so the Desk
// wallet must not be either; setup checks that before turning this on.

import { keccak256, toBytes, type Hex } from 'viem';
import type { DocStore } from '../db/DocStore.js';
import type { JobView } from '../uniswap/jobs.js';
import { canonicalJson, type AmmReceipt } from '../uniswap/receipt.js';

export const FEEDBACK_TAG1 = 'fillRate';
export const FEEDBACK_TAG2 = 'x402-upto';
export const FEEDBACK_DECIMALS = 2;
const COLLECTION = 'erc8004-feedback';

export interface GiveFeedbackArgs {
  agentId: bigint;
  value: bigint;
  valueDecimals: number;
  tag1: string;
  tag2: string;
  endpoint: string;
  feedbackURI: string;
  feedbackHash: Hex;
}

export interface RaterDeps {
  agentId: bigint;
  chainId: number;
  identityRegistry: string;
  /** The Desk wallet (the client giving feedback). */
  client: string;
  /** Public base URL of this server, e.g. https://argus-desk.onrender.com */
  baseUrl: string;
  explorer: string;
  /** Sends giveFeedback from the Desk wallet; resolves once mined. */
  giveFeedback(args: GiveFeedbackArgs): Promise<{ txHash: string; feedbackIndex: bigint | null }>;
  db?: DocStore;
  now?: () => number;
  log?: (msg: string) => void;
}

/** What the Desk records in the decision's outcome. */
export interface FeedbackRecord {
  agentId: string;
  value: string;
  valueDecimals: number;
  tag1: string;
  tag2: string;
  feedbackURI: string;
  feedbackHash: string;
  feedbackIndex: string | null;
  transaction: string | null;
  txUrl: string | null;
  error: string | null;
}

interface Stored {
  executionId: string;
  json: string;
  record: FeedbackRecord;
}

/** Fill share in hundredths of a percent ("66.66" -> 6666). */
export function scoreFromReceipt(receipt: AmmReceipt): bigint {
  const pct = Number(receipt.filled.pct);
  if (!Number.isFinite(pct)) return 0n;
  return BigInt(Math.round(Math.min(Math.max(pct, 0), 100) * 100));
}

export class Erc8004Rater {
  private readonly files = new Map<string, Stored>();
  private readonly now: () => number;

  constructor(private readonly d: RaterDeps) {
    this.now = d.now ?? Date.now;
  }

  async init(): Promise<void> {
    if (!this.d.db) return;
    for (const [id, s] of await this.d.db.loadAll<Stored>(COLLECTION)) this.files.set(id, s);
  }

  /** The stored feedback file, byte for byte as hashed. */
  file(executionId: string): string | undefined {
    return this.files.get(executionId)?.json;
  }

  /** Build the feedback file for a finished, paid Desk execution (not sent). */
  buildFile(decisionId: string, view: JobView, receipt: AmmReceipt): { json: string; hash: Hex; value: bigint; uri: string } {
    const base = this.d.baseUrl.replace(/\/$/, '');
    const value = scoreFromReceipt(receipt);
    const p = view.payment;
    const body = {
      agentRegistry: `eip155:${this.d.chainId}:${this.d.identityRegistry}`,
      agentId: Number(this.d.agentId),
      clientAddress: `eip155:${this.d.chainId}:${this.d.client}`,
      createdAt: new Date(this.now()).toISOString(),
      value: Number(value),
      valueDecimals: FEEDBACK_DECIMALS,
      tag1: FEEDBACK_TAG1,
      tag2: FEEDBACK_TAG2,
      endpoint: `${base}/x402/execute`,
      proofOfPayment: p?.transaction ? { fromAddress: p.payer, toAddress: p.payTo, chainId: String(this.d.chainId), txHash: p.transaction } : undefined,
      argus: {
        decisionId,
        executionId: view.id,
        receipt: { id: receipt.id, hash: receipt.hash.value, alg: 'sha256', url: `${base}/api/receipts/${receipt.id}` },
        outcome: receipt.outcome,
        filled: receipt.filled,
        vsBenchmarkBps: receipt.vsBenchmark?.bps ?? null,
        fee: p ? { scheme: p.scheme, ceiling: p.ceiling, settled: p.amount, asset: p.asset, error: p.error } : null,
      },
    };
    const json = canonicalJson(body);
    return { json, hash: keccak256(toBytes(json)), value, uri: `${base}/agent/feedback/${view.id}.json` };
  }

  /** Rate a finished Desk execution. Never throws: errors go in the record. */
  async rate(decisionId: string, view: JobView, receipt: AmmReceipt): Promise<FeedbackRecord> {
    const existing = this.files.get(view.id);
    if (existing?.record.transaction) return existing.record; // rated once only
    const f = this.buildFile(decisionId, view, receipt);
    const record: FeedbackRecord = {
      agentId: this.d.agentId.toString(),
      value: f.value.toString(),
      valueDecimals: FEEDBACK_DECIMALS,
      tag1: FEEDBACK_TAG1,
      tag2: FEEDBACK_TAG2,
      feedbackURI: f.uri,
      feedbackHash: f.hash,
      feedbackIndex: null,
      transaction: null,
      txUrl: null,
      error: null,
    };
    // The file must resolve before the transaction points at it.
    await this.save({ executionId: view.id, json: f.json, record });
    try {
      const r = await this.d.giveFeedback({
        agentId: this.d.agentId,
        value: f.value,
        valueDecimals: FEEDBACK_DECIMALS,
        tag1: FEEDBACK_TAG1,
        tag2: FEEDBACK_TAG2,
        endpoint: `${this.d.baseUrl.replace(/\/$/, '')}/x402/execute`,
        feedbackURI: f.uri,
        feedbackHash: f.hash,
      });
      record.transaction = r.txHash;
      record.txUrl = `${this.d.explorer.replace(/\/$/, '')}/tx/${r.txHash}`;
      record.feedbackIndex = r.feedbackIndex?.toString() ?? null;
      this.d.log?.(`erc8004: rated agent ${record.agentId} ${f.value}/10000 for ${view.id}, tx ${r.txHash}`);
    } catch (e) {
      record.error = e instanceof Error ? e.message.split('\n')[0]! : String(e);
      this.d.log?.(`erc8004: feedback for ${view.id} failed: ${record.error}`);
    }
    await this.save({ executionId: view.id, json: f.json, record });
    return record;
  }

  private async save(s: Stored): Promise<void> {
    this.files.set(s.executionId, s);
    await this.d.db?.put(COLLECTION, s.executionId, s);
  }
}
