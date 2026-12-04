// Executor-side checks run before anything is signed. Deny by default:
//   - transactions may only go to contracts we expect, with no ETH value;
//   - a call to a token may only be approve(), to a known spender, for at most the order amount;
//   - a Permit2 message may only be for Permit2 on this chain, our token, the Universal Router,
//     at most the order amount, with short deadlines.
// Every address comes from .env (never from the API response or from memory).

import { decodeFunctionData, erc20Abi, type Address, type Hex } from 'viem';

export class PolicyError extends Error {}

export interface TxPolicy {
  chainId: number;
  wallet: Address;
  tokenIn: Address;
  v3Router: Address;
  /** Set together, or the Trading API path stays off. */
  permit2?: Address;
  universalRouter?: Address;
  /** Largest approval or permit amount allowed: the order's total input. */
  maxAmount: bigint;
}

const same = (a?: string, b?: string) => !!a && !!b && a.toLowerCase() === b.toLowerCase();

/** Throws PolicyError unless the transaction is one we expect. */
export function checkTx(label: string, tx: { to: string; data: Hex; value?: string | bigint | null; chainId?: number | string; from?: string }, p: TxPolicy): void {
  if (tx.chainId !== undefined && tx.chainId !== null && Number(tx.chainId) !== p.chainId) throw new PolicyError(`${label}: chain ${tx.chainId}, expected ${p.chainId}`);
  if (tx.from && !same(tx.from, p.wallet)) throw new PolicyError(`${label}: "from" is not our wallet`);
  if (BigInt(tx.value ?? 0) !== 0n) throw new PolicyError(`${label}: sends ETH value, refused`);

  if (same(tx.to, p.tokenIn)) {
    let spender: Address;
    let amount: bigint;
    try {
      const d = decodeFunctionData({ abi: erc20Abi, data: tx.data });
      if (d.functionName !== 'approve') throw new Error(d.functionName);
      [spender, amount] = d.args as [Address, bigint];
    } catch {
      throw new PolicyError(`${label}: only approve() may be called on the token`);
    }
    const spenders = [p.v3Router, p.permit2, p.universalRouter].filter(Boolean);
    if (!spenders.some((s) => same(s, spender))) throw new PolicyError(`${label}: approve to unknown spender ${spender}`);
    if (amount > p.maxAmount) throw new PolicyError(`${label}: approval of ${amount} is more than the order (${p.maxAmount})`);
    return;
  }
  if (same(tx.to, p.v3Router) || same(tx.to, p.universalRouter)) return;
  throw new PolicyError(`${label}: "to" ${tx.to} is not an allowed contract`);
}

export interface PermitDataLike {
  domain: { chainId?: number | string; verifyingContract?: string; [k: string]: unknown };
  values: {
    details?: { token?: string; amount?: string | number | bigint; expiration?: string | number | bigint };
    spender?: string;
    sigDeadline?: string | number | bigint;
    [k: string]: unknown;
  };
}

const MAX_SIG_DEADLINE_SEC = 60 * 60; // the signature itself: 1 hour
const MAX_EXPIRATION_SEC = 30 * 24 * 60 * 60; // the Permit2 allowance it creates: 30 days

/** Throws PolicyError unless the Permit2 message is exactly what this order needs. */
export function checkPermit(pd: PermitDataLike, p: TxPolicy, nowMs: number): void {
  if (!p.permit2 || !p.universalRouter) throw new PolicyError('permit: Permit2 and Universal Router addresses are not configured');
  const now = BigInt(Math.floor(nowMs / 1000));
  const d = pd.values?.details ?? {};
  if (!same(pd.domain?.verifyingContract, p.permit2)) throw new PolicyError(`permit: verifying contract ${pd.domain?.verifyingContract} is not Permit2`);
  if (Number(pd.domain?.chainId) !== p.chainId) throw new PolicyError(`permit: chain ${pd.domain?.chainId}, expected ${p.chainId}`);
  if (!same(pd.values?.spender, p.universalRouter)) throw new PolicyError(`permit: spender ${pd.values?.spender} is not the Universal Router`);
  if (!same(d.token, p.tokenIn)) throw new PolicyError(`permit: token ${d.token} is not the order's token`);
  let amount: bigint, sigDeadline: bigint, expiration: bigint;
  try {
    amount = BigInt(d.amount ?? -1);
    sigDeadline = BigInt(pd.values.sigDeadline ?? -1);
    expiration = BigInt(d.expiration ?? -1);
  } catch {
    throw new PolicyError('permit: amount or deadlines are not numbers');
  }
  if (amount < 0n || amount > p.maxAmount) throw new PolicyError(`permit: amount ${amount} is more than the order (${p.maxAmount})`);
  if (sigDeadline < now || sigDeadline > now + BigInt(MAX_SIG_DEADLINE_SEC)) throw new PolicyError(`permit: signature deadline is not within the next hour`);
  if (expiration < now || expiration > now + BigInt(MAX_EXPIRATION_SEC)) throw new PolicyError(`permit: allowance expiration is not within 30 days`);
}
