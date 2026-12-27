import { Router } from 'express';
import { z } from 'zod';
import type { Deps } from '../app.js';
import { notFound, parse } from '../http/errors.js';
import { getMatch } from '../matches/repo.js';
import { CHAT_MAX_LEN } from '../chat/service.js';
import { ROOM_NAME_MAX } from '../chat/rooms.js';

const createBody = z.object({
  name: z.string({ error: (i) => (i.input === undefined ? 'name is required' : 'name must be a string') }).max(ROOM_NAME_MAX * 4),
  visibility: z.enum(['public', 'invite'], { error: "visibility must be 'public' or 'invite'" }),
});
const joinBody = z.object({ code: z.string({ error: (i) => (i.input === undefined ? 'code is required' : 'code must be a string') }).max(40) });
const textBody = z.object({ text: z.string({ error: (i) => (i.input === undefined ? 'text is required' : 'text must be a string') }).max(CHAT_MAX_LEN * 4) });
const historyQuery = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  before: z.coerce.number().int().min(1).optional(),
});
const roomId = (v: unknown) => {
  const id = String(v ?? '').toUpperCase();
  if (!/^[A-Z0-9]{4,20}$/.test(id)) throw notFound('Lobby not found');
  return id;
};

/** Lobbies (chat/rooms.ts). The contract's match chat (/api/matches/:id/chat) is unchanged. */
export function roomRoutes({ db, auth, rooms }: Deps) {
  const r = Router();

  r.get('/matches/:id/rooms', auth.optionalAuth, async (req, res) => {
    if (!(await getMatch(db, String(req.params.id)))) throw notFound('Match not found');
    res.json(await rooms.list(String(req.params.id), req.user?.id ?? null));
  });

  r.post('/matches/:id/rooms', auth.requireAuth, async (req, res) => {
    if (!(await getMatch(db, String(req.params.id)))) throw notFound('Match not found');
    const body = parse(createBody, req.body);
    res.status(201).json({ room: await rooms.create(req.user!, String(req.params.id), body.name, body.visibility) });
  });

  r.post('/rooms/join', auth.requireAuth, async (req, res) => {
    const body = parse(joinBody, req.body);
    res.json({ room: await rooms.join(req.user!, body.code) });
  });

  r.post('/rooms/:room/leave', auth.requireAuth, async (req, res) => {
    await rooms.leave(req.user!, roomId(req.params.room));
    res.json({ ok: true });
  });

  r.get('/rooms/:room/messages', auth.requireAuth, async (req, res) => {
    const q = parse(historyQuery, req.query);
    res.json({ messages: await rooms.history(req.user!, roomId(req.params.room), q.limit, q.before) });
  });

  r.post('/rooms/:room/messages', auth.requireAuth, async (req, res) => {
    const body = parse(textBody, req.body);
    res.status(201).json({ message: await rooms.post(req.user!, roomId(req.params.room), body.text) });
  });

  return r;
}
