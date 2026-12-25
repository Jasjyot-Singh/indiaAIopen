import { useEffect, useMemo, useState } from 'react';
import { api } from '../api';
import type { LiveStore } from '../live';
import { useLive } from '../live';
import { computeScore, formatOvers, toBallLike } from '../score';
import type { Ball, Highlight } from '../types';
import { openPlayer, short } from '../ui';
import { competition, fmtDate, useHistory, type HInnings, type HMatch } from '../history';
import { PlayerAvatar, TeamCrest, teamColor } from './Art';
import { Manhattan, RankBars, ScoringMix, Split, Worm, type MixCounts } from './Charts';

/* ------------------------------------------------------------------ shared bits */

const Tile = ({ label, value, sub }: { label: string; value: React.ReactNode; sub?: string }) => (
  <div className="tile"><span className="tile-v">{value}</span><span className="tile-l">{label}</span>{sub && <span className="tile-s">{sub}</span>}</div>
);

function Section({ title, meta, children }: { title: string; meta?: string; children: React.ReactNode }) {
  return (
    <section className="card st-card">
      <header className="st-head"><h3>{title}</h3>{meta && <span className="panel-count">{meta}</span>}</header>
      {children}
    </section>
  );
}

/* ------------------------------------------------------------------ A. this match */

interface InnStats {
  n: number; team: string; card: ReturnType<typeof computeScore>; overRuns: number[]; overWkts: number[];
  phases: [number, number, number]; mix: MixCounts; partnerships: Array<{ runs: number; balls: number; batters: string[]; live: boolean }>;
  fours: number; sixes: number; dots: number; legal: number; complete: boolean;
}

function innStats(balls: Ball[]): InnStats {
  const card = computeScore(balls.map(toBallLike));
  const overRuns: number[] = [];
  const overWkts: number[] = [];
  const mix: MixCounts = { dots: 0, ones: 0, twos: 0, threes: 0, fours: 0, sixes: 0, extras: 0 };
  const parts: InnStats['partnerships'] = [];
  let cur = { runs: 0, balls: 0, batters: [] as string[], live: true };
  let fours = 0, sixes = 0, dots = 0, legal = 0;
  for (const b of balls) {
    const o = b.over - 1;
    overRuns[o] = (overRuns[o] ?? 0) + b.runs;
    overWkts[o] = (overWkts[o] ?? 0) + (b.wicket ? 1 : 0);
    if (b.extrasType) mix.extras += 1;
    else if (b.runsBat === 0) mix.dots += 1;
    else if (b.runsBat === 1) mix.ones += 1;
    else if (b.runsBat === 2) mix.twos += 1;
    else if (b.runsBat === 3) mix.threes += 1;
    else if (b.runsBat === 4) mix.fours += 1;
    else if (b.runsBat >= 6) mix.sixes += 1;
    if (b.runsBat === 4) fours += 1;
    if (b.runsBat >= 6) sixes += 1;
    if (b.isLegal) { legal += 1; if (b.runs === 0) dots += 1; }
    if (!cur.batters.length) cur.batters = [b.batter, b.nonStriker];
    cur.runs += b.runs;
    if (b.isLegal) cur.balls += 1;
    if (b.wicket) { parts.push({ ...cur, live: false }); cur = { runs: 0, balls: 0, batters: [], live: true }; }
  }
  for (let i = 0; i < overRuns.length; i++) { overRuns[i] ??= 0; overWkts[i] ??= 0; }
  if (cur.batters.length) parts.push(cur);
  const sum = (a: number, b: number) => overRuns.slice(a, b).reduce((x, y) => x + y, 0);
  const last = balls.at(-1)!;
  return { n: last.innings, team: last.battingTeam, card, overRuns, overWkts, phases: [sum(0, 6), sum(6, 15), sum(15, 20)], mix, partnerships: parts, fours, sixes, dots, legal, complete: last.score.inningsComplete };
}

