import type { FastifyInstance, FastifyReply } from 'fastify';
import type { Logger } from 'pino';
import fs from 'node:fs';
import path from 'node:path';
import { makeRateLimiter } from './miner.js';
import { CHAINS, ChainNet, chainOf, intText, units } from './chainNet.js';

/**
 * Argus chain data miners: three Telegraph intents, all keyless, all from the source.
 *   TOKEN_TOTAL_SUPPLY_VERIFY_GENERAL      GET /telegraph/miner/token-supply?token=USDC on ethereum       -> total_supply
 *   MINING_HASHPRICE_VERIFY_GENERAL        GET /telegraph/miner/hashprice?block_height=880000             -> hashprice_sats_per_ph_day
 *   VALIDATOR_PERFORMANCE_VERIFY_GENERAL   GET /telegraph/miner/validator?validator_index=1               -> effective_balance
 * Sources: chain nodes and CoinGecko, mempool.space, Ethereum beacon nodes.
 */

const UA = 'ArgusMiner/1.0 (+https://github.com/softalpha0/Argus)';
const COINGECKO = 'https://api.coingecko.com/api/v3';
const MEMPOOL = ['https://mempool.space', 'https://blockstream.info'];
const BEACONS = ['https://ethereum-beacon-api.publicnode.com', 'https://lodestar-mainnet.chainsafe.io'];

type Fetch = typeof fetch;
type Result = { status: number; body: Record<string, unknown> };
const err = (status: number, error: string): Result => ({ status, body: { error } });
const isAddr = (s: string) => /^0x[0-9a-fA-F]{40}$/.test(s);

/** Bitcoin hashprice: sats a PH/s earns per day at this block's reward and difficulty. */
export function hashprice(rewardSats: number, difficulty: number): { satsPerPhDay: number; hashrateEh: number } {
  const hashrate = (difficulty * 2 ** 32) / 600; // H/s
  const ph = hashrate / 1e15;
  return { satsPerPhDay: Math.round(((rewardSats * 144) / ph) * 100) / 100, hashrateEh: Math.round((hashrate / 1e18) * 100) / 100 };
}

/** "USDC on base", "USDT (ethereum)", "0xabc… polygon" -> token and chain parts. */
export function splitToken(raw: string): { token: string; chain: string | null } {
  const s = raw.trim();
  const m = /^(.+?)\s*(?:\bon\b|\(|,|@)\s*([A-Za-z][A-Za-z .-]*?)\)?\s*$/i.exec(s);
  if (m && chainOf(m[2]!)) return { token: m[1]!.trim(), chain: chainOf(m[2]!)!.id };
  return { token: s, chain: null };
}

export class ChainData {
  private readonly fetchFn: Fetch;
  private readonly now: () => number;
  private readonly timeoutMs: number;
  private readonly net: ChainNet;
  private protocols: { at: number; list: { name: string; slug: string; tvl: number }[] } | null = null;
  private chainsTvl: { at: number; list: { name: string; tvl: number }[] } | null = null;
  private wbCountries: { at: number; list: { id: string; iso2: string; name: string; agg?: boolean }[] } | null = null;

  constructor(opts: { fetchFn?: Fetch; now?: () => number; timeoutMs?: number; net?: ChainNet } = {}) {
    this.fetchFn = opts.fetchFn ?? fetch;
    this.now = opts.now ?? Date.now;
    this.timeoutMs = opts.timeoutMs ?? 10_000;
    this.net = opts.net ?? new ChainNet({ fetchFn: this.fetchFn, now: this.now });
  }

  private asOf() {
    return new Date(this.now()).toISOString();
  }

