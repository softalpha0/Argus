import { useEffect, useMemo, useState } from 'react';
import { DEFAULT_NODE } from '../lib/telegraph';
import { MINERS_REPO, PART_TWO_MINERS, type MinerGroup, type PartTwoMiner } from '../lib/miners';

interface NodeStatus {
  activation_status: string;
  validation?: { state: string; asked?: number; answered?: number; passed?: number }[];
}

type Statuses = Record<number, NodeStatus | 'unreachable'>;

const GROUPS: ('All' | MinerGroup)[] = ['All', 'Markets', 'On-chain', 'Security', 'World'];
const ext = { target: '_blank', rel: 'noreferrer' } as const;
const linkCls = 'underline underline-offset-2 hover:text-neutral-100';

function Tile({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div className="grid gap-1 rounded-lg border border-ink-700 p-4">
      <span className="eyebrow">{label}</span>
      <span className="font-mono text-2xl tabular-nums text-neutral-100">{value}</span>
      {hint && <span className="text-xs text-neutral-500">{hint}</span>}
    </div>
  );
}

function Badge({ s }: { s: NodeStatus | 'unreachable' | undefined }) {
  if (!s) return <span className="font-mono text-xs text-neutral-500">checking…</span>;
  if (s === 'unreachable') return <span className="font-mono text-xs text-neutral-500">node unreachable</span>;
  const v = s.validation?.[0];
  const active = s.activation_status === 'active';
  const label = active ? (v?.state === 'approved' ? 'live · passed' : `live · ${v?.state ?? 'active'}`) : s.activation_status;
  return (
    <span className={`tag ${active ? 'text-maker' : 'text-queue'}`}>
      <span className={`tag-dot ${active ? 'bg-maker' : 'bg-queue'}`} /> {label}
    </span>
  );
}

type TryResult = { status: number; ms: number; body: unknown } | { error: string };

function Card({ m, status }: { m: PartTwoMiner; status: NodeStatus | 'unreachable' | undefined }) {
  const [result, setResult] = useState<TryResult | null>(null);
  const [busy, setBusy] = useState(false);
  const run = async () => {
    setBusy(true);
    const t0 = performance.now();
    try {
      const r = await fetch(new URL(m.example, location.origin));
      const text = await r.text();
      let body: unknown = text;
      try {
        body = JSON.parse(text);
      } catch {
        /* plain text */
      }
      setResult({ status: r.status, ms: Math.round(performance.now() - t0), body });
    } catch (e) {
      setResult({ error: (e as Error).message });
    } finally {
      setBusy(false);
    }
  };
  const answer = result && 'body' in result && typeof result.body === 'object' && result.body ? (result.body as Record<string, unknown>) : null;
  const sentence = answer ? (['answer', 'brief', 'error'].map((k) => answer[k]).find((v): v is string => typeof v === 'string') ?? null) : null;

  return (
    <article className="grid min-w-0 content-start gap-3 rounded-lg border border-ink-700 p-4">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="grid gap-0.5">
          <h3 className="font-medium text-neutral-100">
            {m.name} <span className="font-mono text-sm text-neutral-500">#{m.id}</span>
          </h3>
          <span className="font-mono text-xs text-neutral-400">{m.intent}</span>
        </div>
        <Badge s={status} />
      </div>
      <p className="text-sm leading-6 text-neutral-300">{m.about}</p>
      <code className="block overflow-x-auto whitespace-nowrap rounded bg-ink-800 px-2 py-1 font-mono text-xs text-neutral-400">
        GET {m.example}
      </code>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-sm">
        <button onClick={() => void run()} disabled={busy} className="rounded-md bg-maker px-3 py-1 text-sm font-medium text-ink hover:bg-[#4ce3ae] disabled:opacity-60">
          {busy ? 'Asking…' : 'Try it'}
        </button>
        <a className={`${linkCls} text-neutral-400`} href={new URL(m.example, location.origin).href} {...ext}>Raw JSON ↗</a>
        <a className={`${linkCls} text-neutral-400`} href={`/telegraph/${m.yaml}`} {...ext}>YAML</a>
        <a className={`${linkCls} text-neutral-400`} href={`${MINERS_REPO}/tree/main/miners/${m.folder}`} {...ext}>Code</a>
        <a className={`${linkCls} text-neutral-400`} href={`${DEFAULT_NODE}/api/miners/${m.id}`} {...ext}>Registry</a>
      </div>
      {result && (
        <div className="grid gap-2 rounded border border-ink-700 bg-ink-900 p-3 text-xs">
          {'error' in result ? (
            <span className="text-red-400">Request failed: {result.error}</span>
          ) : (
            <>
              <span className="font-mono text-neutral-500">
                HTTP {result.status} · {result.ms} ms
              </span>
              {sentence && <p className="text-sm leading-6 text-neutral-200">{sentence}</p>}
              <details>
                <summary className="cursor-pointer text-neutral-500">Full answer</summary>
                <pre className="mt-2 max-h-72 overflow-auto whitespace-pre-wrap break-words font-mono text-neutral-400">
                  {typeof result.body === 'string' ? result.body : JSON.stringify(result.body, null, 2)}
                </pre>
              </details>
            </>
          )}
        </div>
      )}
    </article>
  );
}

