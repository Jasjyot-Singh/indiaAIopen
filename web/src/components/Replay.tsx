import { useId, useState } from 'react';
import type { Highlight } from '../types';
import { PHOTOS } from '../photos';
import { teamColor } from './Art';

/**
 * Animated replay of one delivery, drawn from the ball's data (there is no video). The real
 * recorded data has no shot direction, so that comes from the commentary or a stable hash. Top-down field, bowler's end at the top; angles are clockwise from straight,
 * seen from behind a right-handed batter (off side on the right).
 */

const R = 100; // boundary radius in SVG units
const BAT = { x: 0, y: 16 }; // striker's end
const BOWL = { x: 0, y: -16 };
const reduced = () => typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

const at = (angle: number, distance: number) => {
  const d = Math.min(distance, 1.06) * R;
  const a = (angle * Math.PI) / 180;
  return { x: Math.sin(a) * d, y: -Math.cos(a) * d };
};

export function Field({ children, label, className = '' }: { children?: React.ReactNode; label: string; className?: string }) {
  return (
    <svg viewBox="-110 -110 220 220" className={`field ${className}`} role="img" aria-label={label}>
      <defs>
        <radialGradient id="turf" cx=".5" cy=".5" r=".5">
          <stop offset="0" stopColor="#4ade80" />
          <stop offset="1" stopColor="#16a34a" />
        </radialGradient>
        <pattern id="mow" width="24" height="24" patternUnits="userSpaceOnUse">
          <rect width="12" height="24" fill="rgba(255,255,255,.07)" />
        </pattern>
      </defs>
      <circle r="108" fill="#bbf7d0" />
      <circle r={R} fill="url(#turf)" />
      <circle r={R} fill="url(#mow)" />
      <circle r={R} fill="none" stroke="#fff" strokeWidth="2" />
      <circle r="48" fill="none" stroke="rgba(255,255,255,.6)" strokeWidth="1.2" strokeDasharray="4 4" />
      <rect x="-6" y="-24" width="12" height="48" rx="2" fill="#e7d3a1" />
      <path d="M-5 -16h10M-5 16h10" stroke="#fff" strokeWidth="1" />
      <text x="-94" y="4" fontSize="9" fill="rgba(255,255,255,.85)" fontWeight="700">LEG</text>
      <text x="76" y="4" fontSize="9" fill="rgba(255,255,255,.85)" fontWeight="700">OFF</text>
      {children}
    </svg>
  );
}

function Stumps({ x, y, hit, dur }: { x: number; y: number; hit?: boolean; dur: number }) {
  return (
    <g transform={`translate(${x} ${y})`}>
      <path d="M-3 0v-6M0 0v-6M3 0v-6" stroke="#fff" strokeWidth="1.4" strokeLinecap="round" />
      {hit && (
        <g fill="#fbbf24">
          <rect x="-4" y="-8" width="3.5" height="1.4">
            <animateTransform attributeName="transform" type="translate" values="0 0;-7 -9" begin={`${dur}s`} dur=".35s" fill="freeze" />
          </rect>
          <rect x=".5" y="-8" width="3.5" height="1.4">
            <animateTransform attributeName="transform" type="translate" values="0 0;8 -8" begin={`${dur}s`} dur=".35s" fill="freeze" />
          </rect>
        </g>
      )}
    </g>
  );
}

/**
 * A player marker on the field: their real photo in a ring of team colour when we have one
 * (Wikimedia Commons, credited in the profile), otherwise a plain dot.
 */
function Marker({ name, team, x, y, r = 8, children }: { name: string; team: string; x: number; y: number; r?: number; children?: React.ReactNode }) {
  const id = useId().replace(/:/g, '');
  const photo = PHOTOS[name];
  const c = teamColor(team).main;
  return (
    <g transform={`translate(${x} ${y})`}>
      {children}
      {photo ? (
        <>
          <clipPath id={`m${id}`}><circle r={r} /></clipPath>
          <circle r={r + 1.6} fill={c} />
          <image href={photo.src} x={-r} y={-r} width={r * 2} height={r * 2} clipPath={`url(#m${id})`} preserveAspectRatio="xMidYMid slice" />
        </>
      ) : (
        <circle r={r * 0.45} fill="#0f172a" stroke={c} strokeWidth="1.4" />
      )}
    </g>
  );
}

const UP = 0.5; // seconds of run-up and delivery before the shot

/** Bowler running in and the ball travelling down the pitch, before the stroke. */
function Delivery({ h, still, bowlerTeam }: { h: Highlight; still: boolean; bowlerTeam: string }) {
  const startY = BOWL.y - 22;
  return (
    <>
      <Marker name={h.bowler} team={bowlerTeam} x={BOWL.x - 6} y={still ? BOWL.y - 4 : startY} r={9}>
        {!still && <animateTransform attributeName="transform" type="translate" additive="sum" values={`0 0;0 ${BOWL.y - 4 - startY}`} dur={`${UP * 0.6}s`} fill="freeze" />}
      </Marker>
      {!still && (
        <circle r="2.6" fill="#dc2626" stroke="#fff" strokeWidth=".7" opacity="0">
          <set attributeName="opacity" to="1" begin={`${UP * 0.55}s`} />
          <animateMotion path={`M${BOWL.x} ${BOWL.y} L${BAT.x + 1} ${BAT.y - 2}`} begin={`${UP * 0.55}s`} dur={`${UP * 0.45}s`} fill="freeze" />
          <set attributeName="opacity" to="0" begin={`${UP}s`} />
        </circle>
      )}
    </>
  );
}