export function MatchStats({ store }: { store: LiveStore }) {
  const balls = useLive(store, (s) => s.balls);
  const match = useLive(store, (s) => s.match);
  const cycle = balls.at(-1)?.cycle;
  const inns = useMemo(() => {
    if (cycle === undefined) return [];
    return [1, 2].map((n) => balls.filter((b) => b.cycle === cycle && b.innings === n)).filter((x) => x.length).map(innStats);
  }, [balls, cycle]);
  const [partInn, setPartInn] = useState<number | null>(null);

  if (!inns.length) return <div className="empty" role="status">Match stats appear after the first ball.</div>;
  const overs = match?.oversPerInnings ?? 20;
  const latest = balls.at(-1)!;
  const cur = inns.at(-1)!;
  const projected = cur.n === 1 && cur.legal ? Math.round((cur.card.runs / cur.legal) * overs * 6) : null;
  const series = inns.map((i) => ({ team: i.team, values: i.overRuns, wickets: i.overWkts }));
  const partView = inns.find((i) => i.n === partInn) ?? cur;
  const allBat = inns.flatMap((i) => i.card.batters.map((b) => ({ ...b, team: i.team }))).sort((a, b) => b.runs - a.runs || a.balls - b.balls).slice(0, 3);
  const allBowl = inns.flatMap((i) => i.card.bowlers.map((b) => ({ ...b, team: inns.find((x) => x.team !== i.team)?.team ?? (match ? (i.team === match.teamA ? match.teamB : match.teamA) : '') })))
    .sort((a, b) => b.wickets - a.wickets || a.runs - b.runs).slice(0, 3);
  const maxPart = Math.max(1, ...partView.partnerships.map((p) => p.runs));

  return (
    <div className="st-stack">
      <Section title="Match at a glance" meta={`${short(cur.team)} ${cur.card.runs}/${cur.card.wickets} · ${cur.card.overs} ov`}>
        <div className="tiles four">
          <Tile label="Run rate" value={latest.score.runRate.toFixed(2)} />
          {cur.n === 2 && latest.score.requiredRunRate !== null ? <Tile label="Required" value={latest.score.requiredRunRate.toFixed(2)} sub={latest.score.target ? `target ${latest.score.target}` : undefined} />
            : <Tile label="Projected" value={projected ?? '–'} sub="at this rate" />}
          <Tile label="4s / 6s" value={`${inns.reduce((n, i) => n + i.fours, 0)} / ${inns.reduce((n, i) => n + i.sixes, 0)}`} sub="both sides" />
          <Tile label="Dot balls" value={`${Math.round((cur.dots / Math.max(1, cur.legal)) * 100)}%`} sub={`${cur.dots} in this innings`} />
        </div>
      </Section>

      <Section title="Worm" meta="runs by over">
        <Worm series={series} overs={overs} label="Cumulative runs by over" />
      </Section>

      <Section title="Manhattan" meta="runs per over">
        <Manhattan series={series} overs={overs} label="Runs in each over" />
      </Section>

      <Section title="Phases" meta="powerplay · middle · death">
        {(['Powerplay (1–6)', 'Middle (7–15)', 'Death (16–20)'] as const).map((label, p) => (
          inns.length === 2
            ? <Split key={label} label={label} a={{ team: inns[0].team, value: inns[0].phases[p] }} b={{ team: inns[1].team, value: inns[1].phases[p] }} />
            : <Split key={label} label={label} a={{ team: inns[0].team, value: inns[0].phases[p] }} b={{ team: '—', value: 0 }} />
        ))}
      </Section>

      <Section title="Scoring mix" meta="every delivery">
        {inns.map((i) => <ScoringMix key={i.n} team={i.team} counts={i.mix} />)}
      </Section>

      <Section title="Partnerships" meta={`${partView.team}`}>
        {inns.length > 1 && (
          <div className="mini-seg" role="group" aria-label="Innings">
            {inns.map((i) => <button key={i.n} aria-pressed={i.n === partView.n} onClick={() => setPartInn(i.n)}>{short(i.team)}</button>)}
          </div>
        )}
        <ol className="parts">
          {partView.partnerships.map((p, k) => (
            <li key={k} className={p.live && !partView.complete ? 'live' : ''}>
              <span className="pt-names">{p.batters.join(' & ')}</span>
              <span className="pt-track"><span className="pt-fill grow-x" style={{ width: `${(p.runs / maxPart) * 100}%`, background: teamColor(partView.team).main }} /></span>
              <span className="pt-val">{p.runs} <small>({p.balls})</small></span>
            </li>
          ))}
        </ol>
      </Section>

      <Section title="Top performers" meta="this match">
        <div className="perf-grid">
          <div>
            <span className="eyebrow">Batting</span>
            {allBat.map((b) => (
              <button key={b.name} className="perf-row" onClick={() => openPlayer(b.name)}>
                <PlayerAvatar name={b.name} team={b.team} size={36} />
                <span className="perf-name">{b.name}<small>{b.balls} balls · {b.fours}×4 {b.sixes}×6</small></span>
                <span className="perf-val">{b.runs}{b.out ? '' : '*'}</span>
              </button>
            ))}
          </div>
          <div>
            <span className="eyebrow">Bowling</span>
            {allBowl.map((b) => (
              <button key={b.name} className="perf-row" onClick={() => openPlayer(b.name)}>
                <PlayerAvatar name={b.name} team={b.team} size={36} />
                <span className="perf-name">{b.name}<small>{b.overs} ov · econ {b.economy.toFixed(2)}</small></span>
                <span className="perf-val">{b.wickets}/{b.runs}</span>
              </button>
            ))}
          </div>
        </div>
      </Section>
    </div>
  );
}

