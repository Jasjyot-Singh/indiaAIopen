import { useMemo, useState } from 'react';
import type { LiveStore } from '../live';
import { useLive } from '../live';
import { computeScore, toBallLike } from '../score';
import { SummaryCard } from './Feed';
import { openPlayer, short } from '../ui';
import { PlayerAvatar, TeamCrest } from './Art';

const Name = ({ n, team }: { n: string; team: string }) => (
  <button className="link-btn plain sc-name" onClick={() => openPlayer(n)} aria-label={`${n}: open profile`}>
    <PlayerAvatar name={n} team={team} size={30} />
    <span>{n}</span>
  </button>
);

const Chevron = ({ open }: { open: boolean }) => (
  <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" className={open ? 'up' : ''}>
    <path d="M6 9l6 6 6-6" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
);

/** A titled section of the scorecard that folds away. Uses <details> so it works without JS state. */
function Fold({ title, meta, children, open = false }: { title: string; meta?: string; children: React.ReactNode; open?: boolean }) {
  const [isOpen, setOpen] = useState(open);
  return (
    <details className="sc-fold" open={isOpen} onToggle={(e) => setOpen((e.target as HTMLDetailsElement).open)}>
      <summary>
        <span className="sc-fold-t">{title}</span>
        {meta && <span className="panel-count">{meta}</span>}
        <span className="panel-toggle" aria-hidden="true">{isOpen ? 'Hide' : 'Show'} <Chevron open={isOpen} /></span>
      </summary>
      <div className="sc-fold-b">{children}</div>
    </details>
  );
}