const WICKET_LABEL: Record<string, string> = {
  bowled: 'BOWLED', lbw: 'LBW', 'run out': 'RUN OUT', stumped: 'STUMPED', 'hit wicket': 'HIT WICKET', 'caught and bowled': 'C & B',
};

/** The flight path and labels for one highlight. */
function Flight({ h, bowlerTeam }: { h: Highlight; bowlerTeam: string }) {
  const still = reduced();
  const dur = still ? 0.001 : h.type === 'six' ? 1.4 : 1.1;
  const t0 = still ? 0 : UP;
  const color = h.type === 'six' ? '#7c3aed' : h.type === 'four' ? '#f59e0b' : h.type === 'wicket' ? '#e11d48' : '#0891b2';
  const batter = <Marker name={h.batter} team={h.battingTeam} x={BAT.x + 9} y={BAT.y + 3} r={11} />;

  if (h.type === 'wicket' && h.wicketType !== 'caught' && !(h.wicketType === 'caught and bowled' && h.shot)) {
    const wt = h.wicketType ?? 'bowled';
    const toPad = wt === 'lbw';
    const runOut = wt === 'run out';
    const stumped = wt === 'stumped';
    const from = runOut ? at(300, 0.7) : stumped ? { x: 0, y: BAT.y + 14 } : BOWL;
    const to = toPad ? { x: 1, y: BAT.y - 4 } : stumped || runOut ? { x: BAT.x, y: BAT.y + 6 } : BAT;
    const d = `M${from.x} ${from.y} L${to.x} ${to.y}`;
    return (
      <>
        <Stumps x={BAT.x} y={BAT.y + 6} hit={!toPad} dur={dur} />
        <Marker name={h.bowler} team={bowlerTeam} x={BOWL.x - 6} y={BOWL.y - 4} r={9} />
        {batter}
        <path d={d} pathLength={1} stroke={color} strokeWidth="1.6" fill="none" strokeDasharray="1" strokeDashoffset={still ? 0 : 1}>
          {!still && <animate attributeName="stroke-dashoffset" from="1" to="0" dur={`${dur}s`} fill="freeze" />}
        </path>
        <circle r="3" fill="#dc2626" stroke="#fff" strokeWidth=".8" cx={still ? to.x : undefined} cy={still ? to.y : undefined}>
          {!still && <animateMotion dur={`${dur}s`} fill="freeze" path={d} />}
        </circle>
        <text y="-60" textAnchor="middle" fontSize="16" fontWeight="900" fill="#fff" stroke={color} strokeWidth=".6" opacity={still ? 1 : 0}>
          {WICKET_LABEL[wt] ?? 'OUT'}
          {!still && <animate attributeName="opacity" from="0" to="1" begin={`${dur}s`} dur=".2s" fill="freeze" />}
        </text>
      </>
    );
  }

  if (!h.shot) return (<><Stumps x={BAT.x} y={BAT.y + 6} dur={dur} /><Marker name={h.bowler} team={bowlerTeam} x={BOWL.x - 6} y={BOWL.y - 4} r={9} />{batter}</>);
  const cAndB = h.wicketType === 'caught and bowled';
  const end = cAndB ? { x: BOWL.x + 3, y: BOWL.y - 2 } : at(h.shot.angle, h.shot.distance);
  const caught = h.wicketType === 'caught' || cAndB;
  const lofted = h.type === 'six' || caught;
  const mid = { x: (BAT.x + end.x) / 2, y: (BAT.y + end.y) / 2 };
  const ctrl = lofted ? { x: mid.x * 0.8, y: mid.y - 38 } : mid;
  const air = `M${BAT.x} ${BAT.y} Q${ctrl.x} ${ctrl.y} ${end.x} ${end.y}`;
  const ground = `M${BAT.x} ${BAT.y} L${end.x} ${end.y}`;
  const label = cAndB ? 'C & B' : h.wicketType === 'caught' ? 'CAUGHT' : h.type === 'six' ? 'SIX' : h.type === 'four' ? 'FOUR' : h.runsBat ? `${h.runsBat}` : '';

  return (
    <>
      <Stumps x={BAT.x} y={BAT.y + 6} dur={dur} />
      <Delivery h={h} still={still} bowlerTeam={bowlerTeam} />
      {batter}
      {lofted && <path d={ground} stroke="rgba(0,0,0,.18)" strokeWidth="2" fill="none" strokeDasharray="2 3" />}
      <path d={lofted ? air : ground} pathLength={1} stroke={color} strokeWidth="2" fill="none" strokeLinecap="round" strokeDasharray="1" strokeDashoffset={still ? 0 : 1}>
        {!still && <animate attributeName="stroke-dashoffset" from="1" to="0" begin={`${t0}s`} dur={`${dur}s`} fill="freeze" />}
      </path>
      {caught && (
        <g transform={`translate(${end.x} ${end.y})`}>
          {!cAndB && <circle r="5" fill="#0f172a" stroke="#fff" strokeWidth="1.2" />}
          <circle r="9" fill="none" stroke={color} strokeWidth="1.5" opacity={still ? 1 : 0}>
            {!still && <animate attributeName="opacity" from="0" to="1" begin={`${t0 + dur}s`} dur=".2s" fill="freeze" />}
          </circle>
        </g>
      )}
      <circle r={lofted ? 3.4 : 3} fill="#dc2626" stroke="#fff" strokeWidth=".8" cx={still ? end.x : undefined} cy={still ? end.y : undefined} opacity={still ? 1 : 0}>
        {!still && <set attributeName="opacity" to="1" begin={`${t0}s`} />}
        {!still && <animateMotion begin={`${t0}s`} dur={`${dur}s`} fill="freeze" path={lofted ? air : ground} />}
        {!still && lofted && <animate attributeName="r" values="3;6;3.4" begin={`${t0}s`} dur={`${dur}s`} fill="freeze" />}
      </circle>
      {label && (
        <text x="0" y={end.y < 0 ? 66 : -58} textAnchor="middle" fontSize="16" fontWeight="900" fill="#fff" stroke={color} strokeWidth=".6" opacity={still ? 1 : 0}>
          {label}
          {!still && <animate attributeName="opacity" from="0" to="1" begin={`${t0 + dur}s`} dur=".2s" fill="freeze" />}
        </text>
      )}
    </>
  );
}

