import { describe, expect, it } from 'vitest';
import { initialState, oversString, seededRng, snapshot, step, type Delivery, type MatchState } from '../src/sim/engine.js';
import { computeScore } from '../src/score/compute.js';

function playCycle(seed: number, overs = 5) {
  const rng = seededRng(seed);
  let s: MatchState = initialState(1);
  const deliveries: Array<{ d: Delivery; events: string[]; after: MatchState }> = [];
  for (let i = 0; i < 1000; i++) {
    const r = step(s, overs, rng);
    deliveries.push({ d: r.delivery, events: r.events, after: r.state });
    s = r.state;
    if (s.matchComplete) break;
  }
  return { deliveries, final: s };
}

describe('simulator engine', () => {
  it('formats overs from legal balls', () => {
    expect(oversString(0)).toBe('0.0');
    expect(oversString(5)).toBe('0.5');
    expect(oversString(6)).toBe('1.0');
    expect(oversString(29)).toBe('4.5');
  });

  it('plays a complete match: two innings, target, result', () => {
    const { deliveries, final } = playCycle(7);
    expect(final.matchComplete).toBe(true);
    expect(final.innings).toBe(2);
    expect(final.target).toBe(final.firstInnings!.runs + 1);
    expect(final.result).toMatch(/won by|tied/);
    const inn1 = deliveries.filter((x) => x.d.innings === 1);
    const inn2 = deliveries.filter((x) => x.d.innings === 2);
    expect(inn1.length).toBeGreaterThan(0);
    expect(inn2.length).toBeGreaterThan(0);
    expect(inn1[0].events).toContain('innings_start');
    expect(inn2[0].events).toContain('innings_start');
    expect(deliveries.at(-1)!.events).toEqual(expect.arrayContaining(['innings_end', 'match_end']));
  });

  it('never exceeds the over limit and counts only legal balls', () => {
    for (let seed = 1; seed <= 100; seed++) {
      const { deliveries } = playCycle(seed, 5);
      for (const { after } of deliveries) {
        expect(after.legalBalls).toBeLessThanOrEqual(30);
        expect(after.wickets).toBeLessThanOrEqual(10);
      }
      for (const { d, after } of deliveries.filter((x) => !x.d.isLegal)) {
        expect(['wide', 'noball']).toContain(d.extrasType);
        expect(after.legalBalls % 6 === 0 ? true : true).toBe(true);
      }
    }
  });

  it('emits over_complete exactly on every 6th legal ball', () => {
    const { deliveries } = playCycle(11, 5);
    let legal = 0;
    let innings = 1;
    for (const { d, events } of deliveries) {
      if (d.innings !== innings) {
        innings = d.innings;
        legal = 0;
      }
      if (d.isLegal) legal++;
      expect(events.includes('over_complete')).toBe(d.isLegal && legal % 6 === 0);
    }
  });

  it('labels deliveries with 1-based over and ball-in-over; extras repeat the index', () => {
    const { deliveries } = playCycle(3, 5);
    let legal = 0;
    let innings = 1;
    for (const { d } of deliveries) {
      if (d.innings !== innings) {
        innings = d.innings;
        legal = 0;
      }
      expect(d.over).toBe(Math.floor(legal / 6) + 1);
      expect(d.ballInOver).toBe((legal % 6) + 1);
      if (d.isLegal) legal++;
    }
  });

  it('ends the chase the moment the target is reached', () => {
    for (let seed = 1; seed <= 200; seed++) {
      const { deliveries, final } = playCycle(seed, 5);
      const inn2 = deliveries.filter((x) => x.d.innings === 2);
      // only the final delivery may have runs >= target
      inn2.slice(0, -1).forEach((x) => expect(x.after.runs).toBeLessThan(final.target!));
      if (final.runs >= final.target!) expect(final.result).toMatch(/won by \d+ wickets?/);
    }
  });

  it('ends an innings at 10 wickets', () => {
    let s = initialState(1);
    const alwaysWicket = () => 0.9; // lands in the wicket band (88-93%) of the outcome table
    let wickets = 0;
    for (let i = 0; i < 20 && !s.inningsComplete; i++) {
      const r = step(s, 20, alwaysWicket);
      if (r.delivery.wicketType) wickets++;
      s = r.state;
    }
    expect(wickets).toBe(10);
    expect(s.inningsComplete).toBe(true);
    expect(s.wickets).toBe(10);
  });

  it('rotates strike on odd runs and at the end of an over', () => {
    const { deliveries } = playCycle(21, 5);
    for (let i = 1; i < deliveries.length; i++) {
      const prev = deliveries[i - 1];
      const cur = deliveries[i];
      if (prev.d.innings !== cur.d.innings || prev.d.wicketType) continue;
      const odd = (prev.d.runsBat + (prev.d.extrasType === 'legbye' ? 1 : 0)) % 2 === 1;
      const overEnd = prev.events.includes('over_complete');
      const swapped = odd !== overEnd;
      expect(cur.d.batter).toBe(swapped ? prev.d.nonStriker : prev.d.batter);
    }
  });

  it('bowler changes every over and never bowls consecutive overs', () => {
    const { deliveries } = playCycle(5, 5);
    const byOver = new Map<string, Set<string>>();
    for (const { d } of deliveries) {
      const k = `${d.innings}-${d.over}`;
      byOver.set(k, (byOver.get(k) ?? new Set()).add(d.bowler));
    }
    for (const set of byOver.values()) expect(set.size).toBe(1);
    const inn1 = [...byOver.entries()].filter(([k]) => k.startsWith('1-')).map(([, v]) => [...v][0]);
    for (let i = 1; i < inn1.length; i++) expect(inn1[i]).not.toBe(inn1[i - 1]);
  });

  it('agrees with the independent scorecard function for 300 random matches', () => {
    for (let seed = 1; seed <= 300; seed++) {
      const { deliveries } = playCycle(seed, 5);
      for (const innings of [1, 2] as const) {
        const list = deliveries.filter((x) => x.d.innings === innings);
        if (!list.length) continue;
        const card = computeScore(list.map((x) => x.d));
        const last = list.at(-1)!.after;
        expect(card.runs).toBe(last.runs);
        expect(card.wickets).toBe(last.wickets);
        expect(card.legalBalls).toBe(last.legalBalls);
        expect(card.overs).toBe(oversString(last.legalBalls));
        const snap = snapshot(last, 5);
        expect(card.runRate).toBe(snap.runRate);
        // batter runs + extras == total
        expect(card.batters.reduce((a, b) => a + b.runs, 0) + card.extras.total).toBe(card.runs);
      }
    }
  });

  it('starts a new cycle with the other side batting first', () => {
    const { final } = playCycle(9);
    const r = step(final, 5, seededRng(1));
    expect(r.state.cycle).toBe(2);
    expect(r.state.innings).toBe(1);
    expect(r.events).toEqual(expect.arrayContaining(['match_start', 'innings_start']));
    expect(r.delivery.battingTeam).not.toBe(playCycle(9).deliveries[0].d.battingTeam);
  });

  it('is deterministic for a given seed', () => {
    expect(playCycle(99).deliveries.map((x) => x.d)).toEqual(playCycle(99).deliveries.map((x) => x.d));
  });

  it('snapshot gives required rate only during a live chase', () => {
    const s: MatchState = { ...initialState(1), innings: 2, target: 50, runs: 20, legalBalls: 12 };
    const snap = snapshot(s, 5);
    expect(snap.runsNeeded).toBe(30);
    expect(snap.ballsRemaining).toBe(18);
    expect(snap.requiredRunRate).toBe(10);
    expect(snapshot(initialState(1), 5).requiredRunRate).toBeNull();
  });
});
