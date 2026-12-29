/**
 * Telegraph miner for trade routing: the best price for selling 1 ETH for USDC on Ethereum.
 *
 *   OPTIMAL_EXECUTION_ROUTE_GENERAL  GET /telegraph/miner/execution-route?pair=ETH/USDC -> amount_out
 *       Quotes from the KyberSwap and ParaSwap aggregators and the Uniswap v3 QuoterV2 contract
 *       (0.05% and 0.3% WETH/USDC pools, read with eth_call), in parallel. The best quote wins;
 *       the others are reported beside it so the spread between venues is visible.
 */
import type { FastifyInstance, FastifyReply } from 'fastify';
import type { Logger } from 'pino';
import fs from 'node:fs';
import path from 'node:path';
import { makeRateLimiter } from './miner.js';
import { CHAINS } from './chainNet.js';

const UA = 'ArgusMiner/1.0 (+https://github.com/softalpha0/Argus)';
type Fetch = typeof fetch;
type Result = { status: number; body: Record<string, unknown> };
const err = (status: number, error: string): Result => ({ status, body: { error } });

const NATIVE = '0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE';
const WETH = '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2';
const USDC = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48';
const QUOTER_V2 = '0x61fFE014bA17989E743c5F6cB21bF9697530B21e';
const ONE_ETH = 10n ** 18n;

export type Quote = { venue: string; amountOut: bigint; route?: string };

const word = (hex: string) => hex.replace(/^0x/, '').toLowerCase().padStart(64, '0');
/** Calldata for QuoterV2.quoteExactInputSingle((tokenIn, tokenOut, amountIn, fee, sqrtPriceLimitX96)). */
export function quoterCall(amountIn: bigint, fee: number): string {
  return `0xc6a5026a${word(WETH)}${word(USDC)}${word(amountIn.toString(16))}${word(fee.toString(16))}${word('0')}`;
}

/** The pair as asked ("ETH/USDC", "sell 1 ETH for USDC", "WETH-USDC"), or null if it isn't ETH to USDC. */
export function isEthUsdc(raw: string): boolean {
  const s = raw.toUpperCase();
  return /\bW?ETH\b/.test(s) && /\bUSDC\b/.test(s) && s.indexOf('USDC') > s.search(/\bW?ETH\b/);
}

export class RouteData {
  private readonly fetchFn: Fetch;
  private readonly now: () => number;
  private readonly timeoutMs: number;

  constructor(o: { fetchFn?: Fetch; now?: () => number; timeoutMs?: number } = {}) {
    this.fetchFn = o.fetchFn ?? fetch;
    this.now = o.now ?? Date.now;
    this.timeoutMs = o.timeoutMs ?? 8_000;
  }

  private async json(url: string, init: RequestInit = {}): Promise<unknown> {
    const r = await this.fetchFn(url, { ...init, headers: { 'user-agent': UA, accept: 'application/json', ...(init.headers ?? {}) }, signal: AbortSignal.timeout(this.timeoutMs) });
    if (r.status !== 200) throw new Error(`HTTP ${r.status}`);
    return r.json();
  }

  private async kyber(): Promise<Quote> {
    const j = (await this.json(`https://aggregator-api.kyberswap.com/ethereum/api/v1/routes?tokenIn=${NATIVE}&tokenOut=${USDC}&amountIn=${ONE_ETH}`, { headers: { 'x-client-id': 'argus-miner' } })) as { data?: { routeSummary?: { amountOut?: string; route?: { exchange: string }[][] } } };
    const out = j.data?.routeSummary?.amountOut;
    if (!out) throw new Error('no route');
    const venues = [...new Set((j.data!.routeSummary!.route ?? []).flat().map((s) => s.exchange))];
    return { venue: 'KyberSwap', amountOut: BigInt(out), route: venues.join(', ') || undefined };
  }

  private async paraswap(): Promise<Quote> {
    const j = (await this.json(`https://api.paraswap.io/prices?srcToken=${NATIVE}&destToken=${USDC}&amount=${ONE_ETH}&srcDecimals=18&destDecimals=6&side=SELL&network=1`)) as { priceRoute?: { destAmount?: string; bestRoute?: { swaps?: { swapExchanges?: { exchange: string }[] }[] }[] } };
    const out = j.priceRoute?.destAmount;
    if (!out) throw new Error('no route');
    const venues = [...new Set((j.priceRoute!.bestRoute ?? []).flatMap((r) => (r.swaps ?? []).flatMap((s) => (s.swapExchanges ?? []).map((e) => e.exchange))))];
    return { venue: 'ParaSwap', amountOut: BigInt(out), route: venues.join(', ') || undefined };
  }

