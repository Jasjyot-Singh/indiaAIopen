import type { Store } from '../infra/store.js';

export interface CompleteOptions {
  system: string;
  user: string;
  maxTokens?: number;
  temperature?: number;
  timeoutMs?: number;
  json?: boolean;
  /** Budget bucket; lets low-priority work (commentary) be shed before chat moderation. */
  purpose: 'commentary' | 'moderation' | 'ask' | 'summary';
}

export interface LlmStats {
  ok: number;
  failed: number;
  shed: number; // refused by our own budget, no network call
  lastError: string | null;
  lastErrorAt: string | null;
}

export interface Llm {
  readonly enabled: boolean;
  complete(opts: CompleteOptions): Promise<string>;
  stats?(): LlmStats & { providers: string[] };
}

export class LlmUnavailable extends Error {}

/** Provider error text can carry account ids (Groq 429s name the organization), keys or emails. */
export function redactError(msg: string | null): string | null {
  if (!msg) return msg;
  return msg
    .replace(/\borg_[A-Za-z0-9]+/g, 'org_***')
    .replace(/\b(?:gsk|sk|pk|rk|key)[-_][A-Za-z0-9_-]{6,}/gi, '***')
    .replace(/[^\s@]+@[^\s@]+\.[a-z]{2,}/gi, '***')
    .replace(/https?:\/\/\S+/g, '<url>')
    .slice(0, 160);
}

const isReasoningModel = (model: string) => /gpt-oss|qwen3|deepseek-r1/i.test(model);

interface Provider {
  name: string;
  url: string;
  key: string;
  model: string;
  /** Optional dedicated model for moderation: providers rate-limit per model, so chat safety
   *  never competes with commentary for quota. */
  moderationModel?: string;
}

class ProviderError extends Error {
  constructor(message: string, public retryAfterMs?: number) {
    super(message);
  }
}

/**
 * OpenAI-compatible chat client with provider fallback (Groq -> OpenRouter),
 * a hard timeout, and shared per-minute / per-day budgets so a forever-running
 * simulator can't exhaust the free tier or run up a bill.
 */
export class HttpLlm implements Llm {
  readonly enabled: boolean;
  private s: LlmStats = { ok: 0, failed: 0, shed: 0, lastError: null, lastErrorAt: null };
  private cooldownUntil = new Map<string, number>(); // provider:model -> epoch ms

  stats() {
    // Shown on the public /api/health/details: keep the kind of failure, never provider account details.
    return { ...this.s, lastError: redactError(this.s.lastError), providers: this.providers.map((p) => `${p.name}:${p.model}${p.moderationModel ? ` (moderation: ${p.moderationModel})` : ''}`) };
  }

  constructor(
    private providers: Provider[],
    private store: Store,
    private limits: { rpm: number; daily: number; commentaryShare?: number },
  ) {
    this.enabled = providers.length > 0;
  }

  async complete(o: CompleteOptions): Promise<string> {
    if (!this.enabled) throw new LlmUnavailable('no provider configured');
    const day = new Date().toISOString().slice(0, 10);
    // Commentary is the lowest priority: it may use at most half the generation rate and 60% of
    // the daily generation cap, so fans' Ask questions and innings summaries always have quota left.
    // Checked first, so shed commentary doesn't consume the shared budget.
    if (o.purpose === 'commentary') {
      const share = this.limits.commentaryShare ?? 0.6;
      if (share <= 0) {
        this.s.shed++;
        throw new LlmUnavailable('AI commentary is off');
      }
      const c = await this.store.hitRateLimit('llm:rpm:commentary', Math.max(1, Math.floor(this.limits.rpm * 0.35)), 60_000);
      if (!c.allowed || (await this.store.incr(`llm:day:commentary:${day}`)) > Math.floor(this.limits.daily * share)) {
        this.s.shed++;
        throw new LlmUnavailable('commentary budget exhausted');
      }
    }
    // Moderation keeps a reserved share of the per-minute budget.
    const rpm = o.purpose === 'moderation' ? this.limits.rpm : Math.max(1, Math.floor(this.limits.rpm * 0.7));
    const rl = await this.store.hitRateLimit(`llm:rpm:${o.purpose === 'moderation' ? 'mod' : 'gen'}`, rpm, 60_000);
    if (!rl.allowed) {
      this.s.shed++;
      throw new LlmUnavailable('rate budget exhausted');
    }
    // Separate daily caps: commentary can never consume moderation's (free-tier) quota.
    if ((await this.store.incr(`llm:day:${o.purpose === 'moderation' ? 'mod' : 'gen'}:${day}`)) > this.limits.daily) {
      this.s.shed++;
      throw new LlmUnavailable('daily budget exhausted');
    }

    let lastErr: unknown;
    for (const p of this.providers) {
      const model = o.purpose === 'moderation' && p.moderationModel ? p.moderationModel : p.model;
      const key = `${p.name}:${model}`;
      if ((this.cooldownUntil.get(key) ?? 0) > Date.now()) {
        lastErr = new Error(`${key} cooling down after 429`);
        continue;
      }
      try {
        const out = await this.call(p, model, o);
        this.s.ok++;
        return out;
      } catch (err) {
        lastErr = err;
        if (err instanceof ProviderError && err.retryAfterMs) this.cooldownUntil.set(key, Date.now() + err.retryAfterMs);
        const msg = `${p.name}: ${(err as Error).name === 'AbortError' ? 'timeout' : (err as Error).message}`;
        // Callers fall back silently, so make failures visible here (at most one log line per 30 s).
        if (!this.s.lastErrorAt || Date.now() - Date.parse(this.s.lastErrorAt) > 30_000) console.warn(`[llm] ${o.purpose} failed: ${msg}`);
        this.s.lastError = msg;
        this.s.lastErrorAt = new Date().toISOString();
      }
    }
    this.s.failed++;
    throw new LlmUnavailable(`all providers failed: ${(lastErr as Error)?.message}`);
  }

