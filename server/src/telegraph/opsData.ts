/**
 * Telegraph miners for service uptime and cross-chain transfer state. Keyless public sources.
 *
 *   SLA_COMPLIANCE_GENERAL            GET /telegraph/miner/sla?service=GitHub Actions&period=last 30 days -> uptime_pct
 *       Atlassian Statuspage incident history, scored the way Statuspage scores uptime: a major outage
 *       (incident impact "critical") counts in full, a partial outage (impact "major") at 30%, degraded
 *       performance (impact "minor") not at all.
 *   CROSS_CHAIN_STATE_VERIFY_GENERAL  GET /telegraph/miner/cross-chain?reference=0x...&chains=ethereum to arbitrum -> consistent
 *       A bridge transfer by source transaction hash on LayerZero Scan, Wormholescan or Across; for a
 *       contract address, whether the same bytecode is deployed on each chain named.
 */
import type { FastifyInstance, FastifyReply } from 'fastify';
import type { Logger } from 'pino';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { makeRateLimiter } from './miner.js';
import { CHAINS } from './chainNet.js';

const UA = 'ArgusMiner/1.0 (+https://github.com/softalpha0/Argus)';
type Fetch = typeof fetch;
type Result = { status: number; body: Record<string, unknown> };
const err = (status: number, error: string): Result => ({ status, body: { error } });
const str = (v: unknown) => (typeof v === 'string' ? v.trim() : typeof v === 'number' && Number.isFinite(v) ? String(v) : '');

// ---------- SLA ----------

/** Status pages (Atlassian Statuspage) by the names people use for the service. */
const STATUS_PAGES: [RegExp, string][] = [
  [/\bgithub\b/i, 'www.githubstatus.com'],
  [/\b(claude|anthropic)\b/i, 'status.claude.com'],
  [/\bopenai\b|\bchatgpt\b/i, 'status.openai.com'],
  [/\bcloudflare\b/i, 'www.cloudflarestatus.com'],
  [/\bdiscord\b/i, 'discordstatus.com'],
  [/\bcoinbase\b/i, 'status.coinbase.com'],
  [/\bkraken\b/i, 'status.kraken.com'],
  [/\bnetlify\b/i, 'www.netlifystatus.com'],
  [/\bvercel\b/i, 'www.vercel-status.com'],
  [/\bdigital ?ocean\b/i, 'status.digitalocean.com'],
  [/\breddit\b/i, 'www.redditstatus.com'],
  [/\bnpm\b/i, 'status.npmjs.org'],
  [/\b(atlassian|jira|confluence|trello)\b/i, 'status.atlassian.com'],
  [/\bbitbucket\b/i, 'bitbucket.status.atlassian.com'],
  [/\blinear\b/i, 'linearstatus.com'],
  [/\bdropbox\b/i, 'status.dropbox.com'],
  [/\btwilio\b/i, 'status.twilio.com'],
  [/\bzoom\b/i, 'status.zoom.us'],
  [/\bdatadog\b/i, 'status.datadoghq.com'],
  [/\bsentry\b/i, 'status.sentry.io'],
  [/\bcircle ?ci\b/i, 'status.circleci.com'],
  [/\bfigma\b/i, 'status.figma.com'],
  [/\bshopify\b/i, 'www.shopifystatus.com'],
  [/\btwitch\b/i, 'status.twitch.tv'],
  [/\bheroku\b/i, 'status.heroku.com'],
  [/\bmongo ?db\b|\batlas\b/i, 'status.mongodb.com'],
  [/\bsquarespace\b/i, 'status.squarespace.com'],
  [/\bhubspot\b/i, 'status.hubspot.com'],
  [/\bintercom\b/i, 'www.intercomstatus.com'],
  [/\bdocker\b/i, 'www.dockerstatus.com'],
  [/\brailway\b/i, 'status.railway.com'],
  [/\brender\b/i, 'status.render.com'],
  [/\bsupabase\b/i, 'status.supabase.com'],
];

