/**
 * Realtime load test: N WebSocket clients on the live match, measuring
 * fan-out latency per ball and checking every client sees every ball in order.
 * Optionally drops some clients mid-run and reconnects them with ?since=<lastSeq>
 * to verify gap-free replay.
 *
 *   npm run load-test -- --url https://your-api.fly.dev --clients 50 --duration 30 --reconnect 10
 *   npm run load-test -- --url http://localhost:8080,http://localhost:8081 --clients 200   (spread over 2 instances)
 *
 * Exit code 1 if any client misses a ball, sees a duplicate, or p99 latency > 1000 ms.
 */
import WebSocket from 'ws';

const args = Object.fromEntries(
  process.argv.slice(2).reduce<string[][]>((acc, a, i, arr) => (a.startsWith('--') ? [...acc, [a.slice(2), arr[i + 1] ?? '']] : acc), []),
);
const URLS = (args.url ?? 'http://localhost:8080').split(',').map((u) => u.trim().replace(/\/$/, ''));
const CLIENTS = Number(args.clients ?? 50);
const DURATION_S = Number(args.duration ?? 20);
const MATCH = args.match ?? 'demo';
const RECONNECT = Number(args.reconnect ?? 0);
const OFFLINE_MS = Number(args['offline-ms'] ?? 5000);

interface ClientStats {
  id: number;
  url: string;
  seqs: number[];
  latencies: number[];
  clockOffset: number; // serverTime - localTime, estimated at hello
  reconnected: boolean;
  errors: string[];
  ws?: WebSocket;
}

const wsUrl = (base: string, since?: number) => `${base.replace(/^http/, 'ws')}/ws?matchId=${MATCH}${since !== undefined ? `&since=${since}` : ''}`;

function connect(c: ClientStats, since?: number): Promise<void> {
  return new Promise((resolve) => {
    const ws = new WebSocket(wsUrl(c.url, since));
    c.ws = ws;
    let resolved = false;
    let replaying = since !== undefined; // balls before replay_complete are catch-up, not live
    const done = () => {
      if (!resolved) {
        resolved = true;
        resolve();
      }
    };
    ws.on('message', (data) => {
      const now = Date.now();
      const m = JSON.parse(String(data));
      if (m.type === 'hello') {
        c.clockOffset = m.serverTime - now;
        if (since === undefined) done();
      } else if (m.type === 'replay_complete') {
        replaying = false;
        done();
      } else if (m.type === 'ball') {
        c.seqs.push(m.seq);
        // replayed balls are old by design; only live ones count toward fan-out latency
        if (!replaying) c.latencies.push(now + c.clockOffset - m.ts);
      }
    });
    ws.on('error', (e) => {
      c.errors.push(e.message);
      done();
    });
    ws.on('unexpected-response', (_q, res) => {
      c.errors.push(`HTTP ${res.statusCode}`);
      done();
    });
  });
}

const pct = (sorted: number[], p: number) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))] : NaN);

async function main() {
  console.log(`load test: ${CLIENTS} clients -> ${URLS.join(', ')} | match=${MATCH} | ${DURATION_S}s | reconnect=${RECONNECT}`);
  const clients: ClientStats[] = Array.from({ length: CLIENTS }, (_, i) => ({ id: i, url: URLS[i % URLS.length], seqs: [], latencies: [], clockOffset: 0, reconnected: false, errors: [] }));

  const t0 = Date.now();
  await Promise.all(clients.map((c) => connect(c)));
  console.log(`connected ${clients.filter((c) => !c.errors.length).length}/${CLIENTS} in ${Date.now() - t0} ms`);

  if (RECONNECT > 0) {
    setTimeout(async () => {
      const victims = clients.slice(0, RECONNECT);
      const lastSeqs = victims.map((v) => v.seqs.at(-1) ?? 0);
      victims.forEach((v) => v.ws?.terminate());
      console.log(`dropped ${victims.length} clients for ${OFFLINE_MS} ms`);
      await new Promise((r) => setTimeout(r, OFFLINE_MS));
      await Promise.all(victims.map((v, i) => ((v.reconnected = true), connect(v, lastSeqs[i]))));
      console.log(`reconnected ${victims.length} clients with ?since=`);
    }, (DURATION_S * 1000) / 3);
  }

  await new Promise((r) => setTimeout(r, DURATION_S * 1000));
  clients.forEach((c) => c.ws?.close());

  // ---- analysis
  // The window every client should have fully seen: from the latest first-seq to the earliest last-seq.
  const healthy = clients.filter((c) => c.seqs.length);
  const from = Math.max(...healthy.map((c) => c.seqs[0]));
  const to = Math.min(...healthy.map((c) => c.seqs.at(-1)!));
  let gaps = 0;
  let dups = 0;
  let outOfOrder = 0;
  for (const c of healthy) {
    const inWindow = c.seqs.filter((s) => s >= from && s <= to);
    const set = new Set(inWindow);
    dups += inWindow.length - set.size;
    for (let s = from; s <= to; s++) if (!set.has(s)) gaps++;
    for (let i = 1; i < c.seqs.length; i++) if (c.seqs[i] <= c.seqs[i - 1]) outOfOrder++;
  }
  const lat = healthy.flatMap((c) => c.latencies).sort((a, b) => a - b);
  const within1s = lat.filter((l) => l <= 1000).length;
  const errors = clients.flatMap((c) => c.errors);

  const report = {
    clients: CLIENTS,
    connected: healthy.length,
    ballsInCommonWindow: to - from + 1,
    deliveriesMeasured: lat.length,
    latencyMs: { p50: pct(lat, 50), p95: pct(lat, 95), p99: pct(lat, 99), max: lat.at(-1) },
    within1s: lat.length ? `${((within1s / lat.length) * 100).toFixed(2)}%` : 'n/a',
    missedBalls: gaps,
    duplicates: dups,
    outOfOrder,
    reconnectedClients: clients.filter((c) => c.reconnected).length,
    errors: errors.length ? [...new Set(errors)] : [],
  };
  console.log(JSON.stringify(report, null, 2));

  const pass = healthy.length === CLIENTS && gaps === 0 && dups === 0 && outOfOrder === 0 && pct(lat, 99) <= 1000 && report.ballsInCommonWindow > 0;
  console.log(pass ? 'PASS' : 'FAIL');
  process.exit(pass ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
