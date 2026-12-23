import { describe, expect, it } from 'vitest';
import { computeScore, type BallLike } from '../src/score/compute.js';

const ball = (o: Partial<BallLike> = {}): BallLike => ({
  over: 1, isLegal: true, runsBat: 0, extrasType: null, extrasRuns: 0, batter: 'A', nonStriker: 'B', bowler: 'X', wicketType: null, playerOut: null, ...o,
});

describe('computeScore', () => {
  it('empty innings', () => {
    const c = computeScore([]);
    expect(c).toMatchObject({ runs: 0, wickets: 0, legalBalls: 0, overs: '0.0', runRate: 0 });
  });

  it('6 legal balls is one over', () => {
    const c = computeScore(Array.from({ length: 6 }, () => ball({ runsBat: 1 })));
    expect(c.overs).toBe('1.0');
    expect(c.runRate).toBe(6);
  });

  it('wides add runs but are not legal balls, not balls faced, charged to bowler', () => {
    const c = computeScore([ball({ extrasType: 'wide', extrasRuns: 1, isLegal: false }), ball({ runsBat: 4 })]);
    expect(c.runs).toBe(5);
    expect(c.legalBalls).toBe(1);
    expect(c.overs).toBe('0.1');
    expect(c.extras).toMatchObject({ wides: 1, total: 1 });
    expect(c.batters.find((b) => b.name === 'A')!.balls).toBe(1);
    expect(c.bowlers[0]).toMatchObject({ runs: 5, legalBalls: 1, wides: 1 });
  });

  it('no-ball: 1 extra + bat runs, not legal, but counts as a ball faced', () => {
    const c = computeScore([ball({ extrasType: 'noball', extrasRuns: 1, runsBat: 4, isLegal: false })]);
    expect(c.runs).toBe(5);
    expect(c.legalBalls).toBe(0);
    const a = c.batters.find((b) => b.name === 'A')!;
    expect(a).toMatchObject({ runs: 4, balls: 1, fours: 1 });
    expect(c.bowlers[0].runs).toBe(5);
  });

  it('leg-byes and byes are not charged to the bowler or the batter', () => {
    const c = computeScore([ball({ extrasType: 'legbye', extrasRuns: 1 }), ball({ extrasType: 'bye', extrasRuns: 2 })]);
    expect(c.runs).toBe(3);
    expect(c.legalBalls).toBe(2);
    expect(c.bowlers[0].runs).toBe(0);
    expect(c.batters.find((b) => b.name === 'A')!).toMatchObject({ runs: 0, balls: 2 });
    expect(c.extras).toMatchObject({ legByes: 1, byes: 2, total: 3 });
  });

  it('run out is not credited to the bowler; others are', () => {
    const c = computeScore([
      ball({ wicketType: 'bowled', playerOut: 'A' }),
      ball({ batter: 'C', wicketType: 'run out', playerOut: 'C' }),
    ]);
    expect(c.wickets).toBe(2);
    expect(c.bowlers[0].wickets).toBe(1);
    expect(c.batters.find((b) => b.name === 'A')!.dismissal).toBe('b X');
    expect(c.batters.find((b) => b.name === 'C')!.dismissal).toBe('run out');
    expect(c.fallOfWickets).toEqual([
      { wicket: 1, runs: 0, player: 'A', overs: '0.1' },
      { wicket: 2, runs: 0, player: 'C', overs: '0.2' },
    ]);
  });

  it('run rate and economy round to 2 decimals', () => {
    const c = computeScore([ball({ runsBat: 1 }), ball({ runsBat: 0 }), ball({ runsBat: 0 }), ball({ runsBat: 0 })]);
    expect(c.runRate).toBe(1.5);
    const d = computeScore([ball({ runsBat: 1 }), ball(), ball(), ball(), ball(), ball(), ball()]);
    expect(d.runRate).toBe(0.86); // 1 run off 7 balls
    expect(d.bowlers[0].economy).toBe(0.86);
  });

  it('tracks runs per over', () => {
    const c = computeScore([ball({ over: 1, runsBat: 4 }), ball({ over: 1, extrasType: 'wide', extrasRuns: 1, isLegal: false }), ball({ over: 2, runsBat: 6, bowler: 'Y' })]);
    expect(c.overRuns).toEqual([
      { over: 1, runs: 5, wickets: 0 },
      { over: 2, runs: 6, wickets: 0 },
    ]);
  });

  it('strike rate', () => {
    const c = computeScore([ball({ runsBat: 4 }), ball({ runsBat: 0 })]);
    expect(c.batters.find((b) => b.name === 'A')!.strikeRate).toBe(200);
  });
});
