import { IND_PAK_HISTORY } from './history/indPak.js';
import { APPEARANCES, archiveMatch, CAREERS, CAREER_NOTE } from './history/archive.js';
import express from 'express';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import cors from 'cors';
import helmet from 'helmet';
import type { Config } from './config.js';
import type { Db } from './db/pool.js';
import type { Store } from './infra/store.js';
import type { Llm } from './ai/llm.js';
import type { Simulator } from './sim/simulator.js';
import type { PredictionService } from './predictions/service.js';
import type { ChatService } from './chat/service.js';
import type { PushService } from './push/service.js';
import type { AskCache } from './ai/ask.js';
import type { PlayerService } from './players/service.js';
import { authMiddleware } from './auth/auth.js';
import { errorHandler, notFoundHandler } from './http/errors.js';
import { authRoutes } from './routes/auth.js';
import { matchRoutes } from './routes/matches.js';
import { roomRoutes } from './routes/rooms.js';
import type { RoomService } from './chat/rooms.js';
import type { LiveVersions, SnapshotCache } from './infra/snapshot.js';
import type { Bulkhead, Overload } from './infra/overload.js';
import { StaticFiles } from './infra/static.js';

export interface Deps {
  config: Config;
  db: Db;
  store: Store;
  llm: Llm;
  auth: ReturnType<typeof authMiddleware>;
  predictions: PredictionService;
  chat: ChatService;
  rooms: RoomService;
  simulator?: { matchId: string; sim: Simulator };
  push?: PushService;
  askCache: AskCache;
  players: PlayerService;
  webDist?: string;
  stats?: () => Record<string, unknown>;
  /** Read path: shared, versioned, pre-compressed snapshots (infra/snapshot.ts). */
  cache: SnapshotCache;
  versions: LiveVersions;
  /** Overload control: criticality-based shedding (infra/overload.ts). */
  overload: Overload;
  /** Bounded queue for bcrypt, the CPU-heavy step of a login storm. */
  hashing: Bulkhead;
}

/** The security headers (CSP etc.). One definition, used by Express and precomputed for the edge. */
export function security(config: Config) {
  return helmet({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'", "'unsafe-inline'"],
        imgSrc: ["'self'", 'data:'],
        // Production: same origin only ('self' covers wss:// to this host). Dev allows the Vite port.
        connectSrc: config.NODE_ENV === 'production' ? ["'self'"] : ["'self'", 'ws:', 'wss:'],
        // the opening clip is the ICC's official video, embedded from its YouTube channel
        frameSrc: ['https://www.youtube-nocookie.com'],
        workerSrc: ["'self'"],
        manifestSrc: ["'self'"],
        upgradeInsecureRequests: config.NODE_ENV === 'production' ? [] : null,
      },
    },
  });
}

/** The headers `security()` sets, captured once so the edge (infra/edge.ts) can send them without Express. */
export function securityHeaders(config: Config): Record<string, string> {
  const headers: Record<string, string> = {};
  const res = {
    setHeader: (k: string, v: unknown) => void (headers[k.toLowerCase()] = String(v)),
    removeHeader: (k: string) => void delete headers[k.toLowerCase()],
    getHeader: (k: string) => headers[k.toLowerCase()],
  };
  security(config)({ headers: {} } as never, res as never, () => {});
  return headers;
}

export function createApp(deps: Deps) {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1); // behind Fly/Railway proxy: req.ip is the client's IP
  app.set('etag', false); // snapshots and static files carry content-hash ETags of their own
  app.use(deps.overload.track);

  app.use(security(deps.config));
  app.use(
    cors({
      origin: (origin, cb) => cb(null, !origin || deps.config.corsOrigins.includes('*') || deps.config.corsOrigins.includes(origin)),
      credentials: false,
    }),
  );
  app.use(express.json({ limit: '10kb' }));

  // Exact shape required by the contract.
  app.get('/api/health', (_req, res) => {
    res.json({ status: 'ok' });
  });

  app.get('/api/health/details', async (_req, res) => {
    const [db, store] = await Promise.all([
      deps.db.query('SELECT 1').then(() => true, () => false),
      deps.store.ping(),
    ]);
    res.status(db && store ? 200 : 503).json({
      status: db && store ? 'ok' : 'degraded',
      instanceId: deps.config.INSTANCE_ID,
      db,
      store: { kind: deps.store.kind, ok: store, degraded: (deps.store as { degraded?: boolean }).degraded ?? false },
      llm: { enabled: deps.llm.enabled, ...deps.llm.stats?.() },
      simulator: deps.simulator ? { leader: deps.simulator.sim.isLeader, running: deps.simulator.sim.isRunning, intervalMs: deps.simulator.sim.interval } : null,
      ...deps.stats?.(),
      load: {
        ...deps.overload.stats(),
        cache: deps.cache.stats,
        hashing: deps.hashing.stats(),
        rssMB: Math.round(process.memoryUsage().rss / 1048576),
        uptimeS: Math.round(process.uptime()),
      },
    });
  });

  app.get('/api/push/config', (_req, res) => {
    res.json({ enabled: !!deps.push?.enabled, publicKey: deps.push?.publicKey ?? null });
  });

  app.use('/api/auth', authRoutes(deps));
  app.use('/api/matches', matchRoutes(deps));
  app.use('/api', roomRoutes(deps));
  // India v Pakistan T20I head-to-head archive (Cricsheet, generated by tools/build_history.py). Static data.
  // Includes every player's whole T20I career (all opponents, tools/build_history_detail.py).
  // Static data: built, hashed and compressed once at first request, then served from memory to everyone.
  const history = () => ({ ...IND_PAK_HISTORY, careers: CAREERS, careerNote: CAREER_NOTE, appearances: APPEARANCES });
  app.get('/api/history/ind-pak', async (req, res) => {
    deps.cache.send(req, res, await deps.cache.get('history', 0, history, Infinity), 'public, max-age=3600');
  });
  // One past meeting, ball-level: both full scorecards and every highlight, ready for the replays.
  app.get('/api/history/ind-pak/matches/:id', async (req, res) => {
    const m = /^\d{1,10}$/.test(req.params.id) ? archiveMatch(req.params.id) : null;
    if (!m) {
      res.status(404).json({ error: 'No such India v Pakistan match in the archive' });
      return;
    }
    deps.cache.send(req, res, await deps.cache.get(`history:${req.params.id}`, 0, () => m, Infinity), 'public, max-age=3600');
  });

  // The PWA, served from the same origin as the API and WebSocket (no CORS, one link).
  const dist = deps.webDist;
  if (dist && existsSync(join(dist, 'index.html'))) {
    const files = new StaticFiles(dist);
    app.locals.files = files; // shared with the edge
    app.use(files.middleware());
    app.use(
      // Fallback for what memoryStatic leaves alone: video (Range requests) and very large files.
      express.static(dist, {
        index: false,
        setHeaders(res, path) {
          // Hashed build assets never change; everything else (index.html, sw.js, manifest) must revalidate.
          res.setHeader('Cache-Control', /[\\/]assets[\\/]/.test(path) ? 'public, max-age=31536000, immutable' : 'no-cache');
        },
      }),
    );
    app.get(/^\/(?!api(\/|$)|ws(\/|$)).*/, files.shell());
  }

  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}
