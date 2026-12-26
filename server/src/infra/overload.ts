import { monitorEventLoopDelay } from 'node:perf_hooks';
import type { RequestHandler, Response } from 'express';
import { HttpError } from '../http/errors.js';

/**
 * Overload control: when the machine is saturated, keep the live score up and let extras wait.
 *
 * Load signal: event-loop delay. In Node every queued request waits on the one event loop, so its
 * delay IS the queueing time (WeChat's DAGOR uses average queueing time for the same reason; CPU %
 * reacts late and lies on shared vCPUs). We sample the p99 every 500 ms, plus in-flight requests.
 *
 * Criticality (after Google SRE's request criticality and Netflix's prioritised load shedding):
 *   critical   - the score itself: snapshot reads, the WebSocket, health.   Never shed.
 *   deferrable - fan writes and logins: chat, predictions, signup/login.   Shed only when overloaded.
 *   sheddable  - extras: AI answers, AI headlines, push subscribe.         Shed first, when pressured.
 * A shed request gets 503 + a jittered Retry-After (AWS: back off with jitter, so retries don't
 * arrive as a second synchronized wave). The level only steps down after a few calm samples
 * (hysteresis), so it doesn't flap at the threshold.
 */
export type Criticality = 'critical' | 'deferrable' | 'sheddable';
export type Level = 0 | 1 | 2; // 0 normal, 1 pressured, 2 overloaded

export interface OverloadOptions {
  /** Event-loop delay p99 (ms) above which the instance is pressured / overloaded. */
  pressuredLagMs?: number;
  overloadedLagMs?: number;
  /** In-flight HTTP requests above which the instance is pressured / overloaded. */
  pressuredInflight?: number;
  overloadedInflight?: number;
  sampleMs?: number;
  /** Force a level (tests, drills). */
  force?: Level | null;
}

const CALM_SAMPLES = 4; // 2 s below the threshold before stepping down
const HOT_SAMPLES = 2; // 1 s above it before stepping up: a GC pause or one sync job is not overload

export class Overload {
  private h = monitorEventLoopDelay({ resolution: 10 });
  private timer?: NodeJS.Timeout;
  private calm = 0;
  private hot = 0;
  level: Level = 0;
  lagP99 = 0;
  inflight = 0;
  peakInflight = 0;
  readonly shed: Record<Exclude<Criticality, 'critical'>, number> = { deferrable: 0, sheddable: 0 };
  private o: Required<Omit<OverloadOptions, 'force'>> & { force: Level | null };

  constructor(opts: OverloadOptions = {}) {
    this.o = { pressuredLagMs: 80, overloadedLagMs: 250, pressuredInflight: 500, overloadedInflight: 2000, sampleMs: 500, force: null, ...opts };
  }

  start() {
    this.h.enable();
    this.timer = setInterval(() => this.sample(), this.o.sampleMs);
    this.timer.unref();
    return this;
  }

  stop() {
    clearInterval(this.timer);
    this.h.disable();
  }

  /** Pin a level (drills, tests); null hands control back to the measurements, starting from normal. */
  force(level: Level | null) {
    this.o.force = level;
    this.level = level ?? 0;
    this.hot = 0;
    this.calm = 0;
  }

  private sample() {
    this.lagP99 = Math.round(this.h.percentile(99) / 1e6);
    this.h.reset();
    if (this.o.force !== null) {
      this.level = this.o.force;
      return;
    }
    const target: Level =
      this.lagP99 >= this.o.overloadedLagMs || this.inflight >= this.o.overloadedInflight ? 2
        : this.lagP99 >= this.o.pressuredLagMs || this.inflight >= this.o.pressuredInflight ? 1
          : 0;
    if (target > this.level) {
      this.calm = 0;
      if (++this.hot >= HOT_SAMPLES) {
        this.level = target;
        this.hot = 0;
      }
    } else if (target === this.level) {
      this.calm = 0;
      this.hot = 0;
    } else if ((this.hot = 0), ++this.calm >= CALM_SAMPLES) {
      this.level = (this.level - 1) as Level;
      this.calm = 0;
    }
  }

  /** Would a request of this criticality be admitted right now? */
  admits(c: Criticality) {
    if (c === 'critical') return true;
    if (c === 'sheddable') return this.level === 0;
    return this.level < 2;
  }

