import type { FastifyInstance, FastifyReply } from 'fastify';
import type { Logger } from 'pino';
import fs from 'node:fs';
import path from 'node:path';
import { makeRateLimiter } from './miner.js';
import { CHAINS, ChainNet, chainOf, intText, units } from './chainNet.js';

/**
 * Argus chain and economic data miners: six more Telegraph intents, all keyless, all from the source.
 *   TVL_LOOKUP_GENERAL                     GET /telegraph/miner/tvl?protocol=aave                         -> tvl_usd
 *   TOKEN_TOTAL_SUPPLY_VERIFY_GENERAL      GET /telegraph/miner/token-supply?token=USDC on ethereum       -> total_supply
 *   ONCHAIN_TX_LOOKUP_GENERAL              GET /telegraph/miner/tx-lookup?tx_hash=0x..&chain=ethereum     -> block_number
 *   MINING_HASHPRICE_VERIFY_GENERAL        GET /telegraph/miner/hashprice?block_height=880000             -> hashprice_sats_per_ph_day
 *   VALIDATOR_PERFORMANCE_VERIFY_GENERAL   GET /telegraph/miner/validator?validator_index=1               -> effective_balance
 *   MACRO_ECONOMIC_INDICATOR_GENERAL       GET /telegraph/miner/unemployment?country=US&year=2024         -> rate_pct
 * Sources: DefiLlama, chain nodes and CoinGecko, mempool.space, Ethereum beacon nodes, the World Bank.
 */

const UA = 'ArgusMiner/1.0 (+https://github.com/softalpha0/Argus)';
const LLAMA = 'https://api.llama.fi';
const COINGECKO = 'https://api.coingecko.com/api/v3';
const MEMPOOL = ['https://mempool.space', 'https://blockstream.info'];
const BEACONS = ['https://ethereum-beacon-api.publicnode.com', 'https://lodestar-mainnet.chainsafe.io'];
const WORLD_BANK = 'https://api.worldbank.org/v2';

type Fetch = typeof fetch;
type Result = { status: number; body: Record<string, unknown> };
const err = (status: number, error: string): Result => ({ status, body: { error } });
const isAddr = (s: string) => /^0x[0-9a-fA-F]{40}$/.test(s);
const slugify = (s: string) => s.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
const big = (x: number) => (x >= 1e12 ? `${(x / 1e12).toFixed(2)}T` : x >= 1e9 ? `${(x / 1e9).toFixed(2)}B` : x >= 1e6 ? `${(x / 1e6).toFixed(2)}M` : x.toLocaleString('en-US'));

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

