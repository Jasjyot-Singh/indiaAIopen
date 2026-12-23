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

/**
 * The role is read from the database on every request, not trusted from the token,
 * so a demoted admin loses access immediately and a forged role claim is useless.
 */
export function authMiddleware(db: Db, secret: string) {
  const resolve = async (header: string | undefined): Promise<AuthUser | null> => {
    const token = bearer(header);
    if (!token) return null;
    const claims = verifyToken(token, secret);
    if (!claims) throw new HttpError(401, 'invalid_token', 'Invalid or expired token');
    const { rows } = await db.query<{ id: string; role: Role; name: string }>('SELECT id, role, name FROM users WHERE id = $1', [claims.id]);
    if (!rows[0]) throw new HttpError(401, 'invalid_token', 'User no longer exists');
    return rows[0];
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
