import { useCallback, useEffect, useRef, useState } from 'react';
import { PHOTOS } from '../photos';

/**
 * Original illustrations (no stock photos): the players are fictional, and real match photos are
 * copyrighted. Everything here is inline SVG, so it is crisp at any size and costs no requests.
 */

export const TEAM_COLORS: Record<string, { main: string; dark: string; light: string; ink: string }> = {
  'Mumbai Mavericks': { main: '#2563eb', dark: '#1e3a8a', light: '#dbeafe', ink: '#fff' },
  'Chennai Chargers': { main: '#f5b301', dark: '#a16207', light: '#fef3c7', ink: '#3b2a00' },
  India: { main: '#1d4ed8', dark: '#172554', light: '#dbeafe', ink: '#fff' },
  Pakistan: { main: '#15803d', dark: '#14532d', light: '#dcfce7', ink: '#fff' },
};
/** Official video highlights for the recorded match, on the ICC's own site (we link, never copy footage). */
export function OfficialVideo() {
  return (
    <a className="video-link" href="https://www.icc-cricket.com/news/the-king-lives-kohli-masterclass-helps-india-beat-pakistan-in-mcg-thriller" target="_blank" rel="noreferrer">
      <span className="video-play" aria-hidden="true"><svg viewBox="0 0 24 24" width="14" height="14"><path d="M8 5v14l11-7Z" fill="currentColor" /></svg></span>
      <span><strong>Watch the official video highlights</strong><small>icc-cricket.com · opens in a new tab</small></span>
    </a>
  );
}

/** The 4:5 portrait crop of a player's Commons photo, for the profile header. */
export const portraitOf = (name: string) => PHOTOS[name]?.src.replace('/img/players/', '/img/players/portrait/');

export const teamColor = (team: string) => TEAM_COLORS[team] ?? { main: '#0891b2', dark: '#155e75', light: '#cffafe', ink: '#fff' };

const hash = (s: string) => [...s].reduce((h, c) => (Math.imul(h, 31) + c.charCodeAt(0)) >>> 0, 7);
const SKIN = ['#8d5524', '#a8693c', '#c68642', '#b5774b', '#7a4a26', '#d29a6a'];

/** National flags for the recorded real match (drawn, simplified). */
function Flag({ team, size }: { team: string; size: number }) {
  if (team === 'India')
    return (
      <svg viewBox="0 0 40 40" width={size} height={size} aria-hidden="true" className="crest flag">
        <clipPath id="fl-in"><circle cx="20" cy="20" r="19" /></clipPath>
        <g clipPath="url(#fl-in)">
          <rect width="40" height="13.4" fill="#ff9933" />
          <rect y="13.3" width="40" height="13.4" fill="#fff" />
          <rect y="26.6" width="40" height="13.4" fill="#138808" />
          <circle cx="20" cy="20" r="5" fill="none" stroke="#000080" strokeWidth="1.2" />
          <circle cx="20" cy="20" r="1" fill="#000080" />
          {Array.from({ length: 12 }, (_, i) => <path key={i} d="M20 20v-5" stroke="#000080" strokeWidth=".5" transform={`rotate(${i * 30} 20 20)`} />)}
        </g>
        <circle cx="20" cy="20" r="19" fill="none" stroke="#fff" strokeWidth="2" />
      </svg>
    );
  return (
    <svg viewBox="0 0 40 40" width={size} height={size} aria-hidden="true" className="crest flag">
      <clipPath id="fl-pk"><circle cx="20" cy="20" r="19" /></clipPath>
      <g clipPath="url(#fl-pk)">
        <rect width="40" height="40" fill="#01411c" />
        <rect width="10" height="40" fill="#fff" />
        <circle cx="25" cy="20" r="8" fill="#fff" />
        <circle cx="27.5" cy="18.2" r="7" fill="#01411c" />
        <path d="M29.5 14.5l.9 2.6 2.7.1-2.2 1.6.8 2.6-2.2-1.6-2.2 1.6.8-2.6-2.2-1.6 2.7-.1Z" fill="#fff" />
      </g>
      <circle cx="20" cy="20" r="19" fill="none" stroke="#fff" strokeWidth="2" />
    </svg>
  );
}

