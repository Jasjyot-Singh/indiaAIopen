import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FakeLlm, bowl, startTestServer, type TestServer } from './helpers.js';
import { shotFor, zoneIn } from '../src/players/shot.js';
import { howOut } from '../src/players/stats.js';
import type { BallMessage } from '../src/matches/repo.js';

describe('shot directions (wagon wheel and replays)', () => {
  it('is deterministic for a ball and follows the commentary when it names a zone', () => {
    const a = shotFor({ seq: 77, runsBat: 4, extrasType: null, commentary: null });
    const b = shotFor({ seq: 77, runsBat: 4, extrasType: null, commentary: null });
    expect(a).toEqual(b);
    expect(a!.basis).toBe('derived');
    const cover = shotFor({ seq: 77, runsBat: 4, extrasType: null, commentary: 'Driven elegantly through the covers for four' })!;
    expect(cover.zone).toBe('cover');
    expect(cover.basis).toBe('commentary');
    expect(Math.abs(cover.angle - 68)).toBeLessThanOrEqual(5);
    expect(zoneIn('Lofted over extra cover')!.name).toBe('extra cover');
    expect(zoneIn('Pulled to deep mid-wicket')!.name).toBe('midwicket');
  });

  it('puts sixes over the rope, fours on it, and has no shot for wides, byes or bowled', () => {
    for (let seq = 1; seq < 200; seq++) {
      const six = shotFor({ seq, runsBat: 6, extrasType: null })!;
      expect(six.distance).toBeGreaterThan(1);
      expect(six.angle).toBeGreaterThanOrEqual(0);
      expect(six.angle).toBeLessThan(360);
      expect(shotFor({ seq, runsBat: 4, extrasType: null })!.distance).toBe(1);
      expect(shotFor({ seq, runsBat: 1, extrasType: null })!.distance).toBeLessThan(1);
    }
    expect(shotFor({ seq: 5, runsBat: 0, extrasType: 'wide' })).toBeNull();
    expect(shotFor({ seq: 5, runsBat: 0, extrasType: 'legbye' })).toBeNull();
    expect(shotFor({ seq: 5, runsBat: 0, extrasType: null, wicketType: 'bowled' })).toBeNull();
    expect(shotFor({ seq: 5, runsBat: 0, extrasType: null, wicketType: 'caught' })!.distance).toBeLessThan(1);
  });

  it('reads dismissal kinds from scorecard wording', () => {
    expect(howOut('caught b X')).toBe('caught');
    expect(howOut('b X')).toBe('bowled');
    expect(howOut('lbw b X')).toBe('lbw');
    expect(howOut('run out')).toBe('run out');
  });
});