  private async uniswap(fee: number): Promise<Quote> {
    let last = 'no node answered';
    for (const rpc of CHAINS.find((c) => c.id === 'ethereum')?.rpcs ?? []) {
      try {
        const j = (await this.json(rpc, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_call', params: [{ to: QUOTER_V2, data: quoterCall(ONE_ETH, fee) }, 'latest'] }) })) as { result?: string; error?: { message: string } };
        if (j.result && j.result.length >= 66) return { venue: `Uniswap v3 (${fee / 10_000}% pool)`, amountOut: BigInt(`0x${j.result.slice(2, 66)}`), route: 'Uniswap V3' };
        last = j.error?.message ?? 'empty result';
      } catch (e) {
        last = (e as Error).message;
      }
    }
    throw new Error(last);
  }

  // ---- OPTIMAL_EXECUTION_ROUTE_GENERAL ----
  async route(q: { pair?: unknown }): Promise<Result> {
    const pair = typeof q.pair === 'string' && q.pair.trim() ? q.pair.trim() : 'ETH/USDC';
    if (!isEthUsdc(pair)) return err(422, `"${pair.slice(0, 60)}" is not covered: this miner routes selling 1 ETH for USDC on Ethereum mainnet`);
    const settled = await Promise.allSettled([this.kyber(), this.paraswap(), this.uniswap(500), this.uniswap(3000)]);
    const quotes = settled.flatMap((s) => (s.status === 'fulfilled' && s.value.amountOut > 0n ? [s.value] : [])).sort((a, b) => (b.amountOut > a.amountOut ? 1 : b.amountOut < a.amountOut ? -1 : 0));
    if (!quotes.length) return err(503, 'No quote right now: KyberSwap, ParaSwap and the Uniswap v3 quoter all failed');
    const best = quotes[0]!;
    const usd = (v: bigint) => Number(v) / 1e6;
    const worst = quotes[quotes.length - 1]!;
    const spreadBps = quotes.length > 1 ? Math.round(((usd(best.amountOut) - usd(worst.amountOut)) / usd(best.amountOut)) * 10_000 * 100) / 100 : 0;
    return {
      status: 200,
      body: {
        pair: 'ETH/USDC',
        amount_in: ONE_ETH.toString(),
        amount_out: Number(best.amountOut),
        amount_out_usdc: usd(best.amountOut),
        best_venue: best.venue,
        route: best.route ?? best.venue,
        quotes: quotes.map((x) => ({ venue: x.venue, amount_out: Number(x.amountOut), amount_out_usdc: usd(x.amountOut), route: x.route ?? null })),
        venue_spread_bps: spreadBps,
        as_of: new Date(this.now()).toISOString(),
        answer: `Selling exactly 1 ETH for USDC on Ethereum mainnet, the best route is ${best.venue}${best.route && best.route !== best.venue ? ` (via ${best.route})` : ''}: ${usd(best.amountOut).toFixed(6)} USDC (${best.amountOut} base units). ${quotes.length} quotes, ${spreadBps} bps apart.`,
        confidence: quotes.length >= 3 && spreadBps < 50 ? 0.95 : quotes.length >= 2 ? 0.85 : 0.7,
        explanation: `Quotes for 1 ETH (1e18 wei) to USDC read at the same moment from ${quotes.map((x) => x.venue).join(', ')}; gas not deducted. The highest amount out is the answer.`,
        source: 'https://kyberswap.com, https://paraswap.io, Uniswap v3 QuoterV2 0x61fFE014bA17989E743c5F6cB21bF9697530B21e',
      },
    };
  }
}

export const ROUTE_DATA_YAMLS = ['miner-execution-route.yaml'] as const;

export function loadRouteDataYamls(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const f of ROUTE_DATA_YAMLS) {
    try {
      out[f] = fs.readFileSync(path.join(dir, f), 'utf8');
    } catch {
      /* not on this deployment */
    }
  }
  return out;
}

export function registerRouteDataMiners(
  app: FastifyInstance,
  p: RouteData,
  opts: { yamls: Record<string, string>; logger: Logger; ratePerSec?: number; now?: () => number },
): void {
  const allow = makeRateLimiter(opts.ratePerSec ?? 10, opts.now ?? Date.now);
  type Q = Record<string, unknown>;
  const handle = async (q: Q, ip: string, reply: FastifyReply) => {
    if (!allow(ip)) return reply.code(429).send({ error: 'Too many requests; slow down' });
    const r = await p.route({ pair: q.pair ?? q.swap });
    opts.logger.info({ what: '/telegraph/miner/execution-route', input: q, status: r.status, error: r.status >= 400 ? r.body.error : undefined }, 'telegraph route data request');
    return reply.code(r.status).send(r.body);
  };
  app.get<{ Querystring: Q }>('/telegraph/miner/execution-route', (req, reply) => handle(req.query ?? {}, req.ip, reply));
  app.post('/telegraph/miner/execution-route', (req, reply) => handle(req.body && typeof req.body === 'object' ? (req.body as Q) : {}, req.ip, reply));

  for (const f of ROUTE_DATA_YAMLS) {
    app.get(`/telegraph/${f}`, async (_req, reply) => {
      const y = opts.yamls[f];
      if (!y) return reply.code(404).send({ error: `No ${f} on this deployment` });
      return reply.type('text/yaml; charset=utf-8').send(y);
    });
  }
}
