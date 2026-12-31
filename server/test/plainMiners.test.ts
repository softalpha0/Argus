import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { PoolIndex } from '../src/telegraph/poolIndex.js';
import type { PoolLiquidityMiner } from '../src/telegraph/poolLiquidity.js';
import { PoolDepth, chainFromText, dexName, poolFromText } from '../src/telegraph/poolDepth.js';
import { Uptime, apex, isPublicAddress, makeProbe, periodOf, readTarget, uptimeMath, type Probe, type ProbeFn } from '../src/telegraph/uptime.js';
import {
  GrammarCheck,
  HARPER_VERSION,
  applyFixes,
  dialectFrom,
  harperLint,
  looksNotEnglish,
  ownRules,
  textFromQuestion,
  thirdPerson,
  type LintFn,
  type LintHit,
} from '../src/telegraph/grammar.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const NOW = Date.parse('2026-12-31T18:00:00Z');

// ---------- pool depth ----------

describe('pool depth: reading the question', () => {
  it('finds the chain', () => {
    expect(chainFromText('How deep is the Aerodrome WETH/USDC pool on Base?')).toBe('base');
    expect(chainFromText('WETH/USDC liquidity on Arbitrum One')).toBe('arbitrum');
    expect(chainFromText('the SOL/USDC Raydium pool on Solana')).toBe('solana');
    expect(chainFromText('WBNB/USDT on BNB Chain')).toBe('bsc');
    expect(chainFromText('the ETH-USDT pool on Ethereum mainnet')).toBe('ethereum');
    expect(chainFromText('the base token of the pool')).toBeNull();
    expect(chainFromText('How much is in the USDC/DAI pool?')).toBeNull();
  });
  it('finds the pool: address, or pair with fee tier and DEX', () => {
    expect(poolFromText('Liquidity of pool 0xC31E54c7a869B9FcBEcc14363CF510d1c41fa443 on Arbitrum?')).toBe('0xC31E54c7a869B9FcBEcc14363CF510d1c41fa443');
    expect(poolFromText('the WETH/USDC 0.05% Uniswap v3 pool on Ethereum')).toBe('WETH/USDC 0.05% Uniswap v3');
    expect(poolFromText('How much liquidity does the eth-usdt pool have?')).toBe('ETH/USDT');
    expect(poolFromText('What is the TVL of the SOL/USDC Raydium pool?')).toBe('SOL/USDC Raydium');
    expect(poolFromText('How liquid is it?')).toBeNull();
  });
  it('names DEXes properly', () => {
    expect(dexName('traderjoe')).toBe('Trader Joe');
    expect(dexName('raydium')).toBe('Raydium');
    expect(dexName('Uniswap v3')).toBe('Uniswap v3');
  });
});