const IMPACT_WEIGHT: Record<string, number> = { critical: 1, major: 0.3, minor: 0, none: 0, maintenance: 0 };

/** The window a period names, as [startMs, endMs, label]. Defaults to the last 30 days. */
export function slaWindow(period: string, now: number): [number, number, string] {
  const p = period.toLowerCase().trim();
  const DAY = 86_400_000;
  const last = /\b(?:last|past|previous|trailing)\s+(\d+)?\s*(day|week|month|quarter|year)s?\b/.exec(p);
  if (last) {
    const n = Number(last[1] ?? 1);
    const days = { day: 1, week: 7, month: 30, quarter: 90, year: 365 }[last[2] as 'day'] * n;
    return [now - days * DAY, now, `last ${days} days`];
  }
  const nDays = /^(\d+)\s*d(ays?)?$/.exec(p);
  if (nDays) return [now - Number(nDays[1]) * DAY, now, `last ${nDays[1]} days`];
  const months = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
  const ym = /\b(\d{4})-(\d{2})\b/.exec(p);
  const my = /\b([a-z]{3,9})\.?\s+(\d{4})\b/.exec(p);
  const mi = my ? months.indexOf(my[1]!.slice(0, 3)) : -1;
  if (ym || mi >= 0) {
    const y = ym ? +ym[1]! : +my![2]!;
    const m = ym ? +ym[2]! - 1 : mi;
    const a = Date.UTC(y, m, 1);
    const b = Math.min(Date.UTC(y, m + 1, 1), now);
    return [a, b, new Date(a).toISOString().slice(0, 7)];
  }
  const q = /\bq([1-4])\s*(\d{4})\b/.exec(p);
  if (q) {
    const a = Date.UTC(+q[2]!, (+q[1]! - 1) * 3, 1);
    return [a, Math.min(Date.UTC(+q[2]!, +q[1]! * 3, 1), now), `Q${q[1]} ${q[2]}`];
  }
  if (/\b(this|current)\s+month\b/.test(p)) {
    const d = new Date(now);
    const a = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
    return [a, now, new Date(a).toISOString().slice(0, 7)];
  }
  return [now - 30 * DAY, now, 'last 30 days'];
}

// ---------- cross-chain ----------

/** Wormhole chain ids. */
const WORMHOLE_CHAINS: Record<number, string> = { 1: 'solana', 2: 'ethereum', 4: 'bsc', 5: 'polygon', 6: 'avalanche', 10: 'fantom', 13: 'klaytn', 14: 'celo', 16: 'moonbeam', 21: 'sui', 22: 'aptos', 23: 'arbitrum', 24: 'optimism', 30: 'base', 34: 'scroll', 36: 'blast', 38: 'linea', 40: 'sei', 44: 'unichain', 48: 'monad' };
/** EVM chain ids Across uses. */
const EVM_IDS: Record<string, number> = { ethereum: 1, optimism: 10, bsc: 56, polygon: 137, base: 8453, arbitrum: 42161, linea: 59144, zksync: 324, scroll: 534352, blast: 81457, unichain: 130, avalanche: 43114 };
const CHAIN_WORDS: [RegExp, string][] = [
  [/\b(eth|ethereum|mainnet)\b/i, 'ethereum'], [/\b(arb|arbitrum)\b/i, 'arbitrum'], [/\b(op|optimism)\b/i, 'optimism'], [/\bbase\b/i, 'base'],
  [/\b(polygon|matic|pol)\b/i, 'polygon'], [/\b(bsc|bnb|binance smart chain|bnb chain)\b/i, 'bsc'], [/\b(avax|avalanche)\b/i, 'avalanche'],
  [/\b(sol|solana)\b/i, 'solana'], [/\blinea\b/i, 'linea'], [/\bscroll\b/i, 'scroll'], [/\bblast\b/i, 'blast'], [/\bzksync\b/i, 'zksync'],
  [/\bsui\b/i, 'sui'], [/\baptos\b/i, 'aptos'], [/\bunichain\b/i, 'unichain'], [/\bgnosis\b/i, 'gnosis'],
];

