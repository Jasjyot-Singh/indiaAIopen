import type { Db } from '../db/pool.js';
import { MemoryStore, type RateLimitResult, type Store } from './store.js';

/**
 * Keeps the app up when Redis is not (outage, network partition, or a provider quota such
 * as a free tier's monthly command cap returning errors).
 *
 * - publish      -> Redis; on failure, delivered in-process (local fans) and the WS hubs'
 *                   Postgres poller covers fans on other instances.
 * - leader lock  -> Redis; on failure, a Postgres lease. Every ball write is still fenced by
 *                   the epoch on the match row, so a split brain can't create duplicate balls.
 * - rate limits, counters, presence -> Redis; on failure, per-instance memory (limits become
 *                   per instance, which is the safe direction for a degraded mode).
 *
 * `degraded` is true while Redis is failing, and is reported in /api/health/details.
 */
export class ResilientStore implements Store {
  readonly kind: Store['kind'];
  private local = new MemoryStore();
  private failingSince: number | null = null;
  private lastLog = 0;
  failures = 0;

  constructor(
    private primary: Store,
    private lease: (key: string, owner: string, ttlMs: number) => Promise<boolean>,
    private releaseLease: (key: string, owner: string) => Promise<void>,
  ) {
    this.kind = primary.kind;
  }

  get degraded() {
    return this.failingSince !== null;
  }

  private ok() {
    if (this.failingSince !== null) {
      console.warn(`[store] redis recovered after ${Math.round((Date.now() - this.failingSince) / 1000)} s`);
      this.failingSince = null;
    }
  }

  private fail(op: string, err: unknown) {
    this.failures++;
    this.failingSince ??= Date.now();
    if (Date.now() - this.lastLog > 30_000) {
      this.lastLog = Date.now();
      console.warn(`[store] redis ${op} failed, using fallback: ${(err as Error).message}`);
    }
  }

  private async attempt<T>(op: string, run: () => Promise<T>, fallback: () => Promise<T>): Promise<T> {
    try {
      const v = await run();
      this.ok();
      return v;
    } catch (err) {
      this.fail(op, err);
      return fallback();
    }
  }

  publish(channel: string, message: string) {
    return this.attempt('publish', () => this.primary.publish(channel, message), () => this.local.publish(channel, message));
  }

  async subscribe(channel: string, handler: (message: string) => void) {
    // Listen on both: the local bus only carries messages whose Redis publish failed.
    const offLocal = await this.local.subscribe(channel, handler);
    let offPrimary: () => Promise<void> = async () => {};
    try {
      offPrimary = await this.primary.subscribe(channel, handler);
    } catch (err) {
      this.fail('subscribe', err);
    }
    return async () => {
      await offLocal();
      await offPrimary().catch(() => {});
    };
  }

  acquireLock(key: string, owner: string, ttlMs: number) {
    return this.attempt('lock', () => this.primary.acquireLock(key, owner, ttlMs), () => this.lease(key, owner, ttlMs));
  }

  async releaseLock(key: string, owner: string) {
    await this.primary.releaseLock(key, owner).catch(() => {});
    await this.releaseLease(key, owner).catch(() => {});
  }

  incr(key: string) {
    return this.attempt('incr', () => this.primary.incr(key), () => this.local.incr(key));
  }

  hitRateLimit(key: string, limit: number, windowMs: number): Promise<RateLimitResult> {
    return this.attempt('ratelimit', () => this.primary.hitRateLimit(key, limit, windowMs), () => this.local.hitRateLimit(key, limit, windowMs));
  }

  setPresence(key: string, field: string, count: number, ttlMs: number) {
    return this.attempt('presence', () => this.primary.setPresence(key, field, count, ttlMs), () => this.local.setPresence(key, field, count, ttlMs));
  }

  getPresence(key: string) {
    return this.attempt('presence', () => this.primary.getPresence(key), () => this.local.getPresence(key));
  }

  async ping() {
    const up = await this.primary.ping();
    if (up) this.ok();
    return up;
  }

  async close() {
    await this.primary.close();
    await this.local.close();
  }
}

/** Postgres lease used for leader election while Redis is unavailable. */
export function pgLease(db: Db) {
  return {
    async acquire(key: string, owner: string, ttlMs: number) {
      const { rows } = await db.query<{ owner: string }>(
        `INSERT INTO leases (key, owner, expires_at) VALUES ($1, $2, now() + make_interval(secs => $3 / 1000.0))
         ON CONFLICT (key) DO UPDATE SET owner = EXCLUDED.owner, expires_at = EXCLUDED.expires_at
           WHERE leases.owner = EXCLUDED.owner OR leases.expires_at < now()
         RETURNING owner`,
        [key, owner, ttlMs],
      );
      return rows[0]?.owner === owner;
    },
    async release(key: string, owner: string) {
      await db.query('DELETE FROM leases WHERE key = $1 AND owner = $2', [key, owner]);
    },
  };
}
