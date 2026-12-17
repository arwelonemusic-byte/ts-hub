"use server";

import { revalidatePath } from "next/cache";
import { getHubData, getPhotoData } from "../data";
import { getDb } from "../db";
import { isPhotoClub } from "../missionKind";
import { playerIdOf } from "../players";
import { getViewer } from "../viewer";
import { HEARTS_PER_GAME } from "./gallery";

export type HeartResult =
  /** The viewer's hearted photos after the change. */
  | { mine: string[] }
  | { error: "signIn" | "forbidden" | "noHearts" };

class NoHearts extends Error {}

/**
 * A heart on a «Фотоклуб Кокет» photo, or taken back from it (lib/photos/hearts.ts): members of the Discord, on a
 * played photo event's photos, HEARTS_PER_GAME per game, one per photo.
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
  try {
    await db.transaction(async (tx) => {
      // One vote at a time per game: two quick clicks can't both take the third heart.
      await tx.query("SELECT id FROM events WHERE id = $1 FOR UPDATE", [ev.id]);
      const [had] = await tx.query("SELECT 1 FROM photo_hearts WHERE event_id = $1 AND photo_key = $2 AND player_id = $3", [ev.id, photoKey, player]);
      if (had) {
        await tx.query("DELETE FROM photo_hearts WHERE event_id = $1 AND photo_key = $2 AND player_id = $3", [ev.id, photoKey, player]);
        return;
      }
      const [{ n }] = (await tx.query("SELECT count(*)::int AS n FROM photo_hearts WHERE event_id = $1 AND player_id = $2", [ev.id, player])) as { n: number }[];
      if (n >= HEARTS_PER_GAME) throw new NoHearts();
      await tx.query("INSERT INTO photo_hearts (event_id, photo_key, player_id) VALUES ($1, $2, $3)", [ev.id, photoKey, player]);
    });
  } catch (e) {
    if (e instanceof NoHearts) return { error: "noHearts" };
    throw e;
  }
  const mine = (await db.query("SELECT photo_key FROM photo_hearts WHERE event_id = $1 AND player_id = $2", [ev.id, player])) as { photo_key: string }[];
  revalidatePath(`/events/${ev.id}`);
  return { mine: mine.map((r) => r.photo_key) };
}
