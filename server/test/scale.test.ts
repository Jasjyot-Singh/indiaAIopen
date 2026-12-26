import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { bowl, connectWs, signup, startTestServer, type TestServer } from './helpers.js';
import { LiveVersions, SnapshotCache, versionedStore } from '../src/infra/snapshot.js';
import { Bulkhead, BulkheadFull, Overload } from '../src/infra/overload.js';
import { MemoryStore } from '../src/infra/store.js';

/**
 * "Built for a stadium" (ARCHITECTURE.md): the read path is O(events) not O(fans), overload sheds
 * extras before the score, and a login storm can't starve the live feed.
 */
describe('scale: snapshot cache', () => {
  it('1,000 simultaneous misses run the build once (single-flight), a new version rebuilds', async () => {
    const cache = new SnapshotCache();
    let builds = 0;
    const build = async () => {
      builds++;
      await new Promise((r) => setTimeout(r, 20));
      return { score: builds };
    };
    const snaps = await Promise.all(Array.from({ length: 1000 }, () => cache.get('detail:demo', 1, build)));
    expect(builds).toBe(1);
    expect(new Set(snaps.map((s) => s.etag)).size).toBe(1);
    expect(cache.stats.coalesced).toBe(999);
    await cache.get('detail:demo', 1, build);
    expect(builds).toBe(1); // a plain hit
    const next = await cache.get('detail:demo', 2, build);
    expect(builds).toBe(2);
    expect(next.value).toEqual({ score: 2 });
  });

  it('a failed build is not cached', async () => {
    const cache = new SnapshotCache();
    await expect(cache.get('k', 1, () => Promise.reject(new Error('db down')))).rejects.toThrow('db down');
    expect((await cache.get('k', 1, () => 'ok')).value).toBe('ok');
  });

  it('versionedStore bumps a match version on publish and on delivery', async () => {
    const versions = new LiveVersions();
    const store = versionedStore(new MemoryStore(), versions);
    const got: string[] = [];
    await store.subscribe('match:demo', (m) => got.push(m));
    await store.publish('match:demo', '{"type":"ball"}');
    await store.publish('control:demo', '{}'); // not a match channel
    await new Promise((r) => setTimeout(r, 10));
    expect(got).toHaveLength(1);
    expect(versions.get('demo')).toBe(2); // once for the publish, once for the delivery
    expect(versions.get('other')).toBe(0);
  });
});

describe('scale: overload control', () => {
  it('sheds extras first, then deferrable writes, never critical reads', () => {
    const o = new Overload();
    expect([o.admits('critical'), o.admits('deferrable'), o.admits('sheddable')]).toEqual([true, true, true]);
    o.force(1);
    expect([o.admits('critical'), o.admits('deferrable'), o.admits('sheddable')]).toEqual([true, true, false]);
    o.force(2);
    expect([o.admits('critical'), o.admits('deferrable'), o.admits('sheddable')]).toEqual([true, false, false]);
  });

  it('a bulkhead refuses work past its queue at once and drops jobs that waited too long', async () => {
    const b = new Bulkhead('test', 1, 1, 30);
    let release!: () => void;
    const first = b.run(() => new Promise<void>((r) => (release = r)));
    const second = b.run(async () => 'ran');
    await expect(b.run(async () => 'never')).rejects.toBeInstanceOf(BulkheadFull);
    await new Promise((r) => setTimeout(r, 50)); // the queued job outlives its 30 ms deadline
    release();
    await first;
    await expect(second).rejects.toBeInstanceOf(BulkheadFull);
    expect(b.stats()).toEqual(expect.objectContaining({ rejected: 1, expired: 1 }));
  });

  it('once it knows how long a job takes, it refuses at once when the wait would pass the deadline', async () => {
    const b = new Bulkhead('test', 1, 100, 100);
    await b.run(() => new Promise((r) => setTimeout(r, 60))); // learns ~60 ms per job
    const running = b.run(() => new Promise((r) => setTimeout(r, 60)));
    const queued = b.run(async () => 'ok'); // waits ~60 ms: admitted
    const t0 = Date.now();
    const err = await b.run(async () => 'late').catch((e) => e); // would wait ~120 ms > 100: refused now
    expect(err).toBeInstanceOf(BulkheadFull);
    expect(Date.now() - t0).toBeLessThan(20); // failed fast, didn't sit in the queue
    expect((err as BulkheadFull).retryAfterMs).toBeGreaterThanOrEqual(100);
    await running;
    expect(await queued).toBe('ok');
  });
});

