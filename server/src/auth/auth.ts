import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import type { RequestHandler } from 'express';
import type { Db } from '../db/pool.js';
import { HttpError } from '../http/errors.js';

export type Role = 'fan' | 'admin';

export interface PublicUser {
  id: string;
  email: string;
  name: string;
  role: Role;
  createdAt: string;
}

export interface AuthUser {
  id: string;
  role: Role;
  name: string;
}

declare module 'express-serve-static-core' {
  interface Request {
    user?: AuthUser;
  }
}

const BCRYPT_COST = 10;
const TOKEN_TTL = '7d';

export const hashPassword = (pw: string) => bcrypt.hash(pw, BCRYPT_COST);
export const verifyPassword = (pw: string, hash: string) => bcrypt.compare(pw, hash);

// A real hash of a random string, so login takes the same time whether or not the email exists.
const DUMMY_HASH = bcrypt.hashSync('timing-equaliser-not-a-password', BCRYPT_COST);
export const DUMMY = DUMMY_HASH;

export function toPublicUser(row: { id: string; email: string; name: string; role: Role; created_at: Date }): PublicUser {
  return { id: row.id, email: row.email, name: row.name, role: row.role, createdAt: row.created_at.toISOString() };
}

export function signToken(user: AuthUser, secret: string): string {
  return jwt.sign({ role: user.role, name: user.name }, secret, { subject: user.id, expiresIn: TOKEN_TTL, algorithm: 'HS256' });
}

export function verifyToken(token: string, secret: string): AuthUser | null {
  try {
    const p = jwt.verify(token, secret, { algorithms: ['HS256'] }) as jwt.JwtPayload;
    if (typeof p.sub !== 'string' || (p.role !== 'fan' && p.role !== 'admin')) return null;
    return { id: p.sub, role: p.role, name: String(p.name ?? '') };
  } catch {
    return null;
  }
}

function bearer(header: string | undefined): string | null {
  if (!header) return null;
  const [scheme, token] = header.split(' ');
  return scheme?.toLowerCase() === 'bearer' && token ? token : null;
}

const USER_TTL_MS = 5_000;
const USER_CACHE_MAX = 50_000;

/**
 * The role is read from the database, not trusted from the token, so a forged role claim is
 * useless and a demoted admin loses access within USER_TTL_MS. Lookups are cached for those few
 * seconds and concurrent lookups for one user share a single query, so 10,000 signed-in fans
 * acting at once cost at most one query per fan per 5 s instead of one per request.
 */
export function authMiddleware(db: Db, secret: string, ttlMs = USER_TTL_MS) {
  const users = new Map<string, { user: AuthUser | null; at: number }>();
  const pending = new Map<string, Promise<AuthUser | null>>();
  const lookup = (id: string): Promise<AuthUser | null> => {
    const hit = users.get(id);
    if (hit && Date.now() - hit.at < ttlMs) return Promise.resolve(hit.user);
    let p = pending.get(id);
    if (!p) {
      p = db
        .query<{ id: string; role: Role; name: string }>('SELECT id, role, name FROM users WHERE id = $1', [id])
        .then(({ rows }) => {
          users.delete(id);
          users.set(id, { user: rows[0] ?? null, at: Date.now() });
          if (users.size > USER_CACHE_MAX) users.delete(users.keys().next().value!);
          return rows[0] ?? null;
        })
        .finally(() => pending.delete(id));
      pending.set(id, p);
    }
    return p;
  };
  const resolve = async (header: string | undefined): Promise<AuthUser | null> => {
    const token = bearer(header);
    if (!token) return null;
    const claims = verifyToken(token, secret);
    if (!claims) throw new HttpError(401, 'invalid_token', 'Invalid or expired token');
    const user = await lookup(claims.id);
    if (!user) throw new HttpError(401, 'invalid_token', 'User no longer exists');
    return user;
  };

  const requireAuth: RequestHandler = async (req, _res, next) => {
    const user = await resolve(req.headers.authorization);
    if (!user) throw new HttpError(401, 'unauthorized', 'Missing bearer token');
    req.user = user;
    next();
  };

  const optionalAuth: RequestHandler = async (req, _res, next) => {
    try {
      req.user = (await resolve(req.headers.authorization)) ?? undefined;
    } catch {
      req.user = undefined;
    }
    next();
  };

  const requireRole =
    (role: Role): RequestHandler =>
    (req, _res, next) => {
      if (!req.user) throw new HttpError(401, 'unauthorized', 'Missing bearer token');
      if (req.user.role !== role) throw new HttpError(403, 'forbidden', `Requires role: ${role}`);
      next();
    };

  return { requireAuth, optionalAuth, requireRole };
}
