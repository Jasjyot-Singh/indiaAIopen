import { readFileSync, statSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { extname, join, normalize, sep } from 'node:path';
import { createHash } from 'node:crypto';
import { brotliCompressSync, constants, gzipSync } from 'node:zlib';
import type { RequestHandler } from 'express';
import { matchesEtag, pickEncoding } from './snapshot.js';

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.txt': 'text/plain; charset=utf-8',
  '.ico': 'image/x-icon',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
};
const COMPRESSIBLE = new Set(['.html', '.js', '.mjs', '.css', '.json', '.webmanifest', '.svg', '.txt', '.ico']);
const MAX_CACHED = 8 * 1024 * 1024; // bigger files stream from disk (express.static)
const RECHECK_MS = 2000; // how often a cached file is re-stat'ed (a rebuild on disk is picked up)

interface Entry {
  type: string;
  body: Buffer;
  br?: Buffer;
  gz?: Buffer;
  etag: string;
  mtime: number;
  cacheControl: string;
  checked: number;
}

/**
 * The PWA, served from memory. The app shell and its hashed assets are small and identical for every
 * fan, so each file is read and compressed once (brotli q11: paid once, sent to everyone) and every
 * later request is a memory write. Content-hash ETags turn a reload into a body-less 304. Hashed
 * assets are immutable for a year; index.html, sw.js and the manifest always revalidate, so a deploy
 * reaches everyone on their next open. This is the job a CDN edge does; with a CDN in front, the
 * same headers make all of it cacheable there unchanged.
 *
 * Works on raw node:http objects, so the in-process edge (infra/edge.ts) serves files without
 * entering Express at all. Video is left to express.static, which answers Range requests.
 */
export class StaticFiles {
  private files = new Map<string, Entry | null>();
  private root: string;

  constructor(root: string) {
    this.root = normalize(root + sep);
  }

  private load(path: string): Entry | null {
    const now = Date.now();
    const known = this.files.get(path);
    if (known !== undefined && (known === null ? now - (this.negativeAt.get(path) ?? 0) < RECHECK_MS : now - known.checked < RECHECK_MS)) return known;
    let st;
    try {
      st = statSync(path);
    } catch {
      return this.miss(path);
    }
    if (!st.isFile() || st.size > MAX_CACHED || /\.(mp4|webm|mov)$/i.test(path)) return this.miss(path);
    if (known && known.mtime === st.mtimeMs) {
      known.checked = now;
      return known;
    }
    const ext = extname(path).toLowerCase();
    const body = readFileSync(path);
    const entry: Entry = {
      type: TYPES[ext] ?? 'application/octet-stream',
      body,
      etag: `"${createHash('sha1').update(body).digest('base64url').slice(0, 22)}"`,
      mtime: st.mtimeMs,
      cacheControl: /[\\/]assets[\\/]/.test(path) ? 'public, max-age=31536000, immutable' : 'no-cache',
      checked: now,
    };
    if (COMPRESSIBLE.has(ext) && body.length > 512) {
      entry.br = brotliCompressSync(body, { params: { [constants.BROTLI_PARAM_QUALITY]: 11 } });
      entry.gz = gzipSync(body, { level: 9 });
    }
    this.files.set(path, entry);
    return entry;
  }

  private negativeAt = new Map<string, number>();
  private miss(path: string) {
    if (this.negativeAt.size > 10_000) this.negativeAt.clear(); // random URLs can't grow memory
    if (this.files.size > 10_000) this.files.clear();
    this.files.set(path, null);
    this.negativeAt.set(path, Date.now());
    return null;
  }

  /** The cached file for a URL path, or null (not a file, outside the root, video, too big). */
  lookup(urlPath: string): Entry | null {
    let rel: string;
    try {
      rel = decodeURIComponent(urlPath);
    } catch {
      return null;
    }
    if (rel.endsWith('/') || rel.includes('\0')) return null;
    const file = normalize(join(this.root, rel));
    if (!file.startsWith(this.root)) return null; // path traversal
    return this.load(file);
  }

  /**
   * Serve `urlPath` (or the SPA shell when `spa` and there is no such file). Returns false if there is
   * nothing to serve. `extra` = headers Express middleware would have set (the edge's security headers).
   */
  serve(req: IncomingMessage, res: ServerResponse, urlPath: string, spa = false, extra: Record<string, string> = {}): boolean {
    if (req.method !== 'GET' && req.method !== 'HEAD') return false;
    const e = this.lookup(urlPath) ?? (spa ? this.lookup('/index.html') : null);
    if (!e) return false;
    const headers: Record<string, string> = {
      ...extra,
      'content-type': e.type,
      'cache-control': e.cacheControl,
      etag: e.etag,
      vary: 'Accept-Encoding',
    };
    if (matchesEtag(req.headers['if-none-match'], e.etag)) {
      res.writeHead(304, headers).end();
      return true;
    }
    const enc = e.br ? pickEncoding(req.headers['accept-encoding']) : null;
    const body = enc === 'br' ? e.br! : enc === 'gzip' ? e.gz! : e.body;
    if (enc) headers['content-encoding'] = enc;
    headers['content-length'] = String(body.length);
    res.writeHead(200, headers);
    res.end(req.method === 'HEAD' ? undefined : body);
    return true;
  }

  /** Express middleware: files from memory, falling through when there is no such file. */
  middleware(): RequestHandler {
    return (req, res, next) => (this.serve(req, res, req.path) ? undefined : next());
  }

  /** Express handler for client-side routes: the SPA shell. */
  shell(): RequestHandler {
    return (req, res, next) => (this.serve(req, res, '/index.html') ? undefined : next());
  }
}
