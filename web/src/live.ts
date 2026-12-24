import { useSyncExternalStore } from 'react';
import { api } from './api';
import type { Ball, Catchup, ChatMessage, InningsSummary, LeaderRow, MatchSummary, OverResult, PredictionWindow, Score } from './types';

export type ConnStatus = 'connecting' | 'live' | 'reconnecting' | 'offline';

export interface LiveState {
  matchId: string;
  match: MatchSummary | null;
  conn: ConnStatus;
  loadError: string | null;
  /** Highest seq applied. Every reconnect asks the server for seq > lastSeq. */
  lastSeq: number;
  balls: Ball[]; // ascending, capped
  score: Score | null;
  presence: number;
  leaderboard: LeaderRow[];
  chat: ChatMessage[];
  summaries: InningsSummary[];
  lastOverResult: OverResult | null;
  replaying: boolean;
  /** When the state came from the offline snapshot (ms), until fresh data arrives. */
  staleSince: number | null;
  catchup: Catchup | null;
  announcement: { id: number; text: string } | null;
}

const MAX_BALLS = 240; // > one full match loop (2 x 5 overs + extras), so the scorecard is complete
const MAX_CHAT = 120;
const INITIAL_BACKLOG = 150;
const CATCHUP_MIN_BALLS = 6;
const SNAP_KEY = (id: string) => `kb:snap:${id}`;
const SEEN_KEY = (id: string) => `kb:seen:${id}`;

type Listener = () => void;
type Events = { overResult: OverResult; ball: Ball };

/** The next over open for predictions; same rule as server/src/predictions/rules.ts. */
export function predictionWindowFor(score: Score | null, latest: Ball | null, oversPerInnings: number): PredictionWindow | null {
  if (!score || !latest) return { cycle: score?.cycle ?? 1, innings: 1, over: 1 };
  const next = (): PredictionWindow => (score.innings === 1 ? { cycle: score.cycle, innings: 2, over: 1 } : { cycle: score.cycle + 1, innings: 1, over: 1 });
  if (score.inningsComplete) return next();
  if (latest.over < oversPerInnings) return { cycle: score.cycle, innings: score.innings, over: latest.over + 1 };
  return next();
}

export class LiveStore {
  state: LiveState;
  private listeners = new Set<Listener>();
  private handlers: { [K in keyof Events]: Set<(e: Events[K]) => void> } = { overResult: new Set(), ball: new Set() };
  private ws: WebSocket | null = null;
  private attempts = 0;
  private retryTimer?: number;
  private snapTimer?: number;
  private stopped = false;
  private announceId = 0;
  private filling = false;
  private lastMessageAt = 0;
  private watchdog?: number;
  private gen = 0; // bumps on every start/stop so a stale async start() can't connect twice

  constructor(matchId: string) {
    this.state = {
      matchId, match: null, conn: 'connecting', loadError: null, lastSeq: 0, balls: [], score: null, presence: 0,
      leaderboard: [], chat: [], summaries: [], lastOverResult: null, replaying: false, staleSince: null, catchup: null, announcement: null,
    };
    this.restoreSnapshot();
  }

  // ---- external store plumbing
  subscribe = (l: Listener) => {
    this.listeners.add(l);
    return () => {
      this.listeners.delete(l);
    };
  };
  getState = () => this.state;
  private set(patch: Partial<LiveState>) {
    this.state = { ...this.state, ...patch };
    for (const l of this.listeners) l();
  }
  on<K extends keyof Events>(event: K, fn: (e: Events[K]) => void): () => void {
    this.handlers[event].add(fn);
    return () => {
      this.handlers[event].delete(fn);
    };
  }
  private emit<K extends keyof Events>(event: K, e: Events[K]) {
    for (const fn of this.handlers[event]) fn(e);
  }

  // ---- lifecycle
  async start() {
    const gen = ++this.gen;
    this.stopped = false;
    window.addEventListener('online', this.onOnline);
    window.addEventListener('offline', this.onOffline);
    document.addEventListener('visibilitychange', this.onVisibility);
    const { matchId } = this.state;

    const [detail, chat, lb] = await Promise.allSettled([api.match(matchId), api.chatHistory(matchId), api.leaderboard(matchId)]);
    if (gen !== this.gen) return;
    if (detail.status === 'fulfilled') {
      const d = detail.value;
      const seen = this.readSeen();
      const gap = d.match.lastSeq - this.state.lastSeq;
      // A huge gap is summarised by the catch-up card; the feed just restarts from the recent past.
      // A snapshot ahead of the server (database reset) is discarded too.
      if (this.state.lastSeq === 0 || gap > 600 || gap < 0) this.set({ balls: [], lastSeq: Math.max(0, d.match.lastSeq - INITIAL_BACKLOG) });
      this.set({ match: d.match, score: this.state.score ?? d.score, summaries: mergeSummaries(this.state.summaries, d.summaries), loadError: null });
      if (seen && d.match.lastSeq - seen.seq >= CATCHUP_MIN_BALLS) void this.loadCatchup(seen.seq);
    } else if (!this.state.match) {
      this.set({ loadError: (detail.reason as Error).message ?? 'Could not load the match' });
    }
    if (chat.status === 'fulfilled') this.set({ chat: chat.value.messages });
    if (lb.status === 'fulfilled') this.set({ leaderboard: lb.value.leaderboard });
    this.connect();
    this.snapTimer = window.setInterval(() => this.saveSnapshot(), 4000);
    // Half-open sockets (network switch, sleeping phone) never fire 'close'. The server sends
    // presence every 5 s, so 20 s of silence means the connection is dead: drop it and reconnect.
    this.watchdog = window.setInterval(() => {
      if (this.ws?.readyState === WebSocket.OPEN && Date.now() - this.lastMessageAt > 20_000) this.ws.close();
    }, 5000);
  }

