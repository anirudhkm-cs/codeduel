-- Milestone 5: live matches are kept in memory, so a server restart can't resume them.
-- At startup they end as 'aborted' (unrated).
ALTER TABLE matches
  DROP CONSTRAINT matches_end_reason_valid,
  ADD CONSTRAINT matches_end_reason_valid
    CHECK (end_reason IN ('solved', 'timeout', 'forfeit', 'no_show', 'aborted'));
