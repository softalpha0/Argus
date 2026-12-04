// Build the Uniswap venue from .env. Returns null (venue off) when it is not configured.

import { createPublicClient, createWalletClient, erc20Abi, formatUnits, http, isAddress, parseUnits, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { baseSepolia } from 'viem/chains';
import type { DocStore } from '../db/DocStore.js';
import { UniswapApi } from './api.js';
import { UniswapJobs } from './jobs.js';
import type { TokenInfo } from './receipt.js';
import { UniswapV3 } from './v3.js';
import { UniswapVenue } from './venue.js';

export interface UniswapSetup {
  jobs: UniswapJobs;
  allowed: (owner: string) => boolean;
  wallet: Address;
  /** Live wallet balances and WETH price, for the Desk. */
  market: {
    balances(): Promise<{ USDC: number; WETH: number }>;
    wethUsd(): Promise<number>;
  };
}

export async function uniswapFromEnv(env: NodeJS.ProcessEnv, db: DocStore | undefined, log: (msg: string) => void): Promise<UniswapSetup | null> {
  const get = (k: string) => env[k]?.trim() || '';
  const rpc = get('EVM_RPC_URL');
  const usdc = get('USDC_ADDRESS');
  const weth = get('WETH_ADDRESS');
  const quoter = get('UNISWAP_V3_QUOTER');
  const router = get('UNISWAP_V3_ROUTER');
  // The wallet that signs Uniswap swaps. Falls back to the Desk wallet (one wallet for the demo).
  const pk = get('UNISWAP_WALLET_KEY') || get('DESK_PRIVATE_KEY');
  const missing = Object.entries({ EVM_RPC_URL: rpc, USDC_ADDRESS: usdc, WETH_ADDRESS: weth, UNISWAP_V3_QUOTER: quoter, UNISWAP_V3_ROUTER: router, 'DESK_PRIVATE_KEY or UNISWAP_WALLET_KEY': pk })
    .filter(([, v]) => !v)
    .map(([k]) => k);
  if (missing.length) {
    log(`Uniswap venue off (missing ${missing.join(', ')})`);
    return null;
  }
  for (const [k, v] of Object.entries({ USDC_ADDRESS: usdc, WETH_ADDRESS: weth, UNISWAP_V3_QUOTER: quoter, UNISWAP_V3_ROUTER: router })) {
    if (!isAddress(v)) throw new Error(`${k} is not a valid address`);
  }
  // Trading API path: only with the Permit2 and Universal Router addresses (copied from Uniswap's docs).
  const permit2 = get('UNISWAP_PERMIT2');
  const universalRouter = get('UNISWAP_UNIVERSAL_ROUTER');
  for (const [k, v] of Object.entries({ UNISWAP_PERMIT2: permit2, UNISWAP_UNIVERSAL_ROUTER: universalRouter })) {
    if (v && !isAddress(v)) throw new Error(`${k} is not a valid address`);
  }
  const chainId = Number(get('EVM_CHAIN_ID') || 84532);
  if (chainId !== baseSepolia.id) throw new Error('The Uniswap venue supports Base Sepolia (84532) only');

  const account = privateKeyToAccount((pk.startsWith('0x') ? pk : `0x${pk}`) as Hex);
  const publicClient = createPublicClient({ chain: baseSepolia, transport: http(rpc) });
  const wallet = createWalletClient({ account, chain: baseSepolia, transport: http(rpc) });
  const v3 = new UniswapV3(publicClient, { quoter: quoter as Address, router: router as Address, chainId });
  const apiKey = get('UNISWAP_API_KEY');
  const api = apiKey ? new UniswapApi({ apiKey, chainId, baseUrl: get('UNISWAP_API_URL') || undefined, maxRetries: 1 }) : undefined;

  const token = async (address: Address): Promise<TokenInfo> => {
    const [symbol, decimals] = await Promise.all([
      publicClient.readContract({ address, abi: erc20Abi, functionName: 'symbol' }),
      publicClient.readContract({ address, abi: erc20Abi, functionName: 'decimals' }),
    ]);
    return { address, symbol, decimals };
  };
  const [USDC, WETH] = await Promise.all([token(usdc as Address), token(weth as Address)]);

  const jobs = new UniswapJobs({
    tokens: { USDC, WETH },
    makeVenue: (tIn, tOut, maxAmount) =>
      new UniswapVenue({
        api,
        v3,
        wallet,
        receipts: publicClient,
        tokenIn: tIn.address as Address,
        tokenOut: tOut.address as Address,
        chainId,
        maxAmount,
        permit2: (permit2 || undefined) as Address | undefined,
        universalRouter: (universalRouter || undefined) as Address | undefined,
        log,
      }),
    wallet: account.address,
    chainId,
    network: 'base-sepolia',
    explorer: get('BASESCAN_URL') || 'https://sepolia.basescan.org',
    feeBps: Number(get('ARGUS_FEE_BPS') || 2),
    maxOrderUsd: Number(get('UNISWAP_MAX_ORDER_USD') || 10),
    dailyUsd: Number(get('UNISWAP_DAILY_USD') || 50),
    maxDecisionAgeSec: Number(get('MAX_DECISION_AGE_SEC') || 60),
    db,
    collection: 'uniswap-jobs',
    log,
  });
  await jobs.init();

  // Owners (wallet addresses) allowed to start Uniswap executions over /v1. "*" allows any API key.
  const owners = get('UNISWAP_API_OWNERS')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  const allowed = (owner: string) => owners.includes('*') || owners.includes(owner.toLowerCase());
  const apiOn = api && permit2 && universalRouter;
  log(`Uniswap venue on (Base Sepolia, wallet ${account.address}, ${apiOn ? 'API + v3 fallback' : api ? 'v3 only: set UNISWAP_PERMIT2 and UNISWAP_UNIVERSAL_ROUTER for the API path' : 'v3 only'})`);
  const market: UniswapSetup['market'] = {
    async balances() {
      const [u, w] = await Promise.all(
        [USDC, WETH].map((t) => publicClient.readContract({ address: t.address as Address, abi: erc20Abi, functionName: 'balanceOf', args: [account.address] })),
      );
      return { USDC: Number(formatUnits(u!, USDC.decimals)), WETH: Number(formatUnits(w!, WETH.decimals)) };
    },
    // Price from a small v3 quote (0.001 WETH -> USDC, best fee tier), scaled to 1 WETH.
    // A small size keeps the thin testnet pool's price impact out of the price.
    async wethUsd() {
      const probe = parseUnits('0.001', WETH.decimals);
      const q = await v3.bestQuote(WETH.address as Address, USDC.address as Address, probe);
      if (!q) throw new Error('no Uniswap v3 pool quotes WETH -> USDC');
      return Number(formatUnits(q.amountOut, USDC.decimals)) * 1000;
    },
  };
  return { jobs, allowed, wallet: account.address, market };
}
