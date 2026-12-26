import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer, WebSocket } from 'ws';
import type { Db } from '../db/pool.js';
import type { Store } from '../infra/store.js';
import { getBallsSince, getLatestBall, getMatch, toBallMessage, type BallMessage, type BallRow } from '../matches/repo.js';
import { channelFor, presenceKey } from './channels.js';

const REPLAY_PAGE = 1000;
const HEARTBEAT_MS = 15_000;
const PRESENCE_MS = 5_000;
const MAX_BUFFERED_BYTES = 4 * 1024 * 1024; // slow consumer protection
const MAX_CLIENT_MESSAGE = 4 * 1024;
const DEFAULT_RECENT = 2000; // balls kept in memory per match for instant replay
const PRESENCE_SYNC_EVERY = 3; // sync presence with the store every 3rd tick (15 s): fewer Redis commands
const POLL_MS = 1000;
const QUIET_MS = 4500; // a ball comes at least every 3 s; this much silence means the stream is broken
const DEFAULT_MAX_CONNECTIONS = 9500; // per instance; past this a fan is told to retry (and Fly routes them elsewhere)

/** Serialised once per ball: a reconnect storm replays the same frames to thousands of fans. */
const frames = new WeakMap<BallMessage, string>();
const frameOf = (b: BallMessage) => {
  let f = frames.get(b);
  if (f === undefined) frames.set(b, (f = JSON.stringify(b)));
  return f;
};

interface Client {
  ws: WebSocket;
  matchId: string;
  alive: boolean;
  replaying: boolean;
  buffer: Array<{ seq: number | null; raw: string }>;
}

interface MatchRoom {
  clients: Set<Client>;
  unsubscribe: Promise<() => Promise<void>>;
  /** Contiguous run of the most recent balls (ascending seq), fed by the live stream. */
  recent: BallMessage[];
  /** Highest ball seq dispatched to sockets: balls arriving twice (Redis + poller) go out once. */
  lastSeq: number;
  lastBallAt: number;
  polling: boolean;
  /** lastSeq reflects the database (set by warm() or the first connection), so polling from it is safe. */
  synced: boolean;
  id: string;
  /** Balls held back while a gap is filled from Postgres, so fans always get seq order. */
  held: string[];
  filling: boolean;
}

/**
 * WebSocket fan-out hub.
 *
 * Each instance holds ONE store subscription per match and forwards every published
 * message, serialised once, to its local sockets. With Redis, a ball bowled on the
 * leader instance reaches fans connected to any instance.
 *
 * Reconnect without gaps (/ws?matchId=demo&since=N):
 *   1. register the client for live messages FIRST, buffering them;
 *   2. replay seq > N from Postgres, in order;
 *   3. flush the buffer, dropping balls with seq <= the last one replayed.
 * Subscribing before reading the DB closes the race where a ball is bowled between
 * the replay query and the subscription; the seq check removes the overlap.
 *
 * Fast path: each instance keeps the last ~2000 balls in memory (fed by the same live
 * stream, kept strictly contiguous). A reconnect whose gap is inside that window is
 * replayed from memory synchronously: no DB round trip, so a reconnect storm doesn't
 * hit Postgres and live balls are never held behind a slow replay. Older gaps, or an
 * instance that just started, fall back to Postgres.
 */
export class Hub {
  private wss = new WebSocketServer({ noServer: true, maxPayload: MAX_CLIENT_MESSAGE, perMessageDeflate: false });
  private rooms = new Map<string, MatchRoom>();
  private heartbeat?: NodeJS.Timeout;
  private presence?: NodeJS.Timeout;
  private poller?: NodeJS.Timeout;
  private presenceTick = 0;
  private presenceCount = new Map<string, number>();
  /** Balls delivered by the Postgres backstop poller (diagnostics). */
  polledBalls = 0;
  /** Upgrades refused because this instance was at its connection cap (diagnostics). */
  refused = 0;
  maxConnections = DEFAULT_MAX_CONNECTIONS;
  private knownMatches = new Set<string>();

  constructor(
    private db: Db,
    private store: Store,
    private instanceId: string,
    private log: (m: string) => void = (m) => console.log(`[ws] ${m}`),
    private recentMax = DEFAULT_RECENT,
  ) {}