  /** Counts in-flight requests (the second load signal). */
  track: RequestHandler = (_req, res, next) => {
    this.inflight++;
    if (this.inflight > this.peakInflight) this.peakInflight = this.inflight;
    let done = false;
    const end = () => {
      if (!done) {
        done = true;
        this.inflight--;
      }
    };
    res.on('finish', end);
    res.on('close', end);
    next();
  };

  /** Middleware: reject this route early (before any DB or CPU work) when its tier is being shed. */
  guard(c: Exclude<Criticality, 'critical'>): RequestHandler {
    return (_req, res, next) => {
      if (this.admits(c)) return next();
      this.shed[c]++;
      throw overloaded(res, c === 'sheddable' ? 4000 : 2000);
    };
  }

  stats() {
    return { level: ['normal', 'pressured', 'overloaded'][this.level], lagP99Ms: this.lagP99, inflight: this.inflight, peakInflight: this.peakInflight, shed: { ...this.shed } };
  }
}

/** 503 with a jittered Retry-After: base..2*base ms, so retries spread out instead of re-synchronising. */
export function overloaded(res: Response, baseMs: number, message = 'The server is busy with the live match; try again in a moment') {
  const retryAfterMs = Math.round(baseMs + Math.random() * baseMs);
  res.setHeader('Retry-After', String(Math.ceil(retryAfterMs / 1000)));
  return new HttpError(503, 'overloaded', message, { retryAfterMs });
}

/**
 * Bulkhead with queue-time admission: at most `concurrency` jobs at once and at most `maxQueue`
 * waiting. Each job's run time is measured (EWMA), so the bulkhead knows how long a new arrival
 * would wait; if that exceeds `maxWaitMs` it is refused *now*, with that estimate as its
 * Retry-After, instead of queueing only to time out later (DAGOR and CoDel admit on queueing
 * delay for the same reason: a request that can't be served in time should fail fast and cheap).
 * A job that still outlives its deadline in the queue is dropped before it runs: nobody is
 * waiting for its answer (AWS Builders' Library). Used for bcrypt, the one CPU-heavy step a login
 * storm repeats thousands of times.
 */
export class Bulkhead {
  private active = 0;
  private queue: Array<{ run: () => void; drop: () => void; at: number }> = [];
  rejected = 0;
  expired = 0;
  completed = 0;
  /** Smoothed run time of one job (ms); 0 until the first job finishes (optimistic start). */
  avgMs = 0;

  constructor(readonly name: string, private concurrency: number, private maxQueue: number, private maxWaitMs: number) {}

  /** How long a job arriving now would wait for a slot. */
  estimatedWaitMs() {
    return Math.ceil((this.queue.length + 1) / this.concurrency) * this.avgMs;
  }

  run<T>(job: () => Promise<T>): Promise<T> {
    if (this.active < this.concurrency) return this.exec(job);
    const wait = this.estimatedWaitMs();
    if (this.queue.length >= this.maxQueue || wait > this.maxWaitMs) {
      this.rejected++;
      return Promise.reject(new BulkheadFull(this.name, Math.max(wait, this.avgMs)));
    }
    return new Promise<T>((resolve, reject) => {
      this.queue.push({
        at: Date.now(),
        run: () => this.exec(job).then(resolve, reject),
        drop: () => reject(new BulkheadFull(this.name, this.estimatedWaitMs())),
      });
    });
  }

  private async exec<T>(job: () => Promise<T>): Promise<T> {
    this.active++;
    const t0 = performance.now();
    try {
      return await job();
    } finally {
      const ms = performance.now() - t0;
      this.avgMs = this.avgMs === 0 ? ms : this.avgMs * 0.8 + ms * 0.2;
      this.active--;
      this.completed++;
      this.next();
    }
  }

  private next() {
    while (this.queue.length && this.active < this.concurrency) {
      const item = this.queue.shift()!;
      if (Date.now() - item.at > this.maxWaitMs) {
        this.expired++;
        item.drop();
        continue;
      }
      item.run();
    }
  }

  stats() {
    return { active: this.active, queued: this.queue.length, completed: this.completed, rejected: this.rejected, expired: this.expired, avgJobMs: Math.round(this.avgMs) };
  }
}

export class BulkheadFull extends Error {
  /** When a slot is likely to be free: the Retry-After to give the client. */
  constructor(name: string, readonly retryAfterMs = 1000) {
    super(`${name} is at capacity`);
  }
}
