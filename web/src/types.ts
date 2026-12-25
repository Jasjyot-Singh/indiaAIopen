// Wire types: mirror server/src (BallMessage, ScoreSnapshot, ...). Kept by hand: the API is small and stable.

export interface Score {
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
  firstInnings: { team: string; runs: number; wickets: number; overs: string } | null;
  inningsComplete: boolean;
  matchComplete: boolean;
  result: string | null;
}

export type ExtrasType = 'wide' | 'noball' | 'legbye' | 'bye' | null;

export interface Ball {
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
  extrasType: ExtrasType;
  extrasRuns: number;
  runs: number;
  isLegal: boolean;
  wicket: { type: string; playerOut: string; fielder?: string | null } | null;
  events: string[];
  commentary: string | null;
  commentarySource: string | null;
  score: Score;
  ts: number;
}

export interface MatchSummary {
  id: string;
  title: string;
  teamA: string;
  teamB: string;
  status: string;
  oversPerInnings: number;
  lastSeq: number;
  source?: { kind: 'simulated' | 'recorded'; title: string; event?: string; venue?: string; date?: string; toss?: string; playerOfMatch?: string; source?: string };
}

export interface PredictionWindow {
  cycle: number;
  innings: number;
  over: number;
}

export interface InningsSummary {
  cycle: number;
  innings: number;
  battingTeam: string;
  headline: string;
  summary: string;
  highlights: string[];
  source: 'ai' | 'template';
  score: { runs: number; wickets: number; overs: string };
}

export interface MatchDetail {
  match: MatchSummary;
  score: Score | null;
  predictionWindow: PredictionWindow;
  summaries: InningsSummary[];
}

export interface User {
  id: string;
  email: string;
  name: string;
  role: 'fan' | 'admin';
}

export interface Room {
  id: string;
  matchId: string;
  name: string;
  visibility: 'public' | 'invite';
  memberCount: number;
  isOwner: boolean;
  isMember: boolean;
  inviteCode?: string;
  createdAt: string;
}

export interface ChatMessage {
  id: number;
  matchId: string;
  userId: string;
  name: string;
  text: string;
  createdAt: string;
}

export interface LeaderRow {
  rank: number;
  userId: string;
  name: string;
  points: number;
  exact: number;
  scored: number;
}

export type Bucket = '0-5' | '6-10' | '11+';

export interface MyPrediction {
  id: number;
  cycle: number;
  innings: number;
  over: number;
  bucket: Bucket;
  status: 'pending' | 'scored' | 'void';
  points: number | null;
  overRuns: number | null;
  createdAt: string;
}

export interface OverResult {
  cycle: number;
  innings: number;
  over: number;
  runs: number;
  bucket: Bucket;
}

export interface Receipt {
  id: string;
  label: string;
  value: string;
}

export interface AskResult {
  answer: string;
  receipts: Receipt[];
  source: 'rules' | 'ai' | 'facts' | 'refusal';
  grounded: boolean;
  asOf: { seq: number; cycle: number; innings: number | null; overs: string | null };
}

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
  source: 'ai' | 'template';
  summaries: InningsSummary[];
}

// ---- players and highlights
export interface Shot { angle: number; distance: number; zone: string; basis: 'commentary' | 'derived' }

export interface StatsWindow { fromCycle: number | null; toCycle: number | null; games: number; completeGames: number; balls: number; lastSeq: number }

export interface PlayerRow {
  name: string;
  team: string;
  short: string;
  role: 'Batter' | 'Bowler';
  battingPosition: number;
  batting: { innings: number; runs: number; strikeRate: number; sixes: number; highest: { runs: number; notOut: boolean; cycle: number } | null };
  bowling: { innings: number; wickets: number; economy: number | null; best: { wickets: number; runs: number; cycle: number } | null };
}

export interface BattingInnings { cycle: number; innings: number; runs: number; balls: number; fours: number; sixes: number; out: boolean; dismissal: string | null; live: boolean }
export interface BowlingInnings { cycle: number; innings: number; legalBalls: number; runs: number; wickets: number }

export interface PlayerProfile {
  name: string;
  team: string;
  short: string;
  role: 'Batter' | 'Bowler';
  battingPosition: number;
  games: number;
  batting: {
    innings: number; notOuts: number; runs: number; balls: number; average: number | null; strikeRate: number;
    fours: number; sixes: number; highest: { runs: number; notOut: boolean; cycle: number } | null;
    thirties: number; fifties: number; hundreds: number; ducks: number; dismissals: Record<string, number>; form: BattingInnings[];
  };
  bowling: {
    innings: number; legalBalls: number; overs: string; runs: number; wickets: number; economy: number | null; average: number | null;
    strikeRate: number | null; best: { wickets: number; runs: number; cycle: number } | null; threeFors: number; dots: number;
    dotPct: number | null; foursConceded: number; sixesConceded: number; wides: number; noBalls: number; form: BowlingInnings[];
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
  player: string;
  shot: Shot | null;
  ts: number;
}

export interface PlayerSummary { text: string; receipts: Receipt[]; source: 'ai' | 'template'; throughGame: number | null }
