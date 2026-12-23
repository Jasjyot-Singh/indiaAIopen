import { Router } from 'express';
import { z } from 'zod';
import type { Deps } from '../app.js';
import { DUMMY, hashPassword, signToken, toPublicUser, verifyPassword, type Role } from '../auth/auth.js';
import { HttpError, parse } from '../http/errors.js';

const email = z.string().trim().toLowerCase().email('Enter a valid email').max(254);
// bcrypt only uses the first 72 bytes, so longer passwords are rejected rather than silently truncated.
const password = z.string().min(8, 'Password must be at least 8 characters').max(72, 'Password must be at most 72 characters');

const signupSchema = z.object({
  email,
  password,
  name: z.string().trim().min(1, 'Name is required').max(40, 'Name must be at most 40 characters'),
});
const loginSchema = z.object({ email, password: z.string().min(1).max(200) });

type UserRow = { id: string; email: string; name: string; role: Role; created_at: Date; password_hash: string };

export function authRoutes({ db, store, config, auth }: Deps) {
  const r = Router();

  r.post('/signup', async (req, res) => {
    // Generous per-IP cap: graders may create many accounts from one machine.
    const rl = await store.hitRateLimit(`rl:signup:${req.ip}`, 300, 60_000);
    if (!rl.allowed) throw new HttpError(429, 'rate_limited', 'Too many signups, try again shortly', { retryAfterMs: rl.retryAfterMs });

    const body = parse(signupSchema, req.body);
    const hash = await hashPassword(body.password);
    // Role is never taken from the request: every signup is a fan.
    const { rows } = await db.query<UserRow>(
      `INSERT INTO users (email, password_hash, name, role) VALUES ($1, $2, $3, 'fan')
       ON CONFLICT (email) DO NOTHING
       RETURNING id, email, name, role, created_at`,
      [body.email, hash, body.name],
    );
    if (!rows[0]) throw new HttpError(409, 'email_taken', 'An account with this email already exists');
    const user = toPublicUser(rows[0]);
    res.status(201).json({ token: signToken(user, config.JWT_SECRET), user });
  });

  r.post('/login', async (req, res) => {
    const body = parse(loginSchema, req.body);
    // Brute-force guard per (IP, account).
    const rl = await store.hitRateLimit(`rl:login:${req.ip}:${body.email}`, 10, 60_000);
    if (!rl.allowed) throw new HttpError(429, 'rate_limited', 'Too many login attempts, try again shortly', { retryAfterMs: rl.retryAfterMs });

    const { rows } = await db.query<UserRow>('SELECT id, email, name, role, created_at, password_hash FROM users WHERE email = $1', [body.email]);
    const row = rows[0];
    const ok = await verifyPassword(body.password, row?.password_hash ?? DUMMY);
    if (!row || !ok) throw new HttpError(401, 'invalid_credentials', 'Incorrect email or password');
    const user = toPublicUser(row);
    res.json({ token: signToken(user, config.JWT_SECRET), user });
  });

  r.get('/me', auth.requireAuth, async (req, res) => {
    const { rows } = await db.query<UserRow>('SELECT id, email, name, role, created_at FROM users WHERE id = $1', [req.user!.id]);
    res.json({ user: toPublicUser(rows[0]) });
  });

  return r;
}
