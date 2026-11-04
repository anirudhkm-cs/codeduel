CREATE TABLE matches (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  invite_code TEXT NOT NULL UNIQUE,
  problem_id  INTEGER NOT NULL REFERENCES problems(id) ON DELETE CASCADE,
  phase       TEXT NOT NULL DEFAULT 'waiting'
                CHECK (phase IN ('waiting', 'countdown', 'active', 'finished')),
  starts_at   TIMESTAMPTZ,  -- set when the countdown begins
  ends_at     TIMESTAMPTZ,  -- starts_at + match duration
  winner_id   TEXT,         -- a match_players.player_id; NULL until finished (or no winner)
  end_reason  TEXT CHECK (end_reason IN ('solved', 'timeout', 'forfeit')),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE match_players (
  match_id  UUID NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  player_id TEXT NOT NULL,
  name      TEXT NOT NULL,
  joined_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (match_id, player_id)
);

ALTER TABLE submissions
  ADD COLUMN player_id TEXT,
  ADD CONSTRAINT submissions_match_fk
    FOREIGN KEY (match_id) REFERENCES matches(id) ON DELETE CASCADE,
  ADD CONSTRAINT submissions_match_player_fk
    FOREIGN KEY (match_id, player_id) REFERENCES match_players(match_id, player_id),
  ADD CONSTRAINT submissions_match_player_pair
    CHECK ((match_id IS NULL) = (player_id IS NULL));

CREATE INDEX submissions_match_idx ON submissions (match_id, created_at DESC);