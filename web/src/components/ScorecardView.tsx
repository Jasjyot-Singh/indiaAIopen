import { useMemo } from 'react';
import type { LiveStore } from '../live';
import { useLive } from '../live';
import { computeScore, toBallLike } from '../score';
import { SummaryCard } from './Feed';
import { openPlayer } from '../ui';

const Name = ({ n }: { n: string }) => (
  <button className="link-btn plain" onClick={() => openPlayer(n)} aria-label={`${n}: open profile`}>{n}</button>
);

export function ScorecardView({ store }: { store: LiveStore }) {
  const balls = useLive(store, (s) => s.balls);
  const summaries = useLive(store, (s) => s.summaries);
  const cycle = balls.at(-1)?.cycle;

  const innings = useMemo(() => {
    if (cycle === undefined) return [];
    return [1, 2]
      .map((n) => balls.filter((b) => b.cycle === cycle && b.innings === n))
      .filter((inn) => inn.length)
      .map((inn) => ({ n: inn[0].innings, team: inn[0].battingTeam, complete: inn.at(-1)!.score.inningsComplete, card: computeScore(inn.map(toBallLike)) }));
  }, [balls, cycle]);

  if (!innings.length) return <div className="empty" role="status">The scorecard appears after the first ball.</div>;

  return (
    <div className="scorecard">
      <p className="muted small">Game {cycle} of the continuous demo loop</p>
      {[...innings].reverse().map(({ n, team, card, complete }) => {
        const summary = summaries.find((s) => s.cycle === cycle && s.innings === n);
        return (
          <section key={n} className="card innings" aria-labelledby={`inn-${n}`}>
            <h2 id={`inn-${n}`}>
              {team} <span className="total">{card.runs}/{card.wickets} <small>({card.overs} ov)</small></span>
              {!complete && <span className="tag tag-live">Batting</span>}
            </h2>
            <div className="table-wrap">
              <table>
                <caption className="sr-only">{team} batting</caption>
                <thead>
                  <tr><th scope="col">Batter</th><th scope="col">R</th><th scope="col">B</th><th scope="col">4s</th><th scope="col">6s</th><th scope="col">SR</th></tr>
                </thead>
                <tbody>
                  {card.batters.filter((b) => b.balls > 0 || b.out).map((b) => (
                    <tr key={b.name}>
                      <th scope="row">
                        <Name n={b.name} />
                        <span className="dismissal">{b.out ? b.dismissal : 'not out'}</span>
                      </th>
                      <td className="strong">{b.runs}</td><td>{b.balls}</td><td>{b.fours}</td><td>{b.sixes}</td><td>{b.strikeRate.toFixed(1)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <p className="extras">
              Extras {card.extras.total} <span className="muted">(wd {card.extras.wides}, nb {card.extras.noBalls}, lb {card.extras.legByes}, b {card.extras.byes})</span>
            </p>
            {card.fallOfWickets.length > 0 && (
              <p className="fow"><strong>Fall of wickets:</strong> {card.fallOfWickets.map((f) => `${f.runs}-${f.wicket} (${f.player}, ${f.overs})`).join(', ')}</p>
            )}
            <div className="table-wrap">
              <table>
                <caption className="sr-only">Bowling against {team}</caption>
                <thead>
                  <tr><th scope="col">Bowler</th><th scope="col">O</th><th scope="col">R</th><th scope="col">W</th><th scope="col">Econ</th></tr>
                </thead>
                <tbody>
                  {card.bowlers.map((b) => (
                    <tr key={b.name}>
                      <th scope="row"><Name n={b.name} /></th><td>{b.overs}</td><td>{b.runs}</td><td className="strong">{b.wickets}</td><td>{b.economy.toFixed(2)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="over-bars" aria-label="Runs per over">
              {card.overRuns.map((o) => (
                <div key={o.over} className="bar" title={`Over ${o.over}: ${o.runs} runs${o.wickets ? `, ${o.wickets} wicket(s)` : ''}`}>
                  <span className="fill" style={{ height: `${Math.min(100, (o.runs / 24) * 100)}%` }} />
                  <span className="val">{o.runs}{o.wickets ? <em>{'•'.repeat(o.wickets)}</em> : null}</span>
                  <span className="lbl">{o.over}</span>
                </div>
              ))}
            </div>
            {summary && <SummaryCard s={summary} />}
          </section>
        );
      })}
    </div>
  );
}
