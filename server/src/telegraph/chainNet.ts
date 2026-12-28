import type { FastifyInstance, FastifyReply } from 'fastify';
import type { Logger } from 'pino';
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { namehash, normalize } from 'viem/ens';
import { makeRateLimiter } from './miner.js';
import { isPublicIp } from './publicIntel.js';

/**
 * Argus chain and network miners: six more Telegraph intents, all keyless, all read from the source itself.
 *   GAS_PRICE_GENERAL              GET /telegraph/miner/gas-price?chain=ethereum                    -> gas_price_gwei
 *   ONCHAIN_METRIC_VERIFY_GENERAL  GET /telegraph/miner/onchain-balance?address=&block=&chain=      -> balance_gwei
 *   WALLET_BALANCE_CHECK_GENERAL   GET /telegraph/miner/wallet-balance?address=&chain=&token=       -> balance
 *   DNS_RECORD_LOOKUP_GENERAL      GET /telegraph/miner/dns-lookup?name=&record_type=               -> has_record
 *   EMAIL_SECURITY_GENERAL         GET /telegraph/miner/email-dns?domain=&record_type=              -> lookup_ok
 *   IP_GEOLOCATION_GENERAL         GET /telegraph/miner/ip-geo?ip=8.8.8.8                           -> latitude
 * Chain answers come from public nodes by JSON-RPC (several per chain, first good answer wins); DNS from
 * DNS-over-HTTPS (Cloudflare, then Google); IP location from ipwho.is, then ip-api.com. Nothing is guessed.
 */

const UA = 'ArgusMiner/1.0 (+https://github.com/softalpha0/Argus)';

export interface Chain {
  id: string;
  name: string;
  native: string;
  /** CoinPaprika ticker id for the native coin's USD price. */
  paprika: string;
  rpcs: string[];
  /** Nodes that serve state at old blocks (archive). */
  archive?: string[];
  tokens: Record<string, string>;
}

