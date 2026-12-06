import { useEffect, useState } from 'react';
import { useLive } from '../lib/live';
import { api } from '../lib/api';
import { Corners, Crosshairs, Status } from '../components/Frame';
import { price, usd } from '../lib/format';
import type { BookLevel } from '../lib/types';

function QueueHero({ level, side }: { level: BookLevel | undefined; side: 'buy' | 'sell' }) {
  const orders = level?.orders.slice(0, 14) ?? [];
  const total = orders.reduce((s, o) => s + Number(o.size), 0) || 1;
  return (
    <div className="panel relative overflow-hidden p-5">
      <div className="flex items-center justify-between gap-3">
        <span className="eyebrow">Strike BTC-USD · one {side === 'buy' ? 'bid' : 'ask'} level, right now</span>
        <span className="flex items-center gap-1.5 font-mono text-[11px] text-maker">
          <span className="h-1.5 w-1.5 animate-pulseDot rounded-full bg-maker" /> L3 live
        </span>
      </div>
      <p className="mt-3 font-mono text-3xl font-semibold num">{level ? `$${price(level.price)}` : '—'}</p>
      <p className="text-sm text-neutral-400">{level ? `${level.orders.length} ${level.orders.length === 1 ? 'order' : 'orders'} waiting at this price, in true queue order` : 'Syncing the order book…'}</p>
      <div className="mt-5 flex h-10 w-full gap-[3px]" aria-label="Orders in the queue">
        {orders.map((o, i) => (
          <div
            key={o.id}
            title={`#${i + 1} · ${o.size} BTC`}
            className={`h-full rounded-[3px] ${side === 'buy' ? 'bg-maker/70' : 'bg-taker/70'} ${i === 0 ? 'ring-1 ring-white/40' : ''}`}
            style={{ flexGrow: Math.max(Number(o.size) / total, 0.04) }}
          />
        ))}
        <div className="h-full min-w-[3.25rem] rounded-[3px] border border-dashed border-queue bg-queue/15 px-1 text-center font-mono text-[10px] leading-10 text-queue">agent</div>
      </div>
      <div className="mt-2 flex justify-between font-mono text-[11px] text-neutral-500">
        <span>front of the line</span>
        <span>#{orders.length + 1} in line</span>
      </div>
      <p className="mt-4 border-t border-ink-700 pt-4 text-sm text-neutral-300">
        Strike publishes every resting order in queue order. Argus reads the whole line before it places your agent's order, then decides whether to join it, improve by one tick, or move.
      </p>
    </div>
  );
}

const k = 'text-[#8fb8ff]';
const s = 'text-maker';
const n = 'text-queue';
const c = 'text-neutral-500';

function CodeCard() {
  return (
    <div className="panel overflow-hidden">
      <div className="flex items-center gap-2 border-b border-ink-700 px-4 py-2.5">
        <span className="h-2.5 w-2.5 rounded-full bg-taker" />
        <span className="h-2.5 w-2.5 rounded-full bg-queue" />
        <span className="h-2.5 w-2.5 rounded-full bg-maker" />
        <span className="ml-3 font-mono text-[11px] text-neutral-500">your agent → Argus</span>
      </div>
      <pre className="overflow-x-auto p-4 font-mono text-[12.5px] leading-6 text-neutral-200">
        <span className={k}>POST</span> /v1/executions{'\n'}
        {'{ '}<span className={s}>"side"</span>: <span className={s}>"buy"</span>, <span className={s}>"size"</span>: <span className={n}>"0.002"</span>,{'\n'}
        {'  '}<span className={s}>"deadlineSec"</span>: <span className={n}>300</span>, <span className={s}>"maxSlippageBps"</span>: <span className={n}>10</span>{' }'}{'\n'}
        {'\n'}
        <span className={c}>event: fill    </span>0.0015 @ 79,735.8 · <span className={s}>maker</span>{'\n'}
        <span className={c}>event: receipt </span><span className={s}>argus.receipt.v1</span>{'\n'}
        <span className={c}>  saved vs market order: </span><span className={s}>18 bps</span>
      </pre>
    </div>
  );
}

