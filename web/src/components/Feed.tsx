import { memo, useState } from 'react';
import type { LiveStore } from '../live';
import { useLive } from '../live';
import type { Ball, InningsSummary } from '../types';
import { ballChip, fallbackLine, overBall, short } from '../ui';

const SHOWN = 60;
const COLLAPSED = 5;

export function SummaryCard({ s }: { s: InningsSummary }) {
  return (
    <article className="summary-card" aria-label={`Innings ${s.innings} summary`}>
      <header>
        <span className="eyebrow">Innings {s.innings} summary</span>
        {s.source === 'ai' && <span className="tag tag-ai" title="Written by AI, every number checked against the scorecard">AI · verified</span>}
      </header>
      <h3>{s.headline}</h3>
      <p>{s.summary}</p>
      <ol className="highlights">
        {s.highlights.map((h, i) => <li key={i}>{h}</li>)}
      </ol>
    </article>
  );
}

/** "1 run", "SIX", "OUT": the outcome in the broadcast style ("Bowler to Batter, SIX, ..."). */
function outcome(b: Ball): string {
  if (b.wicket) return 'OUT';
  if (b.runsBat === 6) return 'SIX';
  if (b.runsBat === 4) return 'FOUR';
  if (b.extrasType === 'wide') return b.extrasRuns > 1 ? `${b.extrasRuns} wides` : 'wide';
  if (b.extrasType === 'noball') return `no ball${b.runsBat ? `, ${b.runsBat} run${b.runsBat > 1 ? 's' : ''}` : ''}`;
  if (b.extrasType === 'legbye' || b.extrasType === 'bye') return `${b.extrasRuns} ${b.extrasType === 'bye' ? 'bye' : 'leg bye'}${b.extrasRuns > 1 ? 's' : ''}`;
  return b.runsBat ? `${b.runsBat} run${b.runsBat > 1 ? 's' : ''}` : 'no run';
}

const BallRow = memo(function BallRow({ b }: { b: Ball }) {
  const c = ballChip(b);
  const pending = !b.commentary;
  const big = c.kind === 'four' || c.kind === 'six' || c.kind === 'wicket';
  return (
    <li className={`ball-row kind-${c.kind}`}>
      <div className="ball-left">
        <span className="ob">{overBall(b)}</span>
        <span className={`chip chip-${c.kind} ${big ? 'big' : ''}`} aria-hidden="true">{c.label}</span>
      </div>
      <div className="ball-text">
        <p className="ball-head">
          <span className="sr-only">{c.spoken}. </span>
          {b.bowler} to {b.batter}, <strong className={`oc oc-${c.kind}`}>{outcome(b)}</strong>
        </p>
        <p className={pending ? 'pending' : ''}>{b.commentary ?? fallbackLine(b)}</p>
        <span className="meta">
          {b.score.battingTeam.split(' ')[0]} {b.score.runs}/{b.score.wickets}
          {b.commentarySource === 'ai' && <span className="tag tag-ai-mini" title="AI commentary (grounded in this ball's data)">AI</span>}
        </span>
      </div>
    </li>
  );
});

/** End-of-over card: every ball of the over as a chip, the runs it cost and the score. */
function OverCard({ balls, last }: { balls: Ball[]; last: Ball }) {
  const over = balls.filter((x) => x.cycle === last.cycle && x.innings === last.innings && x.over === last.over && x.seq <= last.seq);
  const runs = over.reduce((n, x) => n + x.runs, 0);
  const wkts = over.filter((x) => x.wicket).length;
  return (
    <li className="over-card">
      <div className="oc-top">
        <span className="oc-title">End of over {last.over}</span>
        <span className="oc-runs">{runs} run{runs === 1 ? '' : 's'}{wkts ? ` · ${wkts} wkt${wkts > 1 ? 's' : ''}` : ''}</span>
        <span className="oc-score">{short(last.score.battingTeam)} {last.score.runs}/{last.score.wickets}</span>
      </div>
      <ol className="chips" aria-label={`Over ${last.over}: ${over.map((x) => ballChip(x).spoken).join(', ')}`}>
        {over.map((x) => { const c = ballChip(x); return <li key={x.seq} className={`chip chip-${c.kind}`} aria-hidden="true">{c.label}</li>; })}
      </ol>
      <span className="oc-bowler">{last.bowler}</span>
    </li>
  );
}

export function Feed({ store }: { store: LiveStore }) {
  const recorded = useLive(store, (s) => s.match?.source?.kind === 'recorded');
  const balls = useLive(store, (s) => s.balls);
  const summaries = useLive(store, (s) => s.summaries);
  const replaying = useLive(store, (s) => s.replaying);
  const [open, setOpen] = usePanel('kb:panel:feed', true);
  const [all, setAll] = useState(false);
  const recent = balls.slice(-(all ? SHOWN : COLLAPSED)).reverse();

  if (!balls.length) {
    return (
      <div className="empty" role="status">
        {replaying ? 'Loading the latest deliveries…' : 'Waiting for the first ball…'}
      </div>
    );
  }

  const items: React.ReactNode[] = [];
  for (const b of recent) {
    if (b.events.includes('innings_end')) {
      const s = summaries.find((x) => x.cycle === b.cycle && x.innings === b.innings);
      if (s) items.push(<li key={`s-${b.cycle}-${b.innings}`} className="feed-card"><SummaryCard s={s} /></li>);
      if (b.score.result) items.push(<li key={`r-${b.seq}`} className="feed-divider result">{b.score.result}</li>);
      else items.push(<li key={`e-${b.seq}`} className="feed-divider">End of innings: {b.score.battingTeam} {b.score.runs}/{b.score.wickets}</li>);
    }
    if (b.events.includes('over_complete')) items.push(<OverCard key={`o-${b.seq}`} balls={balls} last={b} />);
    items.push(<BallRow key={b.seq} b={b} />);
    if (b.events.includes('match_start')) items.push(<li key={`m-${b.seq}`} className="feed-divider">{recorded ? `Replay ${b.cycle}: first ball` : `Game ${b.cycle} started`}</li>);
  }

  return (
    <section className="panel" aria-labelledby="feed-h">
      <header className="panel-head">
        <h2 id="feed-h">Ball-by-ball commentary</h2>
        <span className="panel-count">{overBall(balls.at(-1)!)} ov</span>
        <button className="panel-toggle" aria-expanded={open} aria-controls="feed-body" onClick={() => setOpen(!open)}>
          {open ? 'Hide' : 'Show'}
          <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" className={open ? 'up' : ''}><path d="M6 9l6 6 6-6" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" /></svg>
        </button>
      </header>
      {open && (
        <div id="feed-body">
          <ol className="feed">{items}</ol>
          {balls.length > COLLAPSED && (
            <button className="panel-more" onClick={() => setAll(!all)} aria-expanded={all}>
              {all ? 'Show fewer balls' : `Show the last ${Math.min(SHOWN, balls.length)} balls`}
            </button>
          )}
        </div>
      )}
    </section>
  );
}

/** A collapsible panel's open state, remembered per device. */
export function usePanel(key: string, initial: boolean): [boolean, (v: boolean) => void] {
  const [open, setOpenState] = useState(() => {
    const v = localStorage.getItem(key);
    return v === null ? initial : v === '1';
  });
  const setOpen = (v: boolean) => {
    setOpenState(v);
    localStorage.setItem(key, v ? '1' : '0');
  };
  return [open, setOpen];
}
