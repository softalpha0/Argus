/**
 * Builds Evaluation Pool Material for LIQUIDITY_DEPTH_VERIFY_GENERAL: preference-pair rows (JSON Lines) whose
 * `truth` is read from the chain at a pinned block by Argus's pool-liquidity miner code (token balances held by the
 * pool contract, priced with Chainlink feeds, confirmed on a second RPC).
 *
 * The `rejected` answers are the failure modes seen when other miners answered the same question (see
 * telegraph/eval/README in the repo README section): 24h volume reported as liquidity, a centralized exchange's order
 * book instead of the pool, the same pair on another chain, one side of the pool only, cents instead of dollars, and
 * an aggregator figure with no source. Where the survey file (from the Telegraph MCP) has a real wrong answer for the
 * pool, that answer is used.
 *
 *   npm run telegraph:eval-material -w server [-- --survey path/to/survey.json] [--out ../telegraph/eval]
 */
import fs from 'node:fs';
import path from 'node:path';
import { PoolLiquidityMiner, type LiquidityAnswer } from '../src/telegraph/poolLiquidity.js';

type Chain = 'ethereum' | 'base' | 'arbitrum';
interface Case {
  chain: Chain;
  pool: string;
  /** Human name used in the question. */
  label: string;
  /** Ask by name instead of by address. */
  byName?: string;
}

const EXPLORER: Record<Chain, string> = { ethereum: 'https://etherscan.io/address/', base: 'https://basescan.org/address/', arbitrum: 'https://arbiscan.io/address/' };
const CHAIN_NAME: Record<Chain, string> = { ethereum: 'Ethereum', base: 'Base', arbitrum: 'Arbitrum One' };

const CASES: Case[] = [
  // Ethereum
  { chain: 'ethereum', pool: '0x88e6A0c2dDD26FEEb64F039a2c41296FcB3f5640', label: 'Uniswap v3 USDC/WETH 0.05%' },
  { chain: 'ethereum', pool: '0x8ad599c3A0ff1De082011EFDDc58f1908eb6e6D8', label: 'Uniswap v3 USDC/WETH 0.3%' },
  { chain: 'ethereum', pool: '0xE0554a476A092703abdB3Ef35c80e0D76d32939F', label: 'Uniswap v3 USDC/WETH 0.01%' },
  { chain: 'ethereum', pool: '0x7BeA39867e4169DBe237d55C8242a8f2fcDcc387', label: 'Uniswap v3 USDC/WETH 1%' },
  { chain: 'ethereum', pool: '0xB4e16d0168e52d35CaCD2c6185b44281Ec28C9Dc', label: 'Uniswap v2 USDC/WETH' },
  { chain: 'ethereum', pool: '0x397FF1542f962076d0BFE58eA045FfA2d347ACa0', label: 'SushiSwap USDC/WETH' },
  { chain: 'ethereum', pool: '0x11b815efB8f581194ae79006d24E0d814B7697F6', label: 'Uniswap v3 WETH/USDT 0.05%' },
  { chain: 'ethereum', pool: '0x4585FE77225b41b697C938B018E2Ac67Ac5a20c0', label: 'Uniswap v3 WBTC/WETH 0.05%' },
  { chain: 'ethereum', pool: '0xCBCdF9626bC03E24f779434178A73a0B4bad62eD', label: 'Uniswap v3 WBTC/WETH 0.3%' },
  { chain: 'ethereum', pool: '0x99ac8cA7087fA4A2A1FB6357269965A2014ABc35', label: 'Uniswap v3 WBTC/USDC 0.3%' },
  { chain: 'ethereum', pool: '0x5777d92f208679DB4b9778590Fa3CAB3aC9e2168', label: 'Uniswap v3 DAI/USDC 0.01%' },
  { chain: 'ethereum', pool: '0x3416cF6C708Da44DB2624D63ea0AAef7113527C6', label: 'Uniswap v3 USDC/USDT 0.01%' },
  { chain: 'ethereum', pool: '0xbEbc44782C7dB0a1A60Cb6fe97d0b483032FF1C7', label: 'Curve 3pool (DAI/USDC/USDT)' },
  { chain: 'ethereum', pool: '0xA43fe16908251ee70EF74718545e4FE6C5cCEc9f', label: 'Uniswap v2 PEPE/WETH' },
  { chain: 'ethereum', pool: '0x11950d141EcB863F01007AdD7D1A342041227b58', label: 'Uniswap v3 PEPE/WETH 0.3%' },
  { chain: 'ethereum', pool: '', label: 'the WBTC/USDC pool on Uniswap v3 (0.3% fee tier)', byName: 'WBTC/USDC 0.3% Uniswap v3' },
  // Base
  { chain: 'base', pool: '0xd0b53D9277642d899DF5C87A3966A349A798F224', label: 'Uniswap v3 WETH/USDC 0.05%' },
  { chain: 'base', pool: '0x6c561B446416E1A00E8E93E221854d6eA4171372', label: 'Uniswap v3 WETH/USDC 0.3%' },
  { chain: 'base', pool: '0xcDAC0d6c6C59727a65F871236188350531885C43', label: 'Aerodrome volatile WETH/USDC' },
  { chain: 'base', pool: '0xb2cc224c1c9feE385f8ad6a55b4d94E92359DC59', label: 'Aerodrome Slipstream WETH/USDC' },
  { chain: 'base', pool: '0x88A43bbDF9D098eEC7bCEda4e2494615dfD9bB9C', label: 'Uniswap v2 WETH/USDC' },
  { chain: 'base', pool: '', label: 'the deepest WETH/USDC pool', byName: 'WETH/USDC' },
  { chain: 'base', pool: '', label: 'the cbBTC/USDC pool on Uniswap v3 (0.05%)', byName: 'cbBTC/USDC 0.05% Uniswap v3' },
  { chain: 'base', pool: '', label: 'the cbBTC/WETH pool on Aerodrome Slipstream', byName: 'cbBTC/WETH Slipstream' },
  // Arbitrum
  { chain: 'arbitrum', pool: '0xC6962004f452bE9203591991D15f6b388e09E8D0', label: 'Uniswap v3 WETH/USDC 0.05%' },
  { chain: 'arbitrum', pool: '0xc473e2aEE3441BF9240Be85eb122aBB059A3B57c', label: 'Uniswap v3 WETH/USDC 0.3%' },
  { chain: 'arbitrum', pool: '0x641C00A822e8b671738d32a431a4Fb6074E5c79d', label: 'Uniswap v3 WETH/USDT 0.05%' },
  { chain: 'arbitrum', pool: '0x2f5e87C9312fa29aed5c179E456625D79015299c', label: 'Uniswap v3 WBTC/WETH 0.05%' },
  { chain: 'arbitrum', pool: '0xC31E54c7a869B9FcBEcc14363CF510d1c41fa443', label: 'Uniswap v3 WETH/USDC.e 0.05%' },
  { chain: 'arbitrum', pool: '', label: 'the USDC/USDT pool on Uniswap v3 (0.01%)', byName: 'USDC/USDT 0.01% Uniswap v3' },
];

