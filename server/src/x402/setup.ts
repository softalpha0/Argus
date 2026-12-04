// Build x402 payments from .env. Off (null) unless X402_PAY_TO is set and the Uniswap venue is on.

import { HTTPFacilitatorClient } from '@x402/core/server';
import { x402Client } from '@x402/core/client';
import type { Network } from '@x402/core/types';
import { UptoEvmScheme } from '@x402/evm/upto/client';
import { isAddress, parseUnits, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import type { DocStore } from '../db/DocStore.js';
import type { UniswapSetup } from '../uniswap/setup.js';
import { X402Gate } from './gate.js';
import { httpSend, X402Payer } from './payer.js';
import { X402Executions } from './payments.js';

export interface X402Setup {
  executions: X402Executions;
  /** Set when X402_DESK_PAYS=true: the Desk pays for its executions through /x402/execute. */
  deskPayer: X402Payer | null;
  payTo: string;
  network: Network;
}

export const DEFAULT_FACILITATOR = 'https://x402.org/facilitator';

export function x402FromEnv(env: NodeJS.ProcessEnv, uniswap: UniswapSetup | null, db: DocStore | undefined, log: (msg: string) => void): X402Setup | null {
  const get = (k: string) => env[k]?.trim() || '';
  const payTo = get('X402_PAY_TO');
  if (!payTo) {
    log('x402 off (set X402_PAY_TO to the address that receives fees)');
    return null;
  }
  if (!uniswap) {
    log('x402 off (the Uniswap venue is off)');
    return null;
  }
  if (!isAddress(payTo)) throw new Error('X402_PAY_TO is not a valid address');
  const usdc = get('USDC_ADDRESS');
  if (!isAddress(usdc)) throw new Error('USDC_ADDRESS is not a valid address');
  const network = `eip155:${Number(get('EVM_CHAIN_ID') || 84532)}` as Network;
  const feeBps = Number(get('ARGUS_FEE_BPS') || 2);
  if (!(feeBps > 0)) throw new Error('ARGUS_FEE_BPS must be above 0 for x402');
  const facilitatorUrl = get('X402_FACILITATOR_URL') || DEFAULT_FACILITATOR;
  const port = Number(get('PORT') || 8080);
  const base = (get('RENDER_EXTERNAL_URL') || `http://localhost:${port}`).replace(/\/$/, '');

  const gate = new X402Gate({ facilitator: new HTTPFacilitatorClient({ url: facilitatorUrl }), network, payTo, usdc, feeBps });
  const allowedPayers = (get('X402_ALLOWED_PAYERS') || uniswap.wallet)
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  const executions = new X402Executions({
    gate,
    jobs: uniswap.jobs,
    allowedPayers,
    explorer: get('BASESCAN_URL') || 'https://sepolia.basescan.org',
    resourceUrl: `${base}/x402/execute`,
    db,
    log,
  });
  uniswap.jobs.on('done', (view) => void executions.recordDone(view).catch((e) => log(`x402: could not save payment: ${(e as Error).message}`)));

  let deskPayer: X402Payer | null = null;
  if (get('X402_DESK_PAYS') === 'true') {
    const pk = get('DESK_PRIVATE_KEY');
    if (!pk) throw new Error('X402_DESK_PAYS=true needs DESK_PRIVATE_KEY');
    const account = privateKeyToAccount((pk.startsWith('0x') ? pk : `0x${pk}`) as Hex);
    const client = new x402Client().register(network, new UptoEvmScheme(account));
    deskPayer = new X402Payer({
      client,
      send: httpSend(get('X402_EXECUTE_URL') || `http://127.0.0.1:${port}/x402/execute`),
      network,
      usdc,
      payTo,
      maxFee: parseUnits(get('X402_MAX_FEE_USDC') || '0.01', 6),
      log,
    });
  }
  log(`x402 on (upto, ${network}, ${feeBps} bps, fees to ${payTo}, facilitator ${facilitatorUrl}${deskPayer ? ', the Desk pays' : ''})`);
  return { executions, deskPayer, payTo, network };
}
