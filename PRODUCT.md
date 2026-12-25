# Krikbuzz Live: the product

**Live app:** https://krikbuzz-live-js.fly.dev · **How it's built:** [ARCHITECTURE.md](ARCHITECTURE.md) · **Setup, API and test logins:** [README.md](README.md)

## The problem

Cricket fans in India follow matches on their phones, often on patchy networks, and the score apps they use leave four gaps:

| Gap | What fans experience today | What Krikbuzz Live does |
|---|---|---|
| **Lag and lost balls** | Scores arrive late. After a network drop, balls are missing or arrive out of order. | Every ball arrives in under a second. After a reconnect, every missed ball is replayed in order, with no gaps or repeats. |
| **Watching alone** | Score apps are passive. | Fans predict each over, climb a live leaderboard and chat with other fans, all in real time. |
| **AI that makes things up** | Cricket chatbots confidently invent stats. | **Ask the match** answers only from the real scorecard and shows its **receipts**, the exact facts it used. If it can't prove an answer, it says so. |
| **Coming back lost** | You step away for ten minutes and have to scroll to work out what happened. | **While You Were Away** shows an exact recap of what you missed. |

## Who it's for

- **Mobile-first fans on unreliable networks.** The app installs like a native app (PWA), keeps working offline with the last saved scorecard, and recovers missed balls automatically.
- **Fans who want to take part.** Predictions, a leaderboard and chat turn watching into a game.
- **Hindi and English speakers.** Ask the match accepts voice questions in both (`en-IN`, `hi-IN`) and can read answers aloud.

## The demo match

- **Always live, on a real match:** the live app replays **India v Pakistan, ICC Men's T20 World Cup 2022, Melbourne Cricket Ground (23 Oct 2022)** ball by ball under the match id `demo`: Pakistan 159/8, India 160/6, Kohli 82* off 53, India won by 4 wickets on the last ball. It bowls a ball every 2.5 s and replays the match again when it ends, forever. Data from Cricsheet (ODC-By).
- **Simulator:** a built-in engine with fictional teams (Mumbai Mavericks vs Chennai Chargers, 5 overs a side) is still there (`SIM_SOURCE=simulated`). It drives all the automated tests.
- **Real cricket rules:** wides and no-balls (which are not legal deliveries), byes, wickets, strike rotation, the innings break, the chase and the result.
- **AI stays grounded on real players:** Ask answers about what players did in this match and refuses career or other-match questions, so the model can't use remembered stats. Every number it uses must come from this app's data.

## Features

### Watch
- **Live scoreboard:**
  - the score, overs, current run rate, required run rate and target;
  - the batters at the crease (striker marked) and the current bowler;
  - this over as coloured ball chips (four, six, wicket, extras, dot).
- **Ball-by-ball commentary:** AI commentary on every ball, checked against that ball's data. A template line is used instantly if the AI is slow or down.
- **Scorecard:** batting and bowling tables, extras, fall of wickets and a runs-per-over chart for each innings.
- **AI innings summary:** when an innings ends, code chooses three highlights (top scorer, best bowler, turning-point over) and the AI only phrases them. Every number is verified.
- **While You Were Away:** a fan who missed 6 or more balls gets:
  - the score then and now;
  - the key moments;
  - a short recap per innings;
  - an optional AI headline.

  It stays correct across innings breaks and new games.
- **Wicket alerts:** push notifications for every wicket, even when the app is closed.

### Play
- **Predict the over:**
  - before each over, pick its runs: `0-5`, `6-10` or `11+`;
  - 10 points for the right bucket, 3 for the one next to it;
  - picks lock at the over's first ball, and the database guarantees none slip in late;
  - if an innings ends early, unplayed overs are voided instead of costing points.
- **Live leaderboard:** ranked by points, with exact hits as the tie-break; your own row is highlighted.
- **Fan chat:**
  - real time, limited to 5 messages per 10 s;
  - moderation in two tiers: instant local rules (abuse, threats, leetspeak tricks) and an AI safety model;
  - normal cricket talk ("beat him outside off") passes.

### Understand
- **Ask the match:**
  - type or speak a question;
  - common questions (score, top scorer, over 3, partnership, extras…) are answered by rules, instantly and correctly;
  - open questions go to the AI, which must cite numbered facts, and a verifier rejects any number not in those facts;
  - questions about real players and "who will win" predictions are refused.
