import { useCallback, useEffect, useState } from 'react';
import { api, ApiError } from '../api';
import type { LiveStore } from '../live';
import type { Highlight, HighlightType, PlayerRow, StatsWindow } from '../types';
import { SQUADS, openPlayer, playerMeta } from '../ui';
import { PlayerAvatar, TeamCrest, teamColor } from './Art';
import { Replay } from './Replay';

const FILTERS: Array<{ id: HighlightType | 'all'; label: string }> = [
  { id: 'all', label: 'All' },
  { id: 'six', label: 'Sixes' },
  { id: 'four', label: 'Fours' },
  { id: 'wicket', label: 'Wickets' },
  { id: 'milestone', label: 'Milestones' },
];

function HighlightCard({ h }: { h: Highlight }) {
  return (
    <li className={`hl-card hl-${h.type}`}>
      <Replay h={h} className="hl-replay" />
      <div className="hl-body">
        <span className={`hl-badge hl-${h.type}`}>{h.type === 'winning' ? 'Winner' : h.type}</span>
        <h3>{h.title}</h3>
        <p className="hl-meta">Game {h.cycle} · Inn {h.innings} · {h.overBall} ov · <strong>{h.scoreAfter}</strong></p>
        {h.commentary && <p className="hl-text">{h.commentary}</p>}
        <button className="link-btn" onClick={() => openPlayer(h.player)}>View {h.player}'s profile</button>
      </div>
    </li>
  );
}

