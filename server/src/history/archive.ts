import { IND_PAK_HISTORY } from './indPak.js';
import { CAREERS, IND_PAK_DETAIL } from './indPakDetail.js';
import { shotFor } from '../players/shot.js';
import type { Highlight } from '../players/stats.js';

/**
 * Past India v Pakistan T20Is, ball-level: both scorecards and every highlight, shaped exactly like
 * the live match's highlights so the same animated replays play them. Cricsheet records what
 * happened on each ball, not where the ball went, so the shot direction is derived (a stable hash),
 * as it is for the live match; the API marks it `basis: 'derived'`.
 */

interface ArchiveEvent {
  inn: number;
  over: string;
  team: string;
  batter: string;
  bowler: string;
  runsBat: number;
  type: 'four' | 'six' | 'wicket' | 'fifty' | 'winning';
  score: string;
  wicketType?: string;
  playerOut?: string;
  fielder?: string | null;
  dismissal?: string;
  milestone?: number;
  balls?: number;
}

const hash = (s: string) => [...s].reduce((h, c) => (Math.imul(h, 31) + c.charCodeAt(0)) >>> 0, 7);

function toHighlight(matchId: string, date: string, e: ArchiveEvent, i: number, result: string): Highlight {
  const seq = (hash(matchId) % 100000) * 1000 + i;
  const type = e.type === 'fifty' ? 'milestone' : e.type;
  const wicketType = e.type === 'wicket' ? (e.wicketType ?? null) : null;
  const title =
    e.type === 'six' ? `SIX! ${e.batter} off ${e.bowler}`
    : e.type === 'four' ? `FOUR! ${e.batter} off ${e.bowler}`
    : e.type === 'wicket' ? `WICKET! ${e.playerOut} ${wicketType === 'bowled' ? `bowled by ${e.bowler}` : wicketType === 'run out' ? 'run out' : `${wicketType}, bowled by ${e.bowler}`}`
    : e.type === 'fifty' ? `FIFTY for ${e.batter}`
    : `Winning runs: ${result}`;
  const commentary = e.type === 'wicket' ? (e.dismissal ?? null) : e.type === 'fifty' ? `${e.milestone} off ${e.balls} balls` : null;
  return {
    id: `${matchId}-${i}-${type}`,
    type,
    seq,
    cycle: 0,
    innings: e.inn,
    overBall: e.over,
    battingTeam: e.team,
    batter: e.batter,
    bowler: e.bowler,
    title,
    commentary,
    scoreAfter: `${e.score} (${e.over})`,
    runsBat: e.runsBat,
    wicketType,
    playerOut: e.playerOut ?? null,
    player: e.type === 'wicket' ? (e.playerOut ?? e.batter) : e.batter,
    shot: e.type === 'fifty' && e.runsBat === 0 ? null : shotFor({ seq, runsBat: e.runsBat, extrasType: null, wicketType }),
    ts: Date.parse(date),
  };
}

export function archiveMatch(id: string) {
  const m = IND_PAK_HISTORY.matches.find((x) => x.id === id);
  const d = IND_PAK_DETAIL[id] as { cards: unknown[]; events: ArchiveEvent[] } | undefined;
  if (!m || !d) return null;
  return {
    id,
    date: m.date,
    event: m.event,
    venue: m.venue,
    result: m.result,
    cards: d.cards,
    highlights: d.events.map((e, i) => toHighlight(id, m.date, e, i, m.result)),
  };
}

/** For each player, the meetings they batted or bowled in (from the full scorecards). */
export const APPEARANCES: Record<string, string[]> = {};
for (const [id, d] of Object.entries(IND_PAK_DETAIL) as Array<[string, { cards: Array<{ batting: Array<{ name: string }>; bowling: Array<{ name: string }> }> }]>) {
  const names = new Set(d.cards.flatMap((c) => [...c.batting, ...c.bowling].map((x) => x.name)));
  for (const n of names) (APPEARANCES[n] ??= []).push(id);
}

export const CAREER_NOTE = "Men's T20 internationals recorded in Cricsheet's archive (all opponents)";
export { CAREERS };
