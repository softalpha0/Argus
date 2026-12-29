import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify, { type FastifyInstance } from 'fastify';
import cors from '@fastify/cors';
import cookie from '@fastify/cookie';
import websocket from '@fastify/websocket';
import fastifyStatic from '@fastify/static';
import type { Config } from './config.js';
import type { FastifyRequest } from 'fastify';
import { marketOf, type Exchange } from './exchange/Exchange.js';
import type { ExecutionManager } from './engine/ExecutionManager.js';
import type { Store } from './store/Store.js';
import { registerRoutes } from './api/routes.js';
import { marketView, registerLive } from './api/live.js';
import type { Accounts } from './users/Accounts.js';
import { registerConnect } from './api/connect.js';
import { registerFunds } from './api/funds.js';
import { registerKeys } from './api/keys.js';
import { makeAuth } from './api/auth.js';
import type { ApiKeys } from './users/ApiKeys.js';
import { registerV1 } from './api/v1.js';
import { registerMcpHttp } from './api/mcpHttp.js';
import { registerWebhooks } from './api/webhooks.js';
import type { Webhooks } from './webhooks/Webhooks.js';
import { buildReceipt, executionView, type ExecutionSnapshot } from './api/receipt.js';
import type { Execution } from './engine/Execution.js';
import type { Idempotency } from './api/idempotency.js';
import { registerTelegraph } from './api/telegraph.js';
import type { TelegraphLedger } from './telegraph/Ledger.js';
import { MinerStats, StrikePriceMiner, registerMiner } from './telegraph/miner.js';
import { PoolLiquidityMiner, registerPoolLiquidityMiner } from './telegraph/poolLiquidity.js';
import { AsxFinancialMiner, registerAsxFinancialMiner } from './telegraph/asxFinancial.js';
import { AsxPriceMiner, registerAsxPriceMiner } from './telegraph/asxPrice.js';
import { MarketQuotes, loadMarketQuoteYamls, registerMarketQuoteMiners } from './telegraph/marketQuotes.js';
import { PublicIntel, loadPublicIntelYamls, registerPublicIntelMiners } from './telegraph/publicIntel.js';
import { ChainNet, loadChainNetYamls, registerChainNetMiners } from './telegraph/chainNet.js';
import { ChainData, loadChainDataYamls, registerChainDataMiners } from './telegraph/chainData.js';
import { WorldData, loadWorldDataYamls, registerWorldDataMiners } from './telegraph/worldData.js';
import { PublicRecords, loadPublicRecordYamls, registerPublicRecordMiners } from './telegraph/publicRecords.js';
import { BusinessData, loadBusinessDataYamls, registerBusinessDataMiners } from './telegraph/businessData.js';
import { ExtraData, loadExtraDataYamls, registerExtraDataMiners } from './telegraph/extraData.js';
import { OpsData, loadOpsDataYamls, registerOpsDataMiners } from './telegraph/opsData.js';
import { SecData, loadSecDataYamls, registerSecDataMiners } from './telegraph/secData.js';
import { TextData, loadTextDataYamls, registerTextDataMiners } from './telegraph/textData.js';
import { KnowledgeData, loadKnowledgeDataYamls, registerKnowledgeDataMiners } from './telegraph/knowledgeData.js';
import { RouteData, loadRouteDataYamls, registerRouteDataMiners } from './telegraph/routeData.js';
import { WashData, loadWashDataYamls, registerWashDataMiners } from './telegraph/washData.js';
import { ResearchData, loadResearchDataYamls, registerResearchDataMiners } from './telegraph/researchData.js';
import { registerAgentCard } from './telegraph/erc8004.js';
import { registerX402Sales, type X402SalesLedger } from './x402/sales.js';
import { privateKeyToAccount } from 'viem/accounts';


const here = path.dirname(fileURLToPath(import.meta.url));
// Works from both src/ (tsx) and dist/ (built).
const webDist = path.resolve(here, '../../web/dist');

