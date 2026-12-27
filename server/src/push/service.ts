import webpush from 'web-push';
import type { Db } from '../db/pool.js';
import type { BallMessage } from '../matches/repo.js';

export interface PushSubscriptionJson {
  endpoint: string;
  keys: { p256dh: string; auth: string };
}

export type PushSender = (sub: PushSubscriptionJson, payload: string) => Promise<void>;

// The server POSTs to a subscription's endpoint on every wicket, so only real browser push services are
// accepted: anything else would let a caller point our server at an arbitrary (e.g. internal) address.
const PUSH_HOSTS = [/^fcm\.googleapis\.com$/, /^android\.googleapis\.com$/, /^updates\.push\.services\.mozilla\.com$/, /^(?:[a-z0-9-]+\.)*push\.apple\.com$/, /^(?:[a-z0-9-]+\.)*notify\.windows\.com$/];
export function isPushServiceUrl(u: string): boolean {
  try {
    const url = new URL(u);
    return url.protocol === 'https:' && !url.port && !url.username && !url.password && PUSH_HOSTS.some((h) => h.test(url.hostname));
  } catch {
    return false;
  }
}

const MAX_SUBSCRIBERS_PER_SEND = 5000;
const SEND_CONCURRENCY = 20;

/**
 * Wicket alerts via the standard Web Push protocol (VAPID). Runs on the simulator
 * leader only, so each wicket is pushed once however many instances there are.
 * Dead subscriptions (404/410 from the push service) are deleted.
 */
export class PushService {
  readonly enabled: boolean;
  private send: PushSender;
  sent = 0;
  failed = 0;

  constructor(
    private db: Db,
    readonly publicKey: string | null,
    privateKey: string | null,
    subject: string,
    sender?: PushSender,
  ) {
    this.enabled = !!(sender || (publicKey && privateKey));
    if (sender) this.send = sender;
    else {
      if (publicKey && privateKey) webpush.setVapidDetails(subject, publicKey, privateKey);
      this.send = async (sub, payload) => {
        await webpush.sendNotification(sub, payload, { TTL: 60, urgency: 'high' });
      };
    }
  }

  async subscribe(matchId: string, sub: PushSubscriptionJson, userId: string | null) {
    await this.db.query(
      `INSERT INTO push_subscriptions (endpoint, match_id, user_id, p256dh, auth) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (endpoint) DO UPDATE SET match_id = $2, user_id = COALESCE($3, push_subscriptions.user_id), p256dh = $4, auth = $5`,
      [sub.endpoint, matchId, userId, sub.keys.p256dh, sub.keys.auth],
    );
  }

  async unsubscribe(endpoint: string) {
    const r = await this.db.query('DELETE FROM push_subscriptions WHERE endpoint = $1', [endpoint]);
    return (r.rowCount ?? 0) > 0;
  }

  async notifyWicket(ball: BallMessage) {
    if (!this.enabled || !ball.wicket) return;
    const s = ball.score;
    const payload = JSON.stringify({
      title: `WICKET! ${ball.wicket.playerOut} ${ball.wicket.type === 'run out' ? 'run out' : `${ball.wicket.type}, b ${ball.bowler}`}`,
      body: `${s.battingTeam} ${s.runs}/${s.wickets} (${s.overs} ov)${s.innings === 2 && s.runsNeeded !== null && !s.matchComplete ? `, need ${s.runsNeeded} from ${s.ballsRemaining}` : ''}`,
      url: `/?match=${ball.matchId}`,
      tag: `krikbuzz-${ball.matchId}-wicket`,
      seq: ball.seq,
    });
    const { rows } = await this.db.query<{ endpoint: string; p256dh: string; auth: string }>(
      'SELECT endpoint, p256dh, auth FROM push_subscriptions WHERE match_id = $1 LIMIT $2',
      [ball.matchId, MAX_SUBSCRIBERS_PER_SEND],
    );
    let i = 0;
    const worker = async () => {
      while (i < rows.length) {
        const r = rows[i++];
        // Checked again at send time, so a row stored before the allowlist existed is never contacted.
        if (!isPushServiceUrl(r.endpoint)) {
          await this.unsubscribe(r.endpoint).catch(() => {});
          continue;
        }
        try {
          await this.send({ endpoint: r.endpoint, keys: { p256dh: r.p256dh, auth: r.auth } }, payload);
          this.sent++;
        } catch (err) {
          this.failed++;
          const code = (err as { statusCode?: number }).statusCode;
          if (code === 404 || code === 410) await this.unsubscribe(r.endpoint).catch(() => {});
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(SEND_CONCURRENCY, rows.length) }, worker));
  }
}
