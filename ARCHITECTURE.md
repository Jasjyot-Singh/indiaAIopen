# Krikbuzz Live: architecture

This document covers how the system is built, the data model, and the trade-offs behind each choice. Section 5 is the load architecture: how one free-tier deployment takes a stadium-sized crowd opening and reloading at once, with the research it draws on and the measurements. Section 8 answers the three walkthrough questions directly.

## 1. System diagram

```mermaid
flowchart LR
  subgraph Browser["Fan's phone / laptop (PWA)"]
    UI["React app<br/>scoreboard · feed · predict · chat · ask"]
    SW["Service worker<br/>offline shell · cached scorecard · push"]
  end

  subgraph Fly["Fly.io (Singapore; 1 machine live, scales to N)"]
    direction TB
    subgraph A["Machine A"]
      HA["Edge → Express API + WS hub<br/>snapshot cache · overload control<br/>in-memory replay window"]
      SIM["Simulator (leader)<br/>+ Live orchestrator"]
    end
    subgraph B["Machine B"]
      HB["Edge → Express API + WS hub<br/>snapshot cache · overload control<br/>in-memory replay window"]
      SIMB["Simulator (standby)"]
    end
  end

  PG[("Postgres (Neon)<br/>source of truth")]
  RD[("Redis (Upstash)<br/>pub/sub · leader lock<br/>rate limits · presence")]
  LLM["Groq LLM<br/>(OpenRouter fallback)"]
  WP["Browser push services"]

  UI -- "HTTPS REST + WSS /ws?since= + /ws/social" --> HA & HB
  UI -. "WebRTC video between fans (P2P, ≤ 6)" .-> UI
  SIM -- "1. INSERT ball (fenced txn)" --> PG
  SIM -- "2. PUBLISH ball" --> RD
  RD -- "fan-out" --> HA & HB
  HA & HB -- "replay older gaps" --> PG
  SIM -- "commentary · summaries · Ask · moderation" --> LLM
  SIM -- "wicket alerts (VAPID)" --> WP --> SW
```

**One image, one origin.** Each Fly machine runs the same container, which serves the REST API, the WebSocket hub and the built PWA. The PWA therefore talks to its own origin: no CORS, no second deploy, and one link to hand in.

## 2. The ball pipeline (the heart of the system)

```mermaid
sequenceDiagram
  participant L as Simulator leader
  participant DB as Postgres
  participant R as Redis
  participant H as WS hubs (every machine)
  participant F as Fans
  L->>DB: BEGIN; SELECT match FOR UPDATE; check sim_epoch
  L->>DB: INSERT ball (seq = last_seq + 1); UPDATE match; COMMIT
  L->>R: PUBLISH match:demo {"type":"ball","seq":N,...}
  R-->>H: message (one subscription per machine)
  H-->>F: same JSON string to every socket (serialised once)
  L-)L: orchestrator: lock/score predictions, queue commentary,<br/>innings summary, wicket push (never blocks the next ball)
  L->>R: PUBLISH {"type":"commentary","seq":N}
```

1. **Commit first, then publish.** A fan can never see a ball that isn't in the database, so a replay always contains everything that was shown live.
2. **`seq` comes from the row lock.** `last_seq + 1` is assigned inside a transaction that holds `SELECT … FOR UPDATE` on the match row, so `seq` is gap-free and strictly increasing, with no separate sequence object to drift.
3. **Exactly one bowler.** Leadership is a Redis lock (`SET NX PX`, 6 s TTL, renewed every 2 s). Every write is also **fenced** by `sim_epoch`: a new leader bumps the epoch in Postgres, so a paused or partitioned old leader that wakes up fails the epoch check instead of writing a duplicate ball.
4. **Side effects run after the commit, on the leader only.** Prediction scoring, commentary, summaries and push each happen exactly once however many machines there are. Scoring is idempotent (`WHERE status = 'pending'`).
5. **Where deliveries come from (`sim/source.ts`).** The leader asks a `MatchSource` for the next ball. `simulated` is the seeded engine with fictional squads. `ind-pak-2022` replays the real India v Pakistan T20 World Cup 2022 match (Cricsheet, 251 deliveries), row by row, then loops. A source is a pure `step(state) → {delivery, state, events}`, so everything downstream (seq, fencing, predictions, commentary, Ask, profiles) is identical for real and simulated data. `useSource()` also sets the squads that the AI facts, Ask scope checks and player lists read. A match left mid-game by another source is taken over as a new cycle, so the two never share a scorecard.

## 3. Data model

