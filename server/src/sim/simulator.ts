import type pg from 'pg';
import type { Db } from '../db/pool.js';
import type { Store } from '../infra/store.js';
import { channelFor, controlChannel } from '../ws/channels.js';
import { toBallMessage, type BallMessage, type BallRow } from '../matches/repo.js';
import { snapshot, type MatchState, type Rng } from './engine.js';
import { matchSource } from './source.js';

export type SimCommand =
  | { action: 'pause' }
  | { action: 'resume' }
  | { action: 'reset' }
  | { action: 'step' }
  | { action: 'speed'; intervalMs: number };

export interface SimulatorOptions {
  db: Db;
  store: Store;
  matchId: string;
  instanceId: string;
  intervalMs: number;
  autostart: boolean;
  rng?: Rng;
  onCommitted?: (ball: BallMessage, events: string[]) => Promise<void> | void;
  onReset?: (oldCycle: number) => Promise<void> | void;
  log?: (msg: string) => void;
}

const LOCK_TTL_MS = 6000;
const LOCK_RENEW_MS = 2000;
const MAX_PAUSE_MS = 60_000; // the demo must stay live, so a pause always ends by itself

class LostLeadership extends Error {}

/**
 * Drives the always-live demo match.
 *
 * Exactly one instance bowls: leadership is a Redis lock (renewed every 2 s, 6 s TTL),
 * and every ball write is fenced by an epoch stored on the match row. If a paused or
 * partitioned old leader wakes up after a new one took over, its write fails the epoch
 * check instead of creating a duplicate or out-of-order ball.
 */
export class Simulator {
  private leader = false;
  private epoch = 0;
  private running: boolean;
  private stopped = false;
  private ticking = false;
  private tickTimer?: NodeJS.Timeout;
  private lockTimer?: NodeJS.Timeout;
  private resumeTimer?: NodeJS.Timeout;
  private unsubscribe?: () => Promise<void>;
  private intervalMs: number;
  private rng: Rng;
  private log: (m: string) => void;

  constructor(private o: SimulatorOptions) {
    this.running = o.autostart;
    this.intervalMs = o.intervalMs;
    this.rng = o.rng ?? Math.random;
    this.log = o.log ?? ((m) => console.log(`[sim ${o.instanceId}] ${m}`));
  }

  get isLeader() {
    return this.leader;
  }
  get isRunning() {
    return this.running;
  }
  get interval() {
    return this.intervalMs;
  }

  private get lockKey() {
    return `sim:leader:${this.o.matchId}`;
  }

  async start(): Promise<void> {
    this.unsubscribe = await this.o.store.subscribe(controlChannel(this.o.matchId), (raw) => {
      if (!this.leader) return;
      try {
        void this.apply(JSON.parse(raw) as SimCommand);
      } catch {
        /* ignore malformed */
      }
    });
    await this.electionTick();
    this.lockTimer = setInterval(() => void this.electionTick(), LOCK_RENEW_MS);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    clearInterval(this.lockTimer);
    clearTimeout(this.tickTimer);
    clearTimeout(this.resumeTimer);
    await this.unsubscribe?.();
    if (this.leader) await this.o.store.releaseLock(this.lockKey, this.o.instanceId).catch(() => {});
    this.leader = false;
  }

  /** Route a command to whichever instance is leader. */
  async command(cmd: SimCommand): Promise<void> {
    await this.o.store.publish(controlChannel(this.o.matchId), JSON.stringify(cmd));
  }

  private async electionTick() {
    if (this.stopped) return;
    let ok: boolean;
    try {
      ok = await this.o.store.acquireLock(this.lockKey, this.o.instanceId, LOCK_TTL_MS);
    } catch (err) {
      // Store unreachable: keep the current role. The DB epoch still prevents double writes.
      this.log(`lock check failed: ${(err as Error).message}`);
      return;
    }
    if (ok && !this.leader) await this.becomeLeader();
    else if (!ok && this.leader) this.resign('lock lost');
  }

  private async becomeLeader() {
    // A new epoch strictly greater than any previous leader's, assigned atomically by Postgres.
    const { rows } = await this.o.db.query<{ sim_epoch: number }>(
      'UPDATE matches SET sim_epoch = GREATEST(sim_epoch + 1, $2) WHERE id = $1 RETURNING sim_epoch',
      [this.o.matchId, Date.now()],
    );
    if (!rows[0]) throw new Error(`match ${this.o.matchId} not found`);
    this.epoch = rows[0].sim_epoch;
    this.leader = true;
    this.log(`became leader (epoch ${this.epoch})`);
    if (this.running) this.schedule(0);
  }

  private resign(reason: string) {
    this.leader = false;
    clearTimeout(this.tickTimer);
    this.log(`resigned leadership: ${reason}`);
  }

  private schedule(delayMs: number) {
    clearTimeout(this.tickTimer);
    if (this.stopped || !this.leader || !this.running) return;
    this.tickTimer = setTimeout(() => void this.loop(), delayMs);
  }

  private async loop() {
    const started = Date.now();
    await this.bowlOnce().catch((err) => this.log(`tick failed: ${(err as Error).message}`));
    // Compensate for the time the tick took so the cadence stays at intervalMs.
    this.schedule(Math.max(0, this.intervalMs - (Date.now() - started)));
  }