/* ------------------------------------------------------------------ B. head-to-head */

const hSeries = (m: HMatch) => m.innings.map((i) => ({ team: i.team, values: i.overRuns, wickets: i.overWickets }));
const line = (i: HInnings) => `${i.runs}/${i.wickets} (${i.overs})`;

function MatchDetail({ m }: { m: HMatch }) {
  return (
    <div className="h2h-detail">
      <Worm series={hSeries(m)} label={`Worm, ${m.result}`} />
      <Manhattan series={hSeries(m)} label={`Manhattan, ${m.result}`} />
      <div className="perf-grid">
        {m.innings.map((i) => (
          <div key={i.team}>
            <span className="eyebrow">{i.team} {line(i)}</span>
            {i.topBatters.slice(0, 2).map((b) => <p key={b.name} className="h2h-perf"><strong>{b.name}</strong> {b.runs}{b.out ? '' : '*'} ({b.balls})</p>)}
            {m.innings.find((x) => x.team !== i.team)?.topBowlers.slice(0, 1).map((b) => <p key={b.name} className="h2h-perf muted">{b.name} {b.wickets}/{b.runs} ({b.overs})</p>)}
          </div>
        ))}
      </div>
      <p className="muted small">{m.toss}. {m.venue}{m.city ? `, ${m.city}` : ''}. Fall of wickets: {m.innings.map((i) => `${short(i.team)} ${i.fow.map((f) => `${f.runs}-${f.wicket}`).join(', ') || 'none'}`).join(' · ')}</p>
    </div>
  );
}

