/**
 * Evaluates a Kiosk delivery (schema "kiosk/1": one Telegraph answer bought from a ranked miner, sold on Virtuals ACP)
 * before Argus pays for it. Every check is against Telegraph's public record, so Argus doesn't have to trust Kiosk:
 *   - the delivery is for the intent and params Argus asked for, and carries a receipt and a signal hash;
 *   - Telegraph has the signal, its commitment check passed, and it names the same intent and the same miner;
 *   - the miner returned structured data, and every value in the answer appears in the response Telegraph recorded.
 * Kiosk: https://github.com/nftkingiii/kiosk (its agent 0x3f4aa4864a6a189bbbf1e60cf5fa85f56793e697 on Base).
 */
import type { DeliveryDecision } from './evaluate.js';

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export const KIOSK_AGENT = '0x3f4aa4864a6a189bbbf1e60cf5fa85f56793e697';
export const KIOSK_OFFERING = 'telegraph_ask';

export interface KioskRequirement {
  intent: string;
  params: Record<string, unknown>;
}

export interface KioskCheck {
  name: 'request' | 'receipt' | 'signal' | 'miner' | 'grounded';
  ok: boolean | null;
  detail: string;
}

export interface KioskEvaluation {
  decision: DeliveryDecision;
  summary: string;
  checks: KioskCheck[];
  answer: unknown;
  miner: { id: string | null; rank: number | null } | null;
  signalHash: string | null;
  receipt: string | null;
  signalUrl: string | null;
}

const HASH = /^0x[0-9a-f]{64}$/i;