describe('pool depth: answers', () => {
  const onChain = {
    liquidity_usd: 58706916.77,
    pool: '0x88e6A0c2dDD26FEEb64F039a2c41296FcB3f5640',
    pool_query: 'WETH/USDC 0.05% Uniswap v3',
    chain: 'Ethereum',
    chain_id: 1,
    dex: 'Uniswap v3',
    fee_bps: 5,
    tokens: [
      { symbol: 'USDC', address: '0x1', balance: '1', price_usd: 1, price_source: 'Chainlink USDC/USD on Ethereum (0x8fFfFfd4AfB6115b954Bd326cbe7B4BA576818f6)', value_usd: 1 },
      { symbol: 'WETH', address: '0x2', balance: '1', price_usd: 1, price_source: 'Chainlink ETH/USD on Ethereum (0x5f4eC3Df9cbd43714FE2740f5E3616155c5b8419)', value_usd: 1 },
    ],
    block_number: 26752127,
    confirmed_by_second_rpc: true,
    as_of: '2026-12-31T18:44:00.000Z',
    method: 'm',
    confidence: 1,
    explanation: 'e',
  };
  const calls: [unknown, unknown][] = [];
  const miner = {
    readPools: async () => ({ status: 404, body: { error: 'not read on-chain in this test' } }),
    quote: async (pool: unknown, chain: unknown) => {
      calls.push([pool, chain]);
      if (pool === 'FAKE/USDC') return { status: 404, body: { error: 'FAKE is not a token CoinGecko lists on Ethereum' } };
      if (chain === 'solana')
        return {
          status: 200,
          body: { liquidity_usd: 9248308.08, pool: '58oQChx4yWmvKdwLLZzBi4ChoCc2fqCUWBkwMihLYQo2', pool_query: 'SOL/USDC Raydium', chain: 'Solana', dex: 'raydium', tokens: [{ symbol: 'SOL', address: 'a', amount: 1 }, { symbol: 'USDC', address: 'b', amount: 1 }], volume_24h_usd: null, as_of: '2026-12-31T18:44:00.000Z', source: 'DexScreener', source_url: 'u', method: 'm', confidence: 0.8, explanation: 'e' },
        };
      return { status: 200, body: onChain };
    },
  } as unknown as PoolLiquidityMiner;
  const p = new PoolDepth(miner);

  it('answers an on-chain read with the figure, unit, block, time and source', async () => {
    const r = await p.quote({ question: 'What is the total liquidity in USD of the WETH/USDC 0.05% Uniswap v3 pool on Ethereum?' });
    expect(r.status).toBe(200);
    expect(calls.at(-1)).toEqual(['WETH/USDC 0.05% Uniswap v3', 'ethereum']);
    expect(r.body.liquidity_usd).toBe(58706916.77);
    expect(r.body.answer).toBe(
      "The Uniswap v3 0.05% USDC/WETH pool (0x88e6…5640) on Ethereum holds $58,706,916.77 in total liquidity (US dollars), read on-chain at block 26,752,127 on 31 Dec 2026 at 18:44 UTC and priced with Chainlink's on-chain USD price feeds.",
    );
  });
  it('answers an indexed pool and names the index', async () => {
    const r = await p.quote({ question: 'What is the TVL of the SOL/USDC Raydium pool on Solana?' });
    expect(r.body.answer).toBe('The Raydium SOL/USDC pool (58oQCh…YQo2) on Solana holds $9,248,308.08 in total liquidity (US dollars) as of 31 Dec 2026 at 18:44 UTC, according to the DexScreener pool index.');
  });
  it('takes fields first, and a whole sentence put in the pool field', async () => {
    await p.quote({ pool: '0x88e6A0c2dDD26FEEb64F039a2c41296FcB3f5640', chain: 'Ethereum', question: 'something about base' });
    expect(calls.at(-1)).toEqual(['0x88e6A0c2dDD26FEEb64F039a2c41296FcB3f5640', 'Ethereum']);
    await p.quote({ pool: 'What is the liquidity of the cbBTC/WETH pool on Aerodrome on Base?' });
    expect(calls.at(-1)).toEqual(['CBBTC/WETH Aerodrome', 'base']);
  });
  it('asks for what is missing and passes refusals on', async () => {
    expect(await p.quote({ question: 'How much is in the USDC/DAI pool?' })).toMatchObject({ status: 400, body: { error: expect.stringContaining('Name the chain') } });
    expect(await p.quote({ question: 'How liquid is Ethereum?' })).toMatchObject({ status: 400, body: { error: expect.stringContaining('Name the pool') } });
    expect(await p.quote({ pool: 'FAKE/USDC', chain: 'ethereum' })).toMatchObject({ status: 404 });
  });
});

