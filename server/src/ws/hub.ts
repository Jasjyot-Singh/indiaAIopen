import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer, WebSocket } from 'ws';
import type { Db } from '../db/pool.js';
import type { Store } from '../infra/store.js';
import { getBallsSince, getLatestBall, getMatch } from '../matches/repo.js';
import { channelFor, presenceKey } from './channels.js';

const REPLAY_PAGE = 1000;
const HEARTBEAT_MS = 15_000;
const PRESENCE_MS = 5_000;
const MAX_BUFFERED_BYTES = 4 * 1024 * 1024; // slow consumer protection
const MAX_CLIENT_MESSAGE = 4 * 1024;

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
  ) {}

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
      const clients = new Set<Client>();
      room = { clients, unsubscribe: this.store.subscribe(channelFor(matchId), (raw) => this.dispatch(clients, raw)) };
      this.rooms.set(matchId, room);
    }
    return room;
  }

  /** One parse per message per instance; the raw string is what goes on every socket. */
  private dispatch(clients: Set<Client>, raw: string) {
    let seq: number | null = null;
    if (raw.startsWith('{"type":"ball"')) {
      const m = /"seq":(\d+)/.exec(raw);
      seq = m ? Number(m[1]) : null;
    }
    for (const c of clients) {
      if (c.replaying) c.buffer.push({ seq, raw });
      else this.send(c, raw);
    }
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
      const latest = await getLatestBall(this.db, matchId);
      this.send(client, JSON.stringify({
        type: 'hello', matchId, instanceId: this.instanceId, lastSeq: latest?.seq ?? 0, replayFrom: since, score: latest?.score ?? null, serverTime: Date.now(),
      }));

      // step 2: replay everything after `since`, in pages, in order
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
        this.send(client, JSON.stringify({ type: 'replay_complete', matchId, lastSeq: lastSent }));
      }

      // step 3: flush what arrived meanwhile, skipping balls already replayed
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
