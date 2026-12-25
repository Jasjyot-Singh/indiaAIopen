import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';
import { randomUUID } from 'node:crypto';
import { WebSocketServer, WebSocket } from 'ws';
import type { Store } from '../infra/store.js';
import { verifyToken } from '../auth/auth.js';
import { roomTopic } from '../chat/rooms.js';

/**
 * The social socket (/ws/social?matchId=): lobby messages, typing indicators and the signalling
 * for voice/video calls. It is separate from /ws so the contract's ball stream is untouched and
 * social sockets never carry ball traffic.
 *
 * Every client authenticates with its JWT in the first message (never in the URL, which gets
 * logged). Lobby topics need membership, checked on the server; the stadium is open to any
 * signed-in fan watching the match. Calls are WebRTC peer-to-peer meshes, so the server only
 * relays offers, answers and ICE candidates between the call's members, addressed by a peer id
 * the server assigns: a signal reaches only its addressee, so no one else sees a peer's network
 * details. A mesh grows as n^2 streams, so a call is capped at CALL_MAX people.
 */

export const CALL_MAX = 6;
const MAX_PAYLOAD = 64 * 1024; // SDP offers with video can run to several KB
const TYPING_EVERY_MS = 1500;
const MSG_PER_10S = 200; // ICE candidates come in bursts
const HEARTBEAT_MS = 20_000;

export const stadiumKey = (matchId: string) => `stadium:${matchId}`;
const topicFor = (matchId: string, room: string) => (room === 'stadium' ? `social:${stadiumKey(matchId)}` : roomTopic(room));
const callTopic = (matchId: string, room: string) => `call:${room === 'stadium' ? stadiumKey(matchId) : room}`;

interface SClient {
  ws: WebSocket;
  matchId: string;
  peerId: string;
  user: { id: string; name: string } | null;
  rooms: Set<string>;
  call: string | null;
  lastTyping: Map<string, number>;
  window: { start: number; n: number };
  alive: boolean;
}

interface Topic {
  clients: Set<SClient>;
  unsubscribe: Promise<() => Promise<void>>;
}

export class SocialHub {
  private wss = new WebSocketServer({ noServer: true, maxPayload: MAX_PAYLOAD, perMessageDeflate: false });
  private topics = new Map<string, Topic>();
  /** Call members on this instance, per call topic (the cap is enforced per instance). */
  private calls = new Map<string, Map<string, { name: string; userId: string }>>();
  private clients = new Set<SClient>();
  private heartbeat?: NodeJS.Timeout;

  constructor(
    private store: Store,
    private secret: string,
    private canAccess: (userId: string, roomId: string, matchId: string) => Promise<boolean>,
    private matchExists: (matchId: string) => Promise<boolean>,
  ) {}

  get connectionCount() {
    return this.clients.size;
  }

  attach(server: Server) {
    server.on('upgrade', (req, socket, head) => void this.handleUpgrade(req, socket, head));
    this.heartbeat = setInterval(() => {
      for (const c of this.clients) {
        if (!c.alive) { c.ws.terminate(); continue; }
        c.alive = false;
        c.ws.ping();
      }
    }, HEARTBEAT_MS);
  }

