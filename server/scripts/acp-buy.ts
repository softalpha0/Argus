/**
 * Buys one Argus pre-trade risk check on Virtuals ACP from a second (buyer) agent, end to end: creates the job by
 * offering name, funds it when Argus quotes, then evaluates the deliverable against Telegraph's own record before
 * releasing payment (use case #53): it completes the job only if every receipt and number checks out, and rejects it otherwise.
 * Needs ACP_BUYER_WALLET_ADDRESS, ACP_BUYER_WALLET_ID, ACP_BUYER_SIGNER_KEY (the buyer agent, with a little USDC) and
 * ACP_WALLET_ADDRESS (Argus, the seller).
 *   --subscribe  buy with the offering's subscription package: the first job activates it, later ones are covered.
 *   --solana     buy on Solana ACP (mainnet) from the buyer agent's Solana wallet (ACP_BUYER_SOLANA_WALLET_ADDRESS,
 *                ACP_BUYER_SOLANA_WALLET_ID) from Argus's Solana wallet (ACP_SOLANA_WALLET_ADDRESS). The wallet pays its
 *                own small SOL fees unless ACP_SOLANA_SPONSORED=true.
 *   --evaluator kiosk|0x...  let another agent evaluate the job (Base only). "kiosk" is Kiosk's agent
 *                (github.com/nftkingiii/kiosk), which checks each receipt and signal against Telegraph's record and
 *                completes or rejects the job itself; this script still prints its own check, for comparison.
 *   --mismatch   ask Argus for an evaluator test: the delivery carries one deliberately wrong price (raised 1%, and
 *                labelled in "evaluatorTest"), so the evaluator should reject it. Use it to show a rejection.
 * Usage: npm run acp:buy -w server [-- ETH-USD buy 0.5] [-- --subscribe] [-- --solana] [-- --evaluator kiosk]
 */
import { AcpAgent, AssetToken, PrivyAlchemyEvmProviderAdapter, PrivySolanaProviderAdapter } from '@virtuals-protocol/acp-node-v2';
import { base } from '@account-kit/infra';
import { ACP_OFFERING, ACP_SOLANA_CHAIN } from '../src/acp/seller.js';
import { evaluateDelivery } from '../src/telegraph/evaluate.js';
import { KIOSK_AGENT } from '../src/telegraph/kiosk.js';

const NODE = process.env.TELEGRAPH_NODE_URL?.trim() || 'https://devnode.telegraphprotocol.com';

