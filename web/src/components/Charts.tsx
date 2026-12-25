import { useId, useState } from 'react';
import { teamColor } from './Art';

/**
 * Small, dependency-free SVG charts. Two series at most (the two teams), always direct-labelled
 * with the team name so identity never depends on colour. Hover/tap shows a tooltip; the draw-in
 * animation is CSS and is switched off under prefers-reduced-motion.
 */

export interface Series { team: string; values: number[]; wickets?: number[] }

const W = 340;
const H = 190;
const PAD = { l: 30, r: 44, t: 14, b: 26 };
const ticks = (max: number) => {
  const step = max > 160 ? 50 : max > 80 ? 25 : max > 30 ? 10 : 5;
  const out: number[] = [];
  for (let v = 0; v <= max; v += step) out.push(v);
  return out;
};

function Tip({ x, y, children }: { x: number; y: number; children: React.ReactNode }) {
  const left = Math.min(Math.max(x, 70), W - 70);
  return (
    <div className="chart-tip" style={{ left: `${(left / W) * 100}%`, top: `${(y / H) * 100}%` }} role="status">
      {children}
    </div>
  );
}

/** Worm: cumulative runs by over, wickets as dots. */
export function Worm({ series, overs = 20, label }: { series: Series[]; overs?: number; label: string }) {
  const [hover, setHover] = useState<number | null>(null);
  const cum = series.map((s) => s.values.reduce<number[]>((a, v) => [...a, (a.at(-1) ?? 0) + v], []));
  const max = Math.max(20, ...cum.flat());
  const top = Math.ceil(max / 25) * 25;
  const x = (o: number) => PAD.l + (o / overs) * (W - PAD.l - PAD.r);
  const y = (v: number) => H - PAD.b - (v / top) * (H - PAD.t - PAD.b);
  const summary = series.map((s, i) => `${s.team} ${cum[i].at(-1) ?? 0} after ${s.values.length} overs`).join('; ');
  return (
    <figure className="chart">
      <div className="chart-box">
        <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label={`${label}. ${summary}`}>
          {ticks(top).map((t) => (
            <g key={t}>
              <line x1={PAD.l} x2={W - PAD.r} y1={y(t)} y2={y(t)} className="grid" />
              <text x={PAD.l - 6} y={y(t) + 3} className="axis" textAnchor="end">{t}</text>
            </g>
          ))}
          {[0, 5, 10, 15, 20].filter((o) => o <= overs).map((o) => (
            <text key={o} x={x(o)} y={H - 8} className="axis" textAnchor="middle">{o}</text>
          ))}
          {series.map((s, i) => {
            const c = teamColor(s.team).main;
            const pts = [[x(0), y(0)], ...cum[i].map((v, o) => [x(o + 1), y(v)])];
            const end = pts.at(-1)!;
            return (
              <g key={s.team}>
                <polyline points={pts.map((p) => p.join(',')).join(' ')} fill="none" stroke={c} strokeWidth="2.2" strokeLinejoin="round" strokeLinecap="round" pathLength={1} className="draw" style={{ animationDelay: `${i * 0.35}s` }} />
                {(s.wickets ?? []).map((w, o) => w > 0 && (
                  <circle key={o} cx={x(o + 1)} cy={y(cum[i][o])} r={3.6 + Math.min(w - 1, 2)} fill={c} stroke="#fff" strokeWidth="1.6" className="pop" style={{ animationDelay: `${0.6 + i * 0.35}s` }} />
                ))}
                <text x={end[0] + 5} y={end[1] + 4} className="end-label" fill="currentColor">{s.team.slice(0, 3).toUpperCase()} {cum[i].at(-1) ?? 0}</text>
              </g>
            );
          })}
          {hover !== null && <line x1={x(hover + 1)} x2={x(hover + 1)} y1={PAD.t} y2={H - PAD.b} className="crosshair" />}
          {Array.from({ length: overs }, (_, o) => (
            <rect key={o} x={x(o + 0.5)} y={PAD.t} width={x(1) - x(0)} height={H - PAD.t - PAD.b} fill="transparent"
              onMouseEnter={() => setHover(o)} onMouseLeave={() => setHover(null)} onClick={() => setHover(hover === o ? null : o)} />
          ))}
        </svg>
        {hover !== null && (
          <Tip x={x(hover + 1)} y={PAD.t}>
            <strong>After over {hover + 1}</strong>
            {series.map((s, i) => cum[i][hover] !== undefined && (
              <span key={s.team}><i style={{ background: teamColor(s.team).main }} />{s.team} {cum[i][hover]}{s.wickets?.[hover] ? ` · ${s.wickets[hover]} wkt` : ''}</span>
            ))}
          </Tip>
        )}
      </div>
      <Legend teams={series.map((s) => s.team)} note="dots = wickets" />
    </figure>
  );
}

