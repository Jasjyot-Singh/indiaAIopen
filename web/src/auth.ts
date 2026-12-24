import { useSyncExternalStore } from 'react';
import { api, tokenStore } from './api';
import type { User } from './types';

const USER_KEY = 'kb:user';

type Listener = () => void;
let user: User | null = (() => {
  try {
    return tokenStore.get() ? (JSON.parse(localStorage.getItem(USER_KEY) ?? 'null') as User | null) : null;
  } catch {
    return null;
  }
})();
const listeners = new Set<Listener>();

function setUser(u: User | null, token?: string | null) {
  user = u;
  if (token !== undefined) tokenStore.set(token);
  if (u) localStorage.setItem(USER_KEY, JSON.stringify(u));
  else localStorage.removeItem(USER_KEY);
  for (const l of listeners) l();
}

export const auth = {
  async login(email: string, password: string) {
    const r = await api.login(email, password);
    setUser(r.user, r.token);
  },
  async signup(email: string, password: string, name: string) {
    const r = await api.signup(email, password, name);
    setUser(r.user, r.token);
  },
  logout() {
    setUser(null, null);
  },
  /** Re-validate a stored token (role changes, expiry). */
  async refresh() {
    if (!tokenStore.get()) return;
    try {
      setUser((await api.me()).user);
    } catch (err) {
      if ((err as { status?: number }).status === 401) setUser(null, null);
    }
  },
};

export function useUser() {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => user,
  );
}
