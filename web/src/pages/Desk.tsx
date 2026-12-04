import { useEffect, useState } from 'react';
import { api } from '../lib/api';

// Argus Desk: the AI buyer agent's public decision feed (Base Sepolia).
// Each card: the facts it saw -> Claude's proposal and reason -> every guardrail check ->
// what the Desk did -> the Uniswap slices with BaseScan links -> both SHA-256 hashes.

interface Check { name: string; pass: boolean; detail: string }
interface Proposal { action: 'trade' | 'wait'; tokenIn?: string; amountIn?: string; slices?: number; deadlineSec?: number; maxSlippageBps?: number; reason: string }
interface Slice {
  index: number;
  status: string;
  amountIn: string;
  minOut: string;
  quote: { amountOut: string; source: string } | null;
  fill: { amountOut: string; txUrl: string; txHash: string } | null;
  error: string | null;
}
interface Decision {
  id: string;
  at: string;
  snapshot: { balances: { USDC: number; WETH: number }; usd: { USDC: number; WETH: number; total: number }; wethUsd: number; wethSharePct: number; targetSharePct: number; spentTodayUsd: number; busy: boolean } | null;
  llm: { model: string; source: 'llm' | 'fallback'; ms: number; error: string | null } | null;
  proposal: Proposal | null;
  tradeUsd: number | null;
  guardrails: { verdict: 'allow' | 'blocked' | 'needs_approval' | 'wait'; summary: string; checks: Check[] } | null;
  action:
    | { type: 'none' }
    | { type: 'execution_started'; executionId: string }
    | { type: 'declined_by_operator' }
    | { type: 'expired'; message: string }
    | { type: 'halted'; message: string }
    | { type: 'error'; message: string };
  hash: { value: string };
  outcome?: { state: string; outcome: string | null; filledIn: string; filledOut: string; receiptHash: string | null; error: string | null };
  execution: {
    view: { id: string; state: string; slices: number; slicesDone: number; tokenIn: string; tokenOut: string };
    receipt: {
      id: string;
      hash: string;
      outcome: string;
      filled: { amountIn: string; amountOut: string; pct: string };
      vsBenchmark: { bps: string } | null;
      fee: { amount: string; bps: number; charged: boolean };
      slices: Slice[];
      otherTxs: { label: string; txUrl: string }[];
      tokenIn: { symbol: string; decimals: number };
      tokenOut: { symbol: string; decimals: number };
    } | null;
  } | null;
}
interface Feed {
  enabled: boolean;
  model?: string;
  wallet?: string;
  intervalSec?: number;
  running?: boolean;
  halted?: boolean;
  haltReason?: string | null;
  killAfter?: number;
  limits?: { maxTradeUsd: number; dailyUsd: number; maxSlippageBps: number; approvalAboveUsd: number; cooldownSec: number; targetSplit: number; driftPct: number };
  decisions: Decision[];
}

const SCAN = 'https://sepolia.basescan.org';
const units = (raw: string, decimals: number, digits = 6) => (Number(raw) / 10 ** decimals).toLocaleString('en-US', { maximumFractionDigits: digits });
// Receipt bps = (filled out − filled in × one-swap-at-arrival average price) / that. Positive = more tokens received.
const vsText = (bps: string) => {
  const n = Number(bps);
  if (n === 0) return 'same as the arrival quote';
  return `${Math.abs(n).toFixed(2)} bps ${n > 0 ? 'better' : 'worse'} than the arrival quote's average price`;
};
const short = (h: string) => `${h.slice(0, 10)}…${h.slice(-6)}`;

function Badge({ kind, children }: { kind: 'good' | 'bad' | 'warn' | 'muted'; children: React.ReactNode }) {
  const cls = { good: 'border-maker/40 text-maker', bad: 'border-taker/40 text-taker', warn: 'border-queue/40 text-queue', muted: 'border-ink-600 text-neutral-400' }[kind];
  return <span className={`rounded border px-1.5 py-0.5 text-xs font-medium uppercase tracking-wide ${cls}`}>{children}</span>;
}

function headline(d: Decision): { label: string; kind: 'good' | 'bad' | 'warn' | 'muted' } {
  if (d.action.type === 'error') return { label: 'error', kind: 'bad' };
  if (d.action.type === 'halted') return { label: 'halted', kind: 'bad' };
  if (d.action.type === 'expired') return { label: 'expired', kind: 'warn' };
  if (d.action.type === 'execution_started') return { label: 'traded', kind: 'good' };
  if (d.action.type === 'declined_by_operator') return { label: 'declined by operator', kind: 'muted' };
  if (d.guardrails?.verdict === 'blocked') return { label: 'blocked', kind: 'bad' };
  if (d.guardrails?.verdict === 'needs_approval') return { label: 'needs approval', kind: 'warn' };
  return { label: 'wait', kind: 'muted' };
}

