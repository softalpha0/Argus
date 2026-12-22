import path from 'node:path';
import type { TelegraphMode, TelegraphSettings } from './telegraph/Telegraph.js';
import type { LiquiditySettings } from './telegraph/liquidity.js';
import type { VenueHealthSettings } from './telegraph/venueHealth.js';
import type { AcpSettings } from './acp/seller.js';
import type { X402SellSettings } from './x402/sales.js';

export type StrikeEnv = 'mainnet' | 'testnet';

export interface StrikeHosts {
  rest: string;
  marketRest: string;
  l3Ws: string;
  priceWs: string;
  userWs: string;
}

export const HOSTS: Record<StrikeEnv, StrikeHosts> = {
  mainnet: {
    rest: 'https://api.strikefinance.org',
    marketRest: 'https://api.strikefinance.org/price',
    l3Ws: 'wss://api.strikefinance.org/ws/l3',
    priceWs: 'wss://api.strikefinance.org/ws/price',
    // Note: the mainnet user websocket lives on a different host.
    userWs: 'wss://api-v2.strikefinance.org/ws/user-api',
  },
  testnet: {
    rest: 'https://api-v2-testnet.strikefinance.org',
    marketRest: 'https://api-v2-testnet.strikefinance.org/price',
    l3Ws: 'wss://api-v2-testnet.strikefinance.org/ws/l3',
    priceWs: 'wss://api-v2-testnet.strikefinance.org/ws/price',
    userWs: 'wss://api-v2-testnet.strikefinance.org/ws/user-api',
  },
};

export interface Config {
  env: StrikeEnv;
  hosts: StrikeHosts;
  /** The primary market (the default for orders and the landing page). */
  symbol: string;
  /** Every market this server follows and trades (SYMBOLS, comma-separated; the primary first). */
  symbols: string[];
  port: number;
  dataDir: string;
  /** Postgres connection string; when unset, data is kept in files under dataDir. */
  databaseUrl: string | null;
  builderCode: string | null;
  builderMaxFeeBps: number;
  argusFeeBps: number;
  masterKey: string | null;
  takerFee: string;
  makerFee: string;
  /** True when TAKER_FEE or MAKER_FEE is set; otherwise the fees are read from Strike at startup. */
  feesPinned: boolean;
  production: boolean;
  /** Live mode needs a builder code and a master key. */
  liveConfigured: boolean;
  liveNotConfiguredReason: string | null;
  /** Telegraph price check: a paid, ranked price bought before each execution. */
  telegraph: TelegraphSettings;
  /** Public base URL of this deployment (agent card links). */
  publicUrl: string;
  /** Argus as a seller on Virtuals ACP (pre-trade risk check), when ACP_WALLET_ADDRESS, ACP_WALLET_ID and ACP_SIGNER_KEY are set. */
  acp: AcpSettings | null;
  /** Argus's ERC-8004 agent id on Base Sepolia, once registered. */
  erc8004AgentId: number | null;
  /** Argus as a Telegraph miner for CRYPTO_PRICE_USD (always prices from Strike mainnet). */
  telegraphMiner: { enabled: boolean; apiKey: string | null; restUrl: string };
  /** Argus's second miner: on-chain DEX pool liquidity (LIQUIDITY_DEPTH_VERIFY_GENERAL) on Ethereum, Base and Arbitrum. */
  liquidityMiner: { enabled: boolean; apiKey: string | null };
  /** Argus's third miner: FINANCIAL_DATA_GENERAL for ASX-listed companies. */
  asxMiner: { enabled: boolean; apiKey: string | null };
  /** The risk check sold per request over x402 (Base Sepolia and/or Solana devnet), or null when off. */
  x402Sell: X402SellSettings | null;
}

/** Payments go to public addresses only: no key is needed to receive. Base defaults to the ACP wallet. */
function x402SellSettings(env: NodeJS.ProcessEnv): X402SellSettings | null {
  if (['0', 'false', 'no', 'off'].includes((env.X402_SELL ?? '').trim().toLowerCase())) return null;
  const evm = env.X402_SELL_EVM_PAY_TO?.trim() || env.ACP_WALLET_ADDRESS?.trim() || null;
  const sol = env.X402_SELL_SOLANA_PAY_TO?.trim() || null;
  if (!evm && !sol) return null;
  const price = env.X402_SELL_PRICE?.trim() || '$0.05';
  return {
    price: price.startsWith('$') ? price : `$${price}`,
    facilitatorUrl: env.X402_FACILITATOR_URL?.trim() || 'https://x402.org/facilitator',
    evmPayTo: evm && /^0x[0-9a-fA-F]{40}$/.test(evm) ? evm : null,
    solanaPayTo: sol && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(sol) ? sol : null,
  };
}

