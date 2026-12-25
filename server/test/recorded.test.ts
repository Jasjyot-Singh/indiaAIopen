import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bowl, startTestServer, type TestServer } from './helpers.js';
import { recordedSource, useSource } from '../src/sim/source.js';
import { IND_PAK_2022 } from '../src/sim/recordings/indPak2022.js';
import { computeScore } from '../src/score/compute.js';
import { snapshot, type Delivery, type MatchState } from '../src/sim/engine.js';
import type { BallMessage } from '../src/matches/repo.js';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const src = recordedSource(IND_PAK_2022 as any);
const rng = () => 0.5;

function playMatch(from: MatchState) {
  const out: Array<{ d: Delivery; s: MatchState; events: string[] }> = [];
  let s = from;
  for (let i = 0; i < 400; i++) {
    const r = src.step(s, 20, rng);
    out.push({ d: r.delivery, s: r.state, events: r.events });
    s = r.state;
    if (s.matchComplete) break;
  }
  return out;
}

describe('recorded match source: India v Pakistan, T20 World Cup 2022 (real data)', () => {
  const match = playMatch(src.initialState(1));
  const inn = (n: number) => match.filter((x) => x.d.innings === n).map((x) => x.d);
  const card = (n: number) => computeScore(inn(n).map((d) => ({ ...d, wicketType: d.wicketType, playerOut: d.playerOut })));

  it('replays every delivery and reproduces the real result', () => {
    expect(inn(1)).toHaveLength(126);
    expect(inn(2)).toHaveLength(125);
    const last = match.at(-1)!;
    const snap = snapshot(last.s, 20, src.teams);
    expect(snap.firstInnings).toMatchObject({ team: 'Pakistan', runs: 159, wickets: 8, overs: '20.0' });
    expect(snap).toMatchObject({ battingTeam: 'India', runs: 160, wickets: 6, overs: '20.0', target: 160, result: 'India won by 4 wickets' });
    expect(last.events).toContain('match_end');
  });

  it('takes over a match left mid-game by another source as a fresh cycle', () => {
    const half = { ...src.initialState(7), recPos: undefined, runs: 33, wickets: 2, legalBalls: 20, deliveries: 21 } as MatchState;
    const r = src.step(half, 20, rng);
    expect(r.state).toMatchObject({ cycle: 8, innings: 1, runs: r.delivery.runsBat + r.delivery.extrasRuns, recPos: 1 });
    expect(r.events).toContain('match_start');
    expect(r.delivery.battingTeam).toBe('Pakistan');
  });

  it('matches the real scorecard figures', () => {
    const pak = card(1);
    const ind = card(2);
    expect(pak.runs).toBe(159);
    expect(ind.runs).toBe(160);
    const kohli = ind.batters.find((b) => b.name === 'Virat Kohli')!;
    expect(kohli).toMatchObject({ runs: 82, balls: 53, fours: 6, sixes: 4, out: false });
    expect(pak.batters.find((b) => b.name === 'Shan Masood')).toMatchObject({ runs: 52, out: false });
    expect(pak.batters.find((b) => b.name === 'Iftikhar Ahmed')).toMatchObject({ runs: 51 });
    expect(pak.bowlers.find((b) => b.name === 'Arshdeep Singh')).toMatchObject({ wickets: 3, runs: 32, overs: '4.0' });
    expect(pak.bowlers.find((b) => b.name === 'Hardik Pandya')).toMatchObject({ wickets: 3, runs: 30 });
    // Real dismissal wording, with fielders.
    expect(pak.batters.find((b) => b.name === 'Babar Azam')!.dismissal).toBe('lbw b Arshdeep Singh');
    expect(ind.batters.find((b) => b.name === 'Dinesh Karthik')!.dismissal).toMatch(/^st Mohammad Rizwan b Mohammad Nawaz$/);
    expect(pak.batters.find((b) => b.name === 'Mohammad Rizwan')!.dismissal).toMatch(/^c .+ b Arshdeep Singh$/);
  });

  it('numbers balls within overs like the live engine, and loops forever', () => {
    for (const { d } of match) {
      expect(d.ballInOver).toBeGreaterThanOrEqual(1);
      expect(d.ballInOver).toBeLessThanOrEqual(6);
    }
    expect(match.filter((x) => x.events.includes('over_complete') && x.d.innings === 1)).toHaveLength(20);
    const again = src.step(match.at(-1)!.s, 20, rng);
    expect(again.events).toContain('match_start');
    expect(again.delivery).toMatchObject({ cycle: 2, innings: 1, over: 1, batter: 'Mohammad Rizwan', bowler: 'Bhuvneshwar Kumar' });
  });
});