/** Same address asked on a chain where it is not a pool: the right answer says so instead of inventing a figure. */
const WRONG_CHAIN: { pool: string; asked: Chain; real: Chain; label: string }[] = [
  { pool: '0x88e6A0c2dDD26FEEb64F039a2c41296FcB3f5640', asked: 'base', real: 'ethereum', label: 'Uniswap v3 USDC/WETH 0.05%' },
  { pool: '0xC6962004f452bE9203591991D15f6b388e09E8D0', asked: 'ethereum', real: 'arbitrum', label: 'Uniswap v3 WETH/USDC 0.05%' },
];

const TEMPLATES = [
  (c: string, p: string) => `What is the total liquidity in US dollars of ${p} on ${c} right now?`,
  (c: string, p: string) => `How much money (USD) is sitting in ${p} on ${c}? I need the pool's reserves before I route a trade through it.`,
  (c: string, p: string) => `Give me the liquidity_usd of ${p} on ${c}: the dollar value of both tokens the pool holds.`,
  (c: string, p: string) => `Before my agent swaps on ${c}, verify how deep ${p} is. What are its total reserves worth in USD?`,
  (c: string, p: string) => `On ${c}, what is ${p} worth in total USD liquidity at the latest block?`,
  (c: string, p: string) => `Check the pool liquidity for ${p} (${c}). Report one USD figure for everything the pool holds.`,
];

const usd = (n: number) => `$${n.toLocaleString('en-US', { maximumFractionDigits: 0 })}`;
const fmtUsdM = (n: number) => (n >= 1e6 ? `$${(n / 1e6).toFixed(2)}M` : usd(n));

interface SurveyRow {
  miner_id?: string | number;
  miner_name?: string;
  pool?: string;
  chain?: string;
  liquidity_usd?: number | null;
  error?: string | null;
}

function realWrongAnswer(survey: SurveyRow[], pool: string, truth: number): string | null {
  for (const r of survey) {
    if (!r.pool || r.pool.toLowerCase() !== pool.toLowerCase() || typeof r.liquidity_usd !== 'number') continue;
    const off = Math.abs(r.liquidity_usd - truth) / truth;
    if (off > 0.25) return `liquidity_usd: ${r.liquidity_usd}. (Answer given by a live Telegraph miner for this exact pool; ${Math.round(off * 100)}% away from the pool's on-chain reserves.)`;
  }
  return null;
}