export function HeadToHead() {
  const { data, error } = useHistory();
  const [open, setOpen] = useState<string | null>(null);
  if (error) return <p className="note error" role="alert">{error}</p>;
  if (!data) return <div aria-busy="true"><div className="skeleton skeleton-title" /><div className="skeleton skeleton-line" /></div>;
  const ms = data.matches;
  const wins = (t: string) => ms.filter((m) => m.winner === t && m.margin !== 'tie').length;
  const ties = ms.filter((m) => m.margin === 'tie').length;
  const allInn = ms.flatMap((m) => m.innings.map((i) => ({ ...i, m })));
  const hi = allInn.reduce((a, b) => (b.runs > a.runs ? b : a));
  const lo = allInn.filter((i) => i.wickets === 10 || i.balls >= 120).reduce((a, b) => (b.runs < a.runs ? b : a));
  const byRuns = ms.filter((m) => m.margin.endsWith('runs')).reduce((a, b) => (parseInt(b.margin) > parseInt(a.margin) ? b : a));
  const byWk = ms.filter((m) => m.margin.endsWith('wickets')).reduce((a, b) => (parseInt(b.margin) > parseInt(a.margin) ? b : a));
  const avg1 = Math.round(ms.reduce((n, m) => n + m.innings[0].runs, 0) / ms.length);
  const comps = ['World Cup', 'Asia Cup', 'Bilateral', 'Asian Games'].map((c) => ({ c, list: ms.filter((m) => competition(m.event) === c) })).filter((x) => x.list.length);
  const top = (key: 'runs' | 'wickets' | 'sixes') => [...data.players]
    .map((p) => ({ name: p.name, team: p.team, value: key === 'runs' ? p.bat.runs : key === 'sixes' ? p.bat.sixes : p.bowl.wickets,
      sub: key === 'runs' ? `${p.bat.innings} inns · HS ${p.bat.highest}` : key === 'sixes' ? `${p.bat.innings} inns` : `${p.bowl.innings} inns · best ${p.bowl.best[0]}/${p.bowl.best[1]}` }))
    .filter((r) => r.value > 0).sort((a, b) => b.value - a.value).slice(0, 5);
  const first = ms[0].date.slice(0, 4);
  const lastY = ms.at(-1)!.date.slice(0, 4);

  return (
    <div className="st-stack">
      <section className="card st-card h2h-hero">
        <span className="eyebrow">India v Pakistan · T20 internationals · {first}–{lastY}</span>
        <div className="h2h-score">
          <div><TeamCrest team="India" code="IND" size={46} /><strong>{wins('India')}</strong><span>India wins</span></div>
          <div className="h2h-mid"><span className="h2h-n">{ms.length}</span><span>matches</span>{ties > 0 && <small>{ties} tied · bowl-out</small>}</div>
          <div><TeamCrest team="Pakistan" code="PAK" size={46} /><strong>{wins('Pakistan')}</strong><span>Pakistan wins</span></div>
        </div>
        <Split label="wins" a={{ team: 'India', value: wins('India') }} b={{ team: 'Pakistan', value: wins('Pakistan') }} />
        <ol className="form-guide" aria-label="Every result, oldest first">
          {ms.map((m) => (
            <li key={m.id} title={`${fmtDate(m.date)}: ${m.result}`} className={m.margin === 'tie' ? 'tie' : m.winner === 'India' ? 'ind' : 'pak'}>
              {m.margin === 'tie' ? 'T' : m.winner === 'India' ? 'I' : 'P'}
            </li>
          ))}
        </ol>
        <p className="muted small">Form guide, oldest to newest. Data: Cricsheet ball-by-ball (ODC-By).</p>
      </section>

      <Section title="Records" meta="from all meetings">
        <div className="tiles four">
          <Tile label="Highest total" value={hi.runs} sub={`${hi.team}, ${hi.m.date.slice(0, 4)}`} />
          <Tile label="Lowest all out" value={lo.runs} sub={`${lo.team}, ${lo.m.date.slice(0, 4)}`} />
          <Tile label="Biggest win (runs)" value={byRuns.margin} sub={`${byRuns.winner}, ${byRuns.date.slice(0, 4)}`} />
          <Tile label="Biggest win (wkts)" value={byWk.margin} sub={`${byWk.winner}, ${byWk.date.slice(0, 4)}`} />
        </div>
        <p className="muted small h2h-note">Average first-innings score: <strong>{avg1}</strong></p>
      </Section>

      <Section title="Most runs" meta="in this fixture"><RankBars rows={top('runs')} unit="runs" /></Section>
      <Section title="Most wickets" meta="in this fixture"><RankBars rows={top('wickets')} unit="wkts" /></Section>
      <Section title="Most sixes" meta="in this fixture"><RankBars rows={top('sixes')} unit="6s" /></Section>

      <Section title="By competition">
        {comps.map(({ c, list }) => (
          <Split key={c} label={`${c} · ${list.length}`} a={{ team: 'India', value: list.filter((m) => m.winner === 'India' && m.margin !== 'tie').length }} b={{ team: 'Pakistan', value: list.filter((m) => m.winner === 'Pakistan' && m.margin !== 'tie').length }} />
        ))}
      </Section>

      <Section title="Every meeting" meta={`${ms.length} matches`}>
        <ol className="h2h-list">
          {[...ms].reverse().map((m) => (
            <li key={m.id} className={open === m.id ? 'open' : ''}>
              <button className="h2h-row" aria-expanded={open === m.id} onClick={() => setOpen(open === m.id ? null : m.id)}>
                <span className={`h2h-badge ${m.margin === 'tie' ? 'tie' : m.winner === 'India' ? 'ind' : 'pak'}`}>{m.date.slice(0, 4)}</span>
                <span className="h2h-main">
                  <strong>{m.result}</strong>
                  <small>{m.innings.map((i) => `${short(i.team)} ${line(i)}`).join(' · ')}</small>
                  <small className="muted">{m.event}{m.stage ? ` · ${m.stage}` : ''} · {fmtDate(m.date)}</small>
                </span>
              </button>
              {open === m.id && <MatchDetail m={m} />}
            </li>
          ))}
        </ol>
      </Section>
    </div>
  );
}

