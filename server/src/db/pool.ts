import pg from 'pg';
import { SCHEMA_SQL } from './schema.js';

// BIGINT (seq, last_seq) fits comfortably in a JS number for this app's lifetime.
pg.types.setTypeParser(20, (v) => Number(v));

export type Db = pg.Pool;

export function createPool(connectionString: string): Db {
  const needsSsl = /sslmode=require|neon\.tech|supabase\.co/.test(connectionString);
  const pool = new pg.Pool({
    connectionString,
    max: 10,
    idleTimeoutMillis: 30_000,
    ssl: needsSsl ? { rejectUnauthorized: false } : undefined,
  });
  pool.on('error', (err) => console.error('[db] idle client error', err.message));
  return pool;
}

export async function migrate(db: Db): Promise<void> {
  await db.query('CREATE EXTENSION IF NOT EXISTS pgcrypto');
  await db.query(SCHEMA_SQL);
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
