import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { auth, useUser } from './auth';
import { LiveStore, useLive } from './live';
import { Header } from './components/Header';
import { Scoreboard } from './components/Scoreboard';
import { Feed } from './components/Feed';
import { ScorecardView } from './components/ScorecardView';
import { Leaderboard, Predict } from './components/Predict';
import { Chat } from './components/Chat';
import { Ask } from './components/Ask';
import { CatchUp } from './components/CatchUp';
import { AuthDialog } from './components/AuthDialog';
import { Admin } from './components/Admin';
import { Stats } from './components/Stats';
import { PlayerSheet } from './components/PlayerSheet';
import { clock, timeAgo } from './ui';

type Tab = 'live' | 'scorecard' | 'stats' | 'predict' | 'leaders' | 'chat' | 'ask' | 'admin';
const LABELS: Record<Tab, string> = { live: 'Live', scorecard: 'Scorecard', stats: 'Stats', predict: 'Predict', leaders: 'Leaders', chat: 'Chat', ask: 'Ask', admin: 'Admin' };
const ICONS: Record<Tab, string> = {
  live: 'M3 12h4l3-8 4 16 3-8h4',
  scorecard: 'M4 5h16M4 12h16M4 19h16',
  stats: 'M12 3l2.6 5.6 6.1.7-4.5 4.2 1.2 6L12 16.6 6.6 19.5l1.2-6L3.3 9.3l6.1-.7Z',
  predict: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18Zm0 4v5l3 3',
  leaders: 'M7 21V11M12 21V4M17 21v-7',
  chat: 'M4 5h16v10H8l-4 4V5Z',
  ask: 'M9.5 9a2.5 2.5 0 1 1 3.5 2.3c-.6.3-1 .9-1 1.7M12 17h.01',
  admin: 'M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8Zm8 4-2-1 .5-2.2-1.8-1.8L14.5 7 13.5 5h-3l-1 2-2.2-.5-1.8 1.8L6 10.5 4 12l2 1-.5 2.2 1.8 1.8 2.2-.5 1 2.5h3l1-2.5 2.2.5 1.8-1.8L18 13Z',
};

const desktopQuery = window.matchMedia('(min-width: 960px)');
const useDesktop = () =>
  useSyncExternalStore(
    (cb) => {
      desktopQuery.addEventListener('change', cb);
      return () => desktopQuery.removeEventListener('change', cb);
    },
    () => desktopQuery.matches,
  );

function TabPanel({ tabs, active, onChange, id, render }: { tabs: Tab[]; active: Tab; onChange: (t: Tab) => void; id: string; render: (t: Tab) => React.ReactNode }) {
  const refs = useRef<Record<string, HTMLButtonElement | null>>({});
  const current = tabs.includes(active) ? active : tabs[0];
  const onKey = (e: React.KeyboardEvent) => {
    const i = tabs.indexOf(current);
    const next = e.key === 'ArrowRight' ? tabs[(i + 1) % tabs.length] : e.key === 'ArrowLeft' ? tabs[(i - 1 + tabs.length) % tabs.length] : e.key === 'Home' ? tabs[0] : e.key === 'End' ? tabs.at(-1)! : null;
    if (next) {
      e.preventDefault();
      onChange(next);
      refs.current[next]?.focus();
    }
  };
  return (
    <div className={`tabs tabs-${id}`}>
      <div role="tablist" aria-label="Sections" className="tablist" onKeyDown={onKey}>
        {tabs.map((t) => (
          <button
            key={t}
            ref={(el) => {
              refs.current[t] = el;
            }}
            role="tab"
            id={`${id}-tab-${t}`}
            aria-selected={t === current}
            aria-controls={`${id}-panel`}
            tabIndex={t === current ? 0 : -1}
            onClick={() => onChange(t)}
          >
            <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><path d={ICONS[t]} fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" /></svg>
            <span>{LABELS[t]}</span>
          </button>
        ))}
      </div>
      <div role="tabpanel" id={`${id}-panel`} aria-labelledby={`${id}-tab-${current}`} className="tabpanel" tabIndex={0}>
        {render(current)}
      </div>
    </div>
  );
}

