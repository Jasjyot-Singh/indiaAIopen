import { useEffect, useRef, useState } from 'react';
import { api, ApiError } from '../api';
import type { LiveStore } from '../live';
import { useLive } from '../live';
import type { AskResult } from '../types';

const SUGGESTIONS = ["What's the score?", 'Explain the match so far', 'What do they need?', 'Who is the top scorer?', 'Best bowler so far?', 'How many sixes?', 'How did the last wicket fall?'];

interface QA {
  id: number;
  q: string;
  a?: AskResult;
  error?: string;
}

// Web Speech API (Chrome/Edge/Safari). Typed loosely: it is not in TS's DOM lib.
type Recognition = { lang: string; interimResults: boolean; maxAlternatives: number; start(): void; abort(): void; onresult: ((e: any) => void) | null; onerror: ((e: any) => void) | null; onend: (() => void) | null };
const SpeechRec: (new () => Recognition) | undefined = (window as any).SpeechRecognition ?? (window as any).webkitSpeechRecognition;

const SOURCE_LABEL: Record<AskResult['source'], string> = {
  rules: 'From the live scorecard',
  ai: 'AI answer · every number verified',
  facts: 'Showing the live facts',
  refusal: 'Not answerable from match data',
};

export function Ask({ store }: { store: LiveStore }) {
  const [q, setQ] = useState('');
  const [items, setItems] = useState<QA[]>([]);
  const [busy, setBusy] = useState(false);
  const [lang, setLang] = useState<'en-IN' | 'hi-IN'>('en-IN');
  const [listening, setListening] = useState(false);
  const [speak, setSpeak] = useState(false);
  const [voiceError, setVoiceError] = useState<string | null>(null);
  const rec = useRef<Recognition | null>(null);
  const nextId = useRef(1);
  const inputRef = useRef<HTMLInputElement>(null);
  const recorded = useLive(store, (s) => s.match?.source?.kind === 'recorded');
  const example = recorded ? 'e.g. How many runs has Virat Kohli scored?' : 'e.g. How many runs has Arjun Mehta scored?';

  useEffect(() => () => rec.current?.abort(), []);

  async function ask(question: string) {
    const text = question.trim();
    if (!text || busy) return;
    const id = nextId.current++;
    setItems((l) => [{ id, q: text }, ...l].slice(0, 10));
    setQ('');
    setBusy(true);
    try {
      const a = await api.ask(store.state.matchId, text);
      setItems((l) => l.map((x) => (x.id === id ? { ...x, a } : x)));
      if (speak && 'speechSynthesis' in window) {
        const u = new SpeechSynthesisUtterance(a.answer);
        u.lang = /[\u0900-\u097F]/.test(a.answer) ? 'hi-IN' : 'en-IN';
        speechSynthesis.cancel();
        speechSynthesis.speak(u);
      }
    } catch (err) {
      const e = err as ApiError;
      setItems((l) => l.map((x) => (x.id === id ? { ...x, error: e.status === 429 ? 'Too many questions. Try again in a minute.' : e.message } : x)));
    } finally {
      setBusy(false);
    }
  }

  function listen() {
    if (!SpeechRec) return;
    if (listening) {
      rec.current?.abort();
      return;
    }
    setVoiceError(null);
    const r = new SpeechRec();
    r.lang = lang;
    r.interimResults = false;
    r.maxAlternatives = 1;
    r.onresult = (e) => {
      const said = e.results?.[0]?.[0]?.transcript ?? '';
      if (said) {
        setQ(said);
        void ask(said);
      }
    };
    r.onerror = (e) => setVoiceError(e.error === 'not-allowed' ? 'Microphone permission was denied.' : e.error === 'no-speech' ? "Didn't catch that. Try again." : 'Voice input failed.');
    r.onend = () => setListening(false);
    rec.current = r;
    setListening(true);
    r.start();
  }

  return (
    <section className="card ask" aria-labelledby="ask-h">
      <h2 id="ask-h">Ask the match</h2>
      <p className="muted small">Answers come only from this match's live data. Every number comes with its receipt.</p>

      <form
        className="ask-form"
        onSubmit={(e) => {
          e.preventDefault();
          void ask(q);
        }}
      >
        <label htmlFor="ask-input" className="sr-only">Your question</label>
        <input
          id="ask-input"
          ref={inputRef}
          value={q}
          maxLength={300}
          onChange={(e) => setQ(e.target.value)}
          placeholder={lang === 'hi-IN' ? 'स्कोर क्या है?' : example}
          autoComplete="off"
          enterKeyHint="send"
        />
        {SpeechRec && (
          <button type="button" className={`btn icon ${listening ? 'listening' : ''}`} onClick={listen} aria-pressed={listening} aria-label={listening ? 'Stop listening' : `Ask by voice (${lang === 'hi-IN' ? 'Hindi' : 'English'})`}>
            <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><path fill="currentColor" d="M12 14a3 3 0 0 0 3-3V5a3 3 0 0 0-6 0v6a3 3 0 0 0 3 3Zm5-3a5 5 0 0 1-10 0H5a7 7 0 0 0 6 6.92V21h2v-3.08A7 7 0 0 0 19 11h-2Z" /></svg>
          </button>
        )}
        <button className="btn btn-primary" disabled={!q.trim() || busy}>{busy ? '…' : 'Ask'}</button>
      </form>

      <div className="ask-options">
        {SpeechRec && (
          <div role="group" aria-label="Voice language" className="seg">
            <button type="button" aria-pressed={lang === 'en-IN'} onClick={() => setLang('en-IN')}>EN</button>
            <button type="button" aria-pressed={lang === 'hi-IN'} onClick={() => setLang('hi-IN')}>हिं</button>
          </div>
        )}
        {'speechSynthesis' in window && (
          <label className="check">
            <input type="checkbox" checked={speak} onChange={(e) => setSpeak(e.target.checked)} /> Read answers aloud
          </label>
        )}
      </div>
      {voiceError && <p className="note error" role="alert">{voiceError}</p>}
      {listening && <p className="note" role="status">Listening… ask your question.</p>}

      <div className="suggestions" aria-label="Suggested questions">
        {SUGGESTIONS.map((s) => (
          <button key={s} type="button" className="pill" onClick={() => void ask(s)} disabled={busy}>{s}</button>
        ))}
      </div>

      <ol className="qa-list" aria-live="polite">
        {items.map((it) => (
          <li key={it.id} className="qa">
            <p className="q">{it.q}</p>
            {!it.a && !it.error && <p className="a pending" aria-busy="true">Checking the scorecard…</p>}
            {it.error && <p className="a error">{it.error}</p>}
            {it.a && (
              <>
                <p className={`a src-${it.a.source}`}>{it.a.answer}</p>
                <p className="src-label">
                  {it.a.source !== 'refusal' ? '✓ ' : ''}{SOURCE_LABEL[it.a.source]}
                  {it.a.asOf.overs && <span className="muted"> · as of {it.a.asOf.overs} ov, innings {it.a.asOf.innings}</span>}
                </p>
                {it.a.receipts.length > 0 && (
                  <details className="receipts">
                    <summary>Receipts ({it.a.receipts.length})</summary>
                    <ul>
                      {it.a.receipts.map((r) => (
                        <li key={r.id}>
                          <span className="rid">{r.id}</span>
                          <span className="rlabel">{r.label}</span>
                          <span className="rvalue">{r.value}</span>
                        </li>
                      ))}
                    </ul>
                  </details>
                )}
              </>
            )}
          </li>
        ))}
      </ol>
    </section>
  );
}