describe('pool index fixes', () => {
  const PEPE = '0x6982508145454Ce325dDbE47a25d4ec3d2311933';
  const WETH = '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2';
  const fetchFrom = (routes: Record<string, unknown>, calls: string[] = []) => async (url: string) => {
    calls.push(url);
    const key = Object.keys(routes).find((k) => url.toLowerCase().endsWith(k.toLowerCase()));
    if (!key) return { ok: false, status: 404, json: async () => ({}) };
    return { ok: true, status: 200, json: async () => routes[key] };
  };
  const pair = (addr: string, dexId: string, labels: string[] | undefined, base: [string, string], quote: [string, string], usd: number, chainId = 'ethereum') => ({
    chainId,
    dexId,
    labels,
    pairAddress: addr,
    baseToken: { address: base[0], symbol: base[1] },
    quoteToken: { address: quote[0], symbol: quote[1] },
    liquidity: { usd },
  });

  it('tries every listed address for a symbol, so the real PEPE (listed third) is found', async () => {
    const routes = {
      '/ethereum/all.json': { tokens: [{ symbol: 'PEPE', address: '0x4dfae3690b93c47470b03036a17b23c1be05127c' }, { symbol: 'PEPE', address: '0xbe042e9d09cb588331ff911c2b46fd833a3e5bd6' }, { symbol: 'PEPE', address: PEPE.toLowerCase() }, { symbol: 'WETH', address: WETH.toLowerCase() }] },
      '/token-pairs/v1/ethereum/0x4dfae3690b93c47470b03036a17b23c1be05127c': [pair('0x8616000000000000000000000000000000000001', 'uniswap', ['v2'], ['0x4dfae3690b93c47470b03036a17b23c1be05127c', 'PEPE'], [WETH, 'WETH'], 848.51)],
      [`/token-pairs/v1/ethereum/${PEPE}`]: [pair('0xA43fe16908251ee70EF74718545e4FE6C5cCEc9f', 'uniswap', ['v2'], [PEPE, 'PEPE'], [WETH, 'WETH'], 23_236_509.27)],
    };
    const r = await new PoolIndex({ fetch: fetchFrom(routes), now: () => NOW }).quote('PEPE/WETH Uniswap v2', 'ethereum', '');
    expect(r).toMatchObject({ ok: true, answer: { pool: '0xA43fe16908251ee70EF74718545e4FE6C5cCEc9f', liquidity_usd: 23_236_509.27 } });
  });
  it("uses Binance-Peg USDT on BNB Chain even though CoinGecko's list names another token USDT", async () => {
    const USDT = '0x55d398326f99059fF775485246999027B3197955';
    const WBNB = '0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c';
    const calls: string[] = [];
    const routes = {
      '/binance-smart-chain/all.json': { tokens: [{ symbol: 'USDT', address: '0x524bc91dc82d6b90ef29f76a3ecaabafffd490bc' }] },
      [`/token-pairs/v1/bsc/${WBNB}`]: [pair('0x16b9a82891338f9bA80E2D6970FddA79D1eb0daE', 'pancakeswap', ['v2'], [USDT, 'USDT'], [WBNB, 'WBNB'], 12_555_114.3, 'bsc')],
    };
    const r = await new PoolIndex({ fetch: fetchFrom(routes, calls), now: () => NOW }).quote('WBNB/USDT PancakeSwap', 'BNB Chain', '');
    expect(r).toMatchObject({ ok: true, answer: { pool: '0x16b9a82891338f9bA80E2D6970FddA79D1eb0daE' } });
    expect(calls.some((c) => c.endsWith(`/token-pairs/v1/bsc/${USDT}`))).toBe(true);
  });
  it('matches Aerodrome pools that DexScreener files under "aero"', async () => {
    const DEGEN = '0x4ed4E862860beD51a9570b96d89aF5E1B0Efefed';
    const BWETH = '0x4200000000000000000000000000000000000006';
    const routes = {
      '/base/all.json': { tokens: [{ symbol: 'DEGEN', address: DEGEN }, { symbol: 'WETH', address: BWETH }] },
      [`/token-pairs/v1/base/${DEGEN}`]: [pair('0x2C4909355b0C036840819484c3A882A95659aBf3', 'aero', undefined, [DEGEN, 'DEGEN'], [BWETH, 'WETH'], 1_000_000, 'base')],
    };
    const r = await new PoolIndex({ fetch: fetchFrom(routes), now: () => NOW }).quote('Aerodrome DEGEN/WETH', 'base', '');
    expect(r).toMatchObject({ ok: true, answer: { pool: '0x2C4909355b0C036840819484c3A882A95659aBf3' } });
  });
});