  stop() {
    this.gen++;
    this.stopped = true;
    clearTimeout(this.retryTimer);
    clearInterval(this.snapTimer);
    clearInterval(this.watchdog);
    window.removeEventListener('online', this.onOnline);
    window.removeEventListener('offline', this.onOffline);
    document.removeEventListener('visibilitychange', this.onVisibility);
    this.ws?.close();
  }

  retryLoad() {
    this.stop();
    this.set({ loadError: null, conn: 'connecting' });
    void this.start();
  }

  private onOnline = () => {
    clearTimeout(this.retryTimer);
    this.attempts = 0;
    if (!this.ws || this.ws.readyState > WebSocket.OPEN) this.connect();
  };
  private onOffline = () => {
    // The socket is dead (or will be): drop it now so 'online' reconnects with since=lastSeq.
    const ws = this.ws;
    this.ws = null;
    ws?.close();
    clearTimeout(this.retryTimer);
    this.set({ conn: 'offline', replaying: false });
  };
  private onVisibility = () => {
    if (document.visibilityState === 'hidden') {
      this.markSeen();
      this.saveSnapshot();
      return;
    }
    // Back in the tab: if the socket died while hidden, reconnect now (with since=lastSeq).
    if (!this.ws || this.ws.readyState > WebSocket.OPEN) this.onOnline();
    const seen = this.readSeen();
    if (seen && this.state.lastSeq - seen.seq >= CATCHUP_MIN_BALLS && Date.now() - seen.at > 20_000) void this.loadCatchup(seen.seq);
  };

  // ---- WebSocket
  private connect() {
    if (this.stopped) return;
    this.ws?.close();
    const { matchId, lastSeq } = this.state;
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    const ws = new WebSocket(`${proto}://${location.host}/ws?matchId=${encodeURIComponent(matchId)}&since=${lastSeq}`);
    this.ws = ws;
    this.set({ conn: this.state.conn === 'live' ? 'reconnecting' : this.state.conn, replaying: true });

    this.lastMessageAt = Date.now();
    ws.onmessage = (ev) => {
      this.lastMessageAt = Date.now();
      let msg: any;
      try {
        msg = JSON.parse(ev.data);
      } catch {
        return;
      }
      this.handle(msg);
    };
    ws.onclose = () => {
      if (this.ws !== ws || this.stopped) return;
      this.ws = null;
      this.set({ conn: navigator.onLine ? 'reconnecting' : 'offline', replaying: false });
      if (!navigator.onLine) return; // 'online' event reconnects
      // Exponential backoff with full jitter, capped at 15 s: a server restart doesn't get a thundering herd.
      const delay = Math.random() * Math.min(15_000, 500 * 2 ** this.attempts++);
      this.retryTimer = window.setTimeout(() => this.connect(), delay);
    };
  }

  private handle(msg: any) {
    switch (msg.type) {
      case 'hello':
        this.attempts = 0;
        this.set({ conn: 'live', score: this.state.balls.length ? this.state.score : msg.score ?? this.state.score });
        break;
      case 'ball':
        this.applyBall(msg as Ball);
        break;
      case 'replay_complete':
        this.set({ replaying: false, staleSince: null });
        break;
      case 'commentary': {
        const i = this.state.balls.findIndex((b) => b.seq === msg.seq);
        if (i >= 0) {
          const balls = this.state.balls.slice();
          balls[i] = { ...balls[i], commentary: msg.text, commentarySource: msg.source };
          this.set({ balls });
        }
        break;
      }
      case 'over_result':
        this.set({ lastOverResult: msg });
        this.emit('overResult', msg);
        break;
      case 'leaderboard':
        this.set({ leaderboard: msg.leaderboard });
        break;
      case 'chat':
        if (!this.state.chat.some((c) => c.id === msg.message.id)) this.set({ chat: [...this.state.chat, msg.message].slice(-MAX_CHAT) });
        break;
      case 'innings_summary':
        this.set({ summaries: mergeSummaries(this.state.summaries, [msg.summary]) });
        break;
      case 'presence':
        this.set({ presence: msg.count });
        break;
    }
  }

