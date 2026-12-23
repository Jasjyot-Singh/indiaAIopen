import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import type { Config } from './config.js';
import type { Db } from './db/pool.js';
import type { Store } from './infra/store.js';
import type { Llm } from './ai/llm.js';
import type { Simulator } from './sim/simulator.js';
import type { PredictionService } from './predictions/service.js';
import type { ChatService } from './chat/service.js';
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
  stats?: () => Record<string, unknown>;
}

export function createApp(deps: Deps) {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1); // behind Fly/Railway proxy: req.ip is the client's IP

  app.use(helmet());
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
      store: { kind: deps.store.kind, ok: store },
      llm: { enabled: deps.llm.enabled, ...deps.llm.stats?.() },
      simulator: deps.simulator ? { leader: deps.simulator.sim.isLeader, running: deps.simulator.sim.isRunning, intervalMs: deps.simulator.sim.interval } : null,
      ...deps.stats?.(),
    });
  });

  app.use('/api/auth', authRoutes(deps));
  app.use('/api/matches', matchRoutes(deps));

  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}