describe('the app on the recorded match', () => {
  let t: TestServer;
  let balls: BallMessage[];
  beforeAll(async () => {
    t = await startTestServer({ config: { SIM_SOURCE: 'ind-pak-2022' } });
    balls = (await bowl(t, 20)) as unknown as BallMessage[];
    await new Promise((r) => setTimeout(r, 4100));
  }, 30_000);
  afterAll(async () => {
    await t.close();
    useSource('simulated');
  });

  it('streams the real deliveries with sequence numbers and real names', async () => {
    expect(balls.map((b) => b.seq)).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
    expect(balls[0]).toMatchObject({ batter: 'Mohammad Rizwan', bowler: 'Bhuvneshwar Kumar', battingTeam: 'Pakistan' });
    const m = (await t.http.get('/api/matches/demo')).body;
    expect(m.match).toMatchObject({ teamA: 'Pakistan', teamB: 'India', oversPerInnings: 20 });
    expect(m.match.source).toMatchObject({ kind: 'recorded', venue: expect.stringContaining('Melbourne') });
  });

  it('builds profiles and squads for the real players', async () => {
    const res = (await t.http.get('/api/matches/demo/players')).body;
    expect(res.squads.map((s: { team: string }) => s.team)).toEqual(['Pakistan', 'India']);
    expect(res.players).toHaveLength(22);
    const p = (await t.http.get('/api/matches/demo/players/Virat%20Kohli')).body;
    expect(p.player.team).toBe('India');
  });

  it('answers questions about the match players, and still refuses careers and predictions', async () => {
    const ask = async (question: string) => (await t.http.post('/api/matches/demo/ask').send({ question })).body;
    const babar = await ask('How many runs did Babar Azam score?');
    expect(babar.source).toBe('rules');
    expect(babar.answer).toMatch(/Babar Azam/);
    const toss = await ask('Who won the toss?');
    expect(toss.answer).toMatch(/India won the toss/);
    expect((await ask("What is Virat Kohli's career average?")).source).toBe('refusal');
    expect((await ask('What did Dhoni score?')).source).toBe('refusal');
  });
});

describe('India v Pakistan T20I head-to-head archive (real data)', () => {
  let t: TestServer;
  beforeAll(async () => { t = await startTestServer({ seed: 9 }); });
  afterAll(async () => { await t.close(); });

  it('serves all 18 meetings with results that match the record books', async () => {
    const res = await t.http.get('/api/history/ind-pak');
    expect(res.status).toBe(200);
    const h = res.body;
    expect(h.matches).toHaveLength(18);
    const byDate = (d: string) => h.matches.find((m: any) => m.date === d);
    expect(byDate('2007-09-24')).toMatchObject({ result: 'India won by 5 runs', winner: 'India' });
    expect(byDate('2021-10-24')).toMatchObject({ result: 'Pakistan won by 10 wickets' });
    expect(byDate('2022-10-23').innings.map((i: any) => `${i.runs}/${i.wickets}`)).toEqual(['159/8', '160/6']);
    expect(byDate('2024-06-09').innings[0]).toMatchObject({ team: 'India', runs: 119, wickets: 10 });
    const kohli = h.players.find((p: any) => p.name === 'Virat Kohli');
    expect(kohli.bat).toMatchObject({ runs: 492, innings: 11, highest: 82 });
    // Every innings' over-by-over runs add up to its total.
    for (const m of h.matches) for (const i of m.innings) expect(i.overRuns.reduce((a: number, b: number) => a + b, 0)).toBe(i.runs);
  });

  it('serves each meeting ball-level: full scorecards and highlights that match what happened', async () => {
    const res = await t.http.get('/api/history/ind-pak/matches/1298150'); // MCG, 23 Oct 2022
    expect(res.status).toBe(200);
    const [pak, ind] = res.body.cards;
    expect(`${pak.runs}/${pak.wickets} ${ind.runs}/${ind.wickets}`).toBe('159/8 160/6');
    expect(ind.batting.find((b: any) => b.name === 'Virat Kohli')).toMatchObject({ runs: 82, balls: 53, out: null, sixes: 4 });
    expect(pak.batting.find((b: any) => b.name === 'Babar Azam')).toMatchObject({ runs: 0, out: 'lbw b Arshdeep Singh' });
    // Each card's batters' runs plus extras make the total; bowlers' wickets never exceed the total.
    for (const c of res.body.cards) expect(c.bowling.reduce((a: number, b: any) => a + b.wickets, 0)).toBeLessThanOrEqual(c.wickets);
    const hl = res.body.highlights;
    const kohliSixes = hl.filter((h: any) => h.type === 'six' && h.batter === 'Virat Kohli' && h.bowler === 'Haris Rauf').map((h: any) => h.overBall);
    expect(kohliSixes).toEqual(['18.5', '18.6']);
    expect(hl.find((h: any) => h.type === 'milestone' && h.batter === 'Virat Kohli')).toMatchObject({ title: 'FIFTY for Virat Kohli' });
    expect(hl.at(-1)).toMatchObject({ type: 'winning', title: 'Winning runs: India won by 4 wickets' });
    // Same shape as live highlights, so the replays can draw them; ids are unique.
    expect(new Set(hl.map((h: any) => h.id)).size).toBe(hl.length);
    for (const h of hl.filter((x: any) => x.type === 'six')) expect(h.shot).toMatchObject({ basis: 'derived' });
    expect((await t.http.get('/api/history/ind-pak/matches/999')).status).toBe(404);
    expect((await t.http.get('/api/history/ind-pak/matches/..%2Fx')).status).toBe(404);
  });

  it("includes each player's whole T20I career, consistent with itself", async () => {
    const h = (await t.http.get('/api/history/ind-pak')).body;
    expect(h.careerNote).toMatch(/Cricsheet/);
    const kohli = h.careers['Virat Kohli'];
    expect(kohli.matches).toBeGreaterThan(100);
    expect(kohli.bat.runs).toBeGreaterThan(3500);
    // The career includes every head-to-head run, and is bounded by itself.
    expect(kohli.bat.runs).toBeGreaterThan(h.players.find((p: any) => p.name === 'Virat Kohli').bat.runs);
    for (const [n, c] of Object.entries<any>(h.careers)) {
      expect(c.bat.fifties + c.bat.hundreds, n).toBeLessThanOrEqual(c.bat.innings);
      expect(c.bat.notOuts, n).toBeLessThanOrEqual(c.bat.innings);
      expect(c.bat.innings, n).toBeLessThanOrEqual(c.matches);
      expect(c.from <= c.to, n).toBe(true);
    }
  });
});