/** Argus's Part 2 Telegraph miners: every one, with live registry status and a button that asks it. */
export default function Miners() {
  const [statuses, setStatuses] = useState<Statuses>({});
  const [group, setGroup] = useState<'All' | MinerGroup>('All');
  const [q, setQ] = useState('');

  useEffect(() => {
    let live = true;
    for (const m of PART_TWO_MINERS) {
      fetch(`${DEFAULT_NODE}/api/miners/${m.id}`)
        .then((r) => r.json())
        .then((b: { miner?: NodeStatus }) => live && setStatuses((s) => ({ ...s, [m.id]: b.miner ?? 'unreachable' })))
        .catch(() => live && setStatuses((s) => ({ ...s, [m.id]: 'unreachable' })));
    }
    return () => {
      live = false;
    };
  }, []);

  const known = Object.values(statuses).filter((s): s is NodeStatus => s !== 'unreachable');
  const active = known.filter((s) => s.activation_status === 'active').length;
  const passed = known.filter((s) => s.validation?.[0]?.state === 'approved').length;
  const done = Object.keys(statuses).length === PART_TWO_MINERS.length;

  const shown = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return PART_TWO_MINERS.filter(
      (m) => (group === 'All' || m.group === group) && (!needle || `${m.name} ${m.intent} ${m.about} ${m.id}`.toLowerCase().includes(needle)),
    );
  }, [group, q]);

  return (
    <div className="grid min-w-0 grid-cols-1 gap-6">
      <header className="grid gap-2">
        <span className="eyebrow">Telegraph Miners track · Part 2</span>
        <h1 className="text-2xl font-semibold tracking-tight">Argus Miners</h1>
        <p className="max-w-3xl text-sm leading-6 text-neutral-400">
          {PART_TWO_MINERS.length} Telegraph miners that answer from primary public sources: exchanges, central banks, chain nodes, government registers, scoreboards and threat
          feeds. No API keys, and no AI model makes up the figures. When a source can't answer, the miner says so instead of guessing. Press <span className="text-neutral-200">Try it</span>{' '}
          on any card to ask it now.
        </p>
        <p className="text-sm text-neutral-400">
          Code, one folder per miner:{' '}
          <a className={`font-mono ${linkCls}`} href={MINERS_REPO} {...ext}>
            softalpha0/argus-miners
          </a>
        </p>
      </header>

      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Tile label="Miners" value={String(PART_TWO_MINERS.length)} hint="registered on Telegraph" />
        <Tile label="Active on Telegraph" value={done || active ? String(active) : '…'} hint="read live from the node" />
        <Tile label="Passed validation" value={done || passed ? String(passed) : '…'} hint="the rest came back inconclusive and are active" />
        <Tile label="API keys needed" value="none" hint="each one is a plain GET" />
      </div>

      <div className="flex flex-wrap items-center gap-2">
        {GROUPS.map((g) => (
          <button
            key={g}
            onClick={() => setGroup(g)}
            className={`rounded-md px-3 py-1.5 text-sm ${group === g ? 'bg-ink-800 text-neutral-100' : 'text-neutral-400 hover:text-neutral-100'}`}
          >
            {g}
            <span className="ml-1.5 font-mono text-xs text-neutral-500">{g === 'All' ? PART_TWO_MINERS.length : PART_TWO_MINERS.filter((m) => m.group === g).length}</span>
          </button>
        ))}
        <input
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder="Search by name, intent or ID"
          aria-label="Search miners"
          className="ml-auto w-full rounded-md border border-ink-700 bg-ink-900 px-3 py-1.5 text-sm text-neutral-200 placeholder:text-neutral-600 sm:w-64"
        />
      </div>

      <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
        {shown.map((m) => (
          <Card key={m.id} m={m} status={statuses[m.id]} />
        ))}
        {shown.length === 0 && <p className="text-sm text-neutral-500">No miner matches that search.</p>}
      </div>

      <section className="grid gap-2 rounded-lg border border-ink-700 p-4 text-sm leading-6 text-neutral-300">
        <h2 className="text-sm uppercase tracking-wider text-neutral-500">Check it yourself</h2>
        <ul className="grid list-disc gap-1 pl-5">
          <li>
            Each miner's registration, status and validation result: <span className="font-mono">GET {DEFAULT_NODE}/api/miners/&lt;id&gt;</span> (the Registry link on each card).
          </li>
          <li>Each YAML is served at the URL Telegraph fetches it from, and its sha256 matches the registry's yaml_hash. The repo's tests check that for all {PART_TWO_MINERS.length}.</li>
          <li>
            Run them yourself: clone{' '}
            <a className={linkCls} href={MINERS_REPO} {...ext}>
              argus-miners
            </a>
            , then <code className="rounded bg-ink-800 px-1">npm install && npm test && npm run dev</code>.
          </li>
        </ul>
        <p className="text-neutral-400">
          Argus's first miner, the Strike price miner, has <a href="#/miner" className={linkCls}>its own page</a>.
        </p>
      </section>
    </div>
  );
}