/** The chains a phrase names, in the order written ("Ethereum to Arbitrum" -> ethereum, arbitrum). */
export function chainList(s: string): string[] {
  const found: { at: number; id: string }[] = [];
  for (const [re, id] of CHAIN_WORDS) {
    const g = new RegExp(re.source, 'gi');
    let m: RegExpExecArray | null;
    while ((m = g.exec(s))) if (!found.some((f) => f.id === id)) found.push({ at: m.index, id });
  }
  return found.sort((a, b) => a.at - b.at).map((f) => f.id);
}

export class OpsData {
  private readonly fetchFn: Fetch;
  private readonly now: () => number;
  private readonly timeoutMs: number;
  private readonly cache = new Map<string, { at: number; v: unknown }>();

  constructor(o: { fetchFn?: Fetch; now?: () => number; timeoutMs?: number } = {}) {
    this.fetchFn = o.fetchFn ?? fetch;
    this.now = o.now ?? Date.now;
    this.timeoutMs = o.timeoutMs ?? 15_000;
  }

  private asOf() {
    return new Date(this.now()).toISOString();
  }

  private async json(url: string, init: RequestInit = {}): Promise<{ status: number; body: unknown }> {
    const r = await this.fetchFn(url, { ...init, headers: { 'user-agent': UA, accept: 'application/json', ...(init.headers ?? {}) }, signal: AbortSignal.timeout(this.timeoutMs) });
    const text = await r.text();
    let body: unknown = null;
    try {
      body = JSON.parse(text);
    } catch {
      /* not json */
    }
    return { status: r.status, body };
  }

