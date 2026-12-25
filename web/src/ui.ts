import type { Ball } from './types';

export type ChipKind = 'wicket' | 'six' | 'four' | 'extra' | 'dot' | 'run';

/** Short label + style for one delivery, e.g. "W", "6", "1wd". */
export function ballChip(b: Ball): { label: string; kind: ChipKind; spoken: string } {
  if (b.wicket) return { label: 'W', kind: 'wicket', spoken: `wicket, ${b.wicket.playerOut} ${b.wicket.type}` };
  if (b.extrasType === 'wide') return { label: `${b.extrasRuns > 1 ? b.extrasRuns : ''}wd`, kind: 'extra', spoken: `wide, ${b.extrasRuns} extra` };
  if (b.extrasType === 'noball') return { label: `${b.runsBat ? b.runsBat : ''}nb`, kind: 'extra', spoken: `no-ball${b.runsBat ? `, ${b.runsBat} off the bat` : ''}` };
  if (b.extrasType === 'legbye') return { label: `${b.extrasRuns}lb`, kind: 'extra', spoken: `${b.extrasRuns} leg-bye` };
  if (b.extrasType === 'bye') return { label: `${b.extrasRuns}b`, kind: 'extra', spoken: `${b.extrasRuns} bye` };
  if (b.runsBat === 6) return { label: '6', kind: 'six', spoken: 'six' };
  if (b.runsBat === 4) return { label: '4', kind: 'four', spoken: 'four' };
  if (b.runsBat === 0) return { label: '•', kind: 'dot', spoken: 'dot ball' };
  return { label: String(b.runsBat), kind: 'run', spoken: `${b.runsBat} run${b.runsBat === 1 ? '' : 's'}` };
}

export const overBall = (b: Ball) => `${b.over - 1}.${b.ballInOver}`;

export function fallbackLine(b: Ball): string {
  if (b.wicket) return `${b.bowler} to ${b.batter}: OUT, ${b.wicket.type}.`;
  const c = ballChip(b);
  return `${b.bowler} to ${b.batter}: ${c.spoken}.`;
}

export const SHORT: Record<string, string> = { 'Mumbai Mavericks': 'MUM', 'Chennai Chargers': 'CHE', India: 'IND', Pakistan: 'PAK' };
export const short = (team: string) => SHORT[team] ?? team.slice(0, 3).toUpperCase();

export function timeAgo(ms: number): string {
  const s = Math.round((Date.now() - ms) / 1000);
  if (s < 60) return 'just now';
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  return `${h} h ago`;
}

export const clock = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

/** Open a player's profile from anywhere (scoreboard, scorecard, highlights, squads). */
export const openPlayer = (name: string) => window.dispatchEvent(new CustomEvent<string>('kb:player', { detail: name }));
export const onOpenPlayer = (fn: (name: string) => void) => {
  const h = (e: Event) => fn((e as CustomEvent<string>).detail);
  window.addEventListener('kb:player', h);
  return () => window.removeEventListener('kb:player', h);
};

/** Squad metadata, mirroring server/src/sim/teams.ts (batting order; the last five bowl). */
export const SQUADS: Array<{ team: string; short: string; players: string[] }> = [
  { team: 'Mumbai Mavericks', short: 'MUM', players: ['Arjun Mehta', 'Rohan Iyer', 'Kabir Desai', 'Vikram Rao', 'Siddharth Nair', 'Aditya Kulkarni', 'Neel Patil', 'Harsh Joshi', 'Imran Sheikh', 'Dev Malhotra', 'Yash Thakur'] },
  { team: 'Chennai Chargers', short: 'CHE', players: ['Karthik Raman', 'Pranav Subramaniam', 'Sai Krishnan', 'Vasanth Anand', 'Ashok Murali', 'Rahul Venkat', 'Gautham Iyengar', 'Naveen Selvam', 'Dinesh Balaji', 'Aravind Kumar', 'Suresh Pillai'] },
];
export function playerMeta(name: string) {
  for (const s of SQUADS) {
    const i = s.players.indexOf(name);
    if (i >= 0) return { team: s.team, short: s.short, number: i + 1, role: (i >= 6 ? 'Bowler' : 'Batter') as 'Batter' | 'Bowler' };
  }
  return { team: '', short: '', number: 0, role: 'Batter' as const };
}
