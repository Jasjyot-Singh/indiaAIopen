import { useCallback, useEffect, useState } from 'react';
import { api, ApiError } from '../api';
import { useLive, type LiveStore } from '../live';
import type { Highlight, HighlightType, PlayerRow, StatsWindow } from '../types';
import { openPlayer } from '../ui';
import { usePanel } from './Feed';
import { OfficialVideo, PlayerAvatar, TeamCrest, teamColor } from './Art';
import { Replay } from './Replay';
import { HeadToHead, MatchStats, Timeline } from './StatsViews';
import { ArchiveHighlights, HighlightPlayer, MatchPicker } from './Archive';

const FILTERS: Array<{ id: HighlightType | 'all'; label: string }> = [
  { id: 'all', label: 'All' },
  { id: 'six', label: 'Sixes' },
  { id: 'four', label: 'Fours' },
  { id: 'wicket', label: 'Wickets' },
  { id: 'milestone', label: 'Milestones' },
];

function HighlightCard({ h, other, recorded }: { h: Highlight; other: (team: string) => string; recorded: boolean }) {
  return (
    <li className={`hl-card hl-${h.type}`}>
      <Replay h={h} className="hl-replay" bowlerTeam={other(h.battingTeam)} />
      <div className="hl-body">
        <span className={`hl-badge hl-${h.type}`}>{h.type === 'winning' ? 'Winner' : h.type}</span>
        <h3>{h.title}</h3>
        <p className="hl-meta">{recorded ? '' : `Game ${h.cycle} · `}Inn {h.innings} · {h.overBall} ov · <strong>{h.scoreAfter}</strong></p>
        {h.commentary && <p className="hl-text">{h.commentary}</p>}
        <button className="link-btn" onClick={() => openPlayer(h.player)}>View {h.player}'s profile</button>
      </div>
    </li>
  );
}

function Highlights({ matchId, other, recorded }: { matchId: string; other: (team: string) => string; recorded: boolean }) {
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
    setShowAll(false);
    void load();
  }, [load]);

  const [open, setOpen] = usePanel('kb:panel:highlights', true);
  const [showAll, setShowAll] = useState(false);
  const shown = items ? (showAll ? items : items.slice(0, 3)) : null;
  return (
    <section className="panel" aria-labelledby="hl-h">
      <header className="panel-head">
        <h2 id="hl-h">Highlights reel</h2>
        {items && <span className="panel-count">{items.length}{more ? '+' : ''} moments</span>}
        <button className="panel-toggle" aria-expanded={open} aria-controls="hl-body" onClick={() => setOpen(!open)}>
          {open ? 'Hide' : 'Show'}
          <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" className={open ? 'up' : ''}><path d="M6 9l6 6 6-6" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" /></svg>
        </button>
      </header>
      {open && (
      <div id="hl-body" className="panel-body">
      {recorded && <OfficialVideo />}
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
      {shown && shown.length > 0 && (
        <>
          <ol className="hl-list">{shown.map((h) => <HighlightCard key={h.id} h={h} other={other} recorded={recorded} />)}</ol>
          {!showAll && items!.length > 3 ? (
            <button className="panel-more" onClick={() => setShowAll(true)}>Show all {items!.length}{more ? '+' : ''} highlights</button>
          ) : (
            more && (
              <button className="panel-more" disabled={busy} onClick={() => void load(items!.at(-1)!.seq)}>
                {busy ? 'Loading…' : 'Load more highlights'}
              </button>
            )
          )}
        </>
      )}
      <p className="muted small center">Replays are animations drawn from each ball's data, not video.</p>
      </div>
      )}
    </section>
  );
}

