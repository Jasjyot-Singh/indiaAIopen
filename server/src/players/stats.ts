import type { BallMessage } from '../matches/repo.js';
import { toBallLike } from '../matches/repo.js';
import { computeScore, formatOvers } from '../score/compute.js';
import { bowlersOf, squads } from '../sim/teams.js';
import { shotFor, type Shot } from './shot.js';

/**
 * Player profiles and the highlights reel, computed from stored deliveries only.
 *
 * Every number comes from the same `computeScore` that draws the scorecard, applied to
 * each innings in the retained window (the demo keeps the last ~20 games), so a profile
 * can never disagree with a scorecard.
 */

export const MILESTONES = [30, 50, 100] as const;

export interface BattingInnings {
  cycle: number;
  innings: number;
  runs: number;
  balls: number;
  fours: number;
  sixes: number;
  out: boolean;
  dismissal: string | null;
  live: boolean;
}

export interface BowlingInnings {
  cycle: number;
  innings: number;
  legalBalls: number;
  runs: number;
  wickets: number;
}

export interface PlayerProfile {
  name: string;
  team: string;
  short: string;
  role: 'Batter' | 'Bowler';
  battingPosition: number;
  games: number;
  batting: {
    innings: number;
    notOuts: number;
    runs: number;
    balls: number;
    average: number | null;
    strikeRate: number;
    fours: number;
    sixes: number;
    highest: { runs: number; notOut: boolean; cycle: number } | null;
    thirties: number;
    fifties: number;
    hundreds: number;
    ducks: number;
    dismissals: Record<string, number>;
    form: BattingInnings[];
  };
  bowling: {
    innings: number;
    legalBalls: number;
    overs: string;
    runs: number;
    wickets: number;
    economy: number | null;
    average: number | null;
    strikeRate: number | null;
    best: { wickets: number; runs: number; cycle: number } | null;
    threeFors: number;
    dots: number;
    dotPct: number | null;
    foursConceded: number;
    sixesConceded: number;
    wides: number;
    noBalls: number;
    form: BowlingInnings[];
  };
  wagonWheel: Array<{ angle: number; distance: number; runs: number }>;
}

export type HighlightType = 'six' | 'four' | 'wicket' | 'milestone' | 'winning';

export interface Highlight {
  id: string;
  type: HighlightType;
  seq: number;
  cycle: number;
  innings: number;
  overBall: string;
  battingTeam: string;
  batter: string;
  bowler: string;
  title: string;
  commentary: string | null;
  scoreAfter: string;
  runsBat: number;
  wicketType: string | null;
  playerOut: string | null;
  /** Player the moment belongs to (the batter, or the bowler for a bowling milestone). */
  player: string;
  shot: Shot | null;
  ts: number;
}

export interface StatsWindow {
  fromCycle: number | null;
  toCycle: number | null;
  games: number;
  completeGames: number;
  balls: number;
  lastSeq: number;
}

const r1 = (n: number) => Math.round(n * 10) / 10;
const r2 = (n: number) => Math.round(n * 100) / 100;

export const allPlayerMeta = () => squads().flatMap((t) => t.players.map((name, i) => ({ name, team: t.name, short: t.short, position: i + 1, bowls: bowlersOf(t).includes(name) })));

export function findPlayer(name: string) {
  const n = name.trim().toLowerCase();
  return allPlayerMeta().find((p) => p.name.toLowerCase() === n) ?? null;
}

/** "caught b X" / "b X" / "lbw b X" / "run out" (computeScore's wording) -> dismissal kind. */
export function howOut(dismissal: string | null): string {
  const d = dismissal ?? '';
  if (d.startsWith('run out')) return 'run out';
  if (d.startsWith('lbw')) return 'lbw';
  if (d.startsWith('caught') || d.startsWith('c ')) return 'caught';
  if (d.startsWith('st ')) return 'stumped';
  if (d.startsWith('hit wicket')) return 'hit wicket';
  if (d.startsWith('b ')) return 'bowled';
  return 'other';
}

function groupInnings(balls: BallMessage[]): BallMessage[][] {
  const groups = new Map<string, BallMessage[]>();
  for (const b of balls) {
    const k = `${b.cycle}:${b.innings}`;
    let g = groups.get(k);
    if (!g) groups.set(k, (g = []));
    g.push(b);
  }
  return [...groups.values()];
}

