import { FileDocStore } from '../src/db/DocStore.js';
import { UniswapJobs, type JobVenue } from '../src/uniswap/jobs.js';

export const TOKENS = {
  USDC: { address: '0x036CbD53842c5426634e7929541eC2318f3dCF7e', symbol: 'USDC', decimals: 6 },
  WETH: { address: '0x4200000000000000000000000000000000000006', symbol: 'WETH', decimals: 18 },
};

/** Fake venue: 1 USDC = 0.0004 WETH, 1 WETH = 2500 USDC. Optional gate to hold a slice. */
export function fakeVenueFactory(opts: { gate?: Promise<void> } = {}) {
  let n = 0;
  return (tokenIn: { symbol: string }): JobVenue => ({
    txs: [],
    async approveV3For() {
      this.txs.push({ label: 'approve SwapRouter02', hash: `0x${'a'.repeat(64)}` });
    },
    async quote(amountIn) {
      const out = tokenIn.symbol === 'USDC' ? amountIn * 400_000_000n : (amountIn * 2500n) / 10n ** 12n;
      return { amountIn, amountOut: out, source: 'uniswap-v3' };
    },
    async execute(q) {
      if (opts.gate) await opts.gate;
      n++;
      const hash = `0x${n.toString(16).padStart(64, '0')}` as const;
      this.txs.push({ label: 'swap (Uniswap v3)', hash });
      return { txHash: hash, amountIn: q.amountIn, amountOut: q.amountOut };
    },
  });
}

export function makeJobs(opts: { gate?: Promise<void>; dir?: string; now?: () => number; dailyUsd?: number } = {}) {
  return new UniswapJobs({
    tokens: TOKENS,
    makeVenue: fakeVenueFactory(opts),
    wallet: '0xf76BA6280aAda755b3Be5e3d50ff8FE6e17E3BF5',
    chainId: 84532,
    network: 'base-sepolia',
    explorer: 'https://sepolia.basescan.org',
    feeBps: 2,
    maxOrderUsd: 10,
    sleep: async () => {},
    now: opts.now,
    dailyUsd: opts.dailyUsd,
    db: opts.dir ? new FileDocStore(opts.dir) : undefined,
  });
}

