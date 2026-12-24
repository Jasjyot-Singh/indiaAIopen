import { EventEmitter } from 'node:events';
import { Redis } from 'ioredis';

/**
 * Cross-instance coordination: pub/sub fan-out, the simulator leader lock,
 * fencing epochs, sliding-window rate limits and presence counts.
 * RedisStore is used when REDIS_URL is set (required for 2+ instances);
 * MemoryStore keeps a single instance (and the test suite) dependency-free.
 */
export interface Store {
  readonly kind: 'redis' | 'memory';
  publish(channel: string, message: string): Promise<void>;
  /** Returns an unsubscribe function. */
  subscribe(channel: string, handler: (message: string) => void): Promise<() => Promise<void>>;
  /** Acquire or renew a lock owned by `owner`. True when `owner` holds it afterwards. */
  acquireLock(key: string, owner: string, ttlMs: number): Promise<boolean>;
  releaseLock(key: string, owner: string): Promise<void>;
  incr(key: string): Promise<number>;
  /** Record an attempt and report whether it is inside `limit` per `windowMs`. */
  hitRateLimit(key: string, limit: number, windowMs: number): Promise<RateLimitResult>;
  setPresence(key: string, field: string, count: number, ttlMs: number): Promise<void>;
  getPresence(key: string): Promise<number>;
  ping(): Promise<boolean>;
  close(): Promise<void>;
}

export interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  retryAfterMs: number;
}

// ---------------------------------------------------------------- memory

export class MemoryStore implements Store {
  readonly kind = 'memory' as const;
  private bus = new EventEmitter().setMaxListeners(0);
  private locks = new Map<string, { owner: string; expires: number }>();
  private counters = new Map<string, number>();
  private windows = new Map<string, number[]>();
  private presence = new Map<string, Map<string, { count: number; expires: number }>>();

  async publish(channel: string, message: string) {
    // Deliver asynchronously (like Redis) but in publish order.
    queueMicrotask(() => this.bus.emit(channel, message));
  }

  async subscribe(channel: string, handler: (m: string) => void) {
    this.bus.on(channel, handler);
    return async () => void this.bus.off(channel, handler);
  }

  async acquireLock(key: string, owner: string, ttlMs: number) {
    const now = Date.now();
    const cur = this.locks.get(key);
    if (!cur || cur.expires <= now || cur.owner === owner) {
      this.locks.set(key, { owner, expires: now + ttlMs });
      return true;
    }
    return false;
  }

  async releaseLock(key: string, owner: string) {
    if (this.locks.get(key)?.owner === owner) this.locks.delete(key);
  }

  async incr(key: string) {
    const v = (this.counters.get(key) ?? 0) + 1;
    this.counters.set(key, v);
    return v;
  }

  async hitRateLimit(key: string, limit: number, windowMs: number): Promise<RateLimitResult> {
    const now = Date.now();
    const hits = (this.windows.get(key) ?? []).filter((t) => t > now - windowMs);
    if (hits.length >= limit) {
      this.windows.set(key, hits);
      return { allowed: false, remaining: 0, retryAfterMs: hits[0] + windowMs - now };
    }
    hits.push(now);
    this.windows.set(key, hits);
    return { allowed: true, remaining: limit - hits.length, retryAfterMs: 0 };
  }

  async setPresence(key: string, field: string, count: number, ttlMs: number) {
    const m = this.presence.get(key) ?? new Map();
    m.set(field, { count, expires: Date.now() + ttlMs });
    this.presence.set(key, m);
  }

  async getPresence(key: string) {
    const now = Date.now();
    let total = 0;
    for (const v of this.presence.get(key)?.values() ?? []) if (v.expires > now) total += v.count;
    return total;
  }

  async ping() {
    return true;
  }

  async close() {
    this.bus.removeAllListeners();
  }
}

// ---------------------------------------------------------------- redis

const ACQUIRE_LUA = `
local cur = redis.call('GET', KEYS[1])
if cur == ARGV[1] then
  redis.call('PEXPIRE', KEYS[1], ARGV[2])
  return 1
end
if not cur then
  redis.call('SET', KEYS[1], ARGV[1], 'PX', ARGV[2])
  return 1
end
return 0`;

