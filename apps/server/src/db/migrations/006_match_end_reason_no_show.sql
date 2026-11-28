-- Milestone 5: a match can now end because a player never showed up.
-- 003_matches.sql put an unnamed CHECK on end_reason, so Postgres named it
-- matches_end_reason_check. A CHECK can't be changed in place, so drop it
-- and add it back under a name we choose, so the next change doesn't have to guess.
-- end_reason stays NULL until a match ends. NULL IN (...) evaluates to NULL,
-- and a CHECK lets NULL through.
ALTER TABLE matches
  DROP CONSTRAINT matches_end_reason_check,
  ADD CONSTRAINT matches_end_reason_valid
    CHECK (end_reason IN ('solved', 'timeout', 'forfeit', 'no_show'));
