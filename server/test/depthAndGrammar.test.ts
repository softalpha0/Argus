import { describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { FileDocStore, limitedReason, openDocStore, type PgDocStore } from '../src/db/DocStore.js';
import { GrammarCheck, harperLint, ownRules, textFromQuestion, vetoHarper, type LintHit } from '../src/telegraph/grammar.js';
import { bookStats, exchangeFromText, OrderBooks, pairFromText, walkBook, type Book } from '../src/telegraph/orderBook.js';
import { PoolDepth, poolFromText } from '../src/telegraph/poolDepth.js';
import type { ChainRpc, MeasuredPool, PoolLiquidityMiner, PoolsRead } from '../src/telegraph/poolLiquidity.js';
import { CHAINS } from '../src/telegraph/poolLiquidity.js';
import { legsFor, quoteTrade, readTrade } from '../src/telegraph/poolTrade.js';
import { RIGHT_1, RIGHT_2, RIGHT_3, WRONG_1, WRONG_2, WRONG_3 } from './fixtures/grammarSets.js';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';

const NOW = Date.parse('2026-12-31T20:00:00Z');

// ---------- reading trades and pools from questions ----------

describe('liquidity questions', () => {
  it('does not read "bid-ask" as a token pair', () => {
    expect(poolFromText('What is the bid-ask depth and expected slippage on a 50 ETH sell into the WETH/USDC pool on base right now?')).toBe('WETH/USDC');
    expect(poolFromText('buy/sell depth of the ETH-USDT pool')).toBe('ETH/USDT');
  });
  it('reads the size and direction of a trade', () => {
    expect(readTrade('a 50 ETH sell into the WETH/USDC pool on base')).toMatchObject({ amount: 50, token: 'ETH', side: 'sell', usd: null });
    expect(readTrade('What slippage would a $250,000 swap of USDC into ETH incur on Uniswap v3 on Ethereum?')).toMatchObject({ usd: 250_000, usdToken: 'USDC', from: 'USDC', to: 'ETH', amount: null });
    expect(readTrade('buying 10 cbBTC with USDC on Aerodrome')).toMatchObject({ amount: 10, token: 'cbBTC', side: 'buy', from: 'USDC', to: 'cbBTC' });
    expect(readTrade('slippage for a 75k USD order')).toMatchObject({ usd: 75_000 });
    expect(readTrade('a $1.5m sell of ETH')).toMatchObject({ usd: 1_500_000, usdToken: 'ETH', side: 'sell' });
    expect(readTrade('How deep is the WETH/USDC 0.05% Uniswap v3 pool on Base?')).toBeNull();
  });
  it('turns the trade into the token sold and its amount', () => {
    const pool = { shape: { tokens: [{ symbol: 'WETH' }, { symbol: 'USDC' }] }, priced: { tokens: [{ price_usd: 2000 }, { price_usd: 1 }] } } as unknown as MeasuredPool;
    expect(legsFor(readTrade('a 50 ETH sell'), pool)).toEqual([{ inIdx: 0, amount: 50 }]);
    expect(legsFor(readTrade('a $250,000 swap of USDC into ETH'), pool)).toEqual([{ inIdx: 1, amount: 250_000 }]);
    expect(legsFor(readTrade('buy 2 ETH'), pool)).toMatchObject([{ inIdx: 1, amount: 4000, note: expect.stringContaining('To buy 2 WETH') }]);
    expect(legsFor(readTrade('a $10k trade'), pool)).toEqual([{ inIdx: 0, amount: 5 }, { inIdx: 1, amount: 10_000 }]);
    expect(legsFor(readTrade('sell 5 BTC'), pool)).toEqual({ error: 'BTC is not one of this pool\'s tokens (WETH and USDC)' });
  });
});

// ---------- on-chain trade quotes ----------

/** A Uniswap v2-style pool with fixed reserves, read through a fake RPC. */
function v2Pool(): { read: PoolsRead; rpc: ChainRpc } {
  const rpc: ChainRpc = {
    url: 'https://rpc.test',
    blockNumber: async () => 100n,
    read: async (call) => {
      if (call.functionName === 'getReserves') return [1_000n * 10n ** 18n, 2_000_000n * 10n ** 6n, 0];
      throw new Error(`unexpected ${call.functionName}`);
    },
  };
  const { Decimal } = require('decimal.js') as typeof import('decimal.js');
  const pool: MeasuredPool = {
    shape: {
      address: '0x0000000000000000000000000000000000000abc',
      dex: 'Uniswap v2',
      kind: 'v2',
      feeBps: null,
      stable: false,
      tokens: [
        { address: '0x00000000000000000000000000000000000000e1', symbol: 'WETH', decimals: 18, raw: 1_000n * 10n ** 18n },
        { address: '0x00000000000000000000000000000000000000c1', symbol: 'USDC', decimals: 6, raw: 2_000_000n * 10n ** 6n },
      ],
      token1PerToken0: new Decimal(2000),
    },
    priced: { ok: true, derived: false, staleVolatileFeed: false, tokens: [{ symbol: 'WETH', address: '0x00000000000000000000000000000000000000e1', balance: '1000', price_usd: 2000, price_source: 'Chainlink ETH/USD', value_usd: 2_000_000 }, { symbol: 'USDC', address: '0x00000000000000000000000000000000000000c1', balance: '2000000', price_usd: 1, price_source: 'Chainlink USDC/USD', value_usd: 2_000_000 }] },
    total: 4_000_000,
  };
  return { rpc, read: { chain: CHAINS.ethereum, block: 100n, primary: rpc, second: null, named: null, measured: [pool] } };
}

describe('trade quotes', () => {
  it('quotes a Uniswap v2 sale with the constant-product formula: amount out, prices, impact and fee', async () => {
    const { read, rpc } = v2Pool();
    const q = await quoteTrade(rpc, read.chain, read.measured[0]!, 0, 10, read.block);
    if ('error' in q) throw new Error(q.error);
    // 10 WETH into 1,000 WETH / 2,000,000 USDC with a 0.3% fee: 9.97 * 2e6 / (1000 + 9.97) = 19,743.16 USDC.
    expect(q.amount_out).toBeCloseTo(19_743.16, 1);
    expect(q.price_unit).toBe('USDC per WETH');
    expect(q.price_before).toBe(2000);
    expect(q.average_price).toBeCloseTo(1974.32, 2);
    expect(q.fee_pct).toBe(0.3);
    expect(q.price_impact_pct).toBeCloseTo(0.987, 2);
    expect(q.total_cost_pct).toBeCloseTo(1.284, 2);
    expect(q.price_after).toBeCloseTo(1960.6, 0);
  });
  it('answers a sized question in one sentence, with the pool total kept separate', async () => {
    const { read } = v2Pool();
    const miner = {
      readPools: async () => read,
      answerFrom: async () => ({ status: 200, body: { liquidity_usd: 4_000_000, pool: read.measured[0]!.shape.address, chain: 'Ethereum', dex: 'Uniswap v2', fee_bps: null, tokens: read.measured[0]!.priced.tokens, block_number: 100, as_of: new Date(NOW).toISOString(), method: 'm' } }),
    } as unknown as PoolLiquidityMiner;
    const r = await new PoolDepth(miner, { now: () => NOW }).quote({ question: 'What slippage would I get selling 10 WETH into the WETH/USDC Uniswap v2 pool on Ethereum?' });
    expect(r.status).toBe(200);
    expect(r.body.liquidity_usd).toBe(4_000_000);
    expect(r.body.answer).toMatch(/^Selling 10 WETH \(about \$20,000\.00\) into the Uniswap v2 0\.3% WETH\/USDC pool \(0x0000…0abc\) on Ethereum returns 19,743\.\d\d USDC: an average price of 1,974\.3\d USDC per WETH against 2,000\.00 before the trade, a price impact of 0\.98\d% plus the 0\.3% pool fee/);
    expect(r.body.answer).toContain('holds $4,000,000.00 in total liquidity');
  });
  it('with no size, gives the total plus $10k and $100k impacts both ways and the effective spread', async () => {
    const { read } = v2Pool();
    const miner = { readPools: async () => read, answerFrom: async () => ({ status: 200, body: { liquidity_usd: 4_000_000, pool: read.measured[0]!.shape.address, chain: 'Ethereum', dex: 'Uniswap v2', fee_bps: null, tokens: read.measured[0]!.priced.tokens, block_number: 100, as_of: new Date(NOW).toISOString(), method: 'm' } }) } as unknown as PoolLiquidityMiner;
    const r = await new PoolDepth(miner, { now: () => NOW }).quote({ pool: 'WETH/USDC Uniswap v2', chain: 'ethereum' });
    expect(r.body.impacts).toHaveLength(2);
    expect(r.body.spread_bps_10k).toBeGreaterThan(60); // two 0.3% fees plus a little impact
    expect(r.body.answer).toContain('For a $10,000 trade the effective bid is');
    expect(r.body.answer).toContain('selling $100,000 of WETH moves the price');
  });
});

// ---------- exchange order books ----------

const BOOK: Book = {
  bids: [[100, 2], [99.5, 10], [99, 50], [98, 100]],
  asks: [[100.1, 1], [100.5, 5], [101, 20], [102, 100]],
};

describe('order books', () => {
  it('works out spread and depth within 1% of the mid', () => {
    const s = bookStats(BOOK)!;
    expect(s.mid).toBeCloseTo(100.05, 6);
    expect(s.spread_bps).toBeCloseTo(9.995, 2);
    // Bids at or above 99.0495: 100*2 + 99.5*10 = 1,195 (99 is below the line). Asks up to 101.05: 100.1 + 502.5 + 2,020.
    expect(s.bid_depth_1pct).toBeCloseTo(1195, 6);
    expect(s.ask_depth_1pct).toBeCloseTo(2622.6, 6);
    expect(s.bid_depth_complete && s.ask_depth_complete).toBe(true);
  });
  it('walks the book for a sale by amount and a purchase by value', () => {
    const sell = walkBook(BOOK, 'sell', { base: 7 })!;
    expect(sell.average_price).toBeCloseTo((200 + 5 * 99.5) / 7, 6);
    expect(sell.levels_used).toBe(2);
    expect(sell.filled).toBe(true);
    const buy = walkBook(BOOK, 'buy', { quote: 602.6 })!;
    expect(buy.base_amount).toBeCloseTo(6, 6);
    expect(buy.slippage_bps).toBeGreaterThan(0);
  });
  it('reads exchanges and pairs from a question', () => {
    expect(exchangeFromText('BTC-USDT on Binance')).toEqual({ key: 'binance' });
    expect(exchangeFromText('WBNB pool on Binance Smart Chain')).toBeNull();
    expect(exchangeFromText('the ETH/USDT book on Gemini')).toEqual({ unsupported: 'Gemini' });
    expect(pairFromText('bid-ask spread of BTC-USDT')).toEqual({ base: 'BTC', quote: 'USDT' });
    expect(pairFromText('ETHUSDC')).toEqual({ base: 'ETH', quote: 'USDC' });
    expect(pairFromText('market sell 25 BTC')).toEqual({ base: 'BTC', quote: null });
  });
  const books = (status: number, body: unknown, calls: string[] = []) =>
    new OrderBooks({ fetch: async (url) => (calls.push(url), { ok: status === 200, status, json: async () => body }), now: () => NOW });

  it('answers from the named exchange, with a fill for the stated size', async () => {
    const calls: string[] = [];
    const p = new PoolDepth({} as PoolLiquidityMiner, { books: books(200, { error: [], result: { XXBTZUSD: { bids: BOOK.bids.map(([a, b]) => [String(a), String(b), 1]), asks: BOOK.asks.map(([a, b]) => [String(a), String(b), 1]) } } }, calls), now: () => NOW });
    const r = await p.quote({ question: 'If I market sell 7 BTC on Kraken, what average price and slippage would I get?' });
    expect(r.status).toBe(200);
    expect(calls[0]).toBe('https://api.kraken.com/0/public/Depth?pair=XBTUSD&count=500');
    expect(r.body).toMatchObject({ venue: 'Kraken', pair: 'BTC/USD', best_bid: 100, best_ask: 100.1, liquidity_usd: 3817.6 });
    expect(r.body.answer).toContain('On Kraken, the BTC/USD order book on 31 Dec 2026 at 20:00 UTC has a best bid of 100 and a best ask of 100.1 USD, a spread of 0.1 USD (10 bps) around a mid price of 100.05');
    expect(r.body.answer).toContain('Selling 7 BTC');
    expect(r.body.answer).toContain("Read from Kraken's public order book API (api.kraken.com), which needs no key.");
  });
  it('says when the exchange asked for cannot be reached, and never uses another', async () => {
    const calls: string[] = [];
    const r = await new PoolDepth({} as PoolLiquidityMiner, { books: books(403, { error: 'blocked' }, calls), now: () => NOW }).quote({ question: 'How deep is the BTC-USDT order book on Bybit?' });
    expect(r.status).toBe(503);
    expect(r.body.error).toContain("Bybit's public order book could not be reached (HTTP 403");
    expect(r.body.error).toContain('did not use another exchange');
    expect(calls.every((u) => u.includes('bybit.com'))).toBe(true);
  });
  it('refuses an exchange it does not read, and names the default it uses when none is named', async () => {
    const p = new PoolDepth({} as PoolLiquidityMiner, { books: books(200, { bids: [['100', '1']], asks: [['101', '1']] }), now: () => NOW });
    expect(await p.quote({ question: 'Depth of the ETH/USDT book on Gemini?' })).toMatchObject({ status: 422 });
    const r = await p.quote({ question: 'Order book depth for BTC-USD?' });
    expect(r.body.answer).toContain('no exchange was named, so Argus used Coinbase');
  });
});

// ---------- grammar ----------

describe('grammar: the sentence sets', () => {
  const g = new GrammarCheck({ lint: harperLint() });
  it('fixes every wrong sentence exactly and leaves every correct one alone', { timeout: 120_000 }, async () => {
    const missed: string[] = [];
    for (const [text, want] of [...WRONG_1, ...WRONG_2, ...WRONG_3]) {
      const b = (await g.check({ text })).body as { corrected_text: string };
      if (b.corrected_text !== want) missed.push(`${text} -> ${b.corrected_text}`);
    }
    const flagged: string[] = [];
    for (const text of [...RIGHT_1, ...RIGHT_2, ...RIGHT_3]) {
      const b = (await g.check({ text })).body as { error_count: number };
      if (b.error_count !== 0) flagged.push(text);
    }
    expect(missed).toEqual([]);
    expect(flagged).toEqual([]);
    expect(WRONG_1.length + WRONG_2.length + WRONG_3.length).toBeGreaterThanOrEqual(110);
    expect(RIGHT_1.length + RIGHT_2.length + RIGHT_3.length).toBeGreaterThanOrEqual(110);
  });
});

describe('grammar: rules and the text checked', () => {
  it('fixes an error Harper finds but has no correction for', async () => {
    const lint = async (): Promise<LintHit[]> => [{ start: 5, end: 7, kind: 'Agreement', message: 'agree', suggestions: [], by: 'Harper' }];
    const r = await new GrammarCheck({ lint, now: () => NOW }).check({ text: 'They is late.' });
    expect(r.body).toMatchObject({ error_count: 1, corrected_text: 'They are late.' });
  });
  it('reports a hit with no correction as a note, not an error left unfixed', async () => {
    const lint = async (): Promise<LintHit[]> => [{ start: 0, end: 5, kind: 'Grammar', message: 'odd', suggestions: [], by: 'Harper' }];
    const r = await new GrammarCheck({ lint, now: () => NOW }).check({ text: 'Hello world friends.' });
    expect(r.body).toMatchObject({ error_count: 0, corrected_text: 'Hello world friends.', notes: [{ text: 'Hello', message: 'odd' }] });
  });
  it('drops Harper\'s "their" for a place', () => {
    const t = 'We went there yesterday.';
    expect(vetoHarper(t, { start: 8, end: 13, kind: 'Grammar', message: '', suggestions: [{ kind: 'replace', text: 'their' }], by: 'Harper' })).toBe(true);
  });
  it('checks only the text, not the instruction around it', () => {
    expect(textFromQuestion('Check this text for errors. Their going home.')).toBe('Their going home.');
    expect(textFromQuestion('Their going home. Can you check the grammar?')).toBe('Their going home.');
    expect(textFromQuestion("Is the sentence 'me and him goes to school' correct?")).toBe('me and him goes to school');
    expect(textFromQuestion('Please proofread the following paragraph:\nThe meeting have been moved.')).toBe('The meeting have been moved.');
  });
  it('own rules on their own', () => {
    const fixes = (t: string) => ownRules(t).map((h) => h.suggestions[0]!.text);
    expect(fixes('Me and him goes there.')).toEqual(['He and I go']);
    expect(fixes('I wonder weather it will rain.')).toEqual(['whether']);
    expect(fixes('The whether is nice.')).toEqual(['weather']);
    expect(fixes('It cost me ten dollars.')).toEqual([]);
    expect(fixes('Your welcome email is ready.')).toEqual([]);
    expect(fixes('There is some water left.')).toEqual([]);
  });
});

// ---------- limited mode ----------

describe('database limited mode', () => {
  const quiet = { info: () => {}, warn: () => {}, error: () => {} } as never;
  it('starts on files and says so when Postgres cannot be reached', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-limited-'));
    let tries = 0;
    const db = await openDocStore({ databaseUrl: 'postgres://user:secret@db.invalid:5432/argus', dataDir: dir }, quiet, {
      tries: 2,
      waitMs: 1,
      makePg: () => ({ init: async () => { tries++; throw new Error('getaddrinfo ENOTFOUND db.invalid'); }, close: async () => {} }) as unknown as PgDocStore,
    });
    expect(tries).toBe(2);
    expect(db).toBeInstanceOf(FileDocStore);
    expect(limitedReason(db)).toContain('Postgres was unreachable at start-up (getaddrinfo ENOTFOUND db.invalid)');
    expect(limitedReason(db)).not.toContain('secret');
    const app = await buildApp(loadConfig({}), { logger: false, db });
    expect((await app.inject({ url: '/healthz' })).json()).toMatchObject({ ok: true, storage: 'files', limited_mode: true });
    await app.close();
  });
  it('reports nothing extra when the store is healthy', async () => {
    const app = await buildApp(loadConfig({}), { logger: false, db: new FileDocStore(fs.mkdtempSync(path.join(os.tmpdir(), 'argus-ok-'))) });
    expect((await app.inject({ url: '/healthz' })).json()).toEqual({ ok: true });
    await app.close();
  });
});
