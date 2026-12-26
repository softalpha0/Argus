import { describe, expect, it } from 'vitest';
import { FinancialFigures, findMetric, findYears } from '../src/telegraph/financialFigures.js';

const ts = (series: Record<string, [string, number][]>) =>
  (async () =>
    new Response(
      JSON.stringify({
        timeseries: {
          result: Object.entries(series).map(([t, pts]) => ({ meta: { type: [t] }, [t]: pts.map(([d, v]) => ({ asOfDate: d, currencyCode: 'USD', reportedValue: { raw: v } })) })),
        },
      }),
      { status: 200 },
    )) as unknown as (url: string) => Promise<Response>;

describe('question parsing', () => {
  it('finds the figure, checking specific phrases before general ones', () => {
    expect(findMetric("Infinity Natural Resources' cash balance")?.label).toBe('Cash and cash equivalents');
    expect(findMetric('free cash flow in 2024')?.label).toBe('Free cash flow');
    expect(findMetric("AT&T's year-end total assets")?.label).toBe('Total assets');
    expect(findMetric('revenue change between 2023 and 2024')?.label).toBe('Revenue');
    expect(findMetric('net income')?.label).toBe('Net income');
    expect(findMetric('market cap')).toBeNull();
    expect(findYears('between 2023 and FY2024, not 1850')).toEqual([2023, 2024]);
  });
});

describe('FinancialFigures', () => {
  it('gives a balance-sheet figure at the fiscal year-end asked', async () => {
    const f = new FinancialFigures(ts({ annualTotalAssets: [['2023-12-31', 407.06e9], ['2024-12-31', 394.795e9], ['2025-12-31', 420.198e9]] }));
    const r = await f.answer('T', 'AT&T Inc.', { metric: 'total assets', question: "What were AT&T's total assets at year-end 2024?" });
    expect(r && 'sentence' in r && r.sentence).toBe('AT&T Inc.: total assets at fiscal year-end 2024-12-31 (fiscal 2024) was USD 394.80B.');
  });

  it('gives the change between two years, falling back to operating revenue', async () => {
    const f = new FinancialFigures(ts({ annualTotalRevenue: [], annualOperatingRevenue: [['2023-12-31', 197.244e6], ['2024-12-31', 209.847e6]] }));
    const r = await f.answer('LTC', 'LTC Properties, Inc.', { metric: 'revenue change', period: '2023-2024' });
    expect(r && 'change' in r && r.change).toEqual({ abs: 209.847e6 - 197.244e6, pct: 6.39 });
    expect(r && 'sentence' in r && r.sentence).toContain('a change of +USD 12.60M (+6.39%)');
  });

  it('gives the latest quarter and year-end for a balance with no year named', async () => {
    const f = new FinancialFigures(ts({ annualCashAndCashEquivalents: [['2025-12-31', 2.849e6]], quarterlyCashAndCashEquivalents: [['2026-09-30', 26.176e6]] }));
    const r = await f.answer('INR', 'Infinity Natural Resources', { metric: 'cash balance' });
    expect(r && 'sentence' in r && r.sentence).toBe(
      'Infinity Natural Resources: Cash and cash equivalents was USD 26.18M at 2026-09-30 (latest quarterly report), and was USD 2.85M at fiscal year-end 2025-12-31.',
    );
  });

  it('says so when the year is not reported, and returns null when no figure is asked', async () => {
    const f = new FinancialFigures(ts({ annualNetIncome: [['2024-12-31', 1e9]] }));
    const r = await f.answer('X', 'X Corp', { metric: 'net income', period: '2019' });
    expect(r && 'note' in r && r.note).toContain('reported years available are 2024');
    expect(await f.answer('X', 'X Corp', { metric: 'share price' })).toBeNull();
  });
});
