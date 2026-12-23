import { Router, type Request } from 'express';
import { z } from 'zod';
import type { Deps } from '../app.js';
import { HttpError, notFound, parse } from '../http/errors.js';
import { getBallsSince, getInningsBalls, getLatestBall, getMatch, listMatches, toBallLike, type MatchRow } from '../matches/repo.js';
import { computeScore } from '../score/compute.js';
import { predictionWindow, BUCKETS } from '../predictions/rules.js';
import { CHAT_MAX_LEN } from '../chat/service.js';

const MAX_BALLS_PAGE = 5000;

const ballsQuery = z.object({
  since: z.coerce.number().int('since must be an integer').min(0, 'since must be >= 0').default(0),
  limit: z.coerce.number().int().min(1).max(MAX_BALLS_PAGE).default(MAX_BALLS_PAGE),
});
const predictionBody = z.object({
  innings: z.coerce.number().int().min(1).max(2),
  over: z.coerce.number().int().min(1),
  bucket: z.enum(BUCKETS, { errorMap: () => ({ message: `bucket must be one of ${BUCKETS.join(', ')}` }) }),
});
const chatBody = z.object({ text: z.string({ required_error: 'text is required' }).max(CHAT_MAX_LEN * 4) });
const chatQuery = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  before: z.coerce.number().int().positive().optional(),
});
const simulateBody = z.discriminatedUnion('action', [
  z.object({ action: z.literal('pause') }),
  z.object({ action: z.literal('resume') }),
  z.object({ action: z.literal('reset') }),
  z.object({ action: z.literal('step') }),
  z.object({ action: z.literal('speed'), intervalMs: z.coerce.number().int().min(200).max(3000) }),
]);

function matchSummary(m: MatchRow) {
  return { id: m.id, title: m.title, teamA: m.team_a, teamB: m.team_b, status: m.status, oversPerInnings: m.overs_per_innings, lastSeq: m.last_seq };
}

export function matchRoutes({ db, auth, predictions, chat, simulator }: Deps) {
  const r = Router();

  const loadMatch = async (req: Request) => {
    const m = await getMatch(db, String(req.params.id));
    if (!m) throw notFound('Match not found');
    return m;
  };

  r.get('/', async (_req, res) => {
    const matches = await listMatches(db);
    const out = await Promise.all(
      matches.map(async (m) => ({ ...matchSummary(m), score: (await getLatestBall(db, m.id))?.score ?? null })),
    );
    res.json({ matches: out });
  });

  r.get('/:id', async (req, res) => {
    const m = await loadMatch(req);
    const latest = await getLatestBall(db, m.id);
    const cycle = latest?.cycle ?? m.cycle;
    const [inn1, inn2] = await Promise.all([getInningsBalls(db, m.id, cycle, 1), getInningsBalls(db, m.id, cycle, 2)]);
    res.json({
      match: matchSummary(m),
      score: latest?.score ?? null,
      scorecard: {
        cycle,
        innings: [inn1, inn2].filter((b) => b.length).map((balls) => ({ battingTeam: balls[0].battingTeam, ...computeScore(balls.map(toBallLike)) })),
      },
      predictionWindow: predictionWindow(m),
    });
  });

  r.get('/:id/balls', async (req, res) => {
    const m = await loadMatch(req);
    const q = parse(ballsQuery, req.query);
    const balls = await getBallsSince(db, m.id, q.since, q.limit);
    res.json({ balls, lastSeq: m.last_seq, hasMore: balls.length === q.limit && balls[balls.length - 1].seq < m.last_seq });
  });

  // ---- predictions
  r.post('/:id/predictions', auth.requireAuth, async (req, res) => {
    const m = await loadMatch(req);
    const body = parse(predictionBody, req.body);
    const prediction = await predictions.place(req.user!.id, m.id, body);
    res.status(201).json({ prediction });
  });

  r.get('/:id/predictions/me', auth.requireAuth, async (req, res) => {
    const m = await loadMatch(req);
    res.json({ predictions: await predictions.mine(req.user!.id, m.id), window: predictionWindow(m) });
  });

  r.get('/:id/leaderboard', auth.optionalAuth, async (req, res) => {
    const m = await loadMatch(req);
    const leaderboard = await predictions.leaderboard(m.id);
    const me = req.user ? await predictions.rankOf(m.id, req.user.id) : null;
    res.json({ leaderboard, me });
  });

  // ---- chat
  r.get('/:id/chat', async (req, res) => {
    const m = await loadMatch(req);
    const q = parse(chatQuery, req.query);
    res.json({ messages: await chat.history(m.id, q.limit, q.before) });
  });

  r.post('/:id/chat', auth.requireAuth, async (req, res) => {
    const m = await loadMatch(req);
    const body = parse(chatBody, req.body);
    try {
      const message = await chat.post(req.user!, m.id, body.text);
      res.status(201).json({ message });
    } catch (err) {
      if (err instanceof HttpError && err.status === 429) res.setHeader('Retry-After', String(Math.ceil(Number(err.details?.retryAfterMs ?? 1000) / 1000)));
      throw err;
    }
  });

  // ---- admin
  r.post('/:id/simulate', auth.requireAuth, auth.requireRole('admin'), async (req, res) => {
    const m = await loadMatch(req);
    if (!simulator || simulator.matchId !== m.id) throw new HttpError(404, 'no_simulator', 'This match has no simulator');
    const cmd = parse(simulateBody, req.body && Object.keys(req.body).length ? req.body : { action: 'step' });
    await simulator.sim.command(cmd);
    res.status(202).json({ ok: true, command: cmd });
  });

  return r;
}