const STEPS: [string, string][] = [
  ['Connect once', 'Sign one message with a Solana or Cardano wallet. Argus gets a trade-only key: it can place and cancel orders, never withdraw.'],
  ['Give your agent a key', 'Each API key has a per-order and a daily limit. Revoke it any time; running orders stop with it.'],
  ['Your agent sends an order', 'One call: side, size, deadline and the most it will pay. Retries are safe with an Idempotency-Key.'],
  ['Telegraph checks it', 'Independent miners are paid for the price and the liquidity before anything reaches the book.'],
  ['Argus works it as a maker', 'Post-only orders from the live queue, re-checked before any deadline market order. Then a receipt.'],
];

interface Summary { paidRequests: number; spentUsd: number; ordersRefused: number; marketOrdersRefused: number; checks: { total: number }; argusMiner?: { servedRequests: number } }
interface StatsResp { total: { executions: number } }

/** A 4×3 board of order-book glyphs that light up one after another, like orders filling. */
function TileArt() {
  const glyphs = ['ring', 'bars', 'queue', 'check', 'queue', 'ring', 'bars', 'block', 'block', 'check', 'ring', 'bars'];
  const g = (k: string) => {
    switch (k) {
      case 'ring':
        return <svg viewBox="0 0 100 100" className="h-full w-full"><circle cx="50" cy="50" r="38" fill="none" stroke="currentColor" strokeWidth="9" /><circle cx="50" cy="50" r="18" fill="none" stroke="currentColor" strokeWidth="9" /></svg>;
      case 'bars':
        return <svg viewBox="0 0 100 100" className="h-full w-full">{[18, 36, 54, 72].map((y, i) => <rect key={y} x={i % 2 ? 10 : 10} y={y} width={[80, 56, 70, 40][i]} height="9" fill="currentColor" />)}</svg>;
      case 'queue':
        return <svg viewBox="0 0 100 100" className="h-full w-full">{[10, 32, 54].map((x) => <rect key={x} x={x} y="35" width="18" height="30" fill="currentColor" />)}<rect x="76" y="35" width="14" height="30" fill="none" stroke="currentColor" strokeWidth="4" strokeDasharray="5 4" /></svg>;
      case 'check':
        return <svg viewBox="0 0 100 100" className="h-full w-full"><rect x="10" y="10" width="80" height="80" fill="currentColor" /><path d="M30 52 L45 66 L72 36" fill="none" stroke="#07090a" strokeWidth="10" /></svg>;
      default:
        return <svg viewBox="0 0 100 100" className="h-full w-full"><rect x="10" y="10" width="80" height="80" fill="currentColor" /><rect x="50" y="50" width="22" height="22" fill="#07090a" /></svg>;
    }
  };
  return (
    <div className="relative border border-ink-700 bg-ink-900 p-5 sm:p-7">
      <Corners className="bg-maker" />
      <div className="grid grid-cols-4 gap-3 sm:gap-4">
        {glyphs.map((k, i) => (
          <div key={i} className="tile-anim aspect-square text-maker" style={{ animationDelay: `${(i * 7) % 12 * 0.45}s` }}>
            {g(k)}
          </div>
        ))}
      </div>
      <div className="mt-5 flex items-center justify-between border-t border-ink-700 pt-3 font-mono text-[11px] uppercase tracking-[0.14em] text-neutral-500">
        <span>Strike BTC-USD · L3</span>
        <span className="flex items-center gap-1.5 text-maker"><span className="h-1.5 w-1.5 animate-pulseDot rounded-full bg-maker" />live</span>
      </div>
    </div>
  );
}

function Stat({ value, label, href, note }: { value: string; label: string; href: string; note?: string }) {
  return (
    <a href={href} className="group grid gap-1 px-1 py-5 sm:px-6">
      <span className="flex items-baseline gap-2">
        <span className="font-mono text-3xl tracking-tight text-maker num sm:text-4xl">{value}</span>
        <span className="flex items-center gap-1 text-[11px] text-neutral-500"><span className="h-1.5 w-1.5 animate-pulseDot rounded-full bg-maker" />Live</span>
      </span>
      <span className="text-sm text-neutral-400 underline decoration-ink-600 underline-offset-4 group-hover:text-neutral-100">{label} ↗</span>
      {note && <span className="text-xs text-neutral-600">{note}</span>}
    </a>
  );
}