// ---------- uptime ----------

describe('uptime: addresses', () => {
  it('allows only globally routable addresses', () => {
    for (const ip of ['8.8.8.8', '1.1.1.1', '104.16.132.229', '2606:4700::6810:84e5', '2001:4860:4860::8888']) expect(isPublicAddress(ip), ip).toBe(true);
    for (const ip of [
      '127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '192.0.2.1', '198.51.100.7', '203.0.113.9',
      '198.18.0.1', '224.0.0.1', '255.255.255.255', '::1', '::', 'fe80::1', 'fd00::1', 'fc00::1', 'ff02::1', '2001:db8::1', '::ffff:127.0.0.1', '::ffff:10.0.0.1', '64:ff9b::10.0.0.1', 'not-an-ip',
    ]) expect(isPublicAddress(ip), ip).toBe(false);
  });
  it('reads targets from fields and sentences and refuses internal ones', () => {
    expect(readTarget('Is https://www.google.com up right now?')).toMatchObject({ schemeGiven: true });
    expect((readTarget('Is the website wikipedia.org responding?') as { url: URL }).url.toString()).toBe('https://wikipedia.org/');
    expect((readTarget('example.com:8443/health') as { url: URL }).url.toString()).toBe('https://example.com:8443/health');
    expect(readTarget('Is http://localhost:8080 up?')).toMatchObject({ error: expect.stringContaining('internal') });
    expect(readTarget('is localhost up')).toMatchObject({ error: expect.stringContaining('localhost') });
    expect(readTarget('http://192.168.1.1/admin')).toMatchObject({ error: expect.stringContaining('private') });
    expect(readTarget('http://[::1]:3000/')).toMatchObject({ error: expect.stringContaining('private') });
    expect(readTarget('https://printer.local')).toMatchObject({ error: expect.stringContaining('internal') });
    expect(readTarget('http://example.com:22')).toMatchObject({ error: expect.stringContaining('Port 22') });
    expect(readTarget('http://user:pw@example.com')).toMatchObject({ error: expect.stringContaining('password') });
    expect(readTarget('Does node.js run on it?')).toBeNull();
    expect(apex('api.github.com')).toBe('github.com');
    expect(apex('www.bbc.co.uk')).toBe('bbc.co.uk');
  });
  it('a real probe never connects to a name that resolves to a private address', async () => {
    const probe = makeProbe(async () => [{ address: '127.0.0.1', family: 4 }]);
    const r = await probe(new URL('http://evil.example.net/'), 2000);
    expect(r).toMatchObject({ ok: false, stage: 'blocked', code: 'EPRIVATE' });
  });
});

describe('uptime: arithmetic', () => {
  it('works out allowed downtime for an SLA', () => {
    const r = uptimeMath('How much downtime per month does a 99.9% uptime SLA allow?', NOW)!;
    expect(r.body.answer).toBe('99.9% uptime allows 43 minutes 12 seconds of downtime per month (30 days).');
    expect(r.body.allowed_downtime_minutes).toMatchObject({ month: 43.2, year: 525.6 });
    expect(uptimeMath('What does 99.99% availability allow per year?', NOW)!.body.answer).toBe('99.99% uptime allows 52 minutes 33.6 seconds of downtime per year (365 days).');
  });
  it('works out uptime from downtime', () => {
    expect(uptimeMath('If a server was down for 43 minutes in a 30-day month, what was its uptime percentage?', NOW)!.body).toMatchObject({ uptime_pct: 99.9005, answer: 'Down for 43 minutes in a 30-day month is 99.9005% uptime.' });
    expect(uptimeMath('Our API was down for 2 hours and 30 minutes over a year. What availability did we achieve?', NOW)!.body.uptime_pct).toBe(99.9715);
    expect(uptimeMath('The site was down 2 days in a 365-day year; what was the uptime?', NOW)!.body.uptime_pct).toBe(99.4521);
    expect(periodOf('down for 2 hours in a 30-day month')).toMatchObject({ sec: 30 * 86400, label: '30-day month' });
  });
  it('works out uptime from checks', () => {
    expect(uptimeMath('998 of 1000 health checks succeeded. What is the uptime?', NOW)!.body).toMatchObject({ uptime_pct: 99.8 });
  });
  it('leaves live questions alone', () => {
    expect(uptimeMath('Is https://example.com up right now?', NOW)).toBeNull();
  });
});

