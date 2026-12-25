import type { Db } from '../db/pool.js';
import type { ScoreSnapshot } from '../sim/engine.js';
import type { BallLike } from '../score/compute.js';

export interface BallRow {
  match_id: string;
  seq: number;
  cycle: number;
  innings: number;
  over: number;
  ball_in_over: number;
  batting_team: string;
  batter: string;
  non_striker: string;
  bowler: string;
  runs_bat: number;
  extras_type: BallLike['extrasType'];
  extras_runs: number;
  is_legal: boolean;
  wicket_type: string | null;
  player_out: string | null;
  fielder?: string | null;
  score: ScoreSnapshot;
  events: string[];
  commentary: string | null;
  commentary_source: string | null;
  created_at: Date;
}

/** The wire format of a ball: identical over REST, WS replay and WS live. */
export interface BallMessage {
  type: 'ball';
  matchId: string;
  seq: number;
  cycle: number;
  innings: number;
  over: number;
  ballInOver: number;
  battingTeam: string;
  batter: string;
  nonStriker: string;
  bowler: string;
  runsBat: number;
  extrasType: BallLike['extrasType'];
  extrasRuns: number;
  runs: number;
  isLegal: boolean;
  wicket: { type: string; playerOut: string; fielder?: string | null } | null;
  events: string[];
  commentary: string | null;
  commentarySource: string | null;
  score: ScoreSnapshot;
  ts: number;
}

export function toBallMessage(r: BallRow): BallMessage {
  return {
    type: 'ball',
    matchId: r.match_id,
    seq: r.seq,
    cycle: r.cycle,
    innings: r.innings,
    over: r.over,
    ballInOver: r.ball_in_over,
    battingTeam: r.batting_team,
    batter: r.batter,
    nonStriker: r.non_striker,
    bowler: r.bowler,
    runsBat: r.runs_bat,
    extrasType: r.extras_type,
    extrasRuns: r.extras_runs,
    runs: r.runs_bat + r.extras_runs,
    isLegal: r.is_legal,
    wicket: r.wicket_type && r.player_out ? { type: r.wicket_type, playerOut: r.player_out, fielder: r.fielder ?? null } : null,
    events: r.events,
    commentary: r.commentary,
    commentarySource: r.commentary_source,
    score: r.score,
    ts: r.created_at.getTime(),
  };
}

export const toBallLike = (b: BallMessage): BallLike => ({
  over: b.over,
  isLegal: b.isLegal,
  runsBat: b.runsBat,
  extrasType: b.extrasType,
  extrasRuns: b.extrasRuns,
  batter: b.batter,
  nonStriker: b.nonStriker,
  bowler: b.bowler,
  wicketType: b.wicket?.type ?? null,
  playerOut: b.wicket?.playerOut ?? null,
  fielder: b.wicket?.fielder ?? null,
});

export interface MatchRow {
  id: string;
  title: string;
  team_a: string;
  team_b: string;
  status: string;
  overs_per_innings: number;
  last_seq: number;
  cycle: number;
  innings: number;
  current_over: number;
  innings_complete: boolean;
}

const MATCH_COLS = 'id, title, team_a, team_b, status, overs_per_innings, last_seq, cycle, innings, current_over, innings_complete';

export async function getMatch(db: Db, id: string): Promise<MatchRow | null> {
  const { rows } = await db.query<MatchRow>(`SELECT ${MATCH_COLS} FROM matches WHERE id = $1`, [id]);
  return rows[0] ?? null;
}

export async function listMatches(db: Db): Promise<MatchRow[]> {
  const { rows } = await db.query<MatchRow>(`SELECT ${MATCH_COLS} FROM matches ORDER BY created_at`);
  return rows;
}

export async function getBallsSince(db: Db, matchId: string, since: number, limit: number): Promise<BallMessage[]> {
  const { rows } = await db.query<BallRow>('SELECT * FROM balls WHERE match_id = $1 AND seq > $2 ORDER BY seq ASC LIMIT $3', [matchId, since, limit]);
  return rows.map(toBallMessage);
}

export async function getLatestBall(db: Db, matchId: string): Promise<BallMessage | null> {
  const { rows } = await db.query<BallRow>('SELECT * FROM balls WHERE match_id = $1 ORDER BY seq DESC LIMIT 1', [matchId]);
  return rows[0] ? toBallMessage(rows[0]) : null;
}

export async function getInningsBalls(db: Db, matchId: string, cycle: number, innings: number): Promise<BallMessage[]> {
  const { rows } = await db.query<BallRow>('SELECT * FROM balls WHERE match_id = $1 AND cycle = $2 AND innings = $3 ORDER BY seq ASC', [matchId, cycle, innings]);
  return rows.map(toBallMessage);
}