/** Manhattan: runs in each over, the two innings side by side. */
export function Manhattan({ series, overs = 20, label }: { series: Series[]; overs?: number; label: string }) {
  const [hover, setHover] = useState<number | null>(null);
  const max = Math.max(12, ...series.flatMap((s) => s.values));
  const top = Math.ceil(max / 5) * 5;
  const slot = (W - PAD.l - PAD.r + 30) / overs;
  const bw = Math.max(3, (slot - 4) / series.length - 1);
  const x0 = (o: number) => PAD.l + o * slot + 2;
  const y = (v: number) => H - PAD.b - (v / top) * (H - PAD.t - PAD.b);
  return (
    <figure className="chart">
      <div className="chart-box">
        <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label={`${label}. ${series.map((s) => `${s.team}: best over ${Math.max(0, ...s.values)} runs`).join('; ')}`}>
          {ticks(top).map((t) => (
            <g key={t}>
              <line x1={PAD.l} x2={W - 14} y1={y(t)} y2={y(t)} className="grid" />
              <text x={PAD.l - 6} y={y(t) + 3} className="axis" textAnchor="end">{t}</text>
            </g>
          ))}
          {Array.from({ length: overs }, (_, o) => (
            <g key={o} onMouseEnter={() => setHover(o)} onMouseLeave={() => setHover(null)} onClick={() => setHover(hover === o ? null : o)}>
              <rect x={x0(o) - 1} y={PAD.t} width={slot} height={H - PAD.t - PAD.b} fill={hover === o ? 'rgba(14,165,233,.08)' : 'transparent'} />
              {series.map((s, i) => {
                const v = s.values[o];
                if (v === undefined) return null;
                const bx = x0(o) + i * (bw + 1.5);
                return (
                  <g key={s.team}>
                    <rect x={bx} y={y(v)} width={bw} height={Math.max(1.5, H - PAD.b - y(v))} rx={Math.min(3, bw / 2)} fill={teamColor(s.team).main} className="grow" style={{ animationDelay: `${o * 0.025 + i * 0.1}s` }} />
                    {s.wickets?.[o] ? <circle cx={bx + bw / 2} cy={y(v) - 5} r={2.6} fill="#e11d48" stroke="#fff" strokeWidth="1" /> : null}
                  </g>
                );
              })}
              {(o + 1) % 5 === 0 && <text x={x0(o) + slot / 2} y={H - 8} className="axis" textAnchor="middle">{o + 1}</text>}
            </g>
          ))}
        </svg>
        {hover !== null && (
          <Tip x={x0(hover) + slot / 2} y={PAD.t}>
            <strong>Over {hover + 1}</strong>
            {series.map((s) => s.values[hover] !== undefined && (
              <span key={s.team}><i style={{ background: teamColor(s.team).main }} />{s.team} {s.values[hover]} runs{s.wickets?.[hover] ? ` · ${s.wickets[hover]} wkt` : ''}</span>
            ))}
          </Tip>
        )}
      </div>
      <Legend teams={series.map((s) => s.team)} note="red dot = wicket" />
    </figure>
  );
}

