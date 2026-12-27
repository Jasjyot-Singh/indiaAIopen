import type { Llm } from '../ai/llm.js';
import type { BallMessage } from '../matches/repo.js';
import type { ScoreSnapshot } from '../sim/engine.js';
import { describeBall, digitsIn } from '../ai/facts.js';
import { numbersIn } from '../ai/ask.js';

/**
 * "While You Were Away": a recap of exactly the balls a fan missed (seq > since).
 *
 * Built from the stored deliveries, so every number is exact. Segments follow the
 * innings boundaries (and match loops), so "Mumbai added 34/2, then Chennai's chase
 * began" reads correctly even across an innings break.
 */
export const CATCHUP_MAX_BALLS = 2000;

export interface CatchupMoment {
  seq: number;
  kind: 'wicket' | 'six' | 'four' | 'innings_end' | 'match_end';
  text: string;
  commentary: string | null;
  score: string;
}

export interface Catchup {
  since: number;
  toSeq: number;
  ballsMissed: number;
  truncated: boolean;
  minutesAway: number | null;
  headline: string;
  bullets: string[];
  moments: CatchupMoment[];
  stats: { runs: number; wickets: number; fours: number; sixes: number };
  scoreThen: ScoreSnapshot | null;
  scoreNow: ScoreSnapshot | null;
  source: 'ai' | 'template';
}

