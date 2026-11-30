import type { Logger } from 'pino';

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/** A miner that serves an Intent, with its place on the last scored leaderboard when it has one. */
export interface RankedMiner {
  /** The id `/engine/v1/ask/{minerId}` takes. */
  id: string;
  name: string;
  slug: string;
  /** Leaderboard score from the last scored epoch, or null when the miner is not ranked yet. */
  score: number | null;
  rank: number | null;
}

interface ListedMiner {
  id?: unknown;
  name?: unknown;
  slug?: unknown;
  compatible?: unknown;
}

interface LeaderboardEntry {
  miner_slug?: unknown;
  score?: unknown;
  rank?: unknown;
  activation_status?: unknown;
}

export interface MinerDirectoryOptions {
  fetch?: FetchLike;
  now?: () => number;
  /** How long a listing is reused, in ms. */
  ttlMs?: number;
  /** Miner ids never to ask (Argus's own miner, so it does not grade itself). */
  excludeIds?: string[];
  /** Known-good miner ids, ranked first among miners the leaderboard has no score for. */
  preferredIds?: string[];
  timeoutMs?: number;
}

const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : typeof v === 'number' ? String(v) : null);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/**
 * Finds the miners that serve an Intent and orders them by the node's leaderboard, so Argus asks the
 * best-scored independent miners. Listings are cached for five minutes; the leaderboard is shared by all Intents.
 */
export class MinerDirectory {
  private readonly fetchFn: FetchLike;
  private readonly now: () => number;
  private readonly ttlMs: number;
  private readonly exclude: Set<string>;
  private readonly preferred: string[];
  private readonly timeoutMs: number;
  private listings = new Map<string, { at: number; miners: RankedMiner[] }>();
  private board: { at: number; intents: Record<string, LeaderboardEntry[]> } | null = null;

  constructor(
    private readonly nodeUrl: string,
    private readonly logger: Logger,
    opts: MinerDirectoryOptions = {},
  ) {
    this.fetchFn = opts.fetch ?? fetch;
    this.now = opts.now ?? Date.now;
    this.ttlMs = opts.ttlMs ?? 5 * 60_000;
    this.exclude = new Set((opts.excludeIds ?? []).filter(Boolean));
    this.preferred = opts.preferredIds ?? [];
    this.timeoutMs = opts.timeoutMs ?? 20_000;
  }

  private async getJson(path: string): Promise<unknown> {
    const res = await this.fetchFn(`${this.nodeUrl.replace(/\/$/, '')}${path}`, { signal: AbortSignal.timeout(this.timeoutMs) });
    if (!res.ok) throw new Error(`${path} answered ${res.status}`);
    return res.json();
  }

  private async listed(intent: string): Promise<ListedMiner[]> {
    const pick = (body: unknown): ListedMiner[] =>
      Array.isArray(body) ? body : Array.isArray((body as { miners?: unknown })?.miners) ? ((body as { miners: ListedMiner[] }).miners) : [];
    try {
      return pick(await this.getJson(`/engine/v1/intents/${encodeURIComponent(intent)}/miners`));
    } catch (err) {
      this.logger.warn({ err: (err as Error).message, intent }, 'intent miner listing failed, trying /api/miners');
      return pick(await this.getJson(`/api/miners?intent=${encodeURIComponent(intent)}`));
    }
  }

  private async leaderboard(): Promise<Record<string, LeaderboardEntry[]>> {
    if (this.board && this.now() - this.board.at < this.ttlMs) return this.board.intents;
    try {
      const body = (await this.getJson('/leaderboard/miners')) as { intents?: Record<string, LeaderboardEntry[]> };
      this.board = { at: this.now(), intents: body.intents ?? {} };
    } catch (err) {
      // Ranking is a preference, not a requirement: keep the last good leaderboard, else order miners by id.
      this.logger.warn({ err: (err as Error).message, stale: Boolean(this.board) }, 'leaderboard unavailable');
      this.board = { at: this.now(), intents: this.board?.intents ?? {} };
    }
    return this.board.intents;
  }

  /**
   * Every usable miner for `intent`, best first. A listing older than the TTL is refreshed; if the node is slow or
   * down, the last good listing is used instead of failing the order.
   */
  async miners(intent: string): Promise<RankedMiner[]> {
    const cached = this.listings.get(intent);
    if (cached && this.now() - cached.at < this.ttlMs) return cached.miners;
    try {
      return await this.refresh(intent);
    } catch (err) {
      if (!cached) throw err;
      this.logger.warn({ err: (err as Error).message, intent }, 'miner listing failed, reusing the last good one');
      return cached.miners;
    }
  }

  /** Loads the listing now (at startup and in the background), so orders don't wait for the node. */
  async warm(intent: string): Promise<void> {
    try {
      await this.refresh(intent);
    } catch (err) {
      this.logger.warn({ err: (err as Error).message, intent }, 'could not preload Telegraph miners');
    }
  }

  private async refresh(intent: string): Promise<RankedMiner[]> {
    const [listed, board] = await Promise.all([this.listed(intent), this.leaderboard()]);
    const ranks = new Map<string, LeaderboardEntry>();
    for (const e of board[intent] ?? []) {
      const slug = str(e.miner_slug);
      if (slug && (e.activation_status === undefined || e.activation_status === 'active')) ranks.set(slug, e);
    }
    const seen = new Set<string>();
    const miners: RankedMiner[] = [];
    for (const m of listed) {
      const id = str(m.id);
      if (!id || seen.has(id) || this.exclude.has(id) || m.compatible === false) continue;
      seen.add(id);
      const slug = str(m.slug) ?? id;
      const r = ranks.get(slug);
      miners.push({ id, name: str(m.name) ?? slug, slug, score: r ? num(r.score) : null, rank: r ? num(r.rank) : null });
    }
    miners.sort((a, b) => {
      if (a.rank !== null && b.rank !== null) return a.rank - b.rank;
      if (a.rank !== null) return -1;
      if (b.rank !== null) return 1;
      const pa = this.preferred.indexOf(a.id);
      const pb = this.preferred.indexOf(b.id);
      if (pa !== pb) return pa === -1 ? 1 : pb === -1 ? -1 : pa - pb;
      return Number(a.id) - Number(b.id) || a.id.localeCompare(b.id);
    });
    if (!miners.length && this.listings.get(intent)?.miners.length) throw new Error('the node listed no usable miners');
    this.listings.set(intent, { at: this.now(), miners });
    return miners;
  }

  /** The `n` best miners for `intent`. */
  async top(intent: string, n: number): Promise<RankedMiner[]> {
    return (await this.miners(intent)).slice(0, n);
  }
}
