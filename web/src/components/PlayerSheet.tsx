import { useEffect, useRef, useState } from 'react';
import { api, ApiError } from '../api';
import type { Highlight, PlayerProfile, PlayerSummary, StatsWindow } from '../types';
import { onOpenPlayer } from '../ui';
import { useLive, type LiveStore } from '../live';
import { OfficialVideo, PlayerAvatar, TeamCrest, portraitOf, teamColor } from './Art';
import { Replay, WagonWheel } from './Replay';
import { PHOTOS } from '../photos';
import { usePanel } from './Feed';
import { HighlightPlayer, PlayerCareer, PlayerVsMatches, PlayerVsTotals, StatStrip, Tile4 } from './Archive';
import { useHistory } from '../history';

interface Data {
  window: StatsWindow;
  player: PlayerProfile;
  summary: PlayerSummary;
  highlights: Highlight[];
}

const Tile = ({ label, value, sub }: { label: string; value: React.ReactNode; sub?: string }) => (
  <div className="tile">
    <span className="tile-v">{value}</span>
    <span className="tile-l">{label}</span>
    {sub && <span className="tile-s">{sub}</span>}
  </div>
);
const dash = (v: number | null | undefined) => (v === null || v === undefined ? '–' : v);

type Scope = 'match' | 'vs' | 'career';

/**
 * Real-match profile body. Three scopes, never mixed: this match, against the opponent, whole career.
 * Each shows four headline tiles and a quiet strip of the rest, under a one-line banner that says
 * exactly what the numbers cover.
 */