const scoreLine = (s: ScoreSnapshot) => `${s.battingTeam} ${s.runs}/${s.wickets} (${s.overs} ov)`;
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : w.endsWith('x') ? 'es' : 's'}`;

export function buildCatchup(since: number, balls: BallMessage[], truncated: boolean, before: BallMessage | null): Omit<Catchup, 'source'> {
  const last = balls.at(-1) ?? null;
  const stats = { runs: 0, wickets: 0, fours: 0, sixes: 0 };
  const moments: CatchupMoment[] = [];
  const bullets: string[] = [];

  // Segment by (cycle, innings).
  type Seg = { cycle: number; innings: number; team: string; runs: number; wickets: number; legal: number; balls: BallMessage[] };
  const segs: Seg[] = [];
  for (const b of balls) {
    let seg = segs.at(-1);
    if (!seg || seg.cycle !== b.cycle || seg.innings !== b.innings) {
      seg = { cycle: b.cycle, innings: b.innings, team: b.battingTeam, runs: 0, wickets: 0, legal: 0, balls: [] };
      segs.push(seg);
    }
    seg.balls.push(b);
    seg.runs += b.runs;
    if (b.isLegal) seg.legal++;
    stats.runs += b.runs;
    if (b.runsBat === 4) stats.fours++;
    if (b.runsBat === 6) stats.sixes++;
    if (b.wicket) {
      seg.wickets++;
      stats.wickets++;
      moments.push({ seq: b.seq, kind: 'wicket', text: describeBall(b), commentary: b.commentary, score: scoreLine(b.score) });
    } else if (b.runsBat === 6) moments.push({ seq: b.seq, kind: 'six', text: describeBall(b), commentary: b.commentary, score: scoreLine(b.score) });
    if (b.events.includes('match_end') && b.score.result) moments.push({ seq: b.seq, kind: 'match_end', text: b.score.result, commentary: null, score: scoreLine(b.score) });
    else if (b.events.includes('innings_end')) moments.push({ seq: b.seq, kind: 'innings_end', text: `End of innings: ${scoreLine(b.score)}`, commentary: null, score: scoreLine(b.score) });
  }

  for (const seg of segs) {
    const end = seg.balls.at(-1)!.score;
    const overs = `${Math.floor(seg.legal / 6)}.${seg.legal % 6}`;
    const started = seg.balls[0].events.includes('innings_start');
    bullets.push(`${started ? `${seg.innings === 1 ? `Game ${seg.cycle} began: ` : 'The chase began: '}` : ''}${seg.team} ${started ? 'made' : 'added'} ${seg.runs}/${seg.wickets} in ${overs} overs${end.inningsComplete ? `, finishing on ${end.runs}/${end.wickets}` : ''}.`);
    if (end.matchComplete && end.result) bullets.push(`${end.result}.`);
    else if (end.inningsComplete && seg.innings === 1) bullets.push(`${end.bowlingTeam} need ${end.runs + 1} to win.`);
  }
  if (stats.fours || stats.sixes) bullets.push(`${plural(stats.fours, 'four')} and ${plural(stats.sixes, 'six')} in that time.`);
  if (last) {
    const s = last.score;
    bullets.push(s.innings === 2 && !s.matchComplete && s.runsNeeded !== null
      ? `Now: ${scoreLine(s)}, need ${s.runsNeeded} from ${s.ballsRemaining} balls.`
      : `Now: ${scoreLine(s)}.`);
  }

  const headline = !balls.length
    ? 'You are all caught up.'
    : stats.wickets || stats.sixes
      ? `${[stats.wickets ? plural(stats.wickets, 'wicket') : '', stats.sixes ? plural(stats.sixes, 'six') : ''].filter(Boolean).join(' and ')} while you were away`
      : `${stats.runs} runs while you were away`;

  const minutesAway = before && last ? Math.max(0, Math.round((last.ts - before.ts) / 60_000)) : null;
  // Keep the most important moments: all wickets/results first, then sixes; newest last.
  const rank = { match_end: 0, innings_end: 1, wicket: 2, six: 3, four: 4 } as const;
  const keep = [...moments].sort((a, b) => rank[a.kind] - rank[b.kind] || b.seq - a.seq).slice(0, 8).sort((a, b) => a.seq - b.seq);

  return {
    since, toSeq: last?.seq ?? since, ballsMissed: balls.length, truncated, minutesAway,
    headline, bullets, moments: keep, stats,
    scoreThen: before?.score ?? null, scoreNow: last?.score ?? null,
  };
}

/**
 * A number can be in the recap and still be used in the wrong role (seen live: "need 128" retold as
 * "chasing 128" when the target was 160). Phrases that name the target must use the target, and
 * "need N" must be the runs still needed (or the target, as said at the innings break).
 */
export function rolesOk(line: string, now: ScoreSnapshot | null): boolean {
  const target = now?.target ?? null;
  // No chase on (first innings, or the target not known): a line about chasing or needing runs is
  // invented (seen live: "Pakistan surge to 107/5 ... still chasing target" while batting first).
  if ((now?.innings !== 2 || target === null) && /\b(?:chas\w*|target\w*|needs?|needing|requir\w*)\b/i.test(line)) return false;
  for (const m of line.matchAll(/\b(?:chasing|chase of|target(?: of)?|set)\s+(\d+)/gi)) {
    if (target === null || Number(m[1]) !== target) return false;
  }
  for (const m of line.matchAll(/\bneed(?:s|ing)?\s+(?:another\s+)?(\d+)/gi)) {
    const v = Number(m[1]);
    if (v !== now?.runsNeeded && v !== target) return false;
  }
  return true;
}

const SYSTEM = `Write ONE punchy headline (max 14 words) telling a cricket fan what they missed, from the RECAP JSON only.
The bullets are in chronological order and may span an innings break or a new game: never merge events from different
innings or games into one storyline, and prefer the most recent state. A team batting first can only win "by runs";
copy any result exactly as written. If RECAP.chase is present, "chasing N" or "target N" must use chase.target and
"need N" must use chase.runsStillNeeded. With no RECAP.chase, nobody is chasing: never say chasing, target or need. Every number must appear in the RECAP, as digits. No invented details.
Return only the headline.`;

export async function withAiHeadline(c: Omit<Catchup, 'source'>, llm: Llm): Promise<Catchup> {
  if (!llm.enabled || c.ballsMissed < 12) return { ...c, source: 'template' };
  const n = c.scoreNow;
  // The chase spelled out with labels, so "need 128" can't be retold as "chasing 128".
  const chase = n && n.innings === 2 && n.target !== null && !n.matchComplete ? { battingTeam: n.battingTeam, target: n.target, runsStillNeeded: n.runsNeeded, ballsLeft: n.ballsRemaining } : null;
  const recap = { bullets: c.bullets, moments: c.moments.map((m) => m.text), stats: c.stats, ...(chase ? { chase } : {}) };
  try {
    const raw = await llm.complete({ purpose: 'summary', system: SYSTEM, user: JSON.stringify(recap), temperature: 0.7, maxTokens: 40, timeoutMs: 2500 });
    const line = raw.split('\n').map((l) => l.trim()).find(Boolean)?.replace(/^["'“”]+|["'“”]+$/g, '').slice(0, 120) ?? '';
    const allowed = new Set(digitsIn(JSON.stringify(recap)));
    if (line.length >= 10 && numbersIn(line).every((x) => allowed.has(x)) && rolesOk(line, n)) return { ...c, headline: line, source: 'ai' };
  } catch {
    /* template headline */
  }
  return { ...c, source: 'template' };
}
