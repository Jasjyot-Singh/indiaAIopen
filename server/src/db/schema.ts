// Idempotent schema, applied at boot. Kept in TS so the build output needs no extra assets.
export const SCHEMA_SQL = /* sql */ `
CREATE TABLE IF NOT EXISTS users (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email         TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  name          TEXT NOT NULL,
  role          TEXT NOT NULL DEFAULT 'fan' CHECK (role IN ('fan', 'admin')),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS matches (
  id          TEXT PRIMARY KEY,
  title       TEXT NOT NULL,
  team_a      TEXT NOT NULL,
  team_b      TEXT NOT NULL,
  status      TEXT NOT NULL DEFAULT 'live' CHECK (status IN ('scheduled', 'live', 'paused', 'completed')),
  overs_per_innings INT NOT NULL DEFAULT 5,
  last_seq    BIGINT NOT NULL DEFAULT 0,
  -- live state, updated in the same transaction as every ball
  cycle       INT NOT NULL DEFAULT 1,
  innings     INT NOT NULL DEFAULT 1,
  current_over INT NOT NULL DEFAULT 0,   -- last over (1-based) that has had a delivery in the current innings
  innings_complete BOOLEAN NOT NULL DEFAULT false,
  sim_state   JSONB,
  sim_epoch   BIGINT NOT NULL DEFAULT 0, -- fencing token: only the current simulator leader may write balls
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS balls (
  match_id     TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  seq          BIGINT NOT NULL,
  cycle        INT NOT NULL,
  innings      INT NOT NULL,
  over         INT NOT NULL,              -- 1-based over number
  ball_in_over INT NOT NULL,              -- legal-ball index within the over (1-6); extras repeat the index
  batting_team TEXT NOT NULL,
  batter       TEXT NOT NULL,
  non_striker  TEXT NOT NULL,
  bowler       TEXT NOT NULL,
  runs_bat     INT NOT NULL DEFAULT 0,
  extras_type  TEXT CHECK (extras_type IN ('wide', 'noball', 'legbye', 'bye')),
  extras_runs  INT NOT NULL DEFAULT 0,
  is_legal     BOOLEAN NOT NULL,
  wicket_type  TEXT,
  player_out   TEXT,
  score        JSONB NOT NULL,            -- scoreboard snapshot after this ball
  events       TEXT[] NOT NULL DEFAULT '{}',
  commentary   TEXT,
  commentary_source TEXT,
  fielder      TEXT,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (match_id, seq)
);
ALTER TABLE balls ADD COLUMN IF NOT EXISTS fielder TEXT;
CREATE INDEX IF NOT EXISTS balls_innings_idx ON balls (match_id, cycle, innings, over);

CREATE TABLE IF NOT EXISTS predictions (
  id         BIGSERIAL PRIMARY KEY,
  user_id    UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  match_id   TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  cycle      INT NOT NULL,
  innings    INT NOT NULL,
  over       INT NOT NULL,
  bucket     TEXT NOT NULL CHECK (bucket IN ('0-5', '6-10', '11+')),
  status     TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'scored', 'void')),
  points     INT,
  over_runs  INT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  scored_at  TIMESTAMPTZ,
  -- one prediction per fan per over, enforced by the database
  UNIQUE (user_id, match_id, cycle, innings, over)
);
CREATE INDEX IF NOT EXISTS predictions_over_idx ON predictions (match_id, cycle, innings, over);
CREATE INDEX IF NOT EXISTS predictions_lb_idx ON predictions (match_id, user_id) WHERE status = 'scored';

CREATE TABLE IF NOT EXISTS chat_messages (
  id         BIGSERIAL PRIMARY KEY,
  match_id   TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  user_id    UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  text       TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS chat_match_idx ON chat_messages (match_id, id DESC);

-- Lobbies: fan-made public or invite-only rooms beside the stadium chat (chat/rooms.ts)
CREATE TABLE IF NOT EXISTS chat_rooms (
  id          TEXT PRIMARY KEY,
  match_id    TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  name        TEXT NOT NULL,
  visibility  TEXT NOT NULL CHECK (visibility IN ('public', 'invite')),
  invite_code TEXT NOT NULL UNIQUE,
  owner_id    UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS chat_rooms_match_idx ON chat_rooms (match_id, created_at DESC);
CREATE TABLE IF NOT EXISTS chat_room_members (
  room_id   TEXT NOT NULL REFERENCES chat_rooms(id) ON DELETE CASCADE,
  user_id   UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  joined_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (room_id, user_id)
);
CREATE TABLE IF NOT EXISTS room_messages (
  id         BIGSERIAL PRIMARY KEY,
  room_id    TEXT NOT NULL REFERENCES chat_rooms(id) ON DELETE CASCADE,
  user_id    UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  text       TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS room_messages_idx ON room_messages (room_id, id DESC);

-- G2: one AI (or template) summary per innings, written once by the simulator leader
CREATE TABLE IF NOT EXISTS innings_summaries (
  match_id   TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  cycle      INT NOT NULL,
  innings    INT NOT NULL,
  summary    JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (match_id, cycle, innings)
);

-- Web Push subscriptions for wicket alerts (anonymous fans allowed)
CREATE TABLE IF NOT EXISTS push_subscriptions (
  endpoint   TEXT PRIMARY KEY,
  match_id   TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  user_id    UUID REFERENCES users(id) ON DELETE SET NULL,
  p256dh     TEXT NOT NULL,
  auth       TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS push_match_idx ON push_subscriptions (match_id);

-- Leader-election fallback while Redis is unavailable (see infra/resilient.ts)
CREATE TABLE IF NOT EXISTS leases (
  key        TEXT PRIMARY KEY,
  owner      TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL
);
`;