export function Legend({ teams, note }: { teams: string[]; note?: string }) {
  return (
    <figcaption className="legend">
      {teams.map((t) => <span key={t}><i style={{ background: teamColor(t).main }} />{t}</span>)}
      {note && <span className="muted">{note}</span>}
    </figcaption>
  );
}

/** Ranked horizontal bars (most runs, most wickets...). Bars grow in; value printed at the end. */
export function RankBars({ rows, unit, onPick }: { rows: Array<{ name: string; team: string; value: number; sub?: string }>; unit: string; onPick?: (name: string) => void }) {
  const max = Math.max(1, ...rows.map((r) => r.value));
  return (
    <ol className="rank-bars">
      {rows.map((r, i) => (
        <li key={r.name}>
          <button className="rb-row" onClick={() => onPick?.(r.name)} disabled={!onPick}>
            <span className="rb-rank">{i + 1}</span>
            <span className="rb-main">
              <span className="rb-name">{r.name} <small>{r.sub}</small></span>
              <span className="rb-track"><span className="rb-fill" style={{ width: `${(r.value / max) * 100}%`, background: teamColor(r.team).main, animationDelay: `${i * 0.06}s` }} /></span>
            </span>
            <span className="rb-val">{r.value}<small> {unit}</small></span>
          </button>
        </li>
      ))}
    </ol>
  );
}

/** Two-way split (wins, phase runs): team A on the left, team B on the right, labelled. */
export function Split({ a, b, label }: { a: { team: string; value: number }; b: { team: string; value: number }; label: string }) {
  const total = Math.max(1, a.value + b.value);
  return (
    <div className="split" role="img" aria-label={`${label}: ${a.team} ${a.value}, ${b.team} ${b.value}`}>
      <div className="split-labels"><span>{a.team} <strong>{a.value}</strong></span><span className="muted">{label}</span><span><strong>{b.value}</strong> {b.team}</span></div>
      <div className="split-bar">
        <span className="grow-x" style={{ flex: a.value || 0.0001, background: teamColor(a.team).main }} />
        <span className="grow-x" style={{ flex: b.value || 0.0001, background: teamColor(b.team).main, animationDelay: '.15s' }} />
      </div>
      <span className="sr-only">{Math.round((a.value / total) * 100)}% to {Math.round((b.value / total) * 100)}%</span>
    </div>
  );
}

/** Scoring mix for one team: dots, 1s, 2s, 3s, 4s, 6s, extras as a segmented bar with a legend. */
const MIX = [
  { k: 'dots', label: 'Dots', c: '#cbd5e1' }, { k: 'ones', label: '1s', c: '#7dd3fc' }, { k: 'twos', label: '2s', c: '#38bdf8' },
  { k: 'threes', label: '3s', c: '#0284c7' }, { k: 'fours', label: '4s', c: '#f59e0b' }, { k: 'sixes', label: '6s', c: '#7c3aed' }, { k: 'extras', label: 'Extras', c: '#0d9488' },
] as const;
export type MixCounts = Record<(typeof MIX)[number]['k'], number>;
export function ScoringMix({ team, counts }: { team: string; counts: MixCounts }) {
  const id = useId();
  const total = Math.max(1, MIX.reduce((n, m) => n + counts[m.k], 0));
  return (
    <div className="mix" aria-labelledby={id}>
      <span id={id} className="mix-team">{team}</span>
      <div className="mix-bar" role="img" aria-label={`${team} balls: ${MIX.map((m) => `${m.label} ${counts[m.k]}`).join(', ')}`}>
        {MIX.map((m) => counts[m.k] > 0 && <span key={m.k} className="grow-x" style={{ flex: counts[m.k], background: m.c }} title={`${m.label}: ${counts[m.k]}`} />)}
      </div>
      <div className="mix-legend">{MIX.map((m) => <span key={m.k}><i style={{ background: m.c }} />{m.label} {counts[m.k]}</span>)}</div>
      <span className="sr-only">{total} deliveries</span>
    </div>
  );
}
