import { getDb } from "../db";
import type { PhotoHearts } from "./gallery";

/*
 * Hearts on a «Фотоклуб Кокет» game's photos (user decisions 2026-12-17; table photo_hearts, migration 015). Every
 * member gives as many as they like (user request 2026-12-21; it was 3 per game), at most one per photo (their own
 * photos included); clicking a hearted photo
 * takes the heart back, to give it to another. Anyone signed in votes, not only those who came. Voting never closes,
 * and the counts are public (the page's LiveRefresh follows them through getEventVersion).
 */

/** The game's hearts, and the viewer's own (`discordId`: null when signed out). */
export async function loadHearts(eventId: string, discordId: string | null): Promise<PhotoHearts> {
  const rows = (await (await getDb()).query(
    `SELECT h.photo_key, count(*)::int AS n, bool_or(p.discord_id = $2) AS mine
       FROM photo_hearts h JOIN players p ON p.id = h.player_id WHERE h.event_id = $1 GROUP BY h.photo_key`,
    [eventId, discordId],
  )) as { photo_key: string; n: number; mine: boolean | null }[];
  return {
    counts: Object.fromEntries(rows.map((r) => [r.photo_key, r.n])),
    mine: rows.filter((r) => r.mine).map((r) => r.photo_key),
  };
}
