import { readFile } from "node:fs/promises";
import path from "node:path";
import { getDb } from "@/lib/db";
import { storedEventPhotos, syncEventPhotos } from "@/lib/develop/eventPhotos";
import type { PhotoHearts } from "@/lib/photos/gallery";
import { loadHearts } from "@/lib/photos/hearts";
import type { GamePhoto, PastEvent } from "@/lib/types";
import { UPLOADS_DIR } from "@/lib/uploads";

/**
 * «Фотокарточки»: photos players took during a game with the KOKET camera (Koket Camera addon). The game server keeps
 * each one with the photographer's name ($profile:TS_PhotoUploads); lib/develop/eventPhotos.ts develops a played
 * game's photos into uploads/photos/<game>/ and this lists them. A game with none yet shows a DEMO roll in dev (or with
 * HUB_PHOTOS_DEMO=1): the same test roll from uploads/photos/demo, spread over the game's real times and credited to
 * people who came.
 */
export interface PhotoData {
  /** The game's photos in the order they were taken. */
  listEventPhotos(ev: PastEvent): Promise<EventPhoto[]>;
  /** A «Фотоклуб Кокет» game's hearts per photo, and which the viewer gave (lib/photos/hearts.ts). */
  getHearts(eventId: string, viewerDiscordId: string | null): Promise<PhotoHearts>;
}

/** A game's photo, with what the camera had on it (the page writes it on the print's back) when it's a real one. */
export interface EventPhoto extends GamePhoto {
  gear?: { stock: string; look: string; filter?: string; flash?: string; exposures?: number };
}

const DEMO = process.env.HUB_PHOTOS_DEMO === "1" || process.env.NODE_ENV === "development";
const DEMO_DIR = "photos/demo";
/** Games that show a bigger demo roll instead (42 photos: the test shots in three looks), to see a crowded roll. */
const DEMO_BIG: Record<string, string> = { "2026-10-04-counterpunch": "photos/demo-42" };
/** Games that show only the first few of the demo photos, to see a short roll. */
const DEMO_FEW: Record<string, number> = { "2026-10-01-quiet-witness": 4 };

interface DemoManifest {
  photos: { file: string; thumb: string; width: number; height: number; shot: string }[];
}

/** A stable small number from a string (FNV-1a), so the demo credits the same people on every load. */
function hash(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193);
  return h >>> 0;
}

async function demoRoll(ev: PastEvent): Promise<GamePhoto[]> {
  const dir = DEMO_BIG[ev.id] ?? DEMO_DIR;
  let manifest: DemoManifest;
  try {
    manifest = JSON.parse(await readFile(path.join(UPLOADS_DIR, dir, "manifest.json"), "utf8"));
  } catch {
    return [];
  }
  if (DEMO_FEW[ev.id]) manifest.photos = manifest.photos.slice(0, DEMO_FEW[ev.id]);
  const shots = manifest.photos.map((p) => Date.parse(p.shot));
  const first = Math.min(...shots);
  const span = Math.max(...shots) - first || 1;
  const start = Date.parse(ev.startedAt);
  const length = Date.parse(ev.endedAt) - start;
  // Two or three photographers out of those who came; the shots go to them in runs, as when one player has the camera
  // for a while.
  const came = ev.attendance.filter((a) => a.attended).map((a) => a.playerName);
  const pool = came.length ? came : ["Galaxy"];
  const seed = hash(ev.id);
  const photographers = Array.from({ length: Math.min(pool.length, 2 + (seed % 2)) }, (_, i) => pool[(seed + i * 7) % pool.length]);
  return manifest.photos
    .map((p, i) => ({
      id: `demo-${i}`,
      key: `${dir}/${p.file}`,
      src: `/uploads/${dir}/${p.file}`,
      thumb: `/uploads/${dir}/${p.thumb}`,
      width: p.width,
      height: p.height,
      // The test shots' own spacing, squeezed into the middle 90 % of the game.
      takenAt: new Date(start + length * (0.05 + (0.9 * (shots[i] - first)) / span)).toISOString(),
      photographer: photographers[Math.floor((i / manifest.photos.length) * photographers.length * 2) % photographers.length],
    }))
    .sort((a, b) => a.takenAt.localeCompare(b.takenAt));
}

/**
 * Credits each photo to the member its in-game name is linked to on «Игроки» (player_names): their display name and
 * avatar, so a member's several in-game names make one photographer. Unlinked names stay as the server wrote them.
 */
async function withMembers<P extends GamePhoto>(photos: P[]): Promise<P[]> {
  const names = [...new Set(photos.map((p) => p.photographer))];
  if (!names.length) return photos;
  const rows = (await (await getDb()).query(
    `SELECT pn.name, p.id, p.display_name, p.avatar_url FROM player_names pn JOIN players p ON p.id = pn.player_id
      WHERE pn.name = ANY($1::text[])`,
    [names],
  )) as { name: string; id: string | number; display_name: string; avatar_url: string | null }[];
  const member = new Map(rows.map((r) => [r.name, r]));
  return photos.map((p) => {
    const m = member.get(p.photographer);
    return m ? { ...p, photographer: m.display_name, photographerId: String(m.id), avatarUrl: m.avatar_url } : p;
  });
}

export const photoData: PhotoData = {
  getHearts: loadHearts,
  async listEventPhotos(ev) {
    // A recorded game looks for photos that arrived late (or not yet developed) in the background.
    if (ev.replayCodes.length) void syncEventPhotos({ id: ev.id, startedAt: ev.startedAt, endedAt: ev.endedAt });
    const stored = await storedEventPhotos(ev.id);
    if (!stored.length) return DEMO ? withMembers(await demoRoll(ev)) : [];
    return withMembers(stored.map((p) => ({
      id: `${ev.id}-${p.file}`,
      key: p.source ?? p.file,
      src: p.src,
      thumb: p.thumbSrc,
      width: p.width,
      height: p.height,
      takenAt: p.takenAt,
      photographer: p.photographer,
      frame: p.exposure || undefined,
      roll: p.roll || undefined,
      gear: { stock: p.stock, look: p.look, filter: p.filter, flash: p.flash, exposures: p.exposures },
    })));
  },
};