function intVar(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) throw new Error(`${name} must be a non-negative integer, got "${raw}"`);
  return n;
}

function decimalVar(env: NodeJS.ProcessEnv, name: string, fallback: string): string {
  const raw = env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  if (!/^-?\d+(\.\d+)?$/.test(raw.trim())) throw new Error(`${name} must be a decimal number, got "${raw}"`);
  return raw.trim();
}

/** WBTC/USDC 0.3% on Uniswap v3, Ethereum (checked on GeckoTerminal: about $18.5M on 30 Nov 2026). */
const DEFAULT_LIQUIDITY_POOL = '0x99ac8ca7087fa4a2a1fb6357269965a2014abc35';

function liquiditySettings(env: NodeJS.ProcessEnv, symbol: string): LiquiditySettings | null {
  const flag = (env.TELEGRAPH_LIQUIDITY ?? 'on').trim().toLowerCase();
  if (['off', 'false', '0', 'no'].includes(flag)) return null;
  const pool = env.TELEGRAPH_LIQUIDITY_POOL?.trim();
  // The default reference pool is a BTC pool; other markets need their own.
  if (!pool && !symbol.toUpperCase().startsWith('BTC')) return null;
  return {
    pool: pool || DEFAULT_LIQUIDITY_POOL,
    chain: env.TELEGRAPH_LIQUIDITY_CHAIN?.trim() || 'ethereum',
    preferredMiners: (env.TELEGRAPH_LIQUIDITY_MINERS ?? '5059,6121').split(',').map((x) => x.trim()).filter(Boolean),
    quorum: intVar(env, 'TELEGRAPH_LIQUIDITY_QUORUM', 2),
    agreePct: Number(decimalVar(env, 'TELEGRAPH_LIQUIDITY_AGREE_PCT', '10')),
    minPoolLiquidityUsd: intVar(env, 'TELEGRAPH_MIN_POOL_LIQUIDITY_USD', 5_000_000),
    thinDepthPct: Number(decimalVar(env, 'TELEGRAPH_THIN_DEPTH_PCT', '20')),
  };
}

/** MONEY OWED's Telegraph miner (moneyowed-sla), registration id 6198: API health checks, agreed with its builder on 2 Dec. */
function venueHealthSettings(env: NodeJS.ProcessEnv, strikeEnv: StrikeEnv): VenueHealthSettings | null {
  const miner = (env.TELEGRAPH_VENUE_HEALTH_MINER ?? '6198').trim();
  if (!miner || ['off', 'false', '0', 'no'].includes(miner.toLowerCase())) return null;
  const direct = (env.TELEGRAPH_VENUE_HEALTH_DIRECT ?? 'https://moneyowed.vercel.app/api-health').trim();
  // MONEY OWED's SLA miner measures Strike's API uptime from its own once-a-minute probes (since 3 Dec 2026).
  const uptime = (env.TELEGRAPH_VENUE_UPTIME_SERVICE ?? 'strike finance api').trim();
  return {
    minerId: miner,
    partner: env.TELEGRAPH_VENUE_HEALTH_PARTNER?.trim() || 'MONEY OWED',
    restUrl: HOSTS[strikeEnv].rest,
    directUrl: !direct || ['off', 'false', '0', 'no'].includes(direct.toLowerCase()) ? null : direct,
    uptimeService: !uptime || ['off', 'false', '0', 'no'].includes(uptime.toLowerCase()) ? null : uptime,
  };
}

