/**
 * Telegraph miner for wash-trading detection on DEX pools.
 *
 *   WASH_TRADING_DETECTION_GENERAL  GET /telegraph/miner/wash-trading?subject=PEPE -> verdict, wash_volume_pct, signals, summary
 *       The subject (token symbol, token or pool address, "PEPE/WETH") is resolved to its busiest pool on
 *       GeckoTerminal; the pool's last 300 trades are read and scored by wallet:
 *         - round trips: volume a wallet both bought and sold (2 x the smaller side)
 *         - same-block flips: a wallet buying and selling in the same block
 *         - concentration: the share of volume from the 5 busiest wallets
 *       wash_volume_pct is the round-trip share. Arbitrage and MEV bots also trade both sides, so the
 *       summary says when the pattern could be bots rather than self-dealing.
 */
import type { FastifyInstance, FastifyReply } from 'fastify';
import type { Logger } from 'pino';
import fs from 'node:fs';
import path from 'node:path';
import { makeRateLimiter } from './miner.js';

const UA = 'ArgusMiner/1.0 (+https://github.com/softalpha0/Argus)';
const GT = 'https://api.geckoterminal.com/api/v2';
type Fetch = typeof fetch;
type Result = { status: number; body: Record<string, unknown> };
const err = (status: number, error: string): Result => ({ status, body: { error } });

export type Trade = { from: string; kind: 'buy' | 'sell'; usd: number; block: number; tx: string; anomalous?: boolean };

export type WashStats = {
  trades: number;
  wallets: number;
  volumeUsd: number;
  roundTripUsd: number;
  washPct: number;
  sameBlockFlips: number;
  sameBlockUsd: number;
  top5Pct: number;
  anomalousPct: number;
  topWallet?: { address: string; pct: number; buys: number; sells: number };
};

/** Score a list of trades. Pure, so it can be tested on fixed data. */
export function washStats(trades: Trade[]): WashStats {
  const by = new Map<string, { buy: number; sell: number; nb: number; ns: number; blocks: Map<number, Set<string>> }>();
  let volume = 0;
  let anomalous = 0;
  for (const t of trades) {
    if (!(t.usd > 0)) continue;
    volume += t.usd;
    if (t.anomalous) anomalous += t.usd;
    const w = by.get(t.from) ?? { buy: 0, sell: 0, nb: 0, ns: 0, blocks: new Map() };
    if (t.kind === 'buy') (w.buy += t.usd), w.nb++;
    else (w.sell += t.usd), w.ns++;
    const b = w.blocks.get(t.block) ?? new Set<string>();
    b.add(t.kind);
    w.blocks.set(t.block, b);
    by.set(t.from, w);
  }
  let roundTrip = 0;
  let flips = 0;
  let flipUsd = 0;
  for (const w of by.values()) {
    roundTrip += 2 * Math.min(w.buy, w.sell);
    for (const kinds of w.blocks.values()) if (kinds.size === 2) flips++;
    if ([...w.blocks.values()].some((k) => k.size === 2)) flipUsd += 2 * Math.min(w.buy, w.sell);
  }
  const ranked = [...by.entries()].sort((a, b) => b[1].buy + b[1].sell - (a[1].buy + a[1].sell));
  const top5 = ranked.slice(0, 5).reduce((n, [, w]) => n + w.buy + w.sell, 0);
  const pct = (x: number) => (volume > 0 ? Math.round((x / volume) * 10_000) / 100 : 0);
  const top = ranked[0];
  return {
    trades: trades.length,
    wallets: by.size,
    volumeUsd: Math.round(volume * 100) / 100,
    roundTripUsd: Math.round(roundTrip * 100) / 100,
    washPct: pct(roundTrip),
    sameBlockFlips: flips,
    sameBlockUsd: Math.round(flipUsd * 100) / 100,
    top5Pct: pct(top5),
    anomalousPct: pct(anomalous),
    topWallet: top ? { address: top[0], pct: pct(top[1].buy + top[1].sell), buys: top[1].nb, sells: top[1].ns } : undefined,
  };
}

export function verdict(s: WashStats): 'wash_trading' | 'likely_wash_trading' | 'inconclusive' | 'organic' {
  // A handful of huge trades that all go round trip is itself a wash-trading pattern.
  if (s.trades < 20 && s.volumeUsd >= 10_000 && s.washPct >= 80) return 'likely_wash_trading';
  if (s.trades < 20 || s.volumeUsd < 100) return 'inconclusive';
  // Arbitrage bots round-trip in every busy pool, so round trips alone need to be high, or come
  // with volume concentrated in a few wallets.
  if (s.washPct >= 70 || (s.washPct >= 50 && s.top5Pct >= 60)) return 'wash_trading';
  if (s.washPct >= 50 || (s.washPct >= 35 && s.top5Pct >= 60) || (s.top5Pct >= 85 && s.wallets <= 10)) return 'likely_wash_trading';
  return 'organic';
}

