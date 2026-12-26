/**
 * Stadium storm: thousands of fans opening, watching and reloading the app at the same moment.
 *
 * Each virtual fan does what the real app does on page open (see web/src/live.ts):
 *   GET /                                    the PWA shell
 *   GET /api/matches/demo, /chat, /leaderboard   in parallel
 *   WS  /ws?matchId=demo[&since=lastSeq]         live ball stream (gap-free replay on reconnect)
 * then watches the live stream. A "reload wave" makes EVERY fan drop its socket and do the whole
 * page open again in the same instant (a wicket, a goal-line moment, a deploy), reconnecting with
 * ?since= so we can check no fan missed, repeated or reordered a single ball.
 * An optional login storm signs up M accounts and then logs them all in at once.
 *
 *   npm run storm -- --url http://localhost:8080 --fans 2000 --hold 30 --waves 2 --workers 8
 *   npm run storm -- --url http://localhost:8080,http://localhost:8081 --fans 5000 --logins 1000 --workers 8
 *
 * --workers N splits the fans over N processes on one timeline, so the generator is not the
 * bottleneck. For 10,000+ fans use scripts/stadium-bench.sh (Linux containers, production size):
 * Windows/macOS loopback refuse bursts of connections long before the server does. Locally,
 * sockets are spread over 127.0.0.x source addresses (--spread). Exit code 1 if any check fails.
 */
import http from 'node:http';
import https from 'node:https';
import WebSocket from 'ws';

const args: Record<string, string> = Object.fromEntries(
  process.argv.slice(2).reduce<string[][]>((acc, a, i, arr) => (a.startsWith('--') ? [...acc, [a.slice(2), arr[i + 1] ?? '']] : acc), []),
);
const URLS = (args.url ?? 'http://localhost:8080').split(',').map((u) => u.trim().replace(/\/$/, ''));
const FANS = Number(args.fans ?? 1000);
const RAMP_MS = Number(args.ramp ?? 0); // 0 = everyone at once
const HOLD_S = Number(args.hold ?? 30);
const WAVES = Number(args.waves ?? 1);
const LOGINS = Number(args.logins ?? 0);
const MATCH = args.match ?? 'demo';
const SPREAD = Number(args.spread ?? (URLS.every((u) => /localhost|127\.0\.0\.1/.test(u)) ? 60 : 0));
const LABEL = args.label ?? '';
// The generator itself must not be the bottleneck: --workers N splits the fans over N processes
// that follow one absolute timeline (--start-at), and the coordinator merges their raw samples.
const WORKERS = Math.max(1, Number(args.workers ?? 1));
const WORKER_ID = Number(args['worker-id'] ?? 0);
const IS_WORKER = args['worker-id'] !== undefined;
const local = SPREAD > 0;
// Behind Fly's proxy every fan arrives with their own client IP in X-Forwarded-For (the server trusts
// one proxy hop). Simulate that so per-IP abuse limits see a crowd, not one machine; --one-ip to disable.
const ONE_IP = args['one-ip'] !== undefined;
const fanIp = (i: number) => `10.${(i >> 16) & 255}.${(i >> 8) & 255}.${i & 255}`;
const ipHeader = (i: number): Record<string, string> => (ONE_IP ? {} : { 'x-forwarded-for': fanIp(i) });

// ---------- HTTP with per-source-address keep-alive agents
const agents = new Map<string, http.Agent>();
function agentFor(i: number, secure: boolean) {
  const addr = local ? `127.0.0.${2 + (i % SPREAD)}` : '';
  const key = `${secure}:${addr}`;
  let a = agents.get(key);
  if (!a) {
    const opts = { keepAlive: true, maxSockets: 256, ...(addr ? { localAddress: addr } : {}) };
    a = secure ? new https.Agent(opts) : new http.Agent(opts);
    agents.set(key, a);
  }
  return a;
}
const target = (u: string) => (local ? u.replace('localhost', '127.0.0.1') : u);

