export const BUCKETS = ['0-5', '6-10', '11+'] as const;
export type Bucket = (typeof BUCKETS)[number];

export function bucketOf(runs: number): Bucket {
  if (runs <= 5) return '0-5';
  if (runs <= 10) return '6-10';
  return '11+';
}

/** 10 for the right bucket, 3 for the adjacent one, 0 otherwise. */
export function pointsFor(predicted: Bucket, actualRuns: number): number {
  const diff = Math.abs(BUCKETS.indexOf(predicted) - BUCKETS.indexOf(bucketOf(actualRuns)));
  return diff === 0 ? 10 : diff === 1 ? 3 : 0;
}

export interface WindowState {
  cycle: number;
  innings: number;
  current_over: number; // last over with a delivery in the current innings (0 = none yet)
  innings_complete: boolean;
  overs_per_innings: number;
}

export interface PredictionWindow {
  cycle: number;
  innings: number;
  over: number;
}

/**
 * The only over open for predictions: the next one that has not started.
 * An over locks the moment its first delivery (legal or not) is stored.
 * There is no pause between overs (a ball at least every 3 s), so the
 * window for over N+1 is open while over N is being bowled.
 */
export function predictionWindow(s: WindowState): PredictionWindow {
  const nextInnings = (): PredictionWindow =>
    s.innings === 1 ? { cycle: s.cycle, innings: 2, over: 1 } : { cycle: s.cycle + 1, innings: 1, over: 1 };
  if (s.innings_complete) return nextInnings();
  if (s.current_over < s.overs_per_innings) return { cycle: s.cycle, innings: s.innings, over: s.current_over + 1 };
  return nextInnings();
}
