import type { Db } from '../db/pool.js';
import { getInningsBalls, getLatestBall, getMatch, toBallLike, type BallMessage, type MatchRow } from '../matches/repo.js';
import { computeScore, formatOvers, type Scorecard } from '../score/compute.js';
import { otherTeamName } from '../sim/teams.js';
import { matchSource } from '../sim/source.js';

/**
 * The "receipts" layer shared by Ask the match, innings summaries and the catch-up recap.
 *
 * Every statement the AI may make must be backed by a Fact computed here from stored
 * deliveries. Each fact has a stable id the model must cite, and the set of numbers it
 * contains; a verifier rejects any answer whose numbers are not in the cited facts.
 */
export interface Fact {
  id: string;
  label: string;
  value: string;
  nums: number[];
}

export interface InningsContext {
  innings: number;
  battingTeam: string;
  bowlingTeam: string;
  balls: BallMessage[];
  card: Scorecard;
}

export interface MatchContext {
  match: MatchRow;
  latest: BallMessage | null;
  cycle: number;
  innings: InningsContext[];
}

const otherTeam = otherTeamName;

export function buildInnings(innings: number, balls: BallMessage[]): InningsContext | null {
  if (!balls.length) return null;
  return { innings, battingTeam: balls[0].battingTeam, bowlingTeam: otherTeam(balls[0].battingTeam), balls, card: computeScore(balls.map(toBallLike)) };
}

export async function loadContext(db: Db, matchId: string, cycleOverride?: number): Promise<MatchContext | null> {
  const match = await getMatch(db, matchId);
  if (!match) return null;
  const newest = await getLatestBall(db, matchId);
  const cycle = cycleOverride ?? newest?.cycle ?? match.cycle;
  const [b1, b2] = await Promise.all([getInningsBalls(db, matchId, cycle, 1), getInningsBalls(db, matchId, cycle, 2)]);
  const innings = [buildInnings(1, b1), buildInnings(2, b2)].filter((x): x is InningsContext => !!x);
  // For an older cycle, "latest" is that cycle's final ball.
  const latest = newest && newest.cycle === cycle ? newest : innings.at(-1)?.balls.at(-1) ?? null;
  return { match, latest, cycle, innings };
}

const WORD_NUMBERS: Record<string, number> = {
  two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12,
  fifteen: 15, twenty: 20, thirty: 30, forty: 40, fifty: 50, hundred: 100, century: 100,
};

/** Numbers stated in text: digits plus unambiguous number words ("one" is skipped: "the one who..."). */
export function numbersIn(text: string): number[] {
  const out: number[] = [];
  for (const m of text.matchAll(/\d+(?:\.\d+)?/g)) out.push(Number(m[0]));
  for (const w of text.toLowerCase().match(/[a-z]+/g) ?? []) if (w in WORD_NUMBERS) out.push(WORD_NUMBERS[w]);
  return out;
}

/** Numbers (digits only) in a string, e.g. "34/2 (3.4 ov)" -> [34, 2, 3.4, 3, 4]. */
export function digitsIn(text: string): number[] {
  const out: number[] = [];
  for (const m of text.matchAll(/\d+(?:\.\d+)?/g)) {
    out.push(Number(m[0]));
    if (m[0].includes('.')) for (const part of m[0].split('.')) out.push(Number(part));
  }
  return out;
}

export function describeBall(b: BallMessage): string {
  const at = `${b.over - 1}.${b.ballInOver}`;
  if (b.wicket) return `${at}: WICKET, ${b.wicket.playerOut} ${b.wicket.type === 'run out' ? 'run out' : `${b.wicket.type}, bowler ${b.bowler}`}`;
  if (b.extrasType === 'wide') return `${at}: wide from ${b.bowler}, ${b.extrasRuns} extra`;
  if (b.extrasType === 'noball') return `${at}: no-ball from ${b.bowler}, ${b.runsBat} off the bat`;
  if (b.extrasType === 'legbye' || b.extrasType === 'bye') return `${at}: ${b.extrasRuns} ${b.extrasType}`;
  return `${at}: ${b.bowler} to ${b.batter}, ${b.runsBat === 0 ? 'no run' : b.runsBat === 4 ? 'FOUR' : b.runsBat === 6 ? 'SIX' : `${b.runsBat} run${b.runsBat === 1 ? '' : 's'}`}`;
}

export function dismissalText(how: string | null, out: boolean) {
  if (!out) return 'not out';
  return how ?? 'out';
}

export function topScorer(card: Scorecard) {
  return [...card.batters].filter((b) => b.balls > 0 || b.out).sort((a, b) => b.runs - a.runs || a.balls - b.balls)[0] ?? null;
}

export function bestBowler(card: Scorecard) {
  return [...card.bowlers].filter((b) => b.legalBalls > 0).sort((a, b) => b.wickets - a.wickets || a.runs - b.runs)[0] ?? null;
}

/** Runs and balls since the last wicket in an innings. */
export function currentPartnership(inn: InningsContext) {
  let runs = 0;
  let balls = 0;
  for (let i = inn.balls.length - 1; i >= 0; i--) {
    const b = inn.balls[i];
    if (b.wicket) break;
    runs += b.runs;
    if (b.isLegal) balls++;
  }
  return { runs, balls };
}