interface Res { status: number; bytes: number; ms: number; encoding?: string; etag?: string }
function get(i: number, base: string, path: string, headers: Record<string, string> = {}, method = 'GET', body?: string): Promise<Res> {
  const url = new URL(target(base) + path);
  const secure = url.protocol === 'https:';
  const t0 = performance.now();
  return new Promise((resolve) => {
    const req = (secure ? https : http).request(
      url,
      { method, agent: agentFor(i, secure), headers: { 'accept-encoding': 'br, gzip', ...ipHeader(i), ...(body ? { 'content-type': 'application/json' } : {}), ...headers }, timeout: 30_000 },
      (res) => {
        let bytes = 0;
        res.on('data', (c: Buffer) => (bytes += c.length));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, bytes, ms: performance.now() - t0, encoding: res.headers['content-encoding'] as string | undefined, etag: res.headers.etag }));
        res.on('error', () => resolve({ status: 0, bytes, ms: performance.now() - t0 }));
      },
    );
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', () => resolve({ status: 0, bytes: 0, ms: performance.now() - t0 }));
    req.end(body);
  });
}
function getJson<T>(base: string, path: string, method = 'GET', body?: unknown, i = 0): Promise<{ status: number; json: T | null }> {
  const url = new URL(target(base) + path);
  const secure = url.protocol === 'https:';
  return new Promise((resolve) => {
    const req = (secure ? https : http).request(url, { method, agent: agentFor(i, secure), headers: { 'content-type': 'application/json', ...ipHeader(i) }, timeout: 30_000 }, (res) => {
      let s = '';
      res.setEncoding('utf8');
      res.on('data', (c) => (s += c));
      res.on('end', () => {
        try { resolve({ status: res.statusCode ?? 0, json: JSON.parse(s) as T }); } catch { resolve({ status: res.statusCode ?? 0, json: null }); }
      });
    });
    req.on('error', () => resolve({ status: 0, json: null }));
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

// ---------- metrics
const stats = new Map<string, { ms: number[]; codes: Map<number, number>; bytes: number; compressed: number }>();
function record(name: string, r: Res) {
  let s = stats.get(name);
  if (!s) stats.set(name, (s = { ms: [], codes: new Map(), bytes: 0, compressed: 0 }));
  s.ms.push(r.ms);
  s.codes.set(r.status, (s.codes.get(r.status) ?? 0) + 1);
  s.bytes += r.bytes;
  if (r.encoding) s.compressed++;
}
const pct = (sorted: number[], p: number) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))] : NaN);
const r0 = (n: number) => Math.round(n);

// ---------- fans
interface Fan {
  i: number;
  base: string;
  ws?: WebSocket;
  lastSeq: number;
  seen: Set<number>;
  dups: number;
  outOfOrder: number;
  live: number[]; // fan-out latency of live balls
  etags: Map<string, string>;
  connectMs: number[];
  wsFail: number;
  gapChecks: Array<[number, number]>; // [from, to] ranges this fan must have fully seen
}

function openSocket(f: Fan, since: number | null): Promise<void> {
  return new Promise((resolve) => {
    const t0 = performance.now();
    const url = `${target(f.base).replace(/^http/, 'ws')}/ws?matchId=${MATCH}${since !== null ? `&since=${since}` : ''}`;
    const ws = new WebSocket(url, { ...(local ? { localAddress: `127.0.0.${2 + (f.i % SPREAD)}` } : {}), handshakeTimeout: 30_000, perMessageDeflate: false });
    f.ws = ws;
    let replaying = since !== null;
    let done = false;
    const finish = (ok: boolean) => {
      if (done) return;
      done = true;
      if (ok) f.connectMs.push(performance.now() - t0);
      else f.wsFail++;
      resolve();
    };
    ws.on('message', (data) => {
      const s = String(data);
      if (s.startsWith('{"type":"ball"')) {
        const b = JSON.parse(s) as { seq: number; ts: number };
        if (f.seen.has(b.seq)) f.dups++;
        else if (b.seq <= f.lastSeq) f.outOfOrder++;
        f.seen.add(b.seq);
        if (b.seq > f.lastSeq) f.lastSeq = b.seq;
        if (!replaying) f.live.push(Date.now() - b.ts);
      } else if (s.startsWith('{"type":"hello"')) {
        const h = JSON.parse(s) as { lastSeq: number };
        if (since === null) {
          if (f.lastSeq === 0) f.lastSeq = h.lastSeq; // a fresh fan starts at the current ball
          finish(true);
        }
      } else if (s.startsWith('{"type":"replay_complete"')) {
        replaying = false;
        finish(true);
      }
    });
    ws.on('error', () => finish(false));
    ws.on('unexpected-response', (_q, res) => {
      record('ws upgrade', { status: res.statusCode ?? 0, bytes: 0, ms: performance.now() - t0 });
      finish(false);
    });
    ws.on('close', () => finish(false));
  });
}

