import { Decimal } from 'decimal.js';
import type { Logger } from 'pino';
import type { ExecutionManager, RiskCheckResult } from '../engine/ExecutionManager.js';
import type { TelegraphAnswer } from '../telegraph/Telegraph.js';

/** The offering name buyers use with createJobByOfferingName. */
export const ACP_OFFERING = 'pre_trade_risk_check';

export interface AcpSettings {
  walletAddress: string;
  walletId: string;
  signerPrivateKey: string;
  builderCode: string | null;
  /** Price of one risk check, in USDC (Virtuals ACP pays in USDC on Base). */
  priceUsdc: number;
  testnet: boolean;
  /** Also sell on Solana ACP (mainnet, chain 501) from Argus's Privy Solana wallet; the same signer key signs both. */
  /** Gas: `sponsored` uses Virtuals' fee payer; false (default) has the wallet pay its own small SOL fees. */
  solana: { walletAddress: string; walletId: string; sponsored: boolean } | null;
}

/** ACP's id for Solana mainnet. */
export const ACP_SOLANA_CHAIN = 501;

export interface SubscriptionPackage {
  packageId: number;
  name: string;
  price: number;
  /** Seconds. */
  duration: number;
}

/**
 * What to charge for a job. Without a package: the offering price. With a package: the first job pays the offering
 * plus the subscription fee and activates it; while it is active, jobs from that buyer cost nothing.
 */
export function quote(offeringPrice: number, pkg: SubscriptionPackage | null, active: boolean): number {
  if (!pkg) return offeringPrice;
  return active ? 0 : Number((offeringPrice + pkg.price).toFixed(6));
}

export interface RiskRequirement {
  symbol?: string;
  side: 'buy' | 'sell';
  size: string;
  maxSlippageBps: number;
  /** Buyer-requested evaluator test: the delivery carries one deliberately wrong price, labelled as such (see deliverable). */
  evaluatorTest?: 'mismatch';
}

/** Reads the buyer's requirement message; returns an error message when it can't be served. */
export function parseRequirement(content: string): RiskRequirement | { error: string } {
  let r: Record<string, unknown>;
  try {
    r = JSON.parse(content) as Record<string, unknown>;
  } catch {
    return { error: 'The requirement must be JSON: {"symbol":"ETH-USD","side":"buy","size":"0.5","maxSlippageBps":10}' };
  }
  const side = typeof r.side === 'string' ? r.side.toLowerCase() : '';
  if (side !== 'buy' && side !== 'sell') return { error: 'side must be "buy" or "sell"' };
  const size = String(r.size ?? '');
  if (!/^\d+(\.\d+)?$/.test(size) || Number(size) <= 0) return { error: 'size must be a positive number, e.g. "0.5"' };
  // The offering on Virtuals spells the field "masSlippageBps"; accept either.
  const rawSlip = r.maxSlippageBps ?? r.masSlippageBps;
  const slip = rawSlip === undefined ? 10 : Number(rawSlip);
  if (!Number.isFinite(slip) || slip < 1 || slip > 500) return { error: 'maxSlippageBps must be from 1 to 500' };
  const symbol = typeof r.symbol === 'string' && r.symbol.trim() ? r.symbol.trim().toUpperCase() : undefined;
  const base: RiskRequirement = { symbol: symbol && !symbol.endsWith('-USD') ? `${symbol}-USD` : symbol, side, size, maxSlippageBps: slip };
  return r.evaluatorTest === 'mismatch' ? { ...base, evaluatorTest: 'mismatch' } : base;
}

/** Whether a job's provider is Argus (its Base wallet, or its Solana wallet when selling there). */
export function isProvider(providerAddress: string | undefined, s: Pick<AcpSettings, 'walletAddress' | 'solana'>): boolean {
  if (!providerAddress) return false;
  return providerAddress.toLowerCase() === s.walletAddress.toLowerCase() || (s.solana !== null && providerAddress === s.solana.walletAddress);
}

/**
 * The deliverable sent back to the buyer: the verdict, the numbers, and where every paid answer can be verified.
 * With `mismatch` (only when the buyer asks for an evaluator test), the first miner's price is raised 1% from what
 * Telegraph recorded and the delivery says so in `evaluatorTest`, so an evaluator that checks prices against Telegraph
 * should reject it. Everything else stays real.
 */
/** A liquidity miner's answer as Telegraph recorded it (`liquidity_usd` in the response), so an evaluator can compare it. */
function liquidityOf(a: TelegraphAnswer): string | null {
  const v = (a.result as { liquidity_usd?: unknown } | null)?.liquidity_usd;
  return typeof v === 'number' && Number.isFinite(v) ? String(v) : typeof v === 'string' && v.trim() !== '' ? v : null;
}