function Card({ d }: { d: Decision }) {
  const h = headline(d);
  const p = d.proposal;
  const r = d.execution?.receipt ?? null;
  return (
    <article className="grid gap-3 rounded-lg border border-ink-700 bg-ink-900 p-4">
      <header className="flex flex-wrap items-center gap-2 text-sm">
        <Badge kind={h.kind}>{h.label}</Badge>
        <span className="text-neutral-400">{new Date(d.at).toLocaleString()}</span>
        <span className="ml-auto font-mono text-xs text-neutral-500">{d.id}</span>
      </header>

      {d.snapshot && (
        <p className="text-sm text-neutral-300">
          Wallet {d.snapshot.balances.USDC.toLocaleString('en-US', { maximumFractionDigits: 2 })} USDC + {d.snapshot.balances.WETH.toLocaleString('en-US', { maximumFractionDigits: 6 })} WETH = <b>${d.snapshot.usd.total.toFixed(2)}</b> · WETH{' '}
          <b>{d.snapshot.wethSharePct}%</b> vs target {d.snapshot.targetSharePct}% · WETH ${d.snapshot.wethUsd.toLocaleString('en-US')} · spent today ${d.snapshot.spentTodayUsd.toFixed(2)}
          {d.snapshot.busy && ' · another execution running'}
        </p>
      )}

      {p && (
        <div className="rounded border border-ink-700 p-3">
          <div className="mb-1 flex flex-wrap items-center gap-2 text-sm">
            <span className="text-neutral-500">{d.llm?.model}</span>
            <span className="font-semibold">{p.action === 'trade' ? `Trade ${p.amountIn} ${p.tokenIn} → ${p.tokenIn === 'USDC' ? 'WETH' : 'USDC'}, ${p.slices} slices over ${p.deadlineSec}s, max ${p.maxSlippageBps} bps` : 'Wait'}</span>
            {d.llm?.source === 'fallback' && <Badge kind="warn">LLM failed → wait</Badge>}
          </div>
          <p className="text-sm italic text-neutral-300">“{p.reason}”</p>
        </div>
      )}

      {d.guardrails && (
        <details className="text-sm" open={d.guardrails.verdict !== 'allow'}>
          <summary className="cursor-pointer text-neutral-300">
            Guardrails: <b>{d.guardrails.verdict.replace('_', ' ')}</b> · {d.guardrails.summary}
          </summary>
          <ul className="mt-2 grid gap-0.5 font-mono text-xs">
            {d.guardrails.checks.map((c) => (
              <li key={c.name} className={c.pass ? 'text-neutral-400' : 'text-taker'}>
                {c.pass ? '✓' : '✗'} {c.name.padEnd(18, ' ')} {c.detail}
              </li>
            ))}
          </ul>
        </details>
      )}

      {(d.action.type === 'error' || d.action.type === 'halted') && <p className="text-sm text-taker">{d.action.message}</p>}
      {d.action.type === 'expired' && <p className="text-sm text-queue">{d.action.message}</p>}

      {d.execution && (
        <div className="grid gap-2 rounded border border-ink-700 p-3 text-sm">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-semibold">Uniswap execution</span>
            <span className="font-mono text-xs text-neutral-500">{d.execution.view.id}</span>
            <Badge kind={d.execution.view.state === 'running' ? 'warn' : d.outcome?.outcome === 'filled' ? 'good' : 'muted'}>
              {d.execution.view.state === 'running' ? `running ${d.execution.view.slicesDone}/${d.execution.view.slices}` : (d.outcome?.outcome ?? d.execution.view.state)}
            </Badge>
          </div>
          {r && (
            <>
              <ol className="grid gap-1">
                {r.slices.map((s) => (
                  <li key={s.index} className="flex flex-wrap gap-2 font-mono text-xs">
                    <span className="text-neutral-500">slice {s.index + 1}</span>
                    <span>{units(s.amountIn, r.tokenIn.decimals)} {r.tokenIn.symbol}</span>
                    {s.fill ? (
                      <>
                        <span className="text-maker">→ {units(s.fill.amountOut, r.tokenOut.decimals, 8)} {r.tokenOut.symbol}</span>
                        <a className="text-sky-400 hover:underline" href={s.fill.txUrl} target="_blank" rel="noreferrer">{short(s.fill.txHash)} ↗</a>
                      </>
                    ) : (
                      <span className="text-queue">{s.status === 'skipped_price' ? 'skipped: price worse than the limit' : s.status.replace('_', ' ')}</span>
                    )}
                  </li>
                ))}
              </ol>
              <p className="text-neutral-300">
                Filled {units(r.filled.amountIn, r.tokenIn.decimals)} {r.tokenIn.symbol} → {units(r.filled.amountOut, r.tokenOut.decimals, 8)} {r.tokenOut.symbol} ({r.filled.pct}%)
                {r.vsBenchmark && ` · ${vsText(r.vsBenchmark.bps)}`} · fee {units(r.fee.amount, r.tokenIn.decimals)} {r.tokenIn.symbol} ({r.fee.bps} bps, {r.fee.charged ? 'charged' : 'not charged'})
              </p>
            </>
          )}
        </div>
      )}

      <footer className="grid gap-0.5 font-mono text-[11px] text-neutral-500">
        <span>decision SHA-256 {d.hash.value}</span>
        {r && <span>receipt {r.id} SHA-256 {r.hash}</span>}
      </footer>
    </article>
  );
}

