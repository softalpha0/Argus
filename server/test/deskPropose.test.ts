import type Anthropic from '@anthropic-ai/sdk';
import { describe, expect, it } from 'vitest';
import { checkProposal, type DeskLimits } from '../src/desk/guardrails.js';
import { anthropicLlm, describeSnapshot, llmFromEnv, propose, PROPOSAL_SCHEMA, type DeskSnapshot, type LlmClient } from '../src/desk/propose.js';

const limits: DeskLimits = { maxTradeUsd: 10, dailyUsd: 50, maxSlippageBps: 100, approvalAboveUsd: 8, cooldownSec: 90, targetSplit: 0.5, driftPct: 5 };
const snap: DeskSnapshot = {
  now: Date.UTC(2026, 11, 5, 10, 0, 0),
  balances: { USDC: { amount: 20, usd: 20 }, WETH: { amount: 0.002, usd: 5 } },
  wethUsd: 2500,
  spentTodayUsd: 0,
  busy: false,
};

const fake = (reply: string | null | (() => Promise<never>), stopReason = 'end_turn'): LlmClient => ({
  model: 'fake',
  async complete() {
    if (typeof reply === 'function') return reply();
    return { text: reply, stopReason };
  },
});

const TRADE = JSON.stringify({ action: 'trade', tokenIn: 'USDC', amountIn: '5', slices: 3, deadlineSec: 90, maxSlippageBps: 100, reason: 'WETH is 20% vs 50% target; buy $5 of WETH.' });