/* ------------------------------------------------------------------ C. timeline */

interface Post {
  key: string; date: string; when: string; author: string; sub: string; headline: string; body?: string;
  chips?: string[]; media?: React.ReactNode; tag: string; detail?: HMatch; live?: boolean;
}

function Spark({ m }: { m: HMatch }) {
  const cum = m.innings.map((i) => i.overRuns.reduce<number[]>((a, v) => [...a, (a.at(-1) ?? 0) + v], []));
  const max = Math.max(...cum.flat(), 1);
  return (
    <svg viewBox="0 0 200 54" className="spark" aria-hidden="true">
      {m.innings.map((inn, k) => (
        <polyline key={k} points={[[0, 52], ...cum[k].map((v, o) => [((o + 1) / 20) * 196, 52 - (v / max) * 48])].map((p) => p.join(',')).join(' ')}
          fill="none" stroke={teamColor(inn.team).main} strokeWidth="2" strokeLinejoin="round" pathLength={1} className="draw" style={{ animationDelay: `${k * 0.3}s` }} />
      ))}
    </svg>
  );
}

export function Timeline({ store }: { store: LiveStore }) {
  const { data } = useHistory();
  const match = useLive(store, (s) => s.match);
  const matchId = store.state.matchId;
  const [live, setLive] = useState<Highlight[]>([]);
  const [open, setOpen] = useState<string | null>(null);
  const [limit, setLimit] = useState(8);

  useEffect(() => {
    let alive = true;
    const load = () => api.highlights(matchId, { limit: 30 }).then((r) => alive && setLive(r.highlights.filter((h) => h.type !== 'four')), () => {});
    load();
    const t = window.setInterval(load, 15_000);
    return () => { alive = false; window.clearInterval(t); };
  }, [matchId]);

  const posts = useMemo<Post[]>(() => {
    const out: Post[] = [];
    const other = (t: string) => (match ? (t === match.teamA ? match.teamB : match.teamA) : t);
    const seen = new Set<number>();
    for (const h of [...live].sort((x, y) => y.seq - x.seq).slice(0, 6)) {
      // The side that would post it: the batter's team for runs and batting milestones, the bowling side for wickets.
      const author = h.player === h.batter && h.type !== 'wicket' ? h.battingTeam : other(h.battingTeam);
      out.push({
        key: `l-${h.id}`, date: `9999-${String(h.seq).padStart(9, '0')}${h.type === 'milestone' ? 'b' : 'a'}`, when: `${h.overBall} ov`, author, live: true,
        sub: `${match?.source?.event?.replace(/^ICC Men's /, '').replace(/,.*$/, '') ?? 'Live'} · now replaying`,
        headline: h.title, body: seen.has(h.seq) ? undefined : h.commentary ?? undefined, chips: [h.scoreAfter], tag: h.type === 'winning' ? 'Result' : h.type === 'milestone' ? 'Milestone' : h.type === 'six' ? 'Six' : 'Wicket',
      });
      seen.add(h.seq);
    }
    if (data) {
      const ms = data.matches;
      for (const m of ms) {
        const tie = m.margin === 'tie';
        const w = m.innings.find((i) => i.team === m.winner) ?? m.innings[0];
        const bat = [...m.innings.flatMap((i) => i.topBatters)].sort((a, b) => b.runs - a.runs)[0];
        const bowl = [...m.innings.flatMap((i) => i.topBowlers)].sort((a, b) => b.wickets - a.wickets || a.runs - b.runs)[0];
        out.push({
          key: m.id, date: m.date, when: fmtDate(m.date), author: tie ? 'India' : m.winner ?? 'India',
          sub: `${m.event}${m.stage ? ` · ${m.stage}` : ''} · ${m.city || m.venue}`,
          headline: m.result,
          body: `${m.innings.map((i) => `${i.team} ${line(i)}`).join(', ')}. ${bat ? `${bat.name} top-scored with ${bat.runs}${bat.out ? '' : '*'} (${bat.balls}).` : ''} ${bowl ? `${bowl.name} took ${bowl.wickets}/${bowl.runs}.` : ''}`,
          chips: [`${m.innings.reduce((n, i) => n + i.sixes, 0)} sixes`, `${m.innings.reduce((n, i) => n + i.fours, 0)} fours`, ...(m.playerOfMatch.length ? [`Player of the match: ${m.playerOfMatch.join(', ')}`] : [])],
          media: <Spark m={m} />, tag: competition(m.event), detail: m,
        });
        void w;
      }
      // Fixture milestones derived from the data.
      const firstM = ms[0];
      out.push({ key: 'ms-first', date: firstM.date + 'a', when: fmtDate(firstM.date), author: 'India', sub: 'Fixture milestone', tag: 'Milestone',
        headline: 'The first India v Pakistan T20 international', body: `${firstM.event}, ${firstM.city || firstM.venue}. ${firstM.result}.` });
      const big = ms.filter((m) => m.margin.endsWith('wickets')).reduce((a, b) => (parseInt(b.margin) > parseInt(a.margin) ? b : a));
      out.push({ key: 'ms-big', date: big.date + 'a', when: fmtDate(big.date), author: big.winner ?? 'India', sub: 'Fixture milestone', tag: 'Milestone',
        headline: `Biggest win by wickets in the fixture: ${big.margin}`, body: `${big.result} at ${big.city || big.venue} (${big.event}).` });
      const hiInn = ms.flatMap((m) => m.innings.map((i) => ({ i, m }))).reduce((a, b) => (b.i.runs > a.i.runs ? b : a));
      out.push({ key: 'ms-hi', date: hiInn.m.date + 'a', when: fmtDate(hiInn.m.date), author: hiInn.i.team, sub: 'Fixture milestone', tag: 'Record',
        headline: `Highest total in the fixture: ${hiInn.i.runs}/${hiInn.i.wickets}`, body: `${hiInn.i.team} against ${hiInn.m.innings.find((x) => x.team !== hiInn.i.team)?.team}, ${hiInn.m.event}.` });
    }
    return out.sort((a, b) => (a.date < b.date ? 1 : -1));
  }, [data, live, match]);

  return (
    <div className="tl">
      <p className="muted small tl-intro">The rivalry as a feed: live moments from this replay, then every India v Pakistan T20I since 2007.</p>
      <ol className="tl-list">
        {posts.slice(0, limit).map((p) => (
          <li key={p.key} className={`tl-post ${p.live ? 'live' : ''}`}>
            <span className="tl-dot" style={{ background: teamColor(p.author).main }} aria-hidden="true" />
            <article className="card tl-card">
              <header className="tl-head">
                <TeamCrest team={p.author} code={short(p.author)} size={40} />
                <div className="tl-who">
                  <strong>{p.author}</strong>
                  <span>{p.sub}</span>
                  <span className="tl-when">{p.live && <i className="live-dot inline" aria-hidden="true" />}{p.when}</span>
                </div>
                <span className={`tl-tag tag-${p.tag.toLowerCase().replace(/\s/g, '-')}`}>{p.tag}</span>
              </header>
              <h4>{p.headline}</h4>
              {p.body && <p className="tl-body">{p.body}</p>}
              {p.media && <div className="tl-media">{p.media}</div>}
              {p.chips && <div className="tl-chips">{p.chips.map((c) => <span key={c}>{c}</span>)}</div>}
              {p.detail && (
                <footer className="tl-actions">
                  <button onClick={() => setOpen(open === p.key ? null : p.key)} aria-expanded={open === p.key}>{open === p.key ? 'Hide charts' : 'Charts & scorecard'}</button>
                </footer>
              )}
              {p.detail && open === p.key && <MatchDetail m={p.detail} />}
            </article>
          </li>
        ))}
      </ol>
      {posts.length > limit && <button className="panel-more" onClick={() => setLimit((n) => n + 8)}>Show older posts</button>}
    </div>
  );
}