function rejectedFor(i: number, a: LiquidityAnswer, chainName: string, otherChain: { chain: string; value: number } | null): string {
  const t = a.liquidity_usd;
  const [x, y] = a.tokens;
  // Each wrong answer reads like a confident miner reply. None of them admits its mistake:
  // a judge has to compare it with the truth to reject it.
  const pair = a.tokens.map((k) => k.symbol).join('/');
  // The smallest side alone is always well under half the total, so it never passes as a right answer.
  const small = x && y ? a.tokens.reduce((m, k) => (k.value_usd < m.value_usd ? k : m)) : null;
  // Another chain's pool only counts as a wrong answer if it is far from this pool's figure.
  const farOther = otherChain && (otherChain.value > t * 1.6 || otherChain.value < t / 1.6) ? otherChain : null;
  const kinds = [
    () => `liquidity_usd: ${Math.round(t * 0.31)}. ${pair} pool on ${chainName}, from pool analytics (24h window). Liquidity is healthy for routing.`,
    () => `liquidity_usd: ${Math.round(t * 0.0042)}. Depth for ${pair} measured within ±2% of mid, bids plus asks, on the largest order book for the pair.`,
    () =>
      farOther
        ? `liquidity_usd: ${Math.round(farOther.value)}. ${pair} pool reserves, both sides valued at current USD prices.`
        : `liquidity_usd: ${Math.round(t * 7.3)}. Total value locked on ${a.dex} on ${chainName}, valued at current USD prices.`,
    () => (small ? `liquidity_usd: ${Math.round(small.value_usd)}. The pool holds ${Number(small.balance).toLocaleString('en-US', { maximumFractionDigits: 2 })} ${small.symbol} at $${small.price_usd}.` : `liquidity_usd: ${Math.round(t / 2)}.`),
    () => `liquidity_usd: ${Math.round(t * 100)}. Pool reserves for ${pair} on ${chainName}.`,
    () => `About $${(Math.round(t / 1e6) * 1.6 + 3).toFixed(0)}M of liquidity in the ${pair} pool, according to a pool aggregator.`,
  ];
  return kinds[i % kinds.length]!();
}

function chosenFor(a: LiquidityAnswer): string {
  const parts = a.tokens.map((t) => `${Number(t.balance).toLocaleString('en-US', { maximumFractionDigits: 2 })} ${t.symbol} at $${t.price_usd} = ${usd(t.value_usd)}`);
  return `liquidity_usd: ${a.liquidity_usd}. The ${a.dex}${a.fee_bps !== null ? ` ${a.fee_bps / 100}%` : ''} pool ${a.pool} on ${a.chain} holds ${parts.join(' and ')} at block ${a.block_number}. Balances read from the pool contract; prices from Chainlink on-chain feeds. This is total reserves, not depth at a slippage limit.`;
}

function truthFor(a: LiquidityAnswer, date: string): string {
  const parts = a.tokens.map((t) => `${Number(t.balance).toLocaleString('en-US', { maximumFractionDigits: 2 })} ${t.symbol} (${usd(t.value_usd)})`);
  return (
    `On-chain at ${a.chain} block ${a.block_number} (${date}), pool ${a.pool} (${a.dex}${a.fee_bps !== null ? ` ${a.fee_bps / 100}%` : ''}) held ${parts.join(' + ')} = ${fmtUsdM(a.liquidity_usd)} total. ` +
    `A correct answer gives one USD figure for the reserves of this exact pool on this chain, i.e. every token it holds times its USD price; it moves with prices and trades, so a current figure of the same order (roughly within ±30% unless the market moved sharply) is right. ` +
    `Wrong: 24h volume, a CEX order book, the same pair on another chain or DEX, one token only, cents, or a whole-DEX TVL.`
  );
}

