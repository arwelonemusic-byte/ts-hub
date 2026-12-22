-- «Скрыть» on «Привязка ников» (user request 2026-12-22): in-game names with nobody to match them to (people who never
-- joined the Discord, or left) that an admin cleared from the list of unmatched names. The name stays in its games'
-- attendance and can still be matched. It comes back to the list by itself once it plays a game after dismissed_at.
CREATE TABLE dismissed_names (
  name          TEXT PRIMARY KEY,
  dismissed_by  BIGINT REFERENCES players(id) ON DELETE SET NULL,
  dismissed_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
