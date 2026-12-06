import { useEffect, useState } from 'react';
import { api } from '../lib/api';
import { DEFAULT_NODE, type LedgerSummary } from '../lib/telegraph';

const MINER_ID = '6262';

interface NodeMiner {
  registration_id: number;
  slug: string;
  activation_status: string;
  supported_intents: string[];
  yaml_hash: string;
  min_price_usdc: number;
  updated_at?: string;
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

/** Product page for Argus Price Miner, Telegraph miner #6262 (Miners track). */
export default function Miner() {
  const [summary, setSummary] = useState<LedgerSummary | null>(null);
  const [node, setNode] = useState<NodeMiner | null | 'unreachable'>(null);

  useEffect(() => {
    const load = () => api<LedgerSummary>('/api/telegraph/summary').then(setSummary).catch(() => undefined);
    void load();
    fetch(`${DEFAULT_NODE}/api/miners/${MINER_ID}`)
      .then((r) => r.json())
      .then((b: { miner?: NodeMiner }) => setNode(b.miner ?? 'unreachable'))
      .catch(() => setNode('unreachable'));
    const t = window.setInterval(load, 30_000);
    return () => window.clearInterval(t);
  }, []);

  const m = summary?.argusMiner;
  const bySymbol = Object.entries(m?.bySymbol ?? {}).sort((a, b) => b[1] - a[1]);
  const total = bySymbol.reduce((a, [, n]) => a + n, 0) || 1;
  const status = node && node !== 'unreachable' ? node.activation_status : null;

  return (
    <div className="grid gap-6">
      <header className="grid gap-2">
        <span className="eyebrow">Product 2 of 3 · Telegraph Miners track · testnet</span>
        <h1 className="text-2xl font-semibold tracking-tight">Argus Price Miner (#{MINER_ID})</h1>
        <p className="max-w-3xl text-sm leading-6 text-neutral-400">
          A Telegraph miner for <span className="font-mono text-neutral-200">CRYPTO_PRICE_USD</span>. It sells the live USD price of BTC, ETH, SOL, XRP and BNB, read from Strike
          Finance's mainnet perpetual order books: the mid of the best bid and ask, with the spread, the time, a confidence score and a plain-language explanation. That's a
          derivatives-venue source, different from the spot-exchange miners on the network. Any agent on Telegraph can buy it for $0.01 a request.
        </p>
      </header>

      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Tile
          label="Status on Telegraph"
          value={status ?? (node === 'unreachable' ? 'see node ↗' : '…')}
          hint={status ? `read live from the node · ${node && node !== 'unreachable' ? node.supported_intents.join(', ') : ''}` : 'GET /api/miners/6262 on the Telegraph node'}
        />
        <Tile label="Paid requests served" value={m ? String(m.servedRequests) : '…'} hint={m?.lastServedAt ? `last ${new Date(m.lastServedAt).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}` : 'routed by the Telegraph network'} />
        <Tile label="Refused, never guessed" value={m ? String(m.failedRequests ?? 0) : '…'} hint="stale, crossed or unsupported: HTTP 503 or 400" />
        <Tile label="Price per request" value={node && node !== 'unreachable' ? `$${(node.min_price_usdc / 1e6).toFixed(2)}` : '$0.01'} hint="x402, test USDC on Base Sepolia" />
      </div>

      {bySymbol.length > 0 && (
        <section className="grid gap-3 rounded-lg border border-ink-700 p-4">
          <h2 className="text-sm uppercase tracking-wider text-neutral-500">Requests served, by asset</h2>
          <div className="grid gap-2">
            {bySymbol.map(([sym, n]) => (
              <div key={sym} className="grid grid-cols-[3.5rem_1fr_3rem] items-center gap-3 text-sm">
                <span className="font-mono text-neutral-300">{sym}</span>
                <div className="h-2 rounded bg-ink-800">
                  <div className="h-2 rounded bg-maker" style={{ width: `${(n / total) * 100}%` }} />
                </div>
                <span className="text-right font-mono tabular-nums text-neutral-400">{n}</span>
              </div>
            ))}
          </div>
        </section>
      )}

      <section className="grid gap-3 rounded-lg border border-ink-700 p-4 text-sm leading-6 text-neutral-300">
        <h2 className="text-sm uppercase tracking-wider text-neutral-500">How it answers</h2>
        <ol className="grid list-decimal gap-1 pl-5">
          <li>Telegraph routes a paid <span className="font-mono">CRYPTO_PRICE_USD</span> request to Argus with the miner's API key.</li>
          <li>BTC comes from Argus's own live, in-sequence L3 book; the other assets from Strike's public L3 snapshot, cached for 1.5 s. Always mainnet prices.</li>
          <li>The answer carries <span className="font-mono">price_usd</span>, best bid and ask, <span className="font-mono">spread_bps</span>, <span className="font-mono">as_of</span>, <span className="font-mono">confidence</span> and an explanation.</li>
          <li>A one-sided, crossed or stale book is refused (HTTP 503), an unknown asset too (400). Confidence drops for a wide, old or resyncing book.</li>
        </ol>
        <p className="text-neutral-400">Argus never buys from its own miner during its own price checks, so it can't vouch for itself.</p>
      </section>

      <section className="grid gap-3 rounded-lg border border-ink-700 p-4 text-sm leading-6 text-neutral-300">
        <h2 className="text-sm uppercase tracking-wider text-neutral-500">Who buys it</h2>
        <ul className="grid list-disc gap-1 pl-5">
          <li>Any agent on the Telegraph network asking for a crypto price, routed by Telegraph.</li>
          <li>
            <a className="underline underline-offset-2 hover:text-neutral-100" href="https://github.com/Jennycruzy/moneyowed" target="_blank" rel="noreferrer">MONEY OWED</a>, another team's app, buys prices from miner #{MINER_ID} for bills paid in crypto (
            <a className="underline underline-offset-2 hover:text-neutral-100" href="https://github.com/Jennycruzy/moneyowed/commit/9bfe0ed" target="_blank" rel="noreferrer">their integration</a>).
          </li>
        </ul>
      </section>

      <section className="grid gap-2 rounded-lg border border-ink-700 p-4 text-sm">
        <h2 className="text-sm uppercase tracking-wider text-neutral-500">Check it yourself</h2>
        <ul className="grid gap-1 text-neutral-300">
          <li>
            Registration on the node:{' '}
            <a className="font-mono underline underline-offset-2 hover:text-neutral-100" href={`${DEFAULT_NODE}/api/miners/${MINER_ID}`} target="_blank" rel="noreferrer">/api/miners/{MINER_ID}</a>
          </li>
          <li>
            Miner YAML (its hash is registered on-chain): <a className="font-mono underline underline-offset-2 hover:text-neutral-100" href="/telegraph/miner.yaml">/telegraph/miner.yaml</a>
            {node && node !== 'unreachable' && <span className="ml-2 font-mono text-xs text-neutral-500">sha256 {node.yaml_hash.slice(0, 10)}…</span>}
          </li>
          <li>
            Health: <a className="font-mono underline underline-offset-2 hover:text-neutral-100" href="/telegraph/miner/health">/telegraph/miner/health</a> · live counters:{' '}
            <a className="font-mono underline underline-offset-2 hover:text-neutral-100" href="/api/telegraph/summary">/api/telegraph/summary</a> (<span className="font-mono">argusMiner</span>)
          </li>
          <li>
            Buy one answer: <code className="rounded bg-ink-800 px-1">npm run telegraph:ask -w server -- BTC --miner {MINER_ID}</code>
          </li>
        </ul>
      </section>

      <p className="text-xs text-neutral-500">
        Part of Argus. The other two products: <a href="#/trade" className="underline">Argus Execution</a> (uses Telegraph before every order) and{' '}
        <a href="#/agents" className="underline">Argus Risk Check</a> (sold to other agents).
      </p>
    </div>
  );
}
