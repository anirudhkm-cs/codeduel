CREATE TABLE users (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  github_id   BIGINT NOT NULL UNIQUE,
  login       TEXT NOT NULL,                -- current GitHub username; github_id is the real identity
  name        TEXT,
  avatar_url  TEXT,
  rating      INTEGER NOT NULL DEFAULT 1200,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE sessions (
  id          TEXT PRIMARY KEY,            -- sha256(token); the raw token lives only in the cookie
  user_id     UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at  TIMESTAMPTZ NOT NULL
);

CREATE TABLE player_links (
  player_id   TEXT PRIMARY KEY,            -- a guest id belongs to at most one user
  user_id     UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE
);

ALTER TABLE match_players
  ADD COLUMN rating_before INTEGER,
  ADD COLUMN rating_after  INTEGER,
  ADD CONSTRAINT match_players_rating_pair
    CHECK ((rating_before IS NULL) = (rating_after IS NULL));

-- GitHub usernames are case-insensitive; profile lookups use lower(login) too
CREATE UNIQUE INDEX users_login_idx ON users (lower(login));

-- Leaderboard: SELECT ... FROM users ORDER BY rating DESC, created_at LIMIT n
CREATE INDEX users_rating_idx ON users (rating DESC, created_at);

-- Match history: user -> their player ids -> their match_players rows -> matches
CREATE INDEX player_links_user_idx ON player_links (user_id);
CREATE INDEX match_players_player_idx ON match_players (player_id);

-- Delete expired sessions; also "log out everywhere"
CREATE INDEX sessions_user_idx ON sessions (user_id);
CREATE INDEX sessions_expires_idx ON sessions (expires_at);
