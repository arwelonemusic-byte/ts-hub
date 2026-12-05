import { readFile } from "node:fs/promises";
import path from "node:path";
import type { GamePhoto, PastEvent } from "@/lib/types";
import { UPLOADS_DIR } from "@/lib/uploads";

/**
 * «Фотокарточки»: photos players took during a game with the KOKET camera (Koket Camera addon). The game server keeps each
 * one with the photographer's name ($profile:TS_PhotoUploads); a processing step on the box will grade and grain
 * them and store them under uploads/photos/<game>/. Until that exists there is no real source, so the roll is a
 * DEMO: in dev (or with HUB_PHOTOS_DEMO=1) every played game shows the same test roll from uploads/photos/demo,
 * spread over the game's real times and credited to people who came.
 */
export interface PhotoData {
  /** The game's photos in the order they were taken. */
  listEventPhotos(ev: PastEvent): Promise<GamePhoto[]>;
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

export const photoData: PhotoData = {
  async listEventPhotos(ev) {
    return DEMO ? demoRoll(ev) : [];
  },
};
