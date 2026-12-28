import { describe, expect, it } from 'vitest';
import { ChainNet, chainOf, domainName, intText, units } from '../src/telegraph/chainNet.js';

type Handler = (url: string, body: any) => unknown;
const fake = (h: Handler) =>
  (async (url: string | URL, init?: RequestInit) => {
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    const out = h(String(url), body);
    if (out === undefined) return new Response('{}', { status: 500 });
    return new Response(JSON.stringify(out), { status: 200 });
  }) as unknown as typeof fetch;
const rpc = (result: string) => ({ jsonrpc: '2.0', id: 1, result });

describe('helpers', () => {
  it('converts base units exactly and reads chain names', () => {
    expect(units(1234500000n, 6)).toBe(1234.5);
    expect(units(10n ** 18n, 18)).toBe(1);
    expect(units(70025497n, 9)).toBe(0.070025497);
    expect(chainOf('Arbitrum One')?.id).toBe('arbitrum');
    expect(chainOf('BNB')?.id).toBe('bsc');
    expect(chainOf('dogecoin')).toBeNull();
    expect(domainName('user@Example.com')).toBe('example.com');
    expect(domainName('_dmarc.example.com')).toBe('_dmarc.example.com');
    expect(domainName('10.0.0.1')).toBeNull();
  });
});

describe('gas price', () => {
  it('reads eth_gasPrice in gwei and prices a transfer', async () => {
    const c = new ChainNet({
      fetchFn: fake((url, b) => (url.includes('coinpaprika') ? { quotes: { USD: { price: 2000 } } } : b?.method === 'eth_gasPrice' ? rpc('0x3b9aca00') : rpc('0x10'))),
    });
    const r = await c.gasPrice('ethereum');
    expect(r.status).toBe(200);
    expect(r.body.gas_price_gwei).toBe(1);
    expect(r.body.transfer_fee_usd).toBe(0.042);
    expect(r.body.block).toBe(16);
  });

  it('falls over to the next node and refuses unknown chains', async () => {
    let n = 0;
    const c = new ChainNet({ fetchFn: fake((url, b) => (url.includes('coinpaprika') ? undefined : b?.method === 'eth_gasPrice' && n++ === 0 ? undefined : rpc('0x77359400'))) });
    expect((await c.gasPrice('base')).body.gas_price_gwei).toBe(2);
    expect((await c.gasPrice('dogecoin')).status).toBe(400);
  });
});

describe('balance at a block', () => {
  it('reads balance in gwei and nonce at the block, and refuses future blocks', async () => {
    const seen: string[] = [];
    const c = new ChainNet({
      fetchFn: fake((_u, b) => {
        seen.push(`${b.method}:${JSON.stringify(b.params)}`);
        return b.method === 'eth_blockNumber' ? rpc('0x1312d00') : b.method === 'eth_getBalance' ? rpc('0xde0b6b3a7640000') : rpc('0x2a');
      }),
    });
    const r = await c.onchainBalance({ address: '0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045', block: '17000000' });
    expect(r.body).toMatchObject({ balance_gwei: 1e9, balance_native: 1, tx_count: 42, block: '17000000', chain: 'ethereum' });
    expect(seen.some((s) => s.includes('"0x1036640"'))).toBe(true);
    // Telegraph's node sends large block numbers in scientific notation.
    expect((await c.onchainBalance({ address: '0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045', block: '1.7e+07' })).body).toMatchObject({ block: '17000000' });
    expect((await c.onchainBalance({ address: '0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045', block: '99000000' })).status).toBe(400);
    expect((await c.onchainBalance({ address: '0x12', block: '1' })).status).toBe(400);
    expect((await c.onchainBalance({ address: '0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045', block: '1', chain: 'base' })).status).toBe(400);
  });
});

