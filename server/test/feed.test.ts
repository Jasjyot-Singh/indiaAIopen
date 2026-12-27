import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bowl, signup, sleep, startTestServer, testDb, type TestServer } from './helpers.js';
import { Simulator } from '../src/sim/simulator.js';
import { computeScore } from '../src/score/compute.js';
import { getInningsBalls, toBallLike } from '../src/matches/repo.js';
import { seededRng } from '../src/sim/engine.js';

describe('M2 live feed and data model', () => {
  let t: TestServer;
  beforeAll(async () => {
    t = await startTestServer();
  });
  afterAll(async () => {
    await t.close();
  });

  it('lists the demo match before any ball', async () => {
    const res = await t.http.get('/api/matches');
    expect(res.status).toBe(200);
    expect(res.body.matches).toEqual([expect.objectContaining({ id: 'demo', lastSeq: 0, score: null })]);
  });

  it('stores every delivery with an increasing integer seq and replays via ?since', async () => {
    await bowl(t, 10);
    const all = await t.http.get('/api/matches/demo/balls?since=0');
    expect(all.status).toBe(200);
    expect(all.body.balls.map((b: any) => b.seq)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    for (const b of all.body.balls) {
      expect(b.type).toBe('ball');
      expect(Number.isInteger(b.seq)).toBe(true);
    }
    const tail = await t.http.get('/api/matches/demo/balls?since=4');
    expect(tail.body.balls.map((b: any) => b.seq)).toEqual([5, 6, 7, 8, 9, 10]);
    expect((await t.http.get('/api/matches/demo/balls?since=10')).body.balls).toEqual([]);
    expect((await t.http.get('/api/matches/demo/balls?since=999')).body.balls).toEqual([]);
    expect((await t.http.get('/api/matches/demo/balls')).body.balls).toHaveLength(10); // since defaults to 0
  });

  it('paginates with limit and reports hasMore', async () => {
    const res = await t.http.get('/api/matches/demo/balls?since=0&limit=4');
    expect(res.body.balls).toHaveLength(4);
    expect(res.body.hasMore).toBe(true);
    expect((await t.http.get('/api/matches/demo/balls?since=6&limit=4')).body.hasMore).toBe(false);
  });

  it.each(['abc', '-1', '1.5', ''])('rejects since=%s', async (since) => {
    const res = await t.http.get(`/api/matches/demo/balls?since=${since}`);
    if (since === '') expect(res.status).toBe(200);
    else expect(res.status).toBe(400);
  });

  it('404 for unknown match', async () => {
    expect((await t.http.get('/api/matches/nope/balls?since=0')).status).toBe(404);
    expect((await t.http.get('/api/matches/nope')).status).toBe(404);
  });

  it('scoreboard is correct to the ball (snapshot == recomputed scorecard)', async () => {
    const res = await t.http.get('/api/matches/demo');
    expect(res.status).toBe(200);
    const { score, scorecard } = res.body;
    const current = scorecard.innings.at(-1);
    expect(current.runs).toBe(score.runs);
    expect(current.wickets).toBe(score.wickets);
    expect(current.overs).toBe(score.overs);
    expect(current.runRate).toBe(score.runRate);
    expect(res.body.predictionWindow).toEqual(expect.objectContaining({ innings: expect.any(Number), over: expect.any(Number) }));
  });

  it('plays a whole match and keeps DB state consistent', async () => {
    let last;
    for (let i = 0; i < 200; i++) {
      last = (await bowl(t, 1))[0];
      if (last.events.includes('match_end')) break;
    }
    expect(last!.events).toContain('match_end');
    expect(last!.score.result).toMatch(/won by|tied/);

    const { rows } = await t.db.query('SELECT seq FROM balls WHERE match_id = $1 ORDER BY seq', ['demo']);
    rows.forEach((r, i) => expect(r.seq).toBe(i + 1)); // contiguous, no gaps, no duplicates
    const m = await t.db.query('SELECT last_seq FROM matches WHERE id = $1', ['demo']);
    expect(m.rows[0].last_seq).toBe(rows.length);

    for (const innings of [1, 2]) {
      const balls = await getInningsBalls(t.db, 'demo', 1, innings);
      const card = computeScore(balls.map(toBallLike));
      expect(card.runs).toBe(balls.at(-1)!.score.runs);
      expect(card.wickets).toBe(balls.at(-1)!.score.wickets);
      expect(card.overs).toBe(balls.at(-1)!.score.overs);
    }

    // the next ball starts a new cycle with the same match id and seq still rising
    const next = (await bowl(t, 1))[0];
    expect(next).toMatchObject({ cycle: 2, innings: 1, over: 1, seq: rows.length + 1 });
    expect(next.events).toEqual(expect.arrayContaining(['match_start', 'innings_start', 'over_start']));
  });
});

describe('simulator leadership, fencing and admin controls', () => {
  let t: TestServer;
  beforeAll(async () => {
    t = await startTestServer();
  });
  afterAll(async () => {
    await t.close();
  });

  it('a second instance sharing the store does not bowl', async () => {
    const other = new Simulator({ db: t.db, store: t.store, matchId: 'demo', instanceId: 'test-2', intervalMs: 1000, autostart: true, rng: seededRng(1), log: () => {} });
    await other.start();
    expect(t.simulator.isLeader).toBe(true);
    expect(other.isLeader).toBe(false);
    expect(await other.bowlOnce()).toBeNull();
    await other.stop();
  });

  it('a stale leader is fenced out by the epoch and writes nothing', async () => {
    await bowl(t, 2);
    const before = (await t.db.query('SELECT last_seq FROM matches WHERE id = $1', ['demo'])).rows[0].last_seq;
    // simulate a newer leader having taken over
    await t.db.query('UPDATE matches SET sim_epoch = sim_epoch + 1000 WHERE id = $1', ['demo']);
    expect(await t.simulator.bowlOnce()).toBeNull();
    expect(t.simulator.isLeader).toBe(false);
    const after = (await t.db.query('SELECT last_seq FROM matches WHERE id = $1', ['demo'])).rows[0].last_seq;
    expect(after).toBe(before);
  });
});

describe('admin simulate commands', () => {
  let t: TestServer;
  let admin: string;
  beforeAll(async () => {
    t = await startTestServer();
    admin = (await t.http.post('/api/auth/login').send({ email: 'admin@test.dev', password: 'AdminPass@123' })).body.token;
  });
  afterAll(async () => {
    await t.close();
  });

  const send = (body: object) => t.http.post('/api/matches/demo/simulate').set('Authorization', `Bearer ${admin}`).send(body);

  it('step bowls one ball (empty body defaults to step)', async () => {
    expect((await send({})).status).toBe(202);
    await sleep(100);
    expect((await t.http.get('/api/matches/demo/balls?since=0')).body.balls).toHaveLength(1);
  });

  it('pause, speed and resume drive the live loop', async () => {
    await send({ action: 'speed', intervalMs: 200 });
    await send({ action: 'resume' });
    await sleep(1100);
    await send({ action: 'pause' });
    await sleep(50);
    const n1 = (await t.http.get('/api/matches/demo/balls?since=0')).body.balls.length;
    expect(n1).toBeGreaterThanOrEqual(4);
    await sleep(600);
    const n2 = (await t.http.get('/api/matches/demo/balls?since=0')).body.balls.length;
    expect(n2).toBe(n1); // paused
    expect(t.simulator.isRunning).toBe(false);
    // A second pause within 5 minutes is refused, so the demo can't be held still by repeated pauses.
    const again = await send({ action: 'pause' });
    expect(again.status).toBe(429);
    expect(again.body.error).toBe('pause_cooldown');
  });

  it('reset ends the cycle, voids pending predictions, and seq keeps rising', async () => {
    const fan = await signup(t);
    const win = (await t.http.get('/api/matches/demo')).body.predictionWindow;
    const placed = await t.http.post('/api/matches/demo/predictions').set('Authorization', `Bearer ${fan.token}`).send({ innings: win.innings, over: win.over, bucket: '6-10' });
    expect(placed.status).toBe(201);
    const lastSeq = (await t.db.query('SELECT last_seq FROM matches WHERE id = $1', ['demo'])).rows[0].last_seq;

    expect((await send({ action: 'reset' })).status).toBe(202);
    await sleep(150);
    const p = await t.db.query('SELECT status FROM predictions WHERE id = $1', [placed.body.prediction.id]);
    expect(p.rows[0].status).toBe('void');
    expect((await t.http.get('/api/matches/demo')).body.predictionWindow).toEqual({ cycle: 2, innings: 1, over: 1 });

    const next = (await bowl(t, 1))[0];
    expect(next).toMatchObject({ cycle: 2, innings: 1, over: 1, seq: lastSeq + 1 });
  });
});

describe('autostart cadence', () => {
  it('bowls at least one ball every 3 seconds on its own', async () => {
    const db = await testDb();
    const t = await startTestServer({ db, config: { SIM_AUTOSTART: 'true', SIM_INTERVAL_MS: '300' } });
    try {
      await sleep(2000);
      const { rows } = await t.db.query<{ created_at: Date }>('SELECT created_at FROM balls ORDER BY seq');
      expect(rows.length).toBeGreaterThanOrEqual(5);
      for (let i = 1; i < rows.length; i++) expect(rows[i].created_at.getTime() - rows[i - 1].created_at.getTime()).toBeLessThan(3000);
    } finally {
      await t.close();
    }
  });
});