describe('uptime: live checks', () => {
  const ok = (status: number, extra: Partial<Extract<Probe, { ok: true }>> = {}): Probe => ({
    ok: true, status, statusText: status === 200 ? 'OK' : status === 404 ? 'Not Found' : 'Service Unavailable', location: null, ip: '93.184.215.14', dnsMs: 5, connectMs: 20, tlsMs: 60, ttfbMs: 120,
    tls: { valid: true, error: null, valid_to: '2027-03-15T00:00:00.000Z', days_left: 73, issuer: "Let's Encrypt", subject: 'example.com', protocol: 'TLSv1.3' }, ...extra,
  });
  const make = (seq: Probe[], page: { url: string; indicator: string; description: string } | null = null) => {
    const seen: string[] = [];
    let slept = 0;
    const probe: ProbeFn = async (url) => {
      seen.push(url.toString());
      return seq.length > 1 ? seq.shift()! : seq[0]!;
    };
    const u = new Uptime({ probe, statusPage: async () => page, now: () => NOW, sleep: async (ms) => void (slept += ms), region: null });
    return { u, seen, slept: () => slept };
  };

  it('says a site is up with status, time, TLS expiry and the status page', async () => {
    const { u } = make([ok(200)], { url: 'https://www.githubstatus.com', indicator: 'none', description: 'All Systems Operational' });
    const r = await u.check({ question: 'Is GitHub down? Check github.com' });
    expect(r.body).toMatchObject({ up: true, status: 'up', http_status: 200, response_ms: 120, attempts: 1 });
    expect(r.body.answer).toBe(
      'Yes, https://github.com is up: it answered HTTP 200 OK in 120 ms when checked on 31 Dec 2026 at 18:00 UTC from Argus\'s server, and its TLS certificate is valid until 15 Mar 2027 (issued by Let\'s Encrypt). Its status page (https://www.githubstatus.com) reports "All Systems Operational".',
    );
  });
  it('calls a 404 up but says what it returned', async () => {
    const { u } = make([ok(404)]);
    const r = await u.check({ target: 'https://example.com/missing' });
    expect(r.body).toMatchObject({ up: true, status: 'up_with_errors', http_status: 404 });
    expect(r.body.answer).toContain('is up (the server is answering), but it returned HTTP 404 Not Found');
  });
  it('checks twice before calling a site down', async () => {
    const { u, seen, slept } = make([ok(503)]);
    const r = await u.check({ target: 'https://httpbin.org/status/503' });
    expect(seen).toHaveLength(2);
    expect(slept()).toBe(2000);
    expect(r.body).toMatchObject({ up: false, status: 'down', http_status: 503, attempts: 2 });
    expect(r.body.answer).toContain('on both of two checks');
  });
  it('a failure then a success is up, with lower confidence', async () => {
    const { u } = make([{ ok: false, stage: 'connect', code: 'ECONNRESET', message: 'reset', ip: null }, ok(200)]);
    const r = await u.check({ target: 'https://example.org' });
    expect(r.body).toMatchObject({ up: true, attempts: 2, confidence: 0.9 });
    expect(r.body.answer).toContain('The first attempt failed');
  });
  it('a refused connection on both tries is down; a missing name is unreachable without a retry', async () => {
    const down = make([{ ok: false, stage: 'connect', code: 'ECONNREFUSED', message: 'refused', ip: '1.2.3.4' }]);
    const r = await down.u.check({ target: 'https://down.example.org' });
    expect(r.body).toMatchObject({ up: false, status: 'down' });
    expect(r.body.answer).toContain('two checks two seconds apart both failed because the connection was refused');
    const gone = make([{ ok: false, stage: 'dns', code: 'ENOTFOUND', message: 'nx', ip: null }]);
    const r2 = await gone.u.check({ question: 'Is nothing-here-argus.com up?' });
    expect(gone.seen).toHaveLength(1);
    expect(r2.body).toMatchObject({ up: false, status: 'unreachable', dns_resolves: false });
  });
  it('follows redirects but never to a private address', async () => {
    const r1 = await make([ok(301, { location: 'https://www.wikipedia.org/' }), ok(200)]).u.check({ target: 'wikipedia.org' });
    expect(r1.body).toMatchObject({ up: true, final_url: 'https://www.wikipedia.org/', redirects: [{ url: 'https://wikipedia.org/', status: 301 }] });
    const r2 = await make([ok(302, { location: 'http://169.254.169.254/latest/meta-data/' })]).u.check({ target: 'https://redirector.example.org' });
    expect(r2.body.up).toBe(false);
    expect(String(r2.body.answer)).toContain('redirects to an address Argus will not follow');
  });
  it('says it keeps no history when asked about past uptime', async () => {
    const r = await make([ok(200)]).u.check({ question: 'What was the uptime of github.com over the last 30 days?' });
    expect(r.body.uptime_pct).toBeNull();
    expect(r.body.answer).toContain('keeps no history');
  });
  it('refuses private addresses and asks for a target', async () => {
    const { u, seen } = make([ok(200)]);
    expect(await u.check({ target: 'http://10.0.0.5' })).toMatchObject({ status: 400 });
    expect(await u.check({ question: 'Is my router up?' })).toMatchObject({ status: 400 });
    expect(seen).toHaveLength(0);
  });
});

