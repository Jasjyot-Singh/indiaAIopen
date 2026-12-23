import type { Db } from '../db/pool.js';
import type { Store } from '../infra/store.js';
import type { Llm } from '../ai/llm.js';
import type { BallMessage } from '../matches/repo.js';
import type { PredictionService } from '../predictions/service.js';
import { generateCommentary } from '../ai/commentary.js';
import { channelFor, presenceKey } from '../ws/channels.js';
import { predictionWindow } from '../predictions/rules.js';

const KEEP_CYCLES = 20; // older match cycles are pruned so ?since=0 stays bounded
const COMMENTARY_CONCURRENCY = 2;
const COMMENTARY_MAX_QUEUE = 4;

/**
 * Everything that happens AFTER a ball is committed and published.
 * Runs on the simulator leader only, so each side effect happens once.
 */
export class LiveOrchestrator {
  private queue: BallMessage[] = [];
  private active = 0;

  constructor(
    private db: Db,
    private store: Store,
    private llm: Llm,
    private predictions: PredictionService,
    private oversPerInnings: number,
    private log: (m: string) => void = (m) => console.log(`[live] ${m}`),
  ) {}

  private publish(matchId: string, msg: object) {
    return this.store.publish(channelFor(matchId), JSON.stringify(msg));
  }

  async onBall(ball: BallMessage, events: string[]): Promise<void> {
    this.enqueueCommentary(ball);
    const { matchId, cycle, innings, over } = ball;

    if (events.includes('over_start')) {
      await this.publish(matchId, {
        type: 'over_locked', matchId, cycle, innings, over,
        window: predictionWindow({ cycle, innings, current_over: over, innings_complete: ball.score.inningsComplete, overs_per_innings: this.oversPerInnings }),
      });
    }

    if (events.includes('over_complete') || events.includes('innings_end')) {
      const result = await this.predictions.scoreOver(matchId, cycle, innings, over);
      if (events.includes('innings_end')) await this.predictions.voidUnplayed(matchId, cycle, innings, over);
      if (result) {
        await this.publish(matchId, { type: 'over_result', matchId, ...result });
        await this.publish(matchId, { type: 'leaderboard', matchId, leaderboard: await this.predictions.leaderboard(matchId) });
      }
    }

    if (events.includes('innings_end')) {
      await this.publish(matchId, { type: 'innings_end', matchId, cycle, innings, score: ball.score });
    }

    if (events.includes('match_start')) {
      const pruned = await this.db.query('DELETE FROM balls WHERE match_id = $1 AND cycle < $2', [matchId, cycle - KEEP_CYCLES]);
      if (pruned.rowCount) this.log(`pruned ${pruned.rowCount} balls from old cycles`);
    }
  }

  async onReset(matchId: string, oldCycle: number) {
    await this.predictions.voidCycle(matchId, oldCycle);
  }

  // ---- commentary: bounded queue, never blocks the feed, sheds load to templates

  private enqueueCommentary(ball: BallMessage) {
    this.queue.push(ball);
    while (this.queue.length > COMMENTARY_MAX_QUEUE) {
      const dropped = this.queue.shift()!;
      void this.finishCommentary(dropped, false); // too far behind live: template instantly
    }
    this.pump();
  }

  private pump() {
    while (this.active < COMMENTARY_CONCURRENCY && this.queue.length) {
      const ball = this.queue.shift()!;
      this.active++;
      void this.finishCommentary(ball, true).finally(() => {
        this.active--;
        this.pump();
      });
    }
  }

  private async finishCommentary(ball: BallMessage, allowLlm: boolean) {
    try {
      // Only spend LLM calls when someone is watching; otherwise a template is enough.
      const watching = allowLlm && this.llm.enabled ? (await this.store.getPresence(presenceKey(ball.matchId))) > 0 : false;
      const { text, source } = await generateCommentary(ball, this.llm, { useLlm: watching });
      await this.db.query('UPDATE balls SET commentary = $3, commentary_source = $4 WHERE match_id = $1 AND seq = $2', [ball.matchId, ball.seq, text, source]);
      await this.publish(ball.matchId, { type: 'commentary', matchId: ball.matchId, seq: ball.seq, text, source });
    } catch (err) {
      this.log(`commentary failed for seq ${ball.seq}: ${(err as Error).message}`);
    }
  }

  /** For tests: wait until queued commentary is done. */
  async drain(timeoutMs = 5000) {
    const until = Date.now() + timeoutMs;
    while ((this.active > 0 || this.queue.length > 0) && Date.now() < until) await new Promise((r) => setTimeout(r, 10));
  }
}
