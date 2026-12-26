import { createHash } from 'node:crypto';
import { brotliCompressSync, constants, gzipSync } from 'node:zlib';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Store } from './store.js';

/**
 * Read path for a stadium-sized crowd: "build once per event, serve to everyone".
 *
 * Every state change of a match (a ball, commentary, a settled over, a chat message, an innings
 * summary, a reset) is published on its `match:<id>` channel. Each instance bumps a local version
 * number for that match when it publishes (its own writes) and when the channel delivers (other
 * instances' writes). Snapshot responses are cached under (route, version), so:
 *   - 10,000 fans reloading between two balls cost ONE database read and ONE JSON serialisation;
 *   - concurrent misses for the same key share one in-flight build (single-flight / request
 *     coalescing, as Facebook Live's edge caches and memcache leases do for thundering herds);
 *   - the body is pre-compressed once (brotli + gzip) and carries a content-hash ETag, so a reload
 *     whose data hasn't changed is answered `304 Not Modified` with no body at all.
 * Database load is O(events), not O(fans). A TTL caps staleness for anything that changes without
 * an event, and versions only ever move forward, so a cached entry is never served after the write
 * that invalidated it has been published on this instance.
 */
export class LiveVersions {
  private v = new Map<string, number>();
  private all = 0;
  get(matchId: string) {
    return this.v.get(matchId) ?? 0;
  }
  /** Version across every match (for the match list). */
  get global() {
    return this.all;
  }
  bump(matchId: string) {
    this.v.set(matchId, this.get(matchId) + 1);
    this.all++;
  }
}

const MATCH_CHANNEL = /^match:(.+)$/;

/** Wraps a Store so every publish to / delivery from a match channel bumps that match's version. */
export function versionedStore(store: Store, versions: LiveVersions): Store {
  // Methods assigned on the wrapper (tests stub publish) live here, in front of the wrapped ones.
  const overrides = new Map<PropertyKey, unknown>();
  return new Proxy(store, {
    set(_target, prop, value) {
      overrides.set(prop, value);
      return true;
    },
    get(target, prop) {
      if (overrides.has(prop)) return overrides.get(prop);
      if (prop === 'publish') {
        return async (channel: string, message: string) => {
          const m = MATCH_CHANNEL.exec(channel);
          if (m) versions.bump(m[1]); // our own write: invalidate before anyone can read the old value
          return target.publish(channel, message);
        };
      }
      if (prop === 'subscribe') {
        return (channel: string, handler: (m: string) => void) => {
          const m = MATCH_CHANNEL.exec(channel);
          return target.subscribe(channel, m ? (msg) => (versions.bump(m[1]), handler(msg)) : handler);
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

export interface Snapshot<T = unknown> {
  value: T;
  status: number;
  body: Buffer;
  etag: string;
  br?: Buffer;
  gz?: Buffer;
  at: number;
}

const COMPRESS_MIN = 1024; // below this, compression costs more than it saves

export function makeSnapshot<T>(value: T, status = 200): Snapshot<T> {
  const body = Buffer.from(JSON.stringify(value));
  const etag = `"${createHash('sha1').update(body).digest('base64url').slice(0, 22)}"`;
  return { value, status, body, etag, at: Date.now() };
}

export interface CacheStats {
  hits: number;
  misses: number;
  coalesced: number;
  notModified: number;
  entries: number;
}

export class SnapshotCache {
  private map = new Map<string, Snapshot>();
  private inflight = new Map<string, Promise<Snapshot>>();
  readonly stats: CacheStats = { hits: 0, misses: 0, coalesced: 0, notModified: 0, entries: 0 };

  constructor(private max = 2000, private ttlMs = 5000) {}

  /**
   * The snapshot for `key` at `version`, building it at most once however many requests ask at the
   * same moment. Errors are not cached (the next request retries).
   */
  async get<T>(key: string, version: number, build: () => Promise<T> | T, ttlMs = this.ttlMs): Promise<Snapshot<T>> {
    const k = `${key}#${version}`;
    const hit = this.map.get(k);
    if (hit && Date.now() - hit.at < ttlMs) {
      this.stats.hits++;
      this.map.delete(k); // LRU: move to the end
      this.map.set(k, hit);
      return hit as Snapshot<T>;
    }
    const pending = this.inflight.get(k);
    if (pending) {
      this.stats.coalesced++;
      return pending as Promise<Snapshot<T>>;
    }
    this.stats.misses++;
    const p = (async () => makeSnapshot(await build()))();
    this.inflight.set(k, p);
    try {
      const snap = await p;
      this.map.delete(k);
      this.map.set(k, snap);
      while (this.map.size > this.max) this.map.delete(this.map.keys().next().value!);
      this.stats.entries = this.map.size;
      return snap as Snapshot<T>;
    } finally {
      this.inflight.delete(k);
    }
  }

  /** The snapshot if it is already built for this version (never builds): the edge's fast path. */
  peek(key: string, version: number, ttlMs = this.ttlMs): Snapshot | undefined {
    const hit = this.map.get(`${key}#${version}`);
    if (!hit || Date.now() - hit.at >= ttlMs) return undefined;
    this.stats.hits++;
    return hit;
  }

  /** Drop every entry whose key starts with `prefix` (e.g. after a write this instance made). */
  invalidate(prefix: string) {
    for (const k of this.map.keys()) if (k.startsWith(prefix)) this.map.delete(k);
    this.stats.entries = this.map.size;
  }

  /**
   * Send a snapshot: 304 if the client already has it, otherwise the smallest encoding it accepts.
   * Plain node:http, so the edge can call it without Express; `extra` carries headers (security
   * headers on the edge path) that Express middleware would otherwise have set.
   */
  send(req: IncomingMessage, res: ServerResponse, snap: Snapshot, cacheControl = 'no-cache', extra: Record<string, string> = {}) {
    const headers: Record<string, string> = { ...extra, etag: snap.etag, 'cache-control': cacheControl, vary: 'Accept-Encoding' };
    if (snap.status === 200 && matchesEtag(req.headers['if-none-match'], snap.etag)) {
      this.stats.notModified++;
      res.writeHead(304, headers).end();
      return;
    }
    headers['content-type'] = 'application/json; charset=utf-8';
    const enc = snap.body.length >= COMPRESS_MIN ? pickEncoding(req.headers['accept-encoding']) : null;
    let body = snap.body;
    if (enc === 'br') body = snap.br ??= brotliCompressSync(snap.body, { params: { [constants.BROTLI_PARAM_QUALITY]: 5 } });
    else if (enc === 'gzip') body = snap.gz ??= gzipSync(snap.body, { level: 6 });
    if (enc) headers['content-encoding'] = enc;
    headers['content-length'] = String(body.length);
    res.writeHead(snap.status, headers);
    res.end(req.method === 'HEAD' ? undefined : body);
  }
}

export function matchesEtag(header: string | undefined, etag: string) {
  if (!header) return false;
  return header.split(',').some((t) => {
    const v = t.trim();
    return v === etag || v === `W/${etag}` || v === '*';
  });
}

export function pickEncoding(accept: string | undefined): 'br' | 'gzip' | null {
  if (!accept) return null;
  const a = accept.toLowerCase();
  if (/\bbr\b/.test(a) && !/\bbr;q=0(\.0+)?\b/.test(a)) return 'br';
  if (/\bgzip\b/.test(a) && !/\bgzip;q=0(\.0+)?\b/.test(a)) return 'gzip';
  return null;
}