export class WashData {
  private readonly fetchFn: Fetch;
  private readonly now: () => number;
  private readonly timeoutMs: number;
  private readonly backoffMs: number;

  constructor(o: { fetchFn?: Fetch; now?: () => number; timeoutMs?: number; backoffMs?: number } = {}) {
    this.fetchFn = o.fetchFn ?? fetch;
    this.now = o.now ?? Date.now;
    this.timeoutMs = o.timeoutMs ?? 10_000;
    this.backoffMs = o.backoffMs ?? 2_000;
  }

  private readonly cache = new Map<string, { at: number; v: { data?: unknown } }>();

  /** GeckoTerminal allows about 30 calls a minute: answers are cached and a 429 is retried with backoff. */
  private async gt(p: string, ttlMs: number): Promise<{ data?: unknown }> {
    const hit = this.cache.get(p);
    if (hit && this.now() - hit.at < ttlMs) return hit.v;
    for (let i = 0; i < 4; i++) {
      const r = await this.fetchFn(`${GT}${p}`, { headers: { 'user-agent': UA, accept: 'application/json' }, signal: AbortSignal.timeout(this.timeoutMs) });
      if (r.status === 429) {
        if (i < 3) await new Promise((res) => setTimeout(res, this.backoffMs * (i + 1)));
        continue;
      }
      const v = r.status === 404 ? {} : r.status === 200 ? ((await r.json()) as { data?: unknown }) : null;
      if (!v) throw new Error(`GeckoTerminal HTTP ${r.status}`);
      this.cache.set(p, { at: this.now(), v });
      if (this.cache.size > 500) this.cache.delete(this.cache.keys().next().value!);
      return v;
    }
    throw new Error('GeckoTerminal rate limit, try again in a minute');
  }

  /** The busiest pool for a symbol, pair or address: [network, pool address, name, 24h volume]. */
  async pool(subject: string): Promise<{ network: string; address: string; name: string; volume24h: number } | null> {
    const term = subject.replace(/\s*(token|pool|pair|coin)\s*$/i, '').replace(/[-_]/g, '/').trim();
    const j = (await this.gt(`/search/pools?query=${encodeURIComponent(term)}`, 3_600_000)) as { data?: { id: string; attributes: { name: string; address: string; reserve_in_usd?: string; volume_usd?: { h24?: string } } }[] };
    const pools = (j.data ?? []).map((p) => ({ network: p.id.slice(0, p.id.indexOf('_')), address: p.attributes.address, name: p.attributes.name, volume24h: Number(p.attributes.volume_usd?.h24 ?? 0), reserve: Number(p.attributes.reserve_in_usd ?? 0) }));
    if (!pools.length) return null;
    const addr = term.toLowerCase();
    const exact = pools.find((p) => p.address.toLowerCase() === addr);
    if (exact) return exact;
    // For a symbol or pair, prefer pools whose names match, then the deepest one: ranking by
    // volume would pick the pools that wash trading inflates.
    const [base, quote] = term.toUpperCase().split('/').map((x) => x.trim());
    const sides = (p: { name: string }) => p.name.toUpperCase().replace(/\$/g, '').split(' / ').map((x) => x.trim().split(' ')[0]);
    const clean = (x?: string) => x?.replace(/\$/g, '');
    const pair = pools.filter((p) => sides(p)[0] === clean(base) && (!quote || sides(p)[1] === clean(quote)));
    const baseOnly = pools.filter((p) => sides(p)[0] === clean(base));
    return (pair.length ? pair : baseOnly.length ? baseOnly : pools).sort((a, b) => b.reserve - a.reserve)[0]!;
  }

