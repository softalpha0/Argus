import { encodeFunctionData, erc20Abi } from 'viem';
import { describe, expect, it } from 'vitest';
import { checkPermit, checkTx, PolicyError, type TxPolicy } from '../src/uniswap/policy.js';

const USDC = '0x036CbD53842c5426634e7929541eC2318f3dCF7e' as const;
const ME = '0xf76BA6280aAda755b3Be5e3d50ff8FE6e17E3BF5' as const;
const ROUTER = '0x00000000000000000000000000000000000000b2' as const;
const UR = '0x00000000000000000000000000000000000000c3' as const;
const PERMIT2 = '0x00000000000000000000000000000000000000d4' as const;
const EVIL = '0x00000000000000000000000000000000000000ee' as const;

const P: TxPolicy = { chainId: 84532, wallet: ME, tokenIn: USDC, v3Router: ROUTER, permit2: PERMIT2, universalRouter: UR, maxAmount: 5_000_000n };
const approve = (spender: string, amount: bigint) => encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [spender as `0x${string}`, amount] });
const transfer = encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [EVIL, 1n] });

describe('checkTx', () => {
  it('allows swaps to the two routers and bounded approvals to known spenders', () => {
    expect(() => checkTx('swap', { to: ROUTER, data: '0x01' }, P)).not.toThrow();
    expect(() => checkTx('swap', { to: UR.toUpperCase().replace('0X', '0x'), data: '0x01' }, P)).not.toThrow();
    expect(() => checkTx('approve', { to: USDC, data: approve(PERMIT2, 5_000_000n) }, P)).not.toThrow();
    expect(() => checkTx('reset', { to: USDC, data: approve(PERMIT2, 0n) }, P)).not.toThrow();
  });

  it('refuses everything else', () => {
    const cases: [string, Parameters<typeof checkTx>[1], RegExp][] = [
      ['unknown contract', { to: EVIL, data: '0x01' }, /not an allowed contract/],
      ['Permit2 directly', { to: PERMIT2, data: '0x01' }, /not an allowed contract/],
      ['transfer on the token', { to: USDC, data: transfer }, /only approve/],
      ['approve to a stranger', { to: USDC, data: approve(EVIL, 1n) }, /unknown spender/],
      ['approve too much', { to: USDC, data: approve(ROUTER, 5_000_001n) }, /more than the order/],
      ['ETH value', { to: ROUTER, data: '0x01', value: '1' }, /ETH value/],
      ['other chain', { to: ROUTER, data: '0x01', chainId: 8453 }, /chain 8453/],
      ['other sender', { to: ROUTER, data: '0x01', from: EVIL }, /not our wallet/],
    ];
    for (const [name, tx, msg] of cases) {
      expect(() => checkTx(name, tx, P), name).toThrow(PolicyError);
      expect(() => checkTx(name, tx, P), name).toThrow(msg);
    }
  });

  it('does not allow the Universal Router as a spender when the API path is off', () => {
    const v3only = { ...P, permit2: undefined, universalRouter: undefined };
    expect(() => checkTx('approve', { to: USDC, data: approve(UR, 1n) }, v3only)).toThrow(/unknown spender/);
    expect(() => checkTx('swap', { to: UR, data: '0x01' }, v3only)).toThrow(/not an allowed contract/);
  });
});

describe('checkPermit', () => {
  const now = 1_800_000_000_000; // ms
  const s = now / 1000;
  const good = () => ({
    domain: { name: 'Permit2', chainId: 84532, verifyingContract: PERMIT2 as string },
    values: { details: { token: USDC as string, amount: '5000000', expiration: String(s + 7 * 86400), nonce: '3' }, spender: UR as string, sigDeadline: String(s + 1800) },
  });

  it('accepts a permit that matches the order', () => {
    expect(() => checkPermit(good(), P, now)).not.toThrow();
  });

  it('refuses any other permit', () => {
    const bad: [string, (p: ReturnType<typeof good>) => void, RegExp][] = [
      ['not Permit2', (p) => (p.domain.verifyingContract = EVIL), /not Permit2/],
      ['other chain', (p) => (p.domain.chainId = 1), /chain 1/],
      ['other spender', (p) => (p.values.spender = EVIL), /not the Universal Router/],
      ['other token', (p) => (p.values.details.token = EVIL), /not the order's token/],
      ['too much', (p) => (p.values.details.amount = '5000001'), /more than the order/],
      ['max uint160', (p) => (p.values.details.amount = String(2n ** 160n - 1n)), /more than the order/],
      ['long signature deadline', (p) => (p.values.sigDeadline = String(s + 7200)), /next hour/],
      ['expired signature', (p) => (p.values.sigDeadline = String(s - 1)), /next hour/],
      ['long allowance', (p) => (p.values.details.expiration = String(s + 31 * 86400)), /30 days/],
      ['not a number', (p) => (p.values.details.amount = 'lots'), /not numbers/],
    ];
    for (const [name, mutate, msg] of bad) {
      const p = good();
      mutate(p);
      expect(() => checkPermit(p, P, now), name).toThrow(msg);
    }
  });

  it('refuses every permit when the addresses are not configured', () => {
    expect(() => checkPermit(good(), { ...P, permit2: undefined }, now)).toThrow(/not configured/);
  });
});
