import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { connectWs, FakeLlm, signup, startTestServer, type TestServer } from './helpers.js';

describe('M5 fan chat', () => {
  let t: TestServer;
  // AI tier: blocks anything mentioning "thieves" as hate; errors on "llm-down"; allows the rest
  const llm = new FakeLlm((o) => {
    const { message } = JSON.parse(o.user);
    if (message.includes('llm-down')) throw new Error('provider down');
    return message.includes('thieves') ? '{"allowed": false, "category": "hate"}' : '{"allowed": true, "category": "ok"}';
  });
  beforeAll(async () => {
    t = await startTestServer({ llm });
  });
  afterAll(async () => {
    await t.close();
  });

  const post = (token: string, text: unknown) => t.http.post('/api/matches/demo/chat').set('Authorization', `Bearer ${token}`).send({ text });

  it('requires auth', async () => {
    expect((await t.http.post('/api/matches/demo/chat').send({ text: 'hi' })).status).toBe(401);
  });

  it('posts, stores and broadcasts in realtime', async () => {
    const { token } = await signup(t, 'Rhea');
    const ws = await connectWs(t.url, 'matchId=demo');
    const res = await post(token, '  What a   chase!  ');
    expect(res.status).toBe(201);
    expect(res.body.message).toMatchObject({ text: 'What a chase!', name: 'Rhea', matchId: 'demo' });
    const live = await ws.waitFor((m) => m.type === 'chat');
    expect(live.message).toEqual(res.body.message);
    ws.close();
  });

  it('validates text', async () => {
    const { token } = await signup(t);
    expect((await post(token, '   ')).status).toBe(400);
    expect((await post(token, 'x'.repeat(281))).status).toBe(400);
    expect((await post(token, 42)).status).toBe(400);
    expect((await t.http.post('/api/matches/demo/chat').set('Authorization', `Bearer ${token}`).send({})).status).toBe(400);
  });

  it('rate limits to 5 messages per 10 seconds per fan (429 + Retry-After)', async () => {
    const { token } = await signup(t);
    const statuses = [];
    for (let i = 0; i < 7; i++) statuses.push(await post(token, `msg ${i}`));
    expect(statuses.map((r) => r.status)).toEqual([201, 201, 201, 201, 201, 429, 429]);
    expect(Number(statuses[5].headers['retry-after'])).toBeGreaterThanOrEqual(1);
    expect(statuses[5].body.retryAfterMs).toBeGreaterThan(0);
    // another fan is unaffected
    const other = await signup(t);
    expect((await post(other.token, 'hello')).status).toBe(201);
  });

  it('blocks abuse with 422 (local tier) and does not store or broadcast it', async () => {
    const { token } = await signup(t);
    const before = (await t.db.query('SELECT COUNT(*)::int AS n FROM chat_messages')).rows[0].n;
    const res = await post(token, 'umpire is a ch00tiya');
    expect(res.status).toBe(422);
    expect(res.body).toMatchObject({ error: 'message_blocked', tier: 'local', reason: 'abuse' });
    expect((await t.db.query('SELECT COUNT(*)::int AS n FROM chat_messages')).rows[0].n).toBe(before);
  });

  it('blocks subtler abuse with 422 via the AI tier', async () => {
    const { token } = await signup(t);
    const res = await post(token, 'fans from that city are all thieves');
    expect(res.status).toBe(422);
    expect(res.body).toMatchObject({ tier: 'ai', reason: 'hate' });
  });

  it('fails open on the AI tier when the provider is down (local tier still applies)', async () => {
    const { token } = await signup(t);
    expect((await post(token, 'great over llm-down')).status).toBe(201);
  });

  it('blocked attempts still count toward the rate limit', async () => {
    const { token } = await signup(t);
    for (let i = 0; i < 5; i++) expect((await post(token, 'bhosdike')).status).toBe(422);
    expect((await post(token, 'sorry, nice shot')).status).toBe(429);
  });

  it('returns history oldest-first with pagination', async () => {
    const res = await t.http.get('/api/matches/demo/chat?limit=3');
    expect(res.status).toBe(200);
    const ids = res.body.messages.map((m: any) => m.id);
    expect(ids).toEqual([...ids].sort((a, b) => a - b));
    expect(ids).toHaveLength(3);
    const older = await t.http.get(`/api/matches/demo/chat?limit=50&before=${ids[0]}`);
    expect(older.body.messages.every((m: any) => m.id < ids[0])).toBe(true);
    expect((await t.http.get('/api/matches/demo/chat?limit=500')).status).toBe(400);
  });
});