describe('propose', () => {
  it('passes the LLM trade through, and the guardrails allow it', async () => {
    const r = await propose(snap, limits, fake(TRADE));
    expect(r).toMatchObject({ source: 'llm', error: null, model: 'fake' });
    expect(r.proposal).toEqual({ action: 'trade', tokenIn: 'USDC', amountIn: '5', slices: 3, deadlineSec: 90, maxSlippageBps: 100, reason: 'WETH is 20% vs 50% target; buy $5 of WETH.' });
    expect(checkProposal(r.proposal, { ...snap, tradeUsd: 5 }, limits).verdict).toBe('allow');
  });

  it('passes a wait through', async () => {
    const wait = JSON.stringify({ action: 'wait', tokenIn: 'NONE', amountIn: '0', slices: 0, deadlineSec: 0, maxSlippageBps: 0, reason: 'Balanced.' });
    expect((await propose(snap, limits, fake(wait))).proposal).toEqual({ action: 'wait', reason: 'Balanced.' });
  });

  it('a well-formed but rule-breaking trade still reaches the guardrails, which block it', async () => {
    const greedy = JSON.stringify({ action: 'trade', tokenIn: 'USDC', amountIn: '20', slices: 3, deadlineSec: 90, maxSlippageBps: 900, reason: 'All in.' });
    const r = await propose(snap, limits, fake(greedy));
    expect(r.source).toBe('llm');
    const g = checkProposal(r.proposal, { ...snap, tradeUsd: 20 }, limits);
    expect(g.verdict).toBe('blocked');
    expect(g.checks.filter((c) => !c.pass).map((c) => c.name)).toEqual(['max trade size', 'slippage limit', 'no overshoot']);
  });

  it.each([
    ['invalid JSON', 'sure! buy some WETH', /not valid JSON/],
    ['wrong shape', JSON.stringify({ action: 'trade', tokenIn: 'DAI', amountIn: '5', slices: 3, deadlineSec: 90, maxSlippageBps: 50, reason: 'x' }), /wrong shape \(tokenIn/],
    ['amount not a number', JSON.stringify({ action: 'trade', tokenIn: 'USDC', amountIn: 'all', slices: 3, deadlineSec: 90, maxSlippageBps: 50, reason: 'x' }), /wrong shape \(amountIn/],
    ['unknown action', JSON.stringify({ action: 'yolo', reason: 'x' }), /wrong shape/],
    ['empty reply', null, /no text/],
  ])('%s means wait', async (_name, reply, err) => {
    const r = await propose(snap, limits, fake(reply as string | null));
    expect(r.source).toBe('fallback');
    expect(r.proposal.action).toBe('wait');
    expect(r.error).toMatch(err);
    expect(r.proposal.reason).toMatch(/^Waiting: /);
  });

  it('a refusal or a cut-off reply means wait', async () => {
    expect((await propose(snap, limits, fake(TRADE, 'refusal'))).error).toBe('the LLM declined to answer');
    expect((await propose(snap, limits, fake('{"action":', 'max_tokens'))).error).toBe('the LLM reply was cut off');
  });

  it('an API error means wait', async () => {
    const r = await propose(snap, limits, fake(() => Promise.reject(new Error('401 invalid x-api-key'))));
    expect(r).toMatchObject({ source: 'fallback', error: '401 invalid x-api-key' });
  });

  it('the schema has no nulls or mixed types (the API rejected an enum with type [string, null])', () => {
    for (const v of Object.values(PROPOSAL_SCHEMA.properties)) expect(typeof v.type).toBe('string');
    expect(JSON.stringify(PROPOSAL_SCHEMA)).not.toContain('null');
  });

  it('a "trade" with tokenIn NONE is the wrong shape, so wait', async () => {
    const r = await propose(snap, limits, fake(JSON.stringify({ action: 'trade', tokenIn: 'NONE', amountIn: '5', slices: 3, deadlineSec: 90, maxSlippageBps: 50, reason: 'x' })));
    expect(r.source).toBe('fallback');
  });

  it('a timeout means wait, and the request is aborted', async () => {
    let aborted = false;
    const slow: LlmClient = {
      model: 'slow',
      complete: ({ signal }) =>
        new Promise((resolve) => {
          signal.addEventListener('abort', () => (aborted = true));
          setTimeout(() => resolve({ text: TRADE, stopReason: 'end_turn' }), 1000);
        }),
    };
    const r = await propose(snap, limits, slow, { timeoutMs: 50 });
    expect(r).toMatchObject({ source: 'fallback', error: 'no answer from the LLM within 0s' });
    expect(r.proposal.action).toBe('wait');
    expect(aborted).toBe(true);
  });
});

describe('what the LLM sees', () => {
  it('a plain JSON fact sheet with the share, target, budget and cooldown', () => {
    const facts = JSON.parse(describeSnapshot({ ...snap, spentTodayUsd: 12.345, lastTradeAt: snap.now - 30_000 }, limits));
    expect(facts).toMatchObject({ wethSharePct: 20, targetWethSharePct: 50, allowedDriftPts: 5, portfolioUsd: 25, wethPriceUsd: 2500, cooldownSecondsLeft: 60, anotherExecutionRunning: false });
    expect(facts.limits).toEqual({ maxTradeUsd: 10, approvalAboveUsd: 8, dailyBudgetUsd: 50, spentTodayUsd: 12.35, remainingTodayUsd: 37.66, maxSlippageBps: 100 });
  });
});

describe('Claude client', () => {
  it('sends structured output, low effort and the refusal fallback; reads the text back', async () => {
    let sent: Record<string, unknown> | undefined;
    const client = {
      beta: {
        messages: {
          create: async (body: Record<string, unknown>) => {
            sent = body;
            return { content: [{ type: 'text', text: TRADE }], stop_reason: 'end_turn' };
          },
        },
      },
    } as unknown as Anthropic;
    const llm = anthropicLlm({ apiKey: 'x', client });
    expect(llm.model).toBe('claude-opus-5-5');
    const r = await propose(snap, limits, llm);
    expect(r.source).toBe('llm');
    expect(sent).toMatchObject({
      model: 'claude-opus-5-5',
      output_config: { effort: 'low', format: { type: 'json_schema', schema: PROPOSAL_SCHEMA } },
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
    });
    expect(sent).not.toHaveProperty('thinking');
  });

  it('llmFromEnv: off without settings, Claude with them, rejects other providers', () => {
    expect(llmFromEnv({})).toBeNull();
    expect(llmFromEnv({ LLM_PROVIDER: 'anthropic' })).toBeNull();
    expect(llmFromEnv({ LLM_PROVIDER: 'anthropic', LLM_API_KEY: 'k', LLM_MODEL: 'claude-sonnet-5-5' })!.model).toBe('claude-sonnet-5-5');
    expect(() => llmFromEnv({ LLM_PROVIDER: 'openai', LLM_API_KEY: 'k' })).toThrow('not supported');
  });
});
