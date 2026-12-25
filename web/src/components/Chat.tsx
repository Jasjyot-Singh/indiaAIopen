import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { api, ApiError } from '../api';
import { useUser } from '../auth';
import type { LiveStore } from '../live';
import { useLive } from '../live';
import { MeshCall, SocialClient, type CallPeer, type SocialMsg } from '../social';
import type { ChatMessage, Room } from '../types';
import { clock } from '../ui';

const MAX = 280;
const CALL_MAX = 6;
type Roster = Array<{ peerId: string; name: string; userId: string }>;

// ---------- small helpers
const hue = (s: string) => [...s].reduce((h, c) => (h * 31 + c.charCodeAt(0)) % 360, 7);
const initial = (s: string) => (s.trim()[0] ?? '?').toUpperCase();
function Avatar({ name, size = 36, ring = false }: { name: string; size?: number; ring?: boolean }) {
  return (
    <span className={`dc-av${ring ? ' speaking' : ''}`} style={{ width: size, height: size, background: `hsl(${hue(name)} 55% 42%)`, fontSize: size * 0.42 }} aria-hidden>
      {initial(name)}
    </span>
  );
}

const I = {
  hash: <svg viewBox="0 0 24 24" aria-hidden><path d="M10 3 8 21M16 3l-2 18M4 8h17M3 16h17" /></svg>,
  lock: <svg viewBox="0 0 24 24" aria-hidden><rect x="5" y="11" width="14" height="10" rx="2" /><path d="M8 11V8a4 4 0 0 1 8 0v3" /></svg>,
  plus: <svg viewBox="0 0 24 24" aria-hidden><path d="M12 5v14M5 12h14" /></svg>,
  link: <svg viewBox="0 0 24 24" aria-hidden><path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1" /></svg>,
  call: <svg viewBox="0 0 24 24" aria-hidden><path d="M15 10l5-3v10l-5-3M3 7h12v10H3z" /></svg>,
  mic: <svg viewBox="0 0 24 24" aria-hidden><rect x="9" y="3" width="6" height="11" rx="3" /><path d="M5 11a7 7 0 0 0 14 0M12 18v3" /></svg>,
  micOff: <svg viewBox="0 0 24 24" aria-hidden><rect x="9" y="3" width="6" height="11" rx="3" /><path d="M5 11a7 7 0 0 0 14 0M12 18v3M3 3l18 18" /></svg>,
  cam: <svg viewBox="0 0 24 24" aria-hidden><path d="M15 10l5-3v10l-5-3M3 7h12v10H3z" /></svg>,
  camOff: <svg viewBox="0 0 24 24" aria-hidden><path d="M15 10l5-3v10l-5-3M3 7h12v10H3zM3 3l18 18" /></svg>,
  hang: <svg viewBox="0 0 24 24" aria-hidden><path d="M3 14c5-5 13-5 18 0l-2.5 2.5-3-1.5v-2.5a10 10 0 0 0-5 0V15l-3 1.5z" /></svg>,
  menu: <svg viewBox="0 0 24 24" aria-hidden><path d="M4 6h16M4 12h16M4 18h16" /></svg>,
  out: <svg viewBox="0 0 24 24" aria-hidden><path d="M15 4h4v16h-4M10 8l-4 4 4 4M6 12h10" /></svg>,
  speaker: <svg viewBox="0 0 24 24" aria-hidden><path d="M4 9h4l5-4v14l-5-4H4zM17 9a4 4 0 0 1 0 6" /></svg>,
};

function useCall(call: MeshCall | null) {
  // MeshCall mutates in place; re-render on each change.
  const [, bump] = useState(0);
  useEffect(() => (call ? call.subscribe(() => bump((n) => n + 1)) : undefined), [call]);
}

function inviteLink(code: string) {
  const u = new URL(location.href);
  u.searchParams.set('join', code);
  u.hash = 'chat';
  return u.toString();
}

