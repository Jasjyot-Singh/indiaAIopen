# Krikbuzz Live: architecture

This document covers how the system is built, the data model, and the trade-offs behind each choice. The last section answers the three walkthrough questions directly.

## 1. System diagram

```mermaid
flowchart LR
  subgraph Browser["Fan's phone / laptop (PWA)"]
    UI["React app<br/>scoreboard · feed · predict · chat · ask"]
    SW["Service worker<br/>offline shell · cached scorecard · push"]
  end

  subgraph Fly["Fly.io (2 machines, Singapore)"]
    direction TB
    subgraph A["Machine A"]
      HA["Express API + WS hub<br/>in-memory replay window"]
      SIM["Simulator (leader)<br/>+ Live orchestrator"]
    end
    subgraph B["Machine B"]
      HB["Express API + WS hub<br/>in-memory replay window"]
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

## 5. AI design: never blocking, never inventing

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

## 6. Trade-offs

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
| `CORS_ORIGIN=*` | Allow-list | Auth is a Bearer token in a header, never a cookie, so a wildcard can't enable CSRF. It also lets graders call the API from anywhere. |

## 7. Walkthrough questions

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

In order of what fails first:

1. **WebSocket capacity per machine.** A shared-cpu 256 MB machine is configured for 5k soft / 10k hard connections. 100k fans means around 15–20 such machines, or a handful of 2-CPU / 2 GB ones. Fan-out is already O(machines) in Redis and each message is serialised once per machine, so this scales horizontally: add machines behind Fly's proxy.
2. **Thundering herds on REST.** Initial load (`/matches/:id`, `/chat`, `/leaderboard`) and reconnect storms after a deploy are the concern. The replay path is already memory-only and clients back off with jitter. Next: cache match detail and the leaderboard per over in Redis (the leaderboard only changes at over end), and put a CDN in front of the static assets.
3. **Chat.** One room of 100k people is unreadable, and moderation calls scale with messages. We would shard into rooms of about 500 fans (consistent hash on user id) with a "top messages" feed. Tier-1 moderation stays local, and the LLM tier is sampled or batched.
4. **LLM quota.** Commentary is per ball, so its cost is flat. Ask scales with fans: rules plus the per-`(seq, question)` cache absorb the spikes, per-user limits cap abuse, and a paid tier with a second provider covers the rest.
5. **Postgres writes stay tiny**: one ball every 2.5 s, plus predictions bounded by one per fan per over. A burst of 100k predictions at an over boundary is about 100k inserts in about 15 s, which is fine for Postgres with the pooler. We'd move the leaderboard to a Redis sorted set if it ever became hot.

## 8. Measured

| Test | Result |
|---|---|
| Automated tests (unit, integration, contract, Redis 2-instance, dead-Redis resilience, players) | 223 passing |
| Chaos: real Redis stopped for 15 s under 2 instances | 0 gaps, 0 duplicates on both; one leader throughout; max latency 3.0 s at the moment of failure |
| Local load: 200 clients across 2 instances, 20 reconnects | p99 10 ms, 0 missed |
| **Live** load: 50 clients against the Fly URL, 10 reconnects | p50 74 ms · p99 89 ms · 100% under 1 s · 0 missed / duplicate / out of order |
| Browser E2E (real Chrome, mobile + desktop) | 25/25: live feed, Ask with receipts, signup → predict, chat 422/429, offline reload, reconnect integrity, catch-up card, admin, a11y smoke |