function Journey() {
  const nodes = [
    ['Your agent', 'one API call'],
    ['Argus + Telegraph', '3 paid miners · liquidity'],
    ['Strike book', 'post-only maker orders'],
  ];
  return (
    <div className="relative border border-ink-700 bg-ink-900 p-6">
      <Corners className="bg-maker" size={5} />
      <span className="tag text-neutral-500">Example order</span>
      <div className="relative mx-auto mt-10 max-w-md">
        <div className="absolute left-[8%] right-[8%] top-5 h-px bg-ink-600" />
        <div className="absolute left-[8%] right-[8%] top-5 h-px">
          <span className="travel absolute -top-[5px] h-[11px] w-[11px] -translate-x-1/2 rounded-full bg-maker shadow-[0_0_18px_#2fd39a]" />
        </div>
        <div className="relative grid grid-cols-3 text-center">
          {nodes.map(([t, d], i) => (
            <div key={t} className="grid justify-items-center gap-2">
              <span className={`grid h-10 w-10 place-items-center border ${i === 1 ? 'border-maker bg-maker text-ink' : 'border-ink-600 bg-ink text-neutral-300'} font-mono text-xs`}>{String(i + 1).padStart(2, '0')}</span>
              <span className="text-sm font-medium text-neutral-100">{t}</span>
              <span className="text-xs text-neutral-500">{d}</span>
            </div>
          ))}
        </div>
      </div>
      <p className="mt-10 border-t border-ink-700 pt-4 text-center font-mono text-[11px] text-neutral-500">Median price · liquidity plan · re-check before any market order · public receipt</p>
    </div>
  );
}

const PRODUCTS: { title: string; sub: string; live: boolean; points: string[]; href: string; cta: string }[] = [
  { title: 'Execution engine', sub: 'Maker-first, for agents.', live: true, points: ['Post-only orders from the live L3 queue', 'Never past your price limit', 'A verifiable receipt per run'], href: '#/developers', cta: 'Get API access' },
  { title: 'Telegraph checks', sub: "Never trade on one venue's word.", live: true, points: ['3 independent paid miners, median price', 'Liquidity plan: keep, slow down or refuse', 'Re-check before any market order', 'Sold to agents as a risk check'], href: '#/telegraph', cta: 'See every payment' },
  { title: 'Telegraph miner', sub: 'Strike prices, sold back.', live: true, points: ['CRYPTO_PRICE_USD for BTC, ETH, SOL, XRP, BNB', 'Read from Strike mainnet order books', 'Confidence and plain-language reason'], href: 'https://github.com/softalpha0/Argus/blob/telegraph-s2/telegraph/miner.yaml', cta: 'Miner YAML' },
  { title: 'Three markets', sub: 'BTC, ETH and SOL.', live: true, points: ['BTC-USD, ETH-USD and SOL-USD perps on Strike', 'Each order on its own live L3 book', 'Telegraph price check for each asset'], href: '#/trade', cta: 'Trade now' },
];

const PLACES: { role: string; title: string; id: string; text: string; href: string }[] = [
  { role: 'Buys', title: 'Telegraph network', id: '3 miners per order', text: 'Pays independent miners by x402 for the price and liquidity before every trade.', href: '#/telegraph' },
  { role: 'Sells', title: 'Telegraph miner', id: 'Registration 6262', text: 'CRYPTO_PRICE_USD for BTC, ETH, SOL, XRP and BNB from Strike’s order books. Active and approved.', href: '/telegraph/miner.yaml' },
  { role: 'Sells', title: 'Virtuals ACP', id: 'pre_trade_risk_check', text: 'Other agents commission a risk check for $0.01 and get the verdict with receipts.', href: 'https://app.virtuals.io/acp' },
  { role: 'Identity', title: 'ERC-8004', id: 'Agent #11002', text: 'On Base Sepolia, owned by the wallet that pays Telegraph. Its card lists every service.', href: '/.well-known/agent-registration.json' },
];