export interface AppDeps {
  logger?: boolean;
  exchange?: Exchange;
  manager?: ExecutionManager;
  store?: Store;
  accounts?: Accounts;
  apiKeys?: ApiKeys;
  idempotency?: Idempotency;
  /** v1 event stream refresh; tests shorten it. */
  streamTickMs?: number;
  /** MCP execute polling interval; tests shorten it. */
  mcpPollMs?: number;
  webhooks?: Webhooks;
  /** The public Telegraph proof ledger, when Telegraph is on. */
  telegraphLedger?: TelegraphLedger;
  /** Requests Argus's Telegraph miner served (persisted). */
  minerStats?: MinerStats;
  liquidityMinerStats?: MinerStats;
  /** Injected in tests so no real RPC is called. */
  poolLiquidityMiner?: PoolLiquidityMiner;
  asxMinerStats?: MinerStats;
  asxMiner?: AsxFinancialMiner;
  asxPriceMiner?: AsxPriceMiner;
  marketQuotes?: MarketQuotes;
  publicIntel?: PublicIntel;
  chainNet?: ChainNet;
  chainData?: ChainData;
  worldData?: WorldData;
  publicRecords?: PublicRecords;
  businessData?: BusinessData;
  extraData?: ExtraData;
  opsData?: OpsData;
  secData?: SecData;
  textData?: TextData;
  knowledgeData?: KnowledgeData;
  routeData?: RouteData;
  washData?: WashData;
  researchData?: ResearchData;
  /** Risk checks sold over x402, when selling is on. */
  x402Sales?: X402SalesLedger;
}