function Highlights({ matchId }: { matchId: string }) {
  const [type, setType] = useState<HighlightType | 'all'>('all');
  const [items, setItems] = useState<Highlight[] | null>(null);
  const [more, setMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(
    async (before?: number) => {
      setBusy(true);
      setError(null);
      try {
        const r = await api.highlights(matchId, { type, before, limit: 12 });
        setItems((prev) => (before && prev ? [...prev, ...r.highlights] : r.highlights));
        setMore(r.hasMore);
      } catch (e) {
        setError((e as ApiError).message);
      } finally {
        setBusy(false);
      }
    },
    [matchId, type],
  );

  useEffect(() => {
    setItems(null);
    void load();
  }, [load]);

  return (
    <section aria-label="Highlights">
      <div className="filter-chips" role="group" aria-label="Filter highlights">
        {FILTERS.map((f) => (
          <button key={f.id} className={`fchip ${type === f.id ? 'on' : ''}`} aria-pressed={type === f.id} onClick={() => setType(f.id)}>
            {f.label}
          </button>
        ))}
      </div>
      {error && <p className="note error" role="alert">{error} <button className="link-btn" onClick={() => void load()}>Try again</button></p>}
      {!items && !error && <div className="skeleton" style={{ height: 180 }} aria-busy="true" aria-label="Loading highlights" />}
      {items && items.length === 0 && <p className="empty">No {type === 'all' ? 'highlights' : FILTERS.find((f) => f.id === type)!.label.toLowerCase()} yet. They appear as the match goes on.</p>}
      {items && items.length > 0 && (
        <>
          <ol className="hl-list">{items.map((h) => <HighlightCard key={h.id} h={h} />)}</ol>
          {more && (
            <button className="btn wide" disabled={busy} onClick={() => void load(items.at(-1)!.seq)}>
              {busy ? 'Loading…' : 'Load more highlights'}
            </button>
          )}
        </>
      )}
      <p className="muted small center">Replays are animations drawn from each ball's data. The match is simulated, so there's no video.</p>
    </section>
  );
}

type Board = 'runs' | 'wickets' | 'sixes';

function Players({ matchId }: { matchId: string }) {
  const [rows, setRows] = useState<PlayerRow[] | null>(null);
  const [win, setWin] = useState<StatsWindow | null>(null);
  const [board, setBoard] = useState<Board>('runs');
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(() => {
    setError(null);
    api.players(matchId).then(
      (r) => {
        setRows(r.players);
        setWin(r.window);
      },
      (e: ApiError) => setError(e.message),
    );
  }, [matchId]);
  useEffect(load, [load]);

  const top = rows
    ? [...rows]
        .filter((p) => (board === 'wickets' ? p.bowling.innings > 0 : p.batting.innings > 0))
        .sort((a, b) =>
          board === 'runs' ? b.batting.runs - a.batting.runs : board === 'wickets' ? b.bowling.wickets - a.bowling.wickets || (a.bowling.economy ?? 99) - (b.bowling.economy ?? 99) : b.batting.sixes - a.batting.sixes,
        )
        .slice(0, 5)
    : [];
  const byName = new Map(rows?.map((r) => [r.name, r]) ?? []);

  return (
    <section aria-label="Players">
      {error && <p className="note error" role="alert">{error} <button className="link-btn" onClick={load}>Try again</button></p>}

      <div className="card rank-card">
        <div className="rank-head">
          <h2>Top performers</h2>
          {win && <span className="muted small">last {win.games} games</span>}
        </div>
        <div className="filter-chips" role="group" aria-label="Rank by">
          {(['runs', 'wickets', 'sixes'] as Board[]).map((b) => (
            <button key={b} className={`fchip ${board === b ? 'on' : ''}`} aria-pressed={board === b} onClick={() => setBoard(b)}>
              {b === 'runs' ? 'Most runs' : b === 'wickets' ? 'Most wickets' : 'Most sixes'}
            </button>
          ))}
        </div>
        {!rows && !error && <div className="skeleton" style={{ height: 150 }} aria-busy="true" />}
        {rows && (
          <ol className="rank-list">
            {top.map((p, i) => {
              const val = board === 'runs' ? p.batting.runs : board === 'wickets' ? p.bowling.wickets : p.batting.sixes;
              const sub = board === 'wickets' ? `econ ${p.bowling.economy ?? '–'}` : `SR ${p.batting.strikeRate}`;
              return (
                <li key={p.name}>
                  <button className="rank-row" onClick={() => openPlayer(p.name)}>
                    <span className={`rank-n r${i + 1}`}>{String(i + 1).padStart(2, '0')}</span>
                    <PlayerAvatar name={p.name} team={p.team} role={p.role} number={p.battingPosition} size={38} />
                    <span className="rank-name">{p.name}<small>{p.short} · {sub}</small></span>
                    <span className="rank-val">{val}</span>
                  </button>
                </li>
              );
            })}
          </ol>
        )}
      </div>

      <div className="squads">
        {SQUADS.map((s) => {
          const c = teamColor(s.team);
          return (
            <div key={s.team} className="squad">
              <div className="squad-head" style={{ background: `linear-gradient(135deg, ${c.main}, ${c.dark})`, color: c.ink }}>
                <TeamCrest team={s.team} code={s.short} size={30} />
                <span>{s.team}</span>
              </div>
              <ul>
                {s.players.map((name) => {
                  const m = playerMeta(name);
                  const r = byName.get(name);
                  const stat = r ? (m.role === 'Bowler' && r.bowling.innings ? `${r.bowling.wickets} wkts` : `${r.batting.runs} runs`) : '';
                  return (
                    <li key={name}>
                      <button className="squad-row" onClick={() => openPlayer(name)}>
                        <PlayerAvatar name={name} team={s.team} role={m.role} number={m.number} size={36} />
                        <span className="sq-name">{name}<small>{m.role}{stat ? ` · ${stat}` : ''}</small></span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            </div>
          );
        })}
      </div>
    </section>
  );
}

export function Stats({ store }: { store: LiveStore }) {
  const [view, setView] = useState<'highlights' | 'players'>('highlights');
  const matchId = store.state.matchId;
  return (
    <div className="stats">
      <div className="seg wide" role="group" aria-label="Stats view">
        <button aria-pressed={view === 'highlights'} onClick={() => setView('highlights')}>Highlights</button>
        <button aria-pressed={view === 'players'} onClick={() => setView('players')}>Players</button>
      </div>
      {view === 'highlights' ? <Highlights matchId={matchId} /> : <Players matchId={matchId} />}
    </div>
  );
}