  private async json(url: string, init: RequestInit = {}): Promise<{ status: number; body: unknown }> {
    const r = await this.fetchFn(url, {
      ...init,
      headers: { 'user-agent': UA, accept: 'application/json', ...(init.headers as Record<string, string> | undefined) },
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    let body: unknown = null;
    try {
      body = await r.json();
    } catch {
      /* not JSON */
    }
    return { status: r.status, body };
  }

  // ---- TOKEN_TOTAL_SUPPLY_VERIFY_GENERAL ----
  async tokenSupply(rawToken: unknown, rawChain?: unknown): Promise<Result> {
    const t = typeof rawToken === 'string' ? rawToken.trim() : '';
    if (!t || t.length > 100) return err(400, 'token is required: a symbol (USDC) or contract address, optionally with its chain ("USDC on base")');
    const split = splitToken(t);
    const chainId = (typeof rawChain === 'string' && chainOf(rawChain)?.id) || split.chain;
    const token = split.token;
    const onChain = isAddr(token) || (chainId && CHAINS.find((c) => c.id === chainId)!.tokens[token.toUpperCase()]);
    const named = typeof rawChain === 'string' && rawChain.trim() ? rawChain.trim().toLowerCase() : (/\b(?:on|@)\s+([a-z][a-z ]*?)\s*\)?$/i.exec(t)?.[1]?.toLowerCase() ?? '');
    const bare = token.replace(/\s*(?:\bon\b|@|\(|,)\s*[A-Za-z][A-Za-z .-]*\)?\s*$/i, '').trim();
    if (!onChain && (/^sol(ana)?$/.test(named) || /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(bare))) return this.solSupply(bare);
    if (!onChain && (/^(tron|trx|trc ?20)$/.test(named) || /^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(bare))) return this.tronSupply(bare);
    if (onChain) {
      const c = CHAINS.find((x) => x.id === (chainId ?? 'ethereum'))!;
      const contract = isAddr(token) ? token : c.tokens[token.toUpperCase()]!;
      const [ts, dec, sym] = await Promise.all([
        this.net.rpc(c.rpcs, 'eth_call', [{ to: contract, data: '0x18160ddd' }, 'latest']),
        this.net.rpc(c.rpcs, 'eth_call', [{ to: contract, data: '0x313ce567' }, 'latest']),
        this.net.rpc(c.rpcs, 'eth_call', [{ to: contract, data: '0x95d89b41' }, 'latest']),
      ]);
      if ('error' in ts || 'error' in dec || ts.result === '0x' || dec.result === '0x') return err(isAddr(token) ? 404 : 503, `Could not read totalSupply of ${contract} on ${c.name}${'error' in ts ? `: ${ts.error}` : ': not a token contract'}`);
      const decimals = Number(BigInt(dec.result));
      const supply = units(BigInt(ts.result), decimals);
      const symbol = ('error' in sym ? '' : abiString(sym.result)) || token.toUpperCase();
      return {
        status: 200,
        body: {
          token: symbol, chain: c.id, contract, total_supply: supply, decimals, as_of: this.asOf(),
          answer: `${symbol} on ${c.name} has a total supply of ${supply.toLocaleString('en-US')} tokens.`,
          confidence: 1,
          explanation: `totalSupply() and decimals() read from the contract ${contract} on ${c.name} via ${ts.node}.`,
          source: ts.node,
        },
      };
    }
    // No chain named, or one not read on-chain here: the token's total supply across chains from CoinGecko.
    const chainNote = named && !chainId ? ` ${named} is not read on-chain by this miner, so this is the supply across all chains.` : '';
    return this.geckoSupply(chainId ? token : bare || token, chainNote);
  }

  private async geckoSupply(token: string, chainNote: string): Promise<Result> {
    try {
      const s = await this.json(`${COINGECKO}/search?query=${encodeURIComponent(token)}`);
      const coins = ((s.body as { coins?: { id: string; symbol: string; name: string; market_cap_rank: number | null }[] })?.coins ?? []).filter(
        (c) => c.symbol.toLowerCase() === token.toLowerCase() || c.name.toLowerCase() === token.toLowerCase() || c.id === token.toLowerCase(),
      );
      coins.sort((a, b) => (a.market_cap_rank ?? 1e9) - (b.market_cap_rank ?? 1e9));
      const pick = coins[0];
      if (!pick) return s.status === 200 ? err(404, `"${token}" was not found on CoinGecko; give its contract address and chain`) : err(503, 'CoinGecko is unavailable right now');
      const m = await this.json(`${COINGECKO}/coins/markets?vs_currency=usd&ids=${pick.id}`);
      const row = Array.isArray(m.body) ? (m.body[0] as Record<string, number | null> | undefined) : undefined;
      if (!row || typeof row.total_supply !== 'number') return err(m.status === 200 ? 404 : 503, `CoinGecko has no total supply for ${pick.name}`);
      return {
        status: 200,
        body: {
          token: pick.symbol.toUpperCase(), chain: null, total_supply: row.total_supply, circulating_supply: row.circulating_supply ?? null, max_supply: row.max_supply ?? null,
          as_of: this.asOf(),
          answer: `${pick.name} (${pick.symbol.toUpperCase()}) has a total supply of ${row.total_supply.toLocaleString('en-US')} tokens across all chains.`,
          confidence: chainNote ? 0.5 : 0.9,
          explanation: `Total supply across chains from CoinGecko (${pick.id}). Name a chain ("USDC on base") for that chain's contract supply read on-chain.${chainNote}`,
          source: `https://www.coingecko.com/en/coins/${pick.id}`,
        },
      };
    } catch {
      return err(503, 'CoinGecko is unavailable right now');
    }
  }

  private static SOL_MINTS: Record<string, string> = { USDC: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', USDT: 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB', JUP: 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN', BONK: 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263', WIF: 'EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm', PYTH: 'HZ1JovNiVvGrGNiiYvEozEVgZ58xaU3RKwX8eACQBCt3', JTO: 'jtojtomepa8beP8AuQc6eXt5FriJwfFMwQx2v2f9mCL', RAY: '4k3Dyjzvzp8eMZWUXbBCjEvwSkkk59S5iCNLY3QrkX6R', MSOL: 'mSoLzYCxHdYgdzU16g5QSh3i5K3z3KZK7ytfqcJm7So', JITOSOL: 'J1toso1uCk3RLmjorhTtrVwY9HJ7X8V9yYac6Y7kGCPn' };
  private static TRON_TOKENS: Record<string, string> = { USDT: 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t', USDC: 'TEkxiTehnzSmSe2XqrBj4w32RUN966rdz8', USDD: 'TPYmHEhy5n8TCEfYGqW2rPxsghSfzghPDn', WTRX: 'TNUC9Qb1rRpS5CbWLmNMxXBjyFoydXjWFR', BTT: 'TAFjULxiVgT4qWk6UZwjqwZXTSaGaqnVp4', JST: 'TCFLL5dx5ZJdKnWuesXxi1VPwjLVmWZZy9', SUN: 'TSSMHYeV2uE9qYH95DqyoCuNCzEL1NvU3S', WIN: 'TLa2f6VPqDgRE67v1736s7bJ8Ray5wYjU7' };

  /** SPL token supply (mint address or a known symbol) from Solana RPC. */
  private async solSupply(token: string): Promise<Result> {
    const mint = ChainData.SOL_MINTS[token.toUpperCase()] ?? (/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(token) ? token : null);
    if (!mint) return this.geckoSupply(token, ` ${token} has no known Solana mint here, so this is the supply across all chains; give the mint address for its Solana supply.`);
    for (const node of ['https://api.mainnet-beta.solana.com', 'https://solana-rpc.publicnode.com']) {
      try {
        const r = await this.json(node, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getTokenSupply', params: [mint] }) });
        const b = r.body as { result?: { value?: { uiAmountString?: string; decimals?: number } }; error?: { message?: string } } | null;
        if (b?.error) return err(404, `${mint} is not an SPL token mint on Solana (${b.error.message ?? 'RPC error'})`);
        const v = b?.result?.value;
        if (r.status !== 200 || !v?.uiAmountString) continue;
        const supply = Number(v.uiAmountString);
        const sym = Object.entries(ChainData.SOL_MINTS).find(([, m]) => m === mint)?.[0] ?? token.toUpperCase();
        const label = sym === mint.toUpperCase() ? mint : sym;
        return {
          status: 200,
          body: {
            token: label, chain: 'solana', contract: mint, total_supply: supply, decimals: v.decimals ?? null, as_of: this.asOf(),
            answer: `${label} on Solana has a total supply of ${supply.toLocaleString('en-US')} tokens.`,
            confidence: 1,
            explanation: `getTokenSupply for mint ${mint} via ${new URL(node).host}, decimals applied.`,
            source: `https://solscan.io/token/${mint}`,
          },
        };
      } catch {
        /* next node */
      }
    }
    return err(503, 'Could not reach a Solana RPC node');
  }

  /** TRC-20 token supply (contract address or a known symbol) from Tronscan. */
  private async tronSupply(token: string): Promise<Result> {
    const contract = ChainData.TRON_TOKENS[token.toUpperCase()] ?? (/^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(token) ? token : null);
    if (!contract) return this.geckoSupply(token, ` ${token} has no known Tron contract here, so this is the supply across all chains; give the TRC-20 contract address for its Tron supply.`);
    try {
      const r = await this.json(`https://apilist.tronscanapi.com/api/token_trc20?contract=${contract}`);
      const t = (r.body as { trc20_tokens?: { symbol?: string; name?: string; decimals?: number; total_supply_with_decimals?: string }[] })?.trc20_tokens?.[0];
      if (!t?.total_supply_with_decimals) return err(r.status === 200 ? 404 : 503, `Tronscan has no TRC-20 token ${contract}`);
      const supply = units(BigInt(t.total_supply_with_decimals), Number(t.decimals ?? 0));
      const sym = t.symbol ?? token.toUpperCase();
      return {
        status: 200,
        body: {
          token: sym, chain: 'tron', contract, total_supply: supply, decimals: t.decimals ?? null, as_of: this.asOf(),
          answer: `${sym} on Tron has a total supply of ${supply.toLocaleString('en-US')} tokens.`,
          confidence: 1,
          explanation: `TRC-20 total supply of ${contract} from Tronscan, decimals applied.`,
          source: `https://tronscan.org/#/token20/${contract}`,
        },
      };
    } catch {
      return err(503, 'Tronscan is unavailable right now');
    }
  }

  // ---- MINING_HASHPRICE_VERIFY_GENERAL ----
  async hashprice(raw: unknown): Promise<Result> {
    const s = intText(raw);
    if (!/^\d{1,8}$/.test(s)) return err(400, 'block_height must be a Bitcoin block height, e.g. 880000');
    const height = Number(s);
    for (const host of MEMPOOL) {
      try {
        const hr = await this.fetchFn(`${host}/api/block-height/${height}`, { headers: { 'user-agent': UA }, signal: AbortSignal.timeout(this.timeoutMs) });
        if (hr.status === 404 || hr.status === 400) return err(404, `Bitcoin block ${height} does not exist yet`);
        if (hr.status !== 200) continue;
        const hash = (await hr.text()).trim();
        const b = await this.json(`${host}/api/v1/block/${hash}`);
        const blk = b.body as { difficulty?: number; extras?: { reward?: number; totalFees?: number } } | null;
        let reward = blk?.extras?.reward;
        let fees = blk?.extras?.totalFees;
        let difficulty = blk?.difficulty;
        if (b.status !== 200 || typeof difficulty !== 'number' || typeof reward !== 'number') {
          // blockstream has no extras: subsidy from the halving schedule plus coinbase outputs minus subsidy.
          const plain = await this.json(`${host}/api/block/${hash}`);
          difficulty = (plain.body as { difficulty?: number })?.difficulty;
          const cb = await this.json(`${host}/api/block/${hash}/txs/0`);
          const coinbase = Array.isArray(cb.body) ? (cb.body[0] as { vout?: { value: number }[] }) : null;
          reward = coinbase?.vout?.reduce((x, v) => x + v.value, 0);
          fees = typeof reward === 'number' ? reward - subsidy(height) : undefined;
        }
        if (typeof difficulty !== 'number' || typeof reward !== 'number') continue;
        const hp = hashprice(reward, difficulty);
        return {
          status: 200,
          body: {
            block_height: height, hashprice_sats_per_ph_day: hp.satsPerPhDay, hashrate_eh_s: hp.hashrateEh, block_reward_sats: reward, fees_sats: fees ?? null, subsidy_sats: subsidy(height), difficulty,
            as_of: this.asOf(),
            answer: `At block ${height}, Bitcoin hashprice was ${hp.satsPerPhDay.toLocaleString('en-US')} sats per PH/s per day (reward ${(reward / 1e8).toFixed(8)} BTC, implied hashrate ${hp.hashrateEh} EH/s).`,
            confidence: 1,
            explanation: `From ${new URL(host).host}: hashprice = block reward (subsidy + fees) x 144 blocks a day / implied network hashrate in PH/s, where hashrate = difficulty x 2^32 / 600 s.`,
            source: new URL(host).host,
          },
        };
      } catch {
        /* next */
      }
    }
    return err(503, 'Could not reach mempool.space or blockstream.info');
  }

  // ---- VALIDATOR_PERFORMANCE_VERIFY_GENERAL ----
  async validator(raw: unknown): Promise<Result> {
    const s = intText(raw);
    if (!/^\d{1,8}$/.test(s)) return err(400, 'validator_index must be an Ethereum beacon-chain validator index, e.g. 1');
    for (const base of BEACONS) {
      try {
        const r = await this.json(`${base}/eth/v1/beacon/states/head/validators/${s}`);
        if (r.status === 404) return err(404, `Validator index ${s} does not exist on the beacon chain`);
        const d = (r.body as { data?: { index: string; balance: string; status: string; validator: { effective_balance: string; slashed: boolean; activation_epoch: string } } })?.data;
        if (r.status === 200 && d) {
          const eff = Number(d.validator.effective_balance);
          const bal = Number(d.balance);
          return {
            status: 200,
            body: {
              validator_index: Number(s), effective_balance: eff, balance_gwei: bal, status: d.status, slashed: d.validator.slashed, activation_epoch: Number(d.validator.activation_epoch),
              as_of: this.asOf(),
              answer: `Validator ${s} has an effective balance of ${eff} gwei (${eff / 1e9} ETH) and a balance of ${bal / 1e9} ETH; status ${d.status}${d.validator.slashed ? ', slashed' : ''}.`,
              confidence: 1,
              explanation: `Beacon state at head from ${new URL(base).host} (/eth/v1/beacon/states/head/validators/${s}).`,
              source: new URL(base).host,
            },
          };
        }
      } catch {
        /* next */
      }
    }
    return err(503, 'Could not reach a beacon node');
  }

}

function subsidy(height: number): number {
  const halvings = Math.floor(height / 210_000);
  return halvings >= 64 ? 0 : Math.floor(5_000_000_000 / 2 ** halvings);
}

function abiString(hex: string): string {
  const h = hex.replace(/^0x/, '');
  try {
    if (h.length >= 128) {
      const len = Number(BigInt(`0x${h.slice(64, 128)}`));
      return Buffer.from(h.slice(128, 128 + len * 2), 'hex').toString('utf8').replace(/\0/g, '').trim();
    }
    return Buffer.from(h, 'hex').toString('utf8').replace(/\0/g, '').trim();
  } catch {
    return '';
  }
}

export const CHAIN_DATA_YAMLS = ['miner-token-supply.yaml', 'miner-hashprice.yaml', 'miner-validator.yaml'] as const;

export function loadChainDataYamls(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const f of CHAIN_DATA_YAMLS) {
    try {
      out[f] = fs.readFileSync(path.join(dir, f), 'utf8');
    } catch {
      /* not shipped */
    }
  }
  return out;
}

export function registerChainDataMiners(
  app: FastifyInstance,
  d: ChainData,
  opts: { yamls: Record<string, string>; logger: Logger; ratePerSec?: number; now?: () => number },
): void {
  const allow = makeRateLimiter(opts.ratePerSec ?? 10, opts.now ?? Date.now);
  type Q = Record<string, unknown>;
  const route = (url: string, run: (q: Q) => Promise<Result>) => {
    const handle = async (q: Q, ip: string, reply: FastifyReply) => {
      if (!allow(ip)) return reply.code(429).send({ error: 'Too many requests; slow down' });
      const r = await run(q);
      opts.logger.info({ what: url, input: q, status: r.status }, 'telegraph chain data request');
      return reply.code(r.status).send(r.body);
    };
    app.get<{ Querystring: Q }>(url, (req, reply) => handle(req.query ?? {}, req.ip, reply));
    app.post(url, (req, reply) => handle(req.body && typeof req.body === 'object' ? (req.body as Q) : {}, req.ip, reply));
  };
  const pick = (q: Q, ...keys: string[]) => keys.map((k) => q[k]).find((v) => v !== undefined && v !== '');
  route('/telegraph/miner/token-supply', (q) => d.tokenSupply(pick(q, 'token', 'symbol', 'contract'), pick(q, 'chain', 'network')));
  route('/telegraph/miner/hashprice', (q) => d.hashprice(pick(q, 'block_height', 'height', 'block')));
  route('/telegraph/miner/validator', (q) => d.validator(pick(q, 'validator_index', 'index', 'validator')));

  app.get('/telegraph/miner/chain-data/health', async () => ({
    ok: true,
    intents: ['TOKEN_TOTAL_SUPPLY_VERIFY_GENERAL', 'MINING_HASHPRICE_VERIFY_GENERAL', 'VALIDATOR_PERFORMANCE_VERIFY_GENERAL'],
    auth: 'none',
  }));

  for (const f of CHAIN_DATA_YAMLS) {
    app.get(`/telegraph/${f}`, async (_req, reply) => {
      const y = opts.yamls[f];
      if (!y) return reply.code(404).send({ error: `No ${f} on this deployment` });
      return reply.type('text/yaml; charset=utf-8').send(y);
    });
  }
}
