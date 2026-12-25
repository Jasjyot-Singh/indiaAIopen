import { TEAMS, bowlersOf, type Team } from './teams.js';

export type ExtrasType = 'wide' | 'noball' | 'legbye' | 'bye';
export type WicketType = 'bowled' | 'caught' | 'lbw' | 'run out' | 'stumped' | 'caught and bowled' | 'hit wicket';

export interface MatchState {
  cycle: number;
  innings: 1 | 2;
  battingIdx: 0 | 1;
  runs: number;
  wickets: number;
  legalBalls: number;
  deliveries: number; // all deliveries this innings, including extras
  striker: string;
  nonStriker: string;
  nextBatter: number; // index into batting order
  target: number | null;
  inningsComplete: boolean;
  matchComplete: boolean;
  result: string | null;
  firstInnings: { team: string; runs: number; wickets: number; overs: string } | null;
  /** Recorded matches only: index of the next delivery in this innings. */
  recPos?: number;
}

export interface Delivery {
  cycle: number;
  innings: 1 | 2;
  over: number; // 1-based
  ballInOver: number; // 1-6; an illegal delivery repeats the index of the ball still to come
  battingTeam: string;
  batter: string;
  nonStriker: string;
  bowler: string;
  runsBat: number;
  extrasType: ExtrasType | null;
  extrasRuns: number;
  isLegal: boolean;
  wicketType: WicketType | null;
  playerOut: string | null;
  /** Catcher / stumper / run-out fielder, when the source knows it (recorded matches). */
  fielder?: string | null;
}

export interface ScoreSnapshot {
  cycle: number;
  innings: 1 | 2;
  battingTeam: string;
  bowlingTeam: string;
  runs: number;
  wickets: number;
  legalBalls: number;
  overs: string;
  runRate: number;
  target: number | null;
  runsNeeded: number | null;
  ballsRemaining: number;
  requiredRunRate: number | null;
  firstInnings: MatchState['firstInnings'];
  inningsComplete: boolean;
  matchComplete: boolean;
  result: string | null;
}

export type Rng = () => number;

export const oversString = (legalBalls: number) => `${Math.floor(legalBalls / 6)}.${legalBalls % 6}`;
export const round2 = (n: number) => Math.round(n * 100) / 100;
export const runRate = (runs: number, legalBalls: number) => (legalBalls === 0 ? 0 : round2((runs * 6) / legalBalls));

function newInnings(cycle: number, innings: 1 | 2, battingIdx: 0 | 1, teams: [Team, Team]): MatchState {
  const order = teams[battingIdx].players;
  return {
    cycle,
    innings,
    battingIdx,
    runs: 0,
    wickets: 0,
    legalBalls: 0,
    deliveries: 0,
    striker: order[0],
    nonStriker: order[1],
    nextBatter: 2,
    target: null,
    inningsComplete: false,
    matchComplete: false,
    result: null,
    firstInnings: null,
  };
}

export function initialState(cycle = 1, teams: [Team, Team] = TEAMS): MatchState {
  // Alternate which side bats first each cycle so the demo has variety.
  return newInnings(cycle, 1, ((cycle - 1) % 2) as 0 | 1, teams);
}

type Outcome =
  | { kind: 'runs'; runs: number }
  | { kind: 'wicket'; type: WicketType }
  | { kind: 'wide' }
  | { kind: 'noball'; runs: number }
  | { kind: 'legbye' };

// Rough T20 distribution (percent): dot 33, 1 30, 2 8, 3 1, 4 11, 6 5, W 5, wd 4, nb 1, lb 2.
const TABLE: Array<[number, (rng: Rng) => Outcome]> = [
  [33, () => ({ kind: 'runs', runs: 0 })],
  [30, () => ({ kind: 'runs', runs: 1 })],
  [8, () => ({ kind: 'runs', runs: 2 })],
  [1, () => ({ kind: 'runs', runs: 3 })],
  [11, () => ({ kind: 'runs', runs: 4 })],
  [5, () => ({ kind: 'runs', runs: 6 })],
  [5, (rng) => ({ kind: 'wicket', type: pickWicket(rng()) })],
  [4, () => ({ kind: 'wide' })],
  [1, (rng) => ({ kind: 'noball', runs: pickNoBallRuns(rng()) })],
  [2, () => ({ kind: 'legbye' })],
];

function pickWicket(r: number): WicketType {
  if (r < 0.25) return 'bowled';
  if (r < 0.75) return 'caught';
  if (r < 0.9) return 'lbw';
  return 'run out';
}
function pickNoBallRuns(r: number): number {
  if (r < 0.5) return 0;
  if (r < 0.8) return 1;
  if (r < 0.95) return 4;
  return 6;
}

export function sampleOutcome(rng: Rng): Outcome {
  let roll = rng() * 100;
  for (const [weight, make] of TABLE) {
    if (roll < weight) return make(rng);
    roll -= weight;
  }
  return { kind: 'runs', runs: 0 };
}

