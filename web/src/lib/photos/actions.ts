"use server";

import { revalidatePath } from "next/cache";
import { getHubData, getPhotoData } from "../data";
import { getDb } from "../db";
import { isPhotoClub } from "../missionKind";
import { playerIdOf } from "../players";
import { getViewer } from "../viewer";

export type HeartResult =
  /** The viewer's hearted photos after the change. */
  | { mine: string[] }
  | { error: "signIn" | "forbidden" };

/**
 * A heart on a «Фотоклуб Кокет» photo, or taken back from it (lib/photos/hearts.ts): members of the Discord, on a
 * played photo event's photos, as many as they like, one per photo (user request 2026-12-21; it was 3 per game).
 */
export async function toggleHeart(eventId: string, photoKey: string): Promise<HeartResult> {
  const viewer = await getViewer();
  if (!viewer) return { error: "signIn" };
  if (!viewer.inGuild) return { error: "forbidden" };
  const ev = typeof eventId === "string" ? await getHubData().getEvent(eventId, new Date()) : null;
  if (!ev || ev.status !== "past" || !isPhotoClub(ev.mission)) return { error: "forbidden" };
  const photos = await getPhotoData().listEventPhotos(ev);
  if (typeof photoKey !== "string" || !photos.some((p) => p.key === photoKey)) return { error: "forbidden" };
  const player = await playerIdOf(viewer);
  if (!player) return { error: "forbidden" };

  const db = await getDb();
  // A heart there is taken back; else one is given (a second quick click finds it there: the key forbids two).
  const taken = await db.query("DELETE FROM photo_hearts WHERE event_id = $1 AND photo_key = $2 AND player_id = $3 RETURNING 1", [ev.id, photoKey, player]);
  if (!taken.length) {
    await db.query("INSERT INTO photo_hearts (event_id, photo_key, player_id) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING", [ev.id, photoKey, player]);
  }
  const mine = (await db.query("SELECT photo_key FROM photo_hearts WHERE event_id = $1 AND player_id = $2", [ev.id, player])) as { photo_key: string }[];
  revalidatePath(`/events/${ev.id}`);
  return { mine: mine.map((r) => r.photo_key) };
}
