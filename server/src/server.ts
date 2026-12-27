import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Config } from './config.js';
import { createPool, migrate, type Db } from './db/pool.js';
import { seed, DEMO_MATCH_ID } from './db/seed.js';
import { createStore, type Store } from './infra/store.js';
import { createLlm, type Llm } from './ai/llm.js';
import { authMiddleware } from './auth/auth.js';
import { PredictionService } from './predictions/service.js';
import { ChatService } from './chat/service.js';
import { Simulator } from './sim/simulator.js';
import { LiveOrchestrator } from './live/orchestrator.js';
import { Hub } from './ws/hub.js';
import { SocialHub } from './ws/social.js';
import { RoomService } from './chat/rooms.js';
import { getMatch } from './matches/repo.js';
import { createApp, securityHeaders } from './app.js';
import { Edge } from './infra/edge.js';
import type { Rng } from './sim/engine.js';
import { PushService, type PushSender } from './push/service.js';
import { AskCache } from './ai/ask.js';
import { PlayerService } from './players/service.js';
import { useSource } from './sim/source.js';
import { resolve } from 'node:path';
import { ResilientStore, pgLease } from './infra/resilient.js';
import { LiveVersions, SnapshotCache, versionedStore } from './infra/snapshot.js';
import { Bulkhead, Overload } from './infra/overload.js';

export interface StartOptions {
  db?: Db;
  store?: Store;
  llm?: Llm;
  rng?: Rng;
  quiet?: boolean;
  /** Balls kept in memory per match for instant replay (tests shrink it to exercise the DB path). */
  recentBalls?: number;
  /** Replaces the real Web Push sender (tests). */
  pushSender?: PushSender;
}

export interface RunningServer {
  url: string;
  port: number;
  db: Db;
  store: Store;
  hub: Hub;
  simulator: Simulator;
  orchestrator: LiveOrchestrator;
  predictions: PredictionService;
  push: PushService;
  cache: SnapshotCache;
  overload: Overload;
  hashing: Bulkhead;
  close(): Promise<void>;
}

export async function startServer(config: Config, opts: StartOptions = {}): Promise<RunningServer> {
  const log = (m: string) => (opts.quiet ? undefined : console.log(m));
  const db = opts.db ?? createPool(config.DATABASE_URL);
  await migrate(db);
  const source = useSource(config.SIM_SOURCE);
  const overs = source.oversPerInnings ?? config.SIM_OVERS;
  await seed(db, { oversPerInnings: overs, adminEmail: config.ADMIN_EMAIL, adminPassword: config.ADMIN_PASSWORD, evaluatorEmail: config.EVALUATOR_EMAIL, evaluatorPassword: config.EVALUATOR_PASSWORD, log: (m) => log(`[seed] ${m}`) });

  // Redis, wrapped so an outage or exhausted quota degrades to Postgres/memory instead of taking the app down.
  const lease = pgLease(db);
  const baseStore: Store = opts.store ?? (config.REDIS_URL ? new ResilientStore(createStore(config.REDIS_URL), lease.acquire, lease.release) : createStore());
  // Every publish/delivery on a match channel bumps that match's version, which keys the snapshot cache.
  const versions = new LiveVersions();
  const store = versionedStore(baseStore, versions);
  const cache = new SnapshotCache();
  const overload = new Overload().start();
  const hashing = new Bulkhead('password hashing', config.HASH_CONCURRENCY, config.HASH_QUEUE, 4000);
  const llm = opts.llm ?? createLlm(config, store);
  const predictions = new PredictionService(db);
  const chat = new ChatService(db, store, llm);
  const rooms = new RoomService(db, store, llm);
  const push = new PushService(db, config.VAPID_PUBLIC_KEY ?? null, config.VAPID_PRIVATE_KEY ?? null, config.VAPID_SUBJECT, opts.pushSender);
  const orchestrator = new LiveOrchestrator(db, store, llm, predictions, overs, (m) => log(`[live] ${m}`), push);

  const simulator = new Simulator({
    db,
    store,
    matchId: DEMO_MATCH_ID,
    instanceId: config.INSTANCE_ID,
    intervalMs: config.SIM_INTERVAL_MS,
    autostart: config.SIM_AUTOSTART ?? true,
    rng: opts.rng,
    onCommitted: (ball, events) => orchestrator.onBall(ball, events),
    onReset: (oldCycle) => orchestrator.onReset(DEMO_MATCH_ID, oldCycle),
    log: (m) => log(`[sim ${config.INSTANCE_ID}] ${m}`),
  });

  const server = http.createServer();
  const hub = new Hub(db, store, config.INSTANCE_ID, (m) => log(`[ws] ${m}`), opts.recentBalls);
  hub.maxConnections = config.WS_MAX_CONNECTIONS;
  const social = new SocialHub(store, config.JWT_SECRET, (u, room, match) => rooms.canAccess(u, room, match), async (id) => !!(await getMatch(db, id)));
  const app = createApp({
    config, db, store, llm,
    auth: authMiddleware(db, config.JWT_SECRET),
    predictions, chat, rooms,
    simulator: { matchId: DEMO_MATCH_ID, sim: simulator },
    push,
    askCache: new AskCache(),
    players: new PlayerService(db, llm, store),
    webDist: config.WEB_DIST ?? resolve(process.cwd(), '../web/dist'),
    stats: () => ({ connections: hub.connectionCount, socialConnections: social.connectionCount, wsRefused: hub.refused, edge: edge.stats() }),
    cache, versions, overload, hashing,
  });
  // The edge answers hot reads from memory before Express; everything else goes to the app.
  const edge = new Edge(cache, versions, securityHeaders(config), app.locals.files);
  server.on('request', (req, res) => {
    if (!edge.handle(req, res)) app(req, res);
  });
  hub.attach(server);
  social.attach(server);
  // Keep-alive longer than typical proxy idle timeouts to avoid 502s.
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;

  // A deep accept queue: a reload storm arrives as thousands of SYNs in the same second, and the
  // default backlog (511) turns the overflow into refused connections before Node even sees them.
  await new Promise<void>((resolve) => server.listen({ port: config.PORT, backlog: 8192 }, resolve));
  const port = (server.address() as AddressInfo).port;
  await hub.warm(DEMO_MATCH_ID); // subscribed + recent balls preloaded before the first fan arrives
  await simulator.start();
  log(`[server] ${config.INSTANCE_ID} listening on :${port} (store=${store.kind}, llm=${llm.enabled ? 'on' : 'templates'})`);

  let closed = false;
  return {
    url: `http://127.0.0.1:${port}`,
    port,
    db,
    store,
    hub,
    simulator,
    orchestrator,
    predictions,
    push,
    cache,
    overload,
    hashing,
    async close() {
      if (closed) return;
      closed = true;
      await simulator.stop();
      overload.stop();
      await hub.close();
      await social.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      server.closeAllConnections?.();
      if (!opts.store) await store.close();
      if (!opts.db) await db.end();
    },
  };
}
