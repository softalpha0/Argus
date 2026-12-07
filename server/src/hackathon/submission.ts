/**
 * Telegraph Hackathon Season II submission API (https://anjoman.ai/docs/using/hackathon-submission-api).
 * Miners are submitted here, signed with personal_sign by the wallet that registered them.
 * Apps are submitted on the Anjoman website instead.
 */

export const SUBMISSION_API = 'https://backend.telegraphprotocol.com';
export const MINER_REGISTRATION_ID = '6262';
/** The wallet that registered miner 6262 (miner_address on the Telegraph node). */
export const MINER_OWNER = '0x6a66533af4e2edd299a097310df7f8e0935fb510';

export type SubmissionAction = 'submit' | 'edit' | 'withdraw';

/** The exact text to sign. The server refuses it 10 minutes after `issued`. */
export function signedMessage(o: { action: SubmissionAction; track: 'MINER' | 'WASM' | 'EVAL'; item: string; account: string; issued?: Date }): string {
  return ['Telegraph Hackathon S2', `Action: ${o.action}`, `Track: ${o.track}`, `Item: ${o.item}`, `Account: ${o.account}`, `Issued: ${(o.issued ?? new Date()).toISOString()}`].join('\n');
}

export interface Contact {
  contactName: string;
  contactEmail: string;
  discordUsername: string;
}

export const REPO_BRANCH_URL = 'https://github.com/softalpha0/Argus/tree/telegraph-s2';
export const REPO_URL = 'https://github.com/softalpha0/Argus';
/** The miner's own repo (each hackathon entry needs its own repository; this one opens on the miner's code). */
export const MINER_REPO_URL = 'https://github.com/softalpha0/argus-price-miner';

/** The answers for the Argus Price Miner entry (everything except the signature and contact). */
export function minerAnswers(o: { demoUrl?: string; githubUrl?: string } = {}) {
  const site = 'https://tradeargusio.xyz';
  return {
    projectName: 'Argus Price Miner',
    githubUrl: o.githubUrl ?? MINER_REPO_URL, // the API takes only https://github.com/owner/repo
    accessUrl: `${site}/#/miner`,
    liveUrl: `${site}/telegraph/miner/health`,
    ...(o.demoUrl ? { demoUrl: o.demoUrl } : {}),
    contentLinks: [
      'https://devnode.telegraphprotocol.com/api/miners/6262',
      `${site}/telegraph/miner.yaml`,
      `${site}/api/telegraph/summary`,
      MINER_REPO_URL,
    ],
    missions: ['exchange'],
    details: { pairs: 'CRYPTO_PRICE_USD' as unknown },
    publicSummary:
      "Argus Price Miner (registration 6262) is a Telegraph miner for CRYPTO_PRICE_USD. It sells the live USD price of BTC, ETH, SOL, XRP and BNB read from Strike Finance's mainnet perpetual order books: the mid of the best bid and ask, with the spread, the time, a confidence score and a plain-language explanation. It's a derivatives-venue source, different from the spot-exchange miners on the network. A one-sided, crossed or stale book is refused, never guessed. Built by the team behind Argus, the execution layer for AI trading agents, which runs its own live Strike L3 book.",
    howToRun: [
      'Use it: any Telegraph client can buy an answer for $0.01 (x402, Base Sepolia): POST https://devnode.telegraphprotocol.com/engine/v1/ask/6262 with {"intent":"CRYPTO_PRICE_USD","params":{"symbol":"BTC"}}.',
      'From the repo: git clone https://github.com/softalpha0/argus-price-miner, npm install, put a test wallet key in .env as TELEGRAPH_PRIVATE_KEY (Base Sepolia USDC from faucet.circle.com), then npm run telegraph:ask -w server -- BTC --miner 6262.',
      'Run your own copy: npm run dev starts the server; the miner endpoint is GET /telegraph/miner/price?symbol=BTC with the X-API-Key header (TELEGRAPH_MINER_API_KEY). The YAML is telegraph/miner.yaml.',
      `Live status and counters: ${site}/#/miner.`,
    ].join('\n'),
    evidence: [
      'Registration 6262 is active with CRYPTO_PRICE_USD approved and routable after Telegraph graded its first answers (2 asked, 2 passed): https://devnode.telegraphprotocol.com/api/miners/6262.',
      'It has served 155+ paid requests routed by the network (BTC, ETH, XRP, SOL, BNB), counted live at https://tradeargusio.xyz/api/telegraph/summary (argusMiner) and on https://tradeargusio.xyz/#/miner.',
      "Another team's app, MONEY OWED, buys prices from miner 6262 for bills paid in crypto: https://github.com/Jennycruzy/moneyowed/commit/9bfe0ed.",
      'On 30 Nov its answers were within 15 to 24 bps of CoinGecko spot for all five assets (Telegraph scores this intent with a 100 bps tolerance).',
      'The YAML served at https://tradeargusio.xyz/telegraph/miner.yaml matches the hash registered on-chain (40175ef9...e36790).',
      'Network: Telegraph testnet (payments in test USDC on Base Sepolia); prices come from Strike mainnet.',
    ].join('\n'),
  };
}

/** details.pairs is text (the API refuses an array). A fallback with the assets served, same signature. */
export const PAIRS_VARIANTS: unknown[] = ['CRYPTO_PRICE_USD', 'CRYPTO_PRICE_USD: BTC, ETH, SOL, XRP, BNB'];