/** A shield crest with the team's short code (a flag for national sides). */
export function TeamCrest({ team, code, size = 40 }: { team: string; code: string; size?: number }) {
  if (team === 'India' || team === 'Pakistan') return <Flag team={team} size={size} />;
  const c = teamColor(team);
  const id = `crest-${code}`;
  return (
    <svg viewBox="0 0 40 46" width={size} height={size * 1.15} aria-hidden="true" className="crest">
      <defs>
        <linearGradient id={id} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor={c.main} />
          <stop offset="1" stopColor={c.dark} />
        </linearGradient>
      </defs>
      <path d="M20 1 38 7v15c0 11-8 19-18 23C10 41 2 33 2 22V7Z" fill={`url(#${id})`} stroke="#fff" strokeWidth="2" />
      <path d="M8 30c6-3 18-3 24 0" stroke="rgba(255,255,255,.45)" strokeWidth="2" fill="none" />
      <text x="20" y="24" textAnchor="middle" fontSize="11" fontWeight="800" fill={c.ink} fontFamily="system-ui, sans-serif">{code}</text>
    </svg>
  );
}

/** An illustrated cricketer bust in team colours: helmet for batters, cap for bowlers, with a shirt number. */
export function PlayerAvatar({ name, team, role, number, size = 44 }: { name: string; team: string; role?: 'Batter' | 'Bowler'; number?: number; size?: number }) {
  const photo = PHOTOS[name];
  if (photo) return <img src={photo.src} alt="" width={size} height={size} className="pavatar photo" loading="lazy" style={{ borderColor: teamColor(team).main }} />;
  const c = teamColor(team);
  const h = hash(name);
  const skin = SKIN[h % SKIN.length];
  const helmet = role !== 'Bowler';
  return (
    <svg viewBox="0 0 64 64" width={size} height={size} aria-hidden="true" className="pavatar">
      <circle cx="32" cy="32" r="32" fill={c.light} />
      <clipPath id={`clip-${h}`}><circle cx="32" cy="32" r="32" /></clipPath>
      <g clipPath={`url(#clip-${h})`}>
        {/* shoulders and shirt */}
        <path d="M6 64c2-14 12-20 26-20s24 6 26 20Z" fill={c.main} />
        <path d="M24 45l8 8 8-8" fill="none" stroke={c.dark} strokeWidth="3" />
        {number !== undefined && (
          <text x="46" y="60" textAnchor="middle" fontSize="9" fontWeight="800" fill={c.ink} fontFamily="system-ui, sans-serif">{number}</text>
        )}
        {/* neck and head */}
        <rect x="27" y="36" width="10" height="10" rx="3" fill={skin} />
        <ellipse cx="32" cy="28" rx="11" ry="12.5" fill={skin} />
        {helmet ? (
          <>
            <path d="M19 27c0-9 6-15 13-15s13 6 13 15h-4c-2-3-6-4-9-4s-7 1-9 4Z" fill={c.dark} />
            <path d="M21 27h22" stroke={c.main} strokeWidth="3" strokeLinecap="round" />
            <path d="M22 30h20M22 34h20M26 29v8M32 29v8M38 29v8" stroke="#cbd5e1" strokeWidth="1.3" />
          </>
        ) : (
          <>
            <path d="M20 24c0-8 5-12 12-12s12 4 12 12Z" fill={c.main} />
            <path d="M32 22h16c0 2-2 3-4 3H32Z" fill={c.dark} />
            <circle cx="28" cy="29" r="1.3" fill="#1f2937" />
            <circle cx="36" cy="29" r="1.3" fill="#1f2937" />
            <path d="M29 34c2 1.5 4 1.5 6 0" stroke="#1f2937" strokeWidth="1.2" fill="none" strokeLinecap="round" />
          </>
        )}
      </g>
    </svg>
  );
}

/**
 * The match-centre hero: a daytime stadium with the batting side's batter mid-drive.
 * `batting` and `bowling` tint the players, so the art follows the live match.
 */
/**
 * Opening clips are official uploads of this match (India v Pakistan, MCG, 23 Oct 2022) by its
 * rights holders, embedded from their YouTube channels: they host and serve the footage, we
 * never copy it. Each entry is one moment, cut to 5 seconds by the player's start/end
 * parameters. Timestamps were read off the video's storyboard frames. (Official uploads of
 * single shots are YouTube Shorts, which can't be embedded cleanly in a landscape stage.)
 * `pos` places the moment on the match timeline: (innings - 1) * 120 + (over - 1) * 6 + ball.
 */
