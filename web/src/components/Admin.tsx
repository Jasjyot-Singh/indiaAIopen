import { useState } from 'react';
import { api, ApiError } from '../api';
import type { LiveStore } from '../live';

/** Simulator controls; the server enforces the admin role (403 for fans). */
export function Admin({ store }: { store: LiveStore }) {
  const [msg, setMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function run(body: { action: string; intervalMs?: number }, label: string) {
    setBusy(true);
    setMsg(null);
    try {
      await api.simulate(store.state.matchId, body);
      setMsg(`${label}: sent`);
    } catch (err) {
      setMsg(`${label} failed: ${(err as ApiError).message}`);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="card admin" aria-labelledby="admin-h">
      <h2 id="admin-h">Simulator (admin)</h2>
      <p className="muted small">Pause auto-resumes after 60 s so the demo is always live.</p>
      <div className="admin-row">
        <button className="btn" disabled={busy} onClick={() => void run({ action: 'pause' }, 'Pause')}>Pause</button>
        <button className="btn" disabled={busy} onClick={() => void run({ action: 'resume' }, 'Resume')}>Resume</button>
        <button className="btn" disabled={busy} onClick={() => void run({ action: 'step' }, 'Step')}>Bowl 1 ball</button>
        <button
          className="btn danger"
          disabled={busy}
          onClick={() => {
            if (confirm('Start a new game? Pending predictions for this game are voided.')) void run({ action: 'reset' }, 'Reset');
          }}
        >
          New game
        </button>
      </div>
      <label className="admin-speed">
        Speed
        <select disabled={busy} defaultValue="" onChange={(e) => e.target.value && void run({ action: 'speed', intervalMs: Number(e.target.value) }, 'Speed')}>
          <option value="" disabled>Choose…</option>
          <option value="1000">1 ball / second</option>
          <option value="2500">1 ball / 2.5 s</option>
          <option value="3000">1 ball / 3 s</option>
        </select>
      </label>
      {msg && <p className="note" role="status">{msg}</p>}
    </section>
  );
}
