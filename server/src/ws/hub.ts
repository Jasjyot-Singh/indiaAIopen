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
  }

  get connectionCount() {
    let n = 0;
    for (const r of this.rooms.values()) n += r.clients.size;
    return n;
  }

  private async handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer) {
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (url.pathname !== '/ws') return reject(socket, 404, 'Not Found');

    const matchId = url.searchParams.get('matchId') ?? '';
    const sinceRaw = url.searchParams.get('since');
    let since: number | null = null;
    if (sinceRaw !== null && sinceRaw !== '') {
      if (!/^\d+$/.test(sinceRaw)) return reject(socket, 400, 'since must be a non-negative integer');
      since = Number(sinceRaw);
    }
    if (!matchId) return reject(socket, 400, 'matchId is required');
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
      const r: MatchRoom = { clients: new Set<Client>(), recent: [], unsubscribe: Promise.resolve(async () => {}) };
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
      this.remember(room, ball);
    } else if (raw.startsWith('{"type":"commentary"')) {
      const m = JSON.parse(raw) as { seq: number; text: string; source: string };
      const first = room.recent[0]?.seq;
      const b = first === undefined ? undefined : room.recent[m.seq - first];
      if (b && b.seq === m.seq) {
        b.commentary = m.text;
        b.commentarySource = m.source;
      }
    }
    for (const c of room.clients) {
      if (c.replaying) c.buffer.push({ seq, raw });
      else this.send(c, raw);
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
          for (let i = Math.max(0, since + 1 - mem[0].seq); i < mem.length; i++) this.send(client, JSON.stringify(mem[i]));
          this.send(client, JSON.stringify({ type: 'replay_complete', matchId, lastSeq: Math.max(since, memLast.seq), source: 'memory' }));
        }
        const lastSent = since === null ? Number.MAX_SAFE_INTEGER : Math.max(since, memLast.seq);
        for (const m of client.buffer) if (!(m.seq !== null && since !== null && m.seq <= lastSent)) this.send(client, m.raw);
        return;
      }

      // Slow path: Postgres (gap older than the memory window, or a fresh instance).
      const latest = await getLatestBall(this.db, matchId);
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
    for (const [matchId, room] of this.rooms) {
      try {
        await this.store.setPresence(presenceKey(matchId), this.instanceId, room.clients.size, PRESENCE_MS * 3);
        const count = await this.store.getPresence(presenceKey(matchId));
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
    for (const room of this.rooms.values()) {
      for (const c of room.clients) c.ws.terminate();
      await (await room.unsubscribe)();
    }
    this.rooms.clear();
    this.wss.close();
  }
}

function reject(socket: Duplex, status: number, message: string) {
  socket.write(`HTTP/1.1 ${status} ${message}\r\nConnection: close\r\nContent-Type: text/plain\r\nContent-Length: ${Buffer.byteLength(message)}\r\n\r\n${message}`);
  socket.destroy();
}
