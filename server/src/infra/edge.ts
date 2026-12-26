import type { IncomingMessage, ServerResponse } from 'node:http';
import type { LiveVersions, SnapshotCache } from './snapshot.js';
import type { StaticFiles } from './static.js';

const ID = /^[A-Za-z0-9_-]{1,64}$/;
const HEALTH = Buffer.from('{"status":"ok"}');

/**
 * The in-process edge: the hot requests of a stadium crowd never enter the framework.
 *
 * At a reload storm almost every request is one of: the app shell and its assets, the match
 * snapshot, chat, the leaderboard, or a health check, and almost all of them can be answered from
 * memory. Big platforms put an edge tier (CDN, Facebook Live's edge caches) in front of their
 * application for exactly this. We do it inside the process, before Express: a match on the raw
 * URL, a lookup in the snapshot cache (peek, never build), and a write with precomputed headers,
 * including the same security headers helmet would set. Anything else (writes, auth, cross-origin
 * requests, a snapshot not built yet for this version) falls through to Express unchanged, which
 * builds the snapshot once for the fans behind it.
 *
 * Measured on a 1-CPU, 256 MB container this roughly doubles the requests per second an instance
 * serves in a reload storm (see ARCHITECTURE.md, "Built for a stadium").
 */
export class Edge {
  hits = 0;
  passes = 0;

  constructor(
    private cache: SnapshotCache,
    private versions: LiveVersions,
    private security: Record<string, string>,
    private files?: StaticFiles,
  ) {}

  /** True if the request was answered here. */
  handle(req: IncomingMessage, res: ServerResponse): boolean {
    const ok = this.tryHandle(req, res);
    if (ok) this.hits++;
    else this.passes++;
    return ok;
  }

  private tryHandle(req: IncomingMessage, res: ServerResponse): boolean {
    if (req.method !== 'GET' && req.method !== 'HEAD') return false;
    if (req.headers.origin) return false; // cross-origin: Express runs CORS
    const url = req.url ?? '/';
    const q = url.indexOf('?');
    const path = q < 0 ? url : url.slice(0, q);
    const query = q < 0 ? '' : url.slice(q + 1);

    if (path === '/api' || path.startsWith('/api/')) return this.api(req, res, path, query);
    if (path === '/ws' || path.startsWith('/ws/')) return false;
    return this.files?.serve(req, res, path, true, this.security) ?? false; // file, or the SPA shell for client routes
  }

  private api(req: IncomingMessage, res: ServerResponse, path: string, query: string): boolean {
    if (path === '/api/health' && !query) {
      res.writeHead(200, { ...this.security, 'content-type': 'application/json; charset=utf-8', 'content-length': String(HEALTH.length), 'cache-control': 'no-store' });
      res.end(req.method === 'HEAD' ? undefined : HEALTH);
      return true;
    }
    if (query) return false; // non-default parameters: Express parses and validates them
    const parts = path.split('/'); // ['', 'api', 'matches', id, sub?]
    if (parts[2] !== 'matches') return false;
    if (parts.length === 3) return this.snap(req, res, 'matches', this.versions.global);
    const id = parts[3];
    if (!ID.test(id) || parts.length > 5) return false;
    const v = this.versions.get(id);
    if (parts.length === 4) return this.snap(req, res, `detail:${id}`, v);
    if (parts[4] === 'chat') return this.snap(req, res, `chat:50::${id}`, v);
    // The board is the same for everyone; a signed-in fan's own rank needs Express (auth).
    if (parts[4] === 'leaderboard' && !req.headers.authorization) return this.snap(req, res, `lb-anon:${id}`, v);
    return false;
  }

  private snap(req: IncomingMessage, res: ServerResponse, key: string, version: number): boolean {
    const s = this.cache.peek(key, version);
    if (!s) return false;
    this.cache.send(req, res, s, 'no-cache', this.security);
    return true;
  }

  stats() {
    return { hits: this.hits, passes: this.passes };
  }
}
