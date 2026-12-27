import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import type { Deps } from '../app.js';
import { HttpError, notFound, parse } from '../http/errors.js';
import { getBallsSince, getInningsBalls, getLatestBall, getMatch, listMatches, toBallLike, type MatchRow } from '../matches/repo.js';
import { computeScore } from '../score/compute.js';
import { predictionWindow, BUCKETS } from '../predictions/rules.js';
import { CHAT_MAX_LEN } from '../chat/service.js';
import { loadContext } from '../ai/facts.js';
import { ASK_MAX_LEN, askMatch } from '../ai/ask.js';
import { CATCHUP_MAX_BALLS, buildCatchup, withAiHeadline } from '../live/catchup.js';
import type { InningsSummary } from '../ai/summary.js';
import type { Db } from '../db/pool.js';
import type { Llm } from '../ai/llm.js';
import { findPlayer, type HighlightType } from '../players/stats.js';
import { matchSource } from '../sim/source.js';
import { squads } from '../sim/teams.js';
import { isPushServiceUrl } from '../push/service.js';

const MAX_BALLS_PAGE = 5000;
const PAUSE_COOLDOWN_MS = 5 * 60_000;

const ballsQuery = z.object({
  since: z.coerce.number().int('since must be an integer').min(0, 'since must be >= 0').default(0),
  limit: z.coerce.number().int().min(1).max(MAX_BALLS_PAGE).default(MAX_BALLS_PAGE),
});
const predictionBody = z.object({
  innings: z.coerce.number().int().min(1).max(2),
  over: z.coerce.number().int().min(1),
  bucket: z.enum(BUCKETS, { error: `bucket must be one of ${BUCKETS.join(', ')}` }),
});
const chatBody = z.object({ text: z.string({ error: (i) => (i.input === undefined ? 'text is required' : 'text must be a string') }).max(CHAT_MAX_LEN * 4) });
const chatQuery = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  before: z.coerce.number().int().positive().optional(),
});
const askBody = z.object({
  question: z
    .string({ error: (i) => (i.input === undefined ? 'question is required' : 'question must be a string') })
    .transform((v) => v.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim())
    .pipe(z.string().min(1, 'question is required').max(ASK_MAX_LEN, `question must be at most ${ASK_MAX_LEN} characters`)),
});
const catchupQuery = z.object({ since: z.coerce.number({ error: 'since must be an integer' }).int('since must be an integer').min(0, 'since must be >= 0') });
const summariesQuery = z.object({ cycle: z.coerce.number().int().min(1).optional() });
// Only real browser push services (push/service.ts): the server must never be pointed at another address.
const pushBody = z.object({
  subscription: z.object({
    endpoint: z.string().max(1000).refine(isPushServiceUrl, 'endpoint must be an https URL of a browser push service'),
    keys: z.object({ p256dh: z.string().min(10).max(200), auth: z.string().min(8).max(100) }),
  }),
});
const HIGHLIGHT_TYPES = ['six', 'four', 'wicket', 'milestone', 'winning'] as const;
const highlightsQuery = z.object({
  type: z.enum(['all', ...HIGHLIGHT_TYPES]).default('all'),
  player: z.string().max(60).optional(),
  cycle: z.coerce.number().int().min(1).optional(),
  before: z.coerce.number().int().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(30),
});
const unsubscribeBody = z.object({ endpoint: z.string().max(1000) });

const offline: Llm = { enabled: false, complete: async () => { throw new Error('off'); } };

export async function listSummaries(db: Db, matchId: string, opts: { cycle?: number; limit?: number } = {}): Promise<InningsSummary[]> {
  const { rows } = await db.query<{ summary: InningsSummary }>(
    `SELECT summary FROM innings_summaries WHERE match_id = $1 AND ($2::int IS NULL OR cycle = $2)
     ORDER BY cycle DESC, innings DESC LIMIT $3`,
    [matchId, opts.cycle ?? null, opts.limit ?? 4],
  );
  return rows.map((r) => r.summary);
}

