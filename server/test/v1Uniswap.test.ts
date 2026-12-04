import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import pino from 'pino';
import { ExecutionManager } from '../src/engine/ExecutionManager.js';
import { FileDocStore } from '../src/db/DocStore.js';
import { Store } from '../src/store/Store.js';
import { ApiKeys } from '../src/users/ApiKeys.js';
import { Idempotency } from '../src/api/idempotency.js';
import { loadConfig } from '../src/config.js';
import { buildApp } from '../src/app.js';
import { verifyReceipt } from '../src/uniswap/receipt.js';
import { fakeExchange } from './helpers.js';
import { makeJobs } from './uniswapHelpers.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'argus-v1uni-'));
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c();
});

async function setup(opts: { uniswap?: boolean; gate?: Promise<void> } = {}) {
  const config = loadConfig({ STRIKE_ENV: 'testnet', BUILDER_CODE: 'Argus', ARGUS_MASTER_KEY: 'ab'.repeat(32), DATA_DIR: tmp() });
  const db = new FileDocStore(tmp());
  const store = await Store.open(db);
  const apiKeys = new ApiKeys(db, 'testnet/api-keys');
  await apiKeys.init();
  const idempotency = new Idempotency(db, 'testnet/idempotency');
  await idempotency.init();
  const exchange = fakeExchange();
  const manager = new ExecutionManager(config, exchange, store, pino({ level: 'silent' }));
  const jobs = makeJobs({ gate: opts.gate });
  const uniswap = opts.uniswap === false ? undefined : { jobs, allowed: (o: string) => o === 'W1' };
  const app = await buildApp(config, { logger: false, exchange, manager, store, accounts: { sessions: { get: () => undefined } } as never, apiKeys, idempotency, uniswap });
  const { key } = await apiKeys.create('W1', {});
  const { key: other } = await apiKeys.create('W2', {});
  cleanups.push(async () => {
    await jobs.idle();
    await manager.shutdown();
    await app.close();
  });
  return { app, jobs, h: (k = key) => ({ authorization: `Bearer ${k}` }), other };
}

const order = { venue: 'uniswap', tokenIn: 'USDC', amountIn: '3', slices: 3, deadlineSec: 30, maxSlippageBps: 100 };

describe('/v1 executions with venue "uniswap"', () => {
  it('starts, reads, lists and returns a verifiable receipt', async () => {
    const { app, jobs, h } = await setup();
    const res = await app.inject({ method: 'POST', url: '/v1/executions', headers: h(), payload: { ...order, clientRef: 'desk-1' } });
    expect(res.statusCode).toBe(201);
    const job = res.json();
    expect(job).toMatchObject({ object: 'execution', venue: 'uniswap', state: 'running', tokenIn: 'USDC', tokenOut: 'WETH', clientRef: 'desk-1', source: 'api' });
    await jobs.idle();
    const got = (await app.inject({ method: 'GET', url: `/v1/executions/${job.id}`, headers: h() })).json();
    expect(got).toMatchObject({ state: 'done', outcome: 'filled', filledIn: '3' });
    const list = (await app.inject({ method: 'GET', url: '/v1/executions', headers: h() })).json();
    expect(list.data.map((x: { id: string }) => x.id)).toContain(job.id);
    const receipt = (await app.inject({ method: 'GET', url: `/v1/executions/${job.id}/receipt`, headers: h() })).json();
    expect(receipt).toMatchObject({ schema: 'argus.receipt.v1', id: job.id, venue: { exchange: 'uniswap' } });
    expect(verifyReceipt(receipt).ok).toBe(true);
  });

  it('applies defaults for slices, deadline and slippage', async () => {
    const { app, jobs, h } = await setup();
    const res = await app.inject({ method: 'POST', url: '/v1/executions', headers: h(), payload: { venue: 'uniswap', tokenIn: 'USDC', amountIn: '1' } });
    expect(res.json()).toMatchObject({ slices: 3, deadlineSec: 90, maxSlippageBps: 100 });
    jobs.cancel(res.json().id);
  });

  it('typed errors: not allowed, bad input, over the cap, busy, not configured', async () => {
    const { app, h, other } = await setup();
    const forbidden = await app.inject({ method: 'POST', url: '/v1/executions', headers: h(other), payload: order });
    expect(forbidden.statusCode).toBe(403);
    expect(forbidden.json().error.type).toBe('forbidden');
    const bad = await app.inject({ method: 'POST', url: '/v1/executions', headers: h(), payload: { ...order, amountIn: 3 } });
    expect(bad.json().error.type).toBe('invalid_request');
    const badSlices = await app.inject({ method: 'POST', url: '/v1/executions', headers: h(), payload: { ...order, slices: '3' } });
    expect(badSlices.statusCode).toBe(400);
    const over = await app.inject({ method: 'POST', url: '/v1/executions', headers: h(), payload: { ...order, amountIn: '50' } });
    expect(over.statusCode).toBe(403);
    expect(over.json().error.type).toBe('limit_exceeded');

    const off = await setup({ uniswap: false });
    const res = await off.app.inject({ method: 'POST', url: '/v1/executions', headers: off.h(), payload: order });
    expect(res.statusCode).toBe(503);
    expect(res.json().error.type).toBe('unavailable');
  });

  it('one at a time, receipt not ready while running, cancel, other owners see nothing', async () => {
    let release!: () => void;
    const { app, jobs, h, other } = await setup({ gate: new Promise<void>((r) => (release = r)) });
    const { id } = (await app.inject({ method: 'POST', url: '/v1/executions', headers: h(), payload: order })).json();
    const busy = await app.inject({ method: 'POST', url: '/v1/executions', headers: h(), payload: order });
    expect(busy.statusCode).toBe(409);
    expect((await app.inject({ method: 'GET', url: `/v1/executions/${id}/receipt`, headers: h() })).json().error.type).toBe('not_ready');
    expect((await app.inject({ method: 'GET', url: `/v1/executions/${id}`, headers: h(other) })).statusCode).toBe(404);
    expect((await app.inject({ method: 'POST', url: `/v1/executions/${id}/cancel`, headers: h() })).statusCode).toBe(200);
    release();
    await jobs.idle();
    expect((await app.inject({ method: 'GET', url: `/v1/executions/${id}`, headers: h() })).json().state).toBe('canceled');
  });

  it('idempotency key replays the same Uniswap execution', async () => {
    const { app, jobs, h } = await setup();
    const headers = { ...h(), 'idempotency-key': 'k-1' };
    const a = await app.inject({ method: 'POST', url: '/v1/executions', headers, payload: order });
    await jobs.idle();
    const b = await app.inject({ method: 'POST', url: '/v1/executions', headers, payload: order });
    expect(b.statusCode).toBe(200);
    expect(b.headers['idempotent-replayed']).toBe('true');
    expect(b.json().id).toBe(a.json().id);
  });

  it('streams events for a finished execution: execution then receipt', async () => {
    const { app, jobs, h } = await setup();
    const { id } = (await app.inject({ method: 'POST', url: '/v1/executions', headers: h(), payload: order })).json();
    await jobs.idle();
    const res = await app.inject({ method: 'GET', url: `/v1/executions/${id}/events`, headers: h() });
    const events = [...res.body.matchAll(/^event: (\w+)$/gm)].map((m) => m[1]);
    expect(events).toEqual(['execution', 'receipt']);
  });
});