/** One page open, as the browser does it: shell, then the three snapshot calls and the socket in parallel. */
async function pageOpen(f: Fan, since: number | null) {
  const cond = (k: string): Record<string, string> => (f.etags.get(k) ? { 'if-none-match': f.etags.get(k)! } : {});
  // A reload revalidates with the ETag it got last time, as the browser does (304 = nothing to send).
  const keep = (k: string, r: Res) => (r.status === 200 && r.etag ? f.etags.set(k, r.etag) : undefined);
  const shell = await get(f.i, f.base, '/', cond('/'));
  keep('/', shell);
  record('GET / (app shell)', shell);
  const calls: Array<[string, string]> = [
    ['GET /api/matches/:id', `/api/matches/${MATCH}`],
    ['GET /api/matches/:id/chat', `/api/matches/${MATCH}/chat`],
    ['GET /api/matches/:id/leaderboard', `/api/matches/${MATCH}/leaderboard`],
  ];
  await Promise.all([
    ...calls.map(async ([name, path]) => {
      const r = await get(f.i, f.base, path, cond(path));
      keep(path, r);
      record(name, r);
    }),
    openSocket(f, since),
  ]);
}

/** Like the app (web/src/api.ts): a 503 "overloaded" is retried after the server's jittered Retry-After. */
async function withRetry(name: string, i: number, path: string, body: unknown) {
  const t0 = performance.now();
  for (let attempt = 0; attempt < 12; attempt++) {
    const t = performance.now();
    const r = await getJson<{ retryAfterMs?: number }>(URLS[i % URLS.length], path, 'POST', body, i);
    record(`${name} (each attempt)`, { status: r.status, bytes: 0, ms: performance.now() - t });
    if (r.status !== 503) {
      record(`${name} (fan's view, incl. retries)`, { status: r.status, bytes: 0, ms: performance.now() - t0 });
      return;
    }
    await new Promise((res) => setTimeout(res, Math.min(r.json?.retryAfterMs ?? 2000, 10_000)));
  }
  record(`${name} (fan's view, incl. retries)`, { status: 503, bytes: 0, ms: performance.now() - t0 });
}

async function loginStorm() {
  const stamp = Date.now().toString(36);
  const mine = Array.from({ length: LOGINS }, (_, i) => i).filter((i) => i % WORKERS === WORKER_ID);
  const creds = mine.map((i) => ({ email: `storm-${stamp}-${i}@load.test`, password: `pw-${stamp}-${i}-x`, name: `Storm ${i}` }));
  console.log(`login storm: ${LOGINS} new fans sign up at once`);
  let t0 = performance.now();
  await Promise.all(creds.map((c, k) => withRetry('POST /api/auth/signup', 100_000 + mine[k], '/api/auth/signup', c)));
  console.log(`  every signup answered in ${r0(performance.now() - t0)} ms`);
  console.log(`login storm: the same ${LOGINS} fans log in at once`);
  t0 = performance.now();
  await Promise.all(creds.map((c, k) => withRetry('POST /api/auth/login', 100_000 + mine[k], '/api/auth/login', { email: c.email, password: c.password })));
  console.log(`  every login answered in ${r0(performance.now() - t0)} ms`);
}

async function serverStats(): Promise<Array<Record<string, unknown>>> {
  return Promise.all(URLS.map(async (u) => (await getJson<Record<string, unknown>>(u, '/api/health/details')).json ?? {}));
}