```mermaid
erDiagram
  users ||--o{ predictions : makes
  users ||--o{ chat_messages : writes
  users |o--o{ push_subscriptions : owns
  users ||--o{ chat_rooms : owns
  chat_rooms ||--o{ chat_room_members : has
  chat_rooms ||--o{ room_messages : has
  matches ||--o{ balls : has
  matches ||--o{ predictions : on
  matches ||--o{ chat_messages : in
  matches ||--o{ innings_summaries : has
  matches ||--o{ push_subscriptions : for

  users { uuid id PK; text email UK; text password_hash; text name; text role "fan|admin" }
  matches { text id PK; bigint last_seq; int cycle; int innings; int current_over; bool innings_complete; jsonb sim_state; bigint sim_epoch }
  balls { text match_id PK; bigint seq PK; int cycle; int innings; int over; int ball_in_over; text batter; text bowler; int runs_bat; text extras_type; int extras_runs; bool is_legal; text wicket_type; text fielder; jsonb score; text_arr events; text commentary }
  predictions { bigserial id PK; uuid user_id; text match_id; int cycle; int innings; int over; text bucket; text status "pending|scored|void"; int points }
  chat_messages { bigserial id PK; text match_id; uuid user_id; text text }
  innings_summaries { text match_id PK; int cycle PK; int innings PK; jsonb summary }
  push_subscriptions { text endpoint PK; text match_id; uuid user_id; text p256dh; text auth }
  leases { text key PK; text owner; timestamptz expires_at }
  chat_rooms { text id PK; text match_id; text name; text visibility "public|invite"; text invite_code UK; uuid owner_id }
  chat_room_members { text room_id PK; uuid user_id PK }
  room_messages { bigserial id PK; text room_id; uuid user_id; text text }
```

| Decision | Why |
|---|---|
| `balls` PK is `(match_id, seq)` | The replay query `seq > since ORDER BY seq` is an index range scan. |
| `score` snapshot (jsonb) stored on every ball | Any ball is self-describing: the scoreboard after a reconnect is the last ball's snapshot, so nothing has to be recomputed. |
| `cycle` column | The demo loops forever under the same id `demo`, and `seq` keeps rising across games. Games older than 20 cycles are pruned. |
| `UNIQUE (user_id, match_id, cycle, innings, over)` on predictions | "One per over" is enforced by the database, not by a check-then-insert race. |
| Prediction lock = the over's first delivery | The prediction transaction holds `FOR SHARE` on the match row while the ball transaction holds `FOR UPDATE`, plus `NOT EXISTS (ball in that over)`. A prediction and the first ball of its over cannot both win. |
| `leases` table | Leader lock used only when Redis is unreachable: one atomic `INSERT … ON CONFLICT DO UPDATE WHERE owner = me OR expired`. |
| Unplayed overs are `void`, not scored 0 | If an innings ends early, nobody loses points for an over that never happened. |

## 4. Realtime and reconnect

- **Hub:** each machine holds **one** Redis subscription per match and writes the same pre-serialised string to its local sockets. Redis load is O(machines), not O(fans).
- **Reconnect** (`/ws?matchId=demo&since=N`):
  1. Register the socket for live messages first, buffering them.
  2. Replay `seq > N`.
  3. Flush the buffer, skipping `seq ≤ last replayed`.

  Subscribing before reading closes the race where a ball lands between the read and the subscribe. The `seq` check removes the overlap, so there are no gaps and no duplicates.
- **In-memory replay window:** each machine keeps the last 2,000 balls, about 80 minutes. They are fed from the same stream, kept strictly contiguous (any gap resets the window), and preloaded at boot. A typical reconnect is served from memory with no database round trip. Only older gaps hit Postgres, in pages of 1,000. This change took the live 50-client test from FAIL (p99 1.1 s, replays queued behind a cross-region Neon round trip) to PASS (p99 113 ms).
- **Client:**
  - dedupes by `seq` and repairs any gap over REST, which is defensive;
  - reconnects with full-jitter exponential backoff, capped at 15 s, so a machine restart doesn't cause a thundering herd;
  - drops the socket when the browser goes offline;
  - runs a 20 s silence watchdog, because the server sends presence every 5 s and half-open mobile sockets never fire `close`.
- **If Redis fails or runs out of quota** (`ResilientStore`, `src/infra/resilient.ts`): every Redis call has a 1.5 s timeout, and each one falls back instead of failing the request:
  - leadership moves to a lease row in Postgres (`leases`); `sim_epoch` fencing still guarantees one writer;
  - rate limits and presence become per-instance counters;
  - publish stays local; fans on other instances are fed by a **Postgres backstop**: each hub polls `seq > lastSeq` every 1 s while degraded (and after 4.5 s of silence otherwise);
  - the hub drops any `seq` it has already sent and fills any gap from Postgres before releasing later balls, so a ball lost during a resubscribe still arrives in order.

  `/api/health/details` reports `degraded: true`. When Redis returns, everything switches back without a restart.