/* ------------------------------------------------------------------ D. player vs opponent */

export function PlayerVs({ name }: { name: string }) {
  const { data } = useHistory();
  const p = data?.players.find((x) => x.name === name);
  if (!p) return null;
  const opp = p.team === 'India' ? 'Pakistan' : 'India';
  const b = p.bat;
  const w = p.bowl;
  const sr = b.balls ? ((b.runs / b.balls) * 100).toFixed(1) : '–';
  const avg = b.innings - b.notOuts > 0 ? (b.runs / (b.innings - b.notOuts)).toFixed(1) : '–';
  const econ = w.balls ? ((w.runs / w.balls) * 6).toFixed(2) : '–';
  return (
    <section className="ps-vs" aria-label={`Against ${opp} in T20 internationals`}>
      <div className="ps-vs-head">
        <span className="eyebrow">vs {opp} · T20Is since 2007</span>
        <span className="panel-count">{p.matches} match{p.matches > 1 ? 'es' : ''}</span>
      </div>
      <div className="tiles four">
        {b.innings > 0 && <Tile label="Runs" value={b.runs} sub={`${b.innings} inns · HS ${b.highest}`} />}
        {b.innings > 0 && <Tile label="Strike rate" value={sr} sub={`avg ${avg}`} />}
        {b.innings > 0 && <Tile label="4s / 6s" value={`${b.fours} / ${b.sixes}`} sub={`${b.fifties} fifties`} />}
        {w.innings > 0 && <Tile label="Wickets" value={w.wickets} sub={`best ${w.best[0]}/${w.best[1]}`} />}
        {w.innings > 0 && <Tile label="Economy" value={econ} sub={`${formatOvers(w.balls)} ov`} />}
      </div>
    </section>
  );
}