  // ---- SLA_COMPLIANCE_GENERAL ----
  async sla(q: { service?: unknown; period?: unknown }): Promise<Result> {
    const service = str(q.service);
    if (!service || service.length > 120) return err(400, 'service is required, e.g. "GitHub Actions", "Cloudflare" or "Coinbase"');
    const period = str(q.period);
    let host = STATUS_PAGES.find(([re]) => re.test(service))?.[1] ?? null;
    type Page = { page?: { name?: string; url?: string } };
    if (!host) {
      const base = service.toLowerCase().replace(/[^a-z0-9]+/g, '');
      for (const h of [`status.${base}.com`, `${base}status.com`, `www.${base}status.com`, `status.${base}.io`]) {
        try {
          const r = await this.json(`https://${h}/api/v2/summary.json`);
          if (r.status === 200 && (r.body as Page)?.page?.name) {
            host = h;
            break;
          }
        } catch {
          /* next */
        }
      }
    }
    if (!host) return err(404, `No public status page found for "${service}"; this miner reads Atlassian Statuspage incident histories (GitHub, Cloudflare, Coinbase, OpenAI, Claude, Discord, Atlassian, Vercel, Netlify and others)`);
    type Inc = { name: string; impact: string; created_at: string; resolved_at: string | null; started_at?: string; components?: { name: string }[]; shortlink?: string };
    let incs: Inc[], pageName: string;
    try {
      const r = await this.json(`https://${host}/api/v2/incidents.json`);
      if (r.status !== 200) return err(503, `${host} answered HTTP ${r.status}`);
      const b = r.body as { incidents?: Inc[]; page?: { name?: string } };
      incs = b.incidents ?? [];
      pageName = b.page?.name ?? host;
    } catch (e) {
      return err(503, `${host} is unavailable right now (${(e as Error).message})`);
    }
    const [a, b, label] = slaWindow(period, this.now());
    // A component named in the question ("GitHub Actions", "Coinbase Exchange") narrows the incidents to that part.
    const brand = new RegExp(STATUS_PAGES.find(([, h]) => h === host)?.[0].source ?? '^$', 'i');
    const rest = service.replace(brand, ' ').replace(/[^\p{L}\p{N} ]+/gu, ' ').replace(/\s+/g, ' ').trim().toLowerCase();
    const allComps = [...new Set(incs.flatMap((i) => (i.components ?? []).map((c) => c.name)))];
    const comp = rest ? allComps.find((c) => c.toLowerCase() === rest) ?? allComps.find((c) => c.toLowerCase().includes(rest) || rest.includes(c.toLowerCase())) : undefined;
    let down = 0;
    const counted: string[] = [];
    for (const i of incs) {
      if (comp && !(i.components ?? []).some((c) => c.name === comp)) continue;
      const w = IMPACT_WEIGHT[i.impact] ?? 0;
      const s0 = Date.parse(i.started_at ?? i.created_at);
      const e0 = i.resolved_at ? Date.parse(i.resolved_at) : this.now();
      const s1 = Math.max(s0, a), e1 = Math.min(Math.max(e0, s0), b);
      if (e1 <= s1 || !w) continue;
      down += w * (e1 - s1);
      counted.push(`${i.name} (${i.impact}, ${Math.round((e1 - s1) / 60_000)} min)`);
    }
    const total = b - a;
    const uptime = Math.round((1 - down / total) * 1e6) / 1e4;
    const target = Number(/(\d{2}(?:\.\d+)?)\s*%/.exec(`${service} ${period}`)?.[1] ?? 99.9);
    const oldest = incs.length ? Math.min(...incs.map((i) => Date.parse(i.created_at))) : this.now();
    const partial = incs.length >= 25 && oldest > a;
    if (incs.length >= 25 && oldest >= b) return err(404, `${host} only publishes incidents back to ${new Date(oldest).toISOString().slice(0, 10)}, so it cannot measure ${label}`);
    const src = `https://${host}/history`;
    return {
      status: 200,
      body: {
        service, page: pageName, component: comp ?? null, uptime_pct: uptime, sla_target_pct: target, compliant: uptime >= target, period: `${label} (${new Date(a).toISOString().slice(0, 10)} to ${new Date(b).toISOString().slice(0, 10)})`,
        downtime_minutes: Math.round(down / 60_000), incidents_counted: counted.slice(0, 20), as_of: this.asOf(),
        answer: `${comp ? `${pageName} ${comp}` : pageName} uptime over ${/^last/.test(label) ? 'the ' : ''}${label}: ${uptime}% (${Math.round(down / 60_000)} weighted outage minutes from ${counted.length} incident${counted.length === 1 ? '' : 's'}), ${uptime >= target ? 'meeting' : 'missing'} a ${target}% SLA.`,
        confidence: partial ? 0.5 : 0.75,
        explanation: `Computed from ${host} incident history${comp ? ` for the "${comp}" component` : ''}, scored the way Statuspage scores uptime: major outages in full, partial outages at 30%, degraded performance not counted.${partial ? ` The public feed only reaches back to ${new Date(oldest).toISOString().slice(0, 10)}, so earlier incidents are missing.` : ''}`,
        source: src,
      },
    };
  }

  // ---- CROSS_CHAIN_STATE_VERIFY_GENERAL ----
  async crossChain(q: { reference?: unknown; chains?: unknown }): Promise<Result> {
    const ref = str(q.reference);
    if (!ref || ref.length > 200) return err(400, 'reference is required: a bridge transaction hash or a contract address');
    const chains = chainList(str(q.chains));
    const evmTx = /^0x[0-9a-fA-F]{64}$/.test(ref);
    const solTx = /^[1-9A-HJ-NP-Za-km-z]{80,90}$/.test(ref);
    const addr = /^0x[0-9a-fA-F]{40}$/.test(ref);
    if (evmTx || solTx) return this.bridgeTx(ref, chains);
    if (addr) return this.contractState(ref, chains);
    return err(400, `"${ref}" is not a transaction hash or an EVM address`);
  }