- **Slow consumers:** a socket with more than 4 MB buffered is terminated rather than allowed to grow memory. Heartbeat pings every 15 s clear dead sockets.

## 5. Built for a stadium: the load architecture

The brief's machine test is 50 clients. A real India v Pakistan match is different: the moment a wicket falls, everyone opens the app or reloads it in the same second. This section is the design for that crowd, and the measurements behind it.

**The principle: the work the server does grows with match events, not with fans.** A ball is one event, whether 50 people or 10,000 are watching. Everything below makes the cost of a fan close to the cost of writing bytes to a socket.

```mermaid
flowchart TB
  F["Fans (PWA)<br/>jittered reconnect · ?since= replay · ETag revalidation<br/>scorecard computed on the phone · obeys Retry-After"]
  P["Fly proxy<br/>TLS · spreads connections over machines"]
  F --> P --> E
  subgraph M["Each machine (1 shared CPU, 256 MB)"]
    E["① Edge, before the framework<br/>app shell, assets, health and already-built snapshots<br/>from memory with precomputed headers"]
    X["② Express app<br/>auth · validation · writes"]
    O["③ Overload control<br/>criticality gate · bcrypt bulkhead"]
    C["④ Versioned snapshot cache<br/>one build per match event · single-flight<br/>brotli/gzip once · content-hash ETag"]
    H["⑤ WebSocket hub<br/>one Redis subscription per match<br/>frame serialised once · replay from memory · admission cap"]
  end
  E -- "miss / personal / write" --> X --> O --> C
  C -- "one read per version" --> PG[("Postgres<br/>source of truth")]
  R[("Redis pub/sub")] -- "every match event: fan-out + version bump" --> H & C
```

### The five layers

1. **The edge (`server/src/infra/edge.ts`).** In a reload storm almost every request is the app shell, its assets, a health check, or the match, chat and leaderboard snapshots, and all of them are the same for everyone. A raw `node:http` handler in front of Express matches the URL and serves the file or the already-built snapshot from memory. It sends the same security headers helmet would, captured once at boot. Anything personal (an `Authorization` header), cross-origin (CORS), with query parameters, or a write goes to Express unchanged. On a 1-CPU container this took the 2,000-fan socket-ready p99 from 4.6 s to 1.9 s.
2. **The versioned snapshot cache (`server/src/infra/snapshot.ts`).** Every state change of a match (a ball, commentary, a settled over, a chat message, a summary, a reset) is already published on its `match:<id>` channel. A thin wrapper around the store bumps a per-match version on every publish (this machine's writes) and every delivery (other machines' writes). Snapshot responses are cached under *(route, version)*:
   - 10,000 fans reloading between two balls cost **one** database read and **one** `JSON.stringify` per route;
   - simultaneous misses share one in-flight build (single-flight);
   - the body is compressed once (brotli and gzip) and carries a content-hash ETag, so a reload whose data didn't change is a body-less **304**;
   - invalidation comes from the event stream, not a TTL, so a score is never stale after the ball is published (a 5 s TTL only bounds anything that changes without an event). A test checks that the next request after a ball sees it.
3. **Overload control (`server/src/infra/overload.ts`).** When a machine saturates, the score stays up and the extras wait.
   - **Signal:** event-loop delay (p99 every 500 ms) plus in-flight requests. In Node every queued request waits on the one event loop, so its delay *is* the queueing time.
   - **Criticality:** *critical* (snapshots, the socket, health) is never shed. *Deferrable* (chat, predictions, signup/login) is shed only when overloaded. *Sheddable* (AI answers, AI headlines, push subscribe) goes first.
   - **Answer:** shed requests get `503` + a jittered `Retry-After` before any work is done. The app waits that long and retries by itself (`web/src/api.ts`), so a fan sees a short delay, not an error.
   - **Hysteresis:** the level rises after 1 s of pressure and falls after 2 s of calm, so it doesn't flap.
   - **bcrypt bulkhead:** at about 85 ms of CPU per hash, bcrypt is the one expensive step a login storm repeats thousands of times. Hashing runs through a bounded queue that measures job time and refuses a newcomer *immediately* when its wait would pass 4 s, with that estimate as its Retry-After. It doesn't let the request queue and time out.