export function snapshot(s: MatchState, oversPerInnings: number, teams: [Team, Team] = TEAMS): ScoreSnapshot {
  const ballsRemaining = Math.max(0, oversPerInnings * 6 - s.legalBalls);
  const runsNeeded = s.target === null ? null : Math.max(0, s.target - s.runs);
  return {
    cycle: s.cycle,
    innings: s.innings,
    battingTeam: teams[s.battingIdx].name,
    bowlingTeam: teams[1 - s.battingIdx].name,
    runs: s.runs,
    wickets: s.wickets,
    legalBalls: s.legalBalls,
    overs: oversString(s.legalBalls),
    runRate: runRate(s.runs, s.legalBalls),
    target: s.target,
    runsNeeded,
    ballsRemaining,
    requiredRunRate: runsNeeded === null || s.inningsComplete ? null : ballsRemaining === 0 ? null : round2((runsNeeded * 6) / ballsRemaining),
    firstInnings: s.firstInnings,
    inningsComplete: s.inningsComplete,
    matchComplete: s.matchComplete,
    result: s.result,
  };
}

export interface StepResult {
  delivery: Delivery;
  state: MatchState;
  events: string[];
}

/**
 * Bowl one delivery. Pure: same state + same rng sequence => same result.
 * Transitions (innings break, new match cycle) happen at the start of the next
 * call so there is never a gap longer than one tick in the feed.
 */
export function step(prev: MatchState, oversPerInnings: number, rng: Rng, teams: [Team, Team] = TEAMS): StepResult {
  const events: string[] = [];
  let s: MatchState = { ...prev };

  if (s.matchComplete) {
    s = initialState(s.cycle + 1, teams);
    events.push('match_start');
  } else if (s.inningsComplete) {
    const first = { team: teams[s.battingIdx].name, runs: s.runs, wickets: s.wickets, overs: oversString(s.legalBalls) };
    s = newInnings(s.cycle, 2, (1 - s.battingIdx) as 0 | 1, teams);
    s.target = first.runs + 1;
    s.firstInnings = first;
  }
  if (s.deliveries === 0) events.push('innings_start');

  const battingTeam = teams[s.battingIdx];
  const bowlingTeam = teams[1 - s.battingIdx];
  const over = Math.floor(s.legalBalls / 6) + 1;
  const ballInOver = (s.legalBalls % 6) + 1;
  const bowlers = bowlersOf(bowlingTeam);
  const bowler = bowlers[(over - 1) % bowlers.length];

  const outcome = sampleOutcome(rng);
  const d: Delivery = {
    cycle: s.cycle,
    innings: s.innings,
    over,
    ballInOver,
    battingTeam: battingTeam.name,
    batter: s.striker,
    nonStriker: s.nonStriker,
    bowler,
    runsBat: 0,
    extrasType: null,
    extrasRuns: 0,
    isLegal: true,
    wicketType: null,
    playerOut: null,
  };

  let rotate = false;
  switch (outcome.kind) {
    case 'runs':
      d.runsBat = outcome.runs;
      rotate = outcome.runs % 2 === 1;
      if (outcome.runs === 4) events.push('four');
      if (outcome.runs === 6) events.push('six');
      break;
    case 'wide':
      d.extrasType = 'wide';
      d.extrasRuns = 1;
      d.isLegal = false;
      break;
    case 'noball':
      d.extrasType = 'noball';
      d.extrasRuns = 1;
      d.runsBat = outcome.runs;
      d.isLegal = false;
      rotate = outcome.runs % 2 === 1;
      if (outcome.runs === 4) events.push('four');
      if (outcome.runs === 6) events.push('six');
      break;
    case 'legbye':
      d.extrasType = 'legbye';
      d.extrasRuns = 1;
      rotate = true;
      break;
    case 'wicket':
      d.wicketType = outcome.type;
      d.playerOut = s.striker;
      events.push('wicket');
      break;
  }

  s.runs += d.runsBat + d.extrasRuns;
  s.deliveries += 1;
  if (d.isLegal) s.legalBalls += 1;

  if (d.wicketType) {
    s.wickets += 1;
    if (s.wickets < 10) {
      s.striker = battingTeam.players[s.nextBatter];
      s.nextBatter += 1;
    }
  }
  if (rotate) [s.striker, s.nonStriker] = [s.nonStriker, s.striker];

  const maxBalls = oversPerInnings * 6;
  const chased = s.innings === 2 && s.target !== null && s.runs >= s.target;
  const overDone = d.isLegal && s.legalBalls % 6 === 0;
  const inningsDone = s.wickets >= 10 || s.legalBalls >= maxBalls || chased;

  if (overDone) events.push('over_complete');
  if (overDone && !inningsDone) [s.striker, s.nonStriker] = [s.nonStriker, s.striker];

  if (inningsDone) {
    s.inningsComplete = true;
    events.push('innings_end');
    if (s.innings === 2) {
      s.matchComplete = true;
      s.result = resultText(s, teams);
      events.push('match_end');
    }
  }

  return { delivery: d, state: s, events };
}

export function resultText(s: MatchState, teams: [Team, Team]): string {
  const batting = teams[s.battingIdx].name;
  const fielding = teams[1 - s.battingIdx].name;
  const target = s.target!;
  if (s.runs >= target) {
    const w = 10 - s.wickets;
    return `${batting} won by ${w} wicket${w === 1 ? '' : 's'}`;
  }
  if (s.runs === target - 1) return 'Match tied';
  const r = target - 1 - s.runs;
  return `${fielding} won by ${r} run${r === 1 ? '' : 's'}`;
}

/** Deterministic PRNG for tests (mulberry32). */
export function seededRng(seed: number): Rng {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
