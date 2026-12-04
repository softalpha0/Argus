// Argus Desk: ask the LLM (Claude) for one decision: trade or wait.
// The reply must be JSON in a fixed shape. Anything else (bad JSON, wrong shape,
// a refusal, an API error, a timeout) becomes "wait", with the reason logged.
// Guardrails (guardrails.ts) still check every trade the LLM proposes.

import Anthropic from '@anthropic-ai/sdk';
import { z } from 'zod';
import { wethShare, type DeskLimits, type DeskToken, type Proposal } from './guardrails.js';

/** What the Desk knows when it asks. */
export interface DeskSnapshot {
  now: number;
  balances: Record<DeskToken, { amount: number; usd: number }>;
  /** USD price of 1 WETH, from a live quote. */
  wethUsd: number;
  spentTodayUsd: number;
  lastTradeAt?: number;
  busy: boolean;
}

/** The one call propose() needs, so tests can use a fake. */
export interface LlmClient {
  readonly model: string;
  complete(req: { system: string; user: string; schema: Record<string, unknown>; signal: AbortSignal }): Promise<{ text: string | null; stopReason: string | null }>;
}

export interface ProposeResult {
  proposal: Proposal;
  /** "llm": the LLM's own decision. "fallback": we waited because the LLM failed. */
  source: 'llm' | 'fallback';
  error: string | null;
  raw: string | null;
  model: string;
  ms: number;
}

export const SYSTEM_PROMPT = `You are Argus Desk, a treasury agent for a small wallet on Base Sepolia (a testnet) that holds USDC and WETH.
Your job: keep the WETH share of the portfolio's USD value near the target split. When it has drifted more than the allowed points, propose one trade that moves it back toward target without overshooting. Otherwise wait.

A trade is executed by Argus on Uniswap, split into slices over a deadline, and never fills worse than maxSlippageBps below the arrival quote.

Rules you must follow:
- Sell the overweight token: tokenIn "USDC" buys WETH, tokenIn "WETH" buys USDC.
- amountIn is a decimal string in tokenIn units, no more than the wallet holds.
- Stay within maxTradeUsd per trade and within the remaining daily budget.
- Trades above approvalAboveUsd wait for a person to approve them; keep trades at or below it so they can run now.
- maxSlippageBps must be a whole number from 1 to the limit given.
- slices 1 to 20, deadlineSec 10 to 3600. Prefer 3 slices over 60 to 120 seconds for trades this small.
- If another execution is running or the cooldown has not passed, wait.
- Code checks every rule after you; a trade that breaks one is blocked.

Reply with JSON only, matching the schema. For "wait", set tokenIn to "NONE", amountIn to "0", and slices, deadlineSec and maxSlippageBps to 0. "reason" is one or two plain sentences a person can read in a feed, citing the numbers you used.`;

/** JSON schema sent to the API (structured outputs). */
export const PROPOSAL_SCHEMA = {
  // No nulls or mixed types: plain enums and numbers are the safest shape for structured outputs.
  type: 'object',
  properties: {
    action: { type: 'string', enum: ['trade', 'wait'] },
    tokenIn: { type: 'string', enum: ['USDC', 'WETH', 'NONE'] },
    amountIn: { type: 'string' },
    slices: { type: 'integer' },
    deadlineSec: { type: 'integer' },
    maxSlippageBps: { type: 'integer' },
    reason: { type: 'string' },
  },
  required: ['action', 'tokenIn', 'amountIn', 'slices', 'deadlineSec', 'maxSlippageBps', 'reason'],
  additionalProperties: false,
} as const;

// Our own check of the reply, whatever the API promised.
const Reply = z.discriminatedUnion('action', [
  z.object({ action: z.literal('wait'), reason: z.string().min(1).max(600) }).passthrough(),
  z.object({
    action: z.literal('trade'),
    tokenIn: z.enum(['USDC', 'WETH']),
    amountIn: z.string().regex(/^\d+(\.\d+)?$/),
    slices: z.number().int(),
    deadlineSec: z.number().int(),
    maxSlippageBps: z.number().int(),
    reason: z.string().min(1).max(600),
  }),
]);

const r2 = (x: number) => Math.round(x * 100) / 100;

