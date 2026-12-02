import { useEffect, useState } from 'react';
import { ApiError, api } from '../lib/api';
import { usd } from '../lib/format';
import { shortHash, signalUrl, type LedgerEntry, type LedgerSummary, type Verification } from '../lib/telegraph';

const KIND: Record<LedgerEntry['kind'], string> = { 'pre-trade': 'Price, before the order', liquidity: 'Liquidity plan', 'pre-cross': 'Re-check, at the deadline', 'risk-check': 'Risk check, sold to an agent', 'venue-health': 'Venue health, checked by MONEY OWED' };

const tone = (s: string) =>
  s === 'pass' || s === 'keep' ? 'text-emerald-400' : s === 'blocked' || s === 'refuse' ? 'text-rose-400' : s === 'patient' ? 'text-amber-300' : 'text-neutral-400';

function Tile({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div className="grid gap-1 rounded-lg border border-ink-700 p-4">
      <span className="eyebrow">{label}</span>
      <span className="font-mono text-2xl tabular-nums text-neutral-100">{value}</span>
      {hint && <span className="text-xs text-neutral-500">{hint}</span>}
    </div>
  );
}

function VerifyButton({ hash }: { hash: string }) {
  const [state, setState] = useState<{ busy: boolean; v: Verification | null; error: string | null }>({ busy: false, v: null, error: null });
  const run = async () => {
    setState({ busy: true, v: null, error: null });
    try {
      setState({ busy: false, v: await api<Verification>(`/api/telegraph/verify/${hash}`), error: null });
    } catch (e) {
      setState({ busy: false, v: null, error: (e as Error).message });
    }
  };
  if (state.v && !state.v.unreachable) {
    const v = state.v;
    return v.ok ? (
      <span className="text-emerald-400" title={`Found on the node, commitment ${v.verified ? 'verified' : 'not reported'}, miner and value match${v.nodeValue ? ` (${v.nodeValue})` : ''}`}>✓ matches</span>
    ) : (
      <span className="text-rose-400" title={v.error ?? ''}>✗ {v.error}</span>
    );
  }
  return (
    <button onClick={() => void run()} disabled={state.busy} className="rounded border border-ink-600 px-2 py-0.5 text-xs text-neutral-300 hover:bg-ink-800 disabled:opacity-50" title={state.error ?? 'Fetch this signal from the Telegraph node and compare it with what Argus recorded'}>
      {state.busy ? 'Checking…' : state.error || state.v?.unreachable ? 'Node slow, retry' : 'Verify'}
    </button>
  );
}

