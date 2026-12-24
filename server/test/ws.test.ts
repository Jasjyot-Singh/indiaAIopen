import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Db } from '../src/db/pool.js';
import { bowl, connectWs, FakeLlm, sleep, startTestServer, testDb, type TestServer } from './helpers.js';

describe('M3 realtime', () => {
  let t: TestServer;
  beforeAll(async () => {
    t = await startTestServer();
  });
  afterAll(async () => {
    await t.close();
  });

  it('rejects bad upgrades', async () => {
    await expect(connectWs(t.url, 'matchId=nope')).rejects.toMatchObject({ status: 404 });
    await expect(connectWs(t.url, '')).rejects.toMatchObject({ status: 400 });
    await expect(connectWs(t.url, 'matchId=demo&since=abc')).rejects.toMatchObject({ status: 400 });
    await expect(connectWs(t.url, 'matchId=demo&since=-3')).rejects.toMatchObject({ status: 400 });
  });

  it('sends hello, then live balls with type "ball" and increasing integer seq', async () => {
    const c = await connectWs(t.url, 'matchId=demo');
    await c.waitFor((m) => m.type === 'hello');
    await bowl(t, 3);
    await c.waitFor((m) => m.type === 'ball' && m.seq === 3);
    const seqs = c.balls().map((b) => b.seq);
    expect(seqs).toEqual([1, 2, 3]);
    c.close();
  });

  it('replays every missed ball, in order, before live ones', async () => {
    await bowl(t, 5); // seq 4..8
    const c = await connectWs(t.url, 'matchId=demo&since=2');
    await c.waitFor((m) => m.type === 'replay_complete');
    await bowl(t, 2); // 9, 10 live
    await c.waitFor((m) => m.type === 'ball' && m.seq === 10);
    expect(c.balls().map((b) => b.seq)).toEqual([3, 4, 5, 6, 7, 8, 9, 10]);
    const types = c.messages.map((m) => m.type);
    expect(c.messages.findIndex((m) => m.type === 'ball' && m.seq === 9)).toBeGreaterThan(types.indexOf('replay_complete'));
    c.close();
  });

  it('since=0 replays from the very first ball; since >= lastSeq replays nothing', async () => {
    const a = await connectWs(t.url, 'matchId=demo&since=0');
    const done = await a.waitFor((m) => m.type === 'replay_complete');
    expect(a.balls().map((b) => b.seq)).toEqual(Array.from({ length: done.lastSeq }, (_, i) => i + 1));
    a.close();
    const b = await connectWs(t.url, 'matchId=demo&since=999');
    await b.waitFor((m) => m.type === 'replay_complete');
    expect(b.balls()).toEqual([]);
    b.close();
  });

  it('fans out every ball to 50 clients', async () => {
    const clients = await Promise.all(Array.from({ length: 50 }, () => connectWs(t.url, 'matchId=demo')));
    await Promise.all(clients.map((c) => c.waitFor((m) => m.type === 'hello')));
    const bowled = await bowl(t, 5);
    const last = bowled.at(-1)!.seq;
    await Promise.all(clients.map((c) => c.waitFor((m) => m.type === 'ball' && m.seq === last)));
    for (const c of clients) {
      expect(c.balls().map((b) => b.seq)).toEqual(bowled.map((b) => b.seq));
      for (const b of c.balls()) expect(Date.now() - b.ts).toBeLessThan(5000);
      c.close();
    }
  });

  it('answers application-level ping with pong', async () => {
    const c = await connectWs(t.url, 'matchId=demo');
    c.ws.send(JSON.stringify({ type: 'ping' }));
    await c.waitFor((m) => m.type === 'pong');
    c.close();
  });
});

describe('reconnect replay race', () => {
  // Slow down the replay query so balls are bowled while it runs: the client
  // must still see a contiguous, duplicate-free sequence.
  let t: TestServer;
  beforeAll(async () => {
    const real = await testDb();
    const slow = new Proxy(real, {
      get(target, prop, recv) {
        if (prop === 'query') {
          return async (...args: any[]) => {
            if (typeof args[0] === 'string' && args[0].includes('seq > $2')) await sleep(300);
            return (target.query as any)(...args);
          };
        }
        const v = Reflect.get(target, prop, recv);
        return typeof v === 'function' ? v.bind(target) : v;
      },
    }) as Db;
    t = await startTestServer({ db: slow, recentBalls: 5 }); // tiny memory window: since=5 must use Postgres
  });
  afterAll(async () => {
    await t.close();
  });

  it('no gaps and no duplicates when balls arrive during replay', async () => {
    await bowl(t, 20);
    const c = await connectWs(t.url, 'matchId=demo&since=5');
    // while the (slowed) replay query runs, bowl 10 more
    await sleep(50);
    await bowl(t, 10);
    await c.waitFor((m) => m.type === 'ball' && m.seq === 30, 8000);
    await sleep(100);
    expect(c.messages.find((m) => m.type === 'replay_complete').source).toBe('db');
    expect(c.balls().map((b) => b.seq)).toEqual(Array.from({ length: 25 }, (_, i) => i + 6));
    c.close();
  });
});