function telegraphSettings(env: NodeJS.ProcessEnv, dataDir: string, strikeEnv: StrikeEnv, symbol: string): TelegraphSettings {
  const key = env.TELEGRAPH_PRIVATE_KEY?.trim() || null;
  if (key && !/^0x[0-9a-fA-F]{64}$/.test(key)) throw new Error('TELEGRAPH_PRIVATE_KEY must be 0x followed by 64 hex characters');
  const rawMode = (env.TELEGRAPH_MODE?.trim() || (key ? 'enforce' : 'off')) as TelegraphMode;
  if (!['off', 'record', 'enforce'].includes(rawMode)) throw new Error(`TELEGRAPH_MODE must be "off", "record" or "enforce", got "${rawMode}"`);
  if (rawMode !== 'off' && !key) throw new Error('TELEGRAPH_PRIVATE_KEY is required when TELEGRAPH_MODE is "record" or "enforce"');
  const maxPayment = intVar(env, 'TELEGRAPH_MAX_PAYMENT_MICRO_USDC', 20000);
  if (maxPayment < 10000) throw new Error('TELEGRAPH_MAX_PAYMENT_MICRO_USDC must be at least 10000 (one $0.01 call)');
  // Strike testnet prices drift several percent from the real market, so testnet gets a wide default; mainnet stays strict.
  const deviation = Number(decimalVar(env, 'TELEGRAPH_MAX_DEVIATION_BPS', strikeEnv === 'testnet' ? '1500' : '50'));
  return {
    mode: rawMode,
    nodeUrl: env.TELEGRAPH_NODE_URL?.trim() || 'https://devnode.telegraphprotocol.com',
    privateKey: key as `0x${string}` | null,
    maxDeviationBps: deviation,
    quorum: intVar(env, 'TELEGRAPH_QUORUM', 3),
    outlierBps: Number(decimalVar(env, 'TELEGRAPH_OUTLIER_BPS', '25')),
    // Argus's own miner (telegraph/miner.yaml), never asked, so Argus does not confirm its own data.
    selfMinerId: env.TELEGRAPH_SELF_MINER_ID?.trim() || '6262',
    // Top CRYPTO_PRICE_USD miners on 30 Nov 2026 (Bitstamp, Coinbase, Nightshift, Preflight, ChainSight),
    // asked directly when the node's listing can't be loaded.
    fallbackMiners: (env.TELEGRAPH_PRICE_MINERS ?? '2867,2864,6236,6255,6204').split(',').map((x) => x.trim()).filter(Boolean),
    preCrossTimeoutMs: intVar(env, 'TELEGRAPH_PRECROSS_TIMEOUT_MS', 20000),
    liquidity: liquiditySettings(env, symbol),
    venueHealth: venueHealthSettings(env, strikeEnv),
    maxPaymentMicroUsdc: maxPayment,
    dailyLimitMicroUsdc: intVar(env, 'TELEGRAPH_DAILY_LIMIT_MICRO_USDC', 1_000_000),
    timeoutMs: intVar(env, 'TELEGRAPH_TIMEOUT_MS', 20000),
    logFile: path.join(dataDir, 'telegraph', 'checks.jsonl'),
  };
}

