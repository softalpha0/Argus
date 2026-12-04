// Typed client for the Uniswap Trading API: /check_approval, /quote, /swap.
// Rules follow the Uniswap AI swap-integration skill:
//  - /swap body is the quote response spread in (not wrapped), minus permitData/permitTransaction
//  - CLASSIC: signature and permitData are sent together or not at all; never permitData: null
//  - chain IDs are strings in /quote
//  - retry 429, 5xx and UpstreamTimeoutError with exponential backoff

export type Address = `0x${string}`;
export type Hex = `0x${string}`;

export interface TxRequest {
  to: Address;
  from?: Address;
  data: Hex;
  value?: string;
  chainId?: number;
  gasLimit?: string;
}

export interface PermitData {
  domain: Record<string, unknown>;
  types: Record<string, { name: string; type: string }[]>;
  values: Record<string, unknown>;
}

export interface ClassicQuote {
  input: { amount: string; token?: string };
  output: { amount: string; token?: string };
  priceImpact?: number;
  gasFeeUSD?: string;
  [k: string]: unknown;
}

export interface QuoteResponse {
  requestId?: string;
  routing: string;
  quote: ClassicQuote;
  permitData: PermitData | null;
  permitTransaction?: unknown;
  [k: string]: unknown;
}

export interface QuoteParams {
  tokenIn: Address;
  tokenOut: Address;
  amountIn: bigint;
  swapper: Address;
  slippagePct: number; // 0-100, e.g. 0.5
  protocols?: ('V2' | 'V3' | 'V4')[];
}

export class UniswapApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly errorCode?: string,
    readonly requestId?: string,
  ) {
    super(message);
    this.name = 'UniswapApiError';
  }
  /** The API could not route this request (as opposed to a bad key or bad input). */
  get noRoute(): boolean {
    return this.errorCode === 'UpstreamTimeoutError' || this.errorCode === 'NoRouteFoundError';
  }
}

export interface UniswapApiOptions {
  apiKey: string;
  chainId: number;
  baseUrl?: string;
  routerVersion?: string;
  decisionOrigin?: 'human_mediated' | 'autonomous';
  maxRetries?: number;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}

export const DEFAULT_API_URL = 'https://trade-api.gateway.uniswap.org/v1';

export class UniswapApi {
  private readonly baseUrl: string;
  private readonly headers: Record<string, string>;
  private readonly maxRetries: number;
  private readonly fetchFn: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(private readonly opts: UniswapApiOptions) {
    if (!opts.apiKey) throw new Error('Uniswap API key is required');
    this.baseUrl = (opts.baseUrl || DEFAULT_API_URL).replace(/\/$/, '');
    this.headers = {
      'content-type': 'application/json',
      'x-api-key': opts.apiKey,
      'x-universal-router-version': opts.routerVersion ?? '2.1.2',
      'x-agent-info': JSON.stringify({
        integration_name: 'argus',
        decision_origin: opts.decisionOrigin ?? 'autonomous',
        version: '0.1.0',
      }),
    };
    this.maxRetries = opts.maxRetries ?? 4;
    this.fetchFn = opts.fetch ?? fetch;
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  /** Approval tx needed before swapping `amount` of `token`, or null if already approved. */
  async checkApproval(walletAddress: Address, token: Address, amount: bigint): Promise<{ approval: TxRequest | null; cancel: TxRequest | null }> {
    const r = await this.post<{ approval?: TxRequest | null; cancel?: TxRequest | null }>('/check_approval', {
      walletAddress,
      token,
      amount: amount.toString(),
      chainId: this.opts.chainId,
    });
    return { approval: r.approval ?? null, cancel: r.cancel ?? null };
  }

  async quote(p: QuoteParams): Promise<QuoteResponse> {
    const chain = String(this.opts.chainId);
    return this.post<QuoteResponse>('/quote', {
      type: 'EXACT_INPUT',
      amount: p.amountIn.toString(),
      tokenInChainId: chain,
      tokenOutChainId: chain,
      tokenIn: p.tokenIn,
      tokenOut: p.tokenOut,
      swapper: p.swapper,
      slippageTolerance: p.slippagePct,
      routingPreference: 'BEST_PRICE',
      protocols: p.protocols ?? ['V2', 'V3', 'V4'],
    });
  }

  async swap(quote: QuoteResponse, signature?: Hex): Promise<TxRequest> {
    const r = await this.post<{ swap: TxRequest }>('/swap', buildSwapBody(quote, signature));
    validateTx(r.swap, this.opts.chainId);
    return r.swap;
  }

  private async post<T>(path: string, body: unknown): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      let res: Response;
      try {
        res = await this.fetchFn(`${this.baseUrl}${path}`, { method: 'POST', headers: this.headers, body: JSON.stringify(body) });
      } catch (e) {
        if (attempt < this.maxRetries) {
          await this.sleep(backoffMs(attempt));
          continue;
        }
        throw new UniswapApiError(`${path}: network error (${(e as Error).message})`, 0);
      }
      const text = await res.text();
      if (res.ok) return JSON.parse(text) as T;
      let parsed: { errorCode?: string; detail?: string; requestId?: string } = {};
      try {
        parsed = JSON.parse(text);
      } catch {
        /* not JSON */
      }
      const retryable = res.status === 429 || res.status >= 500 || parsed.errorCode === 'UpstreamTimeoutError';
      if (retryable && attempt < this.maxRetries) {
        await this.sleep(backoffMs(attempt));
        continue;
      }
      throw new UniswapApiError(
        `${path} -> HTTP ${res.status} ${parsed.errorCode ?? ''}: ${parsed.detail ?? text}`.trim(),
        res.status,
        parsed.errorCode,
        parsed.requestId,
      );
    }
  }
}

/** Exponential backoff with jitter, capped at 10 s. */
export function backoffMs(attempt: number, rand: () => number = Math.random): number {
  return Math.min(500 * 2 ** attempt + Math.floor(rand() * 200), 10_000);
}

/** /swap body: quote response spread in; signature + permitData only together (CLASSIC). */
export function buildSwapBody(quote: QuoteResponse, signature?: Hex): Record<string, unknown> {
  const { permitData, permitTransaction: _pt, ...clean } = quote;
  const body: Record<string, unknown> = { ...clean };
  if (signature && permitData && typeof permitData === 'object') {
    body.signature = signature;
    body.permitData = permitData;
  }
  return body;
}

/** Pre-broadcast checks: non-empty hex calldata, valid `to`, right chain. */
export function validateTx(tx: TxRequest, chainId: number, from?: Address): void {
  if (!tx || typeof tx.data !== 'string' || !/^0x[0-9a-fA-F]+$/.test(tx.data) || tx.data === '0x') {
    throw new Error('swap tx has empty or invalid calldata (quote may have expired)');
  }
  if (typeof tx.to !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(tx.to)) throw new Error('swap tx has an invalid "to" address');
  if (tx.chainId !== undefined && Number(tx.chainId) !== chainId) throw new Error(`swap tx is for chain ${tx.chainId}, expected ${chainId}`);
  if (from && tx.from && tx.from.toLowerCase() !== from.toLowerCase()) throw new Error('swap tx "from" is not our wallet');
}