  /** Subscribe to a match before any fan connects and preload its recent balls. */
  async warm(matchId: string) {
    const room = this.room(matchId);
    await room.unsubscribe;
    const { rows } = await this.db.query<BallRow>(
      'SELECT * FROM (SELECT * FROM balls WHERE match_id = $1 ORDER BY seq DESC LIMIT $2) t ORDER BY seq ASC',
      [matchId, this.recentMax],
    );
    // Merge with anything that arrived live while we were querying, then keep only
    // the newest contiguous run.
    const bySeq = new Map<number, BallMessage>();
    for (const r of rows) bySeq.set(r.seq, toBallMessage(r));
    for (const b of room.recent) bySeq.set(b.seq, b);
    const sorted = [...bySeq.values()].sort((a, b) => a.seq - b.seq);
    let start = sorted.length - 1;
    while (start > 0 && sorted[start - 1].seq === sorted[start].seq - 1) start--;
    room.recent = sorted.slice(Math.max(0, start), sorted.length).slice(-this.recentMax);
    room.lastSeq = Math.max(room.lastSeq, room.recent.at(-1)?.seq ?? 0);
    room.lastBallAt = Date.now();
    room.synced = true;
  }

  /** For tests/diagnostics. */
  recentRange(matchId: string): [number, number] | null {
    const r = this.rooms.get(matchId)?.recent;
    return r?.length ? [r[0].seq, r[r.length - 1].seq] : null;
  }

  attach(server: Server) {
    server.on('upgrade', (req, socket, head) => void this.handleUpgrade(req, socket, head));
    this.heartbeat = setInterval(() => this.beat(), HEARTBEAT_MS);
    this.presence = setInterval(() => void this.publishPresence(), PRESENCE_MS);
    this.poller = setInterval(() => void this.pollBackstop(), POLL_MS);
  }

  /**
   * Backstop for a broken live stream (Redis down, over quota, or a dropped subscription):
   * if no ball has arrived for QUIET_MS, read new balls from Postgres and dispatch them.
   * Dedupe by seq makes it safe to run alongside a healthy stream.
   */
  private async pollBackstop() {
    for (const [matchId, room] of this.rooms) {
      // While the store reports Redis as failing, poll every second; otherwise only after silence.
      const degraded = (this.store as { degraded?: boolean }).degraded === true;
      if (room.polling || room.filling || !room.synced || (!degraded && Date.now() - room.lastBallAt < QUIET_MS)) continue;
      room.polling = true;
      try {
        const balls = await getBallsSince(this.db, matchId, room.lastSeq, 200);
        for (const b of balls) {
          this.polledBalls++;
          this.dispatch(room, JSON.stringify(b));
        }
      } catch {
        /* DB unreachable too: nothing to do until it returns */
      } finally {
        room.polling = false;
      }
    }
  }

  get connectionCount() {
    let n = 0;
    for (const r of this.rooms.values()) n += r.clients.size;
    return n;
  }

