import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import jwt from 'jsonwebtoken';
import { ADMIN, adminToken, signup, startTestServer, type TestServer } from './helpers.js';

let t: TestServer;
beforeAll(async () => {
  t = await startTestServer();
});
afterAll(async () => {
  await t.close();
});

describe('M1 auth and roles', () => {
  it('health returns exactly {status: ok}', async () => {
    const res = await t.http.get('/api/health');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'ok' });
  });

  it('signup returns token + user and always creates a fan', async () => {
    const res = await t.http.post('/api/auth/signup').send({ email: 'Priya@Example.com', password: 'password123', name: '  Priya  ', role: 'admin' });
    expect(res.status).toBe(201);
    expect(res.body.token).toEqual(expect.any(String));
    expect(res.body.user).toMatchObject({ email: 'priya@example.com', name: 'Priya', role: 'fan' });
    expect(res.body.user).not.toHaveProperty('password_hash');
    expect(res.body.user).not.toHaveProperty('passwordHash');
  });

  it('rejects a duplicate email case-insensitively with 409', async () => {
    const res = await t.http.post('/api/auth/signup').send({ email: 'PRIYA@example.com', password: 'password123', name: 'Other' });
    expect(res.status).toBe(409);
  });

  it.each([
    [{ email: 'not-an-email', password: 'password123', name: 'A' }, 'email'],
    [{ email: 'a@b.co', password: 'short', name: 'A' }, 'password'],
    [{ email: 'a@b.co', password: 'x'.repeat(73), name: 'A' }, 'password'],
    [{ email: 'a@b.co', password: 'password123', name: '   ' }, 'name'],
    [{ email: 'a@b.co', password: 'password123' }, 'name'],
    [{}, 'email'],
  ])('signup validation %#', async (body, field) => {
    const res = await t.http.post('/api/auth/signup').send(body);
    expect(res.status).toBe(400);
    expect(res.body.fields).toHaveProperty(field);
  });

  it('rejects malformed JSON with 400', async () => {
    const res = await t.http.post('/api/auth/signup').set('content-type', 'application/json').send('{"email":');
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('invalid_json');
  });

  it('login works and returns the same shape', async () => {
    const res = await t.http.post('/api/auth/login').send({ email: 'priya@example.com', password: 'password123' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ token: expect.any(String), user: { email: 'priya@example.com', role: 'fan' } });
  });

  it('wrong password and unknown email give the same 401', async () => {
    const a = await t.http.post('/api/auth/login').send({ email: 'priya@example.com', password: 'wrongpass1' });
    const b = await t.http.post('/api/auth/login').send({ email: 'nobody@example.com', password: 'wrongpass1' });
    expect(a.status).toBe(401);
    expect(b.status).toBe(401);
    expect(a.body.message).toBe(b.body.message);
  });

  it('rate-limits repeated login attempts per account (429)', async () => {
    const statuses = [];
    for (let i = 0; i < 12; i++) statuses.push((await t.http.post('/api/auth/login').send({ email: 'victim@example.com', password: 'guess' + i })).status);
    expect(statuses.slice(0, 10).every((s) => s === 401)).toBe(true);
    expect(statuses.slice(10)).toEqual([429, 429]);
  });

  it('bearer token works on /me; missing or bad token is 401', async () => {
    const { token } = await signup(t, 'Meera');
    expect((await t.http.get('/api/auth/me').set('Authorization', `Bearer ${token}`)).body.user.name).toBe('Meera');
    expect((await t.http.get('/api/auth/me')).status).toBe(401);
    expect((await t.http.get('/api/auth/me').set('Authorization', 'Bearer garbage')).status).toBe(401);
    expect((await t.http.get('/api/auth/me').set('Authorization', `Basic ${token}`)).status).toBe(401);
  });

  it('a token signed with another secret is rejected, even claiming admin', async () => {
    const forged = jwt.sign({ role: 'admin', name: 'Hacker' }, 'some-other-secret-some-other-secret-123', { subject: '00000000-0000-0000-0000-000000000000' });
    const res = await t.http.post('/api/matches/demo/simulate').set('Authorization', `Bearer ${forged}`).send({ action: 'step' });
    expect(res.status).toBe(401);
  });

  it('role comes from the database, not the token claim', async () => {
    const { token, user } = await signup(t, 'Sneaky');
    // a correctly signed token whose role claim says admin, for a user who is a fan in the DB
    const elevated = jwt.sign({ role: 'admin', name: 'Sneaky' }, t.config.JWT_SECRET, { subject: user.id });
    expect((await t.http.post('/api/matches/demo/simulate').set('Authorization', `Bearer ${elevated}`).send({ action: 'step' })).status).toBe(403);
    expect((await t.http.post('/api/matches/demo/simulate').set('Authorization', `Bearer ${token}`).send({ action: 'step' })).status).toBe(403);
  });

  it('a token for a deleted user is rejected', async () => {
    const { token, user } = await signup(t, 'Gone');
    await t.db.query('DELETE FROM users WHERE id = $1', [user.id]);
    expect((await t.http.get('/api/auth/me').set('Authorization', `Bearer ${token}`)).status).toBe(401);
  });

  it('admin (seeded from env) can call simulate; anonymous cannot', async () => {
    const login = await t.http.post('/api/auth/login').send(ADMIN);
    expect(login.body.user.role).toBe('admin');
    const token = await adminToken(t);
    const ok = await t.http.post('/api/matches/demo/simulate').set('Authorization', `Bearer ${token}`).send({ action: 'speed', intervalMs: 2000 });
    expect(ok.status).toBe(202);
    expect((await t.http.post('/api/matches/demo/simulate').send({ action: 'step' })).status).toBe(401);
  });

  it('a separate evaluator admin can be seeded from env, and is an admin too', async () => {
    const ev = await startTestServer({ config: { EVALUATOR_EMAIL: 'evaluator@krikbuzz.dev', EVALUATOR_PASSWORD: 'evaluator-pass-1' } });
    try {
      const login = await ev.http.post('/api/auth/login').send({ email: 'evaluator@krikbuzz.dev', password: 'evaluator-pass-1' });
      expect(login.body.user).toMatchObject({ role: 'admin', name: 'Evaluator Admin' });
      const res = await ev.http.post('/api/matches/demo/simulate').set('Authorization', `Bearer ${login.body.token}`).send({ action: 'step' });
      expect(res.status).toBe(202);
    } finally {
      await ev.close();
    }
  });

  it('simulate validates its body', async () => {
    const token = await adminToken(t);
    const bad = await t.http.post('/api/matches/demo/simulate').set('Authorization', `Bearer ${token}`).send({ action: 'speed', intervalMs: 10_000 });
    expect(bad.status).toBe(400);
    const unknown = await t.http.post('/api/matches/demo/simulate').set('Authorization', `Bearer ${token}`).send({ action: 'explode' });
    expect(unknown.status).toBe(400);
  });

  it('unknown routes are JSON 404s', async () => {
    const res = await t.http.get('/api/nope');
    expect(res.status).toBe(404);
    expect(res.body.error).toBe('not_found');
  });
});