/** SYMBOLS (default BTC-USD, ETH-USD, SOL-USD), with SYMBOL first and no duplicates. */
function marketList(env: NodeJS.ProcessEnv): string[] {
  const primary = (env.SYMBOL ?? 'BTC-USD').trim().toUpperCase();
  const rest = (env.SYMBOLS ?? 'BTC-USD,ETH-USD,SOL-USD').split(',').map((x) => x.trim().toUpperCase()).filter(Boolean);
  return [...new Set([primary, ...rest])];
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const strikeEnv = (env.STRIKE_ENV ?? 'mainnet').trim() as StrikeEnv;
  if (strikeEnv !== 'mainnet' && strikeEnv !== 'testnet') {
    throw new Error(`STRIKE_ENV must be "mainnet" or "testnet", got "${strikeEnv}"`);
  }

  const builderCode = env.BUILDER_CODE?.trim() || null;
  let masterKey = env.ARGUS_MASTER_KEY?.trim() || null;
  if (masterKey && !/^[0-9a-fA-F]{64}$/.test(masterKey)) {
    throw new Error('ARGUS_MASTER_KEY must be 32 bytes as 64 hex characters');
  }
  if (masterKey) masterKey = masterKey.toLowerCase();

  const missing: string[] = [];
  if (!builderCode) missing.push('BUILDER_CODE');
  if (!masterKey) missing.push('ARGUS_MASTER_KEY');
  // A deployment can read a real order book (e.g. mainnet) while refusing every live order.
  const paperOnly = ['1', 'true', 'yes'].includes((env.ARGUS_PAPER_ONLY ?? '').trim().toLowerCase());

  const builderMaxFeeBps = intVar(env, 'BUILDER_MAX_FEE_BPS', 10);
  const argusFeeBps = intVar(env, 'ARGUS_FEE_BPS', 2);
  if (argusFeeBps > builderMaxFeeBps) {
    throw new Error('ARGUS_FEE_BPS cannot be higher than BUILDER_MAX_FEE_BPS');
  }

  const dataDir = path.resolve(env.DATA_DIR?.trim() || './data');

  return {
    env: strikeEnv,
    hosts: HOSTS[strikeEnv],
    symbol: (env.SYMBOL ?? 'BTC-USD').trim(),
    symbols: marketList(env),
    port: intVar(env, 'PORT', 8080),
    dataDir,
    databaseUrl: env.DATABASE_URL?.trim() || null,
    builderCode,
    builderMaxFeeBps,
    argusFeeBps,
    masterKey,
    takerFee: decimalVar(env, 'TAKER_FEE', '0.0005'),
    // Strike's base tier, until startup reads /v2/fee-tiers: testnet pays makers no rebate.
    makerFee: decimalVar(env, 'MAKER_FEE', strikeEnv === 'testnet' ? '0' : '-0.00005'),
    feesPinned: Boolean(env.TAKER_FEE?.trim() || env.MAKER_FEE?.trim()),
    production: env.NODE_ENV === 'production',
    liveConfigured: !paperOnly && missing.length === 0,
    liveNotConfiguredReason: paperOnly
      ? `This deployment runs paper orders only, against Strike ${strikeEnv}'s real order book.`
      : missing.length
        ? `Live mode is not configured: set ${missing.join(' and ')} in .env`
        : null,
    telegraph: telegraphSettings(env, dataDir, strikeEnv, (env.SYMBOL ?? 'BTC-USD').trim()),
    publicUrl: (env.PUBLIC_URL?.trim() || 'https://tradeargusio.xyz').replace(/\/$/, ''),
    acp:
      env.ACP_WALLET_ADDRESS?.trim() && env.ACP_WALLET_ID?.trim() && env.ACP_SIGNER_KEY?.trim()
        ? {
            walletAddress: env.ACP_WALLET_ADDRESS.trim(),
            walletId: env.ACP_WALLET_ID.trim(),
            signerPrivateKey: env.ACP_SIGNER_KEY.trim(),
            builderCode: env.ACP_BUILDER_CODE?.trim() || null,
            priceUsdc: Number(env.ACP_PRICE_USDC ?? '0.01') || 0.01,
            testnet: ['1', 'true', 'yes'].includes((env.ACP_TESTNET ?? '').trim().toLowerCase()),
            solana:
              env.ACP_SOLANA_WALLET_ADDRESS?.trim() && env.ACP_SOLANA_WALLET_ID?.trim()
                ? { walletAddress: env.ACP_SOLANA_WALLET_ADDRESS.trim(), walletId: env.ACP_SOLANA_WALLET_ID.trim(), sponsored: ['1', 'true', 'yes'].includes((env.ACP_SOLANA_SPONSORED ?? '').trim().toLowerCase()) }
                : null,
          }
        : null,
    erc8004AgentId: /^\d+$/.test(env.ERC8004_AGENT_ID?.trim() ?? '') ? Number(env.ERC8004_AGENT_ID!.trim()) : null,
    x402Sell: x402SellSettings(env),
    telegraphMiner: {
      enabled: !['0', 'false', 'no', 'off'].includes((env.TELEGRAPH_MINER ?? '').trim().toLowerCase()),
      apiKey: env.TELEGRAPH_MINER_API_KEY?.trim() || null,
      restUrl: env.TELEGRAPH_MINER_STRIKE_REST?.trim() || HOSTS.mainnet.rest,
    },
    liquidityMiner: {
      enabled: !['0', 'false', 'no', 'off'].includes((env.TELEGRAPH_LIQUIDITY_MINER ?? '').trim().toLowerCase()),
      // Its own key once Telegraph installs one for this registration; until then the price miner's key.
      apiKey: env.TELEGRAPH_LIQUIDITY_MINER_API_KEY?.trim() || env.TELEGRAPH_MINER_API_KEY?.trim() || null,
    },
    asxMiner: {
      enabled: !['0', 'false', 'no', 'off'].includes((env.TELEGRAPH_ASX_MINER ?? '').trim().toLowerCase()),
      // Its own key once Telegraph installs one for this registration; until then the price miner's key.
      apiKey: env.TELEGRAPH_ASX_MINER_API_KEY?.trim() || env.TELEGRAPH_MINER_API_KEY?.trim() || null,
    },
  };
}
