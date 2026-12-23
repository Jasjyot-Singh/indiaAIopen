import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { Redis } from 'ioredis';
import { RedisStore } from '../src/infra/store.js';
import { startServer, type RunningServer } from '../src/server.js';
import { connectWs, disabledLlm, resetDb, sleep, testConfig, testDb } from './helpers.js';

// Needs a real Redis: REDIS_TEST_URL=redis://localhost:6380/1 npm test
const REDIS = process.env.REDIS_TEST_URL;

describe.skipIf(!REDIS)('G1 two instances over Redis pub/sub', () => {
  let a: RunningServer;
  let b: RunningServer;

  beforeAll(async () => {
    const flush = new Redis(REDIS!);
    await flush.flushdb();
    flush.disconnect();
    const db = await testDb();
    await resetDb(db);
    const cfg = { SIM_AUTOSTART: 'true', SIM_INTERVAL_MS: '300', REDIS_URL: REDIS! };
    a = await startServer(testConfig({ ...cfg, INSTANCE_ID: 'inst-a' }), { db, store: new RedisStore(REDIS!), llm: disabledLlm, quiet: true });
    b = await startServer(testConfig({ ...cfg, INSTANCE_ID: 'inst-b' }), { db, store: new RedisStore(REDIS!), llm: disabledLlm, quiet: true });
  });
  afterAll(async () => {
    await a?.close();
    await b?.close();
    await a?.store.close();
    await b?.store.close();
  });

  it('elects exactly one simulator leader', () => {
    expect([a.simulator.isLeader, b.simulator.isLeader].filter(Boolean)).toHaveLength(1);
  });

  it('fans every ball out to clients on both instances', async () => {
    const onA = await Promise.all(Array.from({ length: 10 }, () => connectWs(a.url, 'matchId=demo')));
    const onB = await Promise.all(Array.from({ length: 10 }, () => connectWs(b.url, 'matchId=demo')));
    await sleep(1600);
    const all = [...onA, ...onB];
    const reference = onA[0].balls().map((x) => x.seq);
    expect(reference.length).toBeGreaterThanOrEqual(3);
    const target = reference.at(-1)!;
    await Promise.all(all.map((c) => c.waitFor((m) => m.type === 'ball' && m.seq === target)));
    for (const c of all) {
      const seqs = c.balls().map((x) => x.seq).filter((s) => s <= target);
      const from = seqs[0];
      expect(seqs).toEqual(Array.from({ length: target - from + 1 }, (_, i) => from + i));
      c.close();
    }
  });

  it('chat posted on one instance reaches fans on the other; rate limit is shared', async () => {
    const httpA = request(a.url);
    const httpB = request(b.url);
    const su = await httpA.post('/api/auth/signup').send({ email: `x${Date.now()}@t.dev`, password: 'password123', name: 'Cross' });
    const token = su.body.token;
    const listener = await connectWs(a.url, 'matchId=demo');
    const sent = await httpB.post('/api/matches/demo/chat').set('Authorization', `Bearer ${token}`).send({ text: 'from B' });
    expect(sent.status).toBe(201);
    await listener.waitFor((m) => m.type === 'chat' && m.message.text === 'from B');
    listener.close();

    const statuses = [];
    for (let i = 0; i < 4; i++) statuses.push((await (i % 2 ? httpA : httpB).post('/api/matches/demo/chat').set('Authorization', `Bearer ${token}`).send({ text: `m${i}` })).status);
    statuses.push((await httpA.post('/api/matches/demo/chat').set('Authorization', `Bearer ${token}`).send({ text: 'sixth' })).status);
    expect(statuses).toEqual([201, 201, 201, 201, 429]);
  });

  it('fails over when the leader dies: the other instance takes over and seq stays contiguous', async () => {
    const leader = a.simulator.isLeader ? a : b;
    const follower = leader === a ? b : a;
    const watcher = await connectWs(follower.url, 'matchId=demo');
    await leader.close(); // releases the lock
    const before = Date.now();
    for (let i = 0; i < 40 && !follower.simulator.isLeader; i++) await sleep(250);
    expect(follower.simulator.isLeader).toBe(true);
    expect(Date.now() - before).toBeLessThan(7000);
    await sleep(1500);
    watcher.close();
    const { rows } = await follower.db.query('SELECT seq FROM balls WHERE match_id = $1 ORDER BY seq', ['demo']);
    rows.forEach((r, i) => expect(r.seq).toBe(i + 1));
    expect(watcher.balls().length).toBeGreaterThanOrEqual(3);
  });
});