export function ScorecardView({ store }: { store: LiveStore }) {
  const balls = useLive(store, (s) => s.balls);
  const summaries = useLive(store, (s) => s.summaries);
  const match = useLive(store, (s) => s.match);
  const source = match?.source;
  const cycle = balls.at(-1)?.cycle;
  const recorded = source?.kind === 'recorded';

  const innings = useMemo(() => {
    if (cycle === undefined) return [];
    return [1, 2]
      .map((n) => balls.filter((b) => b.cycle === cycle && b.innings === n))
      .filter((inn) => inn.length)
      .map((inn) => ({
        n: inn[0].innings,
        team: inn[0].battingTeam,
        complete: inn.at(-1)!.score.inningsComplete,
        card: computeScore(inn.map(toBallLike)),
      }));
  }, [balls, cycle]);

  // null = follow the innings in progress; a number = the reader picked one.
  const [picked, setPicked] = useState<number | null>(null);

  if (!innings.length) return <div className="empty" role="status">The scorecard appears after the first ball.</div>;

  const current = innings.find((i) => i.n === picked) ?? innings.at(-1)!;
  const { n, team, card, complete } = current;
  const summary = summaries.find((s) => s.cycle === cycle && s.innings === n);
  const bowlingTeam = (match ? (team === match.teamA ? match.teamB : match.teamA) : '');
  const batted = card.batters.filter((b) => b.balls > 0 || b.out);
  const atCrease = card.batters.filter((b) => !b.out && b.balls > 0).map((b) => b.name);
  const maxOver = Math.max(12, ...card.overRuns.map((o) => o.runs));

  return (
    <div className="scorecard">
      <p className="sc-context">
        {recorded
          ? <>Replay {cycle} · {source?.event?.replace(/^ICC Men's /, '').replace(/, \d+\w* match.*$/, '') ?? source?.title}{source?.venue ? ` · ${source.venue.split(',')[0]}` : ''}</>
          : <>Game {cycle} of the continuous demo loop</>}
      </p>

      <div className="inn-seg" role="tablist" aria-label="Innings">
        {innings.map((i) => (
          <button
            key={i.n}
            role="tab"
            aria-selected={i.n === n}
            className={`seg-btn ${i.n === n ? 'on' : ''}`}
            onClick={() => setPicked(i.n === innings.at(-1)!.n ? null : i.n)}
          >
            <TeamCrest team={i.team} code={short(i.team)} size={20} />
            <span className="seg-team">{short(i.team)}</span>
            <span className="seg-score">{i.card.runs}/{i.card.wickets}</span>
            <span className="seg-ov">{i.card.overs} ov</span>
            {!i.complete && <span className="live-dot" aria-label="batting now" />}
          </button>
        ))}
      </div>

      <section className="card innings" aria-labelledby={`inn-${n}`}>
        <header className="sc-head">
          <h2 id={`inn-${n}`}>{team} innings</h2>
          <span className="sc-rr">RR {card.legalBalls ? ((card.runs * 6) / card.legalBalls).toFixed(2) : '0.00'}</span>
          {!complete && <span className="tag tag-live">Batting</span>}
        </header>

        <h3 className="sc-sub">Batting</h3>
        <div className="table-wrap">
          <table className="sc-table">
            <caption className="sr-only">{team} batting</caption>
            <thead>
              <tr><th scope="col">Batter</th><th scope="col">R</th><th scope="col">B</th><th scope="col">4s</th><th scope="col">6s</th><th scope="col">SR</th></tr>
            </thead>
            <tbody>
              {batted.map((b) => (
                <tr key={b.name} className={atCrease.includes(b.name) && !complete ? 'at-crease' : ''}>
                  <th scope="row">
                    <Name n={b.name} team={team} />
                    <span className="dismissal">{b.out ? b.dismissal : 'not out'}</span>
                  </th>
                  <td className="strong">{b.runs}{b.out ? '' : '*'}</td><td>{b.balls}</td><td>{b.fours}</td><td>{b.sixes}</td><td>{b.strikeRate.toFixed(1)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div className="sc-totals">
          <span>Extras <strong>{card.extras.total}</strong> <span className="muted">wd {card.extras.wides} · nb {card.extras.noBalls} · lb {card.extras.legByes} · b {card.extras.byes}</span></span>
          <span>Total <strong>{card.runs}/{card.wickets}</strong> <span className="muted">({card.overs} ov)</span></span>
        </div>

        <h3 className="sc-sub">Bowling</h3>
        <div className="table-wrap">
          <table className="sc-table">
            <caption className="sr-only">Bowling against {team}</caption>
            <thead>
              <tr><th scope="col">Bowler</th><th scope="col">O</th><th scope="col">R</th><th scope="col">W</th><th scope="col">Econ</th></tr>
            </thead>
            <tbody>
              {card.bowlers.map((b) => (
                <tr key={b.name}>
                  <th scope="row"><Name n={b.name} team={bowlingTeam} /></th><td>{b.overs}</td><td>{b.runs}</td><td className="strong">{b.wickets}</td><td>{b.economy.toFixed(2)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        {card.fallOfWickets.length > 0 && (
          <Fold title="Fall of wickets" meta={String(card.fallOfWickets.length)}>
            <ol className="fow-chips">
              {card.fallOfWickets.map((f) => (
                <li key={f.wicket}>
                  <strong>{f.runs}-{f.wicket}</strong>
                  <span>{f.player}</span>
                  <span className="muted">{f.overs} ov</span>
                </li>
              ))}
            </ol>
          </Fold>
        )}

        {card.overRuns.length > 0 && (
          <Fold title="Runs per over" meta={`${card.overRuns.length} overs`}>
            <div className="over-bars" aria-label="Runs per over">
              {card.overRuns.map((o) => (
                <div key={o.over} className="bar" title={`Over ${o.over}: ${o.runs} runs${o.wickets ? `, ${o.wickets} wicket(s)` : ''}`}>
                  <span className="fill" style={{ height: `${Math.min(100, (o.runs / maxOver) * 100)}%` }} />
                  <span className="val">{o.runs}{o.wickets ? <em>{'•'.repeat(o.wickets)}</em> : null}</span>
                  <span className="lbl">{o.over}</span>
                </div>
              ))}
            </div>
          </Fold>
        )}

        {summary && <SummaryCard s={summary} />}
      </section>
    </div>
  );
}
