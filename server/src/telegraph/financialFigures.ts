/**
 * The specific reported figure a FINANCIAL_DATA question asks for ("AT&T's total assets at year-end 2024",
 * "LTC's revenue change between 2023 and 2024", "Infinity Natural Resources' cash balance"), from the company's
 * reported financial statements via Yahoo Finance's fundamentals timeseries. The answer sentence leads the
 * miner's metrics so the requested figure is the first thing read.
 */

const YAHOO_FUND = 'https://query1.finance.yahoo.com/ws/fundamentals-timeseries/v1/finance/timeseries';
const UA = 'Mozilla/5.0 (compatible; ArgusMiner/1.0)';

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

export interface Ask {
  metric?: string;
  period?: string;
  question?: string;
}

interface MetricDef {
  label: string;
  /** Yahoo timeseries names without the annual/quarterly prefix, first non-empty wins. */
  series: string[];
  /** Balance-sheet items are a level at a date; flows are totals over a fiscal year. */
  kind: 'balance' | 'flow';
  per_share?: boolean;
}

// Order matters: the more specific phrase must be tested before the general one ("free cash flow" before "cash").
const METRICS: [RegExp, MetricDef][] = [
  [/free cash ?flow/, { label: 'Free cash flow', series: ['FreeCashFlow'], kind: 'flow' }],
  [/operating cash ?flow|cash (flow )?from operations/, { label: 'Operating cash flow', series: ['OperatingCashFlow'], kind: 'flow' }],
  [/cap(ital )?ex|capital expenditure/, { label: 'Capital expenditure', series: ['CapitalExpenditure'], kind: 'flow' }],
  [/dividends? paid/, { label: 'Dividends paid', series: ['CashDividendsPaid'], kind: 'flow' }],
  [/cash (and|&) short[- ]term investments/, { label: 'Cash and short-term investments', series: ['CashCashEquivalentsAndShortTermInvestments'], kind: 'balance' }],
  [/\bcash\b/, { label: 'Cash and cash equivalents', series: ['CashAndCashEquivalents', 'CashCashEquivalentsAndShortTermInvestments'], kind: 'balance' }],
  [/total assets|\bassets\b/, { label: 'Total assets', series: ['TotalAssets'], kind: 'balance' }],
  [/total liabilities|\bliabilities\b/, { label: 'Total liabilities', series: ['TotalLiabilitiesNetMinorityInterest'], kind: 'balance' }],
  [/net debt/, { label: 'Net debt', series: ['NetDebt'], kind: 'balance' }],
  [/\bdebt\b|borrowings/, { label: 'Total debt', series: ['TotalDebt'], kind: 'balance' }],
  [/(shareholders?|stockholders?)['’]? equity|book value|total equity|\bequity\b/, { label: "Shareholders' equity", series: ['StockholdersEquity', 'TotalEquityGrossMinorityInterest'], kind: 'balance' }],
  [/shares (outstanding|on issue)|share count/, { label: 'Shares outstanding', series: ['OrdinarySharesNumber', 'ShareIssued'], kind: 'balance' }],
  [/\beps\b|earnings per share/, { label: 'Diluted EPS', series: ['DilutedEPS', 'BasicEPS'], kind: 'flow', per_share: true }],
  [/gross (profit|margin)/, { label: 'Gross profit', series: ['GrossProfit'], kind: 'flow' }],
  [/operating (income|profit)|\bebit\b/, { label: 'Operating income', series: ['OperatingIncome'], kind: 'flow' }],
  [/ebitda/, { label: 'EBITDA', series: ['EBITDA', 'NormalizedEBITDA'], kind: 'flow' }],
  [/net (income|profit|loss|earnings)|\bprofit\b|\bearnings\b/, { label: 'Net income', series: ['NetIncome', 'NetIncomeCommonStockholders'], kind: 'flow' }],
  [/revenue|\bsales\b|turnover|top[- ]line/, { label: 'Revenue', series: ['TotalRevenue', 'OperatingRevenue'], kind: 'flow' }],
  [/interest expense/, { label: 'Interest expense', series: ['InterestExpense'], kind: 'flow' }],
  [/r ?& ?d|research and development/, { label: 'Research and development', series: ['ResearchAndDevelopment'], kind: 'flow' }],
];

export function findMetric(text: string): MetricDef | null {
  const t = text.toLowerCase();
  for (const [re, def] of METRICS) if (re.test(t)) return def;
  return null;
}

export function findYears(text: string): number[] {
  const ys = [...text.matchAll(/\b(?:fy\s?)?((?:19|20)\d{2})\b/gi)].map((m) => Number(m[1]));
  return [...new Set(ys)].sort((a, b) => a - b);
}

const fmt = (x: number, perShare: boolean, cur: string) => {
  const sign = x < 0 ? '-' : '';
  const a = Math.abs(x);
  const body = perShare ? a.toFixed(2) : a >= 1e12 ? `${(a / 1e12).toFixed(2)}T` : a >= 1e9 ? `${(a / 1e9).toFixed(2)}B` : a >= 1e6 ? `${(a / 1e6).toFixed(2)}M` : a >= 1e3 ? `${(a / 1e3).toFixed(1)}K` : a.toFixed(0);
  return `${sign}${cur} ${body}`;
};

interface Point {
  asOf: string;
  v: number;
  cur: string;
}

export interface Requested {
  metric: string;
  periods: { fiscal_year_end: string; value: number; currency: string; period: 'annual' | 'quarter' }[];
  change?: { abs: number; pct: number | null };
  sentence: string;
}

export class FinancialFigures {
  constructor(
    private readonly fetchFn: Fetch,
    private readonly now: () => number = Date.now,
  ) {}

  private async series(symbol: string, names: string[]): Promise<Record<string, Point[]>> {
    const now = Math.floor(this.now() / 1000);
    const types = names.flatMap((n) => [`annual${n}`, `quarterly${n}`]).join(',');
    const r = await this.fetchFn(`${YAHOO_FUND}/${encodeURIComponent(symbol)}?type=${types}&period1=${now - 12 * 365 * 86400}&period2=${now}`, {
      headers: { 'user-agent': UA, accept: 'application/json' },
      signal: AbortSignal.timeout(8000),
    });
    if (r.status !== 200) return {};
    const body = (await r.json().catch(() => null)) as { timeseries?: { result?: Record<string, unknown>[] } } | null;
    const out: Record<string, Point[]> = {};
    for (const x of body?.timeseries?.result ?? []) {
      const t = (x.meta as { type?: string[] })?.type?.[0];
      if (!t) continue;
      const pts = ((x[t] as { asOfDate?: string; currencyCode?: string; reportedValue?: { raw?: number } }[] | undefined) ?? [])
        .filter((p) => p && typeof p.reportedValue?.raw === 'number' && p.asOfDate)
        .map((p) => ({ asOf: p.asOfDate!, v: p.reportedValue!.raw!, cur: p.currencyCode ?? 'USD' }))
        .sort((a, b) => a.asOf.localeCompare(b.asOf));
      if (pts.length) out[t] = pts;
    }
    return out;
  }

  /**
   * The figure the question asks for, or null when it names no figure we know (price and market cap questions are
   * already answered by the rest of the miner). Throws only on programming errors; upstream trouble returns a note.
   */
  async answer(symbol: string, company: string, ask: Ask): Promise<Requested | { note: string } | null> {
    const text = [ask.metric, ask.question].filter(Boolean).join(' ');
    const def = text ? findMetric(text) : null;
    if (!def) return null;
    const years = findYears([ask.period, ask.question].filter(Boolean).join(' '));
    const wantsChange = /change|grow|growth|increase|decrease|decline|compare|versus|\bvs\.?\b|from .* to /i.test(text) || years.length >= 2;

    let s: Record<string, Point[]>;
    try {
      s = await this.series(symbol, def.series);
    } catch {
      return { note: `${def.label} for ${company} was asked for, but the financial statements could not be fetched just now.` };
    }
    const pick = (prefix: 'annual' | 'quarterly') => def.series.map((n) => s[`${prefix}${n}`]).find((p) => p && p.length) ?? [];
    const annual = pick('annual');
    const quarterly = pick('quarterly');
    if (!annual.length && !quarterly.length) return { note: `${def.label} for ${company} was asked for, but no reported figure is available for it.` };

    const fyOf = (p: Point) => Number(p.asOf.slice(0, 4));
    const at = (y: number) => annual.find((p) => fyOf(p) === y);
    const cur0 = (annual[0] ?? quarterly[0])!.cur;
    const f = (x: number, cur = cur0) => fmt(x, !!def.per_share, cur);
    const row = (p: Point, period: 'annual' | 'quarter') => ({ fiscal_year_end: p.asOf, value: p.v, currency: p.cur, period });
    const pctCh = (a: number, b: number) => (b !== 0 ? Math.round(((a - b) / Math.abs(b)) * 10000) / 100 : null);
    const what = def.kind === 'balance' ? 'at fiscal year-end' : 'for the fiscal year ended';

    if (wantsChange) {
      let from: Point | undefined;
      let to: Point | undefined;
      if (years.length >= 2) {
        from = at(years[0]!);
        to = at(years[years.length - 1]!);
      } else if (years.length === 1) {
        to = at(years[0]!);
        from = to ? at(years[0]! - 1) : undefined;
      } else {
        to = annual[annual.length - 1];
        from = annual[annual.length - 2];
      }
      if (from && to) {
        const abs = to.v - from.v;
        const p = pctCh(to.v, from.v);
        return {
          metric: def.label,
          periods: [row(from, 'annual'), row(to, 'annual')],
          change: { abs, pct: p },
          sentence: `${company}: ${def.label.toLowerCase()} ${what} ${from.asOf} was ${f(from.v, from.cur)}, and ${what} ${to.asOf} ${f(to.v, to.cur)}, a change of ${abs >= 0 ? '+' : ''}${f(abs, to.cur)}${p === null ? '' : ` (${p >= 0 ? '+' : ''}${p.toFixed(2)}%)`}.`,
        };
      }
    }

    if (years.length) {
      const y = years[years.length - 1]!;
      const p = at(y);
      if (p) return { metric: def.label, periods: [row(p, 'annual')], sentence: `${company}: ${def.label.toLowerCase()} ${what} ${p.asOf} (fiscal ${y}) was ${f(p.v, p.cur)}.` };
      const have = annual.map((x) => x.asOf.slice(0, 4)).join(', ');
      return { note: `${def.label} for ${company} in ${y} was asked for, but the reported years available are ${have || 'none'}.` };
    }

    // No year named: the latest annual figure, and for balance-sheet items the latest quarter too if it is newer.
    const lastA = annual[annual.length - 1];
    const lastQ = quarterly[quarterly.length - 1];
    const parts: string[] = [];
    const periods: Requested['periods'] = [];
    if (def.kind === 'balance' && lastQ && (!lastA || lastQ.asOf > lastA.asOf)) {
      parts.push(`${def.label} was ${f(lastQ.v, lastQ.cur)} at ${lastQ.asOf} (latest quarterly report)`);
      periods.push(row(lastQ, 'quarter'));
    }
    if (lastA) {
      parts.push(`${parts.length ? 'and ' : `${def.label} `}${def.kind === 'balance' ? 'was' : 'for the fiscal year ended'} ${def.kind === 'balance' ? `${f(lastA.v, lastA.cur)} at fiscal year-end ${lastA.asOf}` : `${lastA.asOf} was ${f(lastA.v, lastA.cur)}`}`);
      periods.push(row(lastA, 'annual'));
    }
    return { metric: def.label, periods, sentence: `${company}: ${parts.join(', ')}.` };
  }
}