export async function buildApp(config: Config, opts: AppDeps = {}): Promise<FastifyInstance> {
  const app = Fastify({
    // Render and most hosts terminate TLS at a proxy; trust it so req.protocol is right.
    trustProxy: true,
    logger: opts.logger === false ? false : {
      level: config.production ? 'info' : 'debug',
      // Never log credentials.
      redact: ['req.headers.cookie', 'req.headers.authorization', 'req.headers["x-api-wallet-signature"]', 'req.headers["x-api-wallet-public-key"]'],
    },
  });

  if (!config.production) {
    await app.register(cors, { origin: true, credentials: true });
  }
  await app.register(cookie);
  // Compress socket frames: book snapshots are repetitive JSON and shrink several times over.
  await app.register(websocket, { options: { perMessageDeflate: { threshold: 1024 } } });

  app.get('/healthz', async () => ({ ok: true }));

  app.get('/api/config', async () => ({
    env: config.env,
    symbol: config.symbol,
    argusFeeBps: config.argusFeeBps,
    takerFee: config.takerFee,
    makerFee: config.makerFee,
    liveConfigured: config.liveConfigured,
    liveNotConfiguredReason: config.liveNotConfiguredReason,
    symbols: opts.exchange?.markets?.size ? [...opts.exchange.markets.keys()] : [config.symbol],
  }));

  if (opts.exchange && opts.manager && opts.store) {
    const auth = makeAuth(opts.accounts ?? null, opts.apiKeys ?? null, config.env);
    if (opts.accounts) {
      registerConnect(app, config, opts.accounts);
      // Deposits and withdrawals stay browser-session only.
      registerFunds(app, opts.accounts, auth.sessionOwner, config.symbol);
    }
    if (opts.apiKeys) registerKeys(app, opts.apiKeys, opts.manager, auth.sessionOwner);
    const market = opts.exchange.market;
    app.get<{ Querystring: { symbol?: string } }>('/api/market', async (req, reply) => {
      const q = req.query.symbol?.trim().toUpperCase();
      const m = q ? marketOf(opts.exchange!, q.endsWith('-USD') ? q : `${q}-USD`) : market;
      if (!m) return reply.code(404).send({ error: `Argus doesn't follow ${q}` });
      return { ...marketView(m, m.symbol), ...m.health() };
    });
    registerRoutes(app, { config, manager: opts.manager, store: opts.store, ownerOf: auth.ownerOf, callerOf: auth.caller });
    registerLive(app, opts.exchange.markets?.size ? [...opts.exchange.markets.values()] : [market], opts.manager, auth.ownerOf);
    if (opts.idempotency) {
      registerV1(app, {
        manager: opts.manager,
        venue: { exchange: opts.exchange.id, network: config.env, symbol: config.symbol },
        callerOf: auth.caller,
        idempotency: opts.idempotency,
        streamTickMs: opts.streamTickMs,
      });
      registerMcpHttp(app, auth.caller, { pollMs: opts.mcpPollMs });
    }
    if (opts.webhooks) {
      const webhooks = opts.webhooks;
      const manager = opts.manager;
      const venue = { exchange: opts.exchange.id, network: config.env, symbol: config.symbol };
      registerWebhooks(app, webhooks, auth.sessionOwner);
      // Owners get "execution.finished" with the same view and receipt the v1 API returns.
      const onDone = (e: Execution) => {
        if (!e.owner) return;
        const j = e.toJSON() as unknown as ExecutionSnapshot;
        const meta = manager.metaOf(e.id);
        webhooks.emit(e.owner, 'execution.finished', { execution: executionView(j, venue, meta), receipt: buildReceipt(j, venue, meta) });
      };
      manager.on('done', onDone);
      app.addHook('onClose', async () => {
        manager.off('done', onDone);
      });
    }
  }

  if (config.telegraphMiner.enabled) {
    const market = opts.exchange?.market;
    const base = config.symbol.split(/[-/_]/)[0]!.toUpperCase();
    const miner = new StrikePriceMiner({
      restUrl: config.telegraphMiner.restUrl,
      // Argus's own live book is used only when it follows mainnet; testnet prices drift from the real market.
      liveBook:
        market && config.env === 'mainnet'
          ? { symbol: base, bestBid: () => market.book.bestBid()?.price ?? null, bestAsk: () => market.book.bestAsk()?.price ?? null, isLive: () => market.isLive }
          : null,
    });
    let yaml: string | null = null;
    try {
      yaml = fs.readFileSync(path.resolve(here, '../../telegraph/miner.yaml'), 'utf8');
    } catch {
      /* not shipped */
    }
    registerMiner(app, miner, { apiKey: config.telegraphMiner.apiKey, yaml, stats: opts.minerStats ?? null, logger: app.log as never });
  }

  if (config.liquidityMiner.enabled) {
    let yaml: string | null = null;
    try {
      yaml = fs.readFileSync(path.resolve(here, '../../telegraph/miner-liquidity.yaml'), 'utf8');
    } catch {
      /* not shipped */
    }
    registerPoolLiquidityMiner(app, opts.poolLiquidityMiner ?? new PoolLiquidityMiner(), {
      apiKey: config.liquidityMiner.apiKey,
      yaml,
      stats: opts.liquidityMinerStats ?? null,
      logger: app.log as never,
    });
  }

  if (config.asxMiner.enabled) {
    let yaml: string | null = null;
    try {
      yaml = fs.readFileSync(path.resolve(here, '../../telegraph/miner-asx.yaml'), 'utf8');
    } catch {
      /* not shipped */
    }
    // Keyless, like the miners that pass validation: it only reads public market data, and a key
    // lost in a registration edit left Telegraph unable to call it.
    registerAsxFinancialMiner(app, opts.asxMiner ?? new AsxFinancialMiner(), {
      apiKey: null,
      yaml,
      stats: opts.asxMinerStats ?? null,
      logger: app.log as never,
    });

    let priceYaml: string | null = null;
    try {
      priceYaml = fs.readFileSync(path.resolve(here, '../../telegraph/miner-asx-price.yaml'), 'utf8');
    } catch {
      /* not shipped */
    }
    registerAsxPriceMiner(app, opts.asxPriceMiner ?? new AsxPriceMiner(), { yaml: priceYaml, logger: app.log as never });
    // US share prices and currency rates for the exact-answer intents (same public-data, keyless setup).
    registerMarketQuoteMiners(app, opts.marketQuotes ?? new MarketQuotes(), {
      yamls: loadMarketQuoteYamls(path.resolve(here, '../../telegraph')),
      logger: app.log as never,
    });
    // Crypto price, weather, TLS certificate and CVE score: more exact-answer intents, keyless.
    const publicIntel = opts.publicIntel ?? new PublicIntel();
    registerPublicIntelMiners(app, publicIntel, {
      yamls: loadPublicIntelYamls(path.resolve(here, '../../telegraph')),
      logger: app.log as never,
    });
    // Gas price, balance at a block, wallet balance, DNS, email DNS and IP location: read from the source, keyless.
    registerChainNetMiners(app, opts.chainNet ?? new ChainNet(), {
      yamls: loadChainNetYamls(path.resolve(here, '../../telegraph')),
      logger: app.log as never,
    });
    // DeFi TVL, token supply, transaction lookup, BTC hashprice, validator balance and unemployment rate.
    registerChainDataMiners(app, opts.chainData ?? new ChainData(), {
      yamls: loadChainDataYamls(path.resolve(here, '../../telegraph')),
      logger: app.log as never,
    });
    // Lending yield, weather forecast, sanctions screening, company registry, game result and sports score.
    const worldData = opts.worldData ?? new WorldData();
    registerWorldDataMiners(app, worldData, {
      yamls: loadWorldDataYamls(path.resolve(here, '../../telegraph')),
      logger: app.log as never,
    });
    // Past weather, storm risk, SEC filings, token holder count and academic paper search.
    registerPublicRecordMiners(app, opts.publicRecords ?? new PublicRecords(), {
      yamls: loadPublicRecordYamls(path.resolve(here, '../../telegraph')),
      logger: app.log as never,
    });
    // Card BIN check, VAT number check, driving ETA and news headlines.
    registerBusinessDataMiners(app, opts.businessData ?? new BusinessData(), {
      yamls: loadBusinessDataYamls(path.resolve(here, '../../telegraph')),
      logger: app.log as never,
    });
    // CAISO grid price, published interest rates, URL safety and threat indicators.
    registerExtraDataMiners(app, opts.extraData ?? new ExtraData({ game: (g) => worldData.game(g, 'result') }), {
      yamls: loadExtraDataYamls(path.resolve(here, '../../telegraph')),
      logger: app.log as never,
    });
    // Service uptime against an SLA, and cross-chain transfer and contract state.
    registerOpsDataMiners(app, opts.opsData ?? new OpsData(), {
      yamls: loadOpsDataYamls(path.resolve(here, '../../telegraph')),
      logger: app.log as never,
    });
    // CVE triage (NVD score, EPSS, CISA KEV) and package or site security review (OSV.dev, headers).
    registerSecDataMiners(app, opts.secData ?? new SecData({ cve: (id) => publicIntel.cve(id) }), {
      yamls: loadSecDataYamls(path.resolve(here, '../../telegraph')),
      logger: app.log as never,
    });
    // Translation (MyMemory, Google Translate) and sentiment (AFINN word list).
    registerTextDataMiners(app, opts.textData ?? new TextData(), {
      yamls: loadTextDataYamls(path.resolve(here, '../../telegraph')),
      logger: app.log as never,
    });
    // Questions about Telegraph, answered by quoting Telegraph's own docs.
    registerKnowledgeDataMiners(app, opts.knowledgeData ?? new KnowledgeData(), {
      yamls: loadKnowledgeDataYamls(path.resolve(here, '../../telegraph')),
      logger: app.log as never,
    });
    // Best ETH/USDC route across aggregators and Uniswap; wash-trading check on DEX pools.
    registerRouteDataMiners(app, opts.routeData ?? new RouteData(), { yamls: loadRouteDataYamls(path.resolve(here, '../../telegraph')), logger: app.log as never });
    registerWashDataMiners(app, opts.washData ?? new WashData(), { yamls: loadWashDataYamls(path.resolve(here, '../../telegraph')), logger: app.log as never });
    // Research questions answered from Wikipedia and OpenAlex papers.
    registerResearchDataMiners(app, opts.researchData ?? new ResearchData(), { yamls: loadResearchDataYamls(path.resolve(here, '../../telegraph')), logger: app.log as never });
  }

  // ERC-8004 agent card: only the public address of the paying wallet is derived, never the key itself.
  let payerAddress: string | null = null;
  try {
    payerAddress = config.telegraph.privateKey ? privateKeyToAccount(config.telegraph.privateKey).address : null;
  } catch {
    payerAddress = null;
  }
  registerAgentCard(app, {
    baseUrl: config.publicUrl,
    agentId: config.erc8004AgentId,
    payerAddress,
    minerId: config.telegraphMiner.enabled ? config.telegraph.selfMinerId : null,
    symbols: config.symbols,
    x402: !!config.x402Sell,
  });

  if (config.x402Sell && opts.x402Sales && opts.manager && opts.exchange) {
    registerX402Sales(app, { manager: opts.manager, settings: config.x402Sell, ledger: opts.x402Sales, venue: { exchange: opts.exchange.id, network: config.env } });
  }

  if (opts.telegraphLedger) {
    registerTelegraph(app, opts.telegraphLedger, { nodeUrl: config.telegraph.nodeUrl, network: config.env, mode: config.telegraph.mode, minerStats: opts.minerStats });
  }

  if (fs.existsSync(path.join(webDist, 'index.html'))) {
    await app.register(fastifyStatic, { root: webDist });
    // SPA fallback for client-side routes.
    app.setNotFoundHandler((req, reply) => {
      if (req.method === 'GET' && !req.url.startsWith('/api') && !req.url.startsWith('/v1') && !req.url.startsWith('/mcp') && !req.url.startsWith('/live')) {
        return reply.sendFile('index.html');
      }
      return reply.code(404).send({ error: 'Not found' });
    });
  }

  return app;
}