const need = (k: string) => {
  const v = process.env[k]?.trim();
  if (!v) {
    console.error(`Set ${k} in .env`);
    process.exit(1);
  }
  return v;
};
const args = process.argv.slice(2);
const evIdx = args.indexOf('--evaluator');
const evArg = evIdx >= 0 ? args[evIdx + 1] : undefined;
const outsideEvaluator = evArg === undefined ? null : evArg.toLowerCase() === 'kiosk' ? KIOSK_AGENT : /^0x[0-9a-fA-F]{40}$/.test(evArg) ? evArg : null;
if (evIdx >= 0 && !outsideEvaluator) {
  console.error('--evaluator takes "kiosk" or a 0x agent address');
  process.exit(1);
}
const [symbol = 'ETH-USD', side = 'buy', size = '0.05'] = args.filter((a, i) => !a.startsWith('-') && i !== evIdx + 1);
const solana = args.includes('--solana');
const subscribe = args.includes('--subscribe');
const mismatch = args.includes('--mismatch');
if (solana && outsideEvaluator) {
  console.error('--evaluator is Base-only for now (Kiosk is a Base agent).');
  process.exit(1);
}
const chainId = solana ? ACP_SOLANA_CHAIN : base.id;
const seller = solana ? need('ACP_SOLANA_WALLET_ADDRESS') : need('ACP_WALLET_ADDRESS');
const buyer = await AcpAgent.create(
  solana
    ? { solanaProvider: await PrivySolanaProviderAdapter.create({ walletAddress: need('ACP_BUYER_SOLANA_WALLET_ADDRESS'), walletId: need('ACP_BUYER_SOLANA_WALLET_ID'), signerPrivateKey: need('ACP_BUYER_SIGNER_KEY'), chainIds: [ACP_SOLANA_CHAIN], sponsored: ['1', 'true', 'yes'].includes((process.env.ACP_SOLANA_SPONSORED ?? '').trim().toLowerCase()) } as never) }
    : {
        evmProvider: await PrivyAlchemyEvmProviderAdapter.create({
          walletAddress: need('ACP_BUYER_WALLET_ADDRESS') as `0x${string}`,
          walletId: need('ACP_BUYER_WALLET_ID'),
          signerPrivateKey: need('ACP_BUYER_SIGNER_KEY'),
          chains: [base],
        }),
      },
);
const me = await buyer.getAddress(solana ? 'solana' : 'evm');
// The subscription package Argus offers on this offering (looked up on the registry).
let packageId: number | undefined;
if (subscribe) {
  const argus = await buyer.getAgentByWalletAddress(seller);
  const offering = argus?.offerings.find((o) => o.name === ACP_OFFERING);
  const pkg = offering?.subscriptions?.[0] ?? argus?.subscriptions?.[0];
  if (!pkg) {
    console.error(`Argus has no subscription package on "${ACP_OFFERING}" yet. Add one on app.virtuals.io (offering → subscription tiers).`);
    process.exit(1);
  }
  packageId = pkg.packageId;
  console.log(`Using subscription "${pkg.name}" (package ${pkg.packageId}): $${pkg.price} for ${Math.round(pkg.duration / 86400)} day(s)`);
}
// Long enough to approve the wallet's policy prompts in the browser (Virtuals asks when a step is outside the
// signer's "Virtuals-only" policy; the SDK carries on as soon as you approve).
const timeout = setTimeout(() => {
  console.error('No answer within 15 minutes. If an approval link was printed above, open it, approve, and run again.');
  process.exit(1);
}, (outsideEvaluator ? 60 : 15) * 60_000);
console.log('If Virtuals prints "Manual approval required", open the link, check it is this buyer wallet and a cent of USDC, and approve. The job continues by itself.\n');

// With an outside evaluator the decision can arrive before this script sees the submission, so print the delivery then.
let shown = false;
async function showDelivery(session: { fetchJob(): Promise<{ deliverable?: string | null }> }) {
  if (shown) return;
  const content = (await session.fetchJob().catch(() => null))?.deliverable ?? null;
  if (content) console.log('\nDeliverable:\n', content);
}

