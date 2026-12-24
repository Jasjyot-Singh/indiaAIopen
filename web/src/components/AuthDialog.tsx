import { useEffect, useRef, useState } from 'react';
import { ApiError } from '../api';
import { auth } from '../auth';

export function AuthDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [mode, setMode] = useState<'login' | 'signup'>('signup');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fields, setFields] = useState<Record<string, string>>({});

  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) d.showModal();
    if (!open && d.open) d.close();
  }, [open]);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    setFields({});
    try {
      if (mode === 'login') await auth.login(email, password);
      else await auth.signup(email, password, name);
      setPassword('');
      onClose();
    } catch (err) {
      const ae = err as ApiError;
      const f = (ae.details.fields ?? {}) as Record<string, string>;
      setFields(f);
      setError(Object.keys(f).length ? 'Please fix the highlighted fields.' : ae.message);
    } finally {
      setBusy(false);
    }
  }

  const fieldError = (k: string) =>
    fields[k] ? <span className="field-error" id={`${k}-err`}>{fields[k]}</span> : null;

  return (
    <dialog ref={ref} className="dialog" onClose={onClose} aria-labelledby="auth-h">
      <form onSubmit={submit} noValidate>
        <header>
          <h2 id="auth-h">{mode === 'login' ? 'Welcome back' : 'Join the match'}</h2>
          <button type="button" className="btn ghost icon" onClick={onClose} aria-label="Close">✕</button>
        </header>
        <div className="seg wide" role="group" aria-label="Choose">
          <button type="button" aria-pressed={mode === 'signup'} onClick={() => setMode('signup')}>Sign up</button>
          <button type="button" aria-pressed={mode === 'login'} onClick={() => setMode('login')}>Log in</button>
        </div>
        {mode === 'signup' && (
          <label>
            Name
            <input value={name} onChange={(e) => setName(e.target.value)} required maxLength={40} autoComplete="nickname" aria-invalid={!!fields.name} aria-describedby={fields.name ? 'name-err' : undefined} />
            {fieldError('name')}
          </label>
        )}
        <label>
          Email
          <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} required autoComplete="email" aria-invalid={!!fields.email} aria-describedby={fields.email ? 'email-err' : undefined} />
          {fieldError('email')}
        </label>
        <label>
          Password
          <input
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            required
            minLength={mode === 'signup' ? 8 : 1}
            autoComplete={mode === 'login' ? 'current-password' : 'new-password'}
            aria-invalid={!!fields.password}
            aria-describedby={fields.password ? 'password-err' : mode === 'signup' ? 'pw-help' : undefined}
          />
          {fieldError('password') ?? (mode === 'signup' && <span className="help" id="pw-help">At least 8 characters</span>)}
        </label>
        {error && <p className="note error" role="alert">{error}</p>}
        <button className="btn btn-primary wide" disabled={busy}>{busy ? 'Please wait…' : mode === 'login' ? 'Log in' : 'Create account'}</button>
      </form>
    </dialog>
  );
}
