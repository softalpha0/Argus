// Uniswap venue for the sliced executor.
// Quotes through the Trading API first; when the API cannot route (UpstreamTimeoutError /
// NoRouteFoundError) it uses the v3 contracts and skips the API for a cooldown, so a sliced run
// does not wait on API retries before every slice. Fills are measured from the receipt's logs.
// Before anything is signed: the policy checks (allowed contracts, approve amounts, Permit2 message)
// and an eth_call simulation. An API transaction the policy refuses is not sent: that slice runs on v3.

import { decodeEventLog, erc20Abi } from 'viem';
import { UniswapApiError, validateTx, type Address, type Hex, type QuoteResponse, type TxRequest, type UniswapApi } from './api.js';
import type { SliceFill, SliceQuote, SliceVenue } from './executor.js';
import { checkPermit, checkTx, PolicyError, type TxPolicy } from './policy.js';
import { minOutFor, type UniswapV3 } from './v3.js';

export interface VenueWallet {
  account: { address: Address };
  sendTransaction(tx: { to: Address; data: Hex; value: bigint; gas?: bigint }): Promise<Hex>;
  signTypedData(args: never): Promise<Hex>;
}

export interface VenueReceipts {
  /** eth_call: throws if the call would revert. */
  call(args: { account: Address; to: Address; data: Hex; value: bigint }): Promise<unknown>;
  waitForTransactionReceipt(args: { hash: Hex }): Promise<{ status: 'success' | 'reverted'; logs: readonly { address: Address; data: Hex; topics: readonly Hex[] }[] }>;
}

export interface UniswapVenueOptions {
  api?: UniswapApi;
  v3: UniswapV3;
  wallet: VenueWallet;
  receipts: VenueReceipts;
  tokenIn: Address;
  tokenOut: Address;
  chainId: number;
  /** The order's total input: no approval or permit may be larger. */
  maxAmount: bigint;
  /** Needed for the Trading API path (from .env). Without both, the venue uses v3 only. */
  permit2?: Address;
  universalRouter?: Address;
  /** Slippage given to the API quote, in bps (default 50). */
  apiSlippageBps?: number;
  /** After the API fails to route, use v3 only for this long (default 5 min). */
  apiCooldownMs?: number;
  now?: () => number;
  log?: (msg: string) => void;
}

type V3Ref = { kind: 'v3'; fee: number };
type ApiRef = { kind: 'api'; quote: QuoteResponse };

export class UniswapVenue implements SliceVenue {
  private apiBlockedUntil = 0;
  private readonly now: () => number;
  private readonly log: (msg: string) => void;
  readonly txs: { label: string; hash: Hex }[] = [];
  private readonly api: UniswapApi | undefined;
  readonly policy: TxPolicy;

  constructor(private readonly o: UniswapVenueOptions) {
    this.now = o.now ?? Date.now;
    this.log = o.log ?? (() => {});
    this.api = o.api && o.permit2 && o.universalRouter ? o.api : undefined;
    if (o.api && !this.api) this.log('Uniswap API path off: set UNISWAP_PERMIT2 and UNISWAP_UNIVERSAL_ROUTER; using v3 only');
    this.policy = {
      chainId: o.chainId,
      wallet: o.wallet.account.address,
      tokenIn: o.tokenIn,
      v3Router: o.v3.cfg.router,
      permit2: o.permit2,
      universalRouter: o.universalRouter,
      maxAmount: o.maxAmount,
    };
  }

  get me(): Address {
    return this.o.wallet.account.address;
  }

  async quote(amountIn: bigint): Promise<SliceQuote> {
    if (this.api && this.now() >= this.apiBlockedUntil) {
      try {
        const q = await this.api.quote({
          tokenIn: this.o.tokenIn,
          tokenOut: this.o.tokenOut,
          amountIn,
          swapper: this.me,
          slippagePct: (this.o.apiSlippageBps ?? 50) / 100,
        });
        if (q.routing === 'CLASSIC') {
          return { amountIn, amountOut: BigInt(q.quote.output.amount), source: 'uniswap-api', ref: { kind: 'api', quote: q } satisfies ApiRef };
        }
        this.log(`API returned routing ${q.routing}; using v3`);
      } catch (e) {
        if (!(e instanceof UniswapApiError && e.noRoute)) throw e; // bad key etc. must surface
        this.apiBlockedUntil = this.now() + (this.o.apiCooldownMs ?? 5 * 60_000);
        this.log(`Uniswap API could not route (${e.errorCode}${e.requestId ? `, request ${e.requestId}` : ''}); using v3 contracts`);
      }
    }
    return this.quoteV3(amountIn);
  }

  private async quoteV3(amountIn: bigint): Promise<SliceQuote> {
    const q = await this.o.v3.bestQuote(this.o.tokenIn, this.o.tokenOut, amountIn);
    if (!q) throw new Error('No Uniswap v3 pool can fill this size');
    return { amountIn, amountOut: q.amountOut, source: 'uniswap-v3', ref: { kind: 'v3', fee: q.fee } satisfies V3Ref };
  }

