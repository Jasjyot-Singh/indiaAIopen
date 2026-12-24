import { afterAll, describe, expect, it } from 'vitest';
import { bowl, connectWs, signup, startTestServer, testDb, type TestServer } from './helpers.js';
import { ResilientStore, pgLease } from '../src/infra/resilient.js';
import type { Store } from '../src/infra/store.js';

/** A Redis that is down / over quota: every command fails. */
class DeadRedis implements Store {
  readonly kind = 'redis' as const;
  private no = async (): Promise<never> => {
    throw new Error('ERR max requests limit exceeded');
  };
  publish = this.no;
  subscribe = this.no;
  acquireLock = this.no;
  releaseLock = this.no;
  incr = this.no;
  hitRateLimit = this.no;
  setPresence = this.no;
  getPresence = this.no;
  async ping() {
    return false;
  }
  async close() {}
}

async function degradedStore() {
  const lease = pgLease(await testDb());
  return new ResilientStore(new DeadRedis(), lease.acquire, lease.release);
}

describe('Redis down or over quota: the app stays up', () => {
  const servers: TestServer[] = [];
  afterAll(async () => {
    for (const s of servers.reverse()) await s.close();
  });

  it('one instance: leads via the Postgres lease, streams balls, rate limits chat, reports degraded', async () => {
    const t = await startTestServer({ store: await degradedStore() });
    servers.push(t);
    expect(t.simulator.isLeader).toBe(true);
    const ws = await connectWs(t.url, 'matchId=demo');
    await bowl(t, 3);
    await ws.waitFor((m) => m.type === 'ball' && m.seq === 3);
    expect(ws.balls().map((b) => b.seq)).toEqual([1, 2, 3]);
    ws.close();

    const fan = await signup(t);
    const codes: number[] = [];
    for (let i = 0; i < 6; i++) codes.push((await t.http.post('/api/matches/demo/chat').set('authorization', `Bearer ${fan.token}`).send({ text: `come on ${i}` })).status);
    expect(codes).toEqual([201, 201, 201, 201, 201, 429]);

    const details = await t.http.get('/api/health/details');
    expect(details.body.store).toEqual(expect.objectContaining({ degraded: true }));
    expect((await t.http.get('/api/health')).body).toEqual({ status: 'ok' });
    await t.close();
    servers.pop();
  });

  it('two instances: exactly one leader, and fans on the other instance still get every ball (Postgres backstop)', async () => {
    const a = await startTestServer({ store: await degradedStore(), config: { INSTANCE_ID: 'res-a' } });
    servers.push(a);
    const b = await startTestServer({ store: await degradedStore(), config: { INSTANCE_ID: 'res-b' }, keepData: true });
    servers.push(b);
    expect([a.simulator.isLeader, b.simulator.isLeader].filter(Boolean)).toHaveLength(1);
    const leader = a.simulator.isLeader ? a : b;
    const follower = leader === a ? b : a;

    const ws = await connectWs(follower.url, 'matchId=demo&since=0');
    await ws.waitFor((m) => m.type === 'replay_complete');
    await bowl(leader, 4);
    await ws.waitFor((m) => m.type === 'ball' && m.seq === 4, 12_000);
    const seqs = ws.balls().map((x) => x.seq);
    expect(seqs).toEqual([1, 2, 3, 4]); // in order, no duplicates
    expect(follower.hub.polledBalls).toBeGreaterThanOrEqual(4);
    ws.close();
  }, 30_000);
});

describe('concurrent boot', () => {
  it('two instances migrating at the same moment do not collide', async () => {
    const { migrate } = await import('../src/db/pool.js');
    const db = await testDb();
    await db.query('DROP TABLE IF EXISTS leases');
    await expect(Promise.all([migrate(db), migrate(db), migrate(db)])).resolves.toBeDefined();
    expect((await db.query("SELECT to_regclass('leases') AS t")).rows[0].t).toBe('leases');
  });
});

describe('lost pub/sub message', () => {
  it('a ball whose publish was lost is filled from Postgres before the next one, in seq order', async () => {
    const t = await startTestServer();
    try {
      const ws = await connectWs(t.url, 'matchId=demo');
      await bowl(t, 2);
      await ws.waitFor((m) => m.type === 'ball' && m.seq === 2);
      const publish = t.store.publish.bind(t.store);
      t.store.publish = async (ch, msg) => {
        if (!msg.startsWith('{"type":"ball"')) return publish(ch, msg);
      }; // drop this ball, like Redis during a subscriber reconnect
      await bowl(t, 1);
      t.store.publish = publish;
      await bowl(t, 1);
      await ws.waitFor((m) => m.type === 'ball' && m.seq === 4);
      expect(ws.balls().map((b) => b.seq)).toEqual([1, 2, 3, 4]);
      ws.close();
    } finally {
      await t.close();
    }
  });
});