describe('in-memory replay window', () => {
  let t: TestServer;
  beforeAll(async () => {
    t = await startTestServer({ recentBalls: 10 });
  });
  afterAll(async () => {
    await t.close();
  });

  it('serves a recent gap from memory and an older one from Postgres, both contiguous', async () => {
    await bowl(t, 25);
    await sleep(50);
    expect(t.hub.recentRange('demo')).toEqual([16, 25]);
    const recent = await connectWs(t.url, 'matchId=demo&since=18');
    const r1 = await recent.waitFor((m) => m.type === 'replay_complete');
    expect(r1.source).toBe('memory');
    expect(recent.balls().map((b) => b.seq)).toEqual([19, 20, 21, 22, 23, 24, 25]);
    const old = await connectWs(t.url, 'matchId=demo&since=3');
    const r2 = await old.waitFor((m) => m.type === 'replay_complete');
    expect(r2.source).toBe('db');
    expect(old.balls().map((b) => b.seq)).toEqual(Array.from({ length: 22 }, (_, i) => i + 4));
    // both keep receiving live balls afterwards
    await bowl(t, 1);
    await recent.waitFor((m) => m.type === 'ball' && m.seq === 26);
    await old.waitFor((m) => m.type === 'ball' && m.seq === 26);
    recent.close();
    old.close();
  });

  it('memory replay includes commentary that arrived after the ball', async () => {
    const [b] = await bowl(t, 1);
    await t.orchestrator.drain();
    await sleep(50);
    const c = await connectWs(t.url, `matchId=demo&since=${b.seq - 1}`);
    await c.waitFor((m) => m.type === 'replay_complete');
    expect(c.balls()[0].commentary).toEqual(expect.any(String));
    c.close();
  });

  it('a restarted instance preloads recent balls from Postgres', async () => {
    const last = (await bowl(t, 1))[0].seq;
    await t.close();
    t = await startTestServer({ recentBalls: 10, keepData: true });
    expect(t.hub.recentRange('demo')).toEqual([last - 9, last]);
    const c = await connectWs(t.url, `matchId=demo&since=${last - 3}`);
    const done = await c.waitFor((m) => m.type === 'replay_complete');
    expect(done.source).toBe('memory');
    expect(c.balls().map((x) => x.seq)).toEqual([last - 2, last - 1, last]);
    c.close();
  });
});

describe('M6a commentary over the socket', () => {
  let t: TestServer;
  const llm = new FakeLlm(async (o) => {
    await sleep(150); // slower than the feed
    const facts = JSON.parse(o.user);
    return `${facts.batter} faces ${facts.bowler}.`;
  });
  beforeAll(async () => {
    t = await startTestServer({ llm });
  });
  afterAll(async () => {
    await t.close();
  });

  it('ball is delivered immediately; its commentary follows as a separate message', async () => {
    const c = await connectWs(t.url, 'matchId=demo');
    await c.waitFor((m) => m.type === 'hello');
    await sleep(5200); // let presence register this viewer so the LLM is used
    const start = Date.now();
    const [ball] = await bowl(t, 1);
    const live = await c.waitFor((m) => m.type === 'ball' && m.seq === ball.seq);
    const ballLatency = Date.now() - start;
    expect(live.commentary).toBeNull();
    const com = await c.waitFor((m) => m.type === 'commentary' && m.seq === ball.seq);
    expect(Date.now() - start).toBeGreaterThan(ballLatency);
    expect(com).toMatchObject({ source: 'ai', text: `${ball.batter} faces ${ball.bowler}.` });
    // stored for replay
    await t.orchestrator.drain();
    const rest = await t.http.get(`/api/matches/demo/balls?since=${ball.seq - 1}`);
    expect(rest.body.balls[0]).toMatchObject({ commentary: com.text, commentarySource: 'ai' });
    c.close();
  });

  it('every ball gets commentary even when the LLM is slower than the feed', async () => {
    const balls = await bowl(t, 12);
    await t.orchestrator.drain();
    const { rows } = await t.db.query('SELECT seq, commentary FROM balls WHERE seq = ANY($1)', [balls.map((b) => b.seq)]);
    expect(rows).toHaveLength(12);
    for (const r of rows) expect(r.commentary).toEqual(expect.any(String));
  }, 20_000);
});