// ---------- the tab
export function Chat({ store, onSignIn }: { store: LiveStore; onSignIn: () => void }) {
  const user = useUser();
  const matchId = store.state.matchId;
  const stadium = useLive(store, (s) => s.chat);
  const social = useMemo(() => new SocialClient(matchId), [matchId]);
  const [online, setOnline] = useState(false);
  const [active, setActive] = useState<string>('stadium');
  const [rooms, setRooms] = useState<{ mine: Room[]; open: Room[] }>({ mine: [], open: [] });
  const [lobbyMsgs, setLobbyMsgs] = useState<Record<string, ChatMessage[]>>({});
  const [typing, setTyping] = useState<Record<string, Record<string, { name: string; until: number }>>>({});
  const [rosters, setRosters] = useState<Record<string, Roster>>({});
  const [call, setCall] = useState<MeshCall | null>(null);
  const [callErr, setCallErr] = useState<string | null>(null);
  const [drawer, setDrawer] = useState(false);
  const [modal, setModal] = useState<null | 'create' | 'join'>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [pendingCode, setPendingCode] = useState<string | null>(() => new URLSearchParams(location.search).get('join'));
  const [, tick] = useState(0);

  useEffect(() => () => social.close(), [social]);
  const callRef = useRef(call);
  callRef.current = call;

  const allRooms = [...rooms.mine, ...rooms.open];
  const room = active === 'stadium' ? null : allRooms.find((r) => r.id === active) ?? null;

  const lastRoomsAt = useRef(0);
  const refreshRooms = useCallback(async () => {
    try {
      setRooms(await api.rooms(matchId));
    } catch { /* keep the last list */ }
  }, [matchId]);

  useEffect(() => {
    if (!notice) return;
    const t = setTimeout(() => setNotice(null), 5000);
    return () => clearTimeout(t);
  }, [notice]);

  useEffect(() => {
    social.auth();
    void refreshRooms();
    if (!user) setActive('stadium');
  }, [user, social, refreshRooms]);

  // Invite links: ?join=CODE#chat
  useEffect(() => {
    if (!pendingCode || !user) return;
    const code = pendingCode;
    setPendingCode(null);
    const u = new URL(location.href);
    u.searchParams.delete('join');
    history.replaceState(null, '', u.toString());
    api.joinRoom(code).then(({ room: r }) => {
      setNotice(`You joined ${r.name}.`);
      setActive(r.id);
      void refreshRooms();
    }).catch((e: ApiError) => setNotice(e.status === 404 ? 'That invite link is not valid any more.' : e.message));
  }, [pendingCode, user, refreshRooms]);

  // Socket events.
  useEffect(() => social.on((m: SocialMsg) => {
    switch (m.type) {
      case 'status': setOnline(!!m.connected); break;
      case 'auth_ok': social.join('stadium'); break;
      case 'joined': setRosters((r) => ({ ...r, [m.room]: m.call ?? [] })); break;
      case 'call_roster': setRosters((r) => ({ ...r, [m.room]: m.members ?? [] })); break;
      case 'typing':
        setTyping((t) => ({ ...t, [m.room]: { ...(t[m.room] ?? {}), [m.userId]: { name: m.name, until: Date.now() + 3000 } } }));
        break;
      case 'chat':
        if (Date.now() - lastRoomsAt.current > 5000) { lastRoomsAt.current = Date.now(); void refreshRooms(); }
        setLobbyMsgs((all) => {
          const list = all[m.room] ?? [];
          if (list.some((x) => x.id === m.message.id)) return all;
          return { ...all, [m.room]: [...list, m.message].slice(-200) };
        });
        // A message clears that person's typing dots.
        setTyping((t) => {
          const r = { ...(t[m.room] ?? {}) };
          delete r[m.message.userId];
          return { ...t, [m.room]: r };
        });
        break;
      case 'error':
        if (m.code === 'call_full' || (m.code === 'forbidden' && callRef.current)) {
          setCallErr(m.message);
          callRef.current?.hangUp();
          setCall(null);
        }
        break;
    }
  }), [social, refreshRooms]);

  // Stadium chat comes from the main match socket; clear typing dots there too.
  const lastStadium = stadium[stadium.length - 1];
  useEffect(() => {
    if (!lastStadium) return;
    setTyping((t) => {
      const r = { ...(t.stadium ?? {}) };
      delete r[lastStadium.userId];
      return { ...t, stadium: r };
    });
  }, [lastStadium]);

  // Expire typing dots.
  const anyTyping = Object.values(typing).some((r) => Object.keys(r).length);
  useEffect(() => {
    if (!anyTyping) return;
    const t = setInterval(() => {
      const now = Date.now();
      setTyping((all) => {
        let dirty = false;
        const next: typeof all = {};
        for (const [room, people] of Object.entries(all)) {
          next[room] = Object.fromEntries(Object.entries(people).filter(([, v]) => v.until > now || !(dirty = true)));
        }
        return dirty ? next : all;
      });
      tick((n) => n + 1);
    }, 1000);
    return () => clearInterval(t);
  }, [anyTyping]);

  // Subscribe to the active channel (and keep the call's channel while in it).
  useEffect(() => {
    if (!user || active === 'stadium') return;
    social.join(active);
    if (!lobbyMsgs[active]) {
      api.roomMessages(active).then(({ messages }) => setLobbyMsgs((all) => ({ ...all, [active]: messages }))).catch(() => {});
    }
    return () => {
      if (social.callRoom !== active) social.leave(active);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, user, social]);

  // Leaving the tab ends the call (the media elements live here).
  useEffect(() => () => callRef.current?.hangUp(), []);

  async function startCall() {
    setCallErr(null);
    if (!user) return onSignIn();
    if (!navigator.mediaDevices?.getUserMedia) return setCallErr('This browser cannot make calls (camera and microphone need HTTPS).');
    if ((rosters[active]?.length ?? 0) >= CALL_MAX) return setCallErr(`This call is full (${CALL_MAX} people).`);
    call?.hangUp();
    const c = new MeshCall(social, active);
    try {
      await c.start();
      setCall(c);
    } catch {
      c.hangUp();
      setCallErr('Allow microphone access to join the call.');
    }
  }

  function endCall() {
    call?.hangUp();
    setCall(null);
  }

  async function leaveLobby(r: Room) {
    if (!confirm(`Leave ${r.name}?`)) return;
    try {
      await api.leaveRoom(r.id);
      if (call?.room === r.id) endCall();
      social.leave(r.id);
      setActive('stadium');
      void refreshRooms();
    } catch (e) {
      setNotice((e as Error).message);
    }
  }

  async function openLobby(r: Room) {
    setDrawer(false);
    if (r.isMember) return setActive(r.id);
    if (!user) return onSignIn();
    try {
      await api.joinRoom(r.id);
      await refreshRooms();
      setActive(r.id);
    } catch (e) {
      setNotice((e as Error).message);
    }
  }

  const messages = active === 'stadium' ? stadium : lobbyMsgs[active] ?? [];
  const typers = Object.entries(typing[active] ?? {}).filter(([id, v]) => id !== user?.id && v.until > Date.now()).map(([, v]) => v.name);
  const roster = rosters[active] ?? [];
  const inThisCall = call?.room === active;
  const channelName = room ? room.name : 'stadium';

  return (
    <div className="dc-wrap">
    <section className={`dc${drawer ? ' drawer-open' : ''}`} aria-labelledby="chat-h">
      {/* ---------- rail */}
      <nav className="dc-rail" aria-label="Channels">
        <div className="dc-server">
          <span className="dc-server-dot" aria-hidden>K</span>
          <div>
            <strong>Match chat</strong>
            <small><i className={`dc-dot${online ? ' on' : ''}`} aria-hidden /> {online ? 'Connected' : 'Connecting…'}</small>
          </div>
        </div>
        <div className="dc-scroll">
          <p className="dc-group">Stadium</p>
          <ChannelBtn active={active === 'stadium'} icon={I.hash} name="stadium" sub="Everyone watching" callers={rosters.stadium?.length ?? 0} onClick={() => { setActive('stadium'); setDrawer(false); }} />

          <p className="dc-group">
            Your lobbies
            {user && <button className="dc-icon-btn" onClick={() => setModal('create')} aria-label="Create a lobby" title="Create a lobby">{I.plus}</button>}
          </p>
          {!user && <p className="dc-hint">Sign in to make a lobby for you and your friends.</p>}
          {user && rooms.mine.length === 0 && <p className="dc-hint">No lobbies yet. Make one and send the invite link.</p>}
          {rooms.mine.map((r) => (
            <ChannelBtn key={r.id} active={active === r.id} icon={r.visibility === 'invite' ? I.lock : I.hash} name={r.name} sub={`${r.memberCount} member${r.memberCount === 1 ? '' : 's'}`} callers={rosters[r.id]?.length ?? 0} onClick={() => void openLobby(r)} />
          ))}

          {rooms.open.length > 0 && <p className="dc-group">Open lobbies</p>}
          {rooms.open.map((r) => (
            <ChannelBtn key={r.id} active={false} icon={I.hash} name={r.name} sub={`${r.memberCount} · tap to join`} callers={0} onClick={() => void openLobby(r)} />
          ))}

          {user && (
            <div className="dc-rail-actions">
              <button className="dc-btn dc-btn-primary" onClick={() => setModal('create')}>{I.plus} Create lobby</button>
              <button className="dc-btn" onClick={() => setModal('join')}>{I.link} Join with code</button>
            </div>
          )}
        </div>

        {call && (
          <div className="dc-voice-bar">
            <span className="dc-dot on" aria-hidden />
            <div><strong>In call</strong><small>#{call.room === 'stadium' ? 'stadium' : allRooms.find((r) => r.id === call.room)?.name ?? 'lobby'}</small></div>
            <button className="dc-icon-btn danger" onClick={endCall} aria-label="Leave call" title="Leave call">{I.hang}</button>
          </div>
        )}
        <div className="dc-me">
          {user ? (
            <>
              <Avatar name={user.name} size={32} />
              <div><strong>{user.name}</strong><small>Online</small></div>
            </>
          ) : (
            <button className="dc-btn dc-btn-primary wide" onClick={onSignIn}>Sign in</button>
          )}
        </div>
      </nav>
      <button className="dc-scrim" aria-label="Close channels" tabIndex={drawer ? 0 : -1} onClick={() => setDrawer(false)} />

      {/* ---------- main */}
      <div className="dc-main">
        <header className="dc-head">
          <button className="dc-icon-btn dc-burger" onClick={() => setDrawer(true)} aria-label="Show channels">{I.menu}</button>
          <span className="dc-head-icon" aria-hidden>{room?.visibility === 'invite' ? I.lock : I.hash}</span>
          <h2 id="chat-h">{channelName}</h2>
          <span className="dc-head-sub">
            {room ? `${room.memberCount} member${room.memberCount === 1 ? '' : 's'}${room.visibility === 'invite' ? ' · invite only' : ' · public'}` : 'Fan chat for everyone watching'}
          </span>
          <div className="dc-head-actions">
            {room?.inviteCode && <CopyInvite code={room.inviteCode} />}
            {user && !inThisCall && (
              <button className="dc-btn dc-btn-call" onClick={() => void startCall()} title={`Video call · up to ${CALL_MAX} people`}>
                {I.call}<span>{roster.length ? `Join call · ${roster.length}` : 'Start call'}</span>
              </button>
            )}
            {room && <button className="dc-icon-btn" onClick={() => void leaveLobby(room)} aria-label="Leave lobby" title="Leave lobby">{I.out}</button>}
          </div>
        </header>

        {notice && <div className="dc-notice" role="status">{notice}<button onClick={() => setNotice(null)} aria-label="Dismiss">×</button></div>}
        {pendingCode && !user && (
          <div className="dc-notice" role="status">You've been invited to a lobby. <button className="dc-link" onClick={onSignIn}>Sign in to join</button></div>
        )}
        {callErr && <div className="dc-notice error" role="alert">{callErr}<button onClick={() => setCallErr(null)} aria-label="Dismiss">×</button></div>}

        {call && <CallStage call={call} me={user?.name ?? 'You'} onLeave={endCall} label={call.room === active ? null : call.room === 'stadium' ? 'stadium' : allRooms.find((r) => r.id === call.room)?.name ?? 'lobby'} />}
        {!call && roster.length > 0 && (
          <div className="dc-incall">
            <span className="dc-dot on" aria-hidden />
            <span className="dc-incall-avs">{roster.slice(0, 5).map((p) => <Avatar key={p.peerId} name={p.name} size={22} />)}</span>
            <span>{roster.length} in the call</span>
            {user && <button className="dc-btn dc-btn-call sm" onClick={() => void startCall()}>Join</button>}
          </div>
        )}

        <Messages key={active} messages={messages} meId={user?.id} channel={channelName} />

        <div className="dc-typing" aria-live="polite">
          {typers.length > 0 && (
            <>
              <span className="dc-dots" aria-hidden><i /><i /><i /></span>
              <span><b>{typers.slice(0, 3).join(', ')}</b>{typers.length > 3 ? ` and ${typers.length - 3} more` : ''} {typers.length === 1 ? 'is' : 'are'} typing…</span>
            </>
          )}
        </div>

        {user ? (
          <Composer
            key={`c-${active}`}
            channel={channelName}
            onTyping={() => social.typing(active)}
            send={async (t) => {
              if (active === 'stadium') {
                const { message } = await api.chat(matchId, t);
                store.addChat(message);
              } else {
                const { message } = await api.postRoom(active, t);
                setLobbyMsgs((all) => {
                  const list = all[active] ?? [];
                  return list.some((x) => x.id === message.id) ? all : { ...all, [active]: [...list, message] };
                });
              }
            }}
          />
        ) : (
          <div className="dc-signin"><button className="dc-btn dc-btn-primary wide" onClick={onSignIn}>Sign in to chat</button></div>
        )}
      </div>

      {modal === 'create' && <CreateLobby matchId={matchId} onClose={() => setModal(null)} onDone={(r) => { setModal(null); void refreshRooms().then(() => setActive(r.id)); setDrawer(false); }} />}
      {modal === 'join' && <JoinLobby onClose={() => setModal(null)} onDone={(r) => { setModal(null); void refreshRooms().then(() => setActive(r.id)); setDrawer(false); }} />}
    </section>
    </div>
  );
}

function ChannelBtn({ active, icon, name, sub, callers, onClick }: { active: boolean; icon: React.ReactNode; name: string; sub: string; callers: number; onClick: () => void }) {
  return (
    <button className={`dc-chan${active ? ' active' : ''}`} onClick={onClick} aria-current={active ? 'page' : undefined}>
      <span className="dc-chan-icon">{icon}</span>
      <span className="dc-chan-text"><span className="dc-chan-name">{name}</span><small>{sub}</small></span>
      {callers > 0 && <span className="dc-chan-call" title={`${callers} in call`}>{I.speaker}{callers}</span>}
    </button>
  );
}

function CopyInvite({ code }: { code: string }) {
  const [done, setDone] = useState(false);
  return (
    <button
      className="dc-btn"
      title={`Invite code ${code}`}
      onClick={async () => {
        const link = inviteLink(code);
        try {
          if (navigator.share && matchMedia('(pointer: coarse)').matches) await navigator.share({ title: 'Join my Krikbuzz lobby', url: link });
          else await navigator.clipboard.writeText(link);
          setDone(true);
          setTimeout(() => setDone(false), 1800);
        } catch { /* share sheet closed */ }
      }}
    >
      {I.link}<span>{done ? 'Link copied' : 'Invite'}</span>
    </button>
  );
}

// ---------- messages: Discord-style groups (same person within 5 minutes)
function Messages({ messages, meId, channel }: { messages: ChatMessage[]; meId?: string; channel: string }) {
  const listRef = useRef<HTMLOListElement>(null);
  const stick = useRef(true);
  useLayoutEffect(() => {
    const el = listRef.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [messages]);
  // The list shrinks when a call starts or a notice shows: stay pinned to the newest message.
  useEffect(() => {
    const el = listRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => { if (stick.current) el.scrollTop = el.scrollHeight; });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return (
    <ol
      className="chat-list dc-list"
      ref={listRef}
      aria-live="polite"
      aria-relevant="additions"
      tabIndex={0}
      aria-label="Chat messages"
      onScroll={(e) => {
        const el = e.currentTarget;
        stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
      }}
    >
      <li className="dc-welcome">
        <span className="dc-welcome-icon" aria-hidden>{I.hash}</span>
        <strong>Welcome to #{channel}</strong>
        <span>{channel === 'stadium' ? 'Talk about the match with everyone watching. Messages are checked by AI moderation.' : 'This is the start of your lobby. Invite friends with the link above.'}</span>
      </li>
      {messages.map((m, i) => {
        const prev = messages[i - 1];
        const cont = !!prev && prev.userId === m.userId && Date.parse(m.createdAt) - Date.parse(prev.createdAt) < 5 * 60_000;
        const mine = m.userId === meId;
        return (
          <li key={m.id} className={`${mine ? 'mine' : ''}${cont ? ' cont' : ''}`}>
            {cont ? (
              <time className="dc-gutter" dateTime={m.createdAt}>{clock(Date.parse(m.createdAt))}</time>
            ) : (
              <Avatar name={m.name} />
            )}
            <div className="dc-body">
              {!cont && (
                <div className="dc-meta">
                  <span className="who" style={{ color: `hsl(${hue(m.name)} 70% 72%)` }}>{m.name}</span>
                  {mine && <span className="dc-you">you</span>}
                  <time dateTime={m.createdAt}>{clock(Date.parse(m.createdAt))}</time>
                </div>
              )}
              <span className="text">{m.text}</span>
            </div>
          </li>
        );
      })}
    </ol>
  );
}

function Composer({ channel, send, onTyping }: { channel: string; send: (t: string) => Promise<void>; onTyping: () => void }) {
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [cooldownUntil, setCooldownUntil] = useState(0);
  const [now, setNow] = useState(Date.now());

  useEffect(() => {
    if (cooldownUntil <= Date.now()) return;
    const t = setInterval(() => setNow(Date.now()), 250);
    return () => clearInterval(t);
  }, [cooldownUntil]);
  const waitS = Math.max(0, Math.ceil((cooldownUntil - now) / 1000));

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    const t = text.trim();
    if (!t || sending || waitS > 0) return;
    setSending(true);
    setError(null);
    try {
      await send(t);
      setText('');
    } catch (err) {
      const e = err as ApiError;
      if (e.status === 429) {
        const ms = Number(e.details?.retryAfterMs ?? 3000);
        setCooldownUntil(Date.now() + ms);
        setNow(Date.now());
        setError('Slow down: 5 messages per 10 seconds.');
      } else if (e.status === 422) {
        setError(`Not sent: ${e.details?.reason ? String(e.details.reason) : 'the message breaks the chat rules'}. Keep it about the cricket.`);
      } else setError(e.message);
    } finally {
      setSending(false);
    }
  }

  return (
    <form className="chat-form dc-composer" onSubmit={submit}>
      <div className="dc-input">
        <label htmlFor="chat-input" className="sr-only">Message</label>
        <input
          id="chat-input"
          value={text}
          maxLength={MAX}
          onChange={(e) => {
            setText(e.target.value);
            if (e.target.value) onTyping();
          }}
          placeholder={waitS ? `Wait ${waitS}s…` : `Message #${channel}`}
          autoComplete="off"
          enterKeyHint="send"
          aria-describedby="chat-help"
        />
        <button className="dc-send" disabled={!text.trim() || sending || waitS > 0} aria-label="Send">
          {waitS ? `${waitS}s` : sending ? '…' : 'Send'}
        </button>
      </div>
      <p id="chat-help" className={`help ${error ? 'error' : ''}`} role={error ? 'alert' : undefined}>
        {error ?? `${text.length}/${MAX} · AI-moderated · 5 messages per 10 s`}
      </p>
    </form>
  );
}

// ---------- call
function Video({ stream, muted, mirror }: { stream: MediaStream | null; muted?: boolean; mirror?: boolean }) {
  const ref = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    if (ref.current && ref.current.srcObject !== stream) ref.current.srcObject = stream;
  }, [stream]);
  return <video ref={ref} autoPlay playsInline muted={muted} className={mirror ? 'mirror' : ''} />;
}