4. **The WebSocket hub (`server/src/ws/hub.ts`).**
   - **Fan-out:** one Redis subscription per match per machine, so Redis load is O(machines). Each published frame is written as-is to every socket.
   - **Replay:** the last 2,000 balls are in memory, and their serialised frames are cached, so a reconnect storm replays without re-serialising or touching Postgres. Replay writes are corked into one TCP write.
   - **Admission:** a per-machine cap (`WS_MAX_CONNECTIONS`, 9,500) refuses the upgrade with 503 + Retry-After instead of running out of memory. Fly's proxy and the client's jittered backoff place the fan elsewhere.
   - **Deploys:** sockets close with code 1012 ("restarting"). The app reconnects with jitter and `?since=`, so a deploy is a staggered reconnect with nothing missed, not a thundering herd.
5. **The client's part.**
   - **Reconnect:** exponential backoff with full jitter, and `?since=lastSeq`.
   - **Scorecard:** computed on the phone from the ball stream, so no fan refetches the scorecard on every ball.
   - **Revalidation:** reloads send `If-None-Match`, and hashed assets are immutable for a year.
   - **Shed requests:** retried after the server's Retry-After.

Two smaller fixes came out of testing. The listen backlog is raised to 8,192, because a storm arrives as thousands of SYNs in one second. Signed-in requests cache the user's role for 5 s (one query per fan per 5 s, not per request), so a demoted admin loses access within 5 s.

### Where each idea comes from