const RELEASE_LUA = `
if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end
return 0`;

// Sliding window on a sorted set; atomic so two instances can't both admit the 6th message.
const RATE_LUA = `
local now = tonumber(ARGV[1])
local window = tonumber(ARGV[2])
local limit = tonumber(ARGV[3])
redis.call('ZREMRANGEBYSCORE', KEYS[1], 0, now - window)
local count = redis.call('ZCARD', KEYS[1])
if count >= limit then
  local oldest = redis.call('ZRANGE', KEYS[1], 0, 0, 'WITHSCORES')
  return {0, tonumber(oldest[2]) + window - now}
end
redis.call('ZADD', KEYS[1], now, ARGV[4])
redis.call('PEXPIRE', KEYS[1], window)
return {1, limit - count - 1}`;

export class RedisStore implements Store {
  readonly kind = 'redis' as const;
  private cmd: Redis;
  private sub: Redis;
  private handlers = new Map<string, Set<(m: string) => void>>();
  private seq = 0;

  constructor(url: string) {
    // Fail fast: a dead or over-quota Redis must cost ~1.5 s, not a long retry hang (see ResilientStore).
    const opts = { maxRetriesPerRequest: 1, commandTimeout: 1500, enableReadyCheck: true, lazyConnect: false };
    this.cmd = new Redis(url, opts);
    this.sub = new Redis(url, opts);
    for (const c of [this.cmd, this.sub]) c.on('error', (e) => console.error('[redis]', e.message));
    this.sub.on('message', (channel: string, message: string) => {
      for (const h of this.handlers.get(channel) ?? []) h(message);
    });
  }

  async publish(channel: string, message: string) {
    await this.cmd.publish(channel, message);
  }

  async subscribe(channel: string, handler: (m: string) => void) {
    let set = this.handlers.get(channel);
    if (!set) {
      set = new Set();
      this.handlers.set(channel, set);
      await this.sub.subscribe(channel);
    }
    set.add(handler);
    return async () => {
      set!.delete(handler);
      if (set!.size === 0) {
        this.handlers.delete(channel);
        await this.sub.unsubscribe(channel);
      }
    };
  }

  async acquireLock(key: string, owner: string, ttlMs: number) {
    return (await this.cmd.eval(ACQUIRE_LUA, 1, key, owner, String(ttlMs))) === 1;
  }

  async releaseLock(key: string, owner: string) {
    await this.cmd.eval(RELEASE_LUA, 1, key, owner);
  }

  async incr(key: string) {
    return this.cmd.incr(key);
  }

  async hitRateLimit(key: string, limit: number, windowMs: number): Promise<RateLimitResult> {
    const member = `${Date.now()}-${process.pid}-${++this.seq}`;
    const [ok, n] = (await this.cmd.eval(RATE_LUA, 1, key, String(Date.now()), String(windowMs), String(limit), member)) as [number, number];
    return ok === 1 ? { allowed: true, remaining: n, retryAfterMs: 0 } : { allowed: false, remaining: 0, retryAfterMs: Math.max(0, n) };
  }

  async setPresence(key: string, field: string, count: number, ttlMs: number) {
    await this.cmd.hset(key, field, `${count}:${Date.now() + ttlMs}`);
    await this.cmd.pexpire(key, ttlMs * 4);
  }

  async getPresence(key: string) {
    const all = await this.cmd.hgetall(key);
    const now = Date.now();
    let total = 0;
    for (const [field, v] of Object.entries(all)) {
      const [count, exp] = v.split(':').map(Number);
      if (exp > now) total += count;
      else void this.cmd.hdel(key, field);
    }
    return total;
  }

  async ping() {
    try {
      return (await this.cmd.ping()) === 'PONG';
    } catch {
      return false;
    }
  }

  async close() {
    this.sub.disconnect();
    this.cmd.disconnect();
  }
}

export function createStore(redisUrl?: string): Store {
  return redisUrl ? new RedisStore(redisUrl) : new MemoryStore();
}