describe('wallet balance', () => {
  it('reads a token balance with its on-chain decimals and symbol', async () => {
    const sym = '0x' + (32).toString(16).padStart(64, '0') + (4).toString(16).padStart(64, '0') + Buffer.from('USDC').toString('hex').padEnd(64, '0');
    const c = new ChainNet({
      fetchFn: fake((_u, b) => {
        const d = b.params[0]?.data as string | undefined;
        return d?.startsWith('0x70a08231') ? rpc('0x' + (55400364).toString(16)) : d === '0x313ce567' ? rpc('0x6') : rpc(sym);
      }),
    });
    const r = await c.walletBalance({ address: '0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045', chain: 'ethereum', token: 'usdc' });
    expect(r.body).toMatchObject({ balance: 55.400364, token_symbol: 'USDC' });
    expect((await c.walletBalance({ address: '0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045', chain: 'ethereum', token: 'NOPE' })).status).toBe(400);
  });

  it('reads a native balance and a bitcoin balance', async () => {
    const c = new ChainNet({
      fetchFn: fake((url) => (url.includes('mempool.space') ? { chain_stats: { funded_txo_sum: 250000000, spent_txo_sum: 50000000 } } : rpc('0x1bc16d674ec80000'))),
    });
    expect((await c.walletBalance({ address: '0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045', chain: 'polygon' })).body).toMatchObject({ balance: 2, token_symbol: 'POL' });
    expect((await c.walletBalance({ address: 'bc1qgdjqv0av3q56jvd82tkdjpy7gdp9ut8tlqmgrpmv24sq90ecnvqqjwvw97', chain: 'bitcoin' })).body).toMatchObject({ balance: 2, token_symbol: 'BTC' });
  });
});

describe('DNS', () => {
  const dns = new ChainNet({
    fetchFn: fake((url) =>
      url.includes('nope.example')
        ? { Status: 3, Answer: [] }
        : url.includes('_dmarc')
          ? { Status: 0, Answer: [{ type: 16, data: '"v=DMARC1; p=reject"' }] }
          : url.includes('type=TXT')
            ? { Status: 0, Answer: [{ type: 16, data: '"v=spf1 -all"' }] }
            : { Status: 0, Answer: [{ type: 5, data: 'alias.example.com.' }, { type: 15, data: '10 mx.example.com.' }] },
    ),
  });

  it('has_record counts only records of the requested type', async () => {
    const r = await dns.dnsLookup({ name: 'example.com', record_type: 'mx' });
    expect(r.body).toMatchObject({ has_record: true, records: ['10 mx.example.com'], dns_status: 'NOERROR' });
    expect((await dns.dnsLookup({ name: 'nope.example', record_type: 'A' })).body).toMatchObject({ has_record: false, dns_status: 'NXDOMAIN' });
    expect((await dns.dnsLookup({ name: 'example.com', record_type: 'XYZ' })).status).toBe(400);
  });

  it('email check gives lookup_ok from the status, with SPF and DMARC', async () => {
    expect((await dns.emailDns({ domain: 'example.com', record_type: 'MX' })).body).toMatchObject({ lookup_ok: true, spf: 'v=spf1 -all', dmarc_policy: 'reject' });
    expect((await dns.emailDns({ domain: 'nope.example', record_type: 'MX' })).body).toMatchObject({ lookup_ok: false, dns_status_code: 3 });
  });
});

describe('IP geolocation', () => {
  it('uses ipwho.is, falls back to ip-api.com, and refuses private addresses', async () => {
    const a = new ChainNet({ fetchFn: fake((url) => (url.includes('ipwho') ? { success: true, country: 'US', city: 'X', latitude: 1.5, longitude: 2.5, connection: { isp: 'Y' } } : undefined)) });
    expect((await a.ipGeo('8.8.8.8')).body).toMatchObject({ latitude: 1.5, longitude: 2.5, isp: 'Y' });
    const b = new ChainNet({ fetchFn: fake((url) => (url.includes('ip-api') ? { status: 'success', country: 'UK', city: 'Z', lat: 51, lon: 0, isp: 'Q' } : undefined)) });
    expect((await b.ipGeo('81.2.69.142')).body).toMatchObject({ latitude: 51, country: 'UK' });
    expect((await b.ipGeo('192.168.1.1')).status).toBe(400);
    expect((await b.ipGeo('not-an-ip')).status).toBe(400);
  });
});

describe('intText', () => {
  it('reads whole numbers however they are written', () => {
    expect(intText('1.5221969e+07')).toBe('15221969');
    expect(intText('5.35461228e+08')).toBe('535461228');
    expect(intText(840000)).toBe('840000');
    expect(intText('19,000,000')).toBe('19000000');
    expect(intText('840000.0')).toBe('840000');
    expect(intText('1.5e+00')).toBe('1.5e+00'); // not whole: left for the caller to refuse
  });
});