// ---------- grammar ----------

describe('grammar: reading the question', () => {
  it('takes the quoted text or the text after the instruction', () => {
    expect(textFromQuestion('Check the spelling and grammar of this sentence: "I has a apple."')).toBe('I has a apple.');
    expect(textFromQuestion('Proofread: The colour of the organisation is grey.')).toBe('The colour of the organisation is grey.');
    expect(textFromQuestion("Correct the typos in: 'I recieved the pakage.'")).toBe('I recieved the pakage.');
    expect(textFromQuestion('Is this sentence grammatically correct? “The fox jumps.”')).toBe('The fox jumps.');
    expect(textFromQuestion("Their going to the store and it's late.")).toBe("Their going to the store and it's late.");
  });
  it('reads the dialect and spots text that is not English', () => {
    expect(dialectFrom('Check spelling in British English')).toBe('British');
    expect(dialectFrom('en-AU')).toBe('Australian');
    expect(dialectFrom('Check this')).toBeNull();
    expect(looksNotEnglish('Je suis allé au marché hier soir avec mes amis.')).toBeTruthy();
    expect(looksNotEnglish('Hola, ¿cómo estás? Estoy muy bien, gracias por preguntar.')).toBeTruthy();
    expect(looksNotEnglish('東京は日本の首都です。')).toBeTruthy();
    expect(looksNotEnglish('Their going to the store tomorow.')).toBeNull();
  });
});