export function buildFacts(ctx: MatchContext): Fact[] {
  const facts: Fact[] = [];
  const add = (label: string, value: string) => {
    facts.push({ id: `F${facts.length + 1}`, label, value, nums: [...digitsIn(`${label} ${value}`), ...numbersIn(`${label} ${value}`)] });
  };
  const { match, latest } = ctx;
  const s = latest?.score;

  const src = matchSource();
  if (src.kind === 'recorded') {
    add('Match', `${match.team_a} vs ${match.team_b}, ${match.overs_per_innings} overs per innings: a replay of the real ${src.info.event} at ${src.info.venue} on ${src.info.date}, ball by ball (replay ${ctx.cycle} of a continuous loop)`);
    if (src.info.toss) add('Toss', src.info.toss);
  } else {
    add('Match', `${match.team_a} vs ${match.team_b}, ${match.overs_per_innings} overs per innings (simulated demo match, game ${ctx.cycle} of a continuous loop)`);
  }
  if (!s) {
    add('Status', 'No deliveries bowled yet');
    return facts;
  }

  if (s.result) add('Result', s.result);
  else if (s.inningsComplete && s.innings === 1) add('Status', `Innings break: ${s.battingTeam} finished on ${s.runs}/${s.wickets}; ${s.bowlingTeam} need ${s.runs + 1} to win`);
  else add('Current score', `${s.battingTeam} ${s.runs}/${s.wickets} after ${s.overs} overs (innings ${s.innings}), run rate ${s.runRate}`);

  if (s.innings === 2 && s.target) {
    add('Chase', s.matchComplete
      ? `${s.battingTeam} were chasing ${s.target}`
      : `${s.battingTeam} need ${s.runsNeeded} runs from ${s.ballsRemaining} balls to reach the target of ${s.target}, required run rate ${s.requiredRunRate ?? 0}`);
  }
  if (s.firstInnings && s.innings === 2) add('First innings', `${s.bowlingTeam} scored ${s.firstInnings.runs}/${s.firstInnings.wickets}`);

  if (latest && !s.inningsComplete) {
    const inn = ctx.innings.find((i) => i.innings === latest.innings);
    const bat = (n: string) => inn?.card.batters.find((b) => b.name === n);
    const striker = bat(latest.batter);
    const non = bat(latest.nonStriker);
    const bowl = inn?.card.bowlers.find((b) => b.name === latest.bowler);
    add('At the crease', `${latest.batter}${striker ? ` ${striker.runs} (${striker.balls})` : ''} and ${latest.nonStriker}${non ? ` ${non.runs} (${non.balls})` : ''}; bowling: ${latest.bowler}${bowl ? ` ${bowl.wickets}/${bowl.runs} in ${bowl.overs} overs` : ''}`);
    if (inn) {
      const p = currentPartnership(inn);
      add('Current partnership', `${p.runs} runs off ${p.balls} balls`);
      const thisOver = inn.balls.filter((b) => b.over === latest.over);
      add(`Over ${latest.over} so far`, `${thisOver.reduce((t, b) => t + b.runs, 0)} runs from ${thisOver.filter((b) => b.isLegal).length} legal balls`);
    }
  }
  if (latest) add('Last ball', describeBall(latest));

  for (const inn of ctx.innings) {
    const c = inn.card;
    const tag = `innings ${inn.innings}, ${inn.battingTeam}`;
    const fours = c.batters.reduce((t, b) => t + b.fours, 0);
    const sixes = c.batters.reduce((t, b) => t + b.sixes, 0);
    add(`Innings ${inn.innings} total`, `${inn.battingTeam} ${c.runs}/${c.wickets} in ${c.overs} overs, run rate ${c.runRate}`);
    add(`Innings ${inn.innings} boundaries`, `${fours} fours and ${sixes} sixes`);
    add(`Innings ${inn.innings} extras`, `${c.extras.total} (wides ${c.extras.wides}, no-balls ${c.extras.noBalls}, leg-byes ${c.extras.legByes}, byes ${c.extras.byes})`);
    const ts = topScorer(c);
    if (ts) add(`Top scorer, ${tag}`, `${ts.name} ${ts.runs} off ${ts.balls} balls`);
    const bb = bestBowler(c);
    if (bb) add(`Best bowler, innings ${inn.innings} (${inn.bowlingTeam})`, `${bb.name} ${bb.wickets}/${bb.runs} in ${bb.overs} overs`);
    for (const b of c.batters) {
      if (b.balls === 0 && !b.out) continue;
      add(`Batting: ${b.name} (${tag})`, `${b.runs} runs off ${b.balls} balls, ${b.fours} fours, ${b.sixes} sixes, strike rate ${b.strikeRate}, ${dismissalText(b.dismissal, b.out)}`);
    }
    for (const b of c.bowlers) {
      add(`Bowling: ${b.name} (${inn.bowlingTeam}, innings ${inn.innings})`, `${b.overs} overs, ${b.runs} runs, ${b.wickets} wickets, economy ${b.economy}, wides ${b.wides}, no-balls ${b.noBalls}`);
    }
    add(`Fall of wickets, innings ${inn.innings}`, c.fallOfWickets.length ? c.fallOfWickets.map((f) => `${f.runs}/${f.wicket} ${f.player} (${f.overs} ov)`).join('; ') : 'no wickets');
    add(`Runs per over, innings ${inn.innings}`, c.overRuns.map((o) => `over ${o.over}: ${o.runs}${o.wickets ? ` (${o.wickets} wkt)` : ''}`).join(', '));
    const best = [...c.overRuns].sort((a, b) => b.runs - a.runs)[0];
    if (best) add(`Most expensive over, innings ${inn.innings}`, `over ${best.over}: ${best.runs} runs`);
  }
  return facts;
}

export const factText = (f: Fact) => `${f.id} | ${f.label} | ${f.value}`;

export function oversOf(legalBalls: number) {
  return formatOvers(legalBalls);
}
