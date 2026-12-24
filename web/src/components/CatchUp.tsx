import { useEffect, useRef } from 'react';
import type { LiveStore } from '../live';
import { useLive } from '../live';

/** "While You Were Away": what a returning fan missed, computed from exactly the balls they missed. */
export function CatchUp({ store }: { store: LiveStore }) {
  const c = useLive(store, (s) => s.catchup);
  const ref = useRef<HTMLElement>(null);

  useEffect(() => {
    if (c) ref.current?.focus({ preventScroll: false });
  }, [c]);

  if (!c) return null;
  const away = c.minutesAway ? `${c.minutesAway} min` : 'a while';
  return (
    <section className="card catchup" ref={ref} tabIndex={-1} aria-labelledby="cu-h" role="region">
      <header>
        <span className="eyebrow">While you were away · {away} · {c.ballsMissed} balls</span>
        <button className="btn ghost small" onClick={() => store.dismissCatchup()} aria-label="Dismiss catch-up">
          Got it
        </button>
      </header>
      <h2 id="cu-h">
        {c.headline}
        {c.source === 'ai' && <span className="tag tag-ai" title="Headline written by AI, numbers checked against the recap">AI</span>}
      </h2>
      <ul className="cu-bullets">
        {c.bullets.map((b, i) => <li key={i}>{b}</li>)}
      </ul>
      {c.moments.length > 0 && (
        <details>
          <summary>Key moments ({c.moments.length})</summary>
          <ol className="cu-moments">
            {c.moments.map((m) => (
              <li key={m.seq} className={`m-${m.kind}`}>
                <span className="txt">{m.commentary ?? m.text}</span>
                <span className="muted small">{m.score}</span>
              </li>
            ))}
          </ol>
        </details>
      )}
      {c.summaries.map((s) => (
        <p key={`${s.cycle}-${s.innings}`} className="cu-summary"><strong>Innings {s.innings}:</strong> {s.summary}</p>
      ))}
      {c.truncated && <p className="muted small">Showing the most recent 2,000 balls.</p>}
    </section>
  );
}
