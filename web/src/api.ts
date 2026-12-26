import type { AskResult, Ball, Bucket, Catchup, ChatMessage, Highlight, Room, HighlightType, LeaderRow, MatchDetail, MyPrediction, PlayerProfile, PlayerRow, PlayerSummary, PredictionWindow, StatsWindow, User } from './types';

export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public details: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

const TOKEN_KEY = 'kb:token';
export const tokenStore = {
  get: () => localStorage.getItem(TOKEN_KEY),
  set: (t: string | null) => (t ? localStorage.setItem(TOKEN_KEY, t) : localStorage.removeItem(TOKEN_KEY)),
};

type RequestOpts = { auth?: boolean; timeoutMs?: number };

/**
 * When the server is shedding load (a reload storm, a wicket everyone reacts to) it answers
 * 503 "overloaded" with a jittered Retry-After *before* doing any work, so retrying is always safe.
 * We wait what it asks (capped) and try again, so a fan sees a short delay instead of an error.
 */
async function request<T>(method: string, path: string, body?: unknown, opts: RequestOpts = {}): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await requestOnce<T>(method, path, body, opts);
    } catch (err) {
      if (!(err instanceof ApiError) || err.code !== 'overloaded' || attempt >= 3) throw err;
      const wait = Math.min(Number(err.details.retryAfterMs) || 2000, 10_000);
      await new Promise((r) => setTimeout(r, wait));
    }
  }
}

async function requestOnce<T>(method: string, path: string, body?: unknown, opts: RequestOpts = {}): Promise<T> {
  const headers: Record<string, string> = {};
  if (body !== undefined) headers['content-type'] = 'application/json';
  const token = tokenStore.get();
  if (token && opts.auth !== false) headers.authorization = `Bearer ${token}`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), opts.timeoutMs ?? 12_000);
  let res: Response;
  try {
    res = await fetch(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: ctrl.signal });
  } catch (err) {
    throw new ApiError(0, (err as Error).name === 'AbortError' ? 'timeout' : 'network', navigator.onLine ? 'Could not reach the server. Try again.' : 'You are offline.');
  } finally {
    clearTimeout(timer);
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const { error, message, ...rest } = data as { error?: string; message?: string };
    if (res.status === 401 && token) tokenStore.set(null);
    throw new ApiError(res.status, error ?? 'error', message ?? `Request failed (${res.status})`, rest);
  }
  return data as T;
}

const m = (id: string) => `/api/matches/${encodeURIComponent(id)}`;

export const api = {
  signup: (email: string, password: string, name: string) => request<{ token: string; user: User }>('POST', '/api/auth/signup', { email, password, name }, { auth: false }),
  login: (email: string, password: string) => request<{ token: string; user: User }>('POST', '/api/auth/login', { email, password }, { auth: false }),
  me: () => request<{ user: User }>('GET', '/api/auth/me'),

  match: (id: string) => request<MatchDetail>('GET', m(id)),
  balls: (id: string, since: number, limit = 500) => request<{ balls: Ball[]; lastSeq: number; hasMore: boolean }>('GET', `${m(id)}/balls?since=${since}&limit=${limit}`),

  predict: (id: string, w: PredictionWindow, bucket: Bucket) => request<{ prediction: MyPrediction }>('POST', `${m(id)}/predictions`, { innings: w.innings, over: w.over, bucket }),
  myPredictions: (id: string) => request<{ predictions: MyPrediction[]; window: PredictionWindow }>('GET', `${m(id)}/predictions/me`),
  leaderboard: (id: string) => request<{ leaderboard: LeaderRow[]; me: LeaderRow | null }>('GET', `${m(id)}/leaderboard`),

  chatHistory: (id: string) => request<{ messages: ChatMessage[] }>('GET', `${m(id)}/chat?limit=50`),
  chat: (id: string, text: string) => request<{ message: ChatMessage }>('POST', `${m(id)}/chat`, { text }),

  rooms: (id: string) => request<{ mine: Room[]; open: Room[] }>('GET', `${m(id)}/rooms`),
  createRoom: (id: string, name: string, visibility: 'public' | 'invite') => request<{ room: Room }>('POST', `${m(id)}/rooms`, { name, visibility }),
  joinRoom: (code: string) => request<{ room: Room }>('POST', '/api/rooms/join', { code }),
  leaveRoom: (room: string) => request<{ ok: boolean }>('POST', `/api/rooms/${encodeURIComponent(room)}/leave`),
  roomMessages: (room: string) => request<{ messages: ChatMessage[] }>('GET', `/api/rooms/${encodeURIComponent(room)}/messages?limit=50`),
  postRoom: (room: string, text: string) => request<{ message: ChatMessage }>('POST', `/api/rooms/${encodeURIComponent(room)}/messages`, { text }),

  ask: (id: string, question: string) => request<AskResult>('POST', `${m(id)}/ask`, { question }, { timeoutMs: 15_000 }),
  catchup: (id: string, since: number) => request<Catchup>('GET', `${m(id)}/catchup?since=${since}`),

  players: (id: string) => request<{ window: StatsWindow; players: PlayerRow[]; squads: Array<{ team: string; short: string; players: string[]; bowlers: string[] }> }>('GET', `${m(id)}/players`),
  player: (id: string, name: string) =>
    request<{ window: StatsWindow; player: PlayerProfile; summary: PlayerSummary; highlights: Highlight[] }>('GET', `${m(id)}/players/${encodeURIComponent(name)}`, undefined, { timeoutMs: 15_000 }),
  highlights: (id: string, opts: { type?: HighlightType | 'all'; before?: number; limit?: number } = {}) =>
    request<{ window: StatsWindow; highlights: Highlight[]; hasMore: boolean }>(
      'GET',
      `${m(id)}/highlights?type=${opts.type ?? 'all'}&limit=${opts.limit ?? 20}${opts.before ? `&before=${opts.before}` : ''}`,
    ),

  simulate: (id: string, body: { action: string; intervalMs?: number }) => request<{ ok: boolean }>('POST', `${m(id)}/simulate`, body),

  pushConfig: () => request<{ enabled: boolean; publicKey: string | null }>('GET', '/api/push/config'),
  pushSubscribe: (id: string, subscription: PushSubscriptionJSON) => request<{ ok: boolean }>('POST', `${m(id)}/push/subscribe`, { subscription }),
  pushUnsubscribe: (id: string, endpoint: string) => request<{ removed: boolean }>('POST', `${m(id)}/push/unsubscribe`, { endpoint }),
};
