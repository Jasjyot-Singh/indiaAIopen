import { useCallback, useEffect, useState } from 'react';
import { api, ApiError } from '../api';
import { useUser } from '../auth';
import type { LiveStore } from '../live';
import { predictionWindowFor, useLive } from '../live';
import type { Bucket, MyPrediction, PredictionWindow } from '../types';

const BUCKETS: Array<{ b: Bucket; hint: string }> = [
  { b: '0-5', hint: 'quiet over' },
  { b: '6-10', hint: 'steady' },
  { b: '11+', hint: 'big over' },
];

const same = (p: { cycle: number; innings: number; over: number }, w: PredictionWindow) => p.cycle === w.cycle && p.innings === w.innings && p.over === w.over;

export function Predict({ store, onSignIn }: { store: LiveStore; onSignIn: () => void }) {
  const user = useUser();
  const score = useLive(store, (s) => s.score);
  const balls = useLive(store, (s) => s.balls);
  const match = useLive(store, (s) => s.match);
  const lastResult = useLive(store, (s) => s.lastOverResult);
  const latest = balls.at(-1) ?? null;
  const window = predictionWindowFor(score, latest, match?.oversPerInnings ?? 5);

  const [mine, setMine] = useState<MyPrediction[]>([]);
  const [busy, setBusy] = useState<Bucket | null>(null);
  const [msg, setMsg] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);

  const refresh = useCallback(async () => {
    if (!user) return setMine([]);
    try {
      setMine((await api.myPredictions(store.state.matchId)).predictions);
    } catch {
      /* keep what we have */
    }
  }, [user, store]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  // Score our own pick instantly from the over result, then confirm with the server (jittered so
  // thousands of fans don't all hit the API on the same tick).
  useEffect(
    () =>
      store.on('overResult', (r) => {
        setMine((list) =>
          list.map((p) =>
            p.status === 'pending' && same(p, r)
              ? { ...p, status: 'scored', overRuns: r.runs, points: p.bucket === r.bucket ? 10 : Math.abs(order(p.bucket) - order(r.bucket)) === 1 ? 3 : 0 }
              : p,
          ),
        );
        setTimeout(() => void refresh(), 500 + Math.random() * 2500);
      }),
    [store, refresh],
  );

  // New window: clear the old confirmation.
  const windowKey = window ? `${window.cycle}:${window.innings}:${window.over}` : '';
  useEffect(() => setMsg(null), [windowKey]);

  const placed = window ? mine.find((p) => same(p, window)) : undefined;

  async function place(b: Bucket) {
    if (!window) return;
    setBusy(b);
    setMsg(null);
    try {
      const { prediction } = await api.predict(store.state.matchId, window, b);
      setMine((l) => [prediction, ...l]);
      setMsg({ kind: 'ok', text: `Locked in: ${b} runs in over ${window.over}.` });
    } catch (err) {
      const e = err as ApiError;
      const text =
        e.status === 409 ? (e.code === 'already_predicted' ? 'You already picked for this over.' : 'Too late: that over has started.') :
        e.status === 422 ? 'That over is not open yet.' :
        e.status === 401 ? 'Please sign in again.' : e.message;
      setMsg({ kind: 'error', text });
      if (e.status === 409) void refresh();
    } finally {
      setBusy(null);
    }
  }

  const ballsLeft = latest && score && window && !score.inningsComplete && window.innings === score.innings && window.cycle === score.cycle
    ? Math.max(0, 6 - balls.filter((b) => b.cycle === latest.cycle && b.innings === latest.innings && b.over === latest.over && b.isLegal).length)
    : null;

  const myResult = lastResult ? mine.find((p) => same(p, lastResult)) : undefined;

  return (
    <section className="card predict" aria-labelledby="predict-h">
      <h2 id="predict-h">Predict the over</h2>
      {window ? (
        <p className="lead">
          Runs in <strong>over {window.over}</strong> of innings {window.innings}
          {window.cycle !== score?.cycle && ' (next game)'}
          <span className="muted small block">
            {ballsLeft !== null && ballsLeft > 0 ? `Locks in ~${ballsLeft} ball${ballsLeft === 1 ? '' : 's'}, when the over starts.` : 'Locks when the over starts.'} 10 points for the right bucket, 3 for the one next to it.
          </span>
        </p>
      ) : (
        <p className="lead">Loading…</p>
      )}

      {!user ? (
        <button className="btn btn-primary wide" onClick={onSignIn}>Sign in to predict</button>
      ) : (
        <div className="buckets" role="group" aria-label="Pick a runs bucket">
          {BUCKETS.map(({ b, hint }) => (
            <button
              key={b}
              className={`bucket ${placed?.bucket === b ? 'picked' : ''}`}
              disabled={!!placed || !!busy || !window}
              aria-pressed={placed?.bucket === b}
              onClick={() => void place(b)}
            >
              {placed?.bucket === b && (
                <svg className="tick" viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><circle cx="12" cy="12" r="11" fill="currentColor" /><path d="M7 12.5l3.2 3L17 9" stroke="#fff" strokeWidth="2.4" fill="none" strokeLinecap="round" strokeLinejoin="round" /></svg>
              )}
              <span className="big">{b}</span>
              <span className="small">{busy === b ? 'Sending…' : hint}</span>
            </button>
          ))}
        </div>
      )}
      {placed && !msg && <p className="note ok" role="status">Your pick for over {placed.over}: {placed.bucket} runs.</p>}
      {msg && <p className={`note ${msg.kind}`} role={msg.kind === 'error' ? 'alert' : 'status'}>{msg.text}</p>}

      {lastResult && (
        <p className="result-strip" role="status">
          Over {lastResult.over} (inn {lastResult.innings}) went for <strong>{lastResult.runs}</strong> ({lastResult.bucket})
          {myResult?.status === 'scored' && <span className={`pts ${myResult.points ? 'win' : ''}`}> · you +{myResult.points}</span>}
        </p>
      )}

      {user && mine.length > 0 && (
        <details className="history">
          <summary>Your picks ({mine.filter((p) => p.status === 'scored').reduce((t, p) => t + (p.points ?? 0), 0)} pts)</summary>
          <ul>
            {mine.slice(0, 12).map((p) => (
              <li key={p.id}>
                <span>G{p.cycle} · inn {p.innings} · over {p.over}</span>
                <span>{p.bucket}</span>
                <span className={`st st-${p.status}`}>
                  {p.status === 'scored' ? `${p.overRuns} runs · +${p.points}` : p.status === 'void' ? 'void' : 'pending'}
                </span>
              </li>
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}

const FAN_COLORS = ['#0891b2', '#7c3aed', '#db2777', '#ea580c', '#16a34a', '#2563eb', '#ca8a04'];
const fanColor = (n: string) => FAN_COLORS[[...n].reduce((h, c) => h + c.charCodeAt(0), 0) % FAN_COLORS.length];

const order = (b: Bucket) => ['0-5', '6-10', '11+'].indexOf(b);

export function Leaderboard({ store }: { store: LiveStore }) {
  const rows = useLive(store, (s) => s.leaderboard);
  const user = useUser();
  const [me, setMe] = useState<{ rank: number; points: number } | null>(null);

  useEffect(() => {
    let alive = true;
    const load = () =>
      api.leaderboard(store.state.matchId).then((r) => {
        if (!alive) return;
        store.setLeaderboard(r.leaderboard);
        setMe(r.me);
      }, () => {});
    void load();
    const off = store.on('overResult', () => setTimeout(load, 800 + Math.random() * 3000));
    return () => {
      alive = false;
      off();
    };
  }, [store, user]);

  return (
    <section className="card" aria-labelledby="lb-h">
      <h2 id="lb-h">Leaderboard</h2>
      {rows.length === 0 ? (
        <p className="empty">No scored predictions yet. Pick the next over to get on the board.</p>
      ) : (
        <table className="lb">
          <caption className="sr-only">Prediction leaderboard</caption>
          <thead><tr><th scope="col">#</th><th scope="col">Fan</th><th scope="col">Pts</th><th scope="col" title="Exact buckets">Exact</th></tr></thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.userId} className={r.userId === user?.id ? 'me' : ''}>
                <td><span className={`rank-n r${r.rank}`}>{r.rank}</span></td>
                <th scope="row">
                  <span className="fan">
                    <span className="fan-av" style={{ background: fanColor(r.name) }} aria-hidden="true">{r.name.slice(0, 1).toUpperCase()}</span>
                    {r.name}
                    {r.userId === user?.id && <span className="you">You</span>}
                  </span>
                </th>
                <td className="strong">{r.points}</td><td>{r.exact}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {user && me && !rows.some((r) => r.userId === user.id) && <p className="note">You: #{me.rank} with {me.points} pts</p>}
      {user && !me && <p className="muted small">Your first scored over puts you on the board.</p>}
    </section>
  );
}