export function deliverable(r: RiskCheckResult, publicUrl: string, opts: { mismatch?: boolean } = {}): string {
  const t = r.telegraph;
  const m = r.liquidity.market;
  // Each paid answer names its intent, miner id (registration id), receipt and signal, so any evaluator can match it
  // against Telegraph's public record (/engine/v1/signal/<signal>) without trusting Argus.
  const paid = (a: TelegraphAnswer) => ({ minerId: a.minerId ?? a.requestedMinerId, receipt: a.receiptHash, signal: a.signalHash });
  const priceBlock = t
    ? { intent: t.intent, params: t.params, telegraphConsensus: t.consensusPrice, strike: t.venueMid, gapBps: t.deviationBps, limitBps: t.maxDeviationBps, miners: t.answers.filter((a) => a.ok).map((a) => ({ miner: a.minerName ?? a.minerId, price: a.price, ...paid(a) })) }
    : null;
  const out: Record<string, unknown> = {
    schema: 'argus/1',
    service: 'Argus pre-trade risk check',
    id: r.id,
    checkedAt: new Date(r.checkedAt).toISOString(),
    market: `${r.symbol} on Strike Finance`,
    request: { side: r.side, size: r.size, maxSlippageBps: r.maxSlippageBps },
    verdict: r.verdict,
    reasons: r.reasons,
    price: priceBlock,
    liquidity: {
      action: r.liquidity.action,
      strikeDepthUsd10bps: r.liquidity.strike.depthUsd10bps,
      slippageBps: r.liquidity.strike.slippageBps,
      market: m ? { intent: m.intent, params: m.params, liquidityUsd: m.liquidityUsd, miners: m.answers.filter((a) => a.ok).map((a) => ({ miner: a.minerName ?? a.minerId, liquidityUsd: liquidityOf(a), ...paid(a) })) } : null,
    },
    venue: r.venue
      ? { intent: r.venue.intent, params: r.venue.params, status: r.venue.status, reason: r.venue.reason, checkedBy: r.venue.partner, via: r.venue.via, miners: r.venue.answer?.ok ? [{ miner: r.venue.answer.minerName ?? r.venue.partner, ...paid(r.venue.answer) }] : [], uptime: r.venue.uptime?.answer?.ok ? { intent: r.venue.uptime.intent, params: r.venue.uptime.params, uptimePct: r.venue.uptime.uptimePct, targetPct: r.venue.uptime.targetPct, miners: [{ miner: r.venue.uptime.answer.minerName ?? r.venue.partner, ...paid(r.venue.uptime.answer) }] } : null }
      : null,
    proof: `${publicUrl}/#/telegraph`,
  };
  const first = priceBlock?.miners[0];
  if (opts.mismatch && first?.price) {
    const recorded = first.price;
    first.price = (Number(recorded) * 1.01).toFixed(2);
    out.evaluatorTest = {
      kind: 'mismatch',
      note: `On purpose, at the buyer's request: price.miners[0].price was raised 1% from what Telegraph recorded (${recorded}) to ${first.price}, to test the evaluator. Everything else is real. An evaluator that checks prices against Telegraph should reject this delivery.`,
    };
  }
  return JSON.stringify(out);
}

/**
 * Argus as a seller on Virtuals ACP: a buyer agent commissions a pre-trade risk check, Argus quotes the price, and once
 * the job is funded it buys the Telegraph checks and submits the result with its receipts.
 */