/** The facts the LLM sees, as JSON. Plain numbers only, nothing it could mistake for instructions. */
export function describeSnapshot(s: DeskSnapshot, lim: DeskLimits): string {
  const share = wethShare(s.balances);
  const cooldownLeft = s.lastTradeAt === undefined ? 0 : Math.max(0, Math.ceil(lim.cooldownSec - (s.now - s.lastTradeAt) / 1000));
  return JSON.stringify(
    {
      time: new Date(s.now).toISOString(),
      balances: {
        USDC: { amount: s.balances.USDC.amount, usd: r2(s.balances.USDC.usd) },
        WETH: { amount: s.balances.WETH.amount, usd: r2(s.balances.WETH.usd) },
      },
      wethPriceUsd: r2(s.wethUsd),
      portfolioUsd: r2(s.balances.USDC.usd + s.balances.WETH.usd),
      wethSharePct: r2(share * 100),
      targetWethSharePct: r2(lim.targetSplit * 100),
      allowedDriftPts: lim.driftPct,
      limits: {
        maxTradeUsd: lim.maxTradeUsd,
        approvalAboveUsd: lim.approvalAboveUsd,
        dailyBudgetUsd: lim.dailyUsd,
        spentTodayUsd: r2(s.spentTodayUsd),
        remainingTodayUsd: r2(Math.max(0, lim.dailyUsd - s.spentTodayUsd)),
        maxSlippageBps: lim.maxSlippageBps,
      },
      anotherExecutionRunning: s.busy,
      cooldownSecondsLeft: cooldownLeft,
    },
    null,
    2,
  );
}

export async function propose(s: DeskSnapshot, lim: DeskLimits, llm: LlmClient, opts: { timeoutMs?: number } = {}): Promise<ProposeResult> {
  const t0 = Date.now();
  const timeoutMs = opts.timeoutMs ?? 30_000;
  const ac = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const fallback = (error: string, raw: string | null = null): ProposeResult => ({
    proposal: { action: 'wait', reason: `Waiting: ${error}` },
    source: 'fallback',
    error,
    raw,
    model: llm.model,
    ms: Date.now() - t0,
  });

  let text: string | null;
  try {
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        ac.abort();
        reject(new Error(`no answer from the LLM within ${Math.round(timeoutMs / 1000)}s`));
      }, timeoutMs);
    });
    const res = await Promise.race([llm.complete({ system: SYSTEM_PROMPT, user: describeSnapshot(s, lim), schema: PROPOSAL_SCHEMA, signal: ac.signal }), timeout]);
    if (res.stopReason === 'refusal') return fallback('the LLM declined to answer');
    if (res.stopReason === 'max_tokens') return fallback('the LLM reply was cut off', res.text);
    text = res.text;
  } catch (e) {
    return fallback(e instanceof Error ? e.message : String(e));
  } finally {
    clearTimeout(timer);
  }

  if (!text) return fallback('the LLM sent no text');
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return fallback('the LLM reply was not valid JSON', text);
  }
  const parsed = Reply.safeParse(json);
  if (!parsed.success) return fallback(`the LLM reply had the wrong shape (${parsed.error.issues[0]?.path.join('.') || 'root'}: ${parsed.error.issues[0]?.message})`, text);

  const p = parsed.data;
  const proposal: Proposal =
    p.action === 'wait'
      ? { action: 'wait', reason: p.reason }
      : { action: 'trade', tokenIn: p.tokenIn, amountIn: p.amountIn, slices: p.slices, deadlineSec: p.deadlineSec, maxSlippageBps: p.maxSlippageBps, reason: p.reason };
  return { proposal, source: 'llm', error: null, raw: text, model: llm.model, ms: Date.now() - t0 };
}

/** Claude through the Anthropic SDK: structured JSON output, low effort, server-side refusal fallback. */
export function anthropicLlm(cfg: { apiKey: string; model?: string; client?: Anthropic }): LlmClient {
  const client = cfg.client ?? new Anthropic({ apiKey: cfg.apiKey, maxRetries: 1 });
  const model = cfg.model || 'claude-opus-5-5';
  return {
    model,
    async complete({ system, user, schema, signal }) {
      const msg = await client.beta.messages.create(
        {
          model,
          max_tokens: 16000,
          system,
          messages: [{ role: 'user', content: user }],
          output_config: { effort: 'low', format: { type: 'json_schema', schema } },
          betas: ['server-side-fallback-2026-07-01'],
          fallbacks: 'default',
        },
        { signal },
      );
      const text = msg.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('');
      return { text: text || null, stopReason: msg.stop_reason };
    },
  };
}

/** Build the LLM client from env, or null when LLM_PROVIDER / LLM_API_KEY are not set. */
export function llmFromEnv(env: Record<string, string | undefined>): LlmClient | null {
  const provider = env.LLM_PROVIDER?.trim().toLowerCase();
  const apiKey = env.LLM_API_KEY?.trim();
  if (!provider || !apiKey) return null;
  if (provider !== 'anthropic') throw new Error(`LLM_PROVIDER "${provider}" is not supported; use "anthropic"`);
  return anthropicLlm({ apiKey, model: env.LLM_MODEL?.trim() || undefined });
}
