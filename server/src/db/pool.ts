import pg from 'pg';
import { SCHEMA_SQL } from './schema.js';

// BIGINT (seq, last_seq) fits comfortably in a JS number for this app's lifetime.
pg.types.setTypeParser(20, (v) => Number(v));

export type Db = pg.Pool;

export function createPool(connectionString: string): Db {
  // Hosted Postgres (Neon) needs TLS. pg's handling of sslmode/channel_binding URL params is
  // inconsistent across versions, so strip them and configure TLS explicitly, with full
  // certificate verification. Local docker Postgres runs without TLS.
  const url = new URL(connectionString);
  const sslmode = url.searchParams.get('sslmode') ?? '';
  const wantsTls = sslmode !== 'disable' && !['localhost', '127.0.0.1', 'host.docker.internal'].includes(url.hostname);
  for (const p of ['sslmode', 'channel_binding', 'uselibpqcompat']) url.searchParams.delete(p);
  const pool = new pg.Pool({
    connectionString: url.toString(),
    max: 10,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
    // Verified TLS by default. A provider with its own CA (e.g. Supabase) can be trusted via
    // DATABASE_CA (the PEM it publishes); sslmode=no-verify encrypts without checking the CA.
    ssl: wantsTls ? { rejectUnauthorized: sslmode !== 'no-verify', ...(process.env.DATABASE_CA ? { ca: process.env.DATABASE_CA.replace(/\\n/g, '\n') } : {}) } : undefined,
  });
  pool.on('error', (err) => console.error('[db] idle client error', err.message));
  return pool;
}

/**
 * Applies the idempotent schema. Instances boot together (rolling deploys, two machines), and
 * concurrent CREATE ... IF NOT EXISTS can still collide in Postgres, so migrations run one at a
 * time under a transaction-scoped advisory lock (safe through a transaction-mode pooler).
 */
export async function migrate(db: Db): Promise<void> {
  await withTx(db, async (c) => {
    await c.query('SELECT pg_advisory_xact_lock(727274)');
    await c.query('CREATE EXTENSION IF NOT EXISTS pgcrypto');
    await c.query(SCHEMA_SQL);
  });
}

export async function withTx<T>(db: Db, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}