- **Player profiles:** tap any player's name, anywhere in the app.
  - **Batting:** runs, strike rate, average, highest score, fours, sixes, 30s and 50s, ducks, recent form and how they got out.
  - **Bowling:** wickets, economy, best figures, dot-ball percentage, boundaries conceded and three-wicket hauls.
  - **Wagon wheel** of every scoring shot.
  - **AI summary** with receipts, verified like Ask.
  - **The player's highlights,** with replays.
- **Highlights reel:**
  - every six, four, wicket, milestone (30, 50, 100; three-wicket hauls) and winning hit, filterable;
  - each comes with an **animated replay** on a drawn field: the ball's flight to where the shot went, the stumps flying for a bowled wicket, the fielder for a catch.
- **Squads and top performers:** both squads with roles and stats, plus rankings for most runs, wickets and sixes.

### Admin
- Pause (resumes on its own after 60 s, so the demo never stays stuck), resume, bowl one ball, change speed, start a new game.

## Design

- **Theme:** light cyan-blue and white, with a brand gradient header, white cards with soft shadows, and pill tabs.
- **Event colours used everywhere:** amber for fours, violet for sixes, red for wickets, teal for extras.
- **Layout:** on phones, an illustrated stadium hero with the score card overlapping it and a floating bottom tab bar within thumb reach. On desktop, two columns: the match on the left, and predict, chat and Ask on the right.
- **Real photos, licensed:** the MCG hero and player photos are freely licensed Wikimedia Commons images, credited in the app and in `web/public/img/CREDITS.md`. Players without a free photo, and the fictional simulator teams, use the original SVG avatars. Replays use the real batter's and bowler's photos as markers on the field.
- **Accessible:**
  - labelled controls;
  - keyboard-navigable tabs;
  - screen-reader announcements for wickets;
  - 44 px touch targets;
  - reduced-motion support, which also stops the replays from animating.

### Design references

The patterns were studied in other apps and redrawn; nothing was copied.

| Element | Source of the idea |
|---|---|
| Hero image with the score card overlapping it | live-score app concept designs |
| Pill tabs and commentary rows with the over number on the left and a coloured event badge | modern cricket score app redesigns |
| Two-column squads grid with team-coloured headers | squad screens in cricket news apps |
| Leaderboard with avatars and a "You" tag; prediction buttons with a check mark | fantasy and prediction apps |
| Ask answers with numbered citations | answer engines that cite sources |

## How the AI is kept honest

1. **Code calculates, the AI only phrases.** Facts are computed from the stored balls and given to the model as numbered lines.
2. **Every answer must cite facts.** Ask answers, player summaries, innings summaries and the catch-up headline all go through a number verifier. A number that isn't in the cited facts throws the AI text away, and the facts or a template are shown instead.
3. **Scope is checked before the model is called.** Real-world players, careers, records and predictions are refused.
4. **Rules come first.** Common questions never reach the model, which saves the free quota and keeps answers instant.
5. **Quota-aware.** Commentary, Ask, summaries and moderation each have their own budget. When the quota runs out, rules and templates take over and nothing breaks.

## Reliability

- **No lost balls:** balls are saved before they are sent. Each ball has a gap-free sequence number, and reconnecting fans get everything they missed.
- **Two servers:**
  - fans on either machine get every ball;
  - exactly one machine bowls;
  - leadership moves to the other machine in under 7 s if one dies.
- **Survives a Redis outage:** if Redis goes down or runs out of quota, the app falls back to Postgres and keeps streaming. A test that killed real Redis mid-match lost no balls.
- **Measured live:**
  - 50 concurrent clients;
  - p99 latency 89 ms;
  - 0 missed, duplicated or out-of-order balls.

## What's simulated, and limits

- **Real vs derived:** every delivery, run, wicket, fielder and dismissal is from the real match. The commentary wording is generated (AI or templates) from those facts, not the original broadcast.
- **Replays are animations, not video.** The real data has no shot direction, so directions follow the commentary when it names a fielding position; otherwise they are derived consistently from the ball.
- **Stats window:** with the real match, profiles cover the current replay so far. With the simulator, they cover the games kept (about the last 20).
- **Hosting:** the database runs on a free tier, which can suspend compute after its monthly hours are used up.
