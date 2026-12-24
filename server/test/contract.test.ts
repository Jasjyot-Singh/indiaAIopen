import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { adminToken, bowl, connectWs, signup, startTestServer, type TestServer } from './helpers.js';

/**
 * The brief's required contract, one test per line item, in the brief's order.
 * Names, paths, bodies and status codes here must never change.
 */
describe('Required API contract', () => {
  let t: TestServer;
  let fan: Awaited<ReturnType<typeof signup>>;
  const bearer = (tok: string) => ({ authorization: `Bearer ${tok}` });

  beforeAll(async () => {
    t = await startTestServer();
    fan = await signup(t, 'Contract Fan');
    await bowl(t, 8);
  });
  afterAll(async () => {
    await t.close();
  });

  it('GET /api/health -> exactly {"status":"ok"}', async () => {
    const res = await t.http.get('/api/health');
    expect(res.status).toBe(200);
    expect(res.text).toBe('{"status":"ok"}');
  });

  it('POST /api/auth/signup {email,password,name} -> {token,user}', async () => {
    const res = await t.http.post('/api/auth/signup').send({ email: `c${Date.now()}@test.dev`, password: 'password123', name: 'C' });
    expect(res.status).toBe(201);
    expect(Object.keys(res.body).sort()).toEqual(['token', 'user']);
    expect(res.body.user).toEqual(expect.objectContaining({ role: 'fan', name: 'C' }));
    expect(res.body.user.password_hash).toBeUndefined();
  });

  it('POST /api/auth/login {email,password} -> {token,user}; the token is a Bearer token', async () => {
    const res = await t.http.post('/api/auth/login').send({ email: fan.email, password: 'password123' });
    expect(res.status).toBe(200);
    expect(Object.keys(res.body).sort()).toEqual(['token', 'user']);
    expect((await t.http.get('/api/auth/me').set(bearer(res.body.token))).status).toBe(200);
    expect((await t.http.post('/api/auth/login').send({ email: fan.email, password: 'wrong-password' })).status).toBe(401);
  });

  it('GET /api/matches lists the always-live demo match', async () => {
    const res = await t.http.get('/api/matches');
    expect(res.status).toBe(200);
    expect(res.body.matches.map((m: any) => m.id)).toContain('demo');
  });

  it('GET /api/matches/:id/balls?since=<seq> -> {balls:[...]} with type "ball" and increasing integer seq', async () => {
    const res = await t.http.get('/api/matches/demo/balls?since=3');
    expect(res.status).toBe(200);
    const seqs = res.body.balls.map((b: any) => b.seq);
    expect(seqs).toEqual([4, 5, 6, 7, 8]);
    for (const b of res.body.balls) expect(b.type).toBe('ball');
  });

  it('WS /ws?matchId=<id>&since=<seq> replays missed balls then streams live ones, all with "type":"ball" and increasing seq', async () => {
    const ws = await connectWs(t.url, 'matchId=demo&since=5');
    await ws.waitFor((m) => m.type === 'replay_complete');
    await bowl(t, 2);
    await ws.waitFor((m) => m.type === 'ball' && m.seq === 10);
    ws.close();
    const balls = ws.balls();
    expect(balls.map((b) => b.seq)).toEqual([6, 7, 8, 9, 10]);
    for (const b of balls) expect(b.type).toBe('ball');
  });

  it('POST /api/matches/:id/predictions {innings, over, bucket} with bucket 0-5 | 6-10 | 11+', async () => {
    const w = (await t.http.get('/api/matches/demo')).body.predictionWindow;
    const ok = await t.http.post('/api/matches/demo/predictions').set(bearer(fan.token)).send({ innings: w.innings, over: w.over, bucket: '6-10' });
    expect(ok.status).toBe(201);
    const dup = await t.http.post('/api/matches/demo/predictions').set(bearer(fan.token)).send({ innings: w.innings, over: w.over, bucket: '11+' });
    expect(dup.status).toBe(409); // one per over
    const bad = await t.http.post('/api/matches/demo/predictions').set(bearer(fan.token)).send({ innings: w.innings, over: w.over, bucket: '7-9' });
    expect(bad.status).toBe(400);
    expect((await t.http.post('/api/matches/demo/predictions').send({ innings: w.innings, over: w.over, bucket: '0-5' })).status).toBe(401);
  });

  it('GET /api/matches/:id/leaderboard', async () => {
    const res = await t.http.get('/api/matches/demo/leaderboard');
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body.leaderboard)).toBe(true);
  });

  it('POST /api/matches/:id/chat {text}: 5 per 10 s (429), AI/word-list moderation (422)', async () => {
    const chatter = await signup(t, 'Chatter');
    const send = (text: string) => t.http.post('/api/matches/demo/chat').set(bearer(chatter.token)).send({ text });
    expect((await send('What a game!')).status).toBe(201);
    expect((await send('you are an idiot')).status).toBe(422);
    for (let i = 0; i < 3; i++) expect((await send(`great over ${i}`)).status).toBe(201);
    expect((await send('one too many')).status).toBe(429);
  });

  it('POST /api/matches/:id/ask {question} -> {answer}', async () => {
    const res = await t.http.post('/api/matches/demo/ask').send({ question: 'What is the score?' });
    expect(res.status).toBe(200);
    expect(typeof res.body.answer).toBe('string');
    expect(res.body.answer.length).toBeGreaterThan(0);
  });

  it('POST /api/matches/:id/simulate is admin only', async () => {
    expect((await t.http.post('/api/matches/demo/simulate').send({ action: 'step' })).status).toBe(401);
    expect((await t.http.post('/api/matches/demo/simulate').set(bearer(fan.token)).send({ action: 'step' })).status).toBe(403);
    const admin = await adminToken(t);
    expect((await t.http.post('/api/matches/demo/simulate').set(bearer(admin)).send({ action: 'step' })).status).toBe(202);
  });
});