export function statsWindow(balls: BallMessage[]): StatsWindow {
  const cycles = [...new Set(balls.map((b) => b.cycle))].sort((a, b) => a - b);
  const complete = new Set(balls.filter((b) => b.score.matchComplete).map((b) => b.cycle));
  return {
    fromCycle: cycles[0] ?? null,
    toCycle: cycles.at(-1) ?? null,
    games: cycles.length,
    completeGames: complete.size,
    balls: balls.length,
    lastSeq: balls.at(-1)?.seq ?? 0,
  };
}

/** Profiles for all 22 players over the given balls (ordered by seq). */
export function buildProfiles(balls: BallMessage[]): Map<string, PlayerProfile> {
  const games = new Set(balls.map((b) => b.cycle)).size;
  const bat = new Map<string, BattingInnings[]>();
  const bowl = new Map<string, BowlingInnings[]>();
  const extra = new Map<string, { dots: number; fours: number; sixes: number; wides: number; noBalls: number }>();
  const wheel = new Map<string, PlayerProfile['wagonWheel']>();

  for (const inn of groupInnings(balls)) {
    const { cycle, innings } = inn[0];
    const live = !inn.at(-1)!.score.inningsComplete;
    const card = computeScore(inn.map(toBallLike));
    for (const b of card.batters) {
      if (b.balls === 0 && !b.out) continue; // same rule as the scorecard: didn't face, didn't bat
      const list = bat.get(b.name) ?? [];
      list.push({ cycle, innings, runs: b.runs, balls: b.balls, fours: b.fours, sixes: b.sixes, out: b.out, dismissal: b.dismissal, live: live && !b.out });
      bat.set(b.name, list);
    }
    for (const b of card.bowlers) {
      if (b.legalBalls === 0 && b.runs === 0) continue;
      const list = bowl.get(b.name) ?? [];
      list.push({ cycle, innings, legalBalls: b.legalBalls, runs: b.runs, wickets: b.wickets });
      bowl.set(b.name, list);
    }
    for (const b of inn) {
      const e = extra.get(b.bowler) ?? { dots: 0, fours: 0, sixes: 0, wides: 0, noBalls: 0 };
      // A dot for the bowler: a legal ball with nothing charged to them (byes and leg-byes aren't).
      if (b.isLegal && b.runsBat === 0 && (b.extrasType === null || b.extrasType === 'legbye' || b.extrasType === 'bye')) e.dots++;
      if (b.runsBat === 4) e.fours++;
      if (b.runsBat === 6) e.sixes++;
      if (b.extrasType === 'wide') e.wides++;
      if (b.extrasType === 'noball') e.noBalls++;
      extra.set(b.bowler, e);
      if (b.runsBat > 0) {
        const shot = shotFor({ seq: b.seq, runsBat: b.runsBat, extrasType: b.extrasType, commentary: b.commentary });
        if (shot) {
          const w = wheel.get(b.batter) ?? [];
          w.push({ angle: shot.angle, distance: shot.distance, runs: b.runsBat });
          wheel.set(b.batter, w);
        }
      }
    }
  }

  const out = new Map<string, PlayerProfile>();
  for (const p of allPlayerMeta()) {
    const bi = bat.get(p.name) ?? [];
    const bw = bowl.get(p.name) ?? [];
    const ex = extra.get(p.name) ?? { dots: 0, fours: 0, sixes: 0, wides: 0, noBalls: 0 };
    const runs = bi.reduce((t, i) => t + i.runs, 0);
    const ballsFaced = bi.reduce((t, i) => t + i.balls, 0);
    const outs = bi.filter((i) => i.out).length;
    const dismissals: Record<string, number> = {};
    for (const i of bi) if (i.out) {
      dismissals[howOut(i.dismissal)] = (dismissals[howOut(i.dismissal)] ?? 0) + 1;
    }
    const top = [...bi].sort((a, b) => b.runs - a.runs || Number(!b.out) - Number(!a.out) || a.balls - b.balls)[0];
    const legal = bw.reduce((t, i) => t + i.legalBalls, 0);
    const conceded = bw.reduce((t, i) => t + i.runs, 0);
    const wkts = bw.reduce((t, i) => t + i.wickets, 0);
    const best = [...bw].sort((a, b) => b.wickets - a.wickets || a.runs - b.runs)[0];

    out.set(p.name, {
      name: p.name,
      team: p.team,
      short: p.short,
      role: p.bowls ? 'Bowler' : 'Batter',
      battingPosition: p.position,
      games,
      batting: {
        innings: bi.length,
        notOuts: bi.length - outs,
        runs,
        balls: ballsFaced,
        average: outs ? r2(runs / outs) : null,
        strikeRate: ballsFaced ? r1((runs * 100) / ballsFaced) : 0,
        fours: bi.reduce((t, i) => t + i.fours, 0),
        sixes: bi.reduce((t, i) => t + i.sixes, 0),
        highest: top ? { runs: top.runs, notOut: !top.out, cycle: top.cycle } : null,
        thirties: bi.filter((i) => i.runs >= 30 && i.runs < 50).length,
        fifties: bi.filter((i) => i.runs >= 50 && i.runs < 100).length,
        hundreds: bi.filter((i) => i.runs >= 100).length,
        ducks: bi.filter((i) => i.out && i.runs === 0).length,
        dismissals,
        form: bi.slice(-5).reverse(),
      },
      bowling: {
        innings: bw.length,
        legalBalls: legal,
        overs: formatOvers(legal),
        runs: conceded,
        wickets: wkts,
        economy: legal ? r2((conceded * 6) / legal) : null,
        average: wkts ? r2(conceded / wkts) : null,
        strikeRate: wkts ? r1(legal / wkts) : null,
        best: best ? { wickets: best.wickets, runs: best.runs, cycle: best.cycle } : null,
        threeFors: bw.filter((i) => i.wickets >= 3).length,
        dots: ex.dots,
        dotPct: legal ? r1((ex.dots * 100) / legal) : null,
        foursConceded: ex.fours,
        sixesConceded: ex.sixes,
        wides: ex.wides,
        noBalls: ex.noBalls,
        form: bw.slice(-5).reverse(),
      },
      wagonWheel: (wheel.get(p.name) ?? []).slice(-150),
    });
  }
  return out;
}

