import { memo } from 'react';
import type { LiveStore } from '../live';
import { useLive } from '../live';
import type { Ball, InningsSummary } from '../types';
import { ballChip, fallbackLine, overBall } from '../ui';

const SHOWN = 60;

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

const BallRow = memo(function BallRow({ b }: { b: Ball }) {
  const c = ballChip(b);
  const pending = !b.commentary;
  return (
    <li className={`ball-row kind-${c.kind}`}>
      <div className="ball-left">
        <span className="ob">{overBall(b)}</span>
        <span className={`chip chip-${c.kind}`} aria-hidden="true">{c.label}</span>
      </div>
      <div className="ball-text">
        <p className={pending ? 'pending' : ''}>
          <span className="sr-only">{c.spoken}. </span>
          {b.commentary ?? fallbackLine(b)}
        </p>
        <span className="meta">
          {b.score.battingTeam.split(' ')[0]} {b.score.runs}/{b.score.wickets}
          {b.commentarySource === 'ai' && <span className="tag tag-ai-mini" title="AI commentary (grounded in this ball's data)">AI</span>}
        </span>
      </div>
    </li>
  );
});

export function Feed({ store }: { store: LiveStore }) {
  const balls = useLive(store, (s) => s.balls);
  const summaries = useLive(store, (s) => s.summaries);
  const replaying = useLive(store, (s) => s.replaying);
  const recent = balls.slice(-SHOWN).reverse();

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
    items.push(<BallRow key={b.seq} b={b} />);
    if (b.events.includes('match_start')) items.push(<li key={`m-${b.seq}`} className="feed-divider">Game {b.cycle} started</li>);
  }

  return (
    <section aria-label="Ball by ball">
      <ol className="feed">{items}</ol>
    </section>
  );
}