describe('scale: a reload storm against the real server', () => {
  let t: TestServer;
  beforeAll(async () => {
    t = await startTestServer();
    await bowl(t, 6);
  });
  afterAll(async () => {
    t.overload.force(null);
    await t.close();
  });

  const countQueries = async (fn: () => Promise<unknown>) => {
    const db = t.db as unknown as { query: (...a: unknown[]) => unknown };
    const orig = db.query;
    let n = 0;
    db.query = (...a: unknown[]) => (n++, orig.apply(t.db, a));
    try {
      await fn();
    } finally {
      db.query = orig;
    }
    return n;
  };

  it('500 fans opening the app at once cost a handful of queries, not thousands', async () => {
    await bowl(t, 1); // fresh version: nothing cached yet
    const paths = ['/api/matches/demo', '/api/matches/demo/chat', '/api/matches/demo/leaderboard', '/api/matches/demo/balls?since=0'];
    const statuses: number[] = [];
    const queries = await countQueries(async () => {
      // 10 waves of 50 concurrent requests (Windows test hosts refuse past ~200 pending connects).
      for (let w = 0; w < 10; w++) {
        const res = await Promise.all(Array.from({ length: 50 }, (_, i) => t.http.get(paths[i % paths.length])));
        statuses.push(...res.map((r) => r.status));
      }
    });
    expect(statuses.every((s) => s === 200)).toBe(true);
    // Without the cache this is ~1,000 queries (match row + per-route reads for each request).
    expect(queries).toBeLessThanOrEqual(15);
  });

  it('a new ball is visible on the very next request (no stale snapshot)', async () => {
    const before = (await t.http.get('/api/matches/demo')).body.score;
    const [ball] = await bowl(t, 1);
    const after = (await t.http.get('/api/matches/demo')).body.score;
    expect(after).toEqual(ball.score);
    expect(after).not.toEqual(before);
    const balls = (await t.http.get('/api/matches/demo/balls?since=0')).body;
    expect(balls.lastSeq).toBe(ball.seq);
  });

  it('a chat message is in the history straight away', async () => {
    const fan = await signup(t);
    await t.http.get('/api/matches/demo/chat'); // warm the snapshot
    await t.http.post('/api/matches/demo/chat').set('authorization', `Bearer ${fan.token}`).send({ text: 'what a shot' }).expect(201);
    const { messages } = (await t.http.get('/api/matches/demo/chat')).body;
    expect(messages.some((m: { text: string }) => m.text === 'what a shot')).toBe(true);
  });

  it('a reload with an unchanged snapshot is a body-less 304; responses are compressed', async () => {
    const first = await t.http.get('/api/matches/demo').set('accept-encoding', 'br');
    expect(first.headers.etag).toBeTruthy();
    expect(first.headers['content-encoding']).toBe('br');
    const again = await t.http.get('/api/matches/demo').set('if-none-match', first.headers.etag);
    expect(again.status).toBe(304);
    expect(again.text ?? '').toBe('');
    await bowl(t, 1);
    expect((await t.http.get('/api/matches/demo').set('if-none-match', first.headers.etag)).status).toBe(200);
  });

  it('overload: AI is shed first, then writes; the score and the socket always stay up', async () => {
    const fan = await signup(t);
    const auth = { authorization: `Bearer ${fan.token}` };
    t.overload.force(1);
    const ask = await t.http.post('/api/matches/demo/ask').send({ question: 'who is batting?' });
    expect(ask.status).toBe(503);
    expect(ask.body.error).toBe('overloaded');
    expect(Number(ask.headers['retry-after'])).toBeGreaterThanOrEqual(1);
    expect((await t.http.post('/api/matches/demo/chat').set(auth).send({ text: 'still here' })).status).toBe(201);

    t.overload.force(2);
    expect((await t.http.post('/api/matches/demo/chat').set(auth).send({ text: 'shed' })).status).toBe(503);
    expect((await t.http.post('/api/auth/signup').send({ email: `x${Date.now()}@t.dev`, password: 'password123', name: 'X' })).status).toBe(503);
    expect((await t.http.get('/api/matches/demo')).status).toBe(200);
    expect((await t.http.get('/api/health')).text).toBe('{"status":"ok"}');
    const ws = await connectWs(t.url, 'matchId=demo');
    const [ball] = await bowl(t, 1);
    await ws.waitFor((m) => m.type === 'ball' && m.seq === ball.seq);
    ws.close();
    t.overload.force(null);
  });

  it('the edge answers repeat reads from memory, byte-identical to Express and with the same security headers', async () => {
    await bowl(t, 1);
    await t.orchestrator.drain(); // commentary etc. for that ball are published (each bumps the version)
    await new Promise((r) => setTimeout(r, 50));
    const edgeHits = async () => ((await t.http.get('/api/health/details')).body.edge.hits as number);
    const viaApp = await t.http.get('/api/matches/demo'); // builds the snapshot (Express)
    const before = await edgeHits();
    const viaEdge = await t.http.get('/api/matches/demo'); // served by the edge
    expect(await edgeHits()).toBeGreaterThan(before);
    expect(viaEdge.text).toBe(viaApp.text);
    expect(viaEdge.headers.etag).toBe(viaApp.headers.etag);
    for (const h of ['content-security-policy', 'x-content-type-options', 'strict-transport-security', 'x-frame-options']) {
      expect(viaEdge.headers[h]).toBe(viaApp.headers[h]);
    }
    const health = await t.http.get('/api/health');
    expect(health.text).toBe('{"status":"ok"}');
    expect(health.headers['content-security-policy']).toBe(viaApp.headers['content-security-policy']);
  });

  it('personal or unusual requests always go to Express (auth, CORS, query parameters)', async () => {
    const fan = await signup(t);
    const edgeHits = async () => ((await t.http.get('/api/health/details')).body.edge.hits as number);
    await t.orchestrator.drain();
    await new Promise((r) => setTimeout(r, 50));
    await t.http.get('/api/matches/demo/leaderboard'); // anonymous snapshot exists now
    let before = await edgeHits();
    expect((await t.http.get('/api/matches/demo/leaderboard')).status).toBe(200);
    expect(await edgeHits()).toBe(before + 1); // the anonymous read came from the edge (/details itself is Express)
    before = await edgeHits();
    const mine = await t.http.get('/api/matches/demo/leaderboard').set('authorization', `Bearer ${fan.token}`);
    expect(mine.status).toBe(200);
    expect(await edgeHits()).toBe(before); // a signed-in fan's board (with their rank) is built by Express
    const cors = await t.http.get('/api/matches/demo').set('origin', 'http://localhost:5173');
    expect(cors.headers['access-control-allow-origin']).toBe('http://localhost:5173');
    const bad = await t.http.get('/api/matches/demo/balls?since=-1');
    expect(bad.status).toBe(400);
  });

  it('a full instance refuses new sockets with 503 + Retry-After instead of falling over', async () => {
    const a = await connectWs(t.url, 'matchId=demo');
    const cap = t.hub.maxConnections;
    t.hub.maxConnections = 0; // full
    const res = await new Promise<{ status: number; retry?: string }>((resolve) => {
      const ws = new WebSocket(`${t.url.replace('http', 'ws')}/ws?matchId=demo`);
      ws.on('unexpected-response', (_q, r) => resolve({ status: r.statusCode ?? 0, retry: r.headers['retry-after'] as string }));
      ws.on('open', () => resolve({ status: 101 }));
    });
    t.hub.maxConnections = cap;
    a.close();
    expect(res.status).toBe(503);
    expect(Number(res.retry)).toBeGreaterThanOrEqual(2);
  });
});