  private async bridgeTx(tx: string, chains: string[]): Promise<Result> {
    const out = (status: string, consistent: boolean, src: string, dst: string, bridge: string, url: string, extra = ''): Result => ({
      status: 200,
      body: {
        address: tx, status, chains: [src, dst].filter(Boolean), consistent, bridge, as_of: this.asOf(),
        summary: `${bridge} transfer ${tx.slice(0, 12)}… from ${src || 'unknown'} to ${dst || 'unknown'}: ${status}${consistent ? ', completed on the destination chain' : ', not completed on the destination chain'}.${extra}`,
        confidence: 0.9,
        explanation: `Looked up by source transaction hash on ${bridge}'s public explorer API.`,
        source: url,
      },
    });
    // LayerZero
    try {
      const r = await this.json(`https://scan.layerzero-api.com/v1/messages/tx/${tx}`);
      const d = (r.body as { data?: { status?: { name?: string; message?: string }; pathway?: { sender?: { chain?: string }; receiver?: { chain?: string } }; destination?: { status?: string } }[] })?.data?.[0];
      if (r.status === 200 && d) {
        const st = d.status?.name ?? 'UNKNOWN';
        return out(`${st}${d.status?.message ? ` (${d.status.message})` : ''}`, st === 'DELIVERED', d.pathway?.sender?.chain ?? '', d.pathway?.receiver?.chain ?? '', 'LayerZero', `https://layerzeroscan.com/tx/${tx}`);
      }
    } catch {
      /* next bridge */
    }
    // Wormhole
    try {
      const r = await this.json(`https://api.wormholescan.io/api/v1/operations?txHash=${tx}&page=0&pageSize=1`);
      const o = (r.body as { operations?: { sourceChain?: { chainId?: number; status?: string }; targetChain?: { chainId?: number; status?: string; transaction?: { txHash?: string } } | null; content?: { standarizedProperties?: { toChain?: number } } }[] })?.operations?.[0];
      if (r.status === 200 && o) {
        const src = WORMHOLE_CHAINS[o.sourceChain?.chainId ?? -1] ?? String(o.sourceChain?.chainId ?? '');
        const toId = o.targetChain?.chainId ?? o.content?.standarizedProperties?.toChain;
        const dst = toId ? WORMHOLE_CHAINS[toId] ?? String(toId) : '';
        const done = !!o.targetChain?.transaction?.txHash || /complet/i.test(o.targetChain?.status ?? '');
        return out(done ? 'completed' : `emitted on source (${o.sourceChain?.status ?? 'confirmed'}), awaiting redeem`, done, src, dst, 'Wormhole', `https://wormholescan.io/#/tx/${tx}`, done && o.targetChain?.transaction?.txHash ? ` Destination tx ${o.targetChain.transaction.txHash}.` : '');
      }
    } catch {
      /* next bridge */
    }
    // Across (needs the origin chain id)
    const origins = chains.length ? chains : ['ethereum', 'arbitrum', 'base', 'optimism', 'polygon'];
    if (/^0x/.test(tx)) {
      for (const c of origins.filter((x) => EVM_IDS[x])) {
        try {
          const r = await this.json(`https://app.across.to/api/deposit/status?originChainId=${EVM_IDS[c]}&depositTxHash=${tx}`);
          const b = r.body as { status?: string; destinationChainId?: number; fillTx?: string } | null;
          if (r.status === 200 && b?.status) {
            const dst = Object.entries(EVM_IDS).find(([, id]) => id === b.destinationChainId)?.[0] ?? String(b.destinationChainId ?? '');
            return out(b.status, b.status === 'filled', c, dst, 'Across', `https://app.across.to/transactions`, b.fillTx ? ` Fill tx ${b.fillTx}.` : '');
          }
        } catch {
          /* next chain */
        }
      }
    }
    return err(404, `${tx} is not a LayerZero, Wormhole or Across bridge transfer these explorers know`);
  }

