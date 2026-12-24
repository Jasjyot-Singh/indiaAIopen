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

export interface Deps {
  config: Config;
  db: Db;
  store: Store;
  llm: Llm;
  auth: ReturnType<typeof authMiddleware>;
  predictions: PredictionService;
  chat: ChatService;
  simulator?: { matchId: string; sim: Simulator };
  push?: PushService;
  askCache: AskCache;
  players: PlayerService;
  webDist?: string;
  stats?: () => Record<string, unknown>;
}

export function createApp(deps: Deps) {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1); // behind Fly/Railway proxy: req.ip is the client's IP

  app.use(
    helmet({
      contentSecurityPolicy: {
        directives: {
          defaultSrc: ["'self'"],
          scriptSrc: ["'self'"],
          styleSrc: ["'self'", "'unsafe-inline'"],
          imgSrc: ["'self'", 'data:'],
          connectSrc: ["'self'", 'ws:', 'wss:'],
          workerSrc: ["'self'"],
          manifestSrc: ["'self'"],
          upgradeInsecureRequests: deps.config.NODE_ENV === 'production' ? [] : null,
        },
      },
    }),
  );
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
    });
  });

  app.get('/api/push/config', (_req, res) => {
    res.json({ enabled: !!deps.push?.enabled, publicKey: deps.push?.publicKey ?? null });
  });

  app.use('/api/auth', authRoutes(deps));
  app.use('/api/matches', matchRoutes(deps));

  // The PWA, served from the same origin as the API and WebSocket (no CORS, one link).
  const dist = deps.webDist;
  if (dist && existsSync(join(dist, 'index.html'))) {
    app.use(
      express.static(dist, {
        index: false,
        setHeaders(res, path) {
          // Hashed build assets never change; everything else (index.html, sw.js, manifest) must revalidate.
          res.setHeader('Cache-Control', /[\\/]assets[\\/]/.test(path) ? 'public, max-age=31536000, immutable' : 'no-cache');
        },
      }),
    );
    app.get(/^\/(?!api(\/|$)|ws(\/|$)).*/, (_req, res) => {
      res.setHeader('Cache-Control', 'no-cache');
      res.sendFile(join(dist, 'index.html'));
    });
  }

  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}
