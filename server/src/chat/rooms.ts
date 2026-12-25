import { randomBytes } from 'node:crypto';
import type { Db } from '../db/pool.js';
import type { Store } from '../infra/store.js';
import type { Llm } from '../ai/llm.js';
import { HttpError } from '../http/errors.js';
import { moderate } from './moderation.js';
import { CHAT_LIMIT, CHAT_MAX_LEN, CHAT_WINDOW_MS, type ChatMessage } from './service.js';

/**
 * Lobbies: fan-made chat rooms beside the match-wide stadium chat.
 *
 * - public lobbies are listed for everyone watching the match and joined by id;
 * - invite-only lobbies are never listed and are joined only with their invite code
 *   (a separate random secret, so knowing a lobby's id is not enough to get in).
 * Messages, typing and call signalling of a lobby reach its members only: every read and
 * every realtime subscription checks membership on the server.
 */

export type Visibility = 'public' | 'invite';
export const ROOM_NAME_MAX = 40;
export const ROOMS_PER_USER = 5;
export const ROOM_MEMBERS_MAX = 50;

export interface Room {
  id: string;
  matchId: string;
  name: string;
  visibility: Visibility;
  memberCount: number;
  isOwner: boolean;
  isMember: boolean;
  /** Only shown to members (it is the key to an invite-only lobby). */
  inviteCode?: string;
  createdAt: string;
}

export const roomTopic = (id: string) => `room:${id}`;
const code = (bytes: number) => randomBytes(bytes).toString('base64url').replace(/[-_]/g, '').slice(0, Math.ceil(bytes * 1.3)).toUpperCase();

interface RoomRow { id: string; match_id: string; name: string; visibility: Visibility; invite_code: string; owner_id: string; created_at: Date; members: string; is_member: boolean }

const SELECT = `SELECT r.*, (SELECT count(*) FROM chat_room_members m WHERE m.room_id = r.id) AS members,
  EXISTS (SELECT 1 FROM chat_room_members m WHERE m.room_id = r.id AND m.user_id = $1) AS is_member
  FROM chat_rooms r`;

function toRoom(r: RoomRow, userId: string | null): Room {
  const isMember = !!r.is_member;
  return {
    id: r.id, matchId: r.match_id, name: r.name, visibility: r.visibility, memberCount: Number(r.members),
    isOwner: r.owner_id === userId, isMember, ...(isMember ? { inviteCode: r.invite_code } : {}), createdAt: r.created_at.toISOString(),
  };
}

export class RoomService {
  constructor(private db: Db, private store: Store, private llm: Llm) {}

  async list(matchId: string, userId: string | null): Promise<{ mine: Room[]; open: Room[] }> {
    const { rows } = await this.db.query<RoomRow>(
      `${SELECT} WHERE r.match_id = $2 AND (r.visibility = 'public' OR EXISTS (SELECT 1 FROM chat_room_members m WHERE m.room_id = r.id AND m.user_id = $1))
       ORDER BY r.created_at DESC LIMIT 60`,
      [userId, matchId],
    );
    const rooms = rows.map((r) => toRoom(r, userId));
    return { mine: rooms.filter((r) => r.isMember), open: rooms.filter((r) => !r.isMember && r.visibility === 'public') };
  }

  async create(user: { id: string }, matchId: string, rawName: string, visibility: Visibility): Promise<Room> {
    const name = rawName.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
    if (!name) throw new HttpError(400, 'validation_error', 'Give the lobby a name');
    if (name.length > ROOM_NAME_MAX) throw new HttpError(400, 'validation_error', `Lobby names are at most ${ROOM_NAME_MAX} characters`);
    const verdict = await moderate(name, this.llm);
    if (!verdict.allowed) throw new HttpError(422, 'message_blocked', 'That lobby name is not allowed', { reason: verdict.reason });
    const { rows: own } = await this.db.query<{ n: string }>('SELECT count(*) AS n FROM chat_rooms WHERE owner_id = $1 AND match_id = $2', [user.id, matchId]);
    if (Number(own[0].n) >= ROOMS_PER_USER) throw new HttpError(409, 'too_many_rooms', `You can own at most ${ROOMS_PER_USER} lobbies per match`);
    const id = code(6);
    await this.db.query(
      'INSERT INTO chat_rooms (id, match_id, name, visibility, invite_code, owner_id) VALUES ($1, $2, $3, $4, $5, $6)',
      [id, matchId, name, visibility, code(10), user.id],
    );
    await this.db.query('INSERT INTO chat_room_members (room_id, user_id) VALUES ($1, $2)', [id, user.id]);
    return (await this.get(id, user.id))!;
  }

  async get(id: string, userId: string | null): Promise<Room | null> {
    const { rows } = await this.db.query<RoomRow>(`${SELECT} WHERE r.id = $2`, [userId, id]);
    return rows[0] ? toRoom(rows[0], userId) : null;
  }