  private async contractState(address: string, chains: string[]): Promise<Result> {
    const evm = chains.filter((c) => CHAINS.some((x) => x.id === c));
    if (evm.length < 2) return err(400, `Name at least two EVM chains to compare ${address} across (e.g. "ethereum, base, arbitrum"); supported: ${CHAINS.map((c) => c.id).join(', ')}`);
    const code = async (chain: string): Promise<string | null> => {
      for (const url of CHAINS.find((x) => x.id === chain)!.rpcs) {
        try {
          const r = await this.json(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_getCode', params: [address, 'latest'] }) });
          const res = (r.body as { result?: string })?.result;
          if (typeof res === 'string') return res;
        } catch {
          /* next node */
        }
      }
      return null;
    };
    const codes = await Promise.all(evm.map(code));
    if (codes.some((c) => c === null)) return err(503, `Could not reach a node for ${evm.filter((_, i) => codes[i] === null).join(', ')}`);
    const hashes = codes.map((c) => (c === '0x' ? null : crypto.createHash('sha256').update(c!).digest('hex').slice(0, 16)));
    const deployed = evm.filter((_, i) => hashes[i]);
    const same = deployed.length === evm.length && new Set(hashes).size === 1;
    const none = deployed.length === 0;
    const status = none ? 'no contract on any chain (an externally owned account or undeployed address)' : same ? 'same bytecode deployed on every chain' : deployed.length < evm.length ? `deployed on ${deployed.join(', ')} only` : 'deployed everywhere with different bytecode';
    return {
      status: 200,
      body: {
        address, status, chains: evm, consistent: same, deployed_on: deployed, code_fingerprints: Object.fromEntries(evm.map((c, i) => [c, hashes[i]])), as_of: this.asOf(),
        summary: `${address} on ${evm.join(', ')}: ${status}.`,
        confidence: 0.9,
        explanation: `eth_getCode at the latest block on each chain's public nodes; matching SHA-256 fingerprints mean the same contract is deployed at the same address.`,
        source: 'public JSON-RPC nodes',
      },
    };
  }
}

export const OPS_DATA_YAMLS = ['miner-sla.yaml', 'miner-cross-chain.yaml'] as const;

export function loadOpsDataYamls(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const f of OPS_DATA_YAMLS) {
    try {
      out[f] = fs.readFileSync(path.join(dir, f), 'utf8');
    } catch {
      /* not shipped */
    }
  }
  return out;
}

export function registerOpsDataMiners(
  app: FastifyInstance,
  p: OpsData,
  opts: { yamls: Record<string, string>; logger: Logger; ratePerSec?: number; now?: () => number },
): void {
  const allow = makeRateLimiter(opts.ratePerSec ?? 10, opts.now ?? Date.now);
  type Q = Record<string, unknown>;
  const route = (url: string, run: (q: Q) => Promise<Result>) => {
    const handle = async (q: Q, ip: string, reply: FastifyReply) => {
      if (!allow(ip)) return reply.code(429).send({ error: 'Too many requests; slow down' });
      const r = await run(q);
      opts.logger.info({ what: url, input: q, status: r.status, error: r.status >= 400 ? r.body.error : undefined }, 'telegraph ops data request');
      return reply.code(r.status).send(r.body);
    };
    app.get<{ Querystring: Q }>(url, (req, reply) => handle(req.query ?? {}, req.ip, reply));
    app.post(url, (req, reply) => handle(req.body && typeof req.body === 'object' ? (req.body as Q) : {}, req.ip, reply));
  };
  const pick = (q: Q, ...keys: string[]) => keys.map((k) => q[k]).find((v) => v !== undefined && v !== '');
  route('/telegraph/miner/sla', (q) => p.sla({ service: pick(q, 'service', 'name'), period: pick(q, 'period', 'window') }));
  route('/telegraph/miner/cross-chain', (q) => p.crossChain({ reference: pick(q, 'reference', 'tx', 'address', 'hash'), chains: pick(q, 'chains', 'chain', 'route') }));

  app.get('/telegraph/miner/ops-data/health', async () => ({ ok: true, intents: ['SLA_COMPLIANCE_GENERAL', 'CROSS_CHAIN_STATE_VERIFY_GENERAL'], auth: 'none' }));

  for (const f of OPS_DATA_YAMLS) {
    app.get(`/telegraph/${f}`, async (_req, reply) => {
      const y = opts.yamls[f];
      if (!y) return reply.code(404).send({ error: `No ${f} on this deployment` });
      return reply.type('text/yaml; charset=utf-8').send(y);
    });
  }
}