function RealBody({ data, name, scope, setScope }: { data: Data; name: string; scope: Scope; setScope: (s: Scope) => void }) {
  const { data: hist } = useHistory();
  const p = data.player;
  const b = p.batting;
  const bw = p.bowling;
  const opp = p.team === 'India' ? 'Pakistan' : 'India';
  const photo = PHOTOS[name];
  const played = hist?.appearances?.[name]?.length;
  const car = hist?.careers?.[name];
  const tabs: Array<[Scope, string]> = [['match', 'This match'], ['vs', `vs ${opp}`], ['career', 'Career']];
  const banner: Record<Scope, [string, string]> = {
    match: ['This match', 'IND v PAK · MCG · 23 Oct 2022 · replay so far'],
    vs: [`vs ${opp}`, `India v Pakistan T20Is, 2007–2026${played ? ` · played ${played}` : ''}`],
    career: ['Career', `All T20Is${car ? ` · ${car.matches} matches · ${car.from.slice(0, 4)}–${car.to.slice(0, 4)}` : ''}`],
  };
  const batted = b.innings > 0;
  const bowled = bw.innings > 0;
  const inn = b.form[0];
  const batBlock = batted && (
    <>
      <h4 className="ps-sub">Batting</h4>
      <Tile4 tiles={[['Runs', `${b.runs}${inn?.out ? '' : '*'}`, inn ? `${inn.balls} balls` : undefined], ['Strike rate', b.strikeRate], ['4s', b.fours], ['6s', b.sixes]]} />
      <StatStrip items={[['Status', inn?.out ? (inn.dismissal ?? 'out') : 'not out']]} />
    </>
  );
  const bowlBlock = bowled && (
    <>
      <h4 className="ps-sub">Bowling</h4>
      <Tile4 tiles={[['Wickets', bw.wickets, `${bw.overs} ov`], ['Runs', bw.runs], ['Economy', dash(bw.economy)], ['Dot balls', bw.dots, `${dash(bw.dotPct)}%`]]} />
      <StatStrip items={[['4s conceded', bw.foursConceded], ['6s conceded', bw.sixesConceded]]} />
    </>
  );
  return (
    <>
      <div className="ps-scopes" role="tablist" aria-label="Which numbers">
        {tabs.map(([id, label]) => (
          <button key={id} role="tab" aria-selected={scope === id} aria-controls="ps-panel" className={`ps-scope s-${id} ${scope === id ? 'on' : ''}`} onClick={() => setScope(id)}>{label}</button>
        ))}
      </div>
      <div className={`ps-panel s-${scope}`} id="ps-panel" role="tabpanel" key={scope}>
        <p className="ps-banner"><b>{banner[scope][0]}</b><span>{banner[scope][1]}</span></p>

        {scope === 'match' && (
          <>
            {!batted && !bowled ? (
              <p className="ps-empty">Hasn't batted or bowled yet in this replay. See <button className="link-btn" onClick={() => setScope('vs')}>vs {opp}</button> or <button className="link-btn" onClick={() => setScope('career')}>Career</button>.</p>
            ) : (
              <>
                {bw.wickets * 20 > b.runs ? <>{bowlBlock}{batBlock}</> : <>{batBlock}{bowlBlock}</>}
                <section className="ps-summary" aria-label="Summary">
                  <header>
                    <span className="eyebrow">Summary</span>
                    <span className={`tag ${data.summary.source === 'ai' ? 'tag-ai' : 'tag-plain'}`}>{data.summary.source === 'ai' ? 'AI · verified' : 'From the stats'}</span>
                  </header>
                  <p>{data.summary.text}</p>
                  {data.summary.receipts.length > 0 && (
                    <details className="receipts">
                      <summary>Receipts ({data.summary.receipts.length})</summary>
                      <ul>{data.summary.receipts.map((r) => <li key={r.id}><span className="rid">{r.id}</span><span className="rlabel">{r.label}</span><span className="rvalue">{r.value}</span></li>)}</ul>
                    </details>
                  )}
                </section>
                {batted && p.wagonWheel.length > 0 && <><h4 className="ps-sub">Wagon wheel</h4><WagonWheel shots={p.wagonWheel} name={p.name} /></>}
              </>
            )}
            {data.highlights.length > 0 && (
              <>
                <div className="ps-h-row"><h4 className="ps-sub" id="ps-hl-h">Highlights</h4><span className="panel-count">{data.highlights.length}</span></div>
                <HighlightPlayer items={data.highlights} compact />
                <OfficialVideo />
              </>
            )}
          </>
        )}
        {scope === 'vs' && (
          <>
            <PlayerVsTotals name={name} />
            <PlayerVsMatches name={name} />
          </>
        )}
        {scope === 'career' && <PlayerCareer name={name} />}
      </div>
      {photo && <p className="ps-foot">Photo: <a href={photo.page} target="_blank" rel="noreferrer">{photo.author}</a>, {photo.license}.</p>}
    </>
  );
}