interface Moment { id: string; label: string; tag: string; pos: number; video: string; start: number; credit: string }
// ICC's "Raw vision" film of this match (landscape, 190 s); storyboard frames are 2 s apart.
const ICC = 'cXxfvdVFt58';
const MOMENTS: Moment[] = [
  { id: 'last-ball', tag: '19.6', label: 'The winning hit, seen from the dugout', pos: 240, video: ICC, start: 0, credit: 'ICC (official)' },
  { id: 'india-win', tag: 'Result', label: 'India win: the MCG erupts', pos: 241, video: ICC, start: 6, credit: 'ICC (official)' },
  { id: 'fans', tag: 'MCG', label: '90,000 fans after the last ball', pos: 242, video: ICC, start: 36, credit: 'ICC (official)' },
  { id: 'handshakes', tag: 'Spirit', label: 'Hardik and Pakistan share the moment', pos: 243, video: ICC, start: 42, credit: 'ICC (official)' },
  { id: 'kohli-soaks', tag: '82*', label: 'Kohli soaks it in: 82* off 53', pos: 244, video: ICC, start: 70, credit: 'ICC (official)' },
  { id: 'kohli-walks', tag: '82*', label: 'Kohli walks off unbeaten', pos: 245, video: ICC, start: 96, credit: 'ICC (official)' },
];
const CLIP_S = 5;
const LOOP = 250; // match timeline length used for "nearest" (the replay loops)
export const matchPos = (innings: number, over: number, ballInOver: number) => (innings - 1) * 120 + (over - 1) * 6 + ballInOver;

/**
 * The moment for this hour: the one nearest to where the replay is now (the timeline wraps,
 * because the match loops), skipping the moments of recent hours so every hour brings a new
 * one. It is kept for the rest of the hour.
 */
function pickMoment(pos: number | null): Moment {
  const hour = Math.floor(Date.now() / 3_600_000);
  let saved: { hour: number; id: string; recent?: string[] } | null = null;
  try { saved = JSON.parse(localStorage.getItem('kb:moment') ?? 'null'); } catch { /* corrupt */ }
  const keep = saved?.hour === hour ? MOMENTS.find((m) => m.id === saved!.id) : undefined;
  if (keep) return keep;
  const recent = [...(saved?.recent ?? []), ...(saved?.id ? [saved.id] : [])].slice(-(MOMENTS.length - 1));
  const p = pos ?? LOOP;
  const dist = (m: Moment) => { const d = Math.abs(m.pos - p) % LOOP; return Math.min(d, LOOP - d); };
  const pick = MOMENTS.filter((m) => !recent.includes(m.id)).sort((a, b) => dist(a) - dist(b))[0] ?? MOMENTS[0];
  try { localStorage.setItem('kb:moment', JSON.stringify({ hour, id: pick.id, recent })); } catch { /* private mode */ }
  return pick;
}

const YT_ORIGIN = 'https://www.youtube-nocookie.com';
const clipSrc = (m: Moment) =>
  `${YT_ORIGIN}/embed/${m.video}?autoplay=1&mute=1&controls=0&playsinline=1&rel=0&iv_load_policy=3&disablekb=1&modestbranding=1&start=${m.start}&end=${m.start + CLIP_S}&enablejsapi=1&origin=${encodeURIComponent(location.origin)}`;
const introAllowed = () =>
  typeof window !== 'undefined' &&
  !window.matchMedia?.('(prefers-reduced-motion: reduce)').matches &&
  !(navigator as Navigator & { connection?: { saveData?: boolean } }).connection?.saveData;

// The clip plays once per app open (page load). Tests can skip it with sessionStorage kb:intro=seen.
let clipPlayed = false;
const clipDue = () => introAllowed() && !clipPlayed && sessionStorage.getItem('kb:intro') !== 'seen';

type Phase = 'wait' | 'clip' | 'versus' | 'stadium';
const VERSUS_MS = 2900;

