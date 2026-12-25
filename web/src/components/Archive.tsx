import { useEffect, useMemo, useRef, useState } from 'react';
import type { Highlight, HighlightType } from '../types';
import { competition, fmtDate, LIVE_ARCHIVE_ID, useArchiveMatch, useHistory, type ArchiveCard, type Career, type HMatch } from '../history';
import { openPlayer } from '../ui';
import { Replay } from './Replay';
import { TeamCrest } from './Art';

/**
 * Past India v Pakistan meetings, ball-level: a match picker, a highlight player that plays any
 * moment in the animated field, and the profile sections that keep "this match", "against this
 * opponent" and "whole career" numbers visibly apart.
 */

const opp = (team: string) => (team === 'India' ? 'Pakistan' : 'India');
const short = (t: string) => (t === 'India' ? 'IND' : t === 'Pakistan' ? 'PAK' : t.slice(0, 3).toUpperCase());
const year = (d: string) => d.slice(0, 4);
const ovs = (balls: number) => `${Math.floor(balls / 6)}${balls % 6 ? `.${balls % 6}` : ''}`;

/** How much a moment mattered: the winning hit, wickets and late sixes first, singles of fours last. */
export function momentScore(h: Highlight): number {
  const over = Number(h.overBall.split('.')[0]) || 0;
  const late = over >= 15 ? 1.5 : over >= 10 ? 1.15 : 1;
  const base = h.type === 'winning' ? 100 : h.type === 'milestone' ? 70 : h.type === 'wicket' ? 55 : h.type === 'six' ? 45 : 12;
  return base * late + (h.innings === 2 ? 3 : 0);
}

/* ---------- match picker */

export function MatchPicker({ value, onChange, liveLabel, only }: { value: string; onChange: (id: string) => void; liveLabel?: string; only?: (m: HMatch) => boolean }) {
  const { data } = useHistory();
  const list = useMemo(() => (data ? [...data.matches].filter((m) => (only ? only(m) : true)).reverse() : []), [data, only]);
  const row = useRef<HTMLDivElement>(null);
  // Keep the chosen card in view inside the row (without scrolling the page).
  useEffect(() => {
    const r = row.current;
    const on = r?.querySelector<HTMLElement>('.mp-card.on');
    if (r && on) r.scrollTo({ left: Math.max(0, on.offsetLeft - 12), behavior: 'smooth' });
  }, [value, list.length]);
  return (
    <div className="mpick" role="radiogroup" aria-label="Choose a match" ref={row}>
      {liveLabel && (
        <button role="radio" aria-checked={value === 'live'} className={`mp-card live ${value === 'live' ? 'on' : ''}`} onClick={() => onChange('live')}>
          <span className="mp-top"><i aria-hidden="true" />Live replay</span>
          <strong>{liveLabel}</strong>
          <small>T20 World Cup · MCG</small>
        </button>
      )}
      {list.map((m) => {
        const w = m.winner;
        return (
          <button key={m.id} role="radio" aria-checked={value === m.id} className={`mp-card ${value === m.id ? 'on' : ''}`} onClick={() => onChange(m.id)}>
            <span className="mp-top">{fmtDate(m.date)}</span>
            <strong>{m.innings.map((i) => `${short(i.team)} ${i.runs}/${i.wickets}`).join(' · ')}</strong>
            <small>{competition(m.event)}{m.stage && /final/i.test(m.stage) ? ` · ${m.stage}` : ''}</small>
            {w && <span className={`mp-win ${w === 'India' ? 'in' : 'pk'}`}>{short(w)} won</span>}
          </button>
        );
      })}
    </div>
  );
}

/* ---------- highlight player: one big animated field + a list of moments */

const FILTERS: Array<{ id: HighlightType | 'all'; label: string }> = [
  { id: 'all', label: 'All' },
  { id: 'six', label: 'Sixes' },
  { id: 'four', label: 'Fours' },
  { id: 'wicket', label: 'Wickets' },
  { id: 'milestone', label: 'Milestones' },
];