  async execute(quote: SliceQuote, minOut: bigint): Promise<SliceFill> {
    const ref = quote.ref as ApiRef | V3Ref;
    if (ref?.kind === 'api') {
      // The API enforces its own slippage. If our guard is stricter, swap on v3 where we set it exactly.
      const apiMin = minOutFor(quote.amountOut, this.o.apiSlippageBps ?? 50);
      if (apiMin >= minOut) {
        try {
          return await this.executeApi(quote, ref.quote);
        } catch (e) {
          if (!(e instanceof PolicyError)) throw e;
          this.log(`refused the API transaction (${e.message}); executing this slice on v3`);
          return this.executeV3(await this.quoteV3(quote.amountIn), minOut);
        }
      }
      this.log('limit is tighter than the API slippage; executing this slice on v3');
      return this.executeV3(await this.quoteV3(quote.amountIn), minOut);
    }
    return this.executeV3(quote, minOut);
  }

  private async executeApi(slice: SliceQuote, q: QuoteResponse): Promise<SliceFill> {
    const api = this.api!;
    const ap = await api.checkApproval(this.me, this.o.tokenIn, slice.amountIn);
    // Check everything the API asks for before sending or signing any of it.
    if (ap.cancel) checkTx('reset approval', ap.cancel, this.policy);
    if (ap.approval) checkTx('approve Permit2', ap.approval, this.policy);
    if (q.permitData) checkPermit(q.permitData as never, this.policy, this.now());
    if (ap.cancel) await this.send('reset approval', ap.cancel);
    if (ap.approval) await this.send('approve Permit2', ap.approval);
    let signature: Hex | undefined;
    if (q.permitData) {
      const { EIP712Domain: _drop, ...types } = q.permitData.types;
      signature = await this.o.wallet.signTypedData({ domain: q.permitData.domain, types, primaryType: 'PermitSingle', message: q.permitData.values } as never);
    }
    const tx = await api.swap(q, signature);
    checkTx('swap (Uniswap API)', tx, this.policy);
    const { hash, received } = await this.sendAndMeasure('swap (Uniswap API)', tx);
    return { txHash: hash, amountIn: slice.amountIn, amountOut: received };
  }

  private async executeV3(slice: SliceQuote, minOut: bigint): Promise<SliceFill> {
    const { fee } = slice.ref as V3Ref;
    const allowance = await this.o.v3.allowance(this.o.tokenIn, this.me);
    if (allowance < slice.amountIn) await this.send('approve SwapRouter02', this.o.v3.approveTx(this.o.tokenIn, this.me, slice.amountIn));
    const tx = this.o.v3.swapTx({ tokenIn: this.o.tokenIn, tokenOut: this.o.tokenOut, fee, recipient: this.me, amountIn: slice.amountIn, minOut });
    const { hash, received } = await this.sendAndMeasure('swap (Uniswap v3)', tx);
    return { txHash: hash, amountIn: slice.amountIn, amountOut: received };
  }

  /** Approve enough for a whole run up front, so slices don't each need an approval (v3 path). */
  async approveV3For(total: bigint): Promise<void> {
    if ((await this.o.v3.allowance(this.o.tokenIn, this.me)) < total) {
      await this.send('approve SwapRouter02', this.o.v3.approveTx(this.o.tokenIn, this.me, total));
    }
  }

  private async send(label: string, tx: TxRequest): Promise<Hex> {
    return (await this.sendAndMeasure(label, tx)).hash;
  }

  private async sendAndMeasure(label: string, tx: TxRequest): Promise<{ hash: Hex; received: bigint }> {
    validateTx(tx, this.o.chainId, this.me);
    checkTx(label, tx, this.policy);
    const value = BigInt(tx.value ?? '0');
    try {
      await this.o.receipts.call({ account: this.me, to: tx.to, data: tx.data, value });
    } catch (e) {
      throw new Error(`${label} would revert (simulation): ${e instanceof Error ? e.message.split('\n')[0] : String(e)}`);
    }
    const hash = await this.o.wallet.sendTransaction({
      to: tx.to,
      data: tx.data,
      value,
      ...(tx.gasLimit ? { gas: (BigInt(tx.gasLimit) * 12n) / 10n } : {}),
    });
    this.txs.push({ label, hash });
    this.log(`${label}: ${hash}`);
    const receipt = await this.o.receipts.waitForTransactionReceipt({ hash });
    if (receipt.status !== 'success') throw new Error(`${label} reverted (${hash})`);
    return { hash, received: receivedAmount(receipt.logs, this.o.tokenOut, this.me) };
  }
}

/** Sum of tokenOut Transfer events to `to` in a receipt: what the wallet actually received. */
export function receivedAmount(logs: readonly { address: Address; data: Hex; topics: readonly Hex[] }[], token: Address, to: Address): bigint {
  let total = 0n;
  for (const l of logs) {
    if (l.address.toLowerCase() !== token.toLowerCase()) continue;
    try {
      const ev = decodeEventLog({ abi: erc20Abi, data: l.data, topics: l.topics as [Hex, ...Hex[]] });
      if (ev.eventName === 'Transfer' && ev.args.to.toLowerCase() === to.toLowerCase()) total += ev.args.value;
    } catch {
      /* not a Transfer */
    }
  }
  return total;
}