export const CHAINS: Chain[] = [
  {
    id: 'ethereum', name: 'Ethereum', native: 'ETH', paprika: 'eth-ethereum',
    rpcs: ['https://ethereum-rpc.publicnode.com', 'https://eth.drpc.org', 'https://cloudflare-eth.com', 'https://eth.merkle.io'],
    archive: ['https://eth.drpc.org', 'https://cloudflare-eth.com', 'https://eth.merkle.io', 'https://rpc.flashbots.net'],
    tokens: {
      USDC: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48', USDT: '0xdAC17F958D2ee523a2206206994597C13D831ec7', DAI: '0x6B175474E89094C44Da98b954EedeAC495271d0F',
      WETH: '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2', WBTC: '0x2260FAC5E5542a773Aa44fBCfeDf7C193bc2C599', LINK: '0x514910771AF9Ca656af840dff83E8264EcF986CA',
      UNI: '0x1f9840a85d5aF5bf1D1762F925BDADdC4201F984',
    },
  },
  {
    id: 'base', name: 'Base', native: 'ETH', paprika: 'eth-ethereum',
    rpcs: ['https://base-rpc.publicnode.com', 'https://base.drpc.org', 'https://mainnet.base.org'],
    tokens: { USDC: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', WETH: '0x4200000000000000000000000000000000000006' },
  },
  {
    id: 'arbitrum', name: 'Arbitrum One', native: 'ETH', paprika: 'eth-ethereum',
    rpcs: ['https://arbitrum-one-rpc.publicnode.com', 'https://arbitrum.drpc.org', 'https://arb1.arbitrum.io/rpc'],
    archive: ['https://arbitrum-one.public.blastapi.io', 'https://arbitrum.meowrpc.com'],
    tokens: {
      USDC: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831', USDT: '0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9',
      WETH: '0x82aF49447D8a07e3bd95BD0d56f35241523fBab1', ARB: '0x912CE59144191C1204E64559FE8253a0e49E6548',
    },
  },
  {
    id: 'optimism', name: 'OP Mainnet', native: 'ETH', paprika: 'eth-ethereum',
    rpcs: ['https://optimism-rpc.publicnode.com', 'https://optimism.drpc.org', 'https://mainnet.optimism.io'],
    tokens: { USDC: '0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85', WETH: '0x4200000000000000000000000000000000000006', OP: '0x4200000000000000000000000000000000000042' },
  },
  {
    id: 'polygon', name: 'Polygon PoS', native: 'POL', paprika: 'pol-polygon-ecosystem-token',
    rpcs: ['https://polygon-bor-rpc.publicnode.com', 'https://polygon.drpc.org'],
    archive: ['https://polygon.drpc.org'],
    tokens: { USDC: '0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359', USDT: '0xc2132D05D31c914a87C6611C10748AEb04B58e8F', WETH: '0x7ceB23fD6bC0adD59E62ac25578270cFf1b9f619' },
  },
  {
    id: 'bsc', name: 'BNB Smart Chain', native: 'BNB', paprika: 'bnb-binance-coin',
    rpcs: ['https://bsc-rpc.publicnode.com', 'https://bsc.drpc.org'],
    tokens: { USDT: '0x55d398326f99059fF775485246999027B3197955', USDC: '0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d' },
  },
  {
    id: 'avalanche', name: 'Avalanche C-Chain', native: 'AVAX', paprika: 'avax-avalanche',
    rpcs: ['https://avalanche-c-chain-rpc.publicnode.com', 'https://avalanche.drpc.org'],
    tokens: { USDC: '0xB97EF9Ef8734C71904D8002F8b6Bc66Dd9c48a6E', USDT: '0x9702230A8Ea53601f5cD2dc00fDBc13d4dF4A8c7' },
  },
];

const ALIASES: Record<string, string> = {
  eth: 'ethereum', mainnet: 'ethereum', 'ethereum mainnet': 'ethereum', ethereum: 'ethereum',
  base: 'base', 'base mainnet': 'base',
  arb: 'arbitrum', arbitrum: 'arbitrum', 'arbitrum one': 'arbitrum',
  op: 'optimism', optimism: 'optimism', 'op mainnet': 'optimism',
  polygon: 'polygon', matic: 'polygon', pol: 'polygon', 'polygon pos': 'polygon',
  bsc: 'bsc', bnb: 'bsc', 'bnb chain': 'bsc', 'bnb smart chain': 'bsc', 'binance smart chain': 'bsc', binance: 'bsc',
  avalanche: 'avalanche', avax: 'avalanche', 'avalanche c-chain': 'avalanche', 'c-chain': 'avalanche',
};

export function chainOf(raw: unknown): Chain | null {
  if (typeof raw !== 'string') return null;
  const id = ALIASES[raw.trim().toLowerCase()];
  return CHAINS.find((c) => c.id === id) ?? null;
}

const DNS_TYPES: Record<string, number> = { A: 1, NS: 2, CNAME: 5, SOA: 6, PTR: 12, MX: 15, TXT: 16, AAAA: 28, SRV: 33, CAA: 257 };
const DNS_STATUS = ['NOERROR', 'FORMERR', 'SERVFAIL', 'NXDOMAIN', 'NOTIMP', 'REFUSED'];

type Fetch = typeof fetch;
type Result = { status: number; body: Record<string, unknown> };
const err = (status: number, error: string): Result => ({ status, body: { error } });
const isAddr = (s: string) => /^0x[0-9a-fA-F]{40}$/.test(s);

/** A BigInt amount in base units as a plain decimal number, e.g. 1234500000n with 6 decimals -> 1234.5. */
export function units(v: bigint, decimals: number): number {
  const neg = v < 0n;
  const a = neg ? -v : v;
  const base = 10n ** BigInt(decimals);
  const whole = a / base;
  const frac = (a % base).toString().padStart(decimals, '0').replace(/0+$/, '');
  const n = Number(`${whole}${frac ? `.${frac}` : ''}`);
  return neg ? -n : n;
}

export function domainName(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const s = raw.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/^.*@/, '').replace(/[/?#].*$/, '').replace(/\.$/, '');
  if (!s || s.length > 253 || net.isIP(s)) return null;
  return /^(?=.{1,253}$)([a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9])?\.)+[a-z0-9-]{2,63}$/.test(s) ? s : null;
}

/** A whole number as digits, also when it arrives as 1.1700573e+07 or 840000.0. */
export function intText(raw: unknown): string {
  const t = typeof raw === 'number' ? String(raw) : typeof raw === 'string' ? raw.trim().replace(/[,_\s]/g, '') : '';
  if (/^\d+(\.0+)?$/.test(t)) return t.replace(/\.0+$/, '');
  if (/^\d+(\.\d+)?e\+?\d+$/i.test(t)) {
    const n = Number(t);
    if (Number.isSafeInteger(n)) return String(n);
  }
  return t;
}

export class ChainNet {
  private readonly fetchFn: Fetch;
  private readonly now: () => number;
  private readonly timeoutMs: number;
  private readonly prices = new Map<string, { at: number; usd: number }>();

  constructor(opts: { fetchFn?: Fetch; now?: () => number; timeoutMs?: number } = {}) {
    this.fetchFn = opts.fetchFn ?? fetch;
    this.now = opts.now ?? Date.now;
    this.timeoutMs = opts.timeoutMs ?? 8000;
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

  /** One JSON-RPC call, tried on each node in turn. Returns the first result and the node that gave it. */
  async rpc(nodes: string[], method: string, params: unknown[]): Promise<{ result: string; node: string } | { error: string }> {
    let last = 'no node answered';
    for (const node of nodes) {
      try {
        const r = await this.json(node, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
        const b = r.body as { result?: unknown; error?: { message?: string } } | null;
        if (r.status === 200 && typeof b?.result === 'string') return { result: b.result, node: new URL(node).host };
        last = b?.error?.message ?? `HTTP ${r.status}`;
      } catch (e) {
        last = (e as Error).message;
      }
    }
    return { error: last };
  }

  private async usd(paprikaId: string): Promise<number | null> {
    const hit = this.prices.get(paprikaId);
    if (hit && this.now() - hit.at < 60_000) return hit.usd;
    try {
      const r = await this.json(`https://api.coinpaprika.com/v1/tickers/${paprikaId}`);
      const p = (r.body as { quotes?: { USD?: { price?: number } } })?.quotes?.USD?.price;
      if (typeof p === 'number' && p > 0) {
        this.prices.set(paprikaId, { at: this.now(), usd: p });
        return p;
      }
    } catch {
      /* no price */
    }
    return null;
  }

  // ---- GAS_PRICE_GENERAL ----
  async gasPrice(rawChain: unknown): Promise<Result> {
    const c = chainOf(rawChain ?? 'ethereum');
    if (!c) return err(400, `chain must be one of ${CHAINS.map((x) => x.id).join(', ')} (EVM chains priced in gwei)`);
    const [gp, blk, px] = await Promise.all([
      this.rpc(c.rpcs, 'eth_gasPrice', []),
      this.rpc(c.rpcs, 'eth_blockNumber', []),
      this.usd(c.paprika),
    ]);
    if ('error' in gp) return err(503, `Could not read the gas price on ${c.name}: ${gp.error}`);
    const wei = BigInt(gp.result);
    const gwei = units(wei, 9);
    const feeNative = units(wei * 21000n, 18);
    const fee = px ? Math.round(feeNative * px * 1e6) / 1e6 : null;
    const block = 'error' in blk ? null : Number(BigInt(blk.result));
    return {
      status: 200,
      body: {
        chain: c.id,
        gas_price_gwei: gwei,
        transfer_fee_usd: fee,
        native_symbol: c.native,
        block,
        as_of: this.asOf(),
        answer: `Gas on ${c.name} is ${gwei} gwei${fee !== null ? `; a plain ${c.native} transfer (21,000 gas) costs about $${fee}` : ''}.`,
        confidence: 1,
        explanation: `eth_gasPrice from ${gp.node}${block ? ` at block ${block}` : ''}${fee !== null ? `; USD at the CoinPaprika ${c.native} price $${px}` : ''}.`,
        source: gp.node,
      },
    };
  }

  // ---- ONCHAIN_METRIC_VERIFY_GENERAL ----
  async onchainBalance(q: { address?: unknown; block?: unknown; chain?: unknown; metric?: unknown }): Promise<Result> {
    const address = typeof q.address === 'string' ? q.address.trim() : '';
    if (!isAddr(address)) return err(400, 'address must be a 0x-prefixed 40-hex-character address');
    const c = chainOf(q.chain ?? 'ethereum');
    if (!c || !c.archive) return err(400, 'chain must be ethereum, polygon or arbitrum');
    const bs = intText(q.block); // the node sends large numbers as 1.5221969e+07
    if (!/^\d{1,13}$/.test(bs)) return err(400, 'block must be a block number, e.g. 19000000');
    const block = Number(bs);
    const metric = typeof q.metric === 'string' && q.metric.trim() ? q.metric.trim().toLowerCase() : 'balance';
    if (metric !== 'balance' && metric !== 'tx_count') return err(400, 'metric must be balance or tx_count');
    const tip = await this.rpc(c.rpcs, 'eth_blockNumber', []);
    if (!('error' in tip) && block > Number(BigInt(tip.result))) return err(400, `Block ${block} is past ${c.name}'s latest block ${Number(BigInt(tip.result))}`);
    const tag = `0x${block.toString(16)}`;
    const [bal, nonce] = await Promise.all([this.rpc(c.archive, 'eth_getBalance', [address, tag]), this.rpc(c.archive, 'eth_getTransactionCount', [address, tag])]);
    if ('error' in bal) return err(503, `Could not read the balance at block ${block} on ${c.name}: ${bal.error}`);
    const wei = BigInt(bal.result);
    const gwei = units(wei, 9);
    const txs = 'error' in nonce ? null : Number(BigInt(nonce.result));
    const lead = metric === 'tx_count' && txs !== null ? `${address} had sent ${txs} transactions by block ${block} on ${c.name}` : `${address} held ${gwei} Gwei (${units(wei, 18)} ${c.native}) at block ${block} on ${c.name}`;
    return {
      status: 200,
      body: {
        address,
        block: String(block),
        chain: c.id,
        balance_gwei: gwei,
        balance_native: units(wei, 18),
        native_symbol: c.native,
        tx_count: txs,
        as_of: this.asOf(),
        answer: `${lead}.`,
        confidence: 1,
        explanation: `eth_getBalance and eth_getTransactionCount at block ${block} from the archive node ${bal.node}.`,
        source: bal.node,
      },
    };
  }

  private async ens(name: string): Promise<string | null> {
    const eth = CHAINS[0]!;
    let node: string;
    try {
      node = namehash(normalize(name));
    } catch {
      return null;
    }
    const resolver = await this.rpc(eth.rpcs, 'eth_call', [{ to: '0x00000000000C2E074eC69A0dFb2997BA6C7d2e1e', data: `0x0178b8bf${node.slice(2)}` }, 'latest']);
    if ('error' in resolver || resolver.result.length < 66) return null;
    const r = `0x${resolver.result.slice(-40)}`;
    if (/^0x0{40}$/.test(r)) return null;
    const addr = await this.rpc(eth.rpcs, 'eth_call', [{ to: r, data: `0x3b3b57de${node.slice(2)}` }, 'latest']);
    if ('error' in addr || addr.result.length < 66) return null;
    const a = `0x${addr.result.slice(-40)}`;
    return /^0x0{40}$/.test(a) ? null : a;
  }

  // ---- WALLET_BALANCE_CHECK_GENERAL ----
  async walletBalance(q: { address?: unknown; chain?: unknown; token?: unknown }): Promise<Result> {
    const input = typeof q.address === 'string' ? q.address.trim() : '';
    if (!input || input.length > 100) return err(400, 'address is required: a wallet address or an ENS name');
    const chainRaw = typeof q.chain === 'string' && q.chain.trim() ? q.chain.trim().toLowerCase() : 'ethereum';
    const token = typeof q.token === 'string' ? q.token.trim() : '';
    if (['bitcoin', 'btc'].includes(chainRaw)) return this.btcBalance(input);
    if (['solana', 'sol'].includes(chainRaw)) {
      if (token && !['SOL', 'NATIVE'].includes(token.toUpperCase())) return err(400, 'Only the native SOL balance is supported on Solana');
      return this.solBalance(input);
    }
    const c = chainOf(chainRaw);
    if (!c) return err(400, `chain must be one of ${CHAINS.map((x) => x.id).join(', ')}, bitcoin or solana`);
    let address = input;
    let ensNote = '';
    if (!isAddr(input)) {
      if (!/\.eth$/i.test(input)) return err(400, 'address must be a 0x address or an ENS name ending in .eth');
      const a = await this.ens(input.toLowerCase());
      if (!a) return err(404, `${input} does not resolve to an address on ENS`);
      address = a;
      ensNote = ` (${input} resolves to ${a} on ENS)`;
    }
    const tl = token.toLowerCase();
    const native = !token || tl === 'native' || tl === c.native.toLowerCase();
    if (native) {
      const b = await this.rpc(c.rpcs, 'eth_getBalance', [address, 'latest']);
      if ('error' in b) return err(503, `Could not read the ${c.native} balance on ${c.name}: ${b.error}`);
      const bal = units(BigInt(b.result), 18);
      return this.balanceBody(address, c.id, bal, c.native, `eth_getBalance (latest) from ${b.node}${ensNote}.`, `${input} holds ${bal} ${c.native} on ${c.name}.`);
    }
    const contract = isAddr(token) ? token : c.tokens[token.toUpperCase()];
    if (!contract) return err(400, `Unknown token "${token}" on ${c.name}: give its contract address, or one of ${Object.keys(c.tokens).join(', ')}`);
    const pad = address.slice(2).toLowerCase().padStart(64, '0');
    const [raw, dec, sym] = await Promise.all([
      this.rpc(c.rpcs, 'eth_call', [{ to: contract, data: `0x70a08231${pad}` }, 'latest']),
      this.rpc(c.rpcs, 'eth_call', [{ to: contract, data: '0x313ce567' }, 'latest']),
      this.rpc(c.rpcs, 'eth_call', [{ to: contract, data: '0x95d89b41' }, 'latest']),
    ]);
    if ('error' in raw || 'error' in dec || raw.result === '0x' || dec.result === '0x') return err(503, `Could not read the token balance at ${contract} on ${c.name}${'error' in raw ? `: ${raw.error}` : ''}`);
    const decimals = Number(BigInt(dec.result));
    const symbol = 'error' in sym ? token.toUpperCase() : decodeString(sym.result) || token.toUpperCase();
    const bal = units(BigInt(raw.result), decimals);
    return this.balanceBody(address, c.id, bal, symbol, `balanceOf on the ${symbol} contract ${contract} (${decimals} decimals) from ${raw.node}${ensNote}.`, `${input} holds ${bal} ${symbol} on ${c.name}.`);
  }

  private balanceBody(address: string, chain: string, balance: number, symbol: string, explanation: string, answer: string): Result {
    return { status: 200, body: { address, chain, balance, token_symbol: symbol, as_of: this.asOf(), answer, confidence: 1, explanation } };
  }

  private async btcBalance(a: string): Promise<Result> {
    if (!/^(bc1[02-9ac-hj-np-z]{11,87}|[13][1-9A-HJ-NP-Za-km-z]{25,34})$/.test(a)) return err(400, 'address must be a Bitcoin address (bc1..., 1... or 3...)');
    for (const host of ['https://mempool.space', 'https://blockstream.info']) {
      try {
        const r = await this.json(`${host}/api/address/${a}`);
        const s = (r.body as { chain_stats?: { funded_txo_sum: number; spent_txo_sum: number } })?.chain_stats;
        if (r.status === 200 && s) {
          const bal = units(BigInt(s.funded_txo_sum - s.spent_txo_sum), 8);
          return this.balanceBody(a, 'bitcoin', bal, 'BTC', `Confirmed funded minus spent outputs from ${new URL(host).host}.`, `${a} holds ${bal} BTC (confirmed).`);
        }
        if (r.status === 400) return err(400, `${a} is not a valid Bitcoin address`);
      } catch {
        /* next */
      }
    }
    return err(503, 'Could not read the Bitcoin balance: mempool.space and blockstream.info are unavailable');
  }

  private async solBalance(a: string): Promise<Result> {
    if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(a)) return err(400, 'address must be a Solana address (base58)');
    for (const node of ['https://api.mainnet-beta.solana.com', 'https://solana-rpc.publicnode.com']) {
      try {
        const r = await this.json(node, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getBalance', params: [a] }) });
        const v = (r.body as { result?: { value?: number } })?.result?.value;
        if (typeof v === 'number') {
          const bal = units(BigInt(v), 9);
          return this.balanceBody(a, 'solana', bal, 'SOL', `getBalance from ${new URL(node).host}.`, `${a} holds ${bal} SOL.`);
        }
      } catch {
        /* next */
      }
    }
    return err(503, 'Could not read the Solana balance right now');
  }

  // ---- DNS ----
  private async doh(name: string, type: string): Promise<{ status: number; answers: { type: number; data: string }[]; server: string } | null> {
    for (const [url, server] of [
      [`https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(name)}&type=${type}`, 'Cloudflare 1.1.1.1'],
      [`https://dns.google/resolve?name=${encodeURIComponent(name)}&type=${type}`, 'Google 8.8.8.8'],
    ] as const) {
      try {
        const r = await this.json(url, { headers: { accept: 'application/dns-json' } });
        const b = r.body as { Status?: number; Answer?: { type: number; data: string }[] } | null;
        if (r.status === 200 && typeof b?.Status === 'number') return { status: b.Status, answers: b.Answer ?? [], server };
      } catch {
        /* next */
      }
    }
    return null;
  }

  private dnsArgs(rawName: unknown, rawType: unknown, typeOptional = false): { name: string; type: string } | Result {
    const t = typeof rawType === 'string' && rawType.trim() ? rawType.trim().toUpperCase() : typeOptional ? 'A' : '';
    let name = typeof rawName === 'string' ? rawName.trim().toLowerCase().replace(/\.$/, '') : '';
    if (t === 'PTR' && net.isIP(name)) {
      name = net.isIPv4(name) ? `${name.split('.').reverse().join('.')}.in-addr.arpa` : name;
    }
    if (!(t in DNS_TYPES)) return err(400, `record_type must be one of ${Object.keys(DNS_TYPES).join(', ')}`);
    const d = t === 'PTR' ? (/^[a-z0-9.-]+\.arpa$/.test(name) ? name : null) : domainName(name);
    if (!d) return err(400, 'name must be a domain name, e.g. example.com');
    return { name: d, type: t };
  }

  async dnsLookup(q: { name?: unknown; record_type?: unknown }): Promise<Result> {
    const a = this.dnsArgs(q.name, q.record_type);
    if ('status' in a) return a;
    const r = await this.doh(a.name, a.type);
    if (!r) return err(503, 'DNS-over-HTTPS is unavailable at both Cloudflare and Google right now');
    const recs = r.answers.filter((x) => x.type === DNS_TYPES[a.type]).map((x) => x.data.replace(/\.$/, ''));
    const has = recs.length > 0;
    const st = DNS_STATUS[r.status] ?? String(r.status);
    return {
      status: 200,
      body: {
        name: a.name,
        record_type: a.type,
        has_record: has,
        records: recs,
        dns_status: st,
        as_of: this.asOf(),
        answer: has ? `${a.name} has ${recs.length} ${a.type} record${recs.length > 1 ? 's' : ''}: ${recs.slice(0, 5).join(', ')}.` : `${a.name} has no ${a.type} record (DNS status ${st}).`,
        confidence: 1,
        explanation: `Live DNS-over-HTTPS query to ${r.server}; ${has ? 'records of the requested type were returned' : `no records of the requested type, status ${st}`}.`,
        source: r.server,
      },
    };
  }

  // ---- EMAIL_SECURITY_GENERAL ----
  async emailDns(q: { domain?: unknown; record_type?: unknown }): Promise<Result> {
    const a = this.dnsArgs(q.domain, q.record_type, true);
    if ('status' in a) return a;
    const base = a.name.replace(/^_dmarc\./, '');
    const [r, txt, dmarc] = await Promise.all([this.doh(a.name, a.type), this.doh(base, 'TXT'), this.doh(`_dmarc.${base}`, 'TXT')]);
    if (!r) return err(503, 'DNS-over-HTTPS is unavailable at both Cloudflare and Google right now');
    const st = DNS_STATUS[r.status] ?? String(r.status);
    const recs = r.answers.filter((x) => x.type === DNS_TYPES[a.type]).map((x) => x.data.replace(/\.$/, ''));
    const clean = (s: string) => s.replace(/^"|"$/g, '').replace(/"\s*"/g, '');
    const spf = txt?.answers.map((x) => clean(x.data)).find((s) => /^v=spf1/i.test(s)) ?? null;
    const dm = dmarc?.answers.map((x) => clean(x.data)).find((s) => /^v=DMARC1/i.test(s)) ?? null;
    const policy = dm ? (/;\s*p=(\w+)/i.exec(dm)?.[1]?.toLowerCase() ?? null) : null;
    return {
      status: 200,
      body: {
        domain: a.name,
        record_type: a.type,
        lookup_ok: r.status === 0,
        dns_status: st,
        dns_status_code: r.status,
        records: recs,
        spf,
        dmarc: dm,
        dmarc_policy: policy,
        as_of: this.asOf(),
        answer:
          `The ${a.type} lookup for ${a.name} returned ${st}${recs.length ? ` with ${recs.length} record${recs.length > 1 ? 's' : ''}` : ''}. ` +
          `SPF: ${spf ? 'present' : 'none'}. DMARC: ${dm ? `present, policy ${policy ?? 'unset'}` : 'none'}.`,
        confidence: 1,
        explanation: `Live DNS-over-HTTPS queries to ${r.server}: ${a.type} for ${a.name}, TXT for the SPF record and TXT at _dmarc.${base}.`,
        source: r.server,
      },
    };
  }

  // ---- IP_GEOLOCATION_GENERAL ----
  async ipGeo(raw: unknown): Promise<Result> {
    const ip = typeof raw === 'string' ? raw.trim() : '';
    if (!net.isIP(ip)) return err(400, 'ip must be an IPv4 or IPv6 address');
    if (!isPublicIp(ip)) return err(400, `${ip} is a private or reserved address, which has no public location`);
    try {
      const r = await this.json(`https://ipwho.is/${ip}`);
      const b = r.body as Record<string, any> | null;
      if (r.status === 200 && b?.success && typeof b.latitude === 'number') {
        return this.geoBody(ip, b.country, b.city, b.latitude, b.longitude, b.connection?.isp ?? b.connection?.org ?? null, 'ipwho.is');
      }
    } catch {
      /* next */
    }
    try {
      const r = await this.json(`http://ip-api.com/json/${ip}?fields=status,message,country,city,lat,lon,isp`);
      const b = r.body as Record<string, any> | null;
      if (r.status === 200 && b?.status === 'success') return this.geoBody(ip, b.country, b.city, b.lat, b.lon, b.isp ?? null, 'ip-api.com');
    } catch {
      /* none */
    }
    return err(503, 'Could not locate the address: ipwho.is and ip-api.com are both unavailable');
  }

  private geoBody(ip: string, country: string, city: string, lat: number, lon: number, isp: string | null, src: string): Result {
    return {
      status: 200,
      body: {
        ip, country, city, latitude: lat, longitude: lon, isp, as_of: this.asOf(),
        answer: `${ip} is located in ${city ? `${city}, ` : ''}${country} (${lat}, ${lon})${isp ? `, on ${isp}'s network` : ''}.`,
        confidence: 0.9,
        explanation: `IP geolocation database lookup at ${src}. Locations are where the address is registered or routed, typically accurate to the city; anycast addresses can answer from many places.`,
        source: src,
      },
    };
  }
}

/** ABI-decoded string return value (symbol()), or the bytes32 form some old tokens use. */
function decodeString(hex: string): string {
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

export const CHAIN_NET_YAMLS = [
  'miner-gas-price.yaml',
  'miner-onchain-balance.yaml',
  'miner-wallet-balance.yaml',
  'miner-dns-lookup.yaml',
  'miner-email-dns.yaml',
  'miner-ip-geo.yaml',
] as const;

export function loadChainNetYamls(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const f of CHAIN_NET_YAMLS) {
    try {
      out[f] = fs.readFileSync(path.join(dir, f), 'utf8');
    } catch {
      /* not shipped */
    }
  }
  return out;
}

export function registerChainNetMiners(
  app: FastifyInstance,
  c: ChainNet,
  opts: { yamls: Record<string, string>; logger: Logger; ratePerSec?: number; now?: () => number },
): void {
  const allow = makeRateLimiter(opts.ratePerSec ?? 10, opts.now ?? Date.now);
  type Q = Record<string, unknown>;
  const route = (url: string, run: (q: Q) => Promise<Result>) => {
    const handle = async (q: Q, ip: string, reply: FastifyReply) => {
      if (!allow(ip)) return reply.code(429).send({ error: 'Too many requests; slow down' });
      const r = await run(q);
      opts.logger.info({ what: url, input: q, status: r.status }, 'telegraph chain/net request');
      return reply.code(r.status).send(r.body);
    };
    app.get<{ Querystring: Q }>(url, (req, reply) => handle(req.query ?? {}, req.ip, reply));
    app.post(url, (req, reply) => handle(req.body && typeof req.body === 'object' ? (req.body as Q) : {}, req.ip, reply));
  };
  const pick = (q: Q, ...keys: string[]) => keys.map((k) => q[k]).find((v) => v !== undefined && v !== '');
  route('/telegraph/miner/gas-price', (q) => c.gasPrice(pick(q, 'chain', 'network', 'blockchain')));
  route('/telegraph/miner/onchain-balance', (q) => c.onchainBalance({ address: pick(q, 'address', 'wallet'), block: pick(q, 'block', 'block_number'), chain: pick(q, 'chain', 'network'), metric: pick(q, 'metric') }));
  route('/telegraph/miner/wallet-balance', (q) => c.walletBalance({ address: pick(q, 'address', 'wallet', 'ens'), chain: pick(q, 'chain', 'network'), token: pick(q, 'token', 'asset', 'symbol') }));
  route('/telegraph/miner/dns-lookup', (q) => c.dnsLookup({ name: pick(q, 'name', 'domain', 'host'), record_type: pick(q, 'record_type', 'type') }));
  route('/telegraph/miner/email-dns', (q) => c.emailDns({ domain: pick(q, 'domain', 'name'), record_type: pick(q, 'record_type', 'type') }));
  route('/telegraph/miner/ip-geo', (q) => c.ipGeo(pick(q, 'ip', 'address')));

  app.get('/telegraph/miner/chain-net/health', async () => ({
    ok: true,
    intents: ['GAS_PRICE_GENERAL', 'ONCHAIN_METRIC_VERIFY_GENERAL', 'WALLET_BALANCE_CHECK_GENERAL', 'DNS_RECORD_LOOKUP_GENERAL', 'EMAIL_SECURITY_GENERAL', 'IP_GEOLOCATION_GENERAL'],
    auth: 'none',
  }));

  for (const f of CHAIN_NET_YAMLS) {
    app.get(`/telegraph/${f}`, async (_req, reply) => {
      const y = opts.yamls[f];
      if (!y) return reply.code(404).send({ error: `No ${f} on this deployment` });
      return reply.type('text/yaml; charset=utf-8').send(y);
    });
  }
}