const describe = (h: Highlight) =>
  `Replay: ${h.bowler} to ${h.batter}. ${h.title}${h.shot ? `, towards ${h.shot.zone}` : ''}`;

/** Batter-vs-bowler strip above the field, with real photos where available. */
function Matchup({ h, bowlerTeam }: { h: Highlight; bowlerTeam: string }) {
  const face = (name: string, team: string) => {
    const p = PHOTOS[name];
    return p
      ? <img src={p.src} alt="" width={26} height={26} className="mu-photo" style={{ borderColor: teamColor(team).main }} loading="lazy" />
      : <span className="mu-photo mu-initials" style={{ background: teamColor(team).main }}>{name.split(' ').map((w) => w[0]).slice(0, 2).join('')}</span>;
  };
  return (
    <div className="matchup" aria-hidden="true">
      <span className="mu-side">{face(h.batter, h.battingTeam)}<span className="mu-name">{h.batter}</span></span>
      <span className="mu-vs">vs</span>
      <span className="mu-side right"><span className="mu-name">{h.bowler}</span>{face(h.bowler, bowlerTeam)}</span>
    </div>
  );
}

/** A replay with a "play again" control. Remounting restarts the SVG animation. */
export function Replay({ h, className = '', bowlerTeam = '' }: { h: Highlight; className?: string; bowlerTeam?: string }) {
  const [n, setN] = useState(0);
  return (
    <div className={`replay ${className}`}>
      <Matchup h={h} bowlerTeam={bowlerTeam} />
      <Field key={n} label={describe(h)}>
        <Flight h={h} bowlerTeam={bowlerTeam} />
      </Field>
      <button className="replay-btn" onClick={() => setN((x) => x + 1)} aria-label={`Play the replay again: ${h.title}`}>
        <svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><path d="M8 5v14l11-7Z" fill="currentColor" /></svg>
        Replay
      </button>
    </div>
  );
}

/** Wagon wheel: every scoring shot as a line from the batter. */
export function WagonWheel({ shots, name }: { shots: Array<{ angle: number; distance: number; runs: number }>; name: string }) {
  const color = (r: number) => (r >= 6 ? '#7c3aed' : r === 4 ? '#f59e0b' : '#0e7490');
  const by = (f: (r: number) => boolean) => shots.filter((s) => f(s.runs)).length;
  return (
    <figure className="wagon">
      <Field label={`Wagon wheel for ${name}: ${shots.length} scoring shots`}>
        {shots.map((s, i) => {
          const e = at(s.angle, s.distance);
          return <path key={i} d={`M${BAT.x} ${BAT.y} L${e.x} ${e.y}`} stroke={color(s.runs)} strokeWidth={s.runs >= 4 ? 1.6 : 1} opacity=".85" />;
        })}
      </Field>
      <figcaption className="legend">
        <span><i style={{ background: '#0e7490' }} />1–3 ({by((r) => r < 4)})</span>
        <span><i style={{ background: '#f59e0b' }} />Fours ({by((r) => r === 4)})</span>
        <span><i style={{ background: '#7c3aed' }} />Sixes ({by((r) => r >= 6)})</span>
      </figcaption>
    </figure>
  );
}