/** Two teams' flags swing in from the wings in 3D and meet at "VS" (CSS 3D transforms, no library). */
function Versus({ a, b }: { a: string; b: string }) {
  return (
    <div className="vs-stage" aria-hidden="true">
      <div className="vs-floor" />
      <div className="vs-team vs-a" style={{ ['--tc' as string]: teamColor(a).main }}>
        <span className="vs-disc"><TeamCrest team={a} code={a.slice(0, 3).toUpperCase()} size={86} /></span>
        <strong>{a}</strong>
      </div>
      <span className="vs-mark">VS</span>
      <div className="vs-team vs-b" style={{ ['--tc' as string]: teamColor(b).main }}>
        <span className="vs-disc"><TeamCrest team={b} code={b.slice(0, 3).toUpperCase()} size={86} /></span>
        <strong>{b}</strong>
      </div>
      <div className="vs-flash" />
    </div>
  );
}

/**
 * Stadium hero, one seamless stage.
 * - On each app open: this hour's best moment plays for 5 s, then the teams face off in 3D,
 *   then the stage crossfades to the stadium photo.
 * - Whenever the hero comes back into view (scrolling up, or the section opening again), the
 *   3D face-off plays again before the stadium. The clip does not: it waits for the next open.
 * The height never changes, so nothing below it jumps.
 */
export function StadiumPhoto({ caption, teams, pos }: { caption: string; teams: [string, string]; pos: number | null }) {
  const p = PHOTOS['Melbourne Cricket Ground'];
  const [phase, setPhase] = useState<Phase>(() => (clipDue() ? 'wait' : introAllowed() ? 'versus' : 'stadium'));
  const [moment, setMoment] = useState<Moment | null>(null);
  const [run, setRun] = useState(0); // remounts the player on replay
  const frame = useRef<HTMLIFrameElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const posRef = useRef(pos);
  posRef.current = pos;

  const toVersus = useCallback(() => setPhase((ph) => (ph === 'clip' || ph === 'wait' ? 'versus' : ph)), []);

  // Pick the moment once the replay position is known (or after a short wait).
  useEffect(() => {
    if (phase !== 'wait') return;
    if (pos !== null) {
      setMoment(pickMoment(pos));
      setPhase('clip');
      return;
    }
    const t = window.setTimeout(() => { setMoment(pickMoment(posRef.current)); setPhase('clip'); }, 1500);
    return () => clearTimeout(t);
  }, [phase, pos]);

  // Clip: listen to the player's state over postMessage (no YouTube script is loaded). Ends
  // CLIP_S seconds after it starts playing, on state 0 (ended), or if it never starts.
  useEffect(() => {
    if (phase !== 'clip') return;
    clipPlayed = true;
    let playing = false;
    let long = 0;
    const onMsg = (e: MessageEvent) => {
      if (e.origin !== YT_ORIGIN || typeof e.data !== 'string') return;
      try {
        const d = JSON.parse(e.data) as { event?: string; info?: unknown };
        const state = d.event === 'onStateChange' ? d.info : d.event === 'infoDelivery' ? (d.info as { playerState?: number } | null)?.playerState : undefined;
        if (state === 1 && !playing) {
          playing = true;
          clearTimeout(never);
          long = window.setTimeout(toVersus, (CLIP_S + 0.4) * 1000);
        }
        if (state === 0) toVersus();
      } catch { /* not ours */ }
    };
    window.addEventListener('message', onMsg);
    const hello = window.setInterval(() => frame.current?.contentWindow?.postMessage(JSON.stringify({ event: 'listening', id: 1, channel: 'widget' }), YT_ORIGIN), 500);
    const never = window.setTimeout(() => { if (!playing) toVersus(); }, 9000);
    return () => {
      window.removeEventListener('message', onMsg);
      clearInterval(hello);
      clearTimeout(never);
      clearTimeout(long);
    };
  }, [phase, run, toVersus]);

  useEffect(() => {
    if (phase !== 'versus') return;
    const t = window.setTimeout(() => setPhase('stadium'), VERSUS_MS);
    return () => clearTimeout(t);
  }, [phase]);

  // Back into view after being scrolled away: replay the face-off.
  useEffect(() => {
    const el = box.current;
    if (!el || typeof IntersectionObserver === 'undefined' || !introAllowed()) return;
    let away = false;
    const io = new IntersectionObserver(([e]) => {
      if (!e) return;
      if (e.intersectionRatio === 0) away = true;
      else if (away && e.intersectionRatio >= 0.5) {
        away = false;
        setPhase((ph) => (ph === 'stadium' ? 'versus' : ph));
      }
    }, { threshold: [0, 0.5] });
    io.observe(el);
    return () => io.disconnect();
  }, []);

  const skip = () => setPhase('versus');
  const replay = () => {
    setMoment((m) => m ?? pickMoment(posRef.current));
    setRun((r) => r + 1);
    setPhase('clip');
  };

  return (
    <div className={`hero-photo phase-${phase}`} ref={box}>
      <img className="hero-still" src={p.src} alt={caption} />
      {phase === 'clip' && moment && (
        <div className="hero-video" key={run}>
          <iframe ref={frame} src={clipSrc(moment)} title={`Official video: ${moment.label}`} allow="autoplay; encrypted-media; picture-in-picture" referrerPolicy="strict-origin-when-cross-origin" tabIndex={-1} />
        </div>
      )}
      {phase === 'versus' && <Versus a={teams[0]} b={teams[1]} />}
      {phase === 'clip' && moment ? (
        <>
          <span className="hero-moment"><b>{moment.tag}</b>{moment.label}</span>
          <button className="hero-skip" onClick={skip}>Skip</button>
          <a className="hero-credit clip-credit" href={`https://www.youtube.com/watch?v=${moment.video}`} target="_blank" rel="noreferrer">Video: {moment.credit}</a>
        </>
      ) : (
        <>
          <span className="hero-credit">Photo: {p.author} · {p.license}</span>
          {phase === 'stadium' && introAllowed() && (
            <button className="hero-replay" onClick={replay} aria-label="Play this hour's match moment again">
              <svg viewBox="0 0 24 24" width="12" height="12" aria-hidden="true"><path d="M8 5v14l11-7Z" fill="currentColor" /></svg> Moment
            </button>
          )}
        </>
      )}
    </div>
  );
}

