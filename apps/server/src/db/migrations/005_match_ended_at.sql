-- When a match actually finished (ends_at is only the deadline). Match history sorts and pages by it.
ALTER TABLE matches ADD COLUMN ended_at TIMESTAMPTZ;

-- Matches that finished before this column existed: the deadline is the best guess we have.
UPDATE matches SET ended_at = COALESCE(ends_at, created_at) WHERE phase = 'finished';