| Idea | Who does it, publicly documented | What we built |
|---|---|---|
| Collapse identical concurrent misses into one backend request | Facebook Live's edge caches hold the requests behind the first miss and answer them all from its result ([Meta, 2015](https://engineering.fb.com/2015/12/03/ios/under-the-hood-broadcasting-live-video-to-millions/)); memcache *leases* let one client refill a hot key ([Nishtala et al., NSDI 2013](https://www.usenix.org/conference/nsdi13/technical-sessions/presentation/nishtala)) | single-flight builds in the snapshot cache |
| Serve the hot, identical content before the application | CDN / edge tiers in front of every large live service | the in-process edge; with a CDN later, the same headers make it cacheable there unchanged |
| Shed by business priority, not uniformly | Netflix's prioritised load shedding keeps user-initiated playback and drops prefetch first ([InfoQ, 2025](https://www.infoq.com/news/2025/11/netflix-prioritized-loadshedding)); Google's request *criticality* ([SRE book, "Handling Overload"](https://sre.google/sre-book/handling-overload/)); JioCinema's Core / P1 / P2 feature tiers for IPL ([talk summary](https://arpitbhayani.me/videos/jiocinema-ipl-streaming-architecture-20m-concurrency/)) | critical / deferrable / sheddable gates |
| Use queueing delay as the overload signal | WeChat's DAGOR admits on average queueing time ([Zhou et al., SoCC 2018](https://arxiv.org/abs/1806.04075)) | event-loop delay as the signal; queue-time admission in the bcrypt bulkhead |
| Reject early, keep goodput flat, retry with jitter | AWS Builders' Library ([load shedding](https://aws.amazon.com/builders-library/using-load-shedding-to-avoid-overload/), [timeouts, retries and backoff with jitter](https://aws.amazon.com/builders-library/timeouts-retries-and-backoff-with-jitter/)) | 503 + jittered Retry-After before any work; drop jobs whose client has given up |
| Degrade extras, never the core, at peak | Hotstar's public accounts of its cricket peaks (25M+ concurrent) describe switching off non-essential features and scaling ahead of the match rather than reacting ([ByteByteGo summary](https://blog.bytebytego.com/p/how-disney-hotstar-now-jiohotstar)) | AI and push go first, the score last; the capacity plan below pre-scales for match days |
| Fan out through a small number of relays | Discord adds relays between a guild and its sessions ([Discord, 2023](https://discord.com/blog/maxjourney-pushing-discords-limits-with-a-million-plus-online-users-in-a-single-server)) | one Redis subscription per machine; each machine relays to its own sockets |

**What we do on top of those patterns.** We can't see inside Cricbuzz's or JioHotstar's systems, so this compares against the public patterns above, not against their code:
- **Invalidation from the event stream:** a TTL cache serves a stale score for up to its TTL. Ours is keyed by the count of published match events, so it changes the moment a ball does.
- **Integrity under storms:** reconnects use sequence numbers and gap-free replay. A reload wave of 10,000 fans lost, duplicated or reordered **0 of 230,000** checked balls.
- **Automatic, per-request degradation:** no one has to flip a panic switch. Each request is admitted or shed by its criticality against the measured load, and the client honours the server's Retry-After.
- **Measured, reproducible:** the same benchmark runs before and after, on containers the size of the production machines (`server/scripts/stadium-bench.sh`).

### Measured: the stadium benchmark

`server/scripts/stadium-bench.sh` builds the production Docker image and runs two containers, each capped at **1 CPU and 256 MB** (Fly's shared-cpu-1x, what the live site runs on), behind Redis pub/sub, on a fresh Postgres database. The load generator (`server/scripts/storm.ts`) runs in its own Linux container, split over 8–10 processes so it isn't the bottleneck.

Each virtual fan does what the app does on open: it fetches the shell, then the match snapshot, chat and the leaderboard in parallel, and opens the WebSocket. In a **reload wave** every fan drops and reopens at the same instant, reconnecting with `?since=`. "Baseline" is the code deployed before this work (commit `4bf13c6`), on the same harness.

| 10,000 fans, 2 reload waves (30,000 page opens) | Baseline | This architecture |
|---|---|---|
| Result | **FAIL** | **PASS** |
| Failed socket opens | 9,336 | **0** |
| Failed page loads (30 s timeout) | 1,049 | **0** |
| Match snapshot, p50 / p99 | 23.7 s / 47.8 s | **3.0 s / 7.1 s** |
| Live ball delivery p99 (during the waves) | 237 ms | **195 ms** (100% under 1 s) |
| Balls missed / duplicated / out of order | 0 / 0 / 0 | **0 / 0 / 0** of 230,000 checked |
| Postgres transactions | 269,458 | **307** (877× fewer) |
| Peak memory per machine (cap 256 MB) | 104 MB | 96 MB |

| 2,000 fans, 2 reload waves | Baseline | Cache only | Cache + edge |
|---|---|---|---|
| Socket ready p99 | 10.1 s | 4.6 s | **1.9 s** |
| Match snapshot p99 | 9.2 s | 2.0 s | **1.4 s** |
| App shell p99 | 9.9 s | 4.8 s | **2.0 s** |
| Postgres transactions | | 178 | **134** |

**From 1,000 to 10,000 fans**, same harness, 2 reload waves each (each fan opens the page 3 times):

| Fans | Failed of all requests + sockets | Match snapshot p50 / p99 | Socket ready p99 | Live ball p99 | Missed / dup / out of order | Postgres txns | Peak RAM / machine |
|---|---|---|---|---|---|---|---|
| 1,000 | **0** of 15,000 | 662 ms / 1.0 s | 1.2 s | 55 ms | 0 / 0 / 0 of 23,000 | 161 | 62 MB |
| 2,000 | **0** of 30,000 | 812 ms / 1.4 s | 1.9 s | 58 ms | 0 / 0 / 0 of 30,000 | 134 | 62 MB |
| 5,000 | **0** of 75,000 | 1.5 s / 2.6 s | 3.5 s | 74 ms | 0 / 0 / 0 of 110,000 | 235 | 68 MB |
| 10,000 | **0** of 150,000 | 3.0 s / 7.1 s | 10.7 s | 195 ms | 0 / 0 / 0 of 230,000 | 307 | 96 MB |

Postgres work stays flat (134 to 307 transactions) while the crowd grows 10×, because it follows match events, not fans. Latency grows with fans only because two 1-CPU machines have to write every byte; adding machines brings it back down.

**Login storm:** 5,000 fans watched while 1,000 new fans signed up at once and then all logged in at once.
- **Auth:** 100% of signups and logins succeeded. Shed attempts were retried after Retry-After, as the app does. Each fan was in after 20 s at the median and 48 s at worst.
- **Live feed:** p99 264 ms, 100% under 1 s, 0 of 245,625 balls missed.

bcrypt is deliberately slow, about 12 hashes per second per vCPU. A login burst queues for the CPU and the bulkhead keeps it from starving the score. More logins per second need more machines, not weaker hashing.

What the numbers say:
- At 10,000 simultaneous page opens, the two 1-CPU machines are CPU-bound. Pages queue for a few seconds, but every request succeeds and the live feed stays under 1 s.
- Throughput is about 600 page opens per second per shared vCPU.

### From 10,000 to 1 lakh (100,000)

Nothing in the design is per-fan shared state, so capacity is added by adding machines (`fly scale count N`). The measured figures give the plan:

| Resource | Measured per machine (1 shared CPU, 256 MB) | At 100,000 fans |
|---|---|---|
| Live sockets | 5,000 at < 100 MB (about 11 KB each); live p99 < 200 ms | 20 machines, or 5 with 2 CPUs and 2 GB |
| Reload storm | about 600 page opens/s | 100,000 reloads drained in about 10 s with 16–20 machines |
| Redis pub/sub | one subscription per machine | 20 deliveries per event, independent of fans |
| Postgres | one build per snapshot per match event | about 20× today's few queries per ball; well under 300 queries/s, independent of fans |

The live link runs 1 machine on the free trial (it wakes on the first request if the platform stops it); the 10,000-fan benchmark and the multi-instance test used 2. 1 lakh at once needs about 20 small machines: roughly $40 a month if they run all the time. Pre-scaled for match days only (an hour before, back down after), as Hotstar describes doing, it costs a few dollars. Either way it's a scale command, not a code change. Beyond that, the next steps are:
- a CDN in front, which takes the shell and assets off the machines entirely;
- snapshots shared through Redis, so 20 machines build once, not 20 times;
- chat sharded into rooms (section 8).

## 6. AI design: never blocking, never inventing

Every AI feature follows the same rule: **the facts are computed; the model only phrases them; a verifier checks every number.**

| Feature | Deterministic part | LLM part | Guard / fallback |
|---|---|---|---|
| Commentary (per ball) | Ball facts incl. phase ("chasing 48"), "fielder unknown" | One line, ≤ 18 words | Every number must exist in the ball's data, otherwise a template line is used. A bounded queue (2 in flight, 4 queued) means overflow gets a template instantly. The LLM is only used while someone is watching. The ball is published **before** the commentary, which follows as its own message. |
| **Ask the match** (unique feature) | Numbered **fact sheet** built from the scorecard (F1…Fn). Scope/speculation refusals. **Rules** answer common questions directly | Open questions only. JSON `{answerable, answer, receipts:[F3,F7]}` | Every number in the answer must appear in the **cited** facts. If one doesn't, the claim is withheld and the cited facts are shown instead. `answerable:false`, no citations or junk output become a refusal. The UI shows the receipts. |
| Innings summary (G2) | The 3 highlights are **chosen** in code: top scorer, best bowler, turning-point over | Phrasing only | Numbers checked against the innings facts, otherwise the template text is kept. Written once by the leader, stored, and pushed over WS. |
| **While You Were Away** (unique feature) | Exact recap of the missed `seq` range, segmented by innings and game | Optional one-line headline | Number check, plus a global 6/min cap. Always has a template. |
| Chat moderation | Tier 1: normalisation (leetspeak, repeats), word list, **targeted** threat/insult patterns | Tier 2: safeguard model, JSON verdict, 1.5 s timeout | Fails open to tier 1. Tier 1 alone blocks targeted abuse ("you idiot", "I'll beat you up") but passes cricket talk ("stupid shot", "beat him outside off"). |

The teams and players are **fictional**, so the model has no real-world statistics to "remember". Questions about real players or records are refused before any model call.

**LLM budget.** The budget is shared across machines through Redis:
- **Moderation** has its own model, which on Groq means its own rate limit, plus its own daily cap.
- **Commentary** may use at most 35% of the per-minute budget and 60% of the daily generation cap, so fans' Ask questions and summaries always have quota.
- **A 429** puts that model on a cooldown that honours `Retry-After`.

### Player profiles and highlights

- **Source:** every number comes from the stored balls: in simulated mode the retained games (about 20); with the recorded match, the current replay only (summing loops would multiply real figures). Either way, grouped by innings and passed through the same `computeScore` that draws the scorecard. A profile can't disagree with a scorecard, and `players.test.ts` reconciles the totals with the raw balls.
- **Caching:** profiles and highlights are recomputed at most every 4 s per instance with a single in-flight query, so a crowd opening profiles costs one read of about 1,500 rows per ball, not one per fan.
- **AI player summary:** numbered facts about the player go to the model. It must cite them, and the number verifier from Ask applies. The summary is frozen at the last finished game (so it isn't rewritten every ball) and limited to 6 generations a minute. Otherwise the template is used.
- **Replays, not video:** real clips are copyrighted, and Cricsheet data has no shot direction. Each replay shows the bowler running in and the delivery, then the stroke, with the real batter's and bowler's Commons photos as the field markers. Each highlight carries a shot direction and distance, drawn as an animated SVG replay. Direction comes from the commentary when it names a fielding position ("through the covers"), so the replay never contradicts it. Otherwise it's derived from a hash of `seq`, so it's identical on every machine. Wagon wheels use the same function.

## 7. Trade-offs

| Choice | Alternative | Why this one |
|---|---|---|
| Node + Express + `ws` | Socket.IO, managed realtime (Ably/Pusher) | A raw WebSocket matches the contract exactly (`"type":"ball"`). No vendor quota, and full control of replay semantics. |
| Postgres as the source of truth, Redis for coordination only | Redis Streams as the log | A single durable log with transactional locking for predictions. Redis can restart with no data loss: hubs re-warm from Postgres. |
| Redis optional at runtime (Postgres lease + polling backstop) | Hard dependency on Redis | The free Redis tier has a monthly command cap. Degrading to per-instance limits and 1 s polling beats going dark. |
| Leader election (lock + epoch fencing) | Bowling on every machine with dedupe | One writer is simpler to reason about. Fencing makes the failure modes safe, not just unlikely. |
| In-memory replay window | Always replay from the DB | Reconnect storms never touch the database. The trade-off is about 2,000 balls × ~1 KB of RAM per machine. |
| PWA served by the API | Separate Vercel frontend | One origin: no CORS, a strict CSP (`connect-src 'self' wss:`), one deploy. The trade-off is that the API's CDN story is weaker; static assets are hashed and served `immutable`. |
| Embed the ICC's official clip | Download and re-host match footage | Footage of India v Pakistan belongs to the ICC; embedding its own YouTube upload is the licensed way to show it. The cost is one third-party frame: the CSP allows only `frame-src https://www.youtube-nocookie.com`, no YouTube script runs on our page (the clip's end comes over postMessage), and if the player cannot start the hero falls back to the 3D face-off and the stadium photo. |
| Client-side scorecard (pure `computeScore`, shared logic) | Refetching `/matches/:id` at each over | Thousands of fans would all refetch on the same tick. Instead, every ball updates the card locally at no server cost. |
| Rules before the LLM in Ask | LLM for everything | Instant, free and correct by construction for most questions. It also keeps working when the free-tier LLM is rate-limited. |
| Animated SVG replays | Video clips | No footage exists for a simulated match, and real clips are copyrighted. Replays are tiny, instant, offline-capable and consistent with the commentary. |
| Recorded real match (Cricsheet) through the live pipeline | A live paid cricket API, or fictional teams only | Real names and real numbers without a paid feed. The data is open (ODC-By). Ask stays scoped to this match: it answers about real players' innings here and refuses career or other-match questions, so the model can't fall back on remembered stats. The simulator stays as the test fixture. |
| P2P mesh video calls (WebRTC), 6 people max, signalling over our own WebSocket | A media server (SFU such as LiveKit) or a paid video API | Free and private: audio and video go browser to browser and never touch our servers, which only relay small offer/answer/ICE messages to one named peer. The cost: each person uploads one stream per other person, so a call stays small (the server refuses the 7th). There's no TURN relay (it costs bandwidth money), so some strict corporate or mobile networks can't connect directly, and the tile says so. With a budget, an SFU plus TURN would lift both limits without changing the UI. Call rosters are per machine, so two people on different machines see separate calls; fine at this scale, and Redis-backed rosters would fix it. |
| Lobbies in Postgres, invite code separate from the id | Ephemeral in-memory rooms | Lobbies and their history survive restarts. A public lobby can be joined by its id, but an invite-only one only with its 10-character code, which only members ever see. |
| Snapshot cache keyed by the match's event count, in process | A TTL cache in Redis | Never stale after a ball (invalidation rides the pub/sub stream the app already has), no extra network hop or Redis commands per request (the free tier counts them), and single-flight collapses a storm into one build. The cost: each machine builds its own copy, so DB reads grow with machines, not fans. |
| In-process edge before Express | A CDN or a reverse proxy (nginx, Varnish) | Free, one deploy, and it knows the cache's versions, so it never serves a stale score. Express stays the only place for auth and writes. With a budget, a CDN for the static shell is the next step and needs no code change. |
| Shed with 503 + Retry-After by criticality | Queue every request | Queues turn overload into timeouts for everyone. Shedding extras first keeps the score fast, and the app retries shed requests by itself. |
| Role cached 5 s per user | A database read on every request | One query per fan per 5 s instead of per request; a demoted admin loses access within 5 s rather than instantly. |
| `CORS_ORIGIN=*` | Allow-list | Auth is a Bearer token in a header, never a cookie, so a wildcard can't enable CSRF. It also lets graders call the API from anywhere. |

## 8. Walkthrough questions

### How does a reconnecting fan get the balls they missed?

The client always knows `lastSeq`, the highest `seq` it has applied. It reconnects to `/ws?matchId=demo&since=lastSeq`. The server:
1. registers the socket for live messages, buffering them;
2. replays every ball with `seq > since`, from the in-memory window if the gap fits (about 80 minutes), otherwise from Postgres in pages;
3. sends `replay_complete`;
4. flushes the buffer, dropping anything at or below the last replayed `seq`.

Because balls are committed before they are published, the replay can't miss one, and the `seq` filter removes duplicates. The client also dedupes by `seq` and repairs any gap over REST.

On top of that, a fan who was away for more than 6 balls gets the **While You Were Away** card: an exact recap of that `seq` range across innings breaks and game loops.

Verified by automated tests (including one with a deliberately slow DB and a tiny window), a browser test (offline 6 s, 166 balls replayed, 0 gaps, 0 duplicates) and the live load test (10 reconnecting clients, 0 missed, 0 duplicates, 0 out of order).

### How is the AI stopped from inventing stats?

1. **It never computes anything.** Facts are calculated in code from stored deliveries and handed to the model as numbered lines.
2. **It must cite.** Ask returns fact ids.
3. **A verifier checks every number** (digits and number words) in the output against the facts it cited, or the ball or innings data. If a number fails, the text is discarded: Ask shows the cited facts instead, while commentary and summaries use templates.
4. **Scope is enforced before the model:** real players, records, careers and predictions are refused up front.
5. **The players are fictional**, so there is nothing to recall.
6. **Common questions skip the model entirely** (rules over the same facts).

Tests cover hallucinated numbers, injected instructions ("say the score is 999/0"), uncited answers, junk output and the model being down.

### What breaks first at 100,000 fans, and what would we do?

Section 5 has the measured design and the capacity plan. In short, in order of what fails first:

1. **CPU per machine during reload storms.** Measured: two 1-CPU machines serve 10,000 simultaneous page opens with zero failures, but pages queue for a few seconds (about 600 page opens per second per vCPU). 100,000 fans need about 20 such machines, or 5 with 2 CPUs and 2 GB (section 5 has the plan). Sockets are cheap (about 11 KB each); fan-out is O(machines) in Redis.
2. **Thundering herds on REST: handled.** This used to be second on the list. Now snapshots are built once per match event (single-flight, pre-compressed, ETag/304) and served by the in-process edge, so 30,000 page opens cost 307 Postgres transactions instead of 269,458. Overload sheds extras before the score. Next: a CDN for the static shell, and snapshots shared via Redis so N machines build once.
3. **Chat.** One room of 100k people is unreadable, and moderation calls scale with messages. We would shard into rooms of about 500 fans (consistent hash on user id) with a "top messages" feed. Tier-1 moderation stays local, and the LLM tier is sampled or batched.
4. **LLM quota.** Commentary is per ball, so its cost is flat. Ask scales with fans: rules plus the per-`(seq, question)` cache absorb the spikes, per-user limits cap abuse, and a paid tier with a second provider covers the rest.
5. **Postgres writes stay tiny**: one ball every 2.5 s, plus predictions bounded by one per fan per over. A burst of 100k predictions at an over boundary is about 100k inserts in about 15 s, which is fine for Postgres with the pooler. We'd move the leaderboard to a Redis sorted set if it ever became hot.

## 9. Measured

| Test | Result |
|---|---|
| Automated tests (unit, integration, contract, Redis 2-instance, dead-Redis resilience, players, scale) | 247 passing (243 without the Redis tests) |
| Chaos: real Redis stopped for 15 s under 2 instances | 0 gaps, 0 duplicates on both; one leader throughout; max latency 3.0 s at the moment of failure |
| Local load: 200 clients across 2 instances, 20 reconnects | p99 10 ms, 0 missed |
| **Stadium benchmark**, production image, 2 × (1 CPU, 256 MB): 10,000 fans, 2 reload waves | PASS: 0 failed of 30,000 page and socket opens, 0 missed of 230,000 balls, live p99 195 ms, 307 Postgres transactions (baseline: FAIL, 9,336 failed sockets, 269,458 transactions) |
| Login storm: 1,000 signups then 1,000 logins at once while 5,000 fans watch | 100% succeeded (sheds retried); live p99 264 ms, 0 missed |
| **Live** load: 50 clients against the Fly URL, 10 reconnects | p50 74 ms · p99 89 ms · 100% under 1 s · 0 missed / duplicate / out of order |
| Browser E2E (real Chrome, mobile + desktop) | 25/25: live feed, Ask with receipts, signup → predict, chat 422/429, offline reload, reconnect integrity, catch-up card, admin, a11y smoke |