describe('grammar: rules and fixes', () => {
  it('conjugates', () => {
    expect(['save', 'go', 'have', 'watch', 'try', 'play', 'do'].map(thirdPerson)).toEqual(['saves', 'goes', 'has', 'watches', 'tries', 'plays', 'does']);
  });
  it("Argus's own rules catch agreement and word-choice errors", () => {
    const fixes = (t: string) => ownRules(t).map((h) => `${[...t].slice(h.start, h.end).join('')}>${h.suggestions[0]!.text}`);
    expect(fixes('They was late and she dont care.')).toEqual(['was>were', "dont>doesn't"]);
    expect(fixes('Second, it save money.')).toEqual(['save>saves']);
    expect(fixes('There are less people then expected.')).toEqual(['then>than', 'less>fewer']);
    expect(fixes('This are the best days of our lifes.')).toEqual(['This are>These are', 'lifes>lives']);
    expect(fixes('its to far')).toEqual(["its>it's", 'to>too']);
    // Correct English is left alone.
    for (const t of ['Does he have a car?', 'The books that are here are mine.', 'It is better than expected, and then we left.', 'They have been to far more countries.', 'Let it go.', 'The Toronto Maple Leafs won.']) {
      expect(fixes(t), t).toEqual([]);
    }
  });
  it('applies fixes by code point, so emoji before an error do not shift it', () => {
    const text = '😀 Their going home.';
    const hit: LintHit = { start: 2, end: 7, kind: 'Grammar', message: 'm', suggestions: [{ kind: 'replace', text: "They're" }], by: 'Harper' };
    expect(applyFixes(text, [hit])).toBe("😀 They're going home.");
    expect(applyFixes('This is is it.', [{ start: 5, end: 10, kind: 'Repetition', message: 'm', suggestions: [{ kind: 'replace', text: 'is' }], by: 'Harper' }])).toBe('This is it.');
  });
});

describe('grammar: answers', () => {
  const fakeLint: LintFn = async (text, dialect) => {
    const hits: LintHit[] = [];
    const add = (word: string, fix: string, kind: string) => {
      const at = [...text].join('').indexOf(word);
      if (at >= 0) hits.push({ start: at, end: at + word.length, kind, message: `m ${word}`, suggestions: [{ kind: 'replace', text: fix }], by: 'Harper' });
    };
    add('tomorow', 'tomorrow', 'Spelling');
    add('Their going', "They're going", 'Grammar');
    add('dont', "don't", 'Spelling');
    if (dialect === 'American') add('colour', 'color', 'Spelling');
    return hits;
  };
  const g = new GrammarCheck({ lint: fakeLint, now: () => NOW });

  it('lists each error with its fix and gives the corrected text', async () => {
    const r = await g.check({ text: 'Their going to the store tomorow and they was late.' });
    expect(r.body).toMatchObject({ has_errors: true, error_count: 3, spelling_errors: 1, grammar_errors: 2, dialect: 'American', corrected_text: "They're going to the store tomorrow and they were late." });
    expect(r.body.answer).toBe(
      'Found 3 errors (1 spelling, 2 grammar): "Their" → "They\'re"; "tomorow" → "tomorrow"; "was" → "were". Corrected text: "They\'re going to the store tomorrow and they were late." Checked offline with Harper 3.2.0 in American English (no dialect was named) on 31 Dec 2026 at 18:00 UTC.',
    );
    expect((r.body.corrections as { found_by: string }[]).map((c) => c.found_by)).toEqual(['Argus', 'Harper', 'Argus']);
  });
  it("lets an Argus agreement rule replace Harper's spelling-only fix", async () => {
    const r = await g.check({ text: 'She dont like it.' });
    expect(r.body.corrected_text).toBe("She doesn't like it.");
  });
  it('does not call British spelling wrong when no dialect is named, but does when American is asked for', async () => {
    const r = await g.check({ question: 'Proofread: The colour is nice.' });
    expect(r.body).toMatchObject({ has_errors: false, dialect: 'British' });
    expect(r.body.answer).toBe('No spelling or grammar errors were found in the text. Checked offline with Harper 3.2.0 in British English (no dialect was named and the text uses British spelling) on 31 Dec 2026 at 18:00 UTC.');
    const us = await g.check({ text: 'The colour is nice.', language: 'en-US' });
    expect(us.body).toMatchObject({ has_errors: true, dialect: 'American', corrected_text: 'The color is nice.' });
  });
  it('refuses text that is not English, empty instructions and over-long text', async () => {
    expect(await g.check({ text: 'Je suis allé au marché hier soir avec mes amis.' })).toMatchObject({ status: 422 });
    expect(await g.check({ text: 'Bonjour', language: 'French' })).toMatchObject({ status: 422 });
    expect(await g.check({ question: 'Check grammar', text: '' })).toMatchObject({ status: 400 });
    expect(await g.check({ text: 'a '.repeat(3001) })).toMatchObject({ status: 400 });
  });
  it('says so when the checker fails', async () => {
    const broken = new GrammarCheck({ lint: async () => Promise.reject(new Error('wasm')), now: () => NOW });
    expect(await broken.check({ text: 'Hello there, friend.' })).toMatchObject({ status: 503 });
  });
  it('pins the Harper version it reports to the installed package', () => {
    const pkg = JSON.parse(fs.readFileSync(path.resolve(here, '../../node_modules/harper.js/package.json'), 'utf8')) as { version: string; license: string };
    expect(pkg.version).toBe(HARPER_VERSION);
    expect(pkg.license).toBe('Apache-2.0');
  });
  it('works end to end with the real Harper, offline', async () => {
    const real = new GrammarCheck({ lint: harperLint(), now: () => NOW });
    const r = await real.check({ question: 'Correct the typos in: "I recieved the pakage and it save money."' });
    expect(r.body.corrected_text).toBe('I received the package and it saves money.');
    const uk = await real.check({ text: 'The colour of the organisation is grey.' });
    expect(uk.body).toMatchObject({ has_errors: false, dialect: 'British' });
  }, 30_000);
});

