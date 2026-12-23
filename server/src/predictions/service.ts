import type { Db } from '../db/pool.js';
import { withTx } from '../db/pool.js';
import { HttpError, notFound } from '../http/errors.js';
import { bucketOf, BUCKETS, predictionWindow, type Bucket, type PredictionWindow, type WindowState } from './rules.js';

export interface LeaderboardEntry {
  rank: number;
  userId: string;
  name: string;
  points: number;
  exact: number;
  scored: number;
}

export interface OverResult {
  cycle: number;
  innings: number;
  over: number;
  runs: number;
  bucket: Bucket;
  scored: number;
}

export class PredictionService {
  constructor(private db: Db) {}

  async place(userId: string, matchId: string, input: { innings: number; over: number; bucket: Bucket }) {
    return withTx(this.db, async (c) => {
      // FOR SHARE waits for an in-flight ball transaction (which holds FOR UPDATE on the
      // match row) to commit, so we always validate against the latest over. Two fans
      // predicting at once don't block each other.
      const { rows } = await c.query<WindowState>(
        'SELECT cycle, innings, current_over, innings_complete, overs_per_innings FROM matches WHERE id = $1 FOR SHARE',
        [matchId],
      );
      const state = rows[0];
      if (!state) throw notFound('Match not found');
      const win = predictionWindow(state);

      if (input.over > state.overs_per_innings || input.innings > 2) {
        throw new HttpError(422, 'invalid_over', `Innings has ${state.overs_per_innings} overs`, { window: win });
      }
      if (input.innings !== win.innings || input.over !== win.over) {
        const before =
          win.cycle > state.cycle || input.innings < win.innings || (input.innings === win.innings && input.over < win.over);
        if (before) throw new HttpError(409, 'prediction_locked', `Over ${input.over} has already started`, { window: win });
        throw new HttpError(422, 'prediction_not_open', `Predictions are open for innings ${win.innings}, over ${win.over} only`, { window: win });
      }

      const ins = await c.query(
        `INSERT INTO predictions (user_id, match_id, cycle, innings, over, bucket, created_at)
         SELECT $1, $2, $3, $4, $5, $6, clock_timestamp()
         WHERE NOT EXISTS (SELECT 1 FROM balls WHERE match_id = $2 AND cycle = $3 AND innings = $4 AND over = $5)
         ON CONFLICT (user_id, match_id, cycle, innings, over) DO NOTHING
         RETURNING id, cycle, innings, over, bucket, status, created_at`,
        [userId, matchId, win.cycle, win.innings, win.over, input.bucket],
      );
      if (!ins.rows[0]) {
        const dup = await c.query('SELECT 1 FROM predictions WHERE user_id = $1 AND match_id = $2 AND cycle = $3 AND innings = $4 AND over = $5', [
          userId, matchId, win.cycle, win.innings, win.over,
        ]);
        if (dup.rowCount) throw new HttpError(409, 'already_predicted', 'You have already predicted this over', { window: win });
        throw new HttpError(409, 'prediction_locked', `Over ${win.over} has already started`, { window: win });
      }
      const p = ins.rows[0];
      return { id: Number(p.id), matchId, cycle: p.cycle, innings: p.innings, over: p.over, bucket: p.bucket as Bucket, status: p.status, createdAt: p.created_at.toISOString() };
    });
  }

  async window(matchId: string): Promise<PredictionWindow | null> {
    const { rows } = await this.db.query<WindowState>(
      'SELECT cycle, innings, current_over, innings_complete, overs_per_innings FROM matches WHERE id = $1',
      [matchId],
    );
    return rows[0] ? predictionWindow(rows[0]) : null;
  }

  async mine(userId: string, matchId: string, limit = 20) {
    const { rows } = await this.db.query(
      `SELECT id, cycle, innings, over, bucket, status, points, over_runs, created_at
       FROM predictions WHERE user_id = $1 AND match_id = $2 ORDER BY id DESC LIMIT $3`,
      [userId, matchId, limit],
    );
    return rows.map((r) => ({
      id: Number(r.id), cycle: r.cycle, innings: r.innings, over: r.over, bucket: r.bucket, status: r.status,
      points: r.points, overRuns: r.over_runs, createdAt: r.created_at.toISOString(),
    }));
  }

