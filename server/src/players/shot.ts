/**
 * Where a shot went, for the wagon wheel and the animated replays.
 *
 * The simulator only decides HOW MANY runs a ball produced, not where it went, so the
 * direction is derived, never stored:
 *  1. If the ball's commentary names a fielding position ("through the covers", "over long-on"),
 *     the shot goes there, so the replay never contradicts the commentary.
 *  2. Otherwise a stable hash of `seq` picks a realistic zone (boundaries favour the V,
 *     cover and midwicket). Same ball, same direction, on every machine and every request.
 *
 * Angles are degrees clockwise from straight down the ground, as seen from behind a
 * right-handed batter: off side 0-180, leg side 180-360.
 * Distance is a fraction of the boundary radius: 1 = the rope, > 1 = over it.
 */
export interface Shot {
  angle: number;
  distance: number;
  zone: string;
  /** 'commentary' when the commentary named the zone, 'derived' when it came from the hash. */
  basis: 'commentary' | 'derived';
}

interface Zone {
  name: string;
  angle: number;
  kw: RegExp;
  /** Relative likelihood for boundaries / for ground shots, used when the commentary names no zone. */
  wBoundary: number;
  wGround: number;
}

// Order matters for matching: the more specific names first ("extra cover" before "cover").
const ZONES: Zone[] = [
  { name: 'extra cover', angle: 50, kw: /extra[- ]cover/, wBoundary: 10, wGround: 8 },
  { name: 'backward point', angle: 112, kw: /backward point/, wBoundary: 4, wGround: 6 },
  { name: 'long-off', angle: 20, kw: /long[- ]off/, wBoundary: 12, wGround: 4 },
  { name: 'long-on', angle: 340, kw: /long[- ]on/, wBoundary: 12, wGround: 4 },
  { name: 'mid-off', angle: 30, kw: /mid[- ]off/, wBoundary: 2, wGround: 10 },
  { name: 'mid-on', angle: 330, kw: /mid[- ]on/, wBoundary: 2, wGround: 10 },
  { name: 'third man', angle: 150, kw: /third man/, wBoundary: 6, wGround: 6 },
  { name: 'fine leg', angle: 205, kw: /fine leg/, wBoundary: 7, wGround: 7 },
  { name: 'square leg', angle: 262, kw: /square leg/, wBoundary: 9, wGround: 12 },
  { name: 'midwicket', angle: 292, kw: /mid[- ]?wicket/, wBoundary: 14, wGround: 12 },
  { name: 'cow corner', angle: 315, kw: /cow corner/, wBoundary: 8, wGround: 2 },
  { name: 'cover', angle: 68, kw: /\bcovers?\b/, wBoundary: 12, wGround: 12 },
  { name: 'point', angle: 95, kw: /\bpoint\b/, wBoundary: 8, wGround: 12 },
  { name: 'straight', angle: 0, kw: /\b(straight|down the ground|back past the bowler)\b/, wBoundary: 8, wGround: 3 },
];

/** Deterministic 32-bit hash -> [0, 1). */
function unit(seed: number, salt: number): number {
  let t = (Math.imul(seed ^ 0x9e3779b9, 2654435761) + Math.imul(salt, 0x85ebca6b)) >>> 0;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}

function pick(zones: Zone[], weight: (z: Zone) => number, r: number): Zone {
  const total = zones.reduce((t, z) => t + weight(z), 0);
  let roll = r * total;
  for (const z of zones) {
    roll -= weight(z);
    if (roll < 0) return z;
  }
  return zones[zones.length - 1];
}

const DISTANCE: Record<number, number> = { 0: 0.16, 1: 0.42, 2: 0.66, 3: 0.84, 4: 1, 5: 1, 6: 1.14 };

export function zoneIn(commentary: string | null | undefined): Zone | null {
  if (!commentary) return null;
  const c = commentary.toLowerCase();
  return ZONES.find((z) => z.kw.test(c)) ?? null;
}

/**
 * The shot for one ball, or null when the batter didn't hit it (wides, byes, leg-byes).
 * Wickets: a catch goes to a fielder in the deep or the ring; other dismissals return null
 * (the replay draws the stumps or the pad instead).
 */
export function shotFor(b: { seq: number; runsBat: number; extrasType: string | null; wicketType?: string | null; commentary?: string | null }): Shot | null {
  if (b.extrasType === 'wide' || b.extrasType === 'legbye' || b.extrasType === 'bye') return null;
  if (b.wicketType && b.wicketType !== 'caught') return null;
  const named = zoneIn(b.commentary);
  const boundary = b.runsBat >= 4;
  const zone = named ?? pick(ZONES, (z) => (boundary ? z.wBoundary : z.wGround), unit(b.seq, 1));
  const jitter = (unit(b.seq, 2) - 0.5) * (named ? 10 : 18);
  const angle = ((Math.round(zone.angle + jitter) % 360) + 360) % 360;
  let distance = b.wicketType === 'caught' ? 0.55 + unit(b.seq, 3) * 0.4 : DISTANCE[Math.min(6, b.runsBat)] ?? 0.4;
  if (!boundary && !b.wicketType) distance = Math.min(0.92, distance + (unit(b.seq, 3) - 0.5) * 0.12);
  return { angle, distance: Math.round(distance * 100) / 100, zone: zone.name, basis: named ? 'commentary' : 'derived' };
}
