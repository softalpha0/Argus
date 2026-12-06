import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import type { Execution, Market } from './types';

interface LiveState {
  /** The primary market (BTC-USD). */
  market: Market | null;
  /** Every market the server follows, by symbol. */
  markets: Record<string, Market>;
  connected: boolean;
  executions: Record<string, Execution>;
}

const Ctx = createContext<LiveState>({ market: null, markets: {}, connected: false, executions: {} });

/** One websocket to /live for the whole app; reconnects with backoff. */
export function LiveProvider({ children }: { children: ReactNode }) {
  const [markets, setMarkets] = useState<Record<string, Market>>({});
  const [connected, setConnected] = useState(false);
  const [executions, setExecutions] = useState<Record<string, Execution>>({});
  const retry = useRef(1000);

  useEffect(() => {
    let ws: WebSocket | null = null;
    let timer: number | undefined;
    let stopped = false;
    const connect = () => {
      const proto = location.protocol === 'https:' ? 'wss' : 'ws';
      ws = new WebSocket(`${proto}://${location.host}/live`);
      ws.onopen = () => {
        setConnected(true);
        retry.current = 1000;
      };
      ws.onmessage = (ev) => {
        let msg: { type: string; market?: Market; execution?: Execution };
        try {
          msg = JSON.parse(ev.data as string);
        } catch {
          return;
        }
        if (msg.type === 'market' && msg.market) {
          const m = msg.market;
          setMarkets((prev) => ({ ...prev, [m.symbol ?? 'BTC-USD']: m }));
        }
        else if (msg.type === 'execution' && msg.execution) {
          const e = msg.execution;
          setExecutions((prev) => ({ ...prev, [e.id]: e }));
        }
      };
      ws.onclose = () => {
        setConnected(false);
        ws = null;
        if (stopped || document.hidden) return;
        timer = window.setTimeout(connect, retry.current);
        retry.current = Math.min(retry.current * 2, 15000);
      };
    };
    // Hidden tabs drop the socket (no bandwidth while nobody is looking) and reconnect when shown again.
    const onVisibility = () => {
      if (document.hidden) {
        window.clearTimeout(timer);
        if (ws && ws.readyState <= 1) {
          ws.onclose = null;
          ws.close();
          ws = null;
          setConnected(false);
        }
      } else if (!ws) {
        retry.current = 1000;
        connect();
      }
    };
    document.addEventListener('visibilitychange', onVisibility);
    if (!document.hidden) connect();
    return () => {
      stopped = true;
      document.removeEventListener('visibilitychange', onVisibility);
      window.clearTimeout(timer);
      ws?.close();
    };
  }, []);

  const market = markets['BTC-USD'] ?? Object.values(markets)[0] ?? null;
  return <Ctx.Provider value={{ market, markets, connected, executions }}>{children}</Ctx.Provider>;
}

export const useLive = () => useContext(Ctx);
