/**
 * Argus hires Kiosk (https://github.com/nftkingiii/kiosk) on Virtuals ACP for one Telegraph answer, and evaluates the
 * delivery against Telegraph's public record before paying: same intent and params, a receipt and a signal hash, the
 * same miner on the signal, and an answer grounded in the response Telegraph recorded. It completes the job (pays
 * Kiosk) only if every check passes, and rejects it with the reason otherwise.
 *
 * By default the client is Argus's own ACP agent (ACP_WALLET_ADDRESS, ACP_WALLET_ID, ACP_SIGNER_KEY), so the job shows
 * Argus buying from another builder's agent. --as-buyer uses the test buyer agent (ACP_BUYER_*) instead.
 * Usage: npm run acp:hire-kiosk -w server [-- CRYPTO_PRICE_USD '{"symbol":"ETH"}'] [-- --as-buyer]
 */
import { AcpAgent, AssetToken, PrivyAlchemyEvmProviderAdapter } from '@virtuals-protocol/acp-node-v2';
import { base } from '@account-kit/infra';
import { evaluateKioskDelivery, KIOSK_AGENT, KIOSK_OFFERING } from '../src/telegraph/kiosk.js';

const NODE = process.env.TELEGRAPH_NODE_URL?.trim() || 'https://devnode.telegraphprotocol.com';
const PRICE = 0.01; // Kiosk's offering price; never fund more than this

const need = (k: string) => {
  const v = process.env[k]?.trim();
  if (!v) {
    console.error(`Set ${k} in .env`);
    process.exit(1);
  }
  return v;
};
const args = process.argv.slice(2);
const asBuyer = args.includes('--as-buyer');
const [intent = 'CRYPTO_PRICE_USD', rawParams = '{"symbol":"ETH"}'] = args.filter((a) => !a.startsWith('--'));
let params: Record<string, unknown>;
try {
  params = JSON.parse(rawParams) as Record<string, unknown>;
} catch {
  console.error(`Params must be JSON, e.g. '{"symbol":"ETH"}' (got ${rawParams})`);
  process.exit(1);
}
const asked = { intent, params };
const p = asBuyer ? 'ACP_BUYER_' : 'ACP_';
const client = await AcpAgent.create({
  evmProvider: await PrivyAlchemyEvmProviderAdapter.create({
    walletAddress: need(`${p}WALLET_ADDRESS`) as `0x${string}`,
    walletId: need(`${p}WALLET_ID`),
    signerPrivateKey: need(`${p}SIGNER_KEY`),
    chains: [base],
  }),
});
const me = await client.getAddress('evm');
const timeout = setTimeout(() => {
  console.error('No delivery within 15 minutes. If an approval link was printed above, open it, approve, and run again; otherwise check the job room on Virtuals.');
  process.exit(1);
}, 15 * 60_000);
const stop = async (code: number) => {
  clearTimeout(timeout);
  await client.stop();
  process.exit(code);
};
console.log(`${asBuyer ? 'Test buyer' : 'Argus'} (${me}) hiring Kiosk for ${intent} ${JSON.stringify(params)}.`);
console.log('If Virtuals prints "Manual approval required", open the link, check it is this wallet and one cent of USDC, and approve.\n');

client.on('entry', async (session, entry) => {
  if (entry.kind === 'message' && entry.contentType === 'text') console.log(`Kiosk says: ${entry.content}`);
  if (entry.kind !== 'system') return;
  switch (entry.event.type) {
    case 'budget.set':
      console.log(`Kiosk quoted the job; funding $${PRICE}...`);
      await session.fund(AssetToken.usdc(PRICE, session.chainId));
      break;
    case 'job.submitted': {
      let content = (entry.event as { deliverable?: string }).deliverable ?? null;
      if (!content) content = session.job?.deliverable ?? (await session.fetchJob().catch(() => null))?.deliverable ?? null;
      console.log('\nKiosk delivered:\n', content ?? '(not readable yet)');
      if (!content) {
        console.log("\nCouldn't read the delivery, so not paying and not rejecting. Check the job room on Virtuals.");
        return stop(2);
      }
      const ev = await evaluateKioskDelivery(NODE, asked, content);
      console.log(`\nArgus's evaluation against Telegraph (${NODE}):`);
      for (const c of ev.checks) console.log(`  ${c.ok === true ? 'PASS' : c.ok === false ? 'FAIL' : '----'}  ${c.name.padEnd(9)} ${c.detail}`);
      if (ev.signalUrl) console.log(`  signal: ${ev.signalUrl}`);
      console.log(`\n${ev.decision.toUpperCase()}: ${ev.summary}`);
      if (ev.decision === 'accept') await session.complete(ev.summary.slice(0, 500));
      else if (ev.decision === 'reject') await session.reject(ev.summary.slice(0, 500));
      else {
        console.log('Not releasing payment until the node answers. Re-run the evaluation later from the job room.');
        return stop(2);
      }
      break;
    }
    case 'job.completed':
      console.log(`\nJob ${session.jobId} completed: Kiosk paid for a verified answer.`);
      return stop(0);
    case 'job.rejected':
      console.log(`\nJob ${session.jobId} rejected: the delivery did not match Telegraph's record.`);
      return stop(1);
  }
});
await client.start();
const jobId = await client.createJobByOfferingName(base.id, KIOSK_OFFERING, KIOSK_AGENT, asked, { evaluatorAddress: me });
console.log(`Created ACP job ${jobId} on Base: ${intent} from Kiosk (${KIOSK_AGENT}), evaluated by ${asBuyer ? 'the test buyer' : 'Argus'}.`);
