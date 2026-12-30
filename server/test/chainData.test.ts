import { describe, expect, it } from 'vitest';
import { ChainData, hashprice, splitToken } from '../src/telegraph/chainData.js';

type Handler = (url: string, body: any) => unknown;
const fake = (h: Handler) =>
  (async (url: string | URL, init?: RequestInit) => {
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    const out = h(String(url), body);
    if (out === undefined) return new Response('{}', { status: 500 });
    if (typeof out === 'object' && out && 'status' in (out as object) && 'raw' in (out as object)) {
      const o = out as { status: number; raw: string };
      return new Response(o.raw, { status: o.status });
    }
    return new Response(typeof out === 'string' ? out : JSON.stringify(out), { status: 200 });
  }) as unknown as typeof fetch;

describe('helpers', () => {
  it('computes hashprice from reward and difficulty', () => {
    const r = hashprice(314330352, 110451907374649.5);
    expect(r.hashrateEh).toBe(790.65);
    expect(r.satsPerPhDay).toBeCloseTo(57248.88, 0);
  });
  it('splits a token from its chain', () => {
    expect(splitToken('USDC on base')).toEqual({ token: 'USDC', chain: 'base' });
    expect(splitToken('USDT (Ethereum)')).toEqual({ token: 'USDT', chain: 'ethereum' });
    expect(splitToken('Shiba Inu')).toEqual({ token: 'Shiba Inu', chain: null });
  });
});

describe('token supply', () => {
  it('reads totalSupply on-chain when a chain is named', async () => {
    const d = new ChainData({
      fetchFn: fake((_u, b) => ({ jsonrpc: '2.0', id: 1, result: b.params[0].data === '0x18160ddd' ? '0x' + (123456789n * 10n ** 6n).toString(16) : b.params[0].data === '0x313ce567' ? '0x6' : '0x' })),
    });
    expect((await d.tokenSupply('USDC on base')).body).toMatchObject({ chain: 'base', total_supply: 123456789, decimals: 6 });
  });
  it('uses CoinGecko across chains for a bare symbol', async () => {
    const d = new ChainData({
      fetchFn: fake((url) => (url.includes('/search') ? { coins: [{ id: 'chainlink', symbol: 'LINK', name: 'Chainlink', market_cap_rank: 16 }, { id: 'fake-link', symbol: 'LINK', name: 'X', market_cap_rank: 900 }] } : [{ total_supply: 1e9, circulating_supply: 6e8, max_supply: 1e9 }])),
    });
    expect((await d.tokenSupply('LINK')).body).toMatchObject({ token: 'LINK', total_supply: 1e9, chain: null });
  });
});

describe('hashprice and validator', () => {
  it('computes hashprice from mempool.space block data', async () => {
    const d = new ChainData({ fetchFn: fake((url) => (url.includes('/block-height/') ? 'abc' : { difficulty: 110451907374649.5, extras: { reward: 314330352, totalFees: 1830352 } })) });
    const r = await d.hashprice('880000');
    expect(r.body).toMatchObject({ block_height: 880000, subsidy_sats: 312500000, hashrate_eh_s: 790.65 });
  });
  it('reads a validator effective balance', async () => {
    const d = new ChainData({ fetchFn: fake(() => ({ data: { index: '1', balance: '32203486283', status: 'active_ongoing', validator: { effective_balance: '32000000000', slashed: false, activation_epoch: '0' } } })) });
    expect((await d.validator('1')).body).toMatchObject({ effective_balance: 32e9, status: 'active_ongoing' });
    expect((await d.validator('1.1700573e+07')).body).toMatchObject({ status: 'active_ongoing' }); // index sent in scientific notation
  });
  it('reads Solana and Tron token supply', async () => {
    const d = new ChainData({
      fetchFn: fake((url) =>
        url.includes('tronscan') ? { trc20_tokens: [{ symbol: 'USDT', decimals: 6, total_supply_with_decimals: '91178109622661687' }] }
        : url.includes('solana') ? { jsonrpc: '2.0', id: 1, result: { value: { uiAmountString: '7906889013.555425', decimals: 6 } } } : undefined,
      ),
    });
    expect((await d.tokenSupply('USDT on tron')).body).toMatchObject({ chain: 'tron', total_supply: 91178109622.661687 });
    expect((await d.tokenSupply('USDC on solana')).body).toMatchObject({ chain: 'solana', total_supply: 7906889013.555425, contract: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v' });
  });
});