export async function startAcpSeller(s: AcpSettings, manager: ExecutionManager, publicUrl: string, logger: Logger): Promise<{ stop: () => Promise<void> }> {
  const acp = await import('@virtuals-protocol/acp-node-v2');
  const infra = await import('@account-kit/infra');
  const chain = s.testnet ? infra.baseSepolia : infra.base;
  const constants = acp as unknown as { ACP_TESTNET_SERVER_URL?: string; TESTNET_PRIVY_APP_ID?: string };
  const solanaProvider = s.solana
    ? await acp.PrivySolanaProviderAdapter.create({ walletAddress: s.solana.walletAddress, walletId: s.solana.walletId, signerPrivateKey: s.signerPrivateKey, chainIds: [ACP_SOLANA_CHAIN], sponsored: s.solana.sponsored } as never)
    : undefined;
  const seller = await acp.AcpAgent.create({
    ...(solanaProvider ? { solanaProvider } : {}),
    evmProvider: await acp.PrivyAlchemyEvmProviderAdapter.create({
      walletAddress: s.walletAddress as `0x${string}`,
      walletId: s.walletId,
      signerPrivateKey: s.signerPrivateKey,
      chains: [chain],
      ...(s.builderCode ? { builderCode: s.builderCode } : {}),
      ...(s.testnet ? { serverUrl: constants.ACP_TESTNET_SERVER_URL ?? 'https://api-dev.acp.virtuals.io', privyAppId: constants.TESTNET_PRIVY_APP_ID ?? 'clsakj3e205soyepnl23x2itv' } : {}),
    } as never),
  });
  const pending = new Map<string, RiskRequirement>();
  // What each job was actually quoted (0 when an active subscription covers it).
  const quoted = new Map<string, number>();
  // The offering price and subscription packages, as registered on Virtuals (re-read when a package is unknown).
  let offeringPrice = s.priceUsdc;
  const packages = new Map<number, SubscriptionPackage>();
  const loadRegistry = async () => {
    try {
      const me = await seller.getMe();
      const o = me.offerings.find((x) => x.name === ACP_OFFERING);
      if (o && Number.isFinite(o.priceValue)) offeringPrice = o.priceValue;
      for (const p of [...(me.subscriptions ?? []), ...(o?.subscriptions ?? [])]) packages.set(p.packageId, p);
    } catch (err) {
      logger.warn({ err: (err as Error).message }, 'acp: could not read the offering from the registry');
    }
  };
  await loadRegistry();

  // The same wallet can also be a client (Argus hiring Kiosk, say): only act on jobs where Argus is the provider.
  const role = new Map<string, boolean>();
  const selling = async (session: { jobId: string; job?: { providerAddress?: string } | null; fetchJob: () => Promise<{ providerAddress?: string }> }) => {
    let mine = role.get(session.jobId);
    if (mine === undefined) {
      mine = isProvider((session.job ?? (await session.fetchJob())).providerAddress, s);
      role.set(session.jobId, mine);
    }
    return mine;
  };

  seller.on('entry', async (session, entry) => {
    // Decide the role first, outside the handler below, so a failed lookup never posts into another agent's job room.
    try {
      if (!(await selling(session as never))) return;
    } catch (err) {
      logger.warn({ job: session.jobId, err: (err as Error).message }, 'acp: could not read the job to check who provides it');
      return;
    }
    try {
      if (entry.kind === 'message' && entry.contentType === 'requirement' && session.status === 'open') {
        const req = parseRequirement(entry.content);
        if ('error' in req) {
          await session.sendMessage(`Can't run this check: ${req.error}`, 'text');
          return;
        }
        pending.set(session.jobId, req);
        const packageId = (entry as { packageId?: number }).packageId;
        if (packageId !== undefined) {
          if (!packages.has(packageId)) await loadRegistry();
          const pkg = packages.get(packageId);
          if (!pkg) {
            await session.sendMessage(`Subscription package ${packageId} is not offered by Argus`, 'text');
            return;
          }
          const job = await session.fetchJob();
          const active = await seller.isSubscriptionActive(session.chainId, job.clientAddress, job.providerAddress, pkg.packageId);
          const amount = quote(offeringPrice, pkg, active);
          await session.setBudgetWithSubscription(acp.AssetToken.usdc(amount, session.chainId), BigInt(pkg.duration), BigInt(pkg.packageId));
          quoted.set(session.jobId, amount);
          logger.info({ job: session.jobId, chain: session.chainId, req, package: pkg.name, active, amount }, active ? 'acp: risk check covered by an active subscription' : 'acp: quoted a risk check with a subscription');
        } else {
          await session.setBudget(acp.AssetToken.usdc(offeringPrice, session.chainId));
          quoted.set(session.jobId, offeringPrice);
          logger.info({ job: session.jobId, chain: session.chainId, req }, 'acp: quoted a risk check');
        }
      }
      if (entry.kind === 'system' && entry.event.type === 'job.funded') {
        const req = pending.get(session.jobId);
        if (!req) {
          await session.sendMessage('No requirement found for this job', 'text');
          return;
        }
        const r = await manager.riskCheck({ symbol: req.symbol, side: req.side, size: new Decimal(req.size), maxSlippageBps: req.maxSlippageBps });
        await session.submit(deliverable(r, publicUrl, { mismatch: req.evaluatorTest === 'mismatch' }));
        pending.delete(session.jobId);
        logger.info({ job: session.jobId, verdict: r.verdict, evaluatorTest: req.evaluatorTest ?? null, cost: r.fulfilmentCostUsd, charged: quoted.get(session.jobId) ?? offeringPrice }, 'acp: delivered a risk check');
        quoted.delete(session.jobId);
      }
      if (entry.kind === 'system' && entry.event.type === 'job.completed') logger.info({ job: session.jobId }, 'acp: job completed');
    } catch (err) {
      logger.warn({ job: session.jobId, err: (err as Error).message }, 'acp: job step failed');
      await session.sendMessage(`Argus couldn't complete this step: ${(err as Error).message}`, 'text').catch(() => undefined);
    }
  });

  await seller.start(() => logger.info({ wallet: s.walletAddress, solanaWallet: s.solana?.walletAddress ?? null, offering: ACP_OFFERING, priceUsdc: offeringPrice, packages: [...packages.values()].map((p) => `${p.name} $${p.price}/${Math.round(p.duration / 86400)}d`), testnet: s.testnet }, 'acp: seller listening for jobs'));
  return { stop: () => seller.stop() };
}