describe('player profiles and highlights', () => {
  let t: TestServer;
  let balls: BallMessage[];
  beforeAll(async () => {
    t = await startTestServer({ seed: 7 });
    // SIM_OVERS=2 in tests: about 2.5 full games.
    balls = (await bowl(t, 75)) as unknown as BallMessage[];
    await new Promise((r) => setTimeout(r, 4100)); // let the 4 s stats cache expire
  }, 30_000);
  afterAll(async () => {
    await t.close();
  });

  it('lists all 22 players, and the totals reconcile exactly with the balls', async () => {
    const res = await t.http.get('/api/matches/demo/players');
    expect(res.status).toBe(200);
    expect(res.body.players).toHaveLength(22);
    expect(res.body.window.balls).toBe(75);
    expect(res.body.window.games).toBeGreaterThanOrEqual(2);
    const batRuns = res.body.players.reduce((s: number, p: { batting: { runs: number } }) => s + p.batting.runs, 0);
    expect(batRuns).toBe(balls.reduce((s, b) => s + b.runsBat, 0));
    const wkts = res.body.players.reduce((s: number, p: { bowling: { wickets: number } }) => s + p.bowling.wickets, 0);
    expect(wkts).toBe(balls.filter((b) => b.wicket && b.wicket.type !== 'run out').length);
  });

  it('builds a full profile that matches a hand count from the balls', async () => {
    const name = balls.find((b) => b.runsBat > 0)!.batter;
    const res = await t.http.get(`/api/matches/demo/players/${encodeURIComponent(name.toUpperCase())}`);
    expect(res.status).toBe(200);
    const p = res.body.player;
    expect(p.name).toBe(name);
    const mine = balls.filter((b) => b.batter === name);
    expect(p.batting.runs).toBe(mine.reduce((s, b) => s + b.runsBat, 0));
    expect(p.batting.sixes).toBe(mine.filter((b) => b.runsBat === 6).length);
    expect(p.batting.fours).toBe(mine.filter((b) => b.runsBat === 4).length);
    expect(p.batting.balls).toBe(mine.filter((b) => b.extrasType !== 'wide').length);
    expect(p.batting.form.length).toBeLessThanOrEqual(5);
    expect(p.wagonWheel.length).toBe(mine.filter((b) => b.runsBat > 0).length);

    const bowler = balls[0].bowler;
    const bp = (await t.http.get(`/api/matches/demo/players/${encodeURIComponent(bowler)}`)).body.player;
    const bowled = balls.filter((b) => b.bowler === bowler);
    const charged = bowled.reduce((s, b) => s + b.runsBat + (b.extrasType === 'wide' || b.extrasType === 'noball' ? b.extrasRuns : 0), 0);
    expect(bp.bowling.runs).toBe(charged);
    expect(bp.bowling.legalBalls).toBe(bowled.filter((b) => b.isLegal).length);
    expect(bp.role).toBe('Bowler');

    // Summary: template (LLM off), with receipts, and only this player's highlights.
    expect(res.body.summary.source).toBe('template');
    expect(res.body.summary.text).toContain(name);
    expect(res.body.summary.receipts.length).toBeGreaterThan(0);
    for (const h of res.body.highlights) expect(h.player === name || (h.type === 'wicket' && h.bowler === name)).toBe(true);
  });

  it('404s an unknown player', async () => {
    expect((await t.http.get('/api/matches/demo/players/Sachin%20Tendulkar')).status).toBe(404);
    expect((await t.http.get('/api/matches/nope/players')).status).toBe(404);
  });

  it('serves every six, four and wicket as a highlight, newest first, with a replay shot', async () => {
    const all = (await t.http.get('/api/matches/demo/highlights?limit=100')).body.highlights as Array<{ type: string; seq: number; shot: { distance: number } | null; wicketType: string | null }>;
    for (let i = 1; i < all.length; i++) expect(all[i].seq).toBeLessThanOrEqual(all[i - 1].seq);
    const count = (type: string) => all.filter((h) => h.type === type).length;
    expect(count('six')).toBe(balls.filter((b) => b.runsBat === 6).length);
    expect(count('four')).toBe(balls.filter((b) => b.runsBat === 4).length);
    expect(count('wicket')).toBe(balls.filter((b) => b.wicket).length);
    for (const h of all.filter((x) => x.type === 'six')) expect(h.shot!.distance).toBeGreaterThan(1);

    const sixes = (await t.http.get('/api/matches/demo/highlights?type=six')).body.highlights;
    expect(sixes.every((h: { type: string }) => h.type === 'six')).toBe(true);
  });

  it('pages with before= and validates filters', async () => {
    const first = (await t.http.get('/api/matches/demo/highlights?limit=3')).body;
    expect(first.highlights.length).toBeGreaterThanOrEqual(3);
    const last = first.highlights.at(-1).seq;
    const next = (await t.http.get(`/api/matches/demo/highlights?limit=3&before=${last}`)).body;
    for (const h of next.highlights) expect(h.seq).toBeLessThan(last);
    expect((await t.http.get('/api/matches/demo/highlights?type=dance')).status).toBe(400);
    expect((await t.http.get('/api/matches/demo/highlights?player=Nobody')).status).toBe(404);
  });
});

describe('AI player summary is verified', () => {
  let t: TestServer;
  beforeAll(async () => {
    const llm = new FakeLlm((o) => {
      if (o.purpose !== 'summary' || !o.user.includes('| Batting |') || !o.user.startsWith('FACTS:')) return 'ok';
      const batting = o.user.split('\n').find((l) => l.includes('| Batting |'))!;
      const id = batting.split(' | ')[0];
      const runs = batting.split(' | ')[2].match(/^\d+/)![0];
      // Grounded for Arjun Mehta, hallucinated for anyone else.
      const n = o.user.includes('Arjun Mehta') ? runs : '9999';
      return JSON.stringify({ summary: `A steady opener who has made ${n} runs across the demo games.`, receipts: [id] });
    });
    t = await startTestServer({ seed: 3, llm });
    await bowl(t, 40); // finishes game 1 (2 overs a side)
    await new Promise((r) => setTimeout(r, 4100));
  }, 30_000);
  afterAll(async () => {
    await t.close();
  });

  it('keeps AI text whose numbers are in the cited facts', async () => {
    const res = await t.http.get('/api/matches/demo/players/Arjun%20Mehta');
    expect(res.body.summary.source).toBe('ai');
    expect(res.body.summary.receipts[0].label).toBe('Batting');
    expect(res.body.summary.throughGame).toBe(1);
  });

  it('falls back to the template when the AI invents a number', async () => {
    const res = await t.http.get('/api/matches/demo/players/Karthik%20Raman');
    expect(res.body.summary.source).toBe('template');
    expect(res.body.summary.text).not.toContain('9999');
  });
});