function Tile({ name, stream, cam, muted, speaking, me, status }: { name: string; stream: MediaStream | null; cam: boolean; muted: boolean; speaking: boolean; me?: boolean; status?: CallPeer['status'] }) {
  const showVideo = cam && !!stream?.getVideoTracks().length;
  return (
    <div className={`dc-tile${speaking ? ' speaking' : ''}${showVideo ? '' : ' novideo'}`}>
      <Video stream={stream} muted={me} mirror={me} />
      {!showVideo && <div className="dc-tile-av"><Avatar name={name} size={56} ring={speaking} /></div>}
      <div className="dc-tile-name">
        {muted && <span className="dc-tile-muted" aria-label="muted">{I.micOff}</span>}
        {name}{me ? ' (you)' : ''}
      </div>
      {status === 'connecting' && <div className="dc-tile-status">Connecting…</div>}
      {status === 'failed' && <div className="dc-tile-status bad">Couldn't connect. Their network blocks direct calls.</div>}
    </div>
  );
}

function CallStage({ call, me, onLeave, label }: { call: MeshCall; me: string; onLeave: () => void; label: string | null }) {
  useCall(call);
  const peers = [...call.peers.values()];
  const n = peers.length + 1;
  return (
    <div className="dc-stage" data-n={Math.min(n, 6)}>
      {label && <p className="dc-stage-label">Call in #{label}</p>}
      <div className="dc-tiles">
        <Tile name={me} stream={call.local} cam={call.cam} muted={call.muted} speaking={call.localSpeaking} me />
        {peers.map((p) => <Tile key={p.peerId} name={p.name} stream={p.stream} cam={p.cam} muted={p.muted} speaking={p.speaking} status={p.status} />)}
      </div>
      {peers.length === 0 && <p className="dc-stage-wait">Waiting for others to join… share the channel so friends can hop in.</p>}
      <div className="dc-controls">
        <button className={`dc-ctl${call.muted ? ' off' : ''}`} onClick={() => call.toggleMute()} aria-pressed={call.muted} aria-label={call.muted ? 'Unmute' : 'Mute'} title={call.muted ? 'Unmute' : 'Mute'}>
          {call.muted ? I.micOff : I.mic}
        </button>
        {call.hasVideo && (
          <button className={`dc-ctl${call.cam ? '' : ' off'}`} onClick={() => call.toggleCam()} aria-pressed={!call.cam} aria-label={call.cam ? 'Turn camera off' : 'Turn camera on'} title={call.cam ? 'Camera off' : 'Camera on'}>
            {call.cam ? I.cam : I.camOff}
          </button>
        )}
        <button className="dc-ctl hang" onClick={onLeave} aria-label="Leave call" title="Leave call">{I.hang}</button>
      </div>
    </div>
  );
}

// ---------- modals
function Modal({ title, children, onClose }: { title: string; children: React.ReactNode; onClose: () => void }) {
  useEffect(() => {
    const k = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    addEventListener('keydown', k);
    return () => removeEventListener('keydown', k);
  }, [onClose]);
  return (
    <div className="dc-modal-wrap" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="dc-modal" role="dialog" aria-modal="true" aria-label={title}>
        <h3>{title}</h3>
        {children}
      </div>
    </div>
  );
}

function CreateLobby({ matchId, onClose, onDone }: { matchId: string; onClose: () => void; onDone: (r: Room) => void }) {
  const [name, setName] = useState('');
  const [vis, setVis] = useState<'invite' | 'public'>('invite');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [made, setMade] = useState<Room | null>(null);
  const [copied, setCopied] = useState(false);

  if (made) {
    const link = made.inviteCode ? inviteLink(made.inviteCode) : '';
    return (
      <Modal title="Lobby ready" onClose={() => onDone(made)}>
        <p className="dc-modal-sub">Send this link to friends. Anyone with it can join <b>{made.name}</b>.</p>
        <div className="dc-code">
          <input readOnly value={link} onFocus={(e) => e.currentTarget.select()} aria-label="Invite link" />
          <button className="dc-btn dc-btn-primary" onClick={() => { void navigator.clipboard?.writeText(link).then(() => setCopied(true)); }}>{copied ? 'Copied' : 'Copy'}</button>
        </div>
        <p className="dc-modal-sub">Or share the code <b className="mono">{made.inviteCode}</b></p>
        <div className="dc-modal-actions"><button className="dc-btn dc-btn-primary" onClick={() => onDone(made)}>Open lobby</button></div>
      </Modal>
    );
  }

  return (
    <Modal title="Create a lobby" onClose={onClose}>
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          if (!name.trim()) return;
          setBusy(true);
          setErr(null);
          try {
            const { room } = await api.createRoom(matchId, name.trim(), vis);
            setMade(room);
          } catch (e) {
            setErr((e as Error).message);
          } finally {
            setBusy(false);
          }
        }}
      >
        <label className="dc-label" htmlFor="lobby-name">Lobby name</label>
        <input id="lobby-name" className="dc-field" value={name} maxLength={40} autoFocus onChange={(e) => setName(e.target.value)} placeholder="Sunday watch party" />
        <p className="dc-label">Who can join</p>
        <div className="dc-vis">
          <label className={vis === 'invite' ? 'on' : ''}>
            <input type="radio" name="vis" checked={vis === 'invite'} onChange={() => setVis('invite')} />
            <span>{I.lock}</span><b>Invite only</b><small>Friends with the link</small>
          </label>
          <label className={vis === 'public' ? 'on' : ''}>
            <input type="radio" name="vis" checked={vis === 'public'} onChange={() => setVis('public')} />
            <span>{I.hash}</span><b>Public</b><small>Listed for all fans</small>
          </label>
        </div>
        {err && <p className="help error" role="alert">{err}</p>}
        <div className="dc-modal-actions">
          <button type="button" className="dc-btn" onClick={onClose}>Cancel</button>
          <button className="dc-btn dc-btn-primary" disabled={busy || !name.trim()}>{busy ? 'Creating…' : 'Create'}</button>
        </div>
      </form>
    </Modal>
  );
}