  async detect(q: { subject?: unknown }): Promise<Result> {
    const subject = typeof q.subject === 'string' ? q.subject.trim() : '';
    if (!subject) return err(400, 'subject is required: a token symbol, token or pool address, or pair such as PEPE/WETH');
    let pool;
    try {
      pool = await this.pool(subject);
    } catch (e) {
      return err(503, `Could not search pools: ${(e as Error).message}`);
    }
    if (!pool) return err(404, `No DEX pool found for "${subject.slice(0, 80)}" on GeckoTerminal`);
    let trades: Trade[];
    try {
      const j = (await this.gt(`/networks/${pool.network}/pools/${pool.address}/trades`, 120_000)) as { data?: { attributes: { tx_from_address: string; kind: string; volume_in_usd: string; block_number: number; tx_hash: string; is_anomalous?: boolean } }[] };
      trades = (j.data ?? []).map((t) => ({ from: t.attributes.tx_from_address.toLowerCase(), kind: t.attributes.kind === 'sell' ? 'sell' : 'buy', usd: Number(t.attributes.volume_in_usd), block: t.attributes.block_number, tx: t.attributes.tx_hash, anomalous: t.attributes.is_anomalous }));
    } catch (e) {
      return err(503, `Could not read trades: ${(e as Error).message}`);
    }
    const s = washStats(trades);
    const v = verdict(s);
    const signals: string[] = [];
    if (s.washPct >= 10) signals.push(`circular flow: ${s.washPct}% of volume was bought and sold back by the same wallets`);
    if (s.sameBlockFlips) signals.push(`self-trades: ${s.sameBlockFlips} cases of a wallet buying and selling in the same block`);
    if (s.top5Pct >= 50) signals.push(`counterparty concentration: the 5 busiest wallets made ${s.top5Pct}% of the volume`);
    if (s.anomalousPct >= 5) signals.push(`${s.anomalousPct}% of the volume flagged anomalous by GeckoTerminal`);
    if (!signals.length) signals.push(`no pattern: ${s.wallets} wallets, round trips ${s.washPct}%, top 5 wallets ${s.top5Pct}%`);
    const bots = s.sameBlockFlips > 0 ? ' Same-block buy and sell pairs are also what arbitrage and MEV bots do, so part of it may be bots rather than self-dealing.' : '';
    const label = { wash_trading: 'shows wash trading', likely_wash_trading: 'likely has wash trading', inconclusive: 'is inconclusive', organic: 'looks organic' }[v];
    const summary =
      v === 'inconclusive'
        ? `${pool.name} on ${pool.network} had only ${s.trades} recent trades ($${s.volumeUsd.toLocaleString('en-US')}), too few to judge.`
        : `${pool.name} on ${pool.network} ${label}: ${s.washPct}% of the last ${s.trades} trades' $${Math.round(s.volumeUsd).toLocaleString('en-US')} volume went round trip through the same wallets, and the top 5 of ${s.wallets} wallets made ${s.top5Pct}%.${bots}`;
    return {
      status: 200,
      body: {
        subject: `${pool.name} (${pool.network} pool ${pool.address})`,
        verdict: v,
        wash_volume_pct: s.washPct,
        signals,
        summary,
        pool: { network: pool.network, address: pool.address, name: pool.name, volume_24h_usd: Math.round(pool.volume24h) },
        stats: s,
        as_of: new Date(this.now()).toISOString(),
        confidence: v === 'inconclusive' ? 0.3 : s.trades >= 200 ? 0.75 : 0.6,
        explanation: `The pool's last ${s.trades} trades from GeckoTerminal, grouped by the wallet that sent each transaction. Round-trip volume is twice the smaller of a wallet's buys and sells; it is a heuristic, not proof of intent.`,
        source: `https://www.geckoterminal.com/${pool.network}/pools/${pool.address}`,
      },
    };
  }
}

export const WASH_DATA_YAMLS = ['miner-wash-trading.yaml'] as const;

export function loadWashDataYamls(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const f of WASH_DATA_YAMLS) {
    try {
      out[f] = fs.readFileSync(path.join(dir, f), 'utf8');
    } catch {
      /* not on this deployment */
    }
  }
  return out;
}

export function registerWashDataMiners(
  app: FastifyInstance,
  p: WashData,
  opts: { yamls: Record<string, string>; logger: Logger; ratePerSec?: number; now?: () => number },
): void {
  const allow = makeRateLimiter(opts.ratePerSec ?? 10, opts.now ?? Date.now);
  type Q = Record<string, unknown>;
  const handle = async (q: Q, ip: string, reply: FastifyReply) => {
    if (!allow(ip)) return reply.code(429).send({ error: 'Too many requests; slow down' });
    const r = await p.detect({ subject: q.subject ?? q.token ?? q.pair ?? q.pool ?? q.address });
    opts.logger.info({ what: '/telegraph/miner/wash-trading', input: q, status: r.status, error: r.status >= 400 ? r.body.error : undefined }, 'telegraph wash data request');
    return reply.code(r.status).send(r.body);
  };
  app.get<{ Querystring: Q }>('/telegraph/miner/wash-trading', (req, reply) => handle(req.query ?? {}, req.ip, reply));
  app.post('/telegraph/miner/wash-trading', (req, reply) => handle(req.body && typeof req.body === 'object' ? (req.body as Q) : {}, req.ip, reply));

  for (const f of WASH_DATA_YAMLS) {
    app.get(`/telegraph/${f}`, async (_req, reply) => {
      const y = opts.yamls[f];
      if (!y) return reply.code(404).send({ error: `No ${f} on this deployment` });
      return reply.type('text/yaml; charset=utf-8').send(y);
    });
  }
}