export function HighlightPlayer({ items, defaultSort = 'best', compact = false, emptyText }: { items: Highlight[]; defaultSort?: 'best' | 'order'; compact?: boolean; emptyText?: string }) {
  const [sort, setSort] = useState<'best' | 'order'>(defaultSort);
  const [type, setType] = useState<HighlightType | 'all'>('all');
  const [limit, setLimit] = useState(8);
  const list = useMemo(() => {
    const f = items.filter((h) => type === 'all' || h.type === type || (type === 'six' && h.type === 'winning' && h.runsBat === 6));
    return sort === 'best' ? [...f].sort((a, b) => momentScore(b) - momentScore(a)) : [...f].sort((a, b) => a.innings - b.innings || a.seq - b.seq);
  }, [items, sort, type]);
  const [cur, setCur] = useState<Highlight | null>(null);
  useEffect(() => { setCur(list[0] ?? null); setLimit(8); }, [list]);

  if (!items.length) return <p className="empty">{emptyText ?? 'No highlights.'}</p>;
  const counts = (t: HighlightType) => items.filter((h) => h.type === t).length;
  return (
    <div className={`hlp ${compact ? 'compact' : ''}`}>
      <div className="hlp-stage">
        {cur ? (
          <>
            <Replay key={cur.id} h={cur} className="hlp-replay" bowlerTeam={opp(cur.battingTeam)} />
            <div className="hlp-now">
              <span className={`hl-badge hl-${cur.type}`}>{cur.type === 'winning' ? 'Winner' : cur.type === 'milestone' ? 'Milestone' : cur.type}</span>
              <h4>{cur.title}</h4>
              <p className="hl-meta">Inn {cur.innings} · {cur.overBall} ov · <strong>{cur.scoreAfter}</strong></p>
              {cur.commentary && <p className="hl-text">{cur.commentary}</p>}
              <button className="link-btn" onClick={() => openPlayer(cur.player)}>View {cur.player}'s profile</button>
            </div>
          </>
        ) : <p className="empty">Nothing in this filter.</p>}
      </div>
      <div className="hlp-tools">
        <div className="filter-chips" role="group" aria-label="Filter moments">
          {FILTERS.filter((f) => f.id === 'all' || counts(f.id as HighlightType)).map((f) => (
            <button key={f.id} className={`fchip ${type === f.id ? 'on' : ''}`} aria-pressed={type === f.id} onClick={() => setType(f.id)}>
              {f.label}{f.id !== 'all' && <span className="fc-n">{counts(f.id as HighlightType)}</span>}
            </button>
          ))}
        </div>
        <div className="mini-seg" role="group" aria-label="Order">
          <button aria-pressed={sort === 'best'} onClick={() => setSort('best')}>Best first</button>
          <button aria-pressed={sort === 'order'} onClick={() => setSort('order')}>Ball by ball</button>
        </div>
      </div>
      <ul className="mini-hl">
        {list.slice(0, limit).map((h, i) => (
          <li key={h.id}>
            <button className={`mini-hl-btn hl-${h.type} ${cur?.id === h.id ? 'on' : ''}`} onClick={() => setCur(h)} aria-pressed={cur?.id === h.id}>
              <span className={`hl-dot hl-${h.type}`} aria-hidden="true" />
              <span className="mini-t">{sort === 'best' && i < 3 && <span className="mini-rank">#{i + 1}</span>}{h.title}</span>
              <span className="mini-m">Inn {h.innings} · {h.overBall} ov · {h.scoreAfter}</span>
            </button>
          </li>
        ))}
      </ul>
      {list.length > limit && <button className="panel-more" onClick={() => setLimit((l) => l + 12)}>Show more ({list.length - limit} left)</button>}
      <p className="muted small center">Animated from the real ball-by-ball record. Shot direction is illustrative: the scorecard records what happened, not where the ball went.</p>
    </div>
  );
}

/* ---------- a past meeting: header, best moments, both scorecards */

function Card({ c }: { c: ArchiveCard }) {
  return (
    <div className="arch-card">
      <div className="arch-card-h"><TeamCrest team={c.team} code={short(c.team)} size={22} /><strong>{c.team}</strong><span>{c.runs}/{c.wickets} <small>({c.overs} ov)</small></span></div>
      <table className="sc-table">
        <thead><tr><th scope="col">Batter</th><th>R</th><th>B</th><th>4s</th><th>6s</th></tr></thead>
        <tbody>
          {c.batting.map((b) => (
            <tr key={b.name}>
              <th scope="row"><button className="link-btn" onClick={() => openPlayer(b.name)}>{b.name}</button><small className="sc-out">{b.out ?? 'not out'}</small></th>
              <td><strong>{b.runs}</strong></td><td>{b.balls}</td><td>{b.fours}</td><td>{b.sixes}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <table className="sc-table">
        <thead><tr><th scope="col">Bowler</th><th>O</th><th>R</th><th>W</th><th>Dots</th></tr></thead>
        <tbody>
          {c.bowling.map((b) => (
            <tr key={b.name}><th scope="row"><button className="link-btn" onClick={() => openPlayer(b.name)}>{b.name}</button></th><td>{b.overs}</td><td>{b.runs}</td><td><strong>{b.wickets}</strong></td><td>{b.dots}</td></tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function ArchiveHighlights({ id }: { id: string }) {
  const { data, error } = useArchiveMatch(id);
  const [inn, setInn] = useState(0);
  useEffect(() => setInn(0), [id]);
  if (error) return <p className="note error" role="alert">{error}</p>;
  if (!data) return <div className="skeleton" style={{ height: 320 }} aria-busy="true" aria-label="Loading match" />;
  return (
    <div className="arch">
      <div className="arch-head">
        <span className="eyebrow">{fmtDate(data.date)} · {data.event}</span>
        <h3>{data.result}</h3>
        <p className="muted small">{data.venue} · {data.highlights.length} moments</p>
      </div>
      <HighlightPlayer items={data.highlights} />
      <details className="arch-sc">
        <summary>Full scorecard</summary>
        <div className="mini-seg" role="group" aria-label="Innings">
          {data.cards.map((c, i) => <button key={c.team} aria-pressed={inn === i} onClick={() => setInn(i)}>{c.team} {c.runs}/{c.wickets}</button>)}
        </div>
        {data.cards[inn] && <Card c={data.cards[inn]} />}
      </details>
    </div>
  );
}

/* ---------- profile: against the opponent, match by match */

export function PlayerVsMatches({ name, team }: { name: string; team: string }) {
  const { data } = useHistory();
  // Meetings this player appeared in, and the best of them for the player (most runs, else most wickets).
  const played = useMemo(() => {
    if (!data) return [] as HMatch[];
    const mine = new Set(data.appearances?.[name] ?? []);
    return data.matches.filter((m) => mine.has(m.id));
  }, [data, name]);
  const best = useMemo(() => {
    let top: { id: string; score: number } | null = null;
    for (const m of played) for (const i of m.innings) {
      const b = i.topBatters.find((x) => x.name === name);
      const w = i.topBowlers.find((x) => x.name === name);
      const s = (b ? b.runs : 0) + (w ? w.wickets * 25 : 0);
      if (!top || s > top.score) top = { id: m.id, score: s };
    }
    return top?.id ?? played.at(-1)?.id ?? null;
  }, [played, name]);
  const [sel, setSel] = useState<string | null>(null);
  useEffect(() => setSel(null), [name]);
  const id = sel ?? best;
  const ids = useMemo(() => new Set(played.map((m) => m.id)), [played]);
  const { data: m } = useArchiveMatch(id);
  if (!data || !played.length) return null;
  const bat = m?.cards.flatMap((c) => c.batting).find((b) => b.name === name);
  const bowl = m?.cards.flatMap((c) => c.bowling).find((b) => b.name === name);
  const mine = m?.highlights.filter((h) => h.batter === name || h.bowler === name || h.playerOut === name) ?? [];
  return (
    <div className="vsm">
      <span className="eyebrow">Pick a meeting · {played.length} played{id === best && !sel ? ' · showing their best' : ''}</span>
      <MatchPicker value={id ?? ''} onChange={setSel} only={(x) => ids.has(x.id)} />
      {m && (
        <div className="vsm-body">
          <p className="vsm-res"><strong>{fmtDate(m.date)}</strong> · {m.result}</p>
          <div className="tiles four">
            {bat && <div className="tile"><span className="tile-v">{bat.runs}{bat.out ? '' : '*'}</span><span className="tile-l">Runs ({bat.balls} balls)</span><span className="tile-s">{bat.out ?? 'not out'}</span></div>}
            {bat && <div className="tile"><span className="tile-v">{bat.fours} / {bat.sixes}</span><span className="tile-l">4s / 6s</span><span className="tile-s">SR {bat.balls ? ((bat.runs / bat.balls) * 100).toFixed(1) : '–'}</span></div>}
            {bowl && <div className="tile"><span className="tile-v">{bowl.wickets}/{bowl.runs}</span><span className="tile-l">Bowling ({bowl.overs} ov)</span><span className="tile-s">econ {bowl.balls ? ((bowl.runs / bowl.balls) * 6).toFixed(2) : '–'}</span></div>}
            {!bat && !bowl && <p className="muted small">Played, but didn't bat or bowl.</p>}
          </div>
          <HighlightPlayer items={mine} compact emptyText={`No boundaries, wickets or milestones for ${name} in this one.`} />
        </div>
      )}
      <p className="muted small">Team: {team}. Only India v Pakistan T20Is are in this archive.</p>
    </div>
  );
}

/* ---------- profile: whole career */

export function PlayerCareer({ name }: { name: string }) {
  const { data } = useHistory();
  const c: Career | undefined = data?.careers?.[name];
  if (!data) return <div className="skeleton" style={{ height: 160 }} aria-busy="true" />;
  if (!c) return <p className="muted">No T20I career record for {name} in the archive.</p>;
  const b = c.bat;
  const w = c.bowl;
  const outs = b.innings - b.notOuts;
  return (
    <div className="career">
      <p className="muted small">{data.careerNote}: {c.matches} matches, {year(c.from)}–{year(c.to)}. Cricsheet's archive can miss a few games, so totals may sit slightly below official figures.</p>
      {b.innings > 0 && (
        <>
          <h4 className="ps-sub">Batting</h4>
          <div className="tiles four">
            <div className="tile"><span className="tile-v">{b.runs.toLocaleString('en-IN')}</span><span className="tile-l">Runs</span><span className="tile-s">{b.innings} inns</span></div>
            <div className="tile"><span className="tile-v">{outs ? (b.runs / outs).toFixed(1) : '–'}</span><span className="tile-l">Average</span><span className="tile-s">{b.notOuts} not out</span></div>
            <div className="tile"><span className="tile-v">{b.balls ? ((b.runs / b.balls) * 100).toFixed(1) : '–'}</span><span className="tile-l">Strike rate</span></div>
            <div className="tile"><span className="tile-v">{b.highest}{b.highestNotOut ? '*' : ''}</span><span className="tile-l">Highest</span></div>
            <div className="tile"><span className="tile-v">{b.fifties} / {b.hundreds}</span><span className="tile-l">50s / 100s</span></div>
            <div className="tile"><span className="tile-v">{b.fours} / {b.sixes}</span><span className="tile-l">4s / 6s</span></div>
            <div className="tile"><span className="tile-v">{b.ducks}</span><span className="tile-l">Ducks</span></div>
          </div>
        </>
      )}
      {w.innings > 0 && (
        <>
          <h4 className="ps-sub">Bowling</h4>
          <div className="tiles four">
            <div className="tile"><span className="tile-v">{w.wickets}</span><span className="tile-l">Wickets</span><span className="tile-s">{w.innings} inns</span></div>
            <div className="tile"><span className="tile-v">{w.balls ? ((w.runs / w.balls) * 6).toFixed(2) : '–'}</span><span className="tile-l">Economy</span><span className="tile-s">{ovs(w.balls)} ov</span></div>
            <div className="tile"><span className="tile-v">{w.wickets ? (w.runs / w.wickets).toFixed(1) : '–'}</span><span className="tile-l">Average</span></div>
            <div className="tile"><span className="tile-v">{w.best[0]}/{w.best[1]}</span><span className="tile-l">Best</span><span className="tile-s">{w.threeFors} three-fors</span></div>
          </div>
        </>
      )}
    </div>
  );
}

export { LIVE_ARCHIVE_ID };