const scoreText = (b: BallMessage) => `${b.score.runs}/${b.score.wickets} (${b.score.overs})`;

/** Every highlight in the window, newest first. One ball can produce two (a six that brings up a fifty). */
export function buildHighlights(balls: BallMessage[]): Highlight[] {
  const out: Highlight[] = [];
  const batRuns = new Map<string, number>(); // `${cycle}:${innings}:${batter}` -> runs so far
  const bowlWkts = new Map<string, number>();
  for (const b of balls) {
    const base = {
      seq: b.seq, cycle: b.cycle, innings: b.innings, overBall: `${b.over - 1}.${b.ballInOver}`, battingTeam: b.battingTeam,
      batter: b.batter, bowler: b.bowler, commentary: b.commentary, scoreAfter: scoreText(b), runsBat: b.runsBat,
      wicketType: b.wicket?.type ?? null, playerOut: b.wicket?.playerOut ?? null, ts: b.ts,
    };
    const shot = shotFor({ seq: b.seq, runsBat: b.runsBat, extrasType: b.extrasType, wicketType: b.wicket?.type, commentary: b.commentary });
    const add = (type: HighlightType, title: string, player: string) => out.push({ ...base, id: `${b.seq}-${type}`, type, title, player, shot });

    if (b.runsBat === 6) add('six', `SIX! ${b.batter} off ${b.bowler}`, b.batter);
    else if (b.runsBat === 4) add('four', `FOUR! ${b.batter} off ${b.bowler}`, b.batter);

    if (b.wicket) {
      const by = b.wicket.type === 'run out' ? 'run out' : `${b.wicket.type}, bowled by ${b.bowler}`;
      add('wicket', `WICKET! ${b.wicket.playerOut} ${b.wicket.type === 'bowled' ? `bowled by ${b.bowler}` : by}`, b.wicket.playerOut);
      if (b.wicket.type !== 'run out') {
        const k = `${b.cycle}:${b.innings}:${b.bowler}`;
        const w = (bowlWkts.get(k) ?? 0) + 1;
        bowlWkts.set(k, w);
        if (w === 3) add('milestone', `3 wickets for ${b.bowler}`, b.bowler);
      }
    }

    const k = `${b.cycle}:${b.innings}:${b.batter}`;
    const before = batRuns.get(k) ?? 0;
    const after = before + b.runsBat;
    batRuns.set(k, after);
    for (const m of MILESTONES) {
      if (before < m && after >= m) add('milestone', `${m === 100 ? 'CENTURY' : m === 50 ? 'FIFTY' : `${m} up`} for ${b.batter}`, b.batter);
    }

    if (b.events.includes('match_end') && b.innings === 2 && b.score.target !== null && b.score.runs >= b.score.target) {
      add('winning', `Winning runs: ${b.score.result ?? `${b.battingTeam} win`}`, b.batter);
    }
  }
  return out.reverse();
}
