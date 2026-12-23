import { describe, expect, it } from 'vitest';
import { bucketOf, pointsFor, predictionWindow } from '../src/predictions/rules.js';

describe('prediction rules', () => {
  it('buckets runs at the boundaries', () => {
    expect([0, 5, 6, 10, 11, 36].map(bucketOf)).toEqual(['0-5', '0-5', '6-10', '6-10', '11+', '11+']);
  });

  it('scores 10 for exact, 3 for adjacent, 0 otherwise', () => {
    expect(pointsFor('0-5', 3)).toBe(10);
    expect(pointsFor('0-5', 8)).toBe(3);
    expect(pointsFor('0-5', 14)).toBe(0);
    expect(pointsFor('6-10', 0)).toBe(3);
    expect(pointsFor('6-10', 11)).toBe(3);
    expect(pointsFor('6-10', 7)).toBe(10);
    expect(pointsFor('11+', 2)).toBe(0);
    expect(pointsFor('11+', 10)).toBe(3);
    expect(pointsFor('11+', 20)).toBe(10);
  });

  const base = { cycle: 3, innings: 1, current_over: 0, innings_complete: false, overs_per_innings: 5 };

  it('opens over 1 before the first ball', () => {
    expect(predictionWindow(base)).toEqual({ cycle: 3, innings: 1, over: 1 });
  });
  it('opens the next over while the current one is bowled', () => {
    expect(predictionWindow({ ...base, current_over: 2 })).toEqual({ cycle: 3, innings: 1, over: 3 });
  });
  it('during the last over of innings 1, opens innings 2 over 1', () => {
    expect(predictionWindow({ ...base, current_over: 5 })).toEqual({ cycle: 3, innings: 2, over: 1 });
  });
  it('after innings 1 ends early (all out), opens innings 2 over 1', () => {
    expect(predictionWindow({ ...base, current_over: 3, innings_complete: true })).toEqual({ cycle: 3, innings: 2, over: 1 });
  });
  it('after the chase ends, opens the next match cycle', () => {
    expect(predictionWindow({ ...base, innings: 2, current_over: 4, innings_complete: true })).toEqual({ cycle: 4, innings: 1, over: 1 });
    expect(predictionWindow({ ...base, innings: 2, current_over: 5 })).toEqual({ cycle: 4, innings: 1, over: 1 });
  });
});
