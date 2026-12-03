import { usd } from '../lib/format';
import { shortHash, signalUrl, type TgAnswer, type TgCheckView, type TgExecutionView } from '../lib/telegraph';

const tone = (s: string | undefined) =>
  s === 'pass' || s === 'keep' || s === 'healthy' ? 'text-emerald-400' : s === 'blocked' || s === 'refuse' || s === 'down' ? 'text-rose-400' : s === 'patient' || s === 'degraded' ? 'text-amber-300' : 'text-neutral-400';

function Hash({ h, label }: { h: string | null; label?: string }) {
  if (!h) return <span className="text-neutral-600">—</span>;
  return (
    <a href={signalUrl(h)} target="_blank" rel="noreferrer" className="font-mono text-xs text-neutral-300 underline decoration-ink-600 underline-offset-2 hover:text-maker" title={h}>
      {label ?? shortHash(h)}
    </a>
  );
}

function Answers({ answers, kind }: { answers: TgAnswer[]; kind: 'price' | 'liquidity' }) {
  if (!answers.length) return null;
  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-[34rem] text-left text-xs">
        <thead className="text-neutral-500">
          <tr>
            <th className="py-1 pr-3 font-normal">Miner</th>
            <th className="py-1 pr-3 text-right font-normal">{kind === 'price' ? 'Price' : 'Pool liquidity'}</th>
            <th className="py-1 pr-3 text-right font-normal">Cost</th>
            <th className="py-1 pr-3 font-normal">Signal</th>
            <th className="py-1 font-normal">Receipt</th>
          </tr>
        </thead>
        <tbody className="font-mono tabular-nums">
          {answers.map((a, i) => {
            const v = kind === 'price' ? (a.price ?? a.value) : (a.liquidityUsd ?? a.value);
            return (
              <tr key={i} className="border-t border-ink-700">
                <td className="py-1 pr-3 font-sans text-neutral-300">
                  {a.minerName ?? a.minerId ?? a.requestedMinerId ?? 'auto'}
                  {a.late && <span className="ml-1 text-neutral-500">(late)</span>}
                </td>
                <td className="py-1 pr-3 text-right">{v != null ? usd(v, kind === 'price' ? 2 : 0) : <span className="font-sans text-rose-300" title={a.error ?? ''}>{(a.error ?? 'no answer').slice(0, 40)}</span>}</td>
                <td className="py-1 pr-3 text-right text-neutral-400">{a.costUsd != null ? `$${a.costUsd.toFixed(2)}` : '—'}</td>
                <td className="py-1 pr-3"><Hash h={a.signalHash} /></td>
                <td className="py-1 text-neutral-500" title={a.receiptHash ?? ''}>{shortHash(a.receiptHash)}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function PriceBlock({ title, c, note }: { title: string; c: TgCheckView; note: string }) {
  return (
    <div className="grid gap-2">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="text-sm text-neutral-200">{title}</h3>
        <span className={`font-mono text-xs uppercase ${tone(c.status)}`}>{c.status}</span>
      </div>
      <p className="text-xs text-neutral-500">{note}</p>
      <dl className="grid grid-cols-2 gap-x-4 gap-y-1 text-sm sm:grid-cols-4">
        <div><dt className="eyebrow">Telegraph</dt><dd className="font-mono tabular-nums">{usd(c.consensusPrice, 2)}</dd></div>
        <div><dt className="eyebrow">Strike</dt><dd className="font-mono tabular-nums">{usd(c.venueMid, 2)}</dd></div>
        <div><dt className="eyebrow">Gap</dt><dd className="font-mono tabular-nums">{c.deviationBps ?? '—'} bps <span className="text-neutral-500">/ {c.maxDeviationBps}</span></dd></div>
        <div><dt className="eyebrow">Miners</dt><dd className="font-mono tabular-nums">{c.quorum ? `${c.quorum.agreeing} of ${c.quorum.asked} agree` : c.consensus}</dd></div>
      </dl>
      {c.reason && <p className="text-xs text-neutral-400">{c.reason}</p>}
      <Answers answers={c.answers ?? []} kind="price" />
    </div>
  );
}

/** What Argus paid Telegraph for on one order: the consensus price, the liquidity plan and the deadline re-check. */
export default function TelegraphPanel({ t }: { t: TgExecutionView | null | undefined }) {
  if (!t) return null;
  const main = t.intent ? (t as unknown as TgCheckView) : null;
  const liq = t.liquidity;
  const venue = t.venue;
  const total = (main?.totalCostUsd ?? 0) + (liq?.market?.totalCostUsd ?? 0) + (t.preCross?.totalCostUsd ?? 0) + (venue?.totalCostUsd ?? 0);
  return (
    <section className="grid gap-4 rounded-lg border border-ink-700 p-4">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="text-sm uppercase tracking-wider text-neutral-500">Telegraph checks</h2>
        <span className="text-xs text-neutral-500">
          ${total.toFixed(2)} test USDC paid · <a href="#/telegraph" className="underline underline-offset-2 hover:text-neutral-200">all payments</a>
        </span>
      </div>
      {main && <PriceBlock title="Price before the order" c={main} note="Independent miners asked in parallel, each paid $0.01 by x402; Argus uses the median of those that agree." />}
      {liq && (
        <div className="grid gap-2 border-t border-ink-700 pt-4">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <h3 className="text-sm text-neutral-200">Liquidity plan</h3>
            <span className={`font-mono text-xs uppercase ${tone(liq.action)}`}>{liq.action}{liq.presetAfter !== liq.presetBefore ? ` → ${liq.presetAfter}` : ''}</span>
          </div>
          <ul className="list-disc pl-5 text-xs text-neutral-400">{liq.reasons.map((r, i) => <li key={i}>{r}</li>)}</ul>
          <dl className="grid grid-cols-2 gap-x-4 gap-y-1 text-sm sm:grid-cols-4">
            <div><dt className="eyebrow">Strike depth ±10 bps</dt><dd className="font-mono tabular-nums">{usd(liq.strike.depthUsd10bps, 0)}</dd></div>
            <div><dt className="eyebrow">Order</dt><dd className="font-mono tabular-nums">{usd(liq.strike.orderUsd, 0)}</dd></div>
            <div><dt className="eyebrow">Market-order slippage</dt><dd className="font-mono tabular-nums">{liq.strike.slippageBps ?? '—'} bps</dd></div>
            <div><dt className="eyebrow">On-chain pool</dt><dd className="font-mono tabular-nums">{usd(liq.market?.liquidityUsd, 0)}</dd></div>
          </dl>
          {liq.market && <Answers answers={liq.market.answers} kind="liquidity" />}
        </div>
      )}
      {venue && (
        <div className="grid gap-2 border-t border-ink-700 pt-4">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <h3 className="text-sm text-neutral-200">Venue health, checked by {venue.checkedBy.partner}</h3>
            <span className={`font-mono text-xs uppercase ${tone(venue.status)}`}>{venue.status}</span>
          </div>
          <p className="text-xs text-neutral-500">
            {venue.reason}.{' '}
            {venue.via === 'direct'
              ? `Asked on MONEY OWED's own endpoint because Telegraph doesn't route this intent yet; its miner on Telegraph is ${venue.checkedBy.minerId ?? '—'}.`
              : `A partner miner on Telegraph (miner ${venue.checkedBy.minerId ?? '—'}) probed Strike's order-book API.`}{' '}
            A venue that is down stops the order.
          </p>
          <dl className="grid grid-cols-2 gap-x-4 gap-y-1 text-sm sm:grid-cols-4">
            <div><dt className="eyebrow">HTTP</dt><dd className="font-mono tabular-nums">{venue.statusCode ?? '—'}</dd></div>
            <div><dt className="eyebrow">Latency</dt><dd className="font-mono tabular-nums">{venue.latencyMs != null ? `${venue.latencyMs} ms` : '—'}</dd></div>
            <div><dt className="eyebrow">Signal</dt><dd><Hash h={venue.signalHash} /></dd></div>
            <div><dt className="eyebrow">Cost</dt><dd className="font-mono tabular-nums">${venue.totalCostUsd.toFixed(2)}</dd></div>
          </dl>
          {venue.uptime && (
            <dl className="grid grid-cols-2 gap-x-4 gap-y-1 text-sm sm:grid-cols-4">
              <div><dt className="eyebrow">24h uptime</dt><dd className="font-mono tabular-nums">{venue.uptime.uptimePct != null ? `${venue.uptime.uptimePct}%` : '—'}</dd></div>
              <div><dt className="eyebrow">Reference target</dt><dd className="font-mono tabular-nums">{venue.uptime.targetPct != null ? `${venue.uptime.targetPct}%` : '—'}</dd></div>
              <div><dt className="eyebrow">Signal</dt><dd><Hash h={venue.uptime.signalHash} /></dd></div>
              <div><dt className="eyebrow">Probes</dt><dd><a className="link font-mono text-xs" href={venue.uptime.probes} target="_blank" rel="noreferrer">every probe ↗</a></dd></div>
            </dl>
          )}
        </div>
      )}
      {t.preCross && (
        <div className="border-t border-ink-700 pt-4">
          <PriceBlock title="Re-check before the deadline market order" c={t.preCross} note="Bought just before the deadline from the two fastest miners; the first price decides. A gap or no answer stops the market order." />
        </div>
      )}
    </section>
  );
}