function JoinLobby({ onClose, onDone }: { onClose: () => void; onDone: (r: Room) => void }) {
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  return (
    <Modal title="Join a lobby" onClose={onClose}>
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          let c = code.trim();
          try { c = new URL(c).searchParams.get('join') ?? c; } catch { /* a bare code */ }
          if (!c) return;
          setBusy(true);
          setErr(null);
          try {
            const { room } = await api.joinRoom(c.toUpperCase());
            onDone(room);
          } catch (e) {
            const x = e as ApiError;
            setErr(x.status === 404 ? 'No lobby with that code.' : x.message);
          } finally {
            setBusy(false);
          }
        }}
      >
        <p className="dc-modal-sub">Paste an invite link or code from a friend.</p>
        <label className="dc-label" htmlFor="lobby-code">Invite link or code</label>
        <input id="lobby-code" className="dc-field" value={code} autoFocus onChange={(e) => setCode(e.target.value)} placeholder="e.g. 7KQ2M9XWPA" />
        {err && <p className="help error" role="alert">{err}</p>}
        <div className="dc-modal-actions">
          <button type="button" className="dc-btn" onClick={onClose}>Cancel</button>
          <button className="dc-btn dc-btn-primary" disabled={busy || !code.trim()}>{busy ? 'Joining…' : 'Join'}</button>
        </div>
      </form>
    </Modal>
  );
}