  /** Join by a public lobby's id, or by any lobby's invite code. */
  async join(user: { id: string }, rawCode: string): Promise<Room> {
    const c = rawCode.trim().toUpperCase();
    if (!/^[A-Z0-9]{4,20}$/.test(c)) throw new HttpError(404, 'not_found', 'No lobby with that code');
    const { rows } = await this.db.query<{ id: string; visibility: Visibility; invite_code: string }>(
      'SELECT id, visibility, invite_code FROM chat_rooms WHERE invite_code = $1 OR (id = $1 AND visibility = $2)',
      [c, 'public'],
    );
    const r = rows[0];
    if (!r) throw new HttpError(404, 'not_found', 'No lobby with that code');
    const { rows: n } = await this.db.query<{ n: string }>('SELECT count(*) AS n FROM chat_room_members WHERE room_id = $1', [r.id]);
    if (Number(n[0].n) >= ROOM_MEMBERS_MAX && !(await this.isMember(user.id, r.id))) throw new HttpError(409, 'room_full', 'That lobby is full');
    await this.db.query('INSERT INTO chat_room_members (room_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [r.id, user.id]);
    return (await this.get(r.id, user.id))!;
  }

  async leave(user: { id: string }, id: string): Promise<void> {
    await this.db.query('DELETE FROM chat_room_members WHERE room_id = $1 AND user_id = $2', [id, user.id]);
  }

  async isMember(userId: string, id: string): Promise<boolean> {
    const { rows } = await this.db.query('SELECT 1 FROM chat_room_members WHERE room_id = $1 AND user_id = $2', [id, userId]);
    return rows.length > 0;
  }

  /** Same lobby lookup the realtime hub uses: member of a lobby that belongs to this match. */
  async canAccess(userId: string, id: string, matchId: string): Promise<boolean> {
    const { rows } = await this.db.query(
      'SELECT 1 FROM chat_room_members m JOIN chat_rooms r ON r.id = m.room_id WHERE m.room_id = $1 AND m.user_id = $2 AND r.match_id = $3',
      [id, userId, matchId],
    );
    return rows.length > 0;
  }

  private async requireMember(userId: string, id: string) {
    if (!(await this.isMember(userId, id))) throw new HttpError(403, 'forbidden', 'Join this lobby first');
  }

  async history(user: { id: string }, id: string, limit: number, before?: number): Promise<ChatMessage[]> {
    await this.requireMember(user.id, id);
    const { rows } = await this.db.query(
      `SELECT c.id, r.match_id, c.user_id, u.name, c.text, c.created_at
       FROM room_messages c JOIN users u ON u.id = c.user_id JOIN chat_rooms r ON r.id = c.room_id
       WHERE c.room_id = $1 AND ($3::bigint IS NULL OR c.id < $3)
       ORDER BY c.id DESC LIMIT $2`,
      [id, limit, before ?? null],
    );
    return rows
      .map((r) => ({ id: Number(r.id), matchId: r.match_id, userId: r.user_id, name: r.name, text: r.text, createdAt: r.created_at.toISOString() }))
      .reverse();
  }

  async post(user: { id: string; name: string }, id: string, rawText: string): Promise<ChatMessage & { roomId: string }> {
    await this.requireMember(user.id, id);
    const rl = await this.store.hitRateLimit(`rl:chat:room:${id}:${user.id}`, CHAT_LIMIT, CHAT_WINDOW_MS);
    if (!rl.allowed) {
      throw new HttpError(429, 'rate_limited', `Slow down: max ${CHAT_LIMIT} messages per ${CHAT_WINDOW_MS / 1000} seconds`, { retryAfterMs: rl.retryAfterMs });
    }
    const text = rawText.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
    if (!text) throw new HttpError(400, 'validation_error', 'Message cannot be empty');
    if (text.length > CHAT_MAX_LEN) throw new HttpError(400, 'validation_error', `Message must be at most ${CHAT_MAX_LEN} characters`);
    const verdict = await moderate(text, this.llm);
    if (!verdict.allowed) {
      throw new HttpError(422, 'message_blocked', 'Message blocked by moderation. Keep it about the cricket.', { reason: verdict.reason, tier: verdict.tier });
    }
    const { rows } = await this.db.query<{ id: string; created_at: Date; match_id: string }>(
      'INSERT INTO room_messages (room_id, user_id, text) VALUES ($1, $2, $3) RETURNING id, created_at, (SELECT match_id FROM chat_rooms WHERE id = $1)',
      [id, user.id, text],
    );
    const message = { id: Number(rows[0].id), roomId: id, matchId: rows[0].match_id, userId: user.id, name: user.name, text, createdAt: rows[0].created_at.toISOString() };
    await this.store.publish(roomTopic(id), JSON.stringify({ type: 'chat', room: id, message }));
    return message;
  }
}
