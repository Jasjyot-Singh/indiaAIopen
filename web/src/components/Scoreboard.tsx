import { useMemo } from 'react';
import type { LiveStore } from '../live';
import { useLive } from '../live';
import { computeScore, toBallLike } from '../score';
import { ballChip, openPlayer, short } from '../ui';
import { matchPos, PlayerAvatar, StadiumHero, StadiumPhoto, TeamCrest } from './Art';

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
  else status = score.innings === 1 ? `${match?.oversPerInnings ?? 5}-over innings, setting a target` : 'Chase';

  const other = score.bowlingTeam;
  const recorded = match?.source?.kind === 'recorded';
  const otherLine = score.innings === 2 && score.firstInnings ? `${score.firstInnings.runs}/${score.firstInnings.wickets}` : score.innings === 1 ? 'Yet to bat' : '';
  const phase = score.result ? 'Result' : score.inningsComplete && score.innings === 1 ? 'Innings break' : score.innings === 1 ? '1st innings' : '2nd innings';
  const PlayerName = ({ name, strike, team }: { name: string; strike?: boolean; team: string }) => (
    <button className="name link-btn plain" onClick={() => openPlayer(name)} aria-label={`${name}${strike ? ', on strike' : ''}: open profile`}>
      <PlayerAvatar name={name} team={team} size={32} />
      <span>{name}{strike && <span className="strike" aria-hidden="true">*</span>}</span>
    </button>
  );

  return (
    <section className="scoreboard" aria-label="Scoreboard">
      <div className="sb-hero">
        {recorded ? <StadiumPhoto caption={match?.source?.venue ?? 'Stadium'} teams={[match?.teamA ?? score.battingTeam, match?.teamB ?? other]} pos={latest ? matchPos(latest.innings, latest.over, latest.ballInOver) : null} /> : <StadiumHero batting={score.battingTeam} bowling={other} />}
        <span className="sb-game">
          {recorded ? `${match?.source?.event?.replace(/^ICC Men's /, '').replace(/,.*$/, '') ?? 'Recorded match'} · ${match?.source?.venue?.split(',')[0] ?? ''} · Replay ${score.cycle}` : `Game ${score.cycle} · ${match?.oversPerInnings ?? 5}-over demo`}
        </span>
        {recorded && <span className="sb-replay-tag">Recorded match replayed ball by ball</span>}
      </div>
      <div className="sb-card card">
        <span className={`sb-phase ${score.result ? 'done' : ''}`}>{!score.result && <i aria-hidden="true" />}{phase}</span>
        <div className="sb-top">
          <div className="sb-side">
            <TeamCrest team={score.battingTeam} code={short(score.battingTeam)} size={40} />
            <span className="sb-team">{score.battingTeam}</span>
          </div>
          <div className="sb-center">
            <div className="sb-score">
              <span className="runs">{score.runs}/{score.wickets}</span>
              <span className="overs">{score.overs} overs</span>
            </div>
          </div>
          <div className="sb-side">
            <TeamCrest team={other} code={short(other)} size={40} />
            <span className="sb-team">{other}</span>
            {otherLine && <span className="sb-other">{otherLine}</span>}
          </div>
        </div>

        <dl className="sb-rates">
          <div><dt>CRR</dt><dd>{score.runRate.toFixed(2)}</dd></div>
          {score.innings === 2 && score.requiredRunRate !== null && !score.matchComplete && (
            <div><dt>RRR</dt><dd>{score.requiredRunRate.toFixed(2)}</dd></div>
          )}
          {score.target && <div><dt>Target</dt><dd>{score.target}</dd></div>}
        </dl>
        <p className={`sb-status ${score.result ? 'result' : ''}`}>{status}</p>

        {latest && !score.inningsComplete && (
          <div className="sb-players">
            <div className="sb-batters">
              <span className="sb-label">Batting</span>
              {[striker, nonStriker].map((p, i) =>
                p ? (
                  <div key={p.name} className="player">
                    <PlayerName name={p.name} strike={i === 0} team={score.battingTeam} />
                    <span className="fig">{p.runs} <small>({p.balls})</small></span>
                  </div>
                ) : null,
              )}
            </div>
            {bowler && (
              <div className="player bowler">
                <span className="sb-label">Bowling</span>
                <div className="player">
                  <PlayerName name={bowler.name} team={other} />
                  <span className="fig">{bowler.wickets}/{bowler.runs} <small>({bowler.overs})</small></span>
                </div>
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
      </div>
    </section>
  );
}