  private async call(p: Provider, model: string, o: CompleteOptions): Promise<string> {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), o.timeoutMs ?? 3000);
    try {
      const res = await fetch(p.url, {
        method: 'POST',
        signal: ctrl.signal,
        headers: { 'content-type': 'application/json', authorization: `Bearer ${p.key}` },
        body: JSON.stringify({
          model,
          temperature: o.temperature ?? 0.7,
          // Reasoning models (gpt-oss) spend tokens thinking before answering: keep effort low,
          // hide the reasoning, and leave headroom so the visible answer isn't cut off.
          ...(isReasoningModel(model) ? { reasoning_effort: 'low', include_reasoning: false } : {}),
          max_tokens: (o.maxTokens ?? 120) + (isReasoningModel(model) ? 300 : 0),
          ...(o.json ? { response_format: { type: 'json_object' } } : {}),
          messages: [
            { role: 'system', content: o.system },
            { role: 'user', content: o.user },
          ],
        }),
      });
      if (res.status === 429) {
        const ra = Number(res.headers.get('retry-after'));
        throw new ProviderError(`${p.name} HTTP 429`, Number.isFinite(ra) && ra > 0 ? Math.min(ra, 3600) * 1000 : 20_000);
      }
      if (!res.ok) throw new ProviderError(`${p.name} HTTP ${res.status}`);
      const data = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> };
      const text = data.choices?.[0]?.message?.content?.trim();
      if (!text) throw new Error(`${p.name} empty response`);
      return cleanText(text);
    } finally {
      clearTimeout(timer);
    }
  }
}

// Some models emit typographic spaces, or their UTF-8 bytes read as cp1252 ("â€¯" for a narrow
// no-break space). Fans should never see that: map both back to plain characters.
const MOJIBAKE: Array<[string, string]> = [
  ['\u00e2\u20ac\u00af', ' '], ['\u00e2\u20ac\u2030', ' '], ['\u00e2\u20ac\u2122', "'"], ['\u00e2\u20ac\u02dc', "'"],
  ['\u00e2\u20ac\u0153', '"'], ['\u00e2\u20ac\u009d', '"'], ['\u00e2\u20ac\u201c', '-'], ['\u00e2\u20ac\u201d', '-'], ['\u00c2\u00a0', ' '],
];
export function cleanText(s: string): string {
  let out = s;
  for (const [bad, good] of MOJIBAKE) out = out.split(bad).join(good);
  return out.replace(/[\u00a0\u2007\u2009\u200a\u202f]/g, ' ').replace(/[\u200b\u2060\ufeff]/g, '').replace(/ {2,}/g, ' ');
}

export function createLlm(
  cfg: {
    GROQ_API_KEY?: string; GROQ_MODEL: string; GROQ_MODERATION_MODEL?: string; GROQ_FALLBACK_MODELS?: string; LLM_COMMENTARY_SHARE?: number;
    OPENROUTER_API_KEY?: string; OPENROUTER_MODEL: string; LLM_RPM: number; LLM_DAILY_CAP: number;
  },
  store: Store,
): Llm {
  const providers: Provider[] = [];
  const groqUrl = 'https://api.groq.com/openai/v1/chat/completions';
  if (cfg.GROQ_API_KEY) {
    providers.push({ name: 'groq', url: groqUrl, key: cfg.GROQ_API_KEY, model: cfg.GROQ_MODEL, moderationModel: cfg.GROQ_MODERATION_MODEL || undefined });
    // Per-model quotas: each fallback model is its own budget on the same key.
    for (const model of (cfg.GROQ_FALLBACK_MODELS ?? '').split(',').map((m) => m.trim()).filter((m) => m && m !== cfg.GROQ_MODEL))
      providers.push({ name: 'groq', url: groqUrl, key: cfg.GROQ_API_KEY, model });
  }
  if (cfg.OPENROUTER_API_KEY) providers.push({ name: 'openrouter', url: 'https://openrouter.ai/api/v1/chat/completions', key: cfg.OPENROUTER_API_KEY, model: cfg.OPENROUTER_MODEL });
  return new HttpLlm(providers, store, { rpm: cfg.LLM_RPM, daily: cfg.LLM_DAILY_CAP, commentaryShare: cfg.LLM_COMMENTARY_SHARE });
}