  async apply(cmd: SimCommand): Promise<void> {
    switch (cmd.action) {
      case 'pause':
        this.running = false;
        clearTimeout(this.tickTimer);
        clearTimeout(this.resumeTimer);
        this.resumeTimer = setTimeout(() => void this.apply({ action: 'resume' }), MAX_PAUSE_MS);
        this.log('paused (auto-resume in 60 s)');
        break;
      case 'resume':
        clearTimeout(this.resumeTimer);
        if (!this.running) {
          this.running = true;
          this.schedule(0);
          this.log('resumed');
        }
        break;
      case 'speed':
        this.intervalMs = Math.min(3000, Math.max(200, Math.round(cmd.intervalMs)));
        this.log(`interval set to ${this.intervalMs} ms`);
        break;
      case 'step':
        await this.bowlOnce();
        break;
      case 'reset':
        await this.reset();
        break;
    }
  }

  /** End the current match cycle now; the next ball starts a fresh match (same id, seq keeps rising). */
  private async reset() {
    const { rows } = await this.o.db.query<{ cycle: number; sim_state: MatchState | null }>(
      `UPDATE matches
         SET sim_state = COALESCE(sim_state, '{}'::jsonb) || '{"matchComplete": true, "inningsComplete": true}'::jsonb,
             innings = 2, innings_complete = true
       WHERE id = $1 AND sim_epoch = $2
       RETURNING cycle, sim_state`,
      [this.o.matchId, this.epoch],
    );
    if (!rows[0]) return;
    if (!rows[0].sim_state || !rows[0].sim_state.cycle) {
      await this.o.db.query('UPDATE matches SET sim_state = $2 WHERE id = $1', [this.o.matchId, JSON.stringify({ ...matchSource().initialState(rows[0].cycle), matchComplete: true, inningsComplete: true })]);
    }
    this.log(`reset: cycle ${rows[0].cycle} ended`);
    await this.o.onReset?.(rows[0].cycle);
    await this.o.store.publish(channelFor(this.o.matchId), JSON.stringify({ type: 'match_reset', matchId: this.o.matchId, cycle: rows[0].cycle }));
  }

  /** Bowl one delivery: one transaction, fenced by epoch, published only after commit. */
  async bowlOnce(): Promise<BallMessage | null> {
    if (!this.leader || this.ticking) return null;
    this.ticking = true;
    try {
      const client = await this.o.db.connect();
      let ball: BallMessage;
      let events: string[];
      try {
        await client.query('BEGIN');
        ({ ball, events } = await this.writeBall(client));
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        if (err instanceof LostLeadership) {
          this.resign('fenced out by a newer leader');
          return null;
        }
        throw err;
      } finally {
        client.release();
      }
      ball.ts = Date.now(); // publish time, used by clients/load test to measure fan-out latency
      await this.o.store.publish(channelFor(this.o.matchId), JSON.stringify(ball));
      // Side effects (scoring, commentary) never delay the next ball.
      Promise.resolve(this.o.onCommitted?.(ball, events)).catch((err) => this.log(`onCommitted failed: ${(err as Error).message}`));
      return ball;
    } finally {
      this.ticking = false;
    }
  }

  private async writeBall(c: pg.PoolClient): Promise<{ ball: BallMessage; events: string[] }> {
    const { rows } = await c.query<{
      sim_state: MatchState | null; last_seq: number; sim_epoch: number; overs_per_innings: number; cycle: number; innings: number; current_over: number;
    }>('SELECT sim_state, last_seq, sim_epoch, overs_per_innings, cycle, innings, current_over FROM matches WHERE id = $1 FOR UPDATE', [this.o.matchId]);
    const m = rows[0];
    if (!m) throw new Error(`match ${this.o.matchId} not found`);
    if (Number(m.sim_epoch) !== this.epoch) throw new LostLeadership();

    const src = matchSource();
    const prev = m.sim_state?.cycle ? m.sim_state : src.initialState(m.cycle);
    const { delivery: d, state, events } = src.step(prev, m.overs_per_innings, this.rng);
    if (d.cycle !== m.cycle || d.innings !== m.innings || d.over !== m.current_over) events.unshift('over_start');

    const seq = Number(m.last_seq) + 1;
    const score = snapshot(state, m.overs_per_innings, src.teams);
    const ins = await c.query<BallRow>(
      `INSERT INTO balls (match_id, seq, cycle, innings, over, ball_in_over, batting_team, batter, non_striker, bowler,
                          runs_bat, extras_type, extras_runs, is_legal, wicket_type, player_out, score, events, fielder, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19, clock_timestamp())
       RETURNING *`,
      [
        this.o.matchId, seq, d.cycle, d.innings, d.over, d.ballInOver, d.battingTeam, d.batter, d.nonStriker, d.bowler,
        d.runsBat, d.extrasType, d.extrasRuns, d.isLegal, d.wicketType, d.playerOut, JSON.stringify(score), events, d.fielder ?? null,
      ],
    );
    await c.query(
      `UPDATE matches SET last_seq = $2, sim_state = $3, cycle = $4, innings = $5, current_over = $6, innings_complete = $7, status = 'live'
       WHERE id = $1`,
      [this.o.matchId, seq, JSON.stringify(state), d.cycle, d.innings, d.over, state.inningsComplete],
    );
    return { ball: toBallMessage(ins.rows[0]), events };
  }
}
