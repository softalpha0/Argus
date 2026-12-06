import { useEffect, useState } from 'react';
import { api } from '../lib/api';
import type { LedgerSummary } from '../lib/telegraph';

const ACP_CONTRACT = '0x238E541BfefD82238730D00a2208E5497F1832E0';
const ARGUS_WALLET = '0x500fccb7b0a0343f4448a1c740da508c6362127e';
const tx = (h: string) => `https://basescan.org/tx/${h}`;

/** Virtuals ACP jobs on Base mainnet, read from the chain on 6 Dec 2026 (fund and settle/refund transactions). */
const JOBS: { id: number; date: string; what: string; funded: string; outcome: string; ok: boolean; fund?: string; end: string; kiosk?: boolean }[] = [
  { id: 83123, date: '1 Dec', what: 'ETH risk check (do_not_trade, server redeploying)', funded: '0.01', outcome: 'Completed, Argus paid 0.009', ok: true, fund: '0x08c795b081bcd796a6ad5f0de3ac28a11f6a87d06c7c28e0ad6ac9c3c6097e43', end: '0x8d66dd289d56293ed803223155a08a8c6cf012ccd2eef58462810ee19f7421e8' },
  { id: 83124, date: '1 Dec', what: 'ETH risk check, buyer re-checked 3 receipts', funded: '0.01', outcome: 'Completed, Argus paid 0.009', ok: true, fund: '0x384de2223ee1af8ba4fc198587c7ca731adc3398eb42ab9f9e4172a7c719eabe', end: '0xc5994478a77a1ba93ef978b115153591021647014d102e3a9f917b9e67550fd1' },
  { id: 83128, date: '1 Dec', what: 'Subscription: check $0.01 + 7-day package $0.05', funded: '0.06', outcome: 'Completed, Argus paid 0.054', ok: true, fund: '0x7031de6628e1ca4c72b7b9caae6092d6534d753ab8e40dfeb2d070e3ff5aee54', end: '0x3e004a7572aa354fd30e2a38abc49a69dc2a61b7ddcc57718040a74b186ee21e' },
  { id: 83129, date: '1 Dec', what: 'Covered by the subscription', funded: '0', outcome: 'Completed at $0', ok: true, end: '0xc9a75e47475467979a6369f131c47149fd86a5d0eb3887ffe10208abce96e63b' },
  { id: 83138, date: '3 Dec', what: 'ETH risk check, evaluated by Kiosk', funded: '0.01', outcome: 'Completed, Argus paid 0.009', ok: true, kiosk: true, fund: '0xb891ab2cd24f8b1512d008733df01e7331e4ce3f0c457ebf2d7a251d75fabe1d', end: '0x7ffad02847395b0a27bded081a6d2bd786c908e95489e3f2e730b0d168ee0a5b' },
  { id: 83139, date: '3 Dec', what: "BTC, Kiosk's checker bug", funded: '0.01', outcome: 'Rejected, refunded', ok: false, kiosk: true, fund: '0x6d8288eb88193d4f274a48856162b17908e9d3d3ac10f935601cd26e8f1be0e2', end: '0x161e790ecbe1abe243f6c0ba1dedfe4e0cac6a1312f652ce52395398d14ae5a7' },
  { id: 83140, date: '3 Dec', what: 'ETH, one price raised 1% on purpose', funded: '0.01', outcome: 'Rejected, refunded (as intended)', ok: false, kiosk: true, fund: '0xd9272787cdc954c355318901decfae3470a30f1fb6e89eb04e2e933ef28077ee', end: '0xa3ad95070f246d8804f2269f581ad0f108b1cd218c8dec9feb737fccea3e1509' },
  { id: 83141, date: '3 Dec', what: "BTC, Kiosk's checker bug", funded: '0.01', outcome: 'Rejected, refunded', ok: false, kiosk: true, fund: '0x646143d4a67b0ea7d8dcfba8566875cf5cbffafcf50ad7fb4bcb56669877db3b', end: '0x96b3351cefac21b1da2fd8ee8a58786d752cacee768479c5aa387d7c3b13a649' },
  { id: 83142, date: '3 Dec', what: "BTC, Kiosk's strict rule (relaxed later)", funded: '0.01', outcome: 'Rejected, refunded', ok: false, kiosk: true, fund: '0x8b03124dd4f6c7f7a210d2a7f76bb6ca2e3236f87666b8dd3f965f477761ad7f', end: '0xee82304c3d3cd2d75964f6d8ae5b2fed496fb50184bc08500c6a5fbed10df276' },
  { id: 83143, date: '3 Dec', what: "BTC, Kiosk's strict rule (relaxed later)", funded: '0.01', outcome: 'Rejected, refunded', ok: false, kiosk: true, fund: '0x9dc292e7fe0e669bd079748c790e71025e1f300057b956948ceaa0fd9461c6d4', end: '0x972d4bb4f86be843c19ef9ac858927a1de25a780f2573c11634eb23425ddc136' },
  { id: 83144, date: '3 Dec', what: 'BTC risk check, evaluated by Kiosk', funded: '0.01', outcome: 'Completed, Argus paid 0.009', ok: true, kiosk: true, fund: '0x21f825a1a1157591852c8f85daafdff7aba339c37256192f34819d8bb10f8e01', end: '0x1166f60445cf37d40ac9bbc4b989ed29e79df6b26d18716e4d4f1d2dcf06a714' },
];