  private async handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer) {
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (url.pathname === '/ws/social') return; // handled by SocialHub (ws/social.ts)
    if (url.pathname !== '/ws') return reject(socket, 404, 'Not Found');

    const matchId = url.searchParams.get('matchId') ?? '';
    const sinceRaw = url.searchParams.get('since');
    let since: number | null = null;
    if (sinceRaw !== null && sinceRaw !== '') {
      if (!/^\d+$/.test(sinceRaw)) return reject(socket, 400, 'since must be a non-negative integer');
      since = Number(sinceRaw);
    }
    if (!matchId) return reject(socket, 400, 'matchId is required');
    // Admission control: past the cap, refuse cheaply before the upgrade. The app reconnects with
    // jittered backoff, and behind Fly's proxy the retry lands on a machine with room.
    if (this.connectionCount >= this.maxConnections) {
      this.refused++;
      return reject(socket, 503, 'Service Unavailable', 2 + Math.floor(Math.random() * 4));
    }
    try {
      if (!(await this.matchExists(matchId))) return reject(socket, 404, 'Unknown match');
    } catch {
      return reject(socket, 503, 'Service Unavailable');
    }

    this.wss.handleUpgrade(req, socket, head, (ws) => void this.onConnection(ws, matchId, since));
  }

  private async matchExists(id: string) {
    if (this.knownMatches.has(id)) return true;
    const m = await getMatch(this.db, id);
    if (m) this.knownMatches.add(id);
    return !!m;
  }

  private room(matchId: string): MatchRoom {
    let room = this.rooms.get(matchId);
    if (!room) {
      const r: MatchRoom = { clients: new Set<Client>(), recent: [], lastSeq: 0, lastBallAt: Date.now(), polling: false, synced: false, id: matchId, held: [], filling: false, unsubscribe: Promise.resolve(async () => {}) };
      r.unsubscribe = this.store.subscribe(channelFor(matchId), (raw) => this.dispatch(r, raw));
      this.rooms.set(matchId, r);
      room = r;
    }
    return room;
  }

  /** One parse per message per instance; the raw string is what goes on every socket. */
  private dispatch(room: MatchRoom, raw: string) {
    let seq: number | null = null;
    if (raw.startsWith('{"type":"ball"')) {
      const ball = JSON.parse(raw) as BallMessage;
      seq = ball.seq;
      room.lastBallAt = Date.now();
      if (seq <= room.lastSeq) return; // already delivered (live stream and poller overlap)
      // A missing seq (e.g. published while the Redis subscriber was reconnecting: pub/sub keeps
      // nothing) is filled from Postgres before this ball goes out, so every fan sees seq order.
      if (room.filling || (room.synced && seq > room.lastSeq + 1)) {
        room.held.push(raw);
        if (!room.filling) void this.fillGap(room);
        return;
      }
      room.lastSeq = seq;
      frames.set(ball, raw); // the published string IS the frame: no re-serialisation on replay
      this.remember(room, ball);
    } else if (raw.startsWith('{"type":"commentary"')) {
      const m = JSON.parse(raw) as { seq: number; text: string; source: string };
      const first = room.recent[0]?.seq;
      const b = first === undefined ? undefined : room.recent[m.seq - first];
      if (b && b.seq === m.seq) {
        b.commentary = m.text;
        b.commentarySource = m.source;
        frames.delete(b); // re-serialise with the commentary next time it is replayed
      }
    }
    for (const c of room.clients) {
      if (c.replaying) c.buffer.push({ seq, raw });
      else this.send(c, raw);
    }
  }

  private async fillGap(room: MatchRoom) {
    room.filling = true;
    try {
      const target = Math.max(...room.held.map((r) => (JSON.parse(r) as BallMessage).seq));
      for (let cursor = room.lastSeq; cursor < target - 1; ) {
        const page = await getBallsSince(this.db, room.id, cursor, 500);
        if (!page.length) break;
        room.filling = false;
        for (const b of page) if (b.seq < target) this.dispatch(room, JSON.stringify(b));
        room.filling = true;
        cursor = page[page.length - 1].seq;
        if (page.length < 500) break;
      }
    } catch (err) {
      this.log(`gap fill failed: ${(err as Error).message}`);
    } finally {
      room.filling = false;
      const held = room.held.splice(0).sort((a, b) => (JSON.parse(a) as BallMessage).seq - (JSON.parse(b) as BallMessage).seq);
      // If the fill failed, deliver what we have rather than stall the stream.
      if (held.length && (JSON.parse(held[0]) as BallMessage).seq > room.lastSeq + 1) room.lastSeq = (JSON.parse(held[0]) as BallMessage).seq - 1;
      for (const raw of held) this.dispatch(room, raw);
    }
  }

  /** Keep `recent` strictly contiguous: a gap (e.g. a dropped Redis connection) resets it. */
  private remember(room: MatchRoom, ball: BallMessage) {
    const last = room.recent[room.recent.length - 1];
    if (last && ball.seq <= last.seq) return;
    if (last && ball.seq !== last.seq + 1) room.recent = [];
    room.recent.push(ball);
    if (room.recent.length > this.recentMax) room.recent.splice(0, room.recent.length - this.recentMax);
  }

  private send(c: Client, raw: string) {
    if (c.ws.readyState !== WebSocket.OPEN) return;
    if (c.ws.bufferedAmount > MAX_BUFFERED_BYTES) {
      this.log('terminating slow consumer');
      c.ws.terminate();
      return;
    }
    c.ws.send(raw);
  }

  private async onConnection(ws: WebSocket, matchId: string, since: number | null) {
    const client: Client = { ws, matchId, alive: true, replaying: true, buffer: [] };
    const room = this.room(matchId);
    await room.unsubscribe; // make sure the store subscription is live before we read the DB
    room.clients.add(client); // step 1: live messages now buffer for this client

    ws.on('pong', () => (client.alive = true));
    ws.on('message', (data) => {
      client.alive = true;
      try {
        const msg = JSON.parse(String(data));
        if (msg?.type === 'ping') this.send(client, JSON.stringify({ type: 'pong', ts: Date.now() }));
      } catch {
        /* ignore */
      }
    });
    ws.on('close', () => room.clients.delete(client));
    ws.on('error', () => room.clients.delete(client));

    try {
      const mem = room.recent;
      const memLast = mem[mem.length - 1];
      // Fast path: the whole gap is in memory. Everything below runs synchronously,
      // so no live ball can slip in between and the buffer stays empty.
      if (memLast && (since === null || mem[0].seq <= since + 1)) {
        this.send(client, JSON.stringify({
          type: 'hello', matchId, instanceId: this.instanceId, lastSeq: memLast.seq, replayFrom: since, score: memLast.score, serverTime: Date.now(),
        }));
        if (since !== null) {
          // Batch the replay into as few TCP writes as possible (cork until the end of this tick).
          const sock = (ws as unknown as { _socket?: { cork(): void; uncork(): void } })._socket;
          sock?.cork();
          process.nextTick(() => sock?.uncork());
          for (let i = Math.max(0, since + 1 - mem[0].seq); i < mem.length; i++) this.send(client, frameOf(mem[i]));
          this.send(client, JSON.stringify({ type: 'replay_complete', matchId, lastSeq: Math.max(since, memLast.seq), source: 'memory' }));
        }
        const lastSent = since === null ? Number.MAX_SAFE_INTEGER : Math.max(since, memLast.seq);
        for (const m of client.buffer) if (!(m.seq !== null && since !== null && m.seq <= lastSent)) this.send(client, m.raw);
        return;
      }

      // Slow path: Postgres (gap older than the memory window, or a fresh instance).
      const latest = await getLatestBall(this.db, matchId);
      if (!room.synced) {
        room.lastSeq = Math.max(room.lastSeq, latest?.seq ?? 0);
        room.synced = true;
      }
      this.send(client, JSON.stringify({
        type: 'hello', matchId, instanceId: this.instanceId, lastSeq: latest?.seq ?? 0, replayFrom: since, score: latest?.score ?? null, serverTime: Date.now(),
      }));

      let lastSent = since ?? Number.MAX_SAFE_INTEGER;
      if (since !== null) {
        let cursor = since;
        for (;;) {
          const page = await getBallsSince(this.db, matchId, cursor, REPLAY_PAGE);
          for (const b of page) this.send(client, JSON.stringify(b));
          if (page.length) cursor = page[page.length - 1].seq;
          if (page.length < REPLAY_PAGE || ws.readyState !== WebSocket.OPEN) break;
        }
        lastSent = cursor;
        this.send(client, JSON.stringify({ type: 'replay_complete', matchId, lastSeq: lastSent, source: 'db' }));
      }

      for (const m of client.buffer) {
        if (m.seq !== null && since !== null && m.seq <= lastSent) continue;
        this.send(client, m.raw);
      }
    } catch (err) {
      this.log(`replay failed: ${(err as Error).message}`);
      ws.close(1011, 'replay failed');
    } finally {
      client.buffer = [];
      client.replaying = false;
    }
  }

  private beat() {
    for (const room of this.rooms.values()) {
      for (const c of room.clients) {
        if (!c.alive) {
          c.ws.terminate();
          room.clients.delete(c);
          continue;
        }
        c.alive = false;
        c.ws.ping();
      }
    }
  }

  private async publishPresence() {
    this.presenceTick++;
    for (const [matchId, room] of this.rooms) {
      try {
        let count = this.presenceCount.get(matchId);
        if (count === undefined || this.presenceTick % PRESENCE_SYNC_EVERY === 0) {
          await this.store.setPresence(presenceKey(matchId), this.instanceId, room.clients.size, PRESENCE_MS * PRESENCE_SYNC_EVERY * 3);
          count = await this.store.getPresence(presenceKey(matchId));
          this.presenceCount.set(matchId, count);
        }
        const raw = JSON.stringify({ type: 'presence', matchId, count });
        for (const c of room.clients) if (!c.replaying) this.send(c, raw);
      } catch {
        /* presence is best-effort */
      }
    }
  }

  async close() {
    clearInterval(this.heartbeat);
    clearInterval(this.presence);
    clearInterval(this.poller);
    for (const room of this.rooms.values()) {
      // 1012 "service restart": the app reconnects (with jitter, and ?since= so nothing is missed).
      for (const c of room.clients) c.ws.close(1012, 'restarting');
      await (await room.unsubscribe)();
    }
    this.rooms.clear();
    this.wss.close();
  }
}

function reject(socket: Duplex, status: number, message: string, retryAfterS?: number) {
  const retry = retryAfterS ? `Retry-After: ${retryAfterS}\r\n` : '';
  socket.write(`HTTP/1.1 ${status} ${message}\r\nConnection: close\r\n${retry}Content-Type: text/plain\r\nContent-Length: ${Buffer.byteLength(message)}\r\n\r\n${message}`);
  socket.destroy();
}
