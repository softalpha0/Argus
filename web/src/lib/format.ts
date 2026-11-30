export const usd = (v: string | number | null | undefined, digits?: number) => {
  if (v === null || v === undefined || v === '') return '—';
  const n = Number(v);
  const d = digits ?? (Math.abs(n) < 1 && n !== 0 ? 4 : 2);
  return `${n < 0 ? '−' : ''}$${Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d })}`;
};
export const num = (v: string | number, digits = 2) => Number(v).toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits });
/** "ETH-USD" -> "ETH". */
export const assetOf = (symbol?: string | null) => (symbol ?? 'BTC-USD').split('-')[0]!.toUpperCase();
/** A size with its asset, e.g. "0.05 ETH". */
export const qty = (v: string | number, symbol?: string | null) => `${Number(v).toLocaleString('en-US', { maximumFractionDigits: 8 })} ${assetOf(symbol)}`;
export const btc = (v: string | number) => `${Number(v).toLocaleString('en-US', { maximumFractionDigits: 8 })} BTC`;
export const pct = (v: string | number, digits = 0) => `${(Number(v) * 100).toFixed(digits)}%`;
export const time = (ts: number) => new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
export const duration = (sec: number) => (sec >= 60 ? `${Math.floor(sec / 60)}m ${String(Math.round(sec % 60)).padStart(2, '0')}s` : `${Math.round(sec)}s`);

/** A price with its own decimals kept (testnet ticks are 0.1), grouped by thousands. */
export const price = (v: string) => {
  const [i, d] = v.split('.');
  const grouped = Number(i).toLocaleString('en-US');
  return d && Number(d) !== 0 ? `${grouped}.${d.replace(/0+$/, '')}` : grouped;
};