/** The live replay's moments so far, best first, in the animated field (refreshed as the match goes on). */
function LiveBest({ matchId }: { matchId: string }) {
  const [items, setItems] = useState<Highlight[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    const load = () => api.highlights(matchId, { limit: 100 }).then((r) => alive && (setItems(r.highlights), setError(null)), (e: ApiError) => alive && setError(e.message));
    void load();
    const t = window.setInterval(load, 20_000);
    return () => { alive = false; clearInterval(t); };
  }, [matchId]);
  return (
    <section className="st-card" aria-labelledby="live-hl-h">
      <div className="arch-head">
        <span className="eyebrow">Live replay · T20 World Cup 2022 · MCG</span>
        <h3 id="live-hl-h">Best moments so far</h3>
      </div>
      <OfficialVideo />
      {error && <p className="note error" role="alert">{error}</p>}
      {!items && !error && <div className="skeleton" style={{ height: 320 }} aria-busy="true" aria-label="Loading highlights" />}
      {items && <HighlightPlayer items={items} emptyText="No highlights yet. They appear as the match goes on." />}
    </section>
  );
}

/** Recorded mode: this match's live highlights, or any past India v Pakistan meeting's best moments. */
function HighlightsHub({ matchId }: { matchId: string }) {
  const [pick, setPick] = useState('live');
  return (
    <div className="st-stack">
      <section className="st-card" aria-label="Choose a match">
        <div className="st-head"><h2>Highlights</h2><span className="muted small">pick this match or any of the 18 meetings</span></div>
        <MatchPicker value={pick} onChange={setPick} liveLabel="IND v PAK · 2022" />
      </section>
      {pick === 'live' ? <LiveBest matchId={matchId} /> : <section className="st-card"><ArchiveHighlights id={pick} /></section>}
    </div>
  );
}

type Board = 'runs' | 'wickets' | 'sixes';

function Players({ matchId }: { matchId: string }) {
  const [rows, setRows] = useState<PlayerRow[] | null>(null);
  const [win, setWin] = useState<StatsWindow | null>(null);
  const [squads, setSquads] = useState<Array<{ team: string; short: string; players: string[]; bowlers: string[] }>>([]);
  const [board, setBoard] = useState<Board>('runs');
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(() => {
    setError(null);
    api.players(matchId).then(
      (r) => {
        setRows(r.players);
        setWin(r.window);
        setSquads(r.squads);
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
          {win && <span className="muted small">{win.games > 1 ? `last ${win.games} games` : 'this match'}</span>}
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
        {squads.map((s) => {
          const c = teamColor(s.team);
          return (
            <div key={s.team} className="squad">
              <div className="squad-head" style={{ background: `linear-gradient(135deg, ${c.main}, ${c.dark})`, color: c.ink }}>
                <TeamCrest team={s.team} code={s.short} size={30} />
                <span>{s.team}</span>
              </div>
              <ul>
                {s.players.map((name) => {
                  const r = byName.get(name);
                  const m = { role: (s.bowlers.includes(name) ? 'Bowler' : 'Batter') as 'Batter' | 'Bowler', number: s.players.indexOf(name) + 1 };
                  const stat = r ? (m.role === 'Bowler' && r.bowling.innings ? `${r.bowling.wickets} wkts` : r.batting.innings ? `${r.batting.runs} runs` : 'yet to bat') : '';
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
  type View = 'match' | 'h2h' | 'timeline' | 'highlights' | 'players';
  const [view, setView] = useState<View>('match');
  const matchId = store.state.matchId;
  const match = useLive(store, (s) => s.match);
  const other = (team: string) => (match ? (team === match.teamA ? match.teamB : match.teamA) : '');
  const recorded = match?.source?.kind === 'recorded';
  return (
    <div className="stats">
      <div className="seg wide st-tabs" role="group" aria-label="Stats view">
        {([['match', 'Match'], ...(recorded ? [['h2h', 'Head-to-head'], ['timeline', 'Timeline']] : []), ['highlights', 'Highlights'], ['players', 'Players']] as Array<[View, string]>).map(([id, label]) => (
          <button key={id} aria-pressed={view === id} onClick={() => setView(id)}>{label}</button>
        ))}
      </div>
      {view === 'match' && <MatchStats store={store} />}
      {view === 'h2h' && <HeadToHead />}
      {view === 'timeline' && <Timeline store={store} />}
      {view === 'highlights' && (recorded ? <HighlightsHub matchId={matchId} /> : <Highlights matchId={matchId} other={other} recorded={false} />)}
      {view === 'players' && <Players matchId={matchId} />}
    </div>
  );
}