export default function Desk() {
  const [feed, setFeed] = useState<Feed | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    const load = () =>
      api<Feed>('/api/desk/feed?limit=30')
        .then((f) => alive && (setFeed(f), setError(null)))
        .catch((e) => alive && setError((e as Error).message));
    void load();
    const t = setInterval(load, 5000);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, []);

  if (error && !feed) return <p className="text-red-400">{error}</p>;
  if (!feed) return <p className="text-neutral-500">Loading…</p>;

  const counts = feed.decisions.reduce<Record<string, number>>((m, d) => ((m[headline(d).label] = (m[headline(d).label] ?? 0) + 1), m), {});
  return (
    <div className="grid gap-6">
      <section className="grid gap-2">
        <h1 className="text-xl font-semibold">Argus Desk</h1>
        <p className="max-w-3xl text-neutral-300">
          An AI treasury agent on Base Sepolia. Claude reads the wallet and proposes a trade or a wait; plain-code guardrails check every proposal; allowed trades run through Argus as sliced, price-guarded Uniswap executions. Every decision is logged and hashed.
        </p>
      </section>

      {!feed.enabled ? (
        <p className="text-neutral-500">The Desk is not configured on this server.</p>
      ) : (
        <>
          <section className="grid gap-1 rounded-lg border border-ink-700 p-4 text-sm text-neutral-300">
            <div className="flex flex-wrap items-center gap-2">
              {feed.halted ? (
                <Badge kind="bad">halted</Badge>
              ) : (
                <Badge kind={feed.running ? 'good' : 'muted'}>{feed.running ? `running every ${feed.intervalSec}s` : 'loop paused'}</Badge>
              )}
              <span>model {feed.model}</span>
              <span>
                wallet{' '}
                <a className="font-mono text-sky-400 hover:underline" href={`${SCAN}/address/${feed.wallet}`} target="_blank" rel="noreferrer">
                  {feed.wallet && short(feed.wallet)} ↗
                </a>
              </span>
            </div>
            {feed.limits && (
              <p className="text-neutral-400">
                Target {feed.limits.targetSplit * 100}% WETH ± {feed.limits.driftPct} pts · max ${feed.limits.maxTradeUsd}/trade · ${feed.limits.dailyUsd}/24h · max {feed.limits.maxSlippageBps} bps · human approval above ${feed.limits.approvalAboveUsd} · {feed.limits.cooldownSec}s cooldown{feed.killAfter ? ` · halts after ${feed.killAfter} failed executions in a row` : ''}
              </p>
            )}
            {feed.halted && <p className="text-taker">Kill switch on: {feed.haltReason}. A person must clear it before the Desk trades again.</p>}
            {feed.decisions.length > 0 && (
              <p className="text-neutral-400">
                {feed.decisions.length} recent decisions: {Object.entries(counts).map(([k, v]) => `${v} ${k}`).join(' · ')}
              </p>
            )}
          </section>
          {feed.decisions.length === 0 ? <p className="text-neutral-500">No decisions yet.</p> : feed.decisions.map((d) => <Card key={d.id} d={d} />)}
        </>
      )}
    </div>
  );
}