function Entry({ e, node }: { e: LedgerEntry; node: string }) {
  const [open, setOpen] = useState(false);
  const paid = e.answers.filter((a) => a.ok).length;
  return (
    <>
      <tr className="cursor-pointer border-t border-ink-700 align-top hover:bg-ink-900" onClick={() => setOpen(!open)}>
        <td className="py-2 pr-3 font-mono text-xs text-neutral-400">{new Date(e.at).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' })}</td>
        <td className="py-2 pr-3 text-sm">
          {KIND[e.kind]}
          <div className="text-xs text-neutral-500">
            {e.mode} {e.side} {e.size} {(e.symbol ?? 'BTC-USD').split('-')[0]} ·{' '}
            {e.executionId ? (
              <a href={`#/x/${e.executionId}`} onClick={(ev) => ev.stopPropagation()} className="underline underline-offset-2 hover:text-neutral-200">
                {e.executionId}
              </a>
            ) : (
              'not started'
            )}
          </div>
        </td>
        <td className="py-2 pr-3 text-right font-mono text-sm tabular-nums">
          {e.kind === 'venue-health' ? <span className="font-sans">{e.venueRef ?? '—'}</span> : e.kind === 'liquidity' ? usd(e.value, 0) : usd(e.value, 2)}
          {e.kind !== 'liquidity' && e.deviationBps && <div className="text-xs text-neutral-500">{e.deviationBps} bps vs Strike</div>}
        </td>
        <td className={`py-2 pr-3 font-mono text-xs uppercase ${tone(e.status)}`}>{e.status}</td>
        <td className="py-2 pr-3 text-sm text-neutral-300">
          {e.decision}
          {e.saved && <span className="ml-2 rounded bg-rose-500/15 px-1.5 py-0.5 text-[11px] text-rose-300">stopped</span>}
        </td>
        <td className="py-2 text-right font-mono text-xs tabular-nums text-neutral-400">
          ${e.totalCostUsd.toFixed(2)}
          <div className="text-neutral-500">{paid} paid</div>
        </td>
      </tr>
      {open && (
        <tr className="bg-ink-900">
          <td colSpan={6} className="px-3 pb-3 pt-1">
            {e.reason && <p className="mb-2 text-xs text-neutral-400">{e.reason}</p>}
            {e.answers.length === 0 ? (
              <p className="text-xs text-neutral-500">No miner was paid: Strike's own book decided this.</p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full min-w-[40rem] text-left text-xs">
                  <thead className="text-neutral-500">
                    <tr>
                      <th className="py-1 pr-3 font-normal">Miner</th>
                      <th className="py-1 pr-3 text-right font-normal">Answer</th>
                      <th className="py-1 pr-3 text-right font-normal">Time</th>
                      <th className="py-1 pr-3 font-normal">Signal</th>
                      <th className="py-1 pr-3 font-normal">Receipt</th>
                      <th className="py-1 font-normal">Check</th>
                    </tr>
                  </thead>
                  <tbody className="font-mono tabular-nums">
                    {e.answers.map((a, i) => (
                      <tr key={i} className="border-t border-ink-700">
                        <td className="py-1 pr-3 font-sans text-neutral-300">
                          {a.minerName ?? a.minerId ?? 'auto'} <span className="text-neutral-500">#{a.minerId ?? a.requestedMinerId ?? '—'}</span>
                          {a.late && <span className="ml-1 text-neutral-500">(after the re-check had its price)</span>}
                        </td>
                        <td className="py-1 pr-3 text-right">{a.value != null ? (e.kind === 'venue-health' ? <span className="font-sans">{a.value}</span> : usd(a.value, e.kind === 'liquidity' ? 0 : 2)) : <span className="font-sans text-rose-300">{(a.error ?? 'no answer').slice(0, 48)}</span>}</td>
                        <td className="py-1 pr-3 text-right text-neutral-500">{a.durationMs ? `${(a.durationMs / 1000).toFixed(1)}s` : '—'}</td>
                        <td className="py-1 pr-3">
                          {a.signalHash ? (
                            <a href={signalUrl(a.signalHash, node)} target="_blank" rel="noreferrer" className="text-neutral-300 underline decoration-ink-600 underline-offset-2 hover:text-maker" title={a.signalHash}>
                              {shortHash(a.signalHash)}
                            </a>
                          ) : (
                            '—'
                          )}
                        </td>
                        <td className="py-1 pr-3 text-neutral-500" title={a.receiptHash ?? ''}>{shortHash(a.receiptHash)}</td>
                        <td className="py-1">{a.signalHash ? <VerifyButton hash={a.signalHash} /> : null}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </td>
        </tr>
      )}
    </>
  );
}

interface X402Sales {
  sold: number;
  revenueUsd: number;
  byNetwork: Record<string, number>;
  price: string;
  data: { id: string; at: number; network: string; payer: string | null; transaction: string | null; symbol: string; side: string; size: string; verdict: string }[];
}

const txLink = (network: string, tx: string) => (network.startsWith('solana:') ? `https://explorer.solana.com/tx/${tx}?cluster=devnet` : `https://sepolia.basescan.org/tx/${tx}`);
const short = (x: string | null) => (x ? `${x.slice(0, 6)}…${x.slice(-4)}` : '—');

export default function Telegraph() {
  const [summary, setSummary] = useState<LedgerSummary | null>(null);
  const [checks, setChecks] = useState<{ node: string; data: LedgerEntry[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [agent, setAgent] = useState<{ erc8004: { agentId: number | null; identityRegistry: string; agentURI: string; explorer: string | null }; services: { name: string; endpoint: string }[] } | null>(null);
  const [sales, setSales] = useState<X402Sales | null>(null);
  useEffect(() => {
    api<typeof agent>('/api/agent').then(setAgent).catch(() => undefined);
    api<X402Sales>('/api/x402/sales?limit=10').then(setSales).catch(() => undefined);
  }, []);

  useEffect(() => {
    const load = () =>
      Promise.all([api<LedgerSummary>('/api/telegraph/summary'), api<{ node: string; data: LedgerEntry[] }>('/api/telegraph/checks?limit=200')])
        .then(([s, c]) => {
          setSummary(s);
          setChecks(c);
        })
        .catch((e) => setError(e instanceof ApiError && e.status === 404 ? 'Telegraph checks are turned off on this deployment.' : (e as Error).message));
    void load();
    const t = window.setInterval(load, 15_000);
    return () => window.clearInterval(t);
  }, []);

  if (error) return <p className="text-red-400">{error}</p>;
  if (!summary || !checks) return <p className="text-neutral-500">Loading…</p>;
  const s = summary;
  return (
    <div className="grid gap-6">
      <header className="grid gap-2">
        <span className="eyebrow">Telegraph proof · testnet</span>
        <h1 className="text-2xl font-semibold tracking-tight">Every check Argus paid for</h1>
        <p className="max-w-3xl text-sm leading-6 text-neutral-400">
          Before Argus trades, it pays several independent Telegraph miners for the price ($0.01 each, x402 on {s.paymentNetwork}), buys a liquidity read, and
          re-checks the price before any deadline market order. Each answer below links to its signal on the Telegraph node; <span className="text-neutral-200">Verify</span> fetches it
          again and compares the miner and value with what Argus recorded. Orders run on {s.venue}; everything here is testnet money.
        </p>
      </header>

      {agent && (
        <section className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-ink-700 p-4 text-sm">
          <div className="grid gap-1">
            <span className="eyebrow">Agent identity · ERC-8004 · Base Sepolia</span>
            <span className="text-neutral-300">
              {agent.erc8004.agentId !== null ? (
                <>Argus is agent <span className="font-mono text-maker">#{agent.erc8004.agentId}</span> on the Identity Registry, owned by the same wallet that pays these miners.</>
              ) : (
                <>Registration pending: Argus's agent card is published and ready to register.</>
              )}
            </span>
          </div>
          <span className="flex flex-wrap gap-3 text-xs">
            <a href={agent.erc8004.agentURI} target="_blank" rel="noreferrer" className="underline underline-offset-2 hover:text-neutral-100">Agent card</a>
            {agent.erc8004.explorer && <a href={agent.erc8004.explorer} target="_blank" rel="noreferrer" className="underline underline-offset-2 hover:text-neutral-100">On Basescan ↗</a>}
          </span>
        </section>
      )}

      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Tile label="Paid requests" value={String(s.paidRequests)} hint={`${s.failedRequests} failed or refused, not charged`} />
        <Tile label="Test USDC spent" value={`$${s.spentUsd.toFixed(2)}`} hint={`across ${s.executions} orders`} />
        <Tile label="Orders stopped" value={String(s.ordersRefused)} hint={`${s.marketOrdersRefused} market orders refused at the deadline`} />
        <Tile label="Checks" value={String(s.checks.total)} hint={`${s.checks.preTrade.pass ?? 0} price passes · ${s.riskChecksSold ?? 0} risk checks sold`} />
      </div>

      {(sales || s.argusMiner) && (
        <section className="grid gap-3 rounded-lg border border-ink-700 p-4">
          <h2 className="text-sm uppercase tracking-wider text-neutral-500">Argus sells</h2>
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-3">
            {sales && <Tile label="Risk checks sold over x402" value={String(sales.sold)} hint={`${sales.price} each · ${Object.entries(sales.byNetwork).map(([n, c]) => `${c} on ${n}`).join(' · ') || 'Base Sepolia or Solana devnet'}`} />}
            {sales && <Tile label="x402 revenue (test USDC)" value={`$${sales.revenueUsd.toFixed(2)}`} hint="paid per request, no account or API key" />}
            {s.argusMiner && <Tile label="Telegraph miner requests" value={String((s.argusMiner as { servedRequests: number }).servedRequests)} hint="Strike prices sold to the network (miner #6262)" />}
          </div>
          {sales && sales.data.length > 0 && (
            <div className="overflow-x-auto">
              <table className="w-full min-w-[40rem] text-left text-xs">
                <thead className="text-neutral-500"><tr><th className="py-1 pr-3 font-normal">When</th><th className="py-1 pr-3 font-normal">Network</th><th className="py-1 pr-3 font-normal">Buyer</th><th className="py-1 pr-3 font-normal">Check</th><th className="py-1 pr-3 font-normal">Verdict</th><th className="py-1 font-normal">Payment</th></tr></thead>
                <tbody className="font-mono">
                  {sales.data.map((x) => (
                    <tr key={x.id} className="border-t border-ink-700">
                      <td className="py-1 pr-3 text-neutral-400">{new Date(x.at).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}</td>
                      <td className="py-1 pr-3">{x.network.startsWith('solana:') ? 'Solana devnet' : 'Base Sepolia'}</td>
                      <td className="py-1 pr-3 text-neutral-400">{short(x.payer)}</td>
                      <td className="py-1 pr-3">{x.side} {x.size} {x.symbol.split('-')[0]}</td>
                      <td className="py-1 pr-3 text-maker">{x.verdict}</td>
                      <td className="py-1">{x.transaction ? <a className="underline underline-offset-2 hover:text-neutral-100" href={txLink(x.network, x.transaction)} target="_blank" rel="noreferrer">{short(x.transaction)} ↗</a> : '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <p className="text-xs text-neutral-500">Buy one yourself: <span className="font-mono">POST /x402/risk-check</span> with any x402 client (details at <a className="underline" href="/x402">/x402</a>).</p>
        </section>
      )}

      {s.miners.length > 0 && (
        <section className="grid gap-2 rounded-lg border border-ink-700 p-4">
          <h2 className="text-sm uppercase tracking-wider text-neutral-500">Miner scorecard</h2>
          <p className="text-sm text-neutral-400">How each miner Argus paid has performed on real orders: how often it answered, how often it agreed with the consensus (within 25 bps for prices, 10% for pool liquidity), how far off it was, how fast, and what one good answer cost Argus. Best first.</p>
          <div className="overflow-x-auto">
            <table className="w-full min-w-[52rem] text-left text-sm">
              <thead className="text-xs text-neutral-500">
                <tr>
                  <th className="py-1 pr-3 font-normal">Miner</th>
                  <th className="py-1 pr-3 font-normal">Intent</th>
                  <th className="py-1 pr-3 text-right font-normal">Answered</th>
                  <th className="py-1 pr-3 text-right font-normal">Agreed with consensus</th>
                  <th className="py-1 pr-3 text-right font-normal">Median gap</th>
                  <th className="py-1 pr-3 text-right font-normal">Median time</th>
                  <th className="py-1 pr-3 text-right font-normal">Paid</th>
                  <th className="py-1 text-right font-normal">Cost per good answer</th>
                </tr>
              </thead>
              <tbody className="font-mono tabular-nums">
                {s.miners.map((m) => (
                  <tr key={m.minerId} className="border-t border-ink-700">
                    <td className="py-1 pr-3 font-sans">{m.minerName ?? m.minerId} <span className="text-neutral-500">#{m.minerId}</span></td>
                    <td className="py-1 pr-3 text-xs text-neutral-400">{m.intents.join(', ')}</td>
                    <td className="py-1 pr-3 text-right">{m.answered} / {m.asked}</td>
                    <td className={`py-1 pr-3 text-right ${m.agreementRate === 1 ? 'text-maker' : typeof m.agreementRate === 'number' && m.agreementRate < 0.8 ? 'text-amber-300' : ''}`}>{m.compared ? `${m.agreed} / ${m.compared}` : '—'}</td>
                    <td className="py-1 pr-3 text-right">{m.medianDeviationBps !== null ? `${m.medianDeviationBps} bps` : '—'}</td>
                    <td className="py-1 pr-3 text-right text-neutral-400">{m.medianMs !== null ? `${(m.medianMs / 1000).toFixed(1)}s` : '—'}</td>
                    <td className="py-1 pr-3 text-right text-neutral-400">{typeof m.paidUsd === 'number' ? `$${m.paidUsd.toFixed(2)}` : '—'}</td>
                    <td className="py-1 text-right">{m.costPerGoodAnswerUsd ? `$${m.costPerGoodAnswerUsd.toFixed(3)}` : '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}

      <section className="grid gap-2">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h2 className="text-sm uppercase tracking-wider text-neutral-500">Checks, newest first</h2>
          <span className="text-xs text-neutral-500">
            Raw data: <a className="underline underline-offset-2 hover:text-neutral-200" href="/api/telegraph/checks">/api/telegraph/checks</a> ·{' '}
            <a className="underline underline-offset-2 hover:text-neutral-200" href="/api/telegraph/summary">/api/telegraph/summary</a>
          </span>
        </div>
        {checks.data.length === 0 ? (
          <p className="rounded-lg border border-ink-700 p-4 text-sm text-neutral-500">
            No checks yet. Start a paper order on the <a href="#/trade" className="underline">Trade</a> page and it will appear here.
          </p>
        ) : (
          <div className="overflow-x-auto rounded-lg border border-ink-700 px-3">
            <table className="w-full min-w-[48rem] text-left">
              <thead className="text-xs text-neutral-500">
                <tr>
                  <th className="py-2 pr-3 font-normal">When</th>
                  <th className="py-2 pr-3 font-normal">Check</th>
                  <th className="py-2 pr-3 text-right font-normal">Telegraph says</th>
                  <th className="py-2 pr-3 font-normal">Result</th>
                  <th className="py-2 pr-3 font-normal">What Argus did</th>
                  <th className="py-2 text-right font-normal">Paid</th>
                </tr>
              </thead>
              <tbody>
                {checks.data.map((e) => (
                  <Entry key={e.id} e={e} node={checks.node} />
                ))}
              </tbody>
            </table>
          </div>
        )}
        <p className="text-xs text-neutral-500">Click a row for each miner's answer, signal and receipt hash. To re-check every payment yourself: <code className="rounded bg-ink-800 px-1">npm run telegraph:verify -w server</code>.</p>
      </section>
    </div>
  );
}
