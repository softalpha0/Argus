import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import pino from 'pino';
import { Decimal } from 'decimal.js';
import { ExecutionManager } from '../src/engine/ExecutionManager.js';
import { FileDocStore } from '../src/db/DocStore.js';
import { Store } from '../src/store/Store.js';
import { loadConfig } from '../src/config.js';
import { parseExecutionBody } from '../src/api/routes.js';
import { marketOf, type MarketData } from '../src/exchange/Exchange.js';
import type { PriceCheck, TelegraphCheck } from '../src/telegraph/Telegraph.js';
import type { ExecutionParams } from '../src/engine/Execution.js';
import { fakeExchange } from './helpers.js';

const NOW = Date.UTC(2026, 10, 30, 21);
const log = pino({ level: 'silent' });
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'argus-mkts-'));

/** A fake exchange following BTC-USD (primary) and ETH-USD, each with its own book. */
function twoMarkets() {
  const btc = fakeExchange({ now: NOW });
  const eth = fakeExchange({ now: NOW });
  Object.assign(eth.market, { symbol: 'ETH-USD' });
  const exchange = { ...btc, markets: new Map<string, MarketData>([['BTC-USD', btc.market], ['ETH-USD', eth.market]]) };
  return { exchange, btc, eth };
}

const params = (over: Partial<ExecutionParams> = {}): ExecutionParams => ({
  mode: 'paper', side: 'buy', size: new Decimal('0.001'), deadlineSec: 60, maxSlippageBps: 10, preset: 'balanced', fallback: 'cancel', ...over,
});

describe('markets', () => {
  it('follows BTC, ETH and SOL by default, with SYMBOL first', () => {
    expect(loadConfig({}).symbols).toEqual(['BTC-USD', 'ETH-USD', 'SOL-USD']);
    expect(loadConfig({ SYMBOL: 'ETH-USD', SYMBOLS: 'BTC-USD,eth-usd' }).symbols).toEqual(['ETH-USD', 'BTC-USD']);
  });

  it('reads the market from an order body', () => {
    expect(parseExecutionBody({ side: 'buy', size: '1', symbol: 'eth' }).symbol).toBe('ETH-USD');
    expect(parseExecutionBody({ side: 'buy', size: '1', symbol: 'SOL-USD' }).symbol).toBe('SOL-USD');
    expect(parseExecutionBody({ side: 'buy', size: '1' }).symbol).toBeUndefined();
    expect(() => parseExecutionBody({ side: 'buy', size: '1', symbol: 'ETH/../x' })).toThrow(/symbol/);
  });

  it('finds a market by symbol, the primary by default', () => {
    const { exchange, eth } = twoMarkets();
    expect(marketOf(exchange, null)).toBe(exchange.market);
    expect(marketOf(exchange, 'ETH-USD')).toBe(eth.market);
    expect(marketOf(exchange, 'SOL-USD')).toBeNull();
  });
});

describe('ExecutionManager on several markets', () => {
  const managers: ExecutionManager[] = [];
  afterEach(async () => {
    await Promise.all(managers.splice(0).map((m) => m.shutdown()));
  });

  async function setup() {
    const t = twoMarkets();
    const m = new ExecutionManager(loadConfig({ STRIKE_ENV: 'testnet', DATA_DIR: tmp() }), t.exchange, await Store.open(new FileDocStore(tmp())), log, () => NOW);
    managers.push(m);
    return { m, ...t };
  }

  it('runs an ETH order on the ETH book and names the asset', async () => {
    const { m } = await setup();
    const e = await m.create(params({ symbol: 'ETH-USD' }), null);
    const j = e.toJSON() as { symbol: string; events: { text: string }[] };
    expect(j.symbol).toBe('ETH-USD');
    expect(j.events[0]!.text).toMatch(/^Started: buy 0.001 ETH within 60 s/);
  });

  it('refuses a market the server does not follow', async () => {
    const { m } = await setup();
    await expect(m.create(params({ symbol: 'SOL-USD' }), null)).rejects.toMatchObject({ status: 400, message: expect.stringMatching(/doesn't trade SOL-USD here. Markets: BTC-USD, ETH-USD/) });
  });

  it("buys Telegraph's price for the order's own market, and reads the BTC pool only for BTC", async () => {
    const { m } = await setup();
    const check = vi.fn(async (symbol: string, mid: Decimal) => ({ status: 'pass', consensusPrice: mid.toString(), answers: [], checkedAt: NOW, intent: 'CRYPTO_PRICE_USD', params: { symbol }, quorum: { asked: 0, answered: 0, agreeing: 0, required: 0 } }) as unknown as TelegraphCheck);
    const read = vi.fn(async () => null as never);
    const pc: PriceCheck = { mode: 'record', check, liquidity: { read, config: { pool: 'p', chain: 'ethereum', preferredMiners: [], quorum: 2, agreePct: 10, minPoolLiquidityUsd: 0, thinDepthPct: 20 } } };
    m.setPriceCheck(pc);
    await m.create(params({ symbol: 'ETH-USD' }), null);
    expect(check).toHaveBeenLastCalledWith('ETH-USD', expect.any(Decimal));
    expect(read).not.toHaveBeenCalled();
    await m.create(params(), null);
    expect(check).toHaveBeenLastCalledWith('BTC-USD', expect.any(Decimal));
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('feeds each paper order only from its own market', async () => {
    const { m, btc } = await setup();
    const e = await m.create(params({ symbol: 'ETH-USD', side: 'sell', size: new Decimal('0.1') }), null);
    // Wait for the ETH order to rest, then trade through its price on the BTC book only.
    for (let i = 0; i < 20 && !(e.toJSON() as { working: unknown }).working; i++) await new Promise((r) => setTimeout(r, 25));
    btc.send({ action: 'full_fill', order_id: 'a1', side: 'sell', price: '100001', delta_size: '-0.5', remaining_size: '0', trade_id: 9 });
    expect((e.toJSON() as { filled: string }).filled).toBe('0');
  });
});