const STORY: [string, string, string][] = [
  ['01', 'Built', 'Won the Strike Hackathon with maker-first execution for AI agents on Strike’s live L3 order book: queue-aware orders, receipts, an MCP server and webhooks.'],
  ['02', 'Verified', 'Added Telegraph. Before any order risks money, Argus pays independent miners for the price and the liquidity, and re-checks before every deadline market order.'],
  ['03', 'Two-way', 'Argus now sells what it knows: Strike’s live prices as a Telegraph miner, and its pre-trade risk check to other agents over REST, MCP and Virtuals ACP. It is ERC-8004 agent #11002.'],
  ['04', 'Next', 'More venues behind one API, an on-chain pool venue, and live trading on Strike mainnet.'],
];

export default function Landing() {
  const { market } = useLive();
  const showcase = market?.book?.bids.slice(0, 5).reduce<BookLevel | undefined>((a, l) => (!a || l.orders.length > a.orders.length ? l : a), undefined);
  const [summary, setSummary] = useState<Summary | null>(null);
  const [stats, setStats] = useState<StatsResp | null>(null);
  useEffect(() => {
    api<Summary>('/api/telegraph/summary').then(setSummary).catch(() => undefined);
    api<StatsResp>('/api/stats').then(setStats).catch(() => undefined);
  }, []);

  return (
    <div className="grid gap-24 pb-6 sm:gap-32">
      {/* Hero */}
      <section className="relative grid items-center gap-10 pt-8 lg:grid-cols-[minmax(0,1.1fr)_minmax(0,0.9fr)]">
        <div className="hero-grid pointer-events-none absolute -inset-x-10 -top-10 h-[36rem]" aria-hidden />
        <div className="relative grid gap-7 animate-rise">
          <span className="tag text-maker"><span className="tag-dot bg-maker" /> Paper trading on Strike mainnet · Telegraph testnet</span>
          <h1 className="display text-[2.6rem] leading-[1.02] sm:text-6xl lg:text-[4.4rem]">
            AI agents are becoming <span className="text-maker">traders.</span>
            <span className="mt-4 block text-neutral-400"><span className="text-white">Argus</span> is the execution layer they trust.</span>
          </h1>
          <p className="max-w-[34rem] text-lg leading-8 text-neutral-300">
            Your agent decides. Argus checks the price with independent Telegraph miners, works the order as a maker on Strike’s live book, and returns a receipt you can verify.
          </p>
          <div className="flex flex-wrap gap-4">
            <a href="#/trade" className="btn-sq-primary"><Corners className="bg-ink" size={4} />Start a paper order</a>
            <a href="#/telegraph" className="btn-sq-ghost">See the proof ↗</a>
          </div>
        </div>
        <div className="relative animate-rise"><TileArt /></div>
      </section>

      {/* Live stats */}
      <section className="relative -mt-8 border-y border-ink-700 sm:-mt-12">
        <Crosshairs />
        <div className="grid grid-cols-2 divide-ink-700 lg:grid-cols-4 lg:divide-x">
          <Stat value={market?.mid ? usd(market.mid, 0) : '—'} label="BTC-USD on Strike" href="#/trade" />
          <Stat value={summary ? String(summary.paidRequests) : '—'} label="Paid Telegraph checks" href="#/telegraph" />
          <Stat value={summary ? String(summary.ordersRefused + summary.marketOrdersRefused) : '—'} label="Orders Argus stopped" href="#/telegraph" />
          <Stat value={stats ? String(stats.total.executions) : '—'} label="Orders executed" href="#/stats" />
        </div>
      </section>

      {/* Statement */}
      <section className="grid gap-4">
        <h2 className="display max-w-4xl text-4xl leading-[1.08] sm:text-6xl">
          Exchanges have order books.
          <br />
          <span className="text-maker">Agents have Argus.</span>
        </h2>
      </section>

      {/* Telegraph journey */}
      <section className="grid items-center gap-10 lg:grid-cols-[minmax(0,0.9fr)_minmax(0,1.1fr)]">
        <div className="grid content-start gap-4">
          <span className="tag text-maker"><span className="tag-dot rotate-45 bg-maker" /> Live with Telegraph</span>
          <h2 className="display text-4xl sm:text-5xl">Checked before it trades.</h2>
          <p className="max-w-md leading-7 text-neutral-400">
            Argus won’t risk money on one exchange’s price. It pays three independent Telegraph miners, takes the median, reads the liquidity and plans the order. Every payment has a public receipt.
          </p>
          <a href="#/telegraph" className="w-fit border-b border-neutral-500 pb-1 text-sm text-neutral-200 hover:border-maker hover:text-white">See every payment ↗</a>
        </div>
        <Journey />
      </section>

      {/* Products */}
      <section className="relative grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        {PRODUCTS.map((p) => (
          <div key={p.title} className={`relative grid content-start gap-4 border p-6 ${p.live ? 'border-maker/30 bg-maker/[0.04]' : 'border-ink-700 bg-ink-900'}`}>
            <Status live={p.live} />
            <div>
              <h3 className={`display text-2xl ${p.live ? 'text-maker' : 'text-neutral-200'}`}>{p.title}</h3>
              <p className="mt-1 text-sm text-neutral-400">{p.sub}</p>
            </div>
            <ul className="grid gap-2 font-mono text-[12px] leading-5 text-neutral-400">
              {p.points.map((x) => <li key={x}>— {x}</li>)}
            </ul>
            <a href={p.href} target={p.href.startsWith('http') ? '_blank' : undefined} rel="noreferrer" className={`mt-2 ${p.live ? 'btn-sq-primary' : 'btn-sq-ghost'}`}>
              {p.live && <Corners className="bg-ink" size={4} />}
              {p.cta}
            </a>
          </div>
        ))}
      </section>

      {/* Three products, each shown on its own */}
      <section className="grid gap-6">
        <div className="grid gap-3">
          <span className="tag text-neutral-500">Three products</span>
          <h2 className="display text-4xl sm:text-5xl">Execute. Sell prices. Sell checks.</h2>
        </div>
        <div className="grid gap-4 md:grid-cols-3">
          {[
            { n: '01', title: 'Argus Execution', href: '#/trade', text: 'Maker-first orders on Strike for AI agents, checked by paid Telegraph miners before the order and again before any deadline market order.', meta: 'Paper orders · Strike mainnet book' },
            { n: '02', title: 'Argus Price Miner #6262', href: '#/miner', text: 'A Telegraph miner selling live BTC, ETH, SOL, XRP and BNB prices from Strike’s mainnet order books to any agent on the network.', meta: 'CRYPTO_PRICE_USD · active' },
            { n: '03', title: 'Argus Risk Check', href: '#/agents', text: 'The same pre-trade check, sold to other agents on Virtuals ACP, by x402, REST or MCP, with every receipt checkable before paying.', meta: '11 ACP jobs on Base mainnet' },
          ].map((p) => (
            <a key={p.n} href={p.href} className="group grid content-start gap-2 border border-ink-700 bg-ink-900 p-5 hover:border-maker/50">
              <span className="font-mono text-sm text-maker">{p.n}</span>
              <span className="display text-xl text-neutral-100">{p.title}</span>
              <span className="text-sm leading-6 text-neutral-400">{p.text}</span>
              <span className="tag mt-1 text-neutral-500">{p.meta}</span>
              <span className="text-xs text-neutral-500 group-hover:text-neutral-200">Open →</span>
            </a>
          ))}
        </div>
      </section>

      {/* Where Argus lives */}
      <section className="grid gap-6">
        <div className="grid gap-3">
          <span className="tag text-neutral-500">Find Argus on</span>
          <h2 className="display text-4xl sm:text-5xl">Buyer and seller of intelligence.</h2>
        </div>
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          {PLACES.map((p) => (
            <a key={p.title} href={p.href} target={p.href.startsWith('http') ? '_blank' : undefined} rel="noreferrer" className="group relative grid content-start gap-2 border border-ink-700 bg-ink-900 p-5 hover:border-maker/50">
              <span className="tag text-maker"><span className="tag-dot bg-maker" /> {p.role}</span>
              <span className="display text-xl text-neutral-100">{p.title}</span>
              <span className="font-mono text-sm text-maker">{p.id}</span>
              <span className="text-sm leading-6 text-neutral-400">{p.text}</span>
              <span className="mt-1 text-xs text-neutral-500 group-hover:text-neutral-200">Open ↗</span>
            </a>
          ))}
        </div>
      </section>

      {/* How it works */}
      <section className="grid gap-10">
        <div className="grid gap-3">
          <span className="tag text-neutral-500">How it works</span>
          <h2 className="display text-4xl sm:text-5xl">From one call to a verified fill.</h2>
        </div>
        <div className="grid gap-8 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
          <ol className="grid content-start">
            {STEPS.map(([t, d], i) => (
              <li key={t} className="grid grid-cols-[3.5rem_1fr] gap-2 border-t border-ink-700 py-5 last:border-b">
                <span className="font-mono text-sm text-maker">{String(i + 1).padStart(2, '0')}</span>
                <div>
                  <h3 className="font-medium text-neutral-100">{t}</h3>
                  <p className="mt-1 text-sm leading-6 text-neutral-400">{d}</p>
                </div>
              </li>
            ))}
          </ol>
          <div className="grid content-start gap-4">
            <CodeCard />
            <QueueHero level={showcase} side="buy" />
          </div>
        </div>
      </section>

      {/* Story */}
      <section className="grid gap-6">
        <h2 className="display text-4xl sm:text-5xl">Argus’s story</h2>
        <div>
          {STORY.map(([n, t, d]) => (
            <div key={n} className="grid items-center gap-4 border-t border-ink-700 py-8 last:border-b md:grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)]">
              <div className="flex items-baseline gap-5">
                <span className="display text-7xl leading-none text-maker sm:text-8xl">{n}</span>
                <span className="font-mono text-sm uppercase tracking-[0.16em] text-neutral-400">{t}</span>
              </div>
              <p className="max-w-xl leading-7 text-neutral-400">{d}</p>
            </div>
          ))}
        </div>
      </section>

      {/* Security */}
      <section className="relative grid gap-6 border border-ink-700 bg-ink-900 p-6 md:grid-cols-[minmax(0,1fr)_auto] md:items-center md:p-8">
        <Corners className="bg-ink-600" size={5} />
        <div className="grid gap-2">
          <span className="tag text-neutral-500">Security</span>
          <h2 className="display text-3xl">Your keys, your withdrawals.</h2>
          <p className="max-w-prose text-neutral-400">
            Argus can trade for your account but can never withdraw. Withdrawals always need your own wallet’s signature. Keys are encrypted with AES-256-GCM, API keys are stored only as hashes, and you can revoke access any time.
          </p>
        </div>
        <a href="#/docs/security" className="btn-sq-ghost">Security details</a>
      </section>

      {/* CTA band */}
      <section className="relative border border-maker/40 p-2">
        <div className="relative flex flex-col items-start justify-between gap-6 overflow-hidden bg-maker px-6 py-10 text-ink sm:flex-row sm:items-center sm:px-10">
          <svg aria-hidden viewBox="0 0 400 200" className="pointer-events-none absolute -right-10 -top-6 h-[140%] opacity-15">
            {[0, 1, 2, 3, 4, 5].map((i) => <rect key={i} x={i * 60} y={40 + (i % 3) * 30} width="44" height={120 - (i % 3) * 30} fill="#07090a" />)}
          </svg>
          <h2 className="display relative text-3xl sm:text-4xl">Give your agent an execution layer.</h2>
          <a href="#/developers" className="btn-sq-dark relative"><Corners className="bg-maker" size={4} />Get API access</a>
        </div>
      </section>
    </div>
  );
}
