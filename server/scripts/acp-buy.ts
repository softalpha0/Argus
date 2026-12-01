/**
 * Buys one Argus pre-trade risk check on Virtuals ACP from a second (buyer) agent, end to end: creates the job by
 * offering name, funds it when Argus quotes, then evaluates the deliverable against Telegraph's own record before
 * releasing payment (use case #53): it completes the job only if every receipt and number checks out, and rejects it otherwise.
 * Needs ACP_BUYER_WALLET_ADDRESS, ACP_BUYER_WALLET_ID, ACP_BUYER_SIGNER_KEY (the buyer agent, with a little USDC) and
 * ACP_WALLET_ADDRESS (Argus, the seller).
 * Usage: npm run acp:buy -w server [-- ETH-USD buy 0.5]
 */
import { AcpAgent, AssetToken, PrivyAlchemyEvmProviderAdapter } from '@virtuals-protocol/acp-node-v2';
import { base } from '@account-kit/infra';
import { ACP_OFFERING } from '../src/acp/seller.js';
import { evaluateDelivery } from '../src/telegraph/evaluate.js';

const NODE = process.env.TELEGRAPH_NODE_URL?.trim() || 'https://devnode.telegraphprotocol.com';

const need = (k: string) => {
  const v = process.env[k]?.trim();
  if (!v) {
    console.error(`Set ${k} in .env`);
    process.exit(1);
  }
  return v;
};
const [symbol = 'ETH-USD', side = 'buy', size = '0.05'] = process.argv.slice(2).filter((a) => !a.startsWith('-'));
const seller = need('ACP_WALLET_ADDRESS');
const buyer = await AcpAgent.create({
  evmProvider: await PrivyAlchemyEvmProviderAdapter.create({
    walletAddress: need('ACP_BUYER_WALLET_ADDRESS') as `0x${string}`,
    walletId: need('ACP_BUYER_WALLET_ID'),
    signerPrivateKey: need('ACP_BUYER_SIGNER_KEY'),
    chains: [base],
  }),
});
const me = await buyer.getAddress();
// Long enough to approve the wallet's policy prompts in the browser (Virtuals asks when a step is outside the
// signer's "Virtuals-only" policy; the SDK carries on as soon as you approve).
const timeout = setTimeout(() => {
  console.error('No answer within 15 minutes. If an approval link was printed above, open it, approve, and run again.');
  process.exit(1);
}, 15 * 60_000);
console.log('If Virtuals prints "Manual approval required", open the link, check it is this buyer wallet and a cent of USDC, and approve. The job continues by itself.\n');

buyer.on('entry', async (session, entry) => {
  if (entry.kind === 'message' && entry.contentType === 'text') console.log(`Argus says: ${entry.content}`);
  if (entry.kind !== 'system') return;
  switch (entry.event.type) {
    case 'budget.set':
      console.log('Argus quoted the job; funding it...');
      await session.fund(AssetToken.usdc(Number(process.env.ACP_PRICE_USDC ?? '0.01'), session.chainId));
      break;
    case 'job.submitted': {
      // The deliverable arrives on the event itself; fall back to the job record if it's missing.
      let content = (entry.event as { deliverable?: string }).deliverable ?? null;
      if (!content) content = session.job?.deliverable ?? (await session.fetchJob().catch(() => null))?.deliverable ?? null;
      console.log('\nDeliverable:\n', content ?? '(not readable yet)');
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
      console.log(`\nJob ${session.jobId} rejected: the delivery did not match Telegraph's record.`);
      clearTimeout(timeout);
      await buyer.stop();
      process.exit(1);
      break;
    }
    case 'job.completed':
      console.log(`\nJob ${session.jobId} completed.`);
      clearTimeout(timeout);
      await buyer.stop();
      process.exit(0);
  }
});
await buyer.start();
// The offering's requirement field on Virtuals was saved as "masSlippageBps"; send both spellings.
const jobId = await buyer.createJobByOfferingName(base.id, ACP_OFFERING, seller, { symbol, side, size, maxSlippageBps: 10, masSlippageBps: 10 }, { evaluatorAddress: me });
console.log(`Created ACP job ${jobId}: ${side} ${size} ${symbol} risk check from Argus (${seller})`);
