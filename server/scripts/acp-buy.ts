/**
 * Buys one Argus pre-trade risk check on Virtuals ACP from a second (buyer) agent, end to end: creates the job by
 * offering name, funds it when Argus quotes, prints the deliverable and completes the job.
 * Needs ACP_BUYER_WALLET_ADDRESS, ACP_BUYER_WALLET_ID, ACP_BUYER_SIGNER_KEY (the buyer agent, with a little USDC) and
 * ACP_WALLET_ADDRESS (Argus, the seller).
 * Usage: npm run acp:buy -w server [-- ETH-USD buy 0.5]
 */
import { AcpAgent, AssetToken, PrivyAlchemyEvmProviderAdapter } from '@virtuals-protocol/acp-node-v2';
import { base } from '@account-kit/infra';
import { ACP_OFFERING } from '../src/acp/seller.js';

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
const timeout = setTimeout(() => {
  console.error('No answer within 5 minutes.');
  process.exit(1);
}, 5 * 60_000);

buyer.on('entry', async (session, entry) => {
  if (entry.kind === 'message' && entry.contentType === 'text') console.log(`Argus says: ${entry.content}`);
  if (entry.kind !== 'system') return;
  switch (entry.event.type) {
    case 'budget.set':
      console.log('Argus quoted the job; funding it...');
      await session.fund(AssetToken.usdc(Number(process.env.ACP_PRICE_USDC ?? '0.01'), session.chainId));
      break;
    case 'job.submitted': {
      const d = [...((session as unknown as { entries?: { kind: string; contentType?: string; content?: string }[] }).entries ?? [])].reverse().find((e) => e.contentType === 'deliverable');
      console.log('\nDeliverable:\n', d?.content ?? '(see the job room)');
      await session.complete('Received the risk check');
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
const jobId = await buyer.createJobByOfferingName(base.id, ACP_OFFERING, seller, { symbol, side, size, maxSlippageBps: 10 }, { evaluatorAddress: me });
console.log(`Created ACP job ${jobId}: ${side} ${size} ${symbol} risk check from Argus (${seller})`);