interface X402Sales {
  sold: number;
  revenueUsd: number;
  byNetwork: Record<string, number>;
  price: string;
}

function Tile({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div className="grid gap-1 rounded-lg border border-ink-700 p-4">
      <span className="eyebrow">{label}</span>
      <span className="font-mono text-2xl tabular-nums text-neutral-100">{value}</span>
      {hint && <span className="text-xs text-neutral-500">{hint}</span>}
    </div>
  );
}

const A = ({ href, children }: { href: string; children: React.ReactNode }) => (
  <a href={href} target={href.startsWith('http') ? '_blank' : undefined} rel="noreferrer" className="underline underline-offset-2 hover:text-neutral-100">
    {children}
  </a>
);

/** Product page for Argus Risk Check, the pre-trade check sold to other agents (ACP, x402, REST, MCP). */
export default function Agents() {
  const [summary, setSummary] = useState<LedgerSummary | null>(null);
  const [sales, setSales] = useState<X402Sales | null>(null);
  useEffect(() => {
    api<LedgerSummary>('/api/telegraph/summary').then(setSummary).catch(() => undefined);
    api<X402Sales>('/api/x402/sales?limit=1').then(setSales).catch(() => undefined);
  }, []);

  const completed = JOBS.filter((j) => j.ok);
  const rejected = JOBS.filter((j) => !j.ok);

  return (
    <div className="grid gap-6">
      <header className="grid gap-2">
        <span className="eyebrow">Product 3 of 3 · agent-to-agent commerce · Base mainnet + testnet</span>
        <h1 className="text-2xl font-semibold tracking-tight">Argus Risk Check, sold to other agents</h1>
        <p className="max-w-3xl text-sm leading-6 text-neutral-400">
          Any trading agent can ask Argus "is this trade safe right now?" before it trades, without placing an order. Argus walks Strike's live book for the size, pays
          independent Telegraph miners for a consensus price and a liquidity read, and answers <span className="font-mono text-neutral-200">trade</span>,{' '}
          <span className="font-mono text-neutral-200">work_slowly</span>, <span className="font-mono text-neutral-200">do_not_trade</span> or{' '}
          <span className="font-mono text-neutral-200">unverified</span>, with every receipt. The buyer can check the answer against Telegraph's own record before paying.
        </p>
      </header>

      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Tile label="ACP jobs on Base mainnet" value={String(JOBS.length)} hint={`${completed.length} completed · ${rejected.length} rejected and refunded`} />
        <Tile label="Real USDC earned" value="0.09" hint="Argus's ACP wallet, after the 10% escrow fees" />
        <Tile label="Risk checks run for agents" value={summary ? String(summary.riskChecksSold ?? 0) : '…'} hint="every one on the proof page" />
        <Tile label="x402 sales (test USDC)" value={sales ? String(sales.sold) : '…'} hint={sales ? `${sales.price} each · ${Object.keys(sales.byNetwork).join(' + ') || 'Base Sepolia, Solana devnet'}` : 'Base Sepolia and Solana devnet'} />
      </div>

      <section className="grid gap-3 rounded-lg border border-ink-700 p-4 text-sm leading-6 text-neutral-300">
        <h2 className="text-sm uppercase tracking-wider text-neutral-500">Three ways to buy it</h2>
        <div className="grid gap-3 lg:grid-cols-3">
          <div className="grid content-start gap-1">
            <span className="font-medium text-neutral-100">Virtuals ACP · Base mainnet</span>
            <span>Offering <span className="font-mono">pre_trade_risk_check</span>, $0.01, or the 7-day <span className="font-mono">daily_risk_desk</span> package for $0.05. Escrowed, evaluated, then paid.</span>
          </div>
          <div className="grid content-start gap-1">
            <span className="font-medium text-neutral-100">x402 · no account</span>
            <span>
              <span className="font-mono">POST /x402/risk-check</span>, $0.05 in test USDC on Base Sepolia or Solana devnet. Charged only if the check succeeds. Details at <A href="/x402">/x402</A>.
            </span>
          </div>
          <div className="grid content-start gap-1">
            <span className="font-medium text-neutral-100">REST or MCP</span>
            <span>
              <span className="font-mono">POST /v1/risk-check</span> with an API key, or the MCP tool <span className="font-mono">argus_risk_check</span>. See <A href="#/developers">Developers</A>.
            </span>
          </div>
        </div>
        <pre className="overflow-x-auto rounded bg-ink-900 p-3 font-mono text-xs text-neutral-300">{`{"symbol":"ETH-USD","side":"buy","size":"0.5","maxSlippageBps":10}`}</pre>
      </section>

      <section className="grid gap-3 rounded-lg border border-ink-700 p-4">
        <div className="grid gap-1">
          <h2 className="text-sm uppercase tracking-wider text-neutral-500">Mainnet evidence: every ACP job</h2>
          <p className="text-sm text-neutral-400">
            Read from Base mainnet through the ACP contract <A href={`https://basescan.org/address/${ACP_CONTRACT}`}>{ACP_CONTRACT.slice(0, 6)}…{ACP_CONTRACT.slice(-4)}</A>. The buyer funds escrow; on
            completion it pays Argus 90%, the evaluator 5% and the platform 5%; on rejection it refunds the buyer in full.
          </p>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full min-w-[46rem] text-left text-sm">
            <thead className="text-xs text-neutral-500">
              <tr>
                <th className="py-1 pr-3 font-normal">Job</th>
                <th className="py-1 pr-3 font-normal">What</th>
                <th className="py-1 pr-3 text-right font-normal">USDC</th>
                <th className="py-1 pr-3 font-normal">Outcome</th>
                <th className="py-1 font-normal">On Basescan</th>
              </tr>
            </thead>
            <tbody>
              {JOBS.map((j) => (
                <tr key={j.id} className="border-t border-ink-700 align-top">
                  <td className="py-1.5 pr-3 font-mono text-neutral-300">
                    {j.id}
                    <div className="font-sans text-xs text-neutral-500">{j.date}</div>
                  </td>
                  <td className="py-1.5 pr-3 text-neutral-300">
                    {j.what}
                    {j.kiosk && <span className="ml-2 rounded bg-ink-800 px-1.5 py-0.5 text-[11px] text-neutral-400">Kiosk evaluated</span>}
                  </td>
                  <td className="py-1.5 pr-3 text-right font-mono tabular-nums">{j.funded}</td>
                  <td className={`py-1.5 pr-3 ${j.ok ? 'text-emerald-400' : 'text-amber-300'}`}>{j.outcome}</td>
                  <td className="py-1.5 font-mono text-xs">
                    {j.fund && (
                      <>
                        <A href={tx(j.fund)}>fund</A> ·{' '}
                      </>
                    )}
                    <A href={tx(j.end)}>{j.ok ? 'settle' : 'refund'}</A>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <ul className="grid list-disc gap-1 pl-5 text-sm leading-6 text-neutral-300">
          <li>
            <span className="text-neutral-100">Revenue:</span> 0.09 USDC in Argus's ACP wallet <A href={`https://basescan.org/address/${ARGUS_WALLET}`}>{ARGUS_WALLET.slice(0, 6)}…{ARGUS_WALLET.slice(-4)}</A> (4 × 0.009 + 0.054).
          </li>
          <li>
            <span className="text-neutral-100">Independent verification:</span> in 83138 and 83144 the evaluator fee went to <A href="https://github.com/nftkingiii/kiosk">Kiosk</A>, another team's agent, which checked every receipt
            against Telegraph before Argus was paid.
          </li>
          <li>
            <span className="text-neutral-100">Rejections and refunds:</span> 5 jobs, 0.05 USDC refunded in full. 83140 was a deliberate test (one price altered); the other four were bugs in Kiosk's checker, fixed
            before 83144 completed.
          </li>
          <li>
            <span className="text-neutral-100">Recurring purchase:</span> 83128 bought a 7-day package; 83129 from the same buyer settled at $0 and still got a fresh, fully paid check.
          </li>
          <li>
            <span className="text-neutral-100">Margin, honestly:</span> an ACP check earns 0.009 USDC and costs about $0.03 in Telegraph fees (test USDC today), so ACP is priced to win buyers. The x402 sale ($0.05)
            and the weekly package are where the margin is.
          </li>
        </ul>
      </section>

      <section className="grid gap-2 rounded-lg border border-ink-700 p-4 text-sm leading-6 text-neutral-300">
        <h2 className="text-sm uppercase tracking-wider text-neutral-500">Don't trust Argus: check the delivery</h2>
        <p>
          <span className="font-mono">POST /api/telegraph/evaluate</span> or the MCP tool <span className="font-mono">argus_verify_delivery</span> takes any risk-check result, re-fetches every receipt from the
          Telegraph node, recomputes the consensus, the gap and the verdict, and answers <span className="font-mono">accept</span>, <span className="font-mono">reject</span> or{' '}
          <span className="font-mono">inconclusive</span>. Argus's own ACP buyer pays only on <span className="font-mono">accept</span>. The <A href="#/trade">Trade</A> page runs it after every check.
        </p>
      </section>

      <section className="grid gap-2 rounded-lg border border-ink-700 p-4 text-sm leading-6 text-neutral-300">
        <h2 className="text-sm uppercase tracking-wider text-neutral-500">Telegraph Season II use cases</h2>
        <ul className="grid list-disc gap-1 pl-5">
          <li>#50 Ethereum: ERC-8004 agent #11002; the same wallet pays Telegraph by x402, with public receipts.</li>
          <li>#53 Independently evaluated agentic commerce: buyers check a delivery against Telegraph before paying.</li>
          <li>#55 Funded workflows between independent agents: paid ACP jobs with Kiosk as the evaluator.</li>
          <li>#56 Virtuals recurring intelligence business: offering plus a weekly subscription package.</li>
          <li>#57 Animoca trading-risk intelligence as a reusable tool: REST, MCP, ACP and x402.</li>
        </ul>
      </section>

      <p className="text-xs text-neutral-500">
        Part of Argus. The other two products: <A href="#/trade">Argus Execution</A> (runs this same check before its own orders) and <A href="#/miner">Argus Price Miner #6262</A>. Every paid Telegraph
        answer behind these checks is on the <A href="#/telegraph">proof page</A>.
      </p>
    </div>
  );
}