  private async handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer) {
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (url.pathname !== '/ws/social') return;
    const matchId = url.searchParams.get('matchId') ?? '';
    if (!matchId) return reject(socket, 400, 'matchId is required');
    try {
      if (!(await this.matchExists(matchId))) return reject(socket, 404, 'Unknown match');
    } catch {
      return reject(socket, 503, 'Service Unavailable');
    }
    this.wss.handleUpgrade(req, socket, head, (ws) => this.onConnection(ws, matchId));
  }

  private onConnection(ws: WebSocket, matchId: string) {
    const c: SClient = { ws, matchId, peerId: randomUUID(), user: null, rooms: new Set(), call: null, lastTyping: new Map(), window: { start: Date.now(), n: 0 }, alive: true };
    this.clients.add(c);
    ws.on('pong', () => (c.alive = true));
    ws.on('message', (data) => {
      c.alive = true;
      const now = Date.now();
      if (now - c.window.start > 10_000) c.window = { start: now, n: 0 };
      if (++c.window.n > MSG_PER_10S) return; // flood: drop
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(String(data));
      } catch {
        return;
      }
      void this.onMessage(c, msg).catch(() => this.send(c, { type: 'error', code: 'server_error', message: 'Something went wrong' }));
    });
    const bye = () => void this.drop(c);
    ws.on('close', bye);
    ws.on('error', bye);
    this.send(c, { type: 'social_hello', peerId: c.peerId });
  }

  private async onMessage(c: SClient, msg: Record<string, unknown>) {
    const room = typeof msg.room === 'string' ? msg.room : '';
    switch (msg.type) {
      case 'auth': {
        const u = typeof msg.token === 'string' ? verifyToken(msg.token, this.secret) : null;
        if (!u) return this.send(c, { type: 'error', code: 'invalid_token', message: 'Sign in again' });
        c.user = { id: u.id, name: u.name };
        return this.send(c, { type: 'auth_ok', userId: u.id, peerId: c.peerId });
      }
      case 'join': {
        if (!(await this.allowed(c, room))) return;
        c.rooms.add(room);
        await this.subscribe(c, topicFor(c.matchId, room));
        return this.send(c, { type: 'joined', room, call: this.roster(callTopic(c.matchId, room)) });
      }
      case 'leave': {
        if (c.call === room) await this.leaveCall(c);
        c.rooms.delete(room);
        return this.unsubscribe(c, topicFor(c.matchId, room));
      }
      case 'typing': {
        if (!c.user || !c.rooms.has(room)) return;
        const last = c.lastTyping.get(room) ?? 0;
        if (Date.now() - last < TYPING_EVERY_MS) return;
        c.lastTyping.set(room, Date.now());
        return this.store.publish(topicFor(c.matchId, room), JSON.stringify({ type: 'typing', room, userId: c.user.id, name: c.user.name }));
      }
      case 'call_join': {
        if (!c.user || !c.rooms.has(room)) return this.send(c, { type: 'error', code: 'forbidden', message: 'Join the channel first' });
        if (c.call === room) return;
        if (c.call) await this.leaveCall(c);
        const t = callTopic(c.matchId, room);
        const members = this.calls.get(t) ?? new Map();
        if (members.size >= CALL_MAX) return this.send(c, { type: 'error', code: 'call_full', message: `This call is full (${CALL_MAX} people). Peer-to-peer calls stay small so everyone's video stays smooth.` });
        members.set(c.peerId, { name: c.user.name, userId: c.user.id });
        this.calls.set(t, members);
        c.call = room;
        await this.subscribe(c, t);
        this.send(c, { type: 'call_ok', room, peerId: c.peerId });
        await this.store.publish(t, JSON.stringify({ type: 'rtc', kind: 'join', room, from: c.peerId, userId: c.user.id, name: c.user.name }));
        return this.broadcastRoster(c.matchId, room);
      }
      case 'call_leave':
        return this.leaveCall(c);
      case 'signal': {
        if (!c.user || c.call !== room || typeof msg.to !== 'string') return;
        const kind = msg.kind === 'state' ? 'state' : 'signal';
        return this.store.publish(callTopic(c.matchId, room), JSON.stringify({ type: 'rtc', kind, room, from: c.peerId, to: msg.to, name: c.user.name, userId: c.user.id, data: msg.data ?? null }));
      }
      case 'ping':
        return this.send(c, { type: 'pong', ts: Date.now() });
    }
  }

  /** Stadium: any signed-in fan of this match. Lobby: members only. */
  private async allowed(c: SClient, room: string): Promise<boolean> {
    if (!c.user) {
      this.send(c, { type: 'error', code: 'unauthorized', message: 'Sign in to chat' });
      return false;
    }
    if (room === 'stadium') return true;
    if (!/^[A-Z0-9]{4,20}$/.test(room) || !(await this.canAccess(c.user.id, room, c.matchId))) {
      this.send(c, { type: 'error', code: 'forbidden', room, message: 'You are not in that lobby' });
      return false;
    }
    return true;
  }

  private roster(t: string) {
    return [...(this.calls.get(t) ?? new Map()).entries()].map(([peerId, v]) => ({ peerId, ...v }));
  }

  private async broadcastRoster(matchId: string, room: string) {
    // Everyone in the channel sees who is in its call (the "voice channel" list), not just callers.
    await this.store.publish(topicFor(matchId, room), JSON.stringify({ type: 'call_roster', room, members: this.roster(callTopic(matchId, room)) }));
  }

  private async leaveCall(c: SClient) {
    const room = c.call;
    if (!room) return;
    const t = callTopic(c.matchId, room);
    c.call = null;
    this.calls.get(t)?.delete(c.peerId);
    if (this.calls.get(t)?.size === 0) this.calls.delete(t);
    await this.store.publish(t, JSON.stringify({ type: 'rtc', kind: 'leave', room, from: c.peerId }));
    await this.unsubscribe(c, t);
    await this.broadcastRoster(c.matchId, room);
  }

  private async drop(c: SClient) {
    if (!this.clients.delete(c)) return;
    try {
      await this.leaveCall(c);
    } catch { /* best effort */ }
    for (const [t, topic] of this.topics) if (topic.clients.has(c)) await this.unsubscribe(c, t);
  }

  private async subscribe(c: SClient, t: string) {
    let topic = this.topics.get(t);
    if (!topic) {
      const fresh: Topic = { clients: new Set(), unsubscribe: Promise.resolve(async () => {}) };
      fresh.unsubscribe = this.store.subscribe(t, (raw) => this.dispatch(fresh, raw));
      this.topics.set(t, fresh);
      topic = fresh;
    }
    topic.clients.add(c);
    await topic.unsubscribe;
  }

  private async unsubscribe(c: SClient, t: string) {
    const topic = this.topics.get(t);
    if (!topic) return;
    topic.clients.delete(c);
    if (topic.clients.size === 0) {
      this.topics.delete(t);
      await (await topic.unsubscribe)();
    }
  }

  /** Signals go to their addressee only; join/leave to everyone else in the call. */
  private dispatch(topic: Topic, raw: string) {
    let to: string | null = null;
    let from: string | null = null;
    if (raw.startsWith('{"type":"rtc"')) {
      try {
        const m = JSON.parse(raw) as { to?: string; from?: string };
        to = m.to ?? null;
        from = m.from ?? null;
      } catch {
        return;
      }
    }
    for (const c of topic.clients) {
      if (to && c.peerId !== to) continue;
      if (from && c.peerId === from) continue;
      this.sendRaw(c, raw);
    }
  }

  private send(c: SClient, m: unknown) {
    this.sendRaw(c, JSON.stringify(m));
  }

  private sendRaw(c: SClient, raw: string) {
    if (c.ws.readyState === WebSocket.OPEN && c.ws.bufferedAmount < 2 * 1024 * 1024) c.ws.send(raw);
  }

  async close() {
    clearInterval(this.heartbeat);
    for (const c of this.clients) c.ws.terminate();
    for (const t of this.topics.values()) await (await t.unsubscribe)();
    this.topics.clear();
    this.wss.close();
  }
}

function reject(socket: Duplex, status: number, message: string) {
  socket.write(`HTTP/1.1 ${status} ${message}\r\nConnection: close\r\nContent-Type: text/plain\r\nContent-Length: ${Buffer.byteLength(message)}\r\n\r\n${message}`);
  socket.destroy();
}
