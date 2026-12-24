import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { api, ApiError } from '../api';
import { useUser } from '../auth';
import type { LiveStore } from '../live';
import { useLive } from '../live';
import { clock } from '../ui';

const MAX = 280;

export function Chat({ store, onSignIn }: { store: LiveStore; onSignIn: () => void }) {
  const user = useUser();
  const messages = useLive(store, (s) => s.chat);
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [cooldownUntil, setCooldownUntil] = useState(0);
  const [now, setNow] = useState(Date.now());
  const listRef = useRef<HTMLOListElement>(null);
  const stick = useRef(true);

  // Countdown while rate limited.
  useEffect(() => {
    if (cooldownUntil <= Date.now()) return;
    const t = setInterval(() => setNow(Date.now()), 250);
    return () => clearInterval(t);
  }, [cooldownUntil]);
  const waitS = Math.max(0, Math.ceil((cooldownUntil - now) / 1000));

  // Keep the view pinned to the newest message unless the fan scrolled up to read.
  useLayoutEffect(() => {
    const el = listRef.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [messages]);

  async function send(e: React.FormEvent) {
    e.preventDefault();
    const t = text.trim();
    if (!t || sending || waitS > 0) return;
    setSending(true);
    setError(null);
    try {
      const { message } = await api.chat(store.state.matchId, t);
      store.addChat(message);
      setText('');
      stick.current = true;
    } catch (err) {
      const e = err as ApiError;
      if (e.status === 429) {
        const ms = Number(e.details.retryAfterMs ?? 3000);
        setCooldownUntil(Date.now() + ms);
        setNow(Date.now());
        setError('Slow down: 5 messages per 10 seconds.');
      } else if (e.status === 422) {
        setError(`Not sent: ${e.details.reason ? String(e.details.reason) : 'the message breaks the chat rules'}. Keep it about the cricket.`);
      } else setError(e.message);
    } finally {
      setSending(false);
    }
  }

  return (
    <section className="card chat" aria-labelledby="chat-h">
      <h2 id="chat-h">Fan chat</h2>
      <ol
        className="chat-list"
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
        {messages.length === 0 && <li className="empty">No messages yet. Say hello!</li>}
        {messages.map((m) => (
          <li key={m.id} className={m.userId === user?.id ? 'mine' : ''}>
            <span className="who">{m.name}</span>
            <span className="text">{m.text}</span>
            <time dateTime={m.createdAt}>{clock(Date.parse(m.createdAt))}</time>
          </li>
        ))}
      </ol>
      {user ? (
        <form className="chat-form" onSubmit={send}>
          <label htmlFor="chat-input" className="sr-only">Message</label>
          <input
            id="chat-input"
            value={text}
            maxLength={MAX}
            onChange={(e) => setText(e.target.value)}
            placeholder={waitS ? `Wait ${waitS}s…` : 'Say something about the game'}
            autoComplete="off"
            enterKeyHint="send"
            aria-describedby="chat-help"
          />
          <button className="btn btn-primary" disabled={!text.trim() || sending || waitS > 0}>
            {waitS ? `${waitS}s` : sending ? '…' : 'Send'}
          </button>
          <p id="chat-help" className={`help ${error ? 'error' : ''}`} role={error ? 'alert' : undefined}>
            {error ?? `${text.length}/${MAX} · AI-moderated · 5 messages per 10 s`}
          </p>
        </form>
      ) : (
        <button className="btn btn-primary wide" onClick={onSignIn}>Sign in to chat</button>
      )}
    </section>
  );
}
