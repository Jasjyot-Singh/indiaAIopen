import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bowl, bowlRestOfOver, connectWs, signup, startTestServer, type TestServer } from './helpers.js';
import { pointsFor, type Bucket } from '../src/predictions/rules.js';

let t: TestServer;
beforeAll(async () => {
  t = await startTestServer({ seed: 1234 });
});
afterAll(async () => {
  await t.close();
});

const predict = (token: string, body: object) => t.http.post('/api/matches/demo/predictions').set('Authorization', `Bearer ${token}`).send(body);
const windowNow = async () => (await t.http.get('/api/matches/demo')).body.predictionWindow;

describe('M4 predictions', () => {
  it('requires auth', async () => {
    expect((await t.http.post('/api/matches/demo/predictions').send({ innings: 1, over: 1, bucket: '0-5' })).status).toBe(401);
  });

  it('validates the body', async () => {
    const { token } = await signup(t);
    expect((await predict(token, { innings: 1, over: 1, bucket: '7-9' })).status).toBe(400);
    expect((await predict(token, { innings: 3, over: 1, bucket: '0-5' })).status).toBe(400);
    expect((await predict(token, { innings: 1, over: 0, bucket: '0-5' })).status).toBe(400);
    expect((await predict(token, { innings: 1, bucket: '0-5' })).status).toBe(400);
    expect((await predict(token, { innings: 1, over: 99, bucket: '0-5' })).status).toBe(422); // only 2 overs per innings in tests
    expect((await t.http.post('/api/matches/nope/predictions').set('Authorization', `Bearer ${token}`).send({ innings: 1, over: 1, bucket: '0-5' })).status).toBe(404);
  });

  it('opens over 1 before the first ball; one prediction per fan per over', async () => {
    expect(await windowNow()).toEqual({ cycle: 1, innings: 1, over: 1 });
    const { token } = await signup(t);
    const first = await predict(token, { innings: 1, over: 1, bucket: '6-10' });
    expect(first.status).toBe(201);
    expect(first.body.prediction).toMatchObject({ innings: 1, over: 1, bucket: '6-10', status: 'pending' });
    const again = await predict(token, { innings: 1, over: 1, bucket: '0-5' });
    expect(again.status).toBe(409);
    expect(again.body.error).toBe('already_predicted');
  });

  it('rejects a burst of parallel duplicates: exactly one succeeds', async () => {
    const { token } = await signup(t);
    const results = await Promise.all(Array.from({ length: 10 }, (_, i) => predict(token, { innings: 1, over: 1, bucket: (['0-5', '6-10', '11+'] as const)[i % 3] })));
    expect(results.filter((r) => r.status === 201)).toHaveLength(1);
    expect(results.filter((r) => r.status === 409)).toHaveLength(9);
  });

  it('rejects predictions for overs that are not open yet (422)', async () => {
    const { token } = await signup(t);
    const res = await predict(token, { innings: 1, over: 2, bucket: '0-5' });
    expect(res.status).toBe(422);
    expect(res.body.window).toEqual({ cycle: 1, innings: 1, over: 1 });
  });

  it('locks the over at its first delivery (409) and opens the next one', async () => {
    const ws = await connectWs(t.url, 'matchId=demo');
    await bowl(t, 1);
    const locked = await ws.waitFor((m) => m.type === 'over_locked');
    expect(locked).toMatchObject({ innings: 1, over: 1, window: { innings: 1, over: 2 } });
    ws.close();

    const { token } = await signup(t);
    const late = await predict(token, { innings: 1, over: 1, bucket: '0-5' });
    expect(late.status).toBe(409);
    expect(late.body.error).toBe('prediction_locked');
    expect(await windowNow()).toEqual({ cycle: 1, innings: 1, over: 2 });
    expect((await predict(token, { innings: 1, over: 2, bucket: '0-5' })).status).toBe(201);
  });

  it('scores after the over: 10 exact, 3 adjacent, 0 otherwise; leaderboard updates live', async () => {
    // over 1 is in progress; three fans predict over 2, one per bucket
    const fans = await Promise.all(['Asha', 'Bilal', 'Chitra'].map((n) => signup(t, n)));
    const buckets: Bucket[] = ['0-5', '6-10', '11+'];
    for (let i = 0; i < 3; i++) expect((await predict(fans[i].token, { innings: 1, over: 2, bucket: buckets[i] })).status).toBe(201);

    const ws = await connectWs(t.url, 'matchId=demo');
    await bowlRestOfOver(t); // finish over 1
    const over2 = await bowlRestOfOver(t); // bowl over 2
    const runs = over2.reduce((a, b) => a + b.runs, 0);

    const result = await ws.waitFor((m) => m.type === 'over_result' && m.over === 2);
    expect(result.runs).toBe(runs);
    const lbMsg = await ws.waitFor((m) => m.type === 'leaderboard' && m.leaderboard.some((e: any) => e.name === 'Asha'));
    ws.close();

    for (let i = 0; i < 3; i++) {
      const mine = await t.http.get('/api/matches/demo/predictions/me').set('Authorization', `Bearer ${fans[i].token}`);
      const p = mine.body.predictions.find((x: any) => x.over === 2 && x.innings === 1);
      expect(p).toMatchObject({ status: 'scored', overRuns: runs, points: pointsFor(buckets[i], runs) });
    }
    const awarded = buckets.map((b) => pointsFor(b, runs)).sort((a, b) => b - a);
    expect(awarded[0]).toBe(10);

    const lb = await t.http.get('/api/matches/demo/leaderboard').set('Authorization', `Bearer ${fans[0].token}`);
    expect(lb.status).toBe(200);
    expect(lb.body.leaderboard[0].points).toBeGreaterThanOrEqual(10);
    expect(lb.body.me).toMatchObject({ name: 'Asha', points: pointsFor('0-5', runs) });
    expect(lbMsg.leaderboard).toEqual(lb.body.leaderboard);
    // ranks are dense-ranked by points then exact hits; ties share a rank
    for (let i = 1; i < lb.body.leaderboard.length; i++) expect(lb.body.leaderboard[i].points).toBeLessThanOrEqual(lb.body.leaderboard[i - 1].points);
  });

  it('scoring is idempotent', async () => {
    const before = await t.db.query('SELECT id, points FROM predictions ORDER BY id');
    const again = await t.predictions.scoreOver('demo', 1, 1, 2);
    expect(again?.scored).toBe(0);
    const after = await t.db.query('SELECT id, points FROM predictions ORDER BY id');
    expect(after.rows).toEqual(before.rows);
  });

  it('never accepts a prediction for an over after it has started, even when racing the ball', async () => {
    const win = await windowNow();
    const fans = await Promise.all(Array.from({ length: 20 }, () => signup(t)));
    // fire 20 predictions for the open over while the over's first ball is bowled
    const [responses] = await Promise.all([
      Promise.all(fans.map((f) => predict(f.token, { innings: win.innings, over: win.over, bucket: '0-5' }))),
      bowlRestOfOver(t).then(() => bowl(t, 1)),
    ]);
    expect(responses.every((r) => r.status === 201 || r.status === 409)).toBe(true);
    // every accepted prediction must have been committed before the first ball of that over
    const { rows } = await t.db.query(
      `SELECT p.id FROM predictions p
       JOIN LATERAL (SELECT MIN(created_at) AS first_ball FROM balls b WHERE b.match_id = p.match_id AND b.cycle = p.cycle AND b.innings = p.innings AND b.over = p.over) fb ON true
       WHERE p.cycle = $1 AND p.innings = $2 AND p.over = $3 AND fb.first_ball IS NOT NULL AND p.created_at > fb.first_ball`,
      [win.cycle, win.innings, win.over],
    );
    expect(rows).toEqual([]);
  });

  it('voids predictions for overs that will never be bowled', async () => {
    const svc = t.predictions;
    const { user } = await signup(t);
    await t.db.query(`INSERT INTO predictions (user_id, match_id, cycle, innings, over, bucket) VALUES ($1, 'demo', 9, 2, 2, '0-5')`, [user.id]);
    expect(await svc.voidUnplayed('demo', 9, 2, 1)).toBe(1);
    const { rows } = await t.db.query('SELECT status, points FROM predictions WHERE cycle = 9');
    expect(rows[0]).toEqual({ status: 'void', points: 0 });
  });
});
