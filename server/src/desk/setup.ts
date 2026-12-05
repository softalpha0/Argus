// Build the Argus Desk from .env. Returns null (Desk off) when the Uniswap venue or the LLM is not configured.

import type { DocStore } from '../db/DocStore.js';
import type { UniswapSetup } from '../uniswap/setup.js';
import { Desk, type DeskDeps } from './Desk.js';
import { deskLimitsFromEnv } from './guardrails.js';
import { llmFromEnv } from './propose.js';

export async function deskFromEnv(
  env: NodeJS.ProcessEnv,
  uniswap: UniswapSetup | null,
  db: DocStore | undefined,
  log: (msg: string) => void,
  extra: Pick<DeskDeps, 'confirm' | 'startExecution' | 'rate'> = {},
): Promise<Desk | null> {
  if (!uniswap) {
    log('Desk off (the Uniswap venue is off)');
    return null;
  }
  const llm = llmFromEnv(env);
  if (!llm) {
    log('Desk off (set LLM_PROVIDER=anthropic and LLM_API_KEY)');
    return null;
  }
  const limits = deskLimitsFromEnv(env);
  const intervalSec = Number(env.DESK_INTERVAL_SEC?.trim() || 90);
  const killAfter = Number(env.DESK_KILL_AFTER?.trim() || 3);
  if (!Number.isInteger(killAfter) || killAfter < 1) throw new Error('DESK_KILL_AFTER must be a whole number, 1 or more');
  const approvalTtlSec = Number(env.DESK_APPROVAL_TTL_SEC?.trim() || 900);
  if (!Number.isInteger(approvalTtlSec) || approvalTtlSec < 60) throw new Error('DESK_APPROVAL_TTL_SEC must be a whole number, 60 or more');
  const desk = new Desk({
    approvalTtlSec,
    jobs: uniswap.jobs,
    market: uniswap.market,
    llm,
    limits,
    owner: uniswap.wallet,
    intervalSec,
    killAfter,
    db,
    collection: 'desk-decisions',
    log,
    ...extra,
  });
  await desk.init();
  return desk;
}
