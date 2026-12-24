import { useState } from 'react';
import type { Highlight } from '../types';

/**
 * Animated replay of one delivery, drawn from the ball's data (there is no video: the match is
 * simulated). Top-down field, bowler's end at the top; angles are clockwise from straight,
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

/** The flight path and labels for one highlight. */
function Flight({ h }: { h: Highlight }) {
  const still = reduced();
  const dur = still ? 0.001 : h.type === 'six' ? 1.4 : 1.1;
  const color = h.type === 'six' ? '#7c3aed' : h.type === 'four' ? '#f59e0b' : h.type === 'wicket' ? '#e11d48' : '#0891b2';

  if (h.type === 'wicket' && h.wicketType !== 'caught') {
    const toPad = h.wicketType === 'lbw';
    const runOut = h.wicketType === 'run out';
    const from = runOut ? at(300, 0.7) : BOWL;
    const to = toPad ? { x: 1, y: BAT.y - 4 } : BAT;
    const d = `M${from.x} ${from.y} L${to.x} ${to.y}`;
    return (
      <>
        <Stumps x={BAT.x} y={BAT.y + 6} hit={!toPad} dur={dur} />
        <circle cx={BAT.x + 4} cy={BAT.y} r="3.2" fill="#0f172a" stroke="#fff" strokeWidth="1" />
        <path d={d} pathLength={1} stroke={color} strokeWidth="1.6" fill="none" strokeDasharray="1" strokeDashoffset={still ? 0 : 1}>
          {!still && <animate attributeName="stroke-dashoffset" from="1" to="0" dur={`${dur}s`} fill="freeze" />}
        </path>
        <circle r="3" fill="#dc2626" stroke="#fff" strokeWidth=".8" cx={still ? to.x : undefined} cy={still ? to.y : undefined}>
          {!still && <animateMotion dur={`${dur}s`} fill="freeze" path={d} />}
        </circle>
        <text y="-60" textAnchor="middle" fontSize="16" fontWeight="900" fill="#fff" stroke={color} strokeWidth=".6" opacity={still ? 1 : 0}>
          {toPad ? 'LBW' : runOut ? 'RUN OUT' : 'BOWLED'}
          {!still && <animate attributeName="opacity" from="0" to="1" begin={`${dur}s`} dur=".2s" fill="freeze" />}
        </text>
      </>
    );
  }

  if (!h.shot) return <Stumps x={BAT.x} y={BAT.y + 6} dur={dur} />;
  const end = at(h.shot.angle, h.shot.distance);
  const lofted = h.type === 'six' || h.wicketType === 'caught';
  const mid = { x: (BAT.x + end.x) / 2, y: (BAT.y + end.y) / 2 };
  const ctrl = lofted ? { x: mid.x * 0.8, y: mid.y - 38 } : mid;
  const air = `M${BAT.x} ${BAT.y} Q${ctrl.x} ${ctrl.y} ${end.x} ${end.y}`;
  const ground = `M${BAT.x} ${BAT.y} L${end.x} ${end.y}`;
  const label = h.wicketType === 'caught' ? 'CAUGHT' : h.type === 'six' ? 'SIX' : h.type === 'four' ? 'FOUR' : h.runsBat ? `${h.runsBat}` : '';

  return (
    <>
      <Stumps x={BAT.x} y={BAT.y + 6} dur={dur} />
      <circle cx={BAT.x + 4} cy={BAT.y} r="3.2" fill="#0f172a" stroke="#fff" strokeWidth="1" />
      {lofted && <path d={ground} stroke="rgba(0,0,0,.18)" strokeWidth="2" fill="none" strokeDasharray="2 3" />}
      <path d={lofted ? air : ground} pathLength={1} stroke={color} strokeWidth="2" fill="none" strokeLinecap="round" strokeDasharray="1" strokeDashoffset={still ? 0 : 1}>
        {!still && <animate attributeName="stroke-dashoffset" from="1" to="0" dur={`${dur}s`} fill="freeze" />}
      </path>
      {h.wicketType === 'caught' && (
        <g transform={`translate(${end.x} ${end.y})`}>
          <circle r="5" fill="#0f172a" stroke="#fff" strokeWidth="1.2" />
          <circle r="9" fill="none" stroke={color} strokeWidth="1.5" opacity={still ? 1 : 0}>
            {!still && <animate attributeName="opacity" from="0" to="1" begin={`${dur}s`} dur=".2s" fill="freeze" />}
          </circle>
        </g>
      )}
      <circle r={lofted ? 3.4 : 3} fill="#dc2626" stroke="#fff" strokeWidth=".8" cx={still ? end.x : undefined} cy={still ? end.y : undefined}>
        {!still && <animateMotion dur={`${dur}s`} fill="freeze" path={lofted ? air : ground} />}
        {!still && lofted && <animate attributeName="r" values="3;6;3.4" dur={`${dur}s`} fill="freeze" />}
      </circle>
      {label && (
        <text x="0" y={end.y < 0 ? 66 : -58} textAnchor="middle" fontSize="16" fontWeight="900" fill="#fff" stroke={color} strokeWidth=".6" opacity={still ? 1 : 0}>
          {label}
          {!still && <animate attributeName="opacity" from="0" to="1" begin={`${dur}s`} dur=".2s" fill="freeze" />}
        </text>
      )}
    </>
  );
}

const describe = (h: Highlight) =>
  `Replay: ${h.title}${h.shot ? `, towards ${h.shot.zone}` : ''}`;

/** A replay with a "play again" control. Remounting restarts the SVG animation. */
export function Replay({ h, className = '' }: { h: Highlight; className?: string }) {
  const [n, setN] = useState(0);
  return (
    <div className={`replay ${className}`}>
      <Field key={n} label={describe(h)}>
        <Flight h={h} />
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