export function StadiumHero({ batting, bowling }: { batting: string; bowling: string }) {
  const bat = teamColor(batting);
  const bowl = teamColor(bowling);
  return (
    <svg viewBox="0 0 400 210" className="hero-art" role="img" aria-label="Illustration of the stadium" preserveAspectRatio="xMidYMax slice">
      <defs>
        <linearGradient id="sky" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#7dd3fc" />
          <stop offset=".6" stopColor="#cffafe" />
          <stop offset="1" stopColor="#ecfeff" />
        </linearGradient>
        <linearGradient id="grass" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#4ade80" />
          <stop offset="1" stopColor="#15803d" />
        </linearGradient>
        <pattern id="stripes" width="40" height="210" patternUnits="userSpaceOnUse" patternTransform="skewX(-28)">
          <rect width="20" height="210" fill="rgba(255,255,255,.07)" />
        </pattern>
        <pattern id="crowd" width="9" height="7" patternUnits="userSpaceOnUse">
          <rect width="9" height="7" fill="#0e7490" />
          <circle cx="2.5" cy="3" r="1.6" fill="#f472b6" />
          <circle cx="6.8" cy="4.2" r="1.6" fill="#fde047" />
          <circle cx="4.6" cy="6.4" r="1.4" fill="#e0f2fe" />
        </pattern>
        <radialGradient id="glow" cx=".5" cy=".5" r=".5">
          <stop offset="0" stopColor="#fff" stopOpacity=".95" />
          <stop offset="1" stopColor="#fff" stopOpacity="0" />
        </radialGradient>
      </defs>
      <rect width="400" height="210" fill="url(#sky)" />
      {/* clouds */}
      <g fill="#fff" opacity=".85">
        <ellipse cx="70" cy="30" rx="28" ry="8" />
        <ellipse cx="88" cy="25" rx="18" ry="9" />
        <ellipse cx="300" cy="22" rx="30" ry="7" />
        <ellipse cx="320" cy="18" rx="16" ry="8" />
      </g>
      {/* floodlights */}
      {[28, 372].map((x) => (
        <g key={x}>
          <rect x={x - 1.5} y="30" width="3" height="70" fill="#64748b" />
          <rect x={x - 12} y="22" width="24" height="12" rx="2" fill="#334155" />
          <g fill="#fef9c3">{[0, 1, 2, 3].map((i) => <circle key={i} cx={x - 8 + i * 5.3} cy="28" r="1.8" />)}</g>
          <circle cx={x} cy="28" r="22" fill="url(#glow)" />
        </g>
      ))}
      {/* stands */}
      <path d="M0 62 Q200 40 400 62 V118 H0Z" fill="#155e75" />
      <path d="M0 68 Q200 47 400 68 V114 H0Z" fill="url(#crowd)" />
      <path d="M0 62 Q200 40 400 62" stroke="#e0f2fe" strokeWidth="3" fill="none" />
      <rect x="0" y="108" width="400" height="8" fill="#0891b2" />
      <g fill="#ecfeff" fontSize="6" fontWeight="800" fontFamily="system-ui, sans-serif" letterSpacing="2">
        <text x="40" y="114">KRIKBUZZ LIVE</text>
        <text x="260" y="114">KRIKBUZZ LIVE</text>
      </g>
      {/* field */}
      <path d="M0 116 H400 V210 H0Z" fill="url(#grass)" />
      <path d="M0 116 H400 V210 H0Z" fill="url(#stripes)" />
      <ellipse cx="200" cy="200" rx="170" ry="55" fill="none" stroke="rgba(255,255,255,.35)" strokeWidth="1.5" strokeDasharray="4 5" />
      {/* pitch */}
      <path d="M182 122 H218 L240 210 H160Z" fill="#e7d3a1" />
      <path d="M178 174 H222 M186 132 H214" stroke="#fff" strokeWidth="1.5" />
      {/* far stumps + bowler */}
      <g stroke="#f8fafc" strokeWidth="1.4"><path d="M196 122v-9M200 122v-9M204 122v-9" /></g>
      <g transform="translate(228 104) scale(.55)">
        <circle cx="0" cy="0" r="5" fill="#7a4a26" />
        <path d="M-6 6h12l3 22h-6l-3-12-3 12h-6Z" fill={bowl.main} />
        <path d="M6 9l10-10" stroke={bowl.main} strokeWidth="4" strokeLinecap="round" />
      </g>
      {/* near stumps */}
      <g stroke="#fff" strokeWidth="2.6" strokeLinecap="round"><path d="M190 176v-24M200 176v-24M210 176v-24" /></g>
      <path d="M188 152h24" stroke="#fbbf24" strokeWidth="2" />
      {/* batter, mid cover drive */}
      <g transform="translate(232 124)">
        <ellipse cx="0" cy="52" rx="22" ry="4" fill="rgba(0,0,0,.18)" />
        <path d="M-8 18 L-14 50 H-7 L-2 30 L4 50 H11 L6 18Z" fill="#f8fafc" />
        <path d="M-15 44h9v8h-9ZM3 44h9v8H3Z" fill="#f8fafc" stroke="#cbd5e1" />
        <path d="M-10 -6h20l3 26h-26Z" fill={bat.main} />
        <path d="M-10 4h20" stroke={bat.dark} strokeWidth="2" />
        <circle cx="0" cy="-14" r="8" fill="#a8693c" />
        <path d="M-9 -15c0-7 4-11 9-11s9 4 9 11Z" fill={bat.dark} />
        <path d="M-9 -14h18" stroke="#cbd5e1" strokeWidth="1.5" />
        <path d="M-8 0 L-24 10" stroke={bat.main} strokeWidth="6" strokeLinecap="round" />
        <path d="M8 0 L-20 12" stroke={bat.main} strokeWidth="6" strokeLinecap="round" />
        <path d="M-22 11 L-46 30" stroke="#f5deb3" strokeWidth="5" strokeLinecap="round" />
        <path d="M-22 11 L-46 30" stroke="#d6b98c" strokeWidth="1.2" />
      </g>
      {/* ball and trail */}
      <path d="M184 152 Q150 136 110 128" stroke="#fff" strokeWidth="2" strokeDasharray="3 4" fill="none" opacity=".9" />
      <circle cx="106" cy="127" r="4" fill="#dc2626" stroke="#fff" strokeWidth="1" />
    </svg>
  );
}
