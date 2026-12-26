import { useEffect, useRef, useState } from 'react';
import type { LiveStore } from '../live';
import { useLive } from '../live';
import type { CatchupMoment } from '../types';

const ICON: Record<CatchupMoment['kind'], string> = { match_end: '🏆', innings_end: '⏸', wicket: 'W', six: '6', four: '4' };

/** "19.2: WICKET, Shaheen Shah Afridi caught and bowled, bowler Bhuvneshwar Kumar" → a short line. */
function shortLine(m: CatchupMoment): { over: string; text: string } {
  const mm = /^(\d+\.\d+):\s*(.*)$/.exec(m.text);
  const over = mm?.[1] ?? '';
  const rest = mm?.[2] ?? m.text;
  if (m.kind === 'wicket') {
    const w = /^WICKET,\s*(.+?)\s+(caught and bowled|caught|bowled|lbw|stumped|run out|hit wicket)(?:,\s*bowler\s+(.+))?$/i.exec(rest);
    if (w) {
      const [, batter, how, bowler] = w;
      const by = bowler ?? 'the bowler';
      const h = how.toLowerCase();
      const text = h === 'run out' ? `${batter} run out`
        : h === 'caught and bowled' ? `${batter} caught & bowled by ${by}`
        : h === 'bowled' ? `${batter} bowled by ${by}`
        : h === 'lbw' ? `${batter} lbw to ${by}`
        : `${batter} ${h} off ${by}`;
      return { over, text };
    }
  }
  if (m.kind === 'six' || m.kind === 'four') {
    const s = /^(.+?) to (.+?), (SIX|FOUR)/i.exec(rest);
    if (s) return { over, text: `${s[2]} hits ${m.kind === 'six' ? 'a six' : 'a four'} off ${s[1]}` };
  }
  return { over, text: rest.replace(/^End of innings:\s*/i, 'Innings over: ') };
}

/** The few moments worth a bullet: the result (or innings end), then sixes and wickets in turn; shown in match order. */
function majors(moments: CatchupMoment[], n = 4): CatchupMoment[] {
  const latest = (k: CatchupMoment['kind'][]) => moments.filter((m) => k.includes(m.kind)).sort((a, b) => b.seq - a.seq);
  const ends = latest(['match_end', 'innings_end']).slice(0, 1);
  const sixes = latest(['six']);
  const wickets = latest(['wicket']);
  const fours = latest(['four']);
  const out = [...ends];
  while (out.length < n && (sixes.length || wickets.length)) {
    if (sixes.length) out.push(sixes.shift()!);
    if (out.length < n && wickets.length) out.push(wickets.shift()!);
  }
  while (out.length < n && fours.length) out.push(fours.shift()!);
  return out.sort((a, b) => a.seq - b.seq);
}

/** "While You Were Away": what a returning fan missed, computed from exactly the balls they missed. */
export function CatchUp({ store }: { store: LiveStore }) {
  const c = useLive(store, (s) => s.catchup);
  const ref = useRef<HTMLElement>(null);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    if (c) {
      setOpen(false);
      ref.current?.focus({ preventScroll: false });
    }
  }, [c]);

  if (!c) return null;
  const away = c.minutesAway ? `${c.minutesAway} min away` : 'Away a while';
  const top = majors(c.moments);
  const now = c.bullets.find((b) => b.startsWith('Now:'))?.replace(/^Now:\s*/, '');

  return (
    <section className="card catchup" ref={ref} tabIndex={-1} aria-labelledby="cu-h" role="region">
      <header className="cu-head">
        <span className="cu-badge" aria-hidden="true">
          <svg viewBox="0 0 24 24" width="16" height="16"><path d="M12 7v5l3 2" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" /><circle cx="12" cy="12" r="9" fill="none" stroke="currentColor" strokeWidth="2.2" /></svg>
        </span>
        <div className="cu-title">
          <span className="eyebrow">While you were away</span>
          <span className="cu-meta">{away} · {c.ballsMissed} balls</span>
        </div>
        <button className="cu-close" onClick={() => store.dismissCatchup()} aria-label="Dismiss catch-up">×</button>
      </header>

      <h2 id="cu-h" className="cu-headline">
        {c.headline}
        {c.source === 'ai' && <span className="tag tag-ai" title="Headline written by AI, numbers checked against the recap">AI</span>}
      </h2>

      <div className="cu-stats" aria-label="In the balls you missed">
        <span><b>{c.stats.runs}</b> runs</span>
        <span><b>{c.stats.wickets}</b> wkts</span>
        <span><b>{c.stats.fours}</b> fours</span>
        <span><b>{c.stats.sixes}</b> sixes</span>
      </div>

      {top.length > 0 && (
        <ul className="cu-major">
          {top.map((m) => {
            const l = shortLine(m);
            return (
              <li key={m.seq} className={`k-${m.kind}`}>
                <span className="cu-ic" aria-hidden="true">{ICON[m.kind]}</span>
                <span className="cu-txt">{l.text}</span>
                {l.over && <span className="cu-ov">{l.over}</span>}
              </li>
            );
          })}
        </ul>
      )}
      {now && <p className="cu-now"><span>Now</span>{now}</p>}

      <button className="cu-more" aria-expanded={open} aria-controls="cu-full" onClick={() => setOpen((o) => !o)}>
        {open ? 'Hide full recap' : 'Read full recap'}
        <svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><path d="M6 9l6 6 6-6" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" /></svg>
      </button>

      {open && (
        <div id="cu-full" className="cu-full">
          <ul className="cu-bullets">
            {c.bullets.map((b, i) => <li key={i}>{b}</li>)}
          </ul>
          {c.moments.length > 0 && (
            <>
              <h3 className="cu-sub">Every key moment ({c.moments.length})</h3>
              <ol className="cu-moments">
                {c.moments.map((m) => (
                  <li key={m.seq} className={`m-${m.kind}`}>
                    <span className="txt">{m.commentary ?? m.text}</span>
                    <span className="muted small">{m.score}</span>
                  </li>
                ))}
              </ol>
            </>
          )}
          {c.summaries.map((s) => (
            <p key={`${s.cycle}-${s.innings}`} className="cu-summary"><strong>Innings {s.innings}:</strong> {s.summary}</p>
          ))}
          {c.truncated && <p className="muted small">Showing the most recent 2,000 balls.</p>}
        </div>
      )}
    </section>
  );
}
