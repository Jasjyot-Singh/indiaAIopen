# Krikbuzz Live

**A real-time cricket match centre with AI, built to stay up when the whole stadium reloads at once.**

[![CI](https://github.com/Jasjyot-Singh/indiaAIopen/actions/workflows/ci.yml/badge.svg)](https://github.com/Jasjyot-Singh/indiaAIopen/actions/workflows/ci.yml)
&nbsp;**Live app:** https://krikbuzz-live-js.fly.dev &nbsp;·&nbsp; [Architecture](ARCHITECTURE.md) &nbsp;·&nbsp; [Product](PRODUCT.md) &nbsp;·&nbsp; [Stats](STATS.md) &nbsp;·&nbsp; [Security](SECURITY.md)

![Krikbuzz Live on desktop: the hero stage, live scoreboard, ball-by-ball commentary and the side panel](docs/screenshots/desktop-home.webp)

The always-live match replays **India v Pakistan, T20 World Cup 2022 (MCG)** ball by ball from real data, through the same pipeline a live feed would use.

## Why it stands out

- **Realtime that never loses a ball.** Every ball has a sequence number. A fan who drops off (a tunnel, a reload, a deploy) reconnects with `?since=` and gets exactly the balls they missed, in order, with no duplicates. Verified for 10,000 fans reloading at once: 0 of 230,000 balls missed.
- **AI that shows its receipts.** *Ask the match* answers questions, and every answer lists the facts it used. Numbers are checked against the stored deliveries before anything is shown, and the AI is never used for the scoreboard maths.
- **While You Were Away.** Come back after a few overs and a compact card tells you what you missed: the headline, runs, wickets and the big moments.
- **Built for a stadium crowd.** A five-layer load architecture (edge, versioned snapshots, overload control, a lean WebSocket hub, a disciplined client) takes **1,000 to 10,000 fans opening and reloading at the same instant** on two free-tier machines, with zero failed requests. [Results below](#built-for-a-stadium-load-tested-from-1000-to-10000-fans); [design and sources](ARCHITECTURE.md#5-built-for-a-stadium-the-load-architecture).

## Screenshots

| Live | Scorecard | Match stats |
|---|---|---|
| ![Live scoreboard and ball-by-ball commentary on a phone](docs/screenshots/mobile-live.webp) | ![Batting and bowling scorecard](docs/screenshots/mobile-scorecard.webp) | ![Worm, Manhattan and phase charts](docs/screenshots/mobile-stats.webp) |
| **Ask the match (with receipts)** | **While you were away** | **Player profile** |
| ![An AI answer listing the facts it used](docs/screenshots/mobile-ask.webp) | ![Catch-up card with stat chips and major moments](docs/screenshots/mobile-catchup.webp) | ![Virat Kohli's profile: this match, vs Pakistan, career](docs/screenshots/mobile-profile.webp) |
| **Highlights with animated replays** | **Head-to-head (18 meetings)** | **Predict the next over** |
| ![Highlights reel with an animated replay](docs/screenshots/mobile-highlights.webp) | ![India v Pakistan head-to-head record](docs/screenshots/mobile-h2h.webp) | ![Per-over prediction buckets](docs/screenshots/mobile-predict.webp) |

![Discord-style chat: channels, lobbies, typing indicators and video calls](docs/screenshots/desktop-chat.webp)

## Built for a stadium: load tested from 1,000 to 10,000 fans

When a wicket falls, everyone opens the app or reloads it in the same second. The benchmark reproduces exactly that, on hardware the size of the live deployment:

- **Hardware:** the production Docker image, as 2 containers capped at **1 CPU and 256 MB each** (the Fly machines' size), with Redis pub/sub and Postgres.
- **Each virtual fan** does what the app does: loads the page, fetches the match, chat and leaderboard, and opens the live WebSocket.
- **Two reload waves:** every fan drops and reloads at the same instant, twice, reconnecting with `?since=`.
- **Checks:** every fan's ball stream for gaps, duplicates and order; every request's status and latency.

| Fans | Page opens | Requests + sockets | Failed | Match data p50 / p99 | Socket ready p99 | Live ball p99 | Missed / dup / out of order | Postgres txns | Peak RAM / machine | Result |
|---|---|---|---|---|---|---|---|---|---|---|
| **1,000** | 3,000 | 15,000 | **0** | 662 ms / 1.0 s | 1.2 s | 55 ms (100% < 1 s) | **0 / 0 / 0** of 23,000 | 161 | 62 MB | ✅ PASS |
| **2,000** | 6,000 | 30,000 | **0** | 812 ms / 1.4 s | 1.9 s | 58 ms (100% < 1 s) | **0 / 0 / 0** of 30,000 | 134 | 62 MB | ✅ PASS |
| **5,000** | 15,000 | 75,000 | **0** | 1.5 s / 2.6 s | 3.5 s | 74 ms (100% < 1 s) | **0 / 0 / 0** of 110,000 | 235 | 68 MB | ✅ PASS |
| **10,000** | 30,000 | 150,000 | **0** | 3.0 s / 7.1 s | 10.7 s | 195 ms (100% < 1 s) | **0 / 0 / 0** of 230,000 | 307 | 96 MB | ✅ PASS |

Against the previous version of the server on the same harness, 10,000 fans **failed**: 9,336 sockets couldn't connect, 1,049 page loads timed out, and Postgres ran 269,458 transactions. Now everything succeeds on **307** transactions. How:

1. **An in-process edge** serves the app shell and the hot match data from memory, before the web framework runs.
2. **Versioned snapshots:** each response is built once per match event (a ball, a chat message), shared by every fan, compressed once, and answered with `304 Not Modified` when nothing changed.
3. **Overload control:** when a machine is saturated, AI answers are shed first and writes next, never the score. Shed requests get a `Retry-After` that the app obeys by itself.
4. **A lean WebSocket hub:** one Redis subscription per machine, replay from memory, a connection cap per machine, and staggered reconnects after deploys.
5. **A disciplined client:** jittered reconnects, the scorecard computed on the phone, ETag revalidation.

Each idea is traced to its published source in [ARCHITECTURE.md §5](ARCHITECTURE.md#5-built-for-a-stadium-the-load-architecture): Facebook Live, memcache leases, Netflix, Google SRE, WeChat DAGOR, AWS, Hotstar and Discord. Scaling to 1 lakh fans is a scale command (about 20 such machines), not a code change. Reproduce it with `server/scripts/stadium-bench.sh` ([commands](#tests)).

## Features

- a sequenced ball-by-ball feed over WebSockets, with gap-free reconnect replay;
- per-over predictions with a live leaderboard;
- moderated fan chat in a Discord-style layout, with live typing indicators, public or invite-only lobbies for friends, and peer-to-peer video calls (up to 6 people);
- grounded AI commentary;
- **Ask the match**, which answers every question with *receipts*;
- **While You Were Away**, a catch-up card;
- AI innings summaries and wicket push alerts;
- **player profiles** (batting, bowling, wagon wheel, form, a verified AI summary) and a **highlights reel** with animated replays;
- head-to-head analytics for all 18 India v Pakistan T20Is.

### Match data, photos and credits

It's an installable, offline-capable PWA. The always-live match (`demo`) loops forever, one ball every ≤ 3 s. It has two sources:
- **Recorded real match (what the live app runs):** India v Pakistan, ICC Men's T20 World Cup 2022, MCG, 23 Oct 2022 (Kohli 82*, India won by 4 wickets). Every real delivery, with real batters, bowlers, fielders and dismissals, is replayed through the same pipeline as live data. Sequencing, WebSocket fan-out, predictions, chat, AI commentary, Ask, summaries, player profiles and highlights all run on it. `SIM_SOURCE=ind-pak-2022`.
- **Simulator (default; used by the tests):** a seeded engine with fictional squads. `SIM_SOURCE=simulated`.

Ball-by-ball data: [Cricsheet](https://cricsheet.org) (match 1298150, ODC-By 1.0). Player and stadium photos: Wikimedia Commons, freely licensed; authors and licences are listed in [web/public/img/CREDITS.md](web/public/img/CREDITS.md) and shown in the app. Four players have no free photo and get an illustrated avatar. The opening clips are moments from the ICC's official video of this match, embedded from its YouTube channel (not copied); ball replays are animated from the ball data. Type: Barlow and Barlow Condensed (SIL Open Font License, self-hosted; licence in [web/public/fonts/OFL.txt](web/public/fonts/OFL.txt)).

One origin serves the PWA, the REST API (`/api/...`) and the WebSocket (`wss://krikbuzz-live-js.fly.dev/ws?matchId=demo`).

## Quick start (local)

Requirements: Node 20+ and Docker.

```bash
docker compose up -d                 # Postgres on :5433, Redis on :6380
cd server
cp .env.example .env                 # set JWT_SECRET and ADMIN_PASSWORD (VAPID keys optional)
npm install
npm run dev                          # API + WS on http://localhost:8080

cd ../web
npm install
npm run dev                          # PWA on http://localhost:5173 (proxies /api and /ws to :8080)
```

The schema is created and the demo match seeded at boot, and the simulator starts bowling immediately. To serve the built app from the API, as production does, run `npm run build` in `web/` and open http://localhost:8080.

To see Redis fan-out and leader election, run two instances:

```bash
INSTANCE_ID=a PORT=8080 npm run dev
INSTANCE_ID=b PORT=8081 npm run dev
curl localhost:8080/api/health/details   # one of them reports "leader": true
```

### Tests

```bash
docker compose exec postgres psql -U krikbuzz -c "CREATE DATABASE krikbuzz_test"   # once, from the repo root
cd server
npm test                                               # unit + integration + contract tests
REDIS_TEST_URL=redis://localhost:6380/1 npm test       # + two-instance Redis tests (247 total)
npm run load-test -- --url http://localhost:8080 --clients 50 --duration 30 --reconnect 10
npm run storm -- --url http://localhost:8080 --fans 2000 --waves 2 --workers 8   # stadium storm: open + reload waves
```

The stadium benchmark runs the production image at production size (2 containers × 1 CPU, 256 MB) with the load generator in its own Linux container. Use it for 10,000+ fans: Windows and macOS loopback refuse bursts of connections long before the server does.

```bash
docker compose up -d && docker build -t krikbuzz-load:new .            # from the repo root
IMAGE=krikbuzz-load:new FANS=10000 WAVES=2 HOLD=75 GENERATORS=10 server/scripts/stadium-bench.sh
IMAGE=krikbuzz-load:new FANS=5000 WAVES=1 HOLD=60 LOGINS=1000 server/scripts/stadium-bench.sh   # + login storm
```

[`server/test/contract.test.ts`](server/test/contract.test.ts) checks every endpoint in the brief, in the brief's order. CI ([`.github/workflows/ci.yml`](.github/workflows/ci.yml)) runs the type check, all tests against real Postgres and Redis, and the web build on every push.

## Environment

See [`server/.env.example`](server/.env.example). Without an LLM key the app still works fully: commentary and summaries use templates, Ask answers from its rules, and chat moderation uses the local filter.

| Variable | Purpose |
|---|---|
| `DATABASE_URL` | Postgres (Neon in production) |
| `REDIS_URL` | Redis (Upstash in production). Optional for one instance; required for 2+ |
| `JWT_SECRET` | 32+ random characters |
| `ADMIN_EMAIL` / `ADMIN_PASSWORD` | The only way an admin account is created |
| `SIM_SOURCE` | `ind-pak-2022` (recorded real match, used live) or `simulated` (default) |
| `SIM_INTERVAL_MS`, `SIM_OVERS` | Ball cadence (≤ 3000 ms) and overs per innings (the recorded match always uses 20) |
| `GROQ_API_KEY`, `GROQ_MODEL`, `GROQ_MODERATION_MODEL` | LLM for the AI features (separate moderation model, so a separate rate limit) |
| `LLM_RPM`, `LLM_DAILY_CAP` | Shared budgets; commentary is capped so Ask and summaries always keep quota |
| `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT` | Web Push wicket alerts (optional) |
| `WEB_DIST` | Built PWA to serve (the Docker image sets it) |
| `WS_MAX_CONNECTIONS` | Live sockets per instance before new ones get 503 + Retry-After (default 9500) |
| `HASH_CONCURRENCY`, `HASH_QUEUE` | bcrypt jobs running / allowed to wait per instance (defaults 2 / 200) |

## Test logins

| Role | Email | Password |
|---|---|---|
| Fan | Sign up in the app (every signup is a fan) | |
| Admin | `admin@krikbuzz.dev` | shared privately with the evaluators |

Admins get an **Admin** tab: pause (auto-resumes after 60 s), resume, bowl one ball, change speed, start a new game.

## API contract

| Method | Path | Notes |
|---|---|---|
| GET | `/api/health` | `{"status":"ok"}` |
| POST | `/api/auth/signup` | `{email,password,name}` → `{token,user}` (201), 409 if taken |
| POST | `/api/auth/login` | `{email,password}` → `{token,user}`, 401 on bad credentials, 429 after 10 tries/min |
| GET | `/api/matches` | list with latest score |
| GET | `/api/matches/:id` | score, scorecard for the current game, open prediction window, innings summaries |
| GET | `/api/matches/:id/balls?since=<seq>` | `{balls:[...]}`: every ball after `seq`, ascending |
| WS | `/ws?matchId=<id>&since=<seq>` | `hello`, then missed balls in order, `replay_complete`, then live messages |
| POST | `/api/matches/:id/predictions` | `{innings,over,bucket}`, bucket `0-5`, `6-10` or `11+`. 201; 409 locked or duplicate; 422 not open yet |
| GET | `/api/matches/:id/predictions/me` | your predictions and points |
| GET | `/api/matches/:id/leaderboard` | `{leaderboard, me}` |
| GET/POST | `/api/matches/:id/chat` | POST `{text}`: 201; 429 (5 per 10 s, with `Retry-After`); 422 blocked by moderation |
| GET/POST | `/api/matches/:id/rooms` | list `{mine, open}` lobbies / create `{name, visibility: public \| invite}` → 201 with the invite code (members only see it) |
| POST | `/api/rooms/join`, `/api/rooms/:room/leave` | join with `{code}` (an invite code, or a public lobby's id); leave |
| GET/POST | `/api/rooms/:room/messages` | lobby chat, members only (403 otherwise); same 5 per 10 s limit (429) and moderation (422) as the stadium |
| WS | `/ws/social?matchId=` | `auth`, `join`/`leave` a channel, `typing`, `call_join`/`call_leave`, `signal` (WebRTC offer/answer/ICE relayed to one peer); server sends `typing`, `chat` (lobbies), `call_roster`, `rtc` |
| POST | `/api/matches/:id/ask` | `{question}` → `{answer, receipts, source, grounded, asOf}` |
| POST | `/api/matches/:id/simulate` | **admin only**: `{action: step \| pause \| resume \| reset \| speed, intervalMs?}` |
| GET | `/api/matches/:id/catchup?since=<seq>` | While You Were Away recap of the balls after `seq` |
| GET | `/api/matches/:id/summaries` | AI innings summaries (3 highlights each) |
| GET | `/api/push/config`, POST `/api/matches/:id/push/subscribe` and `/unsubscribe` | wicket push alerts |
| GET | `/api/matches/:id/players` | all 22 players with headline stats over the retained games |
| GET | `/api/matches/:id/players/:name` | full profile, verified AI summary with receipts, the player's highlights |
| GET | `/api/matches/:id/highlights?type=&player=&cycle=&before=&limit=` | sixes, fours, wickets, milestones and winning hits, newest first, each with replay data |
| GET | `/api/history/ind-pak` | all 18 India v Pakistan T20Is (2007–2026): results, innings, over-by-over runs, fall of wickets, partnerships, top performers and per-player head-to-head totals, plus every player's whole T20I career and which meetings they played (Cricsheet) |
| GET | `/api/history/ind-pak/matches/:id` | one past meeting, ball-level: both full scorecards and every four, six, wicket, fifty and winning hit, shaped like live highlights so the animated replays play them |

WebSocket message types:
- `ball` (with an increasing integer `seq`)
- `commentary`
- `over_locked`, `over_result`
- `leaderboard`
- `chat`
- `innings_end`, `innings_summary`
- `presence`
- `hello`, `replay_complete`, `pong`

## Feature status

| | Feature | Status | How it's verified |
|---|---|---|---|
| M1 | Auth, fan/admin roles enforced on the server | ✅ | `auth.test.ts`: role read from the DB (cached at most 5 s per user), not the token; forged or elevated tokens rejected |
| M2 | Sequenced balls, scoreboard correct to the ball | ✅ | `engine.test.ts` cross-checks the simulator against an independent scorecard over 300 random matches |
| M3 | WS fan-out < 1 s, reconnect replay in order | ✅ | `ws.test.ts` (incl. a forced race during replay); live load test p99 89 ms; browser test: offline 6 s → 0 gaps, 0 duplicates |
| M4 | Predictions: lock at the first ball, one per over, 10/3 scoring, live leaderboard | ✅ | `predictions.test.ts` (incl. 10 parallel duplicates, racing the ball) |
| M5 | Chat: realtime, 5 per 10 s, AI moderation 422 | ✅ | `chat.test.ts`; local tier blocks targeted threats even when the AI tier is rate-limited |
| Extra | **Discord-style chat, lobbies and video calls** | ✅ | Channel rail (a drawer on phones) with `# stadium` for everyone watching, *Your lobbies* and *Open lobbies*; grouped messages with avatars and colour-coded names; live "X is typing…" dots; create a public or **invite-only** lobby and share its link (`?join=CODE#chat`) or code; **Start / Join call** in any channel for camera and mic with mute, camera toggle and speaking rings. Calls are a WebRTC mesh (media goes browser to browser, the server only relays signalling), capped at 6 people. There is no TURN relay on the free tier, so a few strict corporate or mobile networks can't connect; the tile then says so. `rooms.test.ts`: invite-only lobbies stay hidden and private, codes join, non-members get 403 and cannot subscribe, typing reaches others but not the sender, signals reach only their target, the 7th caller is refused. A two-browser script (Chrome with fake camera) checks invite → join → typing → messages → a connected call with video both ways → mute shown to the other side |
| M6a | AI commentary per ball, never blocking, grounded | ✅ | The ball is published first; commentary follows as its own message, so the feed never waits. Every line passes a number verifier **and a role check** (no "chase" in a first innings, "chasing N" only for the target), else a template is used. The live demo replays the same 251 real deliveries in a loop, so each delivery's AI line is generated once from its ball facts only (`server/scripts/pregen-commentary.ts`, one LLM call per over to fit the free tier) and looked up by a hash of those facts, verified again at runtime: **every ball on the live link carries an AI line** with no per-ball LLM cost. Simulated matches generate live, per ball. `ai-unit.test.ts` |
| M6b | **Ask the match**, grounded, refuses what it can't answer | ✅ | `ask.test.ts`: rules, verified AI answers, hallucinated numbers withheld, injection, refusals. Greetings, thanks, help, recaps and "who's winning" are answered from the scorecard with no AI call; when the AI is out of quota the fan gets the live state with receipts instead of a dead end. Groq's free tier allows 100 requests/day per model, so generation falls back across three models and ball commentary uses templates in production, leaving the AI budget for fans' questions |
| M7 | Mobile-first UI, loading/empty/error/offline states, a11y | ✅ | browser E2E 25/25 (mobile + desktop); labelled controls, ARIA tabs with arrow keys, live announcer for wickets, 44 px targets, reduced motion |
| Scale | **Built for a stadium** (load architecture, [ARCHITECTURE.md §5](ARCHITECTURE.md#5-built-for-a-stadium-the-load-architecture)) | ✅ | Five layers: an in-process **edge** serves the shell and hot snapshots before the framework; a **snapshot cache** keyed by match events builds each response once per ball (single-flight, brotli/gzip once, ETag → 304); **overload control** sheds AI first and writes next, never the score (503 + jittered Retry-After the app obeys), with a queue-time **bcrypt bulkhead** for login storms; the **WebSocket hub** caches replay frames, corks replays, caps sockets per machine and closes with 1012 on deploys. Each idea is traced to its source (Facebook Live, memcache leases, Netflix, Google SRE, WeChat DAGOR, AWS, Hotstar, Discord). `scale.test.ts` (single-flight, no staleness after a ball, 304/brotli, shedding order, bulkhead, socket cap, edge = Express byte for byte). **Stadium benchmark** on the production image at production size: 10,000 fans × 2 reload waves **PASS** (0 failed of 30,000 page and socket opens, 0 missed of 230,000 balls, live p99 195 ms, 307 Postgres transactions vs 269,458 and a FAIL before) |
| G1 | 2 instances over Redis pub/sub | ✅ | `redis-scale.test.ts`: cross-instance fan-out, shared rate limit, leader failover < 7 s |
| Resilience | Keeps running if Redis is down or over its free quota | ✅ | `resilience.test.ts` (dead Redis stub: Postgres lease leader, Postgres backstop to the other instance, gap fill, concurrent migrations); real chaos test below |
| G2 | AI innings summary with 3 highlights | ✅ | `day2.test.ts`: highlights chosen in code, AI phrasing kept only if every number is grounded |
| Unique | **Receipts**: every Ask answer lists the facts it used | ✅ | shown under each answer; `source` tells you if it came from rules, verified AI, or a refusal |
| Unique | **While You Were Away** catch-up card | ✅ | `day2.test.ts` (exact totals, across the innings break); browser E2E |
| Bonus | Push notification for wickets | ✅ | `day2.test.ts` (one push per wicket per subscriber, dead endpoints pruned, stub push service); real delivery needs a browser with push support (on iPhone, add to Home Screen first) |
| Extra | **Player profiles** | ✅ | `players.test.ts`: every total reconciles with the raw balls (runs, wickets, bowler runs, balls faced); unknown players 404; AI summary kept only when its numbers are in its receipts |
| Extra | **Highlights reel with animated replays** | ✅ | `players.test.ts`: one highlight per six/four/wicket, newest first, paging, sixes land over the rope; replay direction follows the commentary when it names a fielding position |
| Extra | **Real recorded match** (IND v PAK, T20 WC 2022) | ✅ | `recorded.test.ts`: replays all 251 deliveries and reproduces the real scorecard (PAK 159/8, IND 160/6, Kohli 82* off 53, Arshdeep 3/32, real dismissals like "st Mohammad Rizwan b Mohammad Nawaz"), loops, takes over a running match as a new cycle; Ask answers about real players and refuses career questions |
| Extra | **Head-to-head and match analytics** (see [STATS.md](STATS.md)) | ✅ | Stats tab: *Match* (worm, Manhattan, phases, scoring mix, partnerships, top performers, all animated with tooltips), *Head-to-head* (18 real meetings: win record, form guide, records, most runs/wickets/sixes, by competition, every match with its own charts), *Timeline* (LinkedIn-style feed of live moments and every past meeting); profiles add the player's record against the opponent. **Highlights** has a match picker (live replay + 18 meetings) and plays each moment, best first, in the animated field. **Profiles** separate *This match*, *vs opponent* (pick any meeting they played, opens on their best) and *Career* (all T20Is) with colour-coded scopes and banners. `recorded.test.ts` checks the archive against the record books and that every innings' over-by-over runs add up to its total |
| Extra | Commentary like a broadcast centre | ✅ | mini scorecard (batters R B 4s 6s SR, bowler O M R W ER), "Overs \| Commentary" rows with `(19.4)` and a 4/6/W badge, end-of-over cards listing every ball |
| Extra | Opening clip: this hour's moment | ✅ | each time the app opens, the hero plays a **5-second moment** from the ICC's official film of this match (embedded from the ICC YouTube channel, never copied): the winning hit from the dugout, the MCG erupting, the handshakes, Kohli soaking in his 82*, and more. It picks the moment nearest to where the replay is, keeps it for the hour, and never repeats a recent hour's moment, so every hour brings a new one. Then the two teams' flags swing in for a 3D face-off (CSS 3D) and the stage crossfades to the stadium photo. Scrolling back up to the hero, or reopening it, replays the face-off; the clip waits for the next app open. Skippable, replayable ("Moment"), off under reduced motion or data saver |
| Extra | Player profile header | ✅ | large real portrait on a sky/team-colour stage, flag, name, the headline number for this match (runs, or wickets for bowlers), batting / bowling / dismissal rows and a "Watch highlights" button; drawn avatar when no free photo exists. Official ICC video highlights are linked (not copied) from the highlights sections |
| Extra | Catch-up card, compact | ✅ | "While you were away" now shows the headline, four stat chips and up to four major moments (result, sixes and wickets in turn, in match order) with the score now; the full recap (every moment, innings summaries) opens on tap |
| Extra | Cleaner mobile layout | ✅ | commentary and highlights are titled, collapsible panels (state remembered); scorecard has an innings switch, compact tables, and folding fall-of-wickets and runs-per-over sections; browser E2E |
| Bonus | Offline PWA scorecard | ✅ | service worker + saved snapshot; browser E2E reloads offline and shows the last scorecard |
| Bonus | Voice Ask (English / Hindi) | ✅ | Web Speech API (`en-IN`/`hi-IN`), read-aloud answers; shown only where the browser supports it (Chrome, Edge, Safari) |

## Measured results

The full 1,000 / 2,000 / 5,000 / 10,000 fan table is [at the top](#built-for-a-stadium-load-tested-from-1000-to-10000-fans). The 10,000-fan run in detail, against the code before the load architecture:

**Stadium benchmark** (`server/scripts/stadium-bench.sh`): the production image at production size (2 × 1 CPU, 256 MB, like the Fly machines), Redis pub/sub, a fresh Postgres, and the load generator in its own container. "Before" is the previously deployed code on the same harness.

```
10,000 fans · 2 reload waves (everyone reloads at once) · 30,000 page opens
                         before                      after
result                   FAIL                        PASS
failed socket opens      9,336                       0
failed page loads        1,049                       0
match snapshot p50/p99   23.7 s / 47.8 s             3.0 s / 7.1 s
live ball p99            237 ms                      195 ms (100% < 1 s)
missed/dup/out of order  0/0/0                       0/0/0 of 230,000 balls
postgres transactions    269,458                     307
peak memory / machine    104 MB                      96 MB (cap 256 MB)

login storm: 1,000 signups, then 1,000 logins, at once, while 5,000 fans watch
every fan signed up and logged in (shed attempts retried after Retry-After)
live ball p99 264 ms · 0 missed of 245,625
```

Live, from India against the deployed app (Fly in Singapore, Upstash Redis in Mumbai, Neon Postgres; measured on 2 machines, the live link now runs 1):

```
load test: 50 clients -> https://krikbuzz-live-js.fly.dev | 30 s | 10 clients dropped for 5 s and reconnected with ?since=
latency p50 74 ms · p95 87 ms · p99 89 ms · max 90 ms · within 1 s: 100%
missed balls 0 · duplicates 0 · out of order 0
```

The browser E2E (real Chrome) against the live URL passes 24/25. The one miss is the scripted chat-burst timing over the network; the live 429 was confirmed directly (five 201s, then 429).

Local, 2 instances + Redis:

```
load test: 200 clients -> :8080, :8081 | 20 s | 20 clients dropped for 5 s and reconnected with ?since=
latency p50 3 ms · p95 6 ms · p99 10 ms · max 11 ms · within 1 s: 100%
missed balls 0 · duplicates 0 · out of order 0
```

Chaos, local, 2 instances: real Redis stopped at t=10 s and restarted at t=25 s, while one fan per instance watched:

```
A :8080: 42 balls, gaps 0, duplicates 0, max latency 966 ms
B :8081: 42 balls, gaps 0, duplicates 0, max latency 3025 ms (the second Redis died; 1 s Postgres polling)
one leader throughout · both report degraded during the outage and recover when Redis returns
```

## Deployment

| Piece | Where | Why |
|---|---|---|
| PWA + API + WebSocket hub + simulator | Fly.io, shared-cpu 256 MB, region `sin`, one Docker image (1 machine live; `fly scale count 2` for G1, proven by tests) | Always-on processes, persistent WebSockets, wakes on the next request if stopped, one origin for the PWA |
| Pub/sub, leader lock, rate limits, presence | Upstash Redis (Mumbai, TLS) | Shared state across instances |
| Database | Neon Postgres | Users, balls, predictions, chat, summaries, push subscriptions |
| LLM | Groq (`gpt-oss-20b`; `gpt-oss-safeguard-20b` for moderation) | Separate models mean separate rate limits; per-purpose caps; templates and rules when the free quota is used up |

```bash
fly secrets set DATABASE_URL=... REDIS_URL=rediss://... JWT_SECRET=... ADMIN_EMAIL=... ADMIN_PASSWORD=... \
  GROQ_API_KEY=... VAPID_PUBLIC_KEY=... VAPID_PRIVATE_KEY=...
fly deploy          # from the repo root (Dockerfile builds web + server)
```

## AI usage log

- **Tools:** Claude Code (AI pair programmer) for scaffolding, first drafts of modules and tests, and the research behind feature choices. Every design choice is explained in ARCHITECTURE.md.
- **Where I checked and changed AI output:**
  - **Reconnect algorithm:** verified the subscribe-before-replay order with a test that deliberately slows the replay query while balls are bowled.
  - **Prediction locking:** Postgres `now()` is the transaction start time, which made "accepted before the first ball" impossible to verify. Both inserts now use `clock_timestamp()`, taken under the row lock.
  - **Moderation normaliser:** the first version turned "shot!" into "shoti" and would have blocked "bc" (because) and "chod do" (leave it). Narrowed leetspeak to tokens with letters and dropped ambiguous words.
  - **Moderation fail-open:** the browser E2E caught "I will beat you up" passing while Groq returned 429. Added targeted threat/insult patterns to the local tier, with tests that cricket talk ("beat him outside off", "stupid shot") still passes.
  - **LLM model and visibility:** the default model had been retired (HTTP 404, hidden by the template fallback). Added health stats so failures are visible, moved to `gpt-oss-20b`, and gave moderation its own model after commentary traffic caused 429s that let a hateful message through.
  - **Reconnect latency on the live deployment:** live balls for reconnecting fans arrived about 1.1 s late (load test FAIL). Added an in-memory window of the last 2000 balls per instance; live p99 dropped to 113 ms.
  - **Commentary context:** live output called the first innings "the chase" and credited catches to the bowler. The facts now state the innings phase and that the fielder is unknown.
  - **Ask verifier:** it initially rejected grounded answers that said "SIX" or "FOUR", because only digits were counted. Facts now record number words too.
  - **Catch-up headline:** a numerically valid AI headline merged two different games into one story. The prompt now keeps events in order (the verifier checks numbers, not chronology).
  - **AI commentary for every ball within the free tier:** one LLM call per ball (~34,000 a day) is far past Groq's free quota (100 requests a day per model), so production had fallen back to templates. Because the live demo replays the same 251 deliveries, each line is now generated once per delivery from that ball's facts, batched one call per over, and kept only if it passes the verifier; the cache is keyed by a hash of the facts, so a line can only ever be shown for the exact delivery it was written for. The first run produced "early in the chase" for a first-innings ball, so the verifier gained the same role check as the catch-up headline; it then rejected two more such lines, which were regenerated.
  - **Catch-up headline, numbers in the wrong role:** two README screenshots caught headlines that passed the number check but were wrong: "now 32/4 chasing 128" (128 was the runs still needed; the target was 160), and "Pakistan surge to 107/5 ... still chasing target" while Pakistan were batting first. The recap now gives the model the chase with labels (`target`, `runsStillNeeded`), and a role check (`rolesOk`) rejects "chasing/target N" that is not the target, "need N" that is not the runs needed, and any chase talk in a first innings, falling back to the template headline. Unit tests cover all three.
  - **Redis outage (chaos test):** with real Redis stopped mid-match, the first version kept both instances up but one fan per instance missed a ball published during the resubscribe, and the follower lagged ~7 s. Added a seq gap fill from Postgres in the hub and 1 s polling while degraded: re-run gave 0 gaps, 0 duplicates.
  - **Migration race:** booting two instances at once crashed one (`duplicate key … pg_type_typname_nsp_index`, concurrent `CREATE TABLE`). Migrations now run in one transaction under a Postgres advisory lock, with a test that runs three at once.
  - **Replay direction:** the simulator doesn't record where a shot went, and a random direction would contradict commentary like "through the covers". Directions are now read from the commentary when it names a position and derived from `seq` otherwise, so they're stable on every machine. A unit test caught a 359.6° angle rounding to 360°.
  - **Real match data:** replaying a real match through the pipeline exposed things the fictional data hid. Fielders weren't stored, so scorecards said "caught" without the catcher (added a `fielder` column). Stumpings and caught-and-bowled were missing from the engine's wicket types. Ask treated real player names as "real-world questions" and refused them, so scope checks now ignore names in the current squads but still refuse career or other-match questions. Player stats in recorded mode cover the current replay only, because summing loops would multiply real figures. Switching a running match to the recording starts a fresh cycle, so old fictional balls never share a scorecard. The browser kept 240 balls (sized for 5-over games), so the first innings of a T20 came out short (152/7 rather than 159/8); found in a screenshot and fixed.
  - **Head-to-head archive:** the 18 India v Pakistan T20Is were analysed with `tools/build_history.py` from Cricsheet's ball-by-ball files rather than typed in, and a test checks known results (2007 final by 5 runs, 2021 by 10 wickets, 2024's 119 defended) plus that every innings' over-by-over runs sum to its total. Cricsheet abbreviates Indian names ("RG Sharma"), so a name map keeps them consistent with the live match. The first timeline put Pakistan as the author of an Indian bowler's three-wicket milestone and listed live moments oldest first; both were caught in screenshots and fixed.
  - **Video:** broadcast footage of India v Pakistan belongs to the ICC, so it is never downloaded or re-hosted. The opening clip *embeds* the ICC's own upload of this match from its official YouTube channel (youtube-nocookie player, muted, first 22 s), which is how the rights holder lets others show it. The CSP allows exactly one frame origin (`frame-src https://www.youtube-nocookie.com`), and the clip's end is detected over the player's postMessage events, so no third-party script runs on our page. The 22 s segment (the last ball, then the celebrations) was picked from the video's storyboard thumbnails.
  - **Hero moments:** the official single-shot clips of this match (Kohli's sixes off Rauf, the last over) are YouTube Shorts. Tested in the hero, the Shorts player pins the video to one side and forces captions, so only the ICC's landscape film is used; each moment's timestamp was read off its storyboard frames (2 s apart). Headless and emulated Chrome drew the cross-origin player at the wrong size (a known device-emulation issue with site isolation); turning site isolation off for the check confirmed the clip fills the stage.
  - **Garbled AI text:** a live catch-up headline read "needâ€¯99": the model sometimes emits narrow no-break spaces, or their bytes as mis-decoded text. All model output now passes through `cleanText`, with a unit test.
  - **Photos:** only freely licensed Wikimedia Commons images, each with author and licence recorded. Fetching was paced with a generic user agent.
  - **Player summary budget:** a summary per player per ball would burn the free LLM quota. Summaries are frozen at the last finished game, globally rate-limited and verified like Ask.
  - **Lobbies and calls:** the server suite found that `drain()` in tests could return before the latest ball's follow-up work (the innings summary) had started, because the simulator fires that work without awaiting it. The orchestrator now tracks it, so tests can't race it. In the browser, the call's channel is only re-joined after the server confirms the channel (joins are checked asynchronously), otherwise a reconnect could be refused. Signals are addressed to one peer and the server drops them for anyone else, so a fan can't read another pair's call setup. Only peers already in the call make offers, so two browsers never offer to each other at once.
  - **Load architecture (stadium benchmark):** the goal was to hold a crowd opening and reloading at once, with each design choice traced to published practice (ARCHITECTURE.md §5). What testing caught along the way:
    - **The first local numbers were the generator, not the server:** one Node process timing 2,000 fans was CPU-bound. Split the load generator over worker processes on one absolute timeline.
    - **Windows loopback refuses bursts:** past about 200 pending connections, whatever backlog the server asks for. Moved the benchmark to Linux containers sized like the Fly machines; the server's backlog is now 8,192 for Linux.
    - **Reloads never sent `If-None-Match`:** my own tool forgot to keep ETags, which hid the 304 path. Fixed in the tool.
    - **The bcrypt queue let jobs wait, then expire at the deadline:** about 1,100 wasted waits in a login storm. It now measures job time and refuses at once, with an honest Retry-After, when the wait would pass the deadline.
    - **The edge served the app shell without the CSP:** caught by an existing test. It now sends helmet's headers, captured once.
    - **A test stubbing `store.publish` recursed through the versioning wrapper:** the wrapper now keeps its own override slot.
    - **Releasing a forced overload level left shedding on for 2 s:** `force(null)` now resets to normal.
    - **Every benchmark signup came from one container IP**, so the per-IP abuse limit (300/min) correctly refused it. The generator now sends a per-fan `X-Forwarded-For`, as Fly's proxy does for real fans.
  - **Offline/online:** half-open sockets after a network switch left the client stuck on "Reconnecting". Added drop-on-offline and a 20 s silence watchdog.
- **Where AI is used at runtime:** commentary, Ask (open questions only), innings summary phrasing, the catch-up headline and chat moderation tier 2. Each is checked by a number verifier or falls back. AI is never used in the scoreboard maths, auth, prediction scoring, or choosing highlights.

## Repository layout

```
server/src
  config.ts        env validation
  db/              schema (applied at boot), pool, seed
  infra/store.ts   Redis or in-memory: pub/sub, leader lock, rate limits, presence
  infra/edge.ts    in-process edge: shell, assets and built snapshots served before Express
  infra/snapshot.ts versioned snapshot cache: one build per match event, single-flight, br/gzip, ETag
  infra/overload.ts overload control: criticality shedding, queue-time bcrypt bulkhead
  infra/static.ts  the PWA from memory, pre-compressed
  auth/            bcrypt + JWT, role checks against the DB
  sim/             pure engine (seeded RNG) + simulator (leader lock, epoch fencing)
  score/           pure scorecard function
  ws/hub.ts        fan-out + gap-free replay (in-memory window, Postgres fallback)
  predictions/     window rules, locking, idempotent scoring, leaderboard
  chat/            rate limit, two-tier moderation
  ai/              LLM client, facts ("receipts"), Ask, commentary, innings summary
  live/            post-ball side effects, catch-up recap
  players/         profiles, highlights, shot directions, verified AI player summary
  push/            Web Push wicket alerts
server/test        unit, integration and contract tests (real Postgres, Redis)
server/scripts     load test, stadium storm (storm.ts), production-size benchmark (stadium-bench.sh)
web/src            React PWA: live store (WS + replay), components, client scorecard, SVG art and replays
web/public         service worker, manifest, icons
```
