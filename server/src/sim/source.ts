import { initialState as simInitial, oversString, resultText, step as simStep, type Delivery, type MatchState, type Rng, type StepResult, type WicketType } from './engine.js';
import { FICTIONAL_TEAMS, setSquads, squads, type Team } from './teams.js';
import { IND_PAK_2022, type RecordedRow } from './recordings/indPak2022.js';

/**
 * Where the demo match's deliveries come from.
 *  - 'simulated': the original random engine with fictional squads (the default; all tests use it).
 *  - a recorded real match: replays the real ball-by-ball data on a loop, through the same
 *    pipeline (sequencing, fencing, commentary, predictions...), so every feature works on it.
 */
export interface MatchSource {
  id: string;
  kind: 'simulated' | 'recorded';
  teams: [Team, Team];
  oversPerInnings: number | null; // null = use SIM_OVERS
  info: { title: string; event?: string; venue?: string; date?: string; toss?: string; playerOfMatch?: string; source?: string };
  initialState(cycle: number): MatchState;
  step(prev: MatchState, oversPerInnings: number, rng: Rng): StepResult;
}

export const SIMULATED: MatchSource = {
  id: 'simulated',
  kind: 'simulated',
  teams: FICTIONAL_TEAMS,
  oversPerInnings: null,
  info: { title: `${FICTIONAL_TEAMS[0].name} vs ${FICTIONAL_TEAMS[1].name}` },
  initialState: (cycle) => simInitial(cycle, FICTIONAL_TEAMS),
  step: (prev, overs, rng) => simStep(prev, overs, rng, FICTIONAL_TEAMS),
};

interface Recording {
  id: string;
  title: string;
  event: string;
  venue: string;
  date: string;
  toss: string;
  playerOfMatch: string;
  oversPerInnings: number;
  source: string;
  teams: Array<{ name: string; short: string; players: string[]; bowlers: string[] }>;
  innings: RecordedRow[][];
}

const KNOWN_WICKETS = new Set<WicketType>(['bowled', 'caught', 'lbw', 'run out', 'stumped', 'caught and bowled', 'hit wicket']);

/** Build a looping source from a recorded match. The first team in `teams` bats first. */
export function recordedSource(rec: Recording): MatchSource {
  const teams = rec.teams.map((t) => ({ name: t.name, short: t.short, players: t.players, bowlers: t.bowlers })) as [Team, Team];

  const fresh = (cycle: number, innings: 1 | 2, prev?: MatchState): MatchState => {
    const first = rec.innings[innings - 1][0];
    return {
      cycle,
      innings,
      battingIdx: (innings - 1) as 0 | 1,
      runs: 0,
      wickets: 0,
      legalBalls: 0,
      deliveries: 0,
      striker: first[1],
      nonStriker: first[2],
      nextBatter: 2,
      target: innings === 2 && prev ? prev.runs + 1 : null,
      inningsComplete: false,
      matchComplete: false,
      result: null,
      firstInnings: innings === 2 && prev ? { team: teams[0].name, runs: prev.runs, wickets: prev.wickets, overs: oversString(prev.legalBalls) } : null,
      recPos: 0,
    };
  };

  return {
    id: rec.id,
    kind: 'recorded',
    teams,
    oversPerInnings: rec.oversPerInnings,
    info: { title: rec.title, event: rec.event, venue: rec.venue, date: rec.date, toss: rec.toss, playerOfMatch: rec.playerOfMatch, source: rec.source },
    initialState: (cycle) => fresh(cycle, 1),
    step(prev) {
      const events: string[] = [];
      let s: MatchState = { ...prev };
      if (s.matchComplete) {
        s = fresh(s.cycle + 1, 1);
        events.push('match_start');
      } else if (s.inningsComplete) {
        s = fresh(s.cycle, 2, s);
      }
      // A state from another source (e.g. switching an existing match over) starts cleanly.
      // (as a new cycle, so its balls never mix with the old source's in one scorecard).
      if (s.recPos === undefined) {
        s = fresh(prev.cycle + 1, 1);
        if (!events.includes('match_start')) events.push('match_start');
      }
      if (s.deliveries === 0) events.push('innings_start');

      const rows = rec.innings[s.innings - 1];
      const r = rows[s.recPos!];
      const [over0, batter, nonStriker, bowler, runsBat, extrasType, extrasRuns, kind, playerOut, fielder] = r;
      const isLegal = extrasType !== 'wide' && extrasType !== 'noball';
      const wicketType = kind && KNOWN_WICKETS.has(kind as WicketType) ? (kind as WicketType) : kind ? 'caught' : null;
      const d: Delivery = {
        cycle: s.cycle,
        innings: s.innings,
        over: over0 + 1,
        ballInOver: (s.legalBalls % 6) + 1,
        battingTeam: teams[s.battingIdx].name,
        batter,
        nonStriker,
        bowler,
        runsBat,
        extrasType,
        extrasRuns,
        isLegal,
        wicketType,
        playerOut: kind ? playerOut : null,
        fielder: kind ? fielder : null,
      };
      if (runsBat === 4) events.push('four');
      if (runsBat === 6) events.push('six');
      if (kind) events.push('wicket');

      s.runs += runsBat + extrasRuns;
      s.deliveries += 1;
      if (isLegal) s.legalBalls += 1;
      if (kind) s.wickets += 1;
      s.recPos = s.recPos! + 1;

      const next = rows[s.recPos];
      if (next) {
        s.striker = next[1];
        s.nonStriker = next[2];
      }
      const overDone = isLegal && s.legalBalls % 6 === 0;
      if (overDone) events.push('over_complete');
      if (!next) {
        s.inningsComplete = true;
        events.push('innings_end');
        if (s.innings === 2) {
          s.matchComplete = true;
          s.result = resultText(s, teams);
          events.push('match_end');
        }
      }
      return { delivery: d, state: s, events };
    },
  };
}

export const SOURCES: Record<string, () => MatchSource> = {
  simulated: () => SIMULATED,
  'ind-pak-2022': () => recordedSource(IND_PAK_2022 as unknown as Recording),
};

let active: MatchSource = SIMULATED;

/** Select the demo match's source at boot; also switches the squads every module reads. */
export function useSource(id: string): MatchSource {
  const make = SOURCES[id];
  if (!make) throw new Error(`unknown match source "${id}" (known: ${Object.keys(SOURCES).join(', ')})`);
  active = make();
  setSquads(active.teams);
  return active;
}
export const matchSource = () => active;
export { squads };
