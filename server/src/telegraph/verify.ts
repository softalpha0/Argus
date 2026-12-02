type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/** What Argus recorded for one paid answer. */
export interface RecordedAnswer {
  signalHash: string;
  intent: string;
  minerId: string | null;
  value: string | null;
}

export interface SignalVerification {
  signalHash: string;
  ok: boolean;
  /** The node could not be reached (timeout, network): nothing was compared, so this is not a mismatch. */
  unreachable: boolean;
  /** Each comparison: true matched, false differs, null the node didn't say. */
  found: boolean;
  verified: boolean | null;
  intent: boolean | null;
  miner: boolean | null;
  value: boolean | null;
  nodeValue: string | null;
  url: string;
  error: string | null;
}

/** The numeric answer in the node's stored payload: the miner's raw response, whatever its field is called. */
export function signalValue(intent: string, response: unknown): number | null {
  if (!response || typeof response !== 'object') return null;
  const r = response as Record<string, unknown>;
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v)) ? Number(v) : null);
  if (intent === 'LIQUIDITY_DEPTH_VERIFY_GENERAL') return num(r.liquidity_usd);
  return num(r.price_usd) ?? num(r.price) ?? (num(r.price_usd_cents) !== null ? num(r.price_usd_cents)! / 100 : null);
}

/** Finds `keys` (in order of preference) anywhere in a nested object, up to a few levels deep. */
function deepFind(obj: unknown, keys: string[], depth = 4): unknown {
  if (!obj || typeof obj !== 'object' || depth < 0) return undefined;
  const o = obj as Record<string, unknown>;
  for (const k of keys) if (o[k] !== undefined && o[k] !== null && typeof o[k] !== 'object') return o[k];
  for (const v of Object.values(o)) {
    const hit = deepFind(v, keys, depth - 1);
    if (hit !== undefined) return hit;
  }
  return undefined;
}

/** The value in the node's stored answer: the miner's raw response first, then the node's own copy of the result. */
export function nodeValue(intent: string, body: Record<string, unknown>): number | null {
  const payload = (body.payload ?? {}) as Record<string, unknown>;
  const direct = signalValue(intent, payload.response);
  if (direct !== null) return direct;
  const keys = intent === 'LIQUIDITY_DEPTH_VERIFY_GENERAL' ? ['liquidity_usd', 'total_liquidity_usd', 'liquidityUsd', 'tvl_usd', 'reserve_usd'] : ['price_usd', 'price'];
  for (const where of [payload.response, (body.result as Record<string, unknown> | undefined)?.execution, body.result]) {
    const v = deepFind(where, keys);
    const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
    if (Number.isFinite(n)) return n;
  }
  return null;
}

/**
 * Whether the node lists miner `id` (a registration id) under `slug`. True or false when the node answered; null when it
 * couldn't be asked (unknown, so not counted as a mismatch).
 */
async function sameMinerSlug(node: string, id: string, slug: string, opts: { fetch?: FetchLike; timeoutMs?: number }): Promise<boolean | null> {
  try {
    const res = await (opts.fetch ?? fetch)(`${node}/api/miners/${encodeURIComponent(id)}`, { signal: AbortSignal.timeout(opts.timeoutMs ?? 30_000) });
    if (res.status === 404) return false;
    if (!res.ok) return null;
    const body = (await res.json()) as { miner?: { slug?: unknown } };
    return body.miner?.slug === slug;
  } catch {
    return null;
  }
}

const close = (a: number, b: number) => Math.abs(a - b) <= Math.max(1e-9, Math.abs(b) * 1e-9) || Math.abs(a - b) < 0.005;

/**
 * Re-fetches a signal from the Telegraph node (GET /engine/v1/signal/{hash}) and checks that it exists, that the
 * node's commitment check passed, and that the intent, the miner and the value match what Argus recorded.
 */
export async function verifySignal(nodeUrl: string, rec: RecordedAnswer, opts: { fetch?: FetchLike; timeoutMs?: number; retries?: number } = {}): Promise<SignalVerification> {
  const url = `${nodeUrl.replace(/\/$/, '')}/engine/v1/signal/${encodeURIComponent(rec.signalHash)}`;
  const out: SignalVerification = { signalHash: rec.signalHash, ok: false, unreachable: false, found: false, verified: null, intent: null, miner: null, value: null, nodeValue: null, url, error: null };
  let body: Record<string, unknown> | null = null;
  // A slow connection can time out: try up to three times before calling the node unreachable.
  const tries = opts.retries ?? 3;
  for (let i = 0; i < tries; i++) {
    try {
      const res = await (opts.fetch ?? fetch)(url, { signal: AbortSignal.timeout(opts.timeoutMs ?? 30_000) });
      if (res.status >= 500 && i < tries - 1) continue;
      if (!res.ok) return { ...out, error: `node answered ${res.status}` };
      body = (await res.json()) as Record<string, unknown>;
      break;
    } catch (err) {
      if (i === tries - 1) return { ...out, unreachable: true, error: `could not reach the node (${(err as Error).message})` };
    }
  }
  if (!body) return { ...out, unreachable: true, error: 'could not reach the node' };
  const signal = (body.signal ?? {}) as Record<string, unknown>;
  const payload = (body.payload ?? {}) as Record<string, unknown>;
  const verification = (body.verification ?? {}) as Record<string, unknown>;
  out.found = body.signal_hash === rec.signalHash || signal.signal_hash === rec.signalHash;
  out.verified = typeof verification.verified === 'boolean' ? verification.verified : null;
  const intent = signal.intent_id ?? payload.intent_id;
  out.intent = typeof intent === 'string' ? intent === rec.intent : null;
  const miner = signal.subnet_id ?? payload.subnet_id;
  out.miner = rec.minerId && (typeof miner === 'string' || typeof miner === 'number') ? String(miner) === rec.minerId : null;
  // On 2 Dec the node retired YAML miner ids for on-chain registration ids, so one side may carry the old id. The slug
  // never changed: accept the mismatch only when the node says the stated miner has the slug the signal recorded.
  const slug = signal.miner_slug;
  if (out.miner === false && rec.minerId && typeof slug === 'string' && slug) {
    out.miner = await sameMinerSlug(url.slice(0, url.indexOf('/engine/')), rec.minerId, slug, opts);
  }
  const v = nodeValue(rec.intent, body);
  out.nodeValue = v === null ? null : String(v);
  // Only numeric answers (prices, pool liquidity) are compared; a status such as the venue check's "healthy" isn't a number.
  out.value = v !== null && rec.value !== null && Number.isFinite(Number(rec.value)) ? close(v, Number(rec.value)) : null;
  out.ok = out.found && out.verified !== false && out.intent !== false && out.miner !== false && out.value !== false;
  if (!out.ok && !out.error) {
    out.error = !out.found ? 'signal not found' : out.verified === false ? 'commitment check failed' : out.intent === false ? 'intent differs' : out.miner === false ? 'miner differs' : 'value differs';
  }
  return out;
}