const simulateBody = z.discriminatedUnion('action', [
  z.object({ action: z.literal('pause') }),
  z.object({ action: z.literal('resume') }),
  z.object({ action: z.literal('reset') }),
  z.object({ action: z.literal('step') }),
  z.object({ action: z.literal('speed'), intervalMs: z.coerce.number().int().min(200).max(3000) }),
]);

function matchSummary(m: MatchRow) {
  const src = matchSource();
  return { id: m.id, title: m.title, teamA: m.team_a, teamB: m.team_b, status: m.status, oversPerInnings: m.overs_per_innings, lastSeq: m.last_seq, source: { kind: src.kind, ...src.info } };
}

export function matchRoutes({ db, store, llm, auth, predictions, chat, simulator, push, askCache, players, cache, versions, overload }: Deps) {
  const r = Router();

  // The match row is read by almost every route: cached per match version (see infra/snapshot.ts),
  // so a reload storm reads it once per ball instead of once per request. Unknown ids are cached
  // as null too, so a flood of bad ids can't reach Postgres either.
  const loadMatch = async (req: Request) => {
    const id = String(req.params.id);
    const m = (await cache.get(`row:${id}`, versions.get(id), () => getMatch(db, id), 2000)).value;
    if (!m) throw notFound('Match not found');
    return m;
  };
  /** Serve `build()` as a shared snapshot for this match's current version. */
  const snapshot = async (req: Request, res: Response, key: string, build: () => Promise<unknown>, ttlMs?: number) => {
    const id = String(req.params.id);
    cache.send(req, res, await cache.get(`${key}:${id}`, versions.get(id), build, ttlMs));
  };
  const leaderboardOf = async (id: string) => (await cache.get(`lb:${id}`, versions.get(id), () => predictions.leaderboard(id))).value;

  r.get('/', async (req, res) => {
    const snap = await cache.get('matches', versions.global, async () => {
      const matches = await listMatches(db);
      const out = await Promise.all(
        matches.map(async (m) => ({ ...matchSummary(m), score: (await getLatestBall(db, m.id))?.score ?? null })),
      );
      return { matches: out };
    });
    cache.send(req, res, snap);
  });

  r.get('/:id', async (req, res) => {
    const m = await loadMatch(req);
    await snapshot(req, res, 'detail', async () => {
      const latest = await getLatestBall(db, m.id);
      const cycle = latest?.cycle ?? m.cycle;
      const [inn1, inn2] = await Promise.all([getInningsBalls(db, m.id, cycle, 1), getInningsBalls(db, m.id, cycle, 2)]);
      return {
        match: matchSummary(m),
        score: latest?.score ?? null,
        scorecard: {
          cycle,
          innings: [inn1, inn2].filter((b) => b.length).map((balls) => ({ battingTeam: balls[0].battingTeam, ...computeScore(balls.map(toBallLike)) })),
        },
        predictionWindow: predictionWindow(m),
        summaries: await listSummaries(db, m.id, { cycle }),
      };
    });
  });

  r.get('/:id/balls', async (req, res) => {
    const m = await loadMatch(req);
    const q = parse(ballsQuery, req.query);
    await snapshot(req, res, `balls:${q.since}:${q.limit}`, async () => {
      const balls = await getBallsSince(db, m.id, q.since, q.limit);
      return { balls, lastSeq: m.last_seq, hasMore: balls.length === q.limit && balls[balls.length - 1].seq < m.last_seq };
    });
  });

  // ---- predictions
  r.post('/:id/predictions', overload.guard('deferrable'), auth.requireAuth, async (req, res) => {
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
    // Everyone sees the same board: one shared snapshot. Only a signed-in fan's own rank is per user.
    if (!req.user) return snapshot(req, res, 'lb-anon', async () => ({ leaderboard: await leaderboardOf(m.id), me: null }));
    const me = await predictions.rankOf(m.id, req.user.id);
    res.json({ leaderboard: await leaderboardOf(m.id), me });
  });

  // ---- chat
  r.get('/:id/chat', async (req, res) => {
    const m = await loadMatch(req);
    const q = parse(chatQuery, req.query);
    await snapshot(req, res, `chat:${q.limit}:${q.before ?? ''}`, async () => ({ messages: await chat.history(m.id, q.limit, q.before) }));
  });

  r.post('/:id/chat', overload.guard('deferrable'), auth.requireAuth, async (req, res) => {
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

  // ---- AI: Ask the match (with receipts)
  r.post('/:id/ask', overload.guard('sheddable'), auth.optionalAuth, async (req, res) => {
    const m = await loadMatch(req);
    const { question } = parse(askBody, req.body);
    const who = req.user ? `u:${req.user.id}` : `ip:${req.ip}`;
    const rl = await store.hitRateLimit(`rl:ask:${who}`, req.user ? 12 : 30, 60_000);
    if (!rl.allowed) {
      res.setHeader('Retry-After', String(Math.ceil(rl.retryAfterMs / 1000)));
      throw new HttpError(429, 'rate_limited', 'Too many questions, try again in a moment', { retryAfterMs: rl.retryAfterMs });
    }
    const ctx = await loadContext(db, m.id);
    if (!ctx) throw notFound('Match not found');
    const key = askCache.key(m.id, ctx.latest?.seq ?? 0, question);
    let result = askCache.get(key);
    if (!result) {
      result = await askMatch(ctx, question, llm);
      askCache.set(key, result);
    }
    res.json(result);
  });

  // ---- "While You Were Away"
  r.get('/:id/catchup', async (req, res) => {
    const m = await loadMatch(req);
    const { since } = parse(catchupQuery, req.query);
    // Fans who left at the same ball get the same card: built once per (since, match version).
    await snapshot(req, res, `catchup:${since}`, async () => {
      const truncated = m.last_seq - since > CATCHUP_MAX_BALLS;
      const from = truncated ? m.last_seq - CATCHUP_MAX_BALLS : since;
      const [balls, beforeRows] = await Promise.all([
        since >= m.last_seq ? Promise.resolve([]) : getBallsSince(db, m.id, from, CATCHUP_MAX_BALLS),
        since > 0 ? getBallsSince(db, m.id, since - 1, 1) : Promise.resolve([]),
      ]);
      const before = beforeRows[0]?.seq === since ? beforeRows[0] : null;
      const draft = buildCatchup(since, balls, truncated, before);
      // An AI headline is a nice-to-have: cap it globally so a return-to-app storm can't eat the LLM budget.
      // Under load the headline is the first thing to go (templates instead), never the card.
      const aiOk = draft.ballsMissed >= 12 && overload.admits('sheddable') && (await store.hitRateLimit('rl:catchup-ai', 6, 60_000)).allowed;
      const catchup = await withAiHeadline(draft, aiOk ? llm : offline);
      const ended = [...new Set(balls.filter((b) => b.events.includes('innings_end')).map((b) => `${b.cycle}:${b.innings}`))].slice(-4);
      const summaries: InningsSummary[] = [];
      for (const k of ended) {
        const [cycle, innings] = k.split(':').map(Number);
        const { rows } = await db.query<{ summary: InningsSummary }>('SELECT summary FROM innings_summaries WHERE match_id = $1 AND cycle = $2 AND innings = $3', [m.id, cycle, innings]);
        if (rows[0]) summaries.push(rows[0].summary);
      }
      return { ...catchup, summaries };
    });
  });

  // ---- G2: innings summaries
  r.get('/:id/summaries', async (req, res) => {
    const m = await loadMatch(req);
    const q = parse(summariesQuery, req.query);
    await snapshot(req, res, `summaries:${q.cycle ?? ''}`, async () => ({ summaries: await listSummaries(db, m.id, { cycle: q.cycle, limit: q.cycle ? 2 : 6 }) }));
  });

  // ---- Player profiles and the highlights reel (computed from stored balls; no video)
  r.get('/:id/players', async (req, res) => {
    const m = await loadMatch(req);
    await snapshot(req, res, 'players', async () => {
      const data = await players.data(m.id);
      return {
        window: data.window,
        squads: squads().map((t) => ({ team: t.name, short: t.short, players: t.players, bowlers: t.bowlers ?? t.players.slice(-5) })),
        players: [...data.profiles.values()].map((p) => ({
          name: p.name, team: p.team, short: p.short, role: p.role, battingPosition: p.battingPosition,
          batting: { innings: p.batting.innings, runs: p.batting.runs, strikeRate: p.batting.strikeRate, sixes: p.batting.sixes, highest: p.batting.highest },
          bowling: { innings: p.bowling.innings, wickets: p.bowling.wickets, economy: p.bowling.economy, best: p.bowling.best },
        })),
      };
    });
  });

  r.get('/:id/players/:name', async (req, res) => {
    const m = await loadMatch(req);
    const known = findPlayer(String(req.params.name));
    if (!known) throw notFound('Player not found');
    const data = await players.data(m.id);
    const player = data.profiles.get(known.name)!;
    res.json({
      window: data.window,
      player,
      summary: await players.summary(m.id, known.name, data),
      // Their own moments, plus the wickets they took as the bowler.
      highlights: data.highlights.filter((h) => h.player === known.name || (h.type === 'wicket' && h.bowler === known.name)).slice(0, 40),
    });
  });

  r.get('/:id/highlights', async (req, res) => {
    const m = await loadMatch(req);
    const q = parse(highlightsQuery, req.query);
    const who = q.player ? findPlayer(q.player) : null;
    if (q.player && !who) throw notFound('Player not found');
    await snapshot(req, res, `hl:${q.type}:${who?.name ?? ''}:${q.cycle ?? ''}:${q.before ?? ''}:${q.limit}`, async () => {
      const data = await players.data(m.id);
      const list = data.highlights.filter(
        (h) =>
          (q.type === 'all' || h.type === (q.type as HighlightType)) &&
          (!who || h.player === who.name) &&
          (q.cycle === undefined || h.cycle === q.cycle) &&
          (q.before === undefined || h.seq < q.before),
      );
      let end = Math.min(q.limit, list.length);
      while (end < list.length && list[end].seq === list[end - 1].seq) end++; // keep a ball's highlights on one page (paging is by seq)
      const page = list.slice(0, end);
      return { window: data.window, highlights: page, hasMore: list.length > page.length };
    });
  });

  // ---- Web Push: wicket alerts
  r.post('/:id/push/subscribe', overload.guard('sheddable'), auth.optionalAuth, async (req, res) => {
    const m = await loadMatch(req);
    if (!push?.enabled) throw new HttpError(503, 'push_disabled', 'Push notifications are not configured on this server');
    const rl = await store.hitRateLimit(`rl:push:${req.ip}`, 20, 60_000);
    if (!rl.allowed) throw new HttpError(429, 'rate_limited', 'Too many requests', { retryAfterMs: rl.retryAfterMs });
    const { subscription } = parse(pushBody, req.body);
    await push.subscribe(m.id, subscription, req.user?.id ?? null);
    res.status(201).json({ ok: true });
  });

  r.post('/:id/push/unsubscribe', async (req, res) => {
    await loadMatch(req);
    const { endpoint } = parse(unsubscribeBody, req.body);
    res.json({ removed: push ? await push.unsubscribe(endpoint) : false });
  });

  // ---- admin
  r.post('/:id/simulate', auth.requireAuth, auth.requireRole('admin'), async (req, res) => {
    const m = await loadMatch(req);
    if (!simulator || simulator.matchId !== m.id) throw new HttpError(404, 'no_simulator', 'This match has no simulator');
    const cmd = parse(simulateBody, req.body && Object.keys(req.body).length ? req.body : { action: 'step' });
    // The demo must stay live for everyone. A pause already ends by itself after 60 s; on top of that,
    // one pause per 5 minutes per match (shared across instances), so even a leaked admin login can
    // never hold the match still for more than 60 s in any 6 minutes.
    if (cmd.action === 'pause') {
      const rl = await store.hitRateLimit(`sim:pause:${m.id}`, 1, PAUSE_COOLDOWN_MS);
      if (!rl.allowed) throw new HttpError(429, 'pause_cooldown', 'The match was paused recently; it can be paused again in a few minutes', { retryAfterMs: rl.retryAfterMs });
    }
    await simulator.sim.command(cmd);
    res.status(202).json({ ok: true, command: cmd });
  });

  return r;
}
