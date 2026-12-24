import request from 'supertest';
import WebSocket from 'ws';
import { loadConfig, type Config } from '../src/config.js';
import { createPool, migrate, type Db } from '../src/db/pool.js';
import { MemoryStore, type Store } from '../src/infra/store.js';
import { startServer, type RunningServer } from '../src/server.js';
import { seededRng } from '../src/sim/engine.js';
import type { CompleteOptions, Llm } from '../src/ai/llm.js';
import type { PushSender } from '../src/push/service.js';

export const TEST_DB_URL = process.env.TEST_DATABASE_URL ?? 'postgres://krikbuzz:krikbuzz@localhost:5433/krikbuzz_test';
export const ADMIN = { email: 'admin@test.dev', password: 'AdminPass@123' };

export function testConfig(overrides: Record<string, string> = {}): Config {
  return loadConfig({
    NODE_ENV: 'test',
    PORT: '0',
    DATABASE_URL: TEST_DB_URL,
    JWT_SECRET: 'test-secret-test-secret-test-secret-0123456789',
    ADMIN_EMAIL: ADMIN.email,
    ADMIN_PASSWORD: ADMIN.password,
    SIM_AUTOSTART: 'false',
    SIM_OVERS: '2',
    SIM_INTERVAL_MS: '1000',
    CORS_ORIGIN: 'http://localhost:5173',
    INSTANCE_ID: 'test-1',
    ...overrides,
  });
}

let sharedDb: Db | undefined;
export async function testDb(): Promise<Db> {
  if (!sharedDb) {
    sharedDb = createPool(TEST_DB_URL);
    await migrate(sharedDb);
  }
  return sharedDb;
}

export async function resetDb(db: Db) {
  await db.query('TRUNCATE users, matches, balls, predictions, chat_messages, innings_summaries, push_subscriptions RESTART IDENTITY CASCADE');
}

/** An LLM stand-in. `reply` decides the response for each call. */
export class FakeLlm implements Llm {
  enabled = true;
  calls: CompleteOptions[] = [];
  constructor(public reply: (o: CompleteOptions) => string | Promise<string>) {}
  async complete(o: CompleteOptions) {
    this.calls.push(o);
    return this.reply(o);
  }
}
export const disabledLlm: Llm = {
  enabled: false,
  complete: async () => {
    throw new Error('disabled');
  },
};

export interface TestServer extends RunningServer {
  http: ReturnType<typeof request>;
  config: Config;
}

export async function startTestServer(
  opts: { llm?: Llm; store?: Store; seed?: number; config?: Record<string, string>; db?: Db; recentBalls?: number; keepData?: boolean; pushSender?: PushSender } = {},
): Promise<TestServer> {
  const db = opts.db ?? (await testDb());
  if (!opts.keepData) await resetDb(db);
  const config = testConfig(opts.config);
  const running = await startServer(config, {
    db,
    store: opts.store ?? new MemoryStore(),
    llm: opts.llm ?? disabledLlm,
    rng: seededRng(opts.seed ?? 42),
    quiet: true,
    recentBalls: opts.recentBalls,
    pushSender: opts.pushSender,
  });
  return Object.assign(running, { http: request(running.url), config });
}

let n = 0;
export async function signup(t: { http: ReturnType<typeof request> }, name = `Fan ${++n}`) {
  const email = `fan${Date.now()}${++n}@test.dev`;
  const res = await t.http.post('/api/auth/signup').send({ email, password: 'password123', name });
  if (res.status !== 201) throw new Error(`signup failed ${res.status} ${JSON.stringify(res.body)}`);
  return { token: res.body.token as string, user: res.body.user as { id: string; name: string; role: string }, email };
}

export async function adminToken(t: { http: ReturnType<typeof request> }) {
  const res = await t.http.post('/api/auth/login').send(ADMIN);
  return res.body.token as string;
}

export async function bowl(t: RunningServer, count: number) {
  const balls = [];
  for (let i = 0; i < count; i++) {
    const b = await t.simulator.bowlOnce();
    if (!b) throw new Error('simulator did not bowl (not leader?)');
    balls.push(b);
  }
  return balls;
}

/** Bowl until the current over is complete; returns the balls bowled. */
export async function bowlRestOfOver(t: RunningServer) {
  const out = [];
  for (let i = 0; i < 40; i++) {
    const b = (await bowl(t, 1))[0];
    out.push(b);
    if (b.events.includes('over_complete') || b.events.includes('innings_end')) return out;
  }
  throw new Error('over never completed');
}

export interface WsClient {
  ws: WebSocket;
  messages: any[];
  balls: () => any[];
  waitFor: (pred: (m: any) => boolean, timeoutMs?: number) => Promise<any>;
  close: () => void;
}

export function connectWs(baseUrl: string, query: string): Promise<WsClient> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${baseUrl.replace('http', 'ws')}/ws?${query}`);
    const messages: any[] = [];
    const waiters: Array<{ pred: (m: any) => boolean; resolve: (m: any) => void }> = [];
    ws.on('message', (data) => {
      const m = JSON.parse(String(data));
      messages.push(m);
      for (const w of [...waiters]) if (w.pred(m)) {
        waiters.splice(waiters.indexOf(w), 1);
        w.resolve(m);
      }
    });
    ws.on('open', () =>
      resolve({
        ws,
        messages,
        balls: () => messages.filter((m) => m.type === 'ball'),
        waitFor: (pred, timeoutMs = 5000) =>
          new Promise((res, rej) => {
            const hit = messages.find(pred);
            if (hit) return res(hit);
            const timer = setTimeout(() => rej(new Error('waitFor timed out')), timeoutMs);
            waiters.push({ pred, resolve: (m) => (clearTimeout(timer), res(m)) });
          }),
        close: () => ws.close(),
      }),
    );
    ws.on('unexpected-response', (_req, res) => reject(Object.assign(new Error(`HTTP ${res.statusCode}`), { status: res.statusCode })));
    ws.on('error', reject);
  });
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
