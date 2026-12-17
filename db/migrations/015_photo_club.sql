-- «Фотоклуб Кокет» (user request 2026-12-17): a third kind of event besides ops and trainings. Players take photos
-- with the KOKET camera in a custom mission with no AI and no shooting; the played game's page is its photos, grouped
-- by photographer, with hearts and a top 5.

-- A mission's kind replaces the training flag (migration 010): 'op' (slots, plan, combat stats), 'training' or
-- 'photo' (both: «Я приду!» instead of slots, no plan, no stats, out of the Миссии catalog).
ALTER TABLE missions ADD COLUMN kind TEXT NOT NULL DEFAULT 'op' CHECK (kind IN ('op', 'training', 'photo'));
UPDATE missions SET kind = 'training' WHERE training;
-- The training column stays for now: deploy-hub.sh migrates before it builds, and the server still running the old
-- code reads it until the restart. Nothing reads it any more; a later migration drops it (DROP COLUMN IF EXISTS: a dev
-- database that ran an earlier copy of this file has already lost it).

-- Hearts on a photo event's photos: every member has 3 per game, at most one per photo (their own included), taken
-- back by clicking again. A photo is named by the upload it was developed from ("<UTC day>/<file>.jpg", the first one
-- of a double exposure), which stays the same when the game's photos are developed anew; its print's file doesn't.
CREATE TABLE photo_hearts (
  event_id   TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  photo_key  TEXT NOT NULL,
  player_id  BIGINT NOT NULL REFERENCES players(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (event_id, photo_key, player_id)
);
CREATE INDEX photo_hearts_voter ON photo_hearts (event_id, player_id);