/** A transaction no node has: status not_found, which the intent lists as an answer. */
function notFound(h: string, chain: string, name: string, node: string): Result {
  return {
    status: 200,
    body: {
      tx_hash: h, chain, status: 'not_found', block_number: null, from: null, to: null, value_eth: null, as_of: new Date().toISOString(),
      answer: `Transaction ${h} was not found on ${name}.`,
      confidence: 0.9,
      explanation: `${node} has no transaction with this hash on ${name}; it may be on another chain, dropped, or mistyped.`,
      source: node,
    },
  };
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

  // ---- TVL_LOOKUP_GENERAL ----
  async tvl(raw: unknown): Promise<Result> {
    const q = typeof raw === 'string' ? raw.trim() : '';
    if (!q || q.length > 80) return err(400, 'protocol is required: a DeFi protocol (Aave, Lido, Uniswap) or a chain (Ethereum, Solana)');
    const ok = (name: string, tvl: number, kind: string, src: string): Result => ({
      status: 200,
      body: {
        protocol_or_chain: name,
        tvl_usd: Math.round(tvl),
        kind,
        as_of: this.asOf(),
        answer: `${name} has $${big(tvl)} total value locked.`,
        confidence: 1,
        explanation: `${kind === 'chain' ? 'Chain' : 'Protocol'} TVL from DefiLlama (${src}).`,
        source: `https://defillama.com/${kind === 'chain' ? 'chain' : 'protocol'}/${slugify(name)}`,
      },
    });
    // 1. DefiLlama's own slug (covers parents such as "aave" that sum their versions).
    try {
      const r = await this.json(`${LLAMA}/tvl/${slugify(q)}`);
      if (r.status === 200 && typeof r.body === 'number' && r.body > 0) {
        const list = await this.protocolList().catch(() => []);
        const name = list.find((p) => p.slug === slugify(q))?.name ?? q.charAt(0).toUpperCase() + q.slice(1);
        return ok(name, r.body, 'protocol', `/tvl/${slugify(q)}`);
      }
    } catch {
      /* next */
    }
    // 2. Name match in the protocol list, then the chain list.
    let list: { name: string; slug: string; tvl: number }[] = [];
    try {
      list = await this.protocolList();
    } catch {
      return err(503, 'DefiLlama is unavailable right now');
    }
    const key = q.toLowerCase();
    const p = list.find((x) => x.name.toLowerCase() === key) ?? list.find((x) => x.slug === slugify(q));
    if (p && p.tvl > 0) return ok(p.name, p.tvl, 'protocol', 'protocols list');
    const chains = await this.chainList().catch(() => []);
    const c = chains.find((x) => x.name.toLowerCase() === key || slugify(x.name) === slugify(q));
    if (c && c.tvl > 0) return ok(c.name, c.tvl, 'chain', 'chains list');
    const near = list.filter((x) => x.name.toLowerCase().includes(key)).sort((a, b) => b.tvl - a.tvl)[0];
    if (near && near.tvl > 0) return ok(near.name, near.tvl, 'protocol', `closest name match for "${q}"`);
    return err(404, `"${q}" is not a protocol or chain DefiLlama tracks`);
  }

  private async protocolList() {
    if (this.protocols && this.now() - this.protocols.at < 300_000) return this.protocols.list;
    const r = await this.json(`${LLAMA}/protocols`);
    if (r.status !== 200 || !Array.isArray(r.body)) throw new Error('DefiLlama protocols unavailable');
    const list = (r.body as Record<string, unknown>[]).map((p) => ({ name: String(p.name), slug: String(p.slug), tvl: typeof p.tvl === 'number' ? p.tvl : 0 }));
    this.protocols = { at: this.now(), list };
    return list;
  }

  private async chainList() {
    if (this.chainsTvl && this.now() - this.chainsTvl.at < 300_000) return this.chainsTvl.list;
    const r = await this.json(`${LLAMA}/v2/chains`);
    if (r.status !== 200 || !Array.isArray(r.body)) throw new Error('DefiLlama chains unavailable');
    const list = (r.body as Record<string, unknown>[]).map((c) => ({ name: String(c.name), tvl: typeof c.tvl === 'number' ? c.tvl : 0 }));
    this.chainsTvl = { at: this.now(), list };
    return list;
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

  // ---- ONCHAIN_TX_LOOKUP_GENERAL ----
  async txLookup(q: { tx_hash?: unknown; chain?: unknown }): Promise<Result> {
    const h = typeof q.tx_hash === 'string' ? q.tx_hash.trim() : '';
    const chainRaw = typeof q.chain === 'string' && q.chain.trim() ? q.chain.trim().toLowerCase() : 'ethereum';
    if (['bitcoin', 'btc'].includes(chainRaw)) return this.btcTx(h);
    if (['solana', 'sol'].includes(chainRaw)) return this.solTx(h);
    const c = chainOf(chainRaw);
    if (!c) return err(400, `chain must be one of ${CHAINS.map((x) => x.id).join(', ')}, bitcoin or solana`);
    if (!/^0x[0-9a-fA-F]{64}$/.test(h)) return err(400, 'tx_hash must be 0x followed by 64 hex characters');
    const [tx, rc] = await Promise.all([this.rpcObj(c.rpcs, 'eth_getTransactionByHash', [h]), this.rpcObj(c.rpcs, 'eth_getTransactionReceipt', [h])]);
    if ('error' in tx) return err(503, `Could not look up the transaction on ${c.name}: ${tx.error}`);
    const t = tx.result as { blockNumber: string | null; from: string; to: string | null; value: string } | null;
    // The intent's status is one of confirmed, reverted, pending or not_found: a hash no node knows is an answer, not an error.
    if (!t) return notFound(h, c.id, c.name, tx.node);
    const r = 'error' in rc ? null : (rc.result as { status?: string; blockNumber?: string } | null);
    const block = t.blockNumber ? Number(BigInt(t.blockNumber)) : null;
    const status = block === null ? 'pending' : r?.status === '0x0' ? 'reverted' : 'confirmed';
    const value = units(BigInt(t.value), 18);
    return {
      status: 200,
      body: {
        tx_hash: h, chain: c.id, status, block_number: block, from: t.from, to: t.to, value_eth: value, as_of: this.asOf(),
        answer: block === null ? `Transaction ${h} on ${c.name} is pending.` : `Transaction ${h} on ${c.name} is ${status} in block ${block}${status === 'reverted' ? ' (it was included but reverted)' : ''}, sending ${value} ${c.native} from ${t.from}${t.to ? ` to ${t.to}` : ' (contract creation)'}.`,
        confidence: 1,
        explanation: `eth_getTransactionByHash and eth_getTransactionReceipt from ${tx.node}.`,
        source: tx.node,
      },
    };
  }

  /** JSON-RPC call whose result is an object or null (a missing transaction is a valid null). */
  private async rpcObj(nodes: string[], method: string, params: unknown[]): Promise<{ result: unknown; node: string } | { error: string }> {
    let last = 'no node answered';
    for (const node of nodes) {
      try {
        const r = await this.json(node, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
        const b = r.body as { result?: unknown; error?: { message?: string } } | null;
        if (r.status === 200 && b && 'result' in b) return { result: b.result, node: new URL(node).host };
        last = b?.error?.message ?? `HTTP ${r.status}`;
      } catch (e) {
        last = (e as Error).message;
      }
    }
    return { error: last };
  }

  private async btcTx(h: string): Promise<Result> {
    if (!/^[0-9a-fA-F]{64}$/.test(h)) return err(400, 'tx_hash must be a 64-hex-character Bitcoin transaction id');
    for (const host of MEMPOOL) {
      try {
        const r = await this.json(`${host}/api/tx/${h.toLowerCase()}`);
        if (r.status === 404 || r.status === 400) return notFound(h, 'bitcoin', 'Bitcoin', new URL(host).host);
        const b = r.body as { status?: { confirmed: boolean; block_height?: number; block_time?: number }; vout?: { value: number }[]; vin?: { prevout?: { scriptpubkey_address?: string } }[] } | null;
        if (r.status === 200 && b?.status) {
          const confirmed = b.status.confirmed;
          const out = units(BigInt((b.vout ?? []).reduce((s, v) => s + v.value, 0)), 8);
          return {
            status: 200,
            body: {
              tx_hash: h, chain: 'bitcoin', status: confirmed ? 'confirmed' : 'pending', block_number: confirmed ? b.status.block_height ?? null : null,
              from: b.vin?.[0]?.prevout?.scriptpubkey_address ?? null, to: null, value_eth: out, as_of: this.asOf(),
              answer: confirmed ? `Bitcoin transaction ${h} was confirmed in block ${b.status.block_height}, moving ${out} BTC in outputs.` : `Bitcoin transaction ${h} is unconfirmed (in the mempool).`,
              confidence: 1, explanation: `Transaction record from ${new URL(host).host}; value is the sum of outputs.`, source: new URL(host).host,
            },
          };
        }
      } catch {
        /* next */
      }
    }
    return err(503, 'Could not reach mempool.space or blockstream.info');
  }

  private async solTx(h: string): Promise<Result> {
    if (!/^[1-9A-HJ-NP-Za-km-z]{64,90}$/.test(h)) return err(400, 'tx_hash must be a base58 Solana transaction signature');
    for (const node of ['https://api.mainnet-beta.solana.com', 'https://solana-rpc.publicnode.com']) {
      try {
        const r = await this.json(node, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getTransaction', params: [h, { encoding: 'json', maxSupportedTransactionVersion: 0 }] }),
        });
        const b = r.body as { result?: { slot: number; meta?: { err: unknown }; transaction?: { message?: { accountKeys?: string[] } } } | null } | null;
        if (r.status === 200 && b && 'result' in b) {
          if (!b.result) return notFound(h, 'solana', 'Solana', new URL(node).host);
          const keys = b.result.transaction?.message?.accountKeys ?? [];
          const ok = !b.result.meta?.err;
          return {
            status: 200,
            body: {
              tx_hash: h, chain: 'solana', status: ok ? 'confirmed' : 'reverted', block_number: b.result.slot, from: keys[0] ?? null, to: keys[1] ?? null, value_eth: null, as_of: this.asOf(),
              answer: `Solana transaction ${h} is ${ok ? 'confirmed' : 'reverted (failed)'} in slot ${b.result.slot}.`,
              confidence: 1, explanation: `getTransaction from ${new URL(node).host}; block_number is the slot.`, source: new URL(node).host,
            },
          };
        }
      } catch {
        /* next */
      }
    }
    return err(503, 'Could not reach a Solana node');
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

  // ---- MACRO_ECONOMIC_INDICATOR_GENERAL ----
  async unemployment(q: { country?: unknown; year?: unknown; indicator?: unknown }): Promise<Result> {
    const ind = typeof q.indicator === 'string' ? q.indicator.trim().toLowerCase() : 'unemployment rate';
    if (ind && !/unemploy|sl\.uem/.test(ind)) return err(400, 'Only the unemployment rate (World Bank SL.UEM.TOTL.ZS) is supported');
    const cr = typeof q.country === 'string' ? q.country.trim() : '';
    if (!cr || cr.length > 60) return err(400, 'country is required: a name or ISO code, e.g. Germany or DE');
    const ys = q.year === undefined || q.year === null || q.year === '' ? null : String(q.year).trim();
    if (ys !== null && !/^(19|20)\d{2}$/.test(ys)) return err(400, 'year must be a four-digit year');
    let country: { id: string; iso2: string; name: string } | undefined;
    try {
      const list = await this.countries();
      const alias: Record<string, string> = { eurozone: 'euro area', 'euro zone': 'euro area', eu: 'european union', global: 'world', 'the world': 'world', worldwide: 'world', oecd: 'oecd members' };
      const k0 = cr.toLowerCase().replace(/^the\s+/, '').replace(/\s+/g, ' ').trim();
      const k = alias[k0] ?? k0;
      const real = list.filter((c) => !c.agg);
      // Exact names and codes include groupings (World, Euro area, European Union); partial names only match countries.
      country = list.find((c) => c.iso2.toLowerCase() === k || c.id.toLowerCase() === k || c.name.toLowerCase() === k) ?? real.find((c) => c.name.toLowerCase().startsWith(k)) ?? real.find((c) => c.name.toLowerCase().includes(k));
    } catch {
      return err(503, 'The World Bank API is unavailable right now');
    }
    if (!country) return err(404, `"${cr}" is not a country the World Bank reports on`);
    const r = await this.json(`${WORLD_BANK}/country/${country.id}/indicator/SL.UEM.TOTL.ZS?format=json&per_page=80`).catch(() => null);
    const rows = r && Array.isArray(r.body) ? ((r.body[1] as { date: string; value: number | null }[] | null) ?? []) : null;
    if (!rows) return err(503, 'The World Bank API is unavailable right now');
    const latest = rows.find((x) => typeof x.value === 'number');
    let pick = ys ? rows.find((x) => x.date === ys) : latest;
    // A year not published yet (the World Bank lags a year or two) is answered with the latest figure, and the answer says so.
    let lagNote = '';
    if (ys && latest && (!pick || typeof pick.value !== 'number') && Number(ys) > Number(latest.date)) {
      lagNote = ` The World Bank has not published ${ys} yet; ${latest.date} is the latest year.`;
      pick = latest;
    }
    if (!pick || typeof pick.value !== 'number') {
      const have = rows.filter((x) => typeof x.value === 'number').map((x) => x.date);
      return err(404, `No World Bank unemployment figure for ${country.name}${ys ? ` in ${ys}` : ''}${have.length ? `; years available ${have[have.length - 1]}-${have[0]}` : ''}`);
    }
    return {
      status: 200,
      body: {
        indicator: 'SL.UEM.TOTL.ZS', country: country.iso2, country_name: country.name, year: Number(pick.date), rate_pct: Math.round(pick.value * 1000) / 1000, as_of: this.asOf(),
        answer: `${country.name}'s unemployment rate in ${pick.date} was ${Math.round(pick.value * 1000) / 1000}% of the total labour force (World Bank, modelled ILO estimate).${lagNote}`,
        confidence: lagNote ? 0.7 : 1,
        explanation: `World Bank indicator SL.UEM.TOTL.ZS, Unemployment, total (% of total labor force) (modeled ILO estimate), for ${country.id}, ${pick.date}.`,
        source: `https://data.worldbank.org/indicator/SL.UEM.TOTL.ZS?locations=${country.iso2}`,
      },
    };
  }

  private async countries() {
    if (this.wbCountries && this.now() - this.wbCountries.at < 86_400_000) return this.wbCountries.list;
    const r = await this.json(`${WORLD_BANK}/country?format=json&per_page=400`);
    const rows = Array.isArray(r.body) ? ((r.body[1] as { id: string; iso2Code: string; name: string; region: { value: string } }[]) ?? []) : [];
    if (!rows.length) throw new Error('no country list');
    const list = rows.map((c) => ({ id: c.id, iso2: c.iso2Code, name: c.name, agg: c.region?.value === 'Aggregates' }));
    const extra: Record<string, string> = { USA: 'United States of America', GBR: 'UK', KOR: 'South Korea', RUS: 'Russia', IRN: 'Iran', EGY: 'Egypt', VNM: 'Vietnam', TUR: 'Turkey' };
    for (const [id, alias] of Object.entries(extra)) {
      const c = list.find((x) => x.id === id);
      if (c) list.push({ ...c, name: alias });
    }
    this.wbCountries = { at: this.now(), list };
    return list;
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

export const CHAIN_DATA_YAMLS = ['miner-tvl.yaml', 'miner-token-supply.yaml', 'miner-tx-lookup.yaml', 'miner-hashprice.yaml', 'miner-validator.yaml', 'miner-unemployment.yaml'] as const;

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
  route('/telegraph/miner/tvl', (q) => d.tvl(pick(q, 'protocol', 'name', 'chain')));
  route('/telegraph/miner/token-supply', (q) => d.tokenSupply(pick(q, 'token', 'symbol', 'contract'), pick(q, 'chain', 'network')));
  route('/telegraph/miner/tx-lookup', (q) => d.txLookup({ tx_hash: pick(q, 'tx_hash', 'hash', 'txid'), chain: pick(q, 'chain', 'network') }));
  route('/telegraph/miner/hashprice', (q) => d.hashprice(pick(q, 'block_height', 'height', 'block')));
  route('/telegraph/miner/validator', (q) => d.validator(pick(q, 'validator_index', 'index', 'validator')));
  route('/telegraph/miner/unemployment', (q) => d.unemployment({ country: pick(q, 'country'), year: pick(q, 'year'), indicator: pick(q, 'indicator') }));

  app.get('/telegraph/miner/chain-data/health', async () => ({
    ok: true,
    intents: ['TVL_LOOKUP_GENERAL', 'TOKEN_TOTAL_SUPPLY_VERIFY_GENERAL', 'ONCHAIN_TX_LOOKUP_GENERAL', 'MINING_HASHPRICE_VERIFY_GENERAL', 'VALIDATOR_PERFORMANCE_VERIFY_GENERAL', 'MACRO_ECONOMIC_INDICATOR_GENERAL'],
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