// ---------- served by the app ----------

describe('plain-English miners in the app', () => {
  it('serve their routes (GET and POST) and their YAMLs', async () => {
    const app = await buildApp(loadConfig({}), {
      logger: false,
      poolDepth: new PoolDepth({ readPools: async () => ({ status: 404, body: { error: 'none' } }), quote: async () => ({ status: 404, body: { error: 'none' } }) } as unknown as PoolLiquidityMiner),
      uptime: new Uptime({ probe: async () => ({ ok: false, stage: 'dns', code: 'ENOTFOUND', message: 'x', ip: null }), statusPage: async () => null, now: () => NOW, region: null }),
      grammar: new GrammarCheck({ lint: async () => [], now: () => NOW }),
    });
    const get = await app.inject({ url: '/telegraph/miner/grammar?text=' + encodeURIComponent('Hello there, my friend.') });
    expect(get.statusCode).toBe(200);
    expect(get.json().has_errors).toBe(false);
    const post = await app.inject({ method: 'POST', url: '/telegraph/miner/uptime', payload: { question: 'Is nothing-here-argus.com up?' } });
    expect(post.json()).toMatchObject({ up: false, status: 'unreachable' });
    expect((await app.inject({ url: '/telegraph/miner/pool-depth?pool=X/Y&chain=base' })).statusCode).toBe(404);
    for (const f of ['miner-pool-depth.yaml', 'miner-uptime.yaml', 'miner-grammar.yaml']) {
      const y = await app.inject({ url: `/telegraph/${f}` });
      expect(y.statusCode, f).toBe(200);
      expect(y.headers['content-type']).toContain('text/yaml');
      const disk = fs.readFileSync(path.resolve(here, '../../telegraph', f));
      expect(crypto.createHash('sha256').update(y.rawPayload).digest('hex')).toBe(crypto.createHash('sha256').update(disk).digest('hex'));
    }
    for (const h of ['pool-depth', 'uptime', 'grammar']) expect((await app.inject({ url: `/telegraph/miner/${h}/health` })).json().ok).toBe(true);
    await app.close();
  });
});
