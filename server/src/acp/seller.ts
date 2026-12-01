import { Decimal } from 'decimal.js';
import type { Logger } from 'pino';
import type { ExecutionManager, RiskCheckResult } from '../engine/ExecutionManager.js';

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
  return { symbol: symbol && !symbol.endsWith('-USD') ? `${symbol}-USD` : symbol, side, size, maxSlippageBps: slip };
}

/** The deliverable sent back to the buyer: the verdict, the numbers, and where every paid answer can be verified. */
export function deliverable(r: RiskCheckResult, publicUrl: string): string {
  const t = r.telegraph;
  return JSON.stringify({
    service: 'Argus pre-trade risk check',
    id: r.id,
    checkedAt: new Date(r.checkedAt).toISOString(),
    market: `${r.symbol} on Strike Finance`,
    request: { side: r.side, size: r.size, maxSlippageBps: r.maxSlippageBps },
    verdict: r.verdict,
    reasons: r.reasons,
    price: t
      ? { telegraphConsensus: t.consensusPrice, strike: t.venueMid, gapBps: t.deviationBps, limitBps: t.maxDeviationBps, miners: t.answers.map((a) => ({ miner: a.minerName ?? a.minerId, price: a.price, receipt: a.receiptHash, signal: a.signalHash })) }
      : null,
    liquidity: { action: r.liquidity.action, strikeDepthUsd10bps: r.liquidity.strike.depthUsd10bps, slippageBps: r.liquidity.strike.slippageBps },
    proof: `${publicUrl}/#/telegraph`,
  });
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

  seller.on('entry', async (session, entry) => {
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
        await session.submit(deliverable(r, publicUrl));
        pending.delete(session.jobId);
        logger.info({ job: session.jobId, verdict: r.verdict, cost: r.fulfilmentCostUsd, charged: quoted.get(session.jobId) ?? offeringPrice }, 'acp: delivered a risk check');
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