interface Raw {
  endpoints: Record<string, { ms: number[]; codes: Record<string, number>; bytes: number; compressed: number }>;
  live: number[];
  connect: number[];
  wsFails: number;
  missed: number;
  dups: number;
  ooo: number;
  checked: number;
  log: string[];
}

const at = (t: number) => new Promise((r) => setTimeout(r, Math.max(0, t - Date.now())));

/** One process's share of the fans, on the shared timeline. */
async function runFans(startAt: number): Promise<Raw> {
  const log: string[] = [];
  const ids = Array.from({ length: FANS }, (_, i) => i).filter((i) => i % WORKERS === WORKER_ID);
  const fans: Fan[] = ids.map((i) => ({
    i, base: URLS[i % URLS.length], lastSeq: 0, seen: new Set(), dups: 0, outOfOrder: 0, live: [], etags: new Map(), connectMs: [], wsFail: 0, gapChecks: [],
  }));
  const holdPer = (HOLD_S * 1000) / (WAVES + 1);
  await at(startAt);
  let t0 = performance.now();
  await Promise.all(fans.map(async (f) => {
    if (RAMP_MS) await new Promise((r) => setTimeout(r, (f.i / FANS) * RAMP_MS));
    await pageOpen(f, null);
  }));
  const openSeq = new Map(fans.map((f) => [f.i, f.lastSeq]));
  log.push(`phase 1: ${fans.length} page opens in ${r0(performance.now() - t0)} ms`);
  for (let w = 1; w <= WAVES; w++) {
    await at(startAt + w * holdPer);
    // Reload wave: every fan drops its socket and reloads the page in the same instant.
    for (const f of fans) f.ws?.terminate();
    t0 = performance.now();
    await Promise.all(fans.map((f) => pageOpen(f, f.lastSeq)));
    log.push(`reload wave ${w}: ${fans.length} fans reloaded in ${r0(performance.now() - t0)} ms`);
  }
  if (LOGINS) {
    await at(startAt + (WAVES + 0.3) * holdPer);
    await loginStorm();
  }
  await at(startAt + HOLD_S * 1000);
  for (const f of fans) f.ws?.close();

  // Integrity: each fan must hold every seq from the ball it joined at to its last, exactly once.
  const raw: Raw = { endpoints: {}, live: [], connect: [], wsFails: 0, missed: 0, dups: 0, ooo: 0, checked: 0, log };
  for (const f of fans) {
    raw.dups += f.dups;
    raw.ooo += f.outOfOrder;
    raw.wsFails += f.wsFail;
    for (const l of f.live) raw.live.push(l);
    for (const c of f.connectMs) raw.connect.push(c);
    for (let s = (openSeq.get(f.i) ?? 0) + 1; s <= f.lastSeq; s++) {
      raw.checked++;
      if (!f.seen.has(s)) raw.missed++;
    }
  }
  for (const [name, st] of stats) raw.endpoints[name] = { ms: st.ms, codes: Object.fromEntries(st.codes), bytes: st.bytes, compressed: st.compressed };
  return raw;
}