function OfflineBanner({ store }: { store: LiveStore }) {
  const conn = useLive(store, (s) => s.conn);
  const stale = useLive(store, (s) => s.staleSince);
  if (conn !== 'offline' && !(stale && conn !== 'live')) return null;
  return (
    <div className="banner offline" role="status">
      {conn === 'offline' ? "You're offline." : 'Reconnecting…'}
      {stale ? ` Showing the scorecard saved at ${clock(stale)} (${timeAgo(stale)}).` : ''} Missed balls replay automatically when you're back.
    </div>
  );
}

function Announcer({ store }: { store: LiveStore }) {
  const a = useLive(store, (s) => s.announcement);
  return (
    <div className="sr-only" aria-live="assertive" aria-atomic="true">
      {a?.text}
    </div>
  );
}

function LoadError({ store }: { store: LiveStore }) {
  const err = useLive(store, (s) => s.loadError);
  const match = useLive(store, (s) => s.match);
  if (!err || match) return null;
  return (
    <div className="card error-card" role="alert">
      <h2>Couldn't load the match</h2>
      <p>{err}</p>
      <button className="btn btn-primary" onClick={() => store.retryLoad()}>Try again</button>
    </div>
  );
}

export function App() {
  const store = useMemo(() => new LiveStore(new URLSearchParams(location.search).get('match') ?? 'demo'), []);
  const user = useUser();
  const desktop = useDesktop();
  const [authOpen, setAuthOpen] = useState(false);
  const initial = (location.hash.slice(1) as Tab) || 'live';
  const [mobileTab, setMobileTab] = useState<Tab>(initial in LABELS ? initial : 'live');
  const [leftTab, setLeftTab] = useState<Tab>(['live', 'scorecard', 'stats'].includes(initial) ? initial : 'live');
  const [rightTab, setRightTab] = useState<Tab>(['predict', 'leaders', 'chat', 'ask', 'admin'].includes(initial) ? initial : 'predict');

  useEffect(() => {
    void store.start();
    void auth.refresh();
    return () => store.stop();
  }, [store]);

  const go = (set: (t: Tab) => void) => (t: Tab) => {
    set(t);
    history.replaceState(null, '', `${location.pathname}${location.search}#${t}`);
  };

  const signIn = () => setAuthOpen(true);
  const render = (t: Tab) => {
    switch (t) {
      case 'live': return <Feed store={store} />;
      case 'scorecard': return <ScorecardView store={store} />;
      case 'stats': return <Stats store={store} />;
      case 'predict': return <Predict store={store} onSignIn={signIn} />;
      case 'leaders': return <Leaderboard store={store} />;
      case 'chat': return <Chat store={store} onSignIn={signIn} />;
      case 'ask': return <Ask store={store} />;
      case 'admin': return <Admin store={store} />;
    }
  };
  const admin = user?.role === 'admin';

  return (
    <>
      <a href="#main" className="skip">Skip to content</a>
      <Header store={store} onSignIn={signIn} />
      <OfflineBanner store={store} />
      <main id="main" className={desktop ? 'layout-desktop' : 'layout-mobile'}>
        <LoadError store={store} />
        {desktop ? (
          <>
            <div className="col">
              <CatchUp store={store} />
              <Scoreboard store={store} />
              <TabPanel id="left" tabs={['live', 'scorecard', 'stats']} active={leftTab} onChange={go(setLeftTab)} render={render} />
            </div>
            <div className="col">
              <TabPanel id="right" tabs={['predict', 'leaders', 'chat', 'ask', ...(admin ? (['admin'] as Tab[]) : [])]} active={rightTab} onChange={go(setRightTab)} render={render} />
            </div>
          </>
        ) : (
          <>
            <CatchUp store={store} />
            <Scoreboard store={store} />
            <TabPanel id="m" tabs={['live', 'scorecard', 'stats', 'predict', 'leaders', 'chat', 'ask', ...(admin ? (['admin'] as Tab[]) : [])]} active={mobileTab} onChange={go(setMobileTab)} render={render} />
          </>
        )}
      </main>
      <Announcer store={store} />
      <AuthDialog open={authOpen} onClose={() => setAuthOpen(false)} />
      <PlayerSheet matchId={store.state.matchId} />
    </>
  );
}
