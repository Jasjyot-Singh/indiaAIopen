# Krikbuzz Live

A real-time cricket match centre: a sequenced ball-by-ball feed over WebSockets with gap-free reconnect replay, per-over predictions with a live leaderboard, moderated fan chat, and grounded AI commentary. An always-live demo match (`demo`) is driven by a built-in simulator, looping forever.

**Live API:** https://krikbuzz-live-js.fly.dev (health: `/api/health`, WebSocket: `wss://krikbuzz-live-js.fly.dev/ws?matchId=demo`)

> Status: **Day 1 complete (backend, deployed)**. The web client, Ask-the-match, innings summary and bonus features land on Day 2. See [Feature status](#feature-status).

## Quick start (local)

Requirements: Node 20+, Docker.

```bash
docker compose up -d                 # Postgres on :5433, Redis on :6380
cd server
cp .env.example .env                 # then set JWT_SECRET and ADMIN_PASSWORD
npm install
npm run dev                          # http://localhost:8080
```

The schema is created and the demo match seeded at boot. The simulator starts bowling immediately (one ball every `SIM_INTERVAL_MS`, max 3000).

Run two instances to see Redis fan-out and leader election:

```bash
INSTANCE_ID=a PORT=8080 npm run dev
INSTANCE_ID=b PORT=8081 npm run dev
curl localhost:8080/api/health/details   # one of them reports "leader": true
```

### Tests

```bash
docker compose exec postgres psql -U krikbuzz -c "CREATE DATABASE krikbuzz_test"   # once, from the repo root
cd server
npm test                                               # 134 unit + integration tests
REDIS_TEST_URL=redis://localhost:6380/1 npm test       # + 4 two-instance Redis tests
npm run load-test -- --url http://localhost:8080 --clients 50 --duration 30 --reconnect 10
```

## Environment

See [`server/.env.example`](server/.env.example). Without an LLM key the app still works fully: commentary uses templates and chat moderation uses the local filter only.

| Variable | Purpose |
|---|---|
| `DATABASE_URL` | Postgres (Neon in production) |
| `REDIS_URL` | Redis (Upstash in production). Optional for one instance; required for 2+ |
| `JWT_SECRET` | 32+ random characters |
| `ADMIN_EMAIL` / `ADMIN_PASSWORD` | The only way an admin account is created |
| `SIM_INTERVAL_MS`, `SIM_OVERS` | Simulator cadence (≤ 3000 ms) and overs per innings |
| `GROQ_API_KEY`, `GROQ_MODEL`, `GROQ_MODERATION_MODEL` | LLM for commentary and moderation (separate models, so separate rate limits) |
| `LLM_RPM`, `LLM_DAILY_CAP` | Shared budgets so the forever-running match can't exhaust the quota |

## Test logins

| Role | Email | Password |
|---|---|---|
| Fan | sign up in the app (every signup is a fan) | |
| Admin | set via `ADMIN_EMAIL` / `ADMIN_PASSWORD` on the server | shared privately with evaluators |

## API contract

| Method | Path | Notes |
|---|---|---|
| GET | `/api/health` | `{ "status": "ok" }` |
| POST | `/api/auth/signup` | `{email,password,name}` → `{token,user}` (201), 409 if taken |
| POST | `/api/auth/login` | `{email,password}` → `{token,user}`, 401 on bad credentials, 429 after 10 tries/min |
| GET | `/api/matches` | list with latest score |
| GET | `/api/matches/:id` | score, full scorecard for the current match cycle, open prediction window |
| GET | `/api/matches/:id/balls?since=<seq>` | `{ balls: [...] }`, every ball after `seq`, ascending |
| WS | `/ws?matchId=<id>&since=<seq>` | `hello`, then missed balls in order, `replay_complete`, then live messages |
| POST | `/api/matches/:id/predictions` | `{innings,over,bucket}` bucket `0-5`, `6-10`, `11+`. 201; 409 locked or duplicate; 422 not open yet |
| GET | `/api/matches/:id/predictions/me` | your predictions and points |
| GET | `/api/matches/:id/leaderboard` | `{leaderboard, me}` |
| GET/POST | `/api/matches/:id/chat` | POST `{text}`: 201; 429 (5 per 10 s); 422 blocked by moderation |
| POST | `/api/matches/:id/simulate` | **admin only**: `{action: step | pause | resume | reset | speed, intervalMs?}` |

WebSocket message types: `ball` (with increasing integer `seq`), `commentary`, `over_locked`, `over_result`, `leaderboard`, `chat`, `innings_end`, `presence`, `hello`, `replay_complete`, `pong`.

## Feature status

| | Feature | Status | How it's verified |
|---|---|---|---|
| M1 | Auth, fan/admin roles enforced on the server | ✅ | `test/auth.test.ts`: role from DB not token, forged/elevated tokens rejected |
| M2 | Sequenced balls, scoreboard correct to the ball | ✅ | `test/engine.test.ts` cross-checks the simulator against an independent scorecard over 300 random matches |
| M3 | WS fan-out < 1 s, reconnect replay in order | ✅ | `test/ws.test.ts` (incl. a forced race during replay); load test: 200 clients, p99 10 ms, 0 missed |
| M4 | Predictions: lock at first ball, one per over, 10/3 scoring, live leaderboard | ✅ | `test/predictions.test.ts` (incl. 10 parallel duplicates, racing the ball) |
| M5 | Chat: realtime, 5/10 s rate limit, AI moderation 422 | ✅ | `test/chat.test.ts`, live check against Groq |
| M6a | AI commentary per ball, never blocking, grounded | ✅ | number verifier + template fallback, `test/ai-unit.test.ts` |
| M6b | Ask the match | ⏳ Day 2 | |
| M7 | Mobile UI, states, a11y | ⏳ Day 2 | |
| G1 | 2 instances over Redis pub/sub | ✅ | `test/redis-scale.test.ts`: cross-instance fan-out, shared rate limit, leader failover < 7 s |
| G2 | AI innings summary | ⏳ Day 2 | |
| Bonus | Push for wickets, offline PWA, voice Ask | ⏳ Day 2 | |

## Measured results

Live, from India against the deployed app (2 Fly machines in Singapore, Upstash Redis in Mumbai, Neon Postgres):

```
load test: 50 clients -> https://krikbuzz-live-js.fly.dev | 30 s | 10 clients dropped for 5 s and reconnected with ?since=
latency p50 87 ms · p95 111 ms · p99 113 ms · max 635 ms · within 1 s: 100%
missed balls 0 · duplicates 0 · out of order 0
```

Local, 2 instances + Redis:

```
load test: 200 clients -> :8080, :8081 | 20 s | 20 clients dropped for 5 s and reconnected with ?since=
latency p50 3 ms · p95 6 ms · p99 10 ms · max 11 ms · within 1 s: 100%
missed balls 0 · duplicates 0 · out of order 0
```

## Deployment

| Piece | Where | Why |
|---|---|---|
| API + WebSocket hub + simulator | Fly.io, 2 × shared-cpu 256 MB, region `sin` | Always-on processes (the match never stops), persistent WebSockets, 2 instances for G1. `bom` is closed to new machines; Singapore is ~55 ms from Mumbai |
| Pub/sub, leader lock, rate limits | Upstash Redis (Mumbai, TLS) | Shared state across instances |
| Database | Neon Postgres | Users, balls, predictions, chat |
| LLM | Groq free tier (`gpt-oss-20b` commentary, `gpt-oss-safeguard-20b` moderation) | Separate models = separate rate limits; daily caps per purpose; template fallback when the free quota is used up |

```bash
cd server
fly secrets set DATABASE_URL=... REDIS_URL=rediss://... JWT_SECRET=... ADMIN_EMAIL=... ADMIN_PASSWORD=... GROQ_API_KEY=...
fly deploy
```

## AI usage log

- **Tools:** Claude Code (AI pair programmer) for scaffolding, first drafts of modules and tests, and the research behind feature choices.
- **Where I checked and changed AI output:**
  - The reconnect algorithm: verified the subscribe-before-replay order with a test that deliberately slows the replay query while balls are bowled.
  - Prediction locking: found that Postgres `now()` is the transaction start time, which made "accepted before the first ball" impossible to verify; switched both inserts to `clock_timestamp()` taken under the row lock.
  - Moderation: the first normaliser turned "shot!" into "shoti" and would have blocked "bc" (because) and "chod do" (leave it). Narrowed leetspeak to tokens with letters and dropped ambiguous words.
  - LLM: the default model had been retired (HTTP 404, hidden by the template fallback). Added health stats so failures are visible, moved to `gpt-oss-20b`, and gave moderation its own model after commentary traffic caused 429s that let a hateful message through.
  - Reconnect latency on the live deployment: replay read Neon in several ~250 ms round trips, so live balls for reconnecting fans arrived ~1.1 s late (load test FAIL at p99). Added an in-memory window of the last 2000 balls per instance; live p99 dropped to 113 ms.
  - Commentary: live output called the first innings "the chase" and credited catches to the bowler; the prompt facts now state the innings phase and that the fielder is unknown.
- **Where AI is used at runtime:** commentary (one line per ball, from that ball's data only, numbers verified), chat moderation tier 2. Never in the scoreboard maths, auth, or prediction scoring.

## Repository layout

```
server/src
  config.ts        env validation
  db/              schema (applied at boot), pool, seed
  infra/store.ts   Redis or in-memory: pub/sub, leader lock, rate limits, presence
  auth/            bcrypt + JWT, role checks against the DB
  sim/             pure engine (seeded RNG) + simulator (leader lock, epoch fencing)
  score/           pure scorecard function
  ws/hub.ts        fan-out + gap-free replay
  predictions/     window rules, locking, idempotent scoring, leaderboard
  chat/            rate limit, two-tier moderation
  ai/              LLM client (fallback, budgets, cooldowns), grounded commentary
  live/            post-ball side effects (scoring, commentary queue, pruning)
server/test        unit + integration tests (real Postgres)
server/scripts     load test
```