/** Key order doesn't matter: the same object, however it was serialised. */
function canon(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canon).join(',')}]`;
  if (v && typeof v === 'object') return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canon((v as Record<string, unknown>)[k])}`).join(',')}}`;
  return JSON.stringify(v);
}

/** A number appears in the recorded text as written, or as the same value in another form (1.50 vs 1.5). */
function numberIn(text: string, x: unknown): boolean {
  if (typeof x !== 'number' || !Number.isFinite(x)) return false;
  if (text.includes(String(x).toLowerCase())) return true;
  for (const m of text.matchAll(/-?\d+(?:\.\d+)?(?:e[+-]?\d+)?/g)) if (Number(m[0]) === x) return true;
  return false;
}

/**
 * Whether every value in `answer` is grounded in the miner's recorded response: either the same field holds the same
 * value, or each leaf value appears somewhere in the response. Null fields are allowed (the node fills fields the miner
 * didn't send), but at least one field must carry a value.
 */
export function grounded(answer: unknown, recorded: unknown): boolean {
  if (!answer || typeof answer !== 'object' || Array.isArray(answer)) return canon(answer) === canon(recorded);
  if (!recorded || typeof recorded !== 'object' || Array.isArray(recorded)) return false;
  const rec = recorded as Record<string, unknown>;
  const text = JSON.stringify(recorded).toLowerCase();
  const leaves = (v: unknown): unknown[] => (v && typeof v === 'object' ? Object.values(v).flatMap(leaves) : [v]);
  const appears = (x: unknown) => x === null || x === undefined || typeof x === 'boolean' || (typeof x === 'string' ? x === '' || text.includes(x.toLowerCase()) : numberIn(text, x));
  let valued = 0;
  for (const [k, v] of Object.entries(answer)) {
    if (v === null || v === undefined) continue;
    valued++;
    if (k in rec && canon(v) === canon(rec[k])) continue;
    if (!leaves(v).every(appears)) return false;
  }
  return valued > 0;
}

/** The miner id the signal names, compared with the delivery's: same id, or (across the 2 Dec id change) same slug. */
async function sameMiner(node: string, signal: Record<string, unknown>, stated: string, f: FetchLike, timeoutMs: number): Promise<boolean | null> {
  const id = signal.subnet_id;
  if (id === undefined || id === null) return null;
  if (String(id) === stated) return true;
  const slug = signal.miner_slug;
  if (typeof slug !== 'string' || !slug) return false;
  try {
    const res = await f(`${node}/api/miners/${encodeURIComponent(stated)}`, { signal: AbortSignal.timeout(timeoutMs) });
    if (res.status === 404) return false;
    if (!res.ok) return null;
    return ((await res.json()) as { miner?: { slug?: unknown } }).miner?.slug === slug;
  } catch {
    return null;
  }
}

/** Checks one Kiosk delivery against what Argus asked for and against Telegraph's record. */
export async function evaluateKioskDelivery(
  nodeUrl: string,
  asked: KioskRequirement,
  input: unknown,
  opts: { fetch?: FetchLike; timeoutMs?: number } = {},
): Promise<KioskEvaluation> {
  const node = nodeUrl.replace(/\/$/, '');
  const f = opts.fetch ?? fetch;
  const timeoutMs = opts.timeoutMs ?? 30_000;
  let d: Record<string, unknown> | null = null;
  if (typeof input === 'string') {
    try { d = JSON.parse(input) as Record<string, unknown>; } catch { d = null; }
  } else if (input && typeof input === 'object') d = input as Record<string, unknown>;

  const checks: KioskCheck[] = [];
  const minerObj = (d?.miner ?? null) as { id?: unknown; rank?: unknown } | null;
  const out: KioskEvaluation = {
    decision: 'reject',
    summary: '',
    checks,
    answer: d?.answer ?? null,
    miner: minerObj ? { id: minerObj.id === undefined || minerObj.id === null ? null : String(minerObj.id), rank: typeof minerObj.rank === 'number' ? minerObj.rank : null } : null,
    signalHash: typeof d?.signal === 'string' ? d.signal : null,
    receipt: typeof d?.receipt === 'string' ? d.receipt : null,
    signalUrl: null,
  };
  const fail = (name: KioskCheck['name'], detail: string): KioskEvaluation => {
    checks.push({ name, ok: false, detail });
    return { ...out, decision: 'reject', summary: `Rejected: ${detail}` };
  };

  if (!d || d.schema !== 'kiosk/1') return fail('request', 'not a Kiosk delivery (schema kiosk/1)');
  if (d.intent !== asked.intent) return fail('request', `delivery is for ${String(d.intent)}, asked ${asked.intent}`);
  if (canon(d.params ?? {}) !== canon(asked.params)) return fail('request', 'delivery params differ from the request');
  if (d.status !== 'answered') return fail('request', `Kiosk delivered no answer (${String(d.status)})`);
  checks.push({ name: 'request', ok: true, detail: `answers ${asked.intent} ${JSON.stringify(asked.params)}` });

  if (!HASH.test(out.receipt ?? '')) return fail('receipt', 'no Telegraph payment receipt');
  checks.push({ name: 'receipt', ok: true, detail: `receipt ${out.receipt!.slice(0, 10)}…` });
  if (!HASH.test(out.signalHash ?? '')) return fail('signal', 'no signal hash');

  out.signalUrl = `${node}/engine/v1/signal/${out.signalHash}`;
  let body: Record<string, unknown> | null = null;
  try {
    const res = await f(out.signalUrl, { signal: AbortSignal.timeout(timeoutMs) });
    if (res.status === 404) return fail('signal', 'Telegraph has no record of that signal');
    if (!res.ok) throw new Error(`node answered ${res.status}`);
    body = (await res.json()) as Record<string, unknown>;
  } catch (err) {
    checks.push({ name: 'signal', ok: null, detail: `could not reach the Telegraph node (${(err as Error).message})` });
    return { ...out, decision: 'inconclusive', summary: "Inconclusive: the Telegraph node didn't answer; not paying until it does." };
  }
  const signal = (body.signal ?? {}) as Record<string, unknown>;
  const payload = (body.payload ?? {}) as Record<string, unknown>;
  const verification = (body.verification ?? {}) as Record<string, unknown>;
  if (verification.verified === false) return fail('signal', "the signal's commitment check failed on the node");
  const intent = signal.intent_id ?? payload.intent_id;
  if (intent !== asked.intent) return fail('signal', `the signal is for ${String(intent)}, asked ${asked.intent}`);
  checks.push({ name: 'signal', ok: true, detail: `on Telegraph's record for ${asked.intent}${verification.verified === true ? ', commitment verified' : ''}` });

  const stated = out.miner?.id;
  if (!stated) return fail('miner', 'delivery names no miner');
  const same = await sameMiner(node, signal, stated, f, timeoutMs);
  if (same === false) return fail('miner', `the signal is from miner ${String(signal.subnet_id)}, the delivery names ${stated}`);
  checks.push({ name: 'miner', ok: same, detail: same ? `miner ${stated}${out.miner?.rank ? ` (rank ${out.miner.rank})` : ''} matches the signal` : "couldn't confirm the miner id" });

  const recorded = payload.response;
  if (!recorded || typeof recorded !== 'object' || Array.isArray(recorded)) return fail('grounded', 'the miner returned no structured data (Telegraph recorded a non-JSON response)');
  if (d.answerTruncated !== true && !grounded(d.answer, recorded)) return fail('grounded', "the answer isn't grounded in the response Telegraph recorded");
  checks.push({ name: 'grounded', ok: true, detail: d.answerTruncated === true ? 'answer truncated by Kiosk; the recorded response is the reference' : "every value appears in the miner's recorded response" });

  const unsure = checks.some((c) => c.ok === null);
  return {
    ...out,
    decision: unsure ? 'inconclusive' : 'accept',
    summary: unsure ? 'Inconclusive: the miner id could not be confirmed on the node.' : `Verified against Telegraph: ${asked.intent} from miner ${stated}, receipt and signal match, answer grounded in the recorded response.`,
  };
}
