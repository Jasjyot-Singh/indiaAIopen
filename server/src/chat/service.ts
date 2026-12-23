import type { Db } from '../db/pool.js';
import type { Store } from '../infra/store.js';
import type { Llm } from '../ai/llm.js';
import { HttpError } from '../http/errors.js';
import { moderate } from './moderation.js';
import { channelFor } from '../ws/channels.js';

export const CHAT_LIMIT = 5;
export const CHAT_WINDOW_MS = 10_000;
export const CHAT_MAX_LEN = 280;

export interface ChatMessage {
  id: number;
  matchId: string;
  userId: string;
  name: string;
  text: string;
  createdAt: string;
}

export class ChatService {
  constructor(
    private db: Db,
    private store: Store,
    private llm: Llm,
  ) {}

  async post(user: { id: string; name: string }, matchId: string, rawText: string): Promise<ChatMessage> {
    // Rate limit first, and count blocked attempts too, so spamming abuse can't
    // be used to burn the moderation budget.
    const rl = await this.store.hitRateLimit(`rl:chat:${matchId}:${user.id}`, CHAT_LIMIT, CHAT_WINDOW_MS);
    if (!rl.allowed) {
      throw new HttpError(429, 'rate_limited', `Slow down: max ${CHAT_LIMIT} messages per ${CHAT_WINDOW_MS / 1000} seconds`, {
        retryAfterMs: rl.retryAfterMs,
      });
    }

    // Strip control characters and collapse whitespace.
    const text = rawText.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
    if (!text) throw new HttpError(400, 'validation_error', 'Message cannot be empty');
    if (text.length > CHAT_MAX_LEN) throw new HttpError(400, 'validation_error', `Message must be at most ${CHAT_MAX_LEN} characters`);

    const verdict = await moderate(text, this.llm);
    if (!verdict.allowed) {
      throw new HttpError(422, 'message_blocked', 'Message blocked by moderation. Keep it about the cricket.', {
        reason: verdict.reason,
        tier: verdict.tier,
      });
    }

    const { rows } = await this.db.query<{ id: string; created_at: Date }>(
      'INSERT INTO chat_messages (match_id, user_id, text) VALUES ($1, $2, $3) RETURNING id, created_at',
      [matchId, user.id, text],
    );
    const message: ChatMessage = { id: Number(rows[0].id), matchId, userId: user.id, name: user.name, text, createdAt: rows[0].created_at.toISOString() };
    await this.store.publish(channelFor(matchId), JSON.stringify({ type: 'chat', matchId, message }));
    return message;
  }

  async history(matchId: string, limit: number, before?: number): Promise<ChatMessage[]> {
    const { rows } = await this.db.query(
      `SELECT c.id, c.match_id, c.user_id, u.name, c.text, c.created_at
       FROM chat_messages c JOIN users u ON u.id = c.user_id
       WHERE c.match_id = $1 AND ($3::bigint IS NULL OR c.id < $3)
       ORDER BY c.id DESC LIMIT $2`,
      [matchId, limit, before ?? null],
    );
    return rows
      .map((r) => ({ id: Number(r.id), matchId: r.match_id, userId: r.user_id, name: r.name, text: r.text, createdAt: r.created_at.toISOString() }))
      .reverse();
  }
}
