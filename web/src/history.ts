import { useEffect, useState } from 'react';
import type { Highlight } from './types';

/** India v Pakistan T20I archive served by GET /api/history/ind-pak (generated from Cricsheet). */
export interface HBat { name: string; runs: number; balls: number; fours: number; sixes: number; out: string | null }
export interface HInnings {
  team: string; runs: number; wickets: number; overs: string; balls: number; extras: number; fours: number; sixes: number; dots: number;
  powerplay: number; middle: number; death: number; overRuns: number[]; overWickets: number[];
  fow: Array<{ wicket: number; runs: number; over: string; player: string }>;
  partnerships: Array<{ runs: number; balls: number; batters: string[] }>;
  wicketTypes: Record<string, number>;
  topBatters: HBat[];
  topBowlers: Array<{ name: string; overs: string; runs: number; wickets: number }>;
}
export interface HMatch {
  id: string; date: string; event: string; stage: string; venue: string; city: string; toss: string;
  result: string; winner: string | null; margin: string; playerOfMatch: string[]; innings: HInnings[];
}
export interface HPlayer {
  name: string; team: string; matches: number;
  bat: { innings: number; runs: number; balls: number; fours: number; sixes: number; notOuts: number; highest: number; fifties: number };
  bowl: { innings: number; balls: number; runs: number; wickets: number; best: [number, number] };
}
/** A player's whole men's T20I career in Cricsheet's archive (all opponents). */
export interface Career {
  matches: number; from: string; to: string;
  bat: { innings: number; runs: number; balls: number; notOuts: number; highest: number; highestNotOut: boolean; fifties: number; hundreds: number; fours: number; sixes: number; ducks: number };
  bowl: { innings: number; balls: number; runs: number; wickets: number; best: [number, number]; threeFors: number };
}
export interface History { source: string; teams: string[]; matches: HMatch[]; players: HPlayer[]; careers: Record<string, Career>; careerNote: string; appearances: Record<string, string[]> }

/** One past meeting, ball-level (GET /api/history/ind-pak/matches/:id). */
export interface ArchiveCard {
  team: string; runs: number; wickets: number; overs: string;
  batting: HBat[];
  bowling: Array<{ name: string; overs: string; balls: number; runs: number; wickets: number; dots: number }>;
}
export interface ArchiveMatch { id: string; date: string; event: string; venue: string; result: string; cards: ArchiveCard[]; highlights: Highlight[] }

const matchCache = new Map<string, Promise<ArchiveMatch>>();
export function loadArchiveMatch(id: string): Promise<ArchiveMatch> {
  let p = matchCache.get(id);
  if (!p) {
    p = fetch(`/api/history/ind-pak/matches/${encodeURIComponent(id)}`).then((r) => {
      if (!r.ok) throw new Error(`match ${r.status}`);
      return r.json() as Promise<ArchiveMatch>;
    });
    p.catch(() => matchCache.delete(id));
    matchCache.set(id, p);
  }
  return p;
}
export function useArchiveMatch(id: string | null): { data: ArchiveMatch | null; error: string | null } {
  const [state, setState] = useState<{ id: string | null; data: ArchiveMatch | null; error: string | null }>({ id: null, data: null, error: null });
  useEffect(() => {
    if (!id) return;
    let alive = true;
    loadArchiveMatch(id).then((d) => alive && setState({ id, data: d, error: null }), () => alive && setState({ id, data: null, error: "Couldn't load that match" }));
    return () => { alive = false; };
  }, [id]);
  return state.id === id ? { data: state.data, error: state.error } : { data: null, error: null };
}

/** The 2022 MCG game is also the live replay; the archive has it under its Cricsheet id. */
export const LIVE_ARCHIVE_ID = '1298150';

let cache: Promise<History> | null = null;
export function loadHistory(): Promise<History> {
  cache ??= fetch('/api/history/ind-pak').then((r) => {
    if (!r.ok) throw new Error(`history ${r.status}`);
    return r.json() as Promise<History>;
  }).catch((e) => { cache = null; throw e; });
  return cache;
}

export function useHistory(): { data: History | null; error: string | null } {
  const [data, setData] = useState<History | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    loadHistory().then((d) => alive && setData(d), () => alive && setError("Couldn't load the head-to-head archive"));
    return () => { alive = false; };
  }, []);
  return { data, error };
}

export const competition = (event: string) =>
  /world/i.test(event) ? 'World Cup' : /asia cup/i.test(event) ? 'Asia Cup' : /asian games/i.test(event) ? 'Asian Games' : 'Bilateral';
export const fmtDate = (d: string) => new Date(d + 'T00:00:00Z').toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