  /**
   * Score every pending prediction for one over. Idempotent: only rows still
   * 'pending' are touched, so a retry or a second leader can't double-award.
   */
  async scoreOver(matchId: string, cycle: number, innings: number, over: number): Promise<OverResult | null> {
    const { rows } = await this.db.query<{ runs: number; n: number }>(
      'SELECT COALESCE(SUM(runs_bat + extras_runs), 0)::int AS runs, COUNT(*)::int AS n FROM balls WHERE match_id = $1 AND cycle = $2 AND innings = $3 AND over = $4',
      [matchId, cycle, innings, over],
    );
    if (!rows[0] || rows[0].n === 0) return null;
    const runs = rows[0].runs;
    const bucket = bucketOf(runs);
    const adjacent = BUCKETS.filter((b) => Math.abs(BUCKETS.indexOf(b) - BUCKETS.indexOf(bucket)) === 1);
    const res = await this.db.query(
      `UPDATE predictions
         SET status = 'scored', over_runs = $5, scored_at = now(),
             points = CASE WHEN bucket = $6 THEN 10 WHEN bucket = ANY($7::text[]) THEN 3 ELSE 0 END
       WHERE match_id = $1 AND cycle = $2 AND innings = $3 AND over = $4 AND status = 'pending'`,
      [matchId, cycle, innings, over, runs, bucket, adjacent],
    );
    return { cycle, innings, over, runs, bucket, scored: res.rowCount ?? 0 };
  }

  /** Overs that will never be bowled (innings ended early, or a reset) are voided, not scored. */
  async voidUnplayed(matchId: string, cycle: number, innings: number, afterOver: number): Promise<number> {
    const res = await this.db.query(
      `UPDATE predictions SET status = 'void', points = 0, scored_at = now()
       WHERE match_id = $1 AND cycle = $2 AND innings = $3 AND over > $4 AND status = 'pending'`,
      [matchId, cycle, innings, afterOver],
    );
    return res.rowCount ?? 0;
  }

  async voidCycle(matchId: string, cycle: number): Promise<number> {
    const res = await this.db.query(
      `UPDATE predictions SET status = 'void', points = 0, scored_at = now()
       WHERE match_id = $1 AND cycle = $2 AND status = 'pending'`,
      [matchId, cycle],
    );
    return res.rowCount ?? 0;
  }

  async leaderboard(matchId: string, limit = 20): Promise<LeaderboardEntry[]> {
    const { rows } = await this.db.query(
      `SELECT * FROM (
         SELECT u.id AS user_id, u.name, SUM(p.points)::int AS points,
                COUNT(*) FILTER (WHERE p.points = 10)::int AS exact, COUNT(*)::int AS scored,
                RANK() OVER (ORDER BY SUM(p.points) DESC, COUNT(*) FILTER (WHERE p.points = 10) DESC)::int AS rank
         FROM predictions p JOIN users u ON u.id = p.user_id
         WHERE p.match_id = $1 AND p.status = 'scored'
         GROUP BY u.id, u.name
       ) t ORDER BY rank, name LIMIT $2`,
      [matchId, limit],
    );
    return rows.map((r) => ({ rank: r.rank, userId: r.user_id, name: r.name, points: r.points, exact: r.exact, scored: r.scored }));
  }

  async rankOf(matchId: string, userId: string): Promise<LeaderboardEntry | null> {
    const { rows } = await this.db.query(
      `SELECT * FROM (
         SELECT u.id AS user_id, u.name, SUM(p.points)::int AS points,
                COUNT(*) FILTER (WHERE p.points = 10)::int AS exact, COUNT(*)::int AS scored,
                RANK() OVER (ORDER BY SUM(p.points) DESC, COUNT(*) FILTER (WHERE p.points = 10) DESC)::int AS rank
         FROM predictions p JOIN users u ON u.id = p.user_id
         WHERE p.match_id = $1 AND p.status = 'scored'
         GROUP BY u.id, u.name
       ) t WHERE user_id = $2`,
      [matchId, userId],
    );
    const r = rows[0];
    return r ? { rank: r.rank, userId: r.user_id, name: r.name, points: r.points, exact: r.exact, scored: r.scored } : null;
  }
}
