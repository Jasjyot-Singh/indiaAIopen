import { useMemo } from 'react';
import type { LiveStore } from '../live';
import { useLive } from '../live';
import { computeScore, toBallLike } from '../score';
import { ballChip, short } from '../ui';

export function Scoreboard({ store }: { store: LiveStore }) {
  const score = useLive(store, (s) => s.score);
  const balls = useLive(store, (s) => s.balls);
  const match = useLive(store, (s) => s.match);
  const latest = balls.at(-1) ?? null;

  // Current batters/bowler from the innings so far (client-side, updated every ball).
  const inningsCard = useMemo(() => {
    if (!latest) return null;
    const inn = balls.filter((b) => b.cycle === latest.cycle && b.innings === latest.innings);
    return computeScore(inn.map(toBallLike));
  }, [balls, latest]);

  if (!score) {
    return (
      <section className="card scoreboard" aria-busy="true" aria-label="Scoreboard">
        <div className="skeleton skeleton-title" />
        <div className="skeleton skeleton-line" />
        <div className="skeleton skeleton-line short" />
      </section>
    );
  }

  const thisOver = latest && !score.inningsComplete ? balls.filter((b) => b.cycle === latest.cycle && b.innings === latest.innings && b.over === latest.over) : [];
  const striker = latest && inningsCard?.batters.find((b) => b.name === latest.batter);
  const nonStriker = latest && inningsCard?.batters.find((b) => b.name === latest.nonStriker);
  const bowler = latest && inningsCard?.bowlers.find((b) => b.name === latest.bowler);

  let status: string;
  if (score.result) status = score.result;
  else if (score.inningsComplete && score.innings === 1) status = `Innings break: ${short(score.bowlingTeam)} need ${score.runs + 1} to win`;
  else if (score.innings === 2 && score.runsNeeded !== null) status = `Need ${score.runsNeeded} from ${score.ballsRemaining} ball${score.ballsRemaining === 1 ? '' : 's'}`;
  else status = `${match?.oversPerInnings ?? 5}-over innings, ${score.innings === 1 ? 'first innings' : 'chase'}`;

  return (
    <section className="card scoreboard" aria-label="Scoreboard">
      <div className="sb-top">
        <div>
          <div className="sb-team">
            <span className="team-badge" aria-hidden="true">{short(score.battingTeam)}</span>
            <span>{score.battingTeam}</span>
          </div>
          <div className="sb-score">
            <span className="runs">{score.runs}/{score.wickets}</span>
            <span className="overs">({score.overs} ov)</span>
          </div>
        </div>
        <dl className="sb-rates">
          <div><dt>CRR</dt><dd>{score.runRate.toFixed(2)}</dd></div>
          {score.innings === 2 && score.requiredRunRate !== null && !score.matchComplete && (
            <div><dt>RRR</dt><dd>{score.requiredRunRate.toFixed(2)}</dd></div>
          )}
          {score.target && <div><dt>Target</dt><dd>{score.target}</dd></div>}
        </dl>
      </div>

      <p className={`sb-status ${score.result ? 'result' : ''}`}>{status}</p>
      {score.firstInnings && score.innings === 2 && (
        <p className="sb-first">
          {short(score.firstInnings.team)} {score.firstInnings.runs}/{score.firstInnings.wickets}
        </p>
      )}

      {latest && !score.inningsComplete && (
        <div className="sb-players">
          <div className="sb-batters">
            {[striker, nonStriker].map((p, i) =>
              p ? (
                <div key={p.name} className="player">
                  <span className="name">{p.name}{i === 0 && <span aria-label="on strike"> *</span>}</span>
                  <span className="fig">{p.runs} <small>({p.balls})</small></span>
                </div>
              ) : null,
            )}
          </div>
          {bowler && (
            <div className="player bowler">
              <span className="name">{bowler.name}</span>
              <span className="fig">{bowler.wickets}/{bowler.runs} <small>({bowler.overs})</small></span>
            </div>
          )}
        </div>
      )}

      {thisOver.length > 0 && (
        <div className="this-over">
          <span className="label">Over {latest!.over}</span>
          <ol className="chips" aria-label={`This over: ${thisOver.map((b) => ballChip(b).spoken).join(', ')}`}>
            {thisOver.map((b) => {
              const c = ballChip(b);
              return <li key={b.seq} className={`chip chip-${c.kind}`} aria-hidden="true">{c.label}</li>;
            })}
          </ol>
        </div>
      )}
    </section>
  );
}
