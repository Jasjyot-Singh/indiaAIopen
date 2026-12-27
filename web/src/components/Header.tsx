import { useEffect, useState } from 'react';
import { api } from '../api';
import { auth, useUser } from '../auth';
import type { LiveStore } from '../live';
import { useLive } from '../live';

const STATUS: Record<string, { label: string; cls: string }> = {
  live: { label: 'Live', cls: 'live' },
  connecting: { label: 'Connecting', cls: 'wait' },
  reconnecting: { label: 'Reconnecting', cls: 'wait' },
  offline: { label: 'Offline', cls: 'off' },
};

function urlBase64ToUint8Array(base64: string) {
  const padding = '='.repeat((4 - (base64.length % 4)) % 4);
  const raw = atob((base64 + padding).replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(raw, (c) => c.charCodeAt(0));
}

/** Wicket alerts: Web Push through the service worker. Hidden when the browser or server can't do it. */
function PushToggle({ matchId }: { matchId: string }) {
  const [state, setState] = useState<'hidden' | 'off' | 'on' | 'busy' | 'denied'>('hidden');
  const [key, setKey] = useState<string | null>(null);
  const [hint, setHint] = useState<string | null>(null);

  useEffect(() => {
    if (!('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) return;
    let alive = true;
    void (async () => {
      try {
        const cfg = await api.pushConfig();
        if (!alive || !cfg.enabled || !cfg.publicKey) return;
        setKey(cfg.publicKey);
        if (Notification.permission === 'denied') return setState('denied');
        const reg = await navigator.serviceWorker.getRegistration();
        const sub = await reg?.pushManager.getSubscription();
        setState(sub ? 'on' : 'off');
      } catch {
        /* stays hidden */
      }
    })();
    return () => {
      alive = false;
    };
  }, []);

  if (state === 'hidden') return null;

  async function toggle() {
    setHint(null);
    const prev = state;
    setState('busy');
    try {
      const reg = await navigator.serviceWorker.ready;
      const existing = await reg.pushManager.getSubscription();
      if (prev === 'on' && existing) {
        await api.pushUnsubscribe(matchId, existing.endpoint).catch(() => {});
        await existing.unsubscribe();
        return setState('off');
      }
      const perm = await Notification.requestPermission();
      if (perm !== 'granted') return setState(perm === 'denied' ? 'denied' : 'off');
      const sub = existing ?? (await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: urlBase64ToUint8Array(key!) }));
      await api.pushSubscribe(matchId, sub.toJSON());
      setState('on');
      setHint('Wicket alerts on');
    } catch {
      setState(prev === 'busy' ? 'off' : prev);
      setHint(/iPhone|iPad/.test(navigator.userAgent) ? 'On iPhone, add the app to your Home Screen first.' : 'Could not turn on alerts.');
    }
  }

  const on = state === 'on';
  return (
    <>
      <button
        className={`btn icon ${on ? 'on' : ''}`}
        onClick={() => void toggle()}
        disabled={state === 'busy' || state === 'denied'}
        aria-pressed={on}
        aria-label={state === 'denied' ? 'Wicket alerts blocked in browser settings' : on ? 'Turn off wicket alerts' : 'Turn on wicket alerts'}
        title={state === 'denied' ? 'Notifications are blocked for this site' : on ? 'Wicket alerts on' : 'Get a notification for every wicket'}
      >
        <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true">
          <path fill="currentColor" d="M12 22a2.5 2.5 0 0 0 2.45-2h-4.9A2.5 2.5 0 0 0 12 22Zm7-6V11a7 7 0 0 0-5.5-6.84V3a1.5 1.5 0 0 0-3 0v1.16A7 7 0 0 0 5 11v5l-2 2v1h18v-1l-2-2Z" />
          {!on && <path stroke="currentColor" strokeWidth="2" d="M4 4l16 16" />}
        </svg>
      </button>
      {hint && <span className="sr-only" role="status">{hint}</span>}
      {hint && <span className="header-hint" aria-hidden="true">{hint}</span>}
    </>
  );
}

export function Header({ store, onSignIn }: { store: LiveStore; onSignIn: () => void }) {
  const conn = useLive(store, (s) => s.conn);
  const presence = useLive(store, (s) => s.presence);
  const user = useUser();
  const st = STATUS[conn];

  return (
    <>
    <p className="replay-note">
      For context: this is a <b>pre-recorded replay</b> of the real India v Pakistan match (T20 World Cup 2022), streamed ball by ball as if live.
    </p>
    <header className="app-header">
      <div className="brand">
        <svg viewBox="0 0 32 32" width="26" height="26" aria-hidden="true">
          <circle cx="16" cy="16" r="14" fill="#e11d48" />
          <path d="M9 6c4 6 4 14 0 20M23 6c-4 6-4 14 0 20" stroke="#fff" strokeWidth="1.6" fill="none" strokeDasharray="2 2" />
        </svg>
        <span>Krikbuzz <b>Live</b></span>
      </div>
      <div className="header-right">
        <span className={`status ${st.cls}`} role="status" aria-label={`${st.label}${presence ? `, ${presence} watching` : ''}`}>
          <span className="dot" aria-hidden="true" />
          {st.label}
          {presence > 0 && conn === 'live' && <span className="presence" aria-hidden="true"> · {presence.toLocaleString()} watching</span>}
        </span>
        <PushToggle matchId={store.state.matchId} />
        {user ? (
          <details className="menu">
            <summary className="avatar" aria-label={`Account: ${user.name}`}>{user.name.slice(0, 1).toUpperCase()}</summary>
            <div className="menu-pop">
              <p className="strong">{user.name}</p>
              <p className="muted small">{user.email}{user.role === 'admin' ? ' · admin' : ''}</p>
              <button className="btn ghost wide" onClick={() => auth.logout()}>Log out</button>
            </div>
          </details>
        ) : (
          <button className="btn btn-primary small" onClick={onSignIn}>Sign in</button>
        )}
      </div>
    </header>
    </>
  );
}