/** Player profile: opened from any player name in the app. */
export function PlayerSheet({ store }: { store: LiveStore }) {
  const matchId = store.state.matchId;
  const real = useLive(store, (s) => s.match?.source?.kind === 'recorded');
  const match = useLive(store, (s) => s.match);
  const ref = useRef<HTMLDialogElement>(null);
  const [name, setName] = useState<string | null>(null);
  const [data, setData] = useState<Data | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [replay, setReplay] = useState<Highlight | null>(null);
  const [scope, setScope] = useState<Scope>('match');

  useEffect(() => onOpenPlayer((n) => setName(n)), []);

  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (name && !d.open) d.showModal();
    if (!name && d.open) d.close();
    if (!name) return;
    let alive = true;
    setData(null);
    setError(null);
    setReplay(null);
    setScope('match');
    api.player(matchId, name).then(
      (r) => alive && (setData(r), setReplay(r.highlights[0] ?? null)),
      (e: ApiError) => alive && setError(e.message),
    );
    return () => {
      alive = false;
    };
  }, [name, matchId]);

  const p = data?.player;
  const c = teamColor(p?.team ?? '');
  const b = p?.batting;
  const bw = p?.bowling;
  const photo = name ? PHOTOS[name] : undefined;
  const [hlOpen, setHlOpen] = usePanel('kb:panel:ps-highlights', true);
  const portrait = name ? portraitOf(name) : undefined;
  // The headline number, like a points total: runs for batters, wickets when the bowling was the bigger story.
  const headline = !b || !bw ? null
    : b.innings && (b.runs >= bw.wickets * 20 || !bw.innings) ? { value: b.runs, unit: b.runs === 1 ? 'RUN' : 'RUNS', chip: b.balls ? `SR ${b.strikeRate}` : undefined }
    : bw.innings ? { value: bw.wickets, unit: bw.wickets === 1 ? 'WKT' : 'WKTS', chip: `${bw.overs} ov · ${bw.runs} runs` }
    : null;

  return (
    <dialog ref={ref} className="dialog sheet" aria-labelledby="ps-name" onClose={() => setName(null)}>
      <div className="ph-stage" style={{ '--team': c.main, '--team-dark': c.dark } as React.CSSProperties}>
        <button className="ph-back" onClick={() => setName(null)} aria-label="Close player profile">
          <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path d="M15 5l-7 7 7 7" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" /></svg>
          Back
        </button>
        {p && <span className="ph-code" aria-hidden="true">{p.short}</span>}
        {name && portrait
          ? <img className="ph-portrait" src={portrait} alt={`${name}`} />
          : name && <div className="ph-avatar"><PlayerAvatar name={name} team={p?.team ?? ''} role={p?.role} number={p?.battingPosition} size={168} /></div>}
      </div>

      <div className="ph-card">
        <div className="ph-id">
          {p && <TeamCrest team={p.team} code={p.short} size={26} />}
          <div>
            <h2 id="ps-name">{name}</h2>
            {p && <p className="ph-meta">{p.role} · {p.team} · #{p.battingPosition}</p>}
          </div>
        </div>
        {p && b && bw && (
          <>
            <span className="ph-eyebrow">{real ? 'This match' : `Last ${data!.window.games} games`}</span>
            <div className="ph-big">
              {headline ? (
                <>
                  <strong>{headline.value}</strong>
                  <span className="ph-unit">{headline.unit}</span>
                  {headline.chip && <span className="ph-chip">{headline.chip}</span>}
                </>
              ) : (
                <span className="ph-unit">Yet to bat or bowl</span>
              )}
            </div>
            {(!real || b.innings > 0 || bw.innings > 0) && <dl className="ph-rows">
              {(!real || b.innings > 0) && <div>
                <dt>Batting</dt>
                <dd>{b.innings ? (real && b.form[0] ? `${b.form[0].runs}${b.form[0].out ? '' : '*'} (${b.form[0].balls}) · ${b.fours}×4 ${b.sixes}×6` : `${b.runs} runs · avg ${dash(b.average)} · SR ${b.strikeRate}`) : 'Yet to bat'}</dd>
              </div>}
              {(bw.innings > 0 || (!real && p.role === 'Bowler')) && (
                <div>
                  <dt>Bowling</dt>
                  <dd>{bw.innings ? `${bw.wickets}/${bw.runs} (${bw.overs} ov) · econ ${dash(bw.economy)}` : 'Yet to bowl'}</dd>
                </div>
              )}
              {real && b.form[0]?.dismissal && (
                <div>
                  <dt>Out</dt>
                  <dd>{b.form[0].dismissal}</dd>
                </div>
              )}
            </dl>}
            {data!.highlights.length > 0 && (
              <button className="ph-cta" onClick={() => { setScope('match'); setHlOpen(true); requestAnimationFrame(() => document.getElementById('ps-hl-h')?.scrollIntoView({ behavior: 'smooth', block: 'start' })); }}>
                Watch {data!.highlights.length} highlight{data!.highlights.length > 1 ? 's' : ''}
              </button>
            )}
          </>
        )}
      </div>

      <div className="ps-body">
        {error && <p className="note error" role="alert">{error}</p>}
        {!data && !error && (
          <div aria-busy="true" aria-label="Loading profile">
            <div className="skeleton skeleton-title" />
            <div className="skeleton skeleton-line" />
            <div className="skeleton skeleton-line short" />
          </div>
        )}
        {data && p && b && bw && real && name && <RealBody data={data} name={name} scope={scope} setScope={setScope} />}
        {data && p && b && bw && !real && (
          <>
            <p className="muted small">
              {real
                ? 'Real player; every number below is computed from real deliveries.'
                : `Across the last ${data.window.games} games of the demo loop (games ${data.window.fromCycle}–${data.window.toCycle}). Fictional player; every number is computed from stored deliveries.`}
              {photo && (
                <>
                  {' '}Photo: <a href={photo.page} target="_blank" rel="noreferrer">{photo.author}</a>, {photo.license}.
                </>
              )}
            </p>

            {(!real || scope === 'match') && (
            <div className={real ? 'ps-panel s-match' : ''} id="ps-panel-match" role={real ? 'tabpanel' : undefined}>

            <section className="ps-summary" aria-label="AI summary">
              <header>
                <span className="eyebrow">Player summary</span>
                <span className={`tag ${data.summary.source === 'ai' ? 'tag-ai' : 'tag-plain'}`}>{data.summary.source === 'ai' ? 'AI · verified' : 'From the stats'}</span>
              </header>
              <p>{data.summary.text}</p>
              {data.summary.receipts.length > 0 && (
                <details className="receipts">
                  <summary>Receipts ({data.summary.receipts.length}){data.summary.throughGame ? ` · through game ${data.summary.throughGame}` : ''}</summary>
                  <ul>
                    {data.summary.receipts.map((r) => (
                      <li key={r.id}><span className="rid">{r.id}</span><span className="rlabel">{r.label}</span><span className="rvalue">{r.value}</span></li>
                    ))}
                  </ul>
                </details>
              )}
            </section>

            <h3 className="ps-h">Batting</h3>
            {b.innings ? (
              <>
                {real ? (
                  <div className="tiles four">
                    <Tile label="Runs" value={`${b.runs}${b.form[0]?.out ? '' : '*'}`} sub={b.form[0] ? `${b.form[0].balls} balls` : undefined} />
                    <Tile label="Strike rate" value={b.strikeRate} />
                    <Tile label="4s / 6s" value={`${b.fours} / ${b.sixes}`} />
                    <Tile label="How out" value={b.form[0]?.out ? 'Out' : 'Not out'} sub={b.form[0]?.dismissal ?? undefined} />
                  </div>
                ) : (
                <div className="tiles">
                  <Tile label="Runs" value={b.runs} sub={`${b.innings} inns`} />
                  <Tile label="Strike rate" value={b.strikeRate} />
                  <Tile label="Average" value={dash(b.average)} sub={`${b.notOuts} not out`} />
                  <Tile label="Highest" value={b.highest ? `${b.highest.runs}${b.highest.notOut ? '*' : ''}` : '–'} sub={b.highest && !real ? `game ${b.highest.cycle}` : undefined} />
                  <Tile label="Fours" value={b.fours} />
                  <Tile label="Sixes" value={b.sixes} />
                  <Tile label="30s / 50s" value={`${b.thirties} / ${b.fifties}`} sub={b.hundreds ? `${b.hundreds} hundreds` : undefined} />
                  <Tile label="Ducks" value={b.ducks} />
                </div>
                )}
                {b.form.length > 1 && <div className="ps-row">
                  <span className="eyebrow">Recent form</span>
                  <ol className="form" aria-label="Last five innings, newest first">
                    {b.form.map((i) => (
                      <li key={`${i.cycle}-${i.innings}`} className={i.runs >= 30 ? 'hot' : i.out && i.runs < 10 ? 'cold' : ''} title={`Game ${i.cycle}: ${i.runs}${i.out ? '' : '*'} (${i.balls})${i.dismissal ? `, ${i.dismissal}` : ''}`}>
                        {i.runs}{i.out ? '' : '*'}
                      </li>
                    ))}
                  </ol>
                </div>}
                {Object.keys(b.dismissals).length > 0 && (
                  <div className="ps-row">
                    <span className="eyebrow">How out</span>
                    <div className="dismiss-bar" aria-label={Object.entries(b.dismissals).map(([k, v]) => `${k} ${v}`).join(', ')}>
                      {Object.entries(b.dismissals).map(([k, v]) => (
                        <span key={k} className={`d-${k.replace(' ', '-')}`} style={{ flex: v }}>{k} {v}</span>
                      ))}
                    </div>
                  </div>
                )}
                {p.wagonWheel.length > 0 && <WagonWheel shots={p.wagonWheel} name={p.name} />}
              </>
            ) : (
              <p className="muted">Hasn't batted in these games.</p>
            )}

            {bw.innings > 0 && (
              <>
                <h3 className="ps-h">Bowling</h3>
                {real ? (
                  <div className="tiles four">
                    <Tile label="Figures" value={`${bw.wickets}/${bw.runs}`} sub={`${bw.overs} overs`} />
                    <Tile label="Economy" value={dash(bw.economy)} />
                    <Tile label="Dot balls" value={bw.dots} sub={`${dash(bw.dotPct)}%`} />
                    <Tile label="4s / 6s conceded" value={`${bw.foursConceded} / ${bw.sixesConceded}`} />
                  </div>
                ) : (
                <div className="tiles">
                  <Tile label="Wickets" value={bw.wickets} sub={`${bw.innings} inns`} />
                  <Tile label="Economy" value={dash(bw.economy)} />
                  <Tile label="Best" value={bw.best ? `${bw.best.wickets}/${bw.best.runs}` : '–'} sub={bw.best && !real ? `game ${bw.best.cycle}` : undefined} />
                  <Tile label="Overs" value={bw.overs} />
                  <Tile label="Average" value={dash(bw.average)} />
                  <Tile label="Dot balls" value={`${dash(bw.dotPct)}%`} sub={`${bw.dots} dots`} />
                  <Tile label="4s / 6s conceded" value={`${bw.foursConceded} / ${bw.sixesConceded}`} />
                  <Tile label="3-wkt hauls" value={bw.threeFors} />
                </div>
                )}
              </>
            )}

            {data.highlights.length > 0 && (
              <>
                <div className="ps-h panel-head flat">
                  <h3 id="ps-hl-h">Highlights <span className="panel-count">{data.highlights.length}</span></h3>
                  <button className="panel-toggle" aria-expanded={hlOpen} aria-controls="ps-hl" onClick={() => setHlOpen(!hlOpen)}>
                    {hlOpen ? 'Hide' : 'Show'}
                    <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" className={hlOpen ? 'up' : ''}><path d="M6 9l6 6 6-6" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" /></svg>
                  </button>
                </div>
                {hlOpen && real && <div id="ps-hl"><OfficialVideo /><HighlightPlayer items={data.highlights} compact /></div>}
                {hlOpen && !real && <div id="ps-hl">
                {replay && <Replay key={replay.id} h={replay} className="ps-replay" bowlerTeam={match ? (replay.battingTeam === match.teamA ? match.teamB : match.teamA) : ''} />}
                <ul className="mini-hl">
                  {data.highlights.map((h) => (
                    <li key={h.id}>
                      <button className={`mini-hl-btn hl-${h.type} ${replay?.id === h.id ? 'on' : ''}`} onClick={() => setReplay(h)} aria-pressed={replay?.id === h.id}>
                        <span className={`hl-dot hl-${h.type}`} aria-hidden="true" />
                        <span className="mini-t">{h.title}</span>
                        <span className="mini-m">{real ? '' : `G${h.cycle} · `}{h.overBall} ov · {h.scoreAfter}</span>
                      </button>
                    </li>
                  ))}
                </ul>
                </div>}
              </>
            )}
            </div>
            )}
          </>
        )}
      </div>
    </dialog>
  );
}