  private applyBall(b: Ball) {
    const { lastSeq } = this.state;
    if (b.seq <= lastSeq) return; // duplicate (replay overlap): already applied
    if (lastSeq > 0 && b.seq > lastSeq + 1 && this.state.balls.length) {
      // A gap should never happen (the server replays seq > since), but if it does, repair it over REST.
      void this.fillGap(lastSeq, b);
      return;
    }
    const balls = [...this.state.balls, b].slice(-MAX_BALLS);
    this.set({ balls, lastSeq: b.seq, score: b.score, staleSince: null });
    this.emit('ball', b);
    if (!this.state.replaying) {
      this.announce(b);
      if (document.visibilityState === 'visible') this.markSeen();
    }
  }

  private async fillGap(from: number, pending: Ball) {
    if (this.filling) return;
    this.filling = true;
    try {
      const { balls } = await api.balls(this.state.matchId, from, 500);
      for (const b of balls) this.applyBall(b);
      this.applyBall(pending);
    } catch {
      this.ws?.close(); // reconnect with since=lastSeq instead
    } finally {
      this.filling = false;
    }
  }

  private announce(b: Ball) {
    let text = '';
    const s = b.score;
    if (b.wicket) text = `Wicket! ${b.wicket.playerOut} out. ${s.battingTeam} ${s.runs} for ${s.wickets}.`;
    else if (b.runsBat === 6) text = `Six by ${b.batter}. ${s.runs} for ${s.wickets}.`;
    else if (b.runsBat === 4) text = `Four by ${b.batter}. ${s.runs} for ${s.wickets}.`;
    if (b.events.includes('match_end') && s.result) text = `${text} ${s.result}.`;
    else if (b.events.includes('innings_end')) text = `${text} End of innings: ${s.battingTeam} ${s.runs} for ${s.wickets}.`;
    if (text) this.set({ announcement: { id: ++this.announceId, text: text.trim() } });
  }

  // ---- "While You Were Away"
  private markSeen() {
    if (this.state.lastSeq) localStorage.setItem(SEEN_KEY(this.state.matchId), JSON.stringify({ seq: this.state.lastSeq, at: Date.now() }));
  }
  private readSeen(): { seq: number; at: number } | null {
    try {
      return JSON.parse(localStorage.getItem(SEEN_KEY(this.state.matchId)) ?? 'null');
    } catch {
      return null;
    }
  }
  async loadCatchup(since: number) {
    try {
      const c = await api.catchup(this.state.matchId, since);
      if (c.ballsMissed >= CATCHUP_MIN_BALLS) this.set({ catchup: c, summaries: mergeSummaries(this.state.summaries, c.summaries) });
    } catch {
      /* the card is optional */
    }
  }
  dismissCatchup() {
    this.markSeen();
    this.set({ catchup: null });
  }

  // ---- offline snapshot (last known scorecard survives a reload with no network)
  private saveSnapshot() {
    const { matchId, match, lastSeq, balls, score, summaries } = this.state;
    if (!match || !lastSeq) return;
    try {
      localStorage.setItem(SNAP_KEY(matchId), JSON.stringify({ v: 1, savedAt: Date.now(), match, lastSeq, balls: balls.slice(-MAX_BALLS), score, summaries }));
    } catch {
      /* storage full: not critical */
    }
  }
  private restoreSnapshot() {
    try {
      const snap = JSON.parse(localStorage.getItem(SNAP_KEY(this.state.matchId)) ?? 'null');
      if (snap?.v === 1 && Array.isArray(snap.balls)) {
        this.state = { ...this.state, match: snap.match, lastSeq: snap.lastSeq, balls: snap.balls, score: snap.score, summaries: snap.summaries ?? [], staleSince: snap.savedAt };
      }
    } catch {
      /* ignore a corrupt snapshot */
    }
  }

  // ---- local updates from REST calls
  setLeaderboard(rows: LeaderRow[]) {
    this.set({ leaderboard: rows });
  }
  addChat(m: ChatMessage) {
    this.handle({ type: 'chat', message: m });
  }
}

function mergeSummaries(a: InningsSummary[], b: InningsSummary[]) {
  const map = new Map<string, InningsSummary>();
  for (const s of [...a, ...b]) map.set(`${s.cycle}:${s.innings}`, s);
  return [...map.values()].sort((x, y) => y.cycle - x.cycle || y.innings - x.innings).slice(0, 8);
}

export function useLive<T>(store: LiveStore, select: (s: LiveState) => T): T {
  return useSyncExternalStore(store.subscribe, () => select(store.getState()));
}
