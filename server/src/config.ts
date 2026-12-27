import { z } from 'zod';
import { randomUUID } from 'node:crypto';

const bool = z
  .string()
  .optional()
  .transform((v) => (v === undefined ? undefined : ['1', 'true', 'yes'].includes(v.toLowerCase())));

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(0).max(65535).default(8080), // 0 = random (tests)
  CORS_ORIGIN: z.string().default('http://localhost:5173'),
  DATABASE_URL: z.string().min(1, 'DATABASE_URL is required'),
  REDIS_URL: z.string().optional().transform((v) => (v ? v : undefined)),
  JWT_SECRET: z.string().min(32, 'JWT_SECRET must be at least 32 characters'),
  ADMIN_EMAIL: z.string().email().optional(),
  ADMIN_PASSWORD: z.string().min(8).optional(),
  // Optional second admin for graders (published in the README); the owner's admin stays private.
  EVALUATOR_EMAIL: z.string().email().optional(),
  EVALUATOR_PASSWORD: z.string().min(8).optional(),
  SIM_AUTOSTART: bool.prefault('true'),
  // The brief requires at least one ball every 3 s.
  SIM_INTERVAL_MS: z.coerce.number().int().min(200).max(3000).default(2500),
  SIM_OVERS: z.coerce.number().int().min(1).max(20).default(5),
  // What the demo match plays: 'simulated' (fictional, random) or a recorded real match, e.g. 'ind-pak-2022'.
  SIM_SOURCE: z.string().default('simulated'),
  GROQ_API_KEY: z.string().optional(),
  GROQ_MODEL: z.string().default('openai/gpt-oss-20b'),
  // Separate model (and so a separate provider rate limit) for chat moderation.
  GROQ_MODERATION_MODEL: z.string().default('openai/gpt-oss-safeguard-20b'),
  // Groq rate-limits per model (the free tier allows 100 requests/day each), so generation falls
  // back through these when the main model is out of quota. Comma-separated; empty for none.
  GROQ_FALLBACK_MODELS: z.string().default('openai/gpt-oss-120b,qwen/qwen3.8-27b'),
  OPENROUTER_API_KEY: z.string().optional(),
  OPENROUTER_MODEL: z.string().default('meta-llama/llama-3.1-8b-instruct'),
  // Budgets so a forever-running simulator can't exhaust a provider quota.
  LLM_RPM: z.coerce.number().int().positive().default(28),
  LLM_DAILY_CAP: z.coerce.number().int().positive().default(10000),
  // Share of the daily generation cap that ball commentary may use (0 = templates only, so the whole
  // budget is kept for fans' questions and summaries).
  LLM_COMMENTARY_SHARE: z.coerce.number().min(0).max(1).default(0.6),
  INSTANCE_ID: z.string().optional(),
  // Web Push (wicket alerts). Optional: without keys the feature reports itself disabled.
  VAPID_PUBLIC_KEY: z.string().optional().transform((v) => v || undefined),
  VAPID_PRIVATE_KEY: z.string().optional().transform((v) => v || undefined),
  VAPID_SUBJECT: z.string().default('https://krikbuzz-live-js.fly.dev'),
  // Built web client to serve from the same origin (optional; the API works without it).
  WEB_DIST: z.string().optional(),
  // Capacity (see ARCHITECTURE.md "Built for a stadium"). Live sockets one instance accepts before
  // asking fans to retry elsewhere, and how many bcrypt jobs run / wait at once.
  WS_MAX_CONNECTIONS: z.coerce.number().int().positive().default(9500),
  HASH_CONCURRENCY: z.coerce.number().int().positive().default(2),
  HASH_QUEUE: z.coerce.number().int().min(0).default(200),
});

export type Config = z.infer<typeof schema> & { INSTANCE_ID: string; corsOrigins: string[] };

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  // An empty line in .env (e.g. ADMIN_PASSWORD= copied from .env.example) means "not set".
  const clean: Record<string, string | undefined> = Object.fromEntries(Object.entries(env).filter(([, v]) => v !== ''));
  // On Render the public URL is known only after the service exists: use it as the app's own origin.
  if (clean.RENDER_EXTERNAL_URL) {
    clean.CORS_ORIGIN ??= clean.RENDER_EXTERNAL_URL;
    clean.VAPID_SUBJECT ??= clean.RENDER_EXTERNAL_URL;
  }
  const parsed = schema.safeParse(clean);
  if (!parsed.success) {
    const msg = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('\n  ');
    throw new Error(`Invalid configuration:\n  ${msg}`);
  }
  const c = parsed.data;
  return {
    ...c,
    INSTANCE_ID: c.INSTANCE_ID || process.env.FLY_MACHINE_ID || `local-${randomUUID().slice(0, 8)}`,
    corsOrigins: c.CORS_ORIGIN.split(',').map((s) => s.trim()).filter(Boolean),
  };
}
