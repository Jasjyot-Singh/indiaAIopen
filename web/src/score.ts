// Client copy of server/src/score/compute.ts (pure, same rules). Lets the scorecard update on
// every ball from the live stream instead of every fan refetching it at each over end.
import type { Ball } from './types';

export interface BallLike {
  over: number;
  isLegal: boolean;
  runsBat: number;
  extrasType: 'wide' | 'noball' | 'legbye' | 'bye' | null;
  extrasRuns: number;
  batter: string;
  nonStriker?: string;
  bowler: string;
  wicketType: string | null;
  playerOut: string | null;
  fielder?: string | null;
}

export interface BatterLine {
  name: string;
  runs: number;
  balls: number;
  fours: number;
  sixes: number;
  strikeRate: number;
  out: boolean;
  dismissal: string | null;
}

export interface BowlerLine {
  name: string;
  legalBalls: number;
  overs: string;
  runs: number;
  wickets: number;
  economy: number;
  wides: number;
  noBalls: number;
}

export interface Scorecard {
  runs: number;
  wickets: number;
  legalBalls: number;
  overs: string;
  runRate: number;
  extras: { wides: number; noBalls: number; legByes: number; byes: number; total: number };
  batters: BatterLine[];
  bowlers: BowlerLine[];
  fallOfWickets: Array<{ wicket: number; runs: number; player: string; overs: string }>;
  overRuns: Array<{ over: number; runs: number; wickets: number }>;
}

const r2 = (n: number) => Math.round(n * 100) / 100;
export const formatOvers = (legal: number) => `${Math.floor(legal / 6)}.${legal % 6}`;

/** Scorecard wording for a dismissal, e.g. "c Rizwan b Shaheen", "st Karthik b Ashwin", "run out (Kohli)". */
export function dismissalOf(b: Pick<BallLike, 'wicketType' | 'bowler' | 'fielder'>): string {
  const f = b.fielder ?? null;
  switch (b.wicketType) {
    case 'run out': return f ? `run out (${f})` : 'run out';
    case 'bowled': return `b ${b.bowler}`;
    case 'lbw': return `lbw b ${b.bowler}`;
    case 'stumped': return f ? `st ${f} b ${b.bowler}` : `st b ${b.bowler}`;
    case 'caught and bowled': return `c & b ${b.bowler}`;
    case 'hit wicket': return `hit wicket b ${b.bowler}`;
    default: return f ? `c ${f} b ${b.bowler}` : `caught b ${b.bowler}`;
  }
}

export function computeScore(balls: readonly BallLike[]): Scorecard {
  let runs = 0;
  let wickets = 0;
  let legal = 0;
  const extras = { wides: 0, noBalls: 0, legByes: 0, byes: 0, total: 0 };
  const batters = new Map<string, BatterLine>();
  const bowlers = new Map<string, BowlerLine>();
  const fow: Scorecard['fallOfWickets'] = [];
  const overs = new Map<number, { over: number; runs: number; wickets: number }>();

  const bat = (name: string) => {
    let b = batters.get(name);
    if (!b) batters.set(name, (b = { name, runs: 0, balls: 0, fours: 0, sixes: 0, strikeRate: 0, out: false, dismissal: null }));
    return b;
  };
  const bowl = (name: string) => {
    let b = bowlers.get(name);
    if (!b) bowlers.set(name, (b = { name, legalBalls: 0, overs: '0.0', runs: 0, wickets: 0, economy: 0, wides: 0, noBalls: 0 }));
    return b;
  };

  for (const ball of balls) {
    const batter = bat(ball.batter);
    if (ball.nonStriker) bat(ball.nonStriker);
    const bowler = bowl(ball.bowler);
    const total = ball.runsBat + ball.extrasRuns;
    runs += total;

    const o = overs.get(ball.over) ?? { over: ball.over, runs: 0, wickets: 0 };
    o.runs += total;
    overs.set(ball.over, o);

    batter.runs += ball.runsBat;
    if (ball.runsBat === 4) batter.fours += 1;
    if (ball.runsBat === 6) batter.sixes += 1;
    if (ball.extrasType !== 'wide') batter.balls += 1;

    switch (ball.extrasType) {
      case 'wide':
        extras.wides += ball.extrasRuns;
        bowler.wides += ball.extrasRuns;
        bowler.runs += ball.extrasRuns;
        break;
      case 'noball':
        extras.noBalls += ball.extrasRuns;
        bowler.noBalls += ball.extrasRuns;
        bowler.runs += ball.extrasRuns;
        break;
      case 'legbye':
        extras.legByes += ball.extrasRuns;
        break;
      case 'bye':
        extras.byes += ball.extrasRuns;
        break;
    }
    bowler.runs += ball.runsBat;

    if (ball.isLegal) {
      legal += 1;
      bowler.legalBalls += 1;
    }

    if (ball.wicketType && ball.playerOut) {
      wickets += 1;
      o.wickets += 1;
      const out = bat(ball.playerOut);
      out.out = true;
      out.dismissal = dismissalOf(ball);
      if (ball.wicketType !== 'run out') bowler.wickets += 1;
      fow.push({ wicket: wickets, runs, player: ball.playerOut, overs: formatOvers(legal) });
    }
  }

  extras.total = extras.wides + extras.noBalls + extras.legByes + extras.byes;
  for (const b of batters.values()) b.strikeRate = b.balls ? r2((b.runs * 100) / b.balls) : 0;
  for (const b of bowlers.values()) {
    b.overs = formatOvers(b.legalBalls);
    b.economy = b.legalBalls ? r2((b.runs * 6) / b.legalBalls) : 0;
  }

  return {
    runs,
    wickets,
    legalBalls: legal,
    overs: formatOvers(legal),
    runRate: legal ? r2((runs * 6) / legal) : 0,
    extras,
    batters: [...batters.values()],
    bowlers: [...bowlers.values()],
    fallOfWickets: fow,
    overRuns: [...overs.values()].sort((a, b) => a.over - b.over),
  };
}

export const toBallLike = (b: Ball): BallLike => ({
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