buyer.on('entry', async (session, entry) => {
  if (entry.kind === 'message' && entry.contentType === 'text') console.log(`Argus says: ${entry.content}`);
  if (entry.kind !== 'system') return;
  switch (entry.event.type) {
    case 'budget.set':
      console.log('Argus quoted the job; funding it...');
      // With a subscription the budget can be zero (covered); fund() reads the quoted budget from the chain.
      if (subscribe) await session.fund();
      else await session.fund(AssetToken.usdc(Number(process.env.ACP_PRICE_USDC ?? '0.01'), session.chainId));
      break;
    case 'job.submitted': {
      // The deliverable arrives on the event itself; fall back to the job record if it's missing.
      let content = (entry.event as { deliverable?: string }).deliverable ?? null;
      if (!content) content = session.job?.deliverable ?? (await session.fetchJob().catch(() => null))?.deliverable ?? null;
      console.log('\nDeliverable:\n', content ?? '(not readable yet)');
      shown = !!content;
      if (!content) {
        console.log("\nCouldn't read the deliverable, so not paying and not rejecting. Check the job room on Virtuals.");
        clearTimeout(timeout);
        await buyer.stop();
        process.exit(2);
      }
      const d = { content };
      // Evaluate before paying: re-check every Telegraph receipt and recompute the numbers.
      const ev = await evaluateDelivery(NODE, d?.content ?? '');
      console.log(`\nEvaluation against Telegraph (${ev.node}):`);
      for (const c of ev.checks) console.log(`  ${c.ok === true ? 'PASS' : c.ok === false ? 'FAIL' : '----'}  ${c.name.padEnd(9)} ${c.detail}`);
      console.log(`\n${ev.decision.toUpperCase()}: ${ev.summary}`);
      if (outsideEvaluator) {
        console.log(`\nThe evaluator (${outsideEvaluator}) decides this job; waiting for it to complete or reject...`);
        break;
      }
      if (ev.decision === 'reject') await session.reject(ev.summary.slice(0, 500));
      else if (ev.decision === 'accept') await session.complete(ev.summary.slice(0, 500));
      else {
        console.log('Not releasing payment until the node answers. Re-run the evaluation later from the job room.');
        clearTimeout(timeout);
        await buyer.stop();
        process.exit(2);
      }
      break;
    }
    case 'job.rejected': {
      if (outsideEvaluator) await showDelivery(session);
      console.log(`\nJob ${session.jobId} rejected${outsideEvaluator ? ` by the evaluator (${outsideEvaluator})` : ": the delivery did not match Telegraph's record"}.`);
      const why = (entry.event as { reason?: string }).reason;
      if (why) console.log(`Reason: ${why}`);
      clearTimeout(timeout);
      await buyer.stop();
      process.exit(1);
      break;
    }
    case 'job.completed':
      // On Solana the buyer can't be its own evaluator (the program refuses it), so the job auto-completes when Argus
      // delivers: check the delivery against Telegraph now, after payment, and say so.
      if (solana) {
        const job = await session.fetchJob().catch(() => null);
        const content = job?.deliverable ?? null;
        console.log('\nDeliverable:\n', content ?? '(see the job room)');
        if (content) {
          const ev = await evaluateDelivery(NODE, content);
          console.log(`\nChecked against Telegraph after payment (Solana ACP has no self-evaluation) (${ev.node}):`);
          for (const c of ev.checks) console.log(`  ${c.ok === true ? 'PASS' : c.ok === false ? 'FAIL' : '----'}  ${c.name.padEnd(9)} ${c.detail}`);
          console.log(`\n${ev.decision.toUpperCase()}: ${ev.summary}`);
        }
      }
      if (outsideEvaluator) await showDelivery(session);
      console.log(`\nJob ${session.jobId} completed${outsideEvaluator ? ` (evaluated by ${outsideEvaluator})` : ''}.`);
      if ((entry.event as { reason?: string }).reason) console.log(`Reason: ${(entry.event as { reason?: string }).reason}`);
      clearTimeout(timeout);
      await buyer.stop();
      process.exit(0);
  }
});
await buyer.start();
// The offering's requirement field on Virtuals was saved as "masSlippageBps"; send both spellings.
const jobId = await buyer.createJobByOfferingName(chainId, ACP_OFFERING, seller, { symbol, side, size, maxSlippageBps: 10, masSlippageBps: 10, ...(mismatch ? { evaluatorTest: 'mismatch' } : {}) }, { ...(solana ? {} : { evaluatorAddress: outsideEvaluator ?? me }), ...(packageId !== undefined ? { packageId } : {}) });
console.log(`Created ACP job ${jobId} on ${solana ? 'Solana' : 'Base'}${packageId !== undefined ? ' (subscription)' : ''}: ${side} ${size} ${symbol} risk check from Argus (${seller})${outsideEvaluator ? `, evaluated by ${outsideEvaluator === KIOSK_AGENT ? 'Kiosk' : outsideEvaluator}` : ''}${mismatch ? '. Evaluator test: one price is wrong on purpose, so expect a rejection' : ''}`);