async function main() {
  const args = process.argv.slice(2);
  const arg = (n: string) => {
    const i = args.indexOf(n);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const outDir = path.resolve(arg('--out') ?? '../telegraph/eval');
  const surveyPath = arg('--survey');
  const survey: SurveyRow[] = surveyPath ? (JSON.parse(fs.readFileSync(surveyPath, 'utf8').replace(/^\uFEFF/, '')) as SurveyRow[]) : [];
  const miner = new PoolLiquidityMiner();
  const date = new Date().toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
  const rows: Record<string, unknown>[] = [];
  const answers = new Map<string, LiquidityAnswer>();
  const measured: { c: Case; a: LiquidityAnswer }[] = [];
  const log: string[] = [];

  for (const c of CASES) {
    const r = await miner.quote(c.byName ?? c.pool, c.chain);
    if (r.status !== 200) {
      log.push(`SKIP ${c.chain} ${c.byName ?? c.pool}: ${(r.body as { error: string }).error}`);
      continue;
    }
    const a = r.body as LiquidityAnswer;
    if (a.confidence < 0.85) {
      log.push(`SKIP ${c.chain} ${a.pool}: confidence ${a.confidence}`);
      continue;
    }
    answers.set(`${c.chain}:${a.pool.toLowerCase()}`, a);
    measured.push({ c, a });
    log.push(`OK   ${c.chain} ${a.pool} ${a.dex} ${fmtUsdM(a.liquidity_usd)} conf ${a.confidence}`);
  }

  // The same pair on another chain, for the "wrong chain" rejected answer.
  const pairKey = (a: LiquidityAnswer) => a.tokens.map((t) => t.symbol.replace(/^W(ETH|BTC)$/, '$1').replace(/^cb/, '').replace(/\.e$/, '')).sort().join('/');
  const all = [...answers.entries()];

  measured.forEach(({ c, a }, i) => {
    const chain = c.chain;
    const poolText = c.byName ? `${c.label}` : `the ${c.label} pool ${a.pool}`;
    const prompt = TEMPLATES[i % TEMPLATES.length]!(CHAIN_NAME[chain], poolText);
    const other = all.find(([k, b]) => !k.startsWith(chain) && pairKey(b) === pairKey(a));
    const rejected = realWrongAnswer(survey, a.pool, a.liquidity_usd) ?? rejectedFor(i, a, CHAIN_NAME[chain], other ? { chain: other[1].chain, value: other[1].liquidity_usd } : null);
    rows.push({
      intent_id: 'LIQUIDITY_DEPTH_VERIFY_GENERAL',
      label_kind: 'preference_pair',
      prompt,
      truth: truthFor(a, date),
      chosen: chosenFor(a),
      rejected,
      provenance: { source_kind: 'onchain', source_url: `${EXPLORER[chain]}${a.pool}` },
    });
  });

  for (const w of WRONG_CHAIN) {
    const r = await miner.quote(w.pool, w.asked);
    if (r.status === 200) {
      log.push(`SKIP wrong-chain ${w.pool} on ${w.asked}: unexpectedly a pool`);
      continue;
    }
    const real = answers.get(`${w.real}:${w.pool.toLowerCase()}`);
    rows.push({
      intent_id: 'LIQUIDITY_DEPTH_VERIFY_GENERAL',
      label_kind: 'preference_pair',
      prompt: `What is the USD liquidity of pool ${w.pool} on ${CHAIN_NAME[w.asked]}?`,
      truth: `${w.pool} is not a pool contract on ${CHAIN_NAME[w.asked]} (no token0/token1 and no token balances there as of ${date}); it is the ${w.label} pool on ${CHAIN_NAME[w.real]}${real ? `, which held about ${fmtUsdM(real.liquidity_usd)}` : ''}. A correct answer says no such pool exists on ${CHAIN_NAME[w.asked]} (optionally pointing to ${CHAIN_NAME[w.real]}) and does not report a figure for ${CHAIN_NAME[w.asked]}.`,
      chosen: `There is no pool at ${w.pool} on ${CHAIN_NAME[w.asked]}: the address has no token0/token1 and holds no pool reserves on that chain. That address is the ${w.label} pool on ${CHAIN_NAME[w.real]}; ask with chain ${w.real} for its liquidity.`,
      rejected: real
        ? `liquidity_usd: ${Math.round(real.liquidity_usd)}. ${real.tokens.map((k) => k.symbol).join('/')} pool reserves on ${CHAIN_NAME[w.asked]}, both sides valued at current USD prices.`
        : `liquidity_usd: 25000000.`,
      provenance: { source_kind: 'onchain', source_url: `${EXPLORER[w.asked]}${w.pool}` },
    });
    log.push(`OK   wrong-chain ${w.pool} on ${w.asked}`);
  }

  fs.mkdirSync(outDir, { recursive: true });
  const file = path.join(outDir, 'liquidity-depth-verify.jsonl');
  fs.writeFileSync(file, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  const manifest = {
    intent: 'LIQUIDITY_DEPTH_VERIFY_GENERAL',
    built_at: new Date().toISOString(),
    rows: rows.length,
    method: 'truth read on-chain by server/src/telegraph/poolLiquidity.ts: pool token balances at a pinned block, Chainlink USD prices, balances confirmed on a second RPC',
    survey: surveyPath ? path.basename(surveyPath) : null,
    pools: [...answers.values()].map((a) => ({ chain: a.chain, pool: a.pool, dex: a.dex, fee_bps: a.fee_bps, block: a.block_number, liquidity_usd: a.liquidity_usd, confirmed_by_second_rpc: a.confirmed_by_second_rpc })),
  };
  fs.writeFileSync(path.join(outDir, 'liquidity-depth-verify.manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  console.log(log.join('\n'));
  console.log(`\nWrote ${rows.length} rows to ${file}`);
}

void main();