async function main() {
  const { writeFileSync, readFileSync, mkdtempSync } = await import('node:fs');
  if (IS_WORKER) {
    const raw = await runFans(Number(args['start-at']));
    writeFileSync(args.raw, JSON.stringify(raw));
    process.exit(0);
  }
  console.log(`storm${LABEL ? ` [${LABEL}]` : ''}: ${FANS} fans -> ${URLS.join(', ')} | ${WORKERS} generator process(es) | hold ${HOLD_S}s | reload waves ${WAVES} | logins ${LOGINS}`);
  let raws: Raw[];
  if (WORKERS === 1) {
    raws = [await runFans(Date.now())];
  } else {
    const { fork } = await import('node:child_process');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const dir = mkdtempSync(join(tmpdir(), 'storm-'));
    const startAt = Date.now() + 4000 + WORKERS * 250;
    const passthrough = process.argv.slice(2);
    raws = await Promise.all(Array.from({ length: WORKERS }, (_, k) => new Promise<Raw>((resolve, reject) => {
      const file = join(dir, `w${k}.json`);
      const child = fork(process.argv[1], [...passthrough, '--worker-id', String(k), '--start-at', String(startAt), '--raw', file], { execArgv: process.execArgv, stdio: 'inherit' });
      child.on('exit', (code) => (code === 0 ? resolve(JSON.parse(readFileSync(file, 'utf8')) as Raw) : reject(new Error(`worker ${k} exited ${code}`))));
    })));
  }
  const after = await serverStats();
  for (let k = 0; k < raws.length; k++) for (const l of raws[k].log) console.log(`  [gen ${k}] ${l}`);

  const sum = (f: (r: Raw) => number) => raws.reduce((n, r) => n + f(r), 0);
  const live = raws.flatMap((r) => r.live).sort((a, b) => a - b);
  const connect = raws.flatMap((r) => r.connect).sort((a, b) => a - b);
  const names = [...new Set(raws.flatMap((r) => Object.keys(r.endpoints)))];
  const endpoints = names.map((name) => {
    const parts = raws.map((r) => r.endpoints[name]).filter(Boolean);
    const ms = parts.flatMap((p) => p.ms).sort((a, b) => a - b);
    const codes: Record<string, number> = {};
    for (const p of parts) for (const [c, n] of Object.entries(p.codes)) codes[c] = (codes[c] ?? 0) + n;
    const ok = Object.entries(codes).filter(([c]) => +c >= 200 && +c < 400).reduce((n, [, v]) => n + v, 0);
    const bytes = parts.reduce((n, p) => n + p.bytes, 0);
    const compressed = parts.reduce((n, p) => n + p.compressed, 0);
    return {
      endpoint: name, requests: ms.length, okPct: +((ok / ms.length) * 100).toFixed(2),
      p50: r0(pct(ms, 50)), p95: r0(pct(ms, 95)), p99: r0(pct(ms, 99)), max: r0(ms.at(-1) ?? 0),
      codes, avgKB: +((bytes / ms.length) / 1024).toFixed(2), compressedPct: r0((compressed / ms.length) * 100),
    };
  });
  const wsFails = sum((r) => r.wsFails);
  const missed = sum((r) => r.missed);
  const dups = sum((r) => r.dups);
  const ooo = sum((r) => r.ooo);

  const report = {
    label: LABEL, fans: FANS, waves: WAVES, logins: LOGINS, generators: WORKERS,
    pageOpens: FANS * (WAVES + 1),
    socket: { opens: connect.length, failed: wsFails, readyMs: { p50: r0(pct(connect, 50)), p95: r0(pct(connect, 95)), p99: r0(pct(connect, 99)), max: r0(connect.at(-1) ?? 0) } },
    liveFanout: { deliveries: live.length, p50: r0(pct(live, 50)), p95: r0(pct(live, 95)), p99: r0(pct(live, 99)), max: r0(live.at(-1) ?? 0), within1sPct: live.length ? +((live.filter((l) => l <= 1000).length / live.length) * 100).toFixed(3) : null },
    integrity: { ballsChecked: sum((r) => r.checked), missed, duplicates: dups, outOfOrder: ooo },
    endpoints,
    server: after.map((s) => ({ instance: s.instanceId, connections: s.connections, wsRefused: s.wsRefused, load: s.load })),
  };
  console.log(JSON.stringify(report, null, 2));
  if (args.out) writeFileSync(args.out, JSON.stringify(report, null, 2));

  // Individual auth attempts may be shed (503 + Retry-After, by design); every fan's eventual outcome,
  // and everything on the live-score path (shell, snapshots, socket), must succeed.
  const critical = endpoints.filter((e) => !e.endpoint.includes('(each attempt)'));
  const pass = wsFails === 0 && missed === 0 && dups === 0 && ooo === 0 && critical.every((e) => e.okPct === 100) && (live.length === 0 || pct(live, 99) <= 1000);
  console.log(pass ? 'PASS' : 'FAIL');
  process.exit(pass ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
