import { createHash } from "node:crypto";
import { copyFile, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { UPLOADS_DIR } from "../uploads";
import { DEVELOP_DIR, runDevelop } from "./jobs";

/*
 * «Фотокарточки» from the game itself: the photos players took with the KOKET camera during a played game, developed
 * like /koket's and shown on the game's page.
 *
 * Source: the game server's $profile:TS_PhotoUploads (Koket Camera addon, uploads on when its settings.json says so),
 * HUB_GAME_PHOTOS_DIR. On the box that is /srv/ts-photo-uploads, the folder bind-mounted read-only, because
 * ts-hub.service runs with ProtectHome and the game server's home also holds its passwords. Layout:
 *   <UTC date>/<HH-MM-SS>_<name>_<identity 8>.jpg  the negative as the camera made it (shot info in its COM segment)
 *   <UTC date>/<same>.json                          {playerName (from the server's player list), receivedUtc, mission, ...}
 *
 * A game's photos are the uploads RECEIVED (the server's clock) while it ran: from BEFORE_MS before its first replay
 * started to AFTER_MS after its last one ended (uploads trickle in at ~64 KB/s, so the last shots arrive late). An
 * upload inside the margins only counts if its mission is one the game's own uploads name, so the next game on the
 * server doesn't lend its first photos to this one.
 *
 * They are developed in one go (develop.py over DEVELOP_DIR/event-<id>/, double exposures included) and the prints
 * kept for good in UPLOADS_DIR/photos/<id>/ under content-hash names (Caddy caches /uploads for good), with a
 * manifest naming the uploads they came from. «Игра окончена» / «Пересчитать» start that; afterwards each view of the
 * game's page (for WATCH_FOR_MS after the game) looks again, at most every CHECK_EVERY_MS, and develops the lot anew
 * when the uploads differ from the manifest's (late uploads). Games develop one at a time.
 */

// turbopackIgnore: a folder of runtime files, not something for the build to trace.
export const GAME_PHOTOS_DIR = process.env.HUB_GAME_PHOTOS_DIR || path.join(/* turbopackIgnore: true */ process.cwd(), ".data", "game-photos");
const PHOTOS_DIR = path.join(UPLOADS_DIR, "photos");
const URL_PREFIX = "/uploads/photos";

const BEFORE_MS = 5 * 60_000;
const AFTER_MS = 20 * 60_000;
/** The shot's own time (the player's clock) is used when it's this close to the game, else when it arrived. */
const TAKEN_SLACK_MS = 60 * 60_000;
const CHECK_EVERY_MS = 2 * 60_000;
const WATCH_FOR_MS = 3 * 24 * 3600_000;
const MAX_PHOTOS = 600;
const RUN_LIMIT_MS = 60 * 60_000;
const MANIFEST_VERSION = 1;
const EVENT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,100}$/;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

/** A played game's times, as the replays gave them. */
export interface PlayedGame {
  id: string;
  startedAt: string;
  endedAt: string;
}

/** One developed print of a game, as the manifest keeps it. */
export interface StoredPhoto {
  file: string;
  /**
   * The upload it was developed from ("<UTC day>/<photo>.jpg"; a double exposure's first): what names the photo for its
   * hearts (photo_hearts), since a re-development can change the print's file. Missing in prints from before 2026-12-17.
   */
  source?: string;
  thumb: string;
  width: number;
  height: number;
  takenAt: string;
  photographer: string;
  look: string;
  stock: string;
  exposure: number;
  roll: number;
  filter?: string;
  flash?: string;
  exposures?: number;
}

interface Manifest {
  version: number;
  developedAt: string;
  /** The uploads ("<day>/<photo>.jpg") the prints came from, sorted: a different set means developing anew. */
  sources: string[];
  photos: StoredPhoto[];
}

interface Upload {
  key: string;
  jpg: string;
  photographer: string;
  receivedMs: number;
  takenMs: number | null;
  mission: string;
}

type Store = { queue: PlayedGame[]; running: string | null; lastCheck: Map<string, number> };
const g = globalThis as unknown as { __tsHubEventPhotos?: Store };
const store: Store = (g.__tsHubEventPhotos ??= { queue: [], running: null, lastCheck: new Map() });

const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** The uploads the game server received between `from` and `to`. */
async function uploadsBetween(from: number, to: number): Promise<Upload[]> {
  const out: Upload[] = [];
  for (let d = Date.parse(day(from)); d <= to; d += 24 * 3600_000) {
    const folder = day(d);
    if (!DAY_RE.test(folder)) continue;
    let names: string[];
    try {
      names = await readdir(path.join(GAME_PHOTOS_DIR, folder));
    } catch {
      continue;
    }
    for (const name of names) {
      if (!name.endsWith(".json")) continue;
      const photo = name.slice(0, -5) + ".jpg";
      if (!names.includes(photo)) continue;
      try {
        const info = JSON.parse((await readFile(path.join(GAME_PHOTOS_DIR, folder, name), "utf8")).replace(/^﻿/, "")) as Record<string, unknown>;
        const receivedMs = Date.parse(String(info.receivedUtc ?? ""));
        if (!(receivedMs >= from && receivedMs <= to)) continue;
        const takenMs = Date.parse(String(info.takenUtc ?? ""));
        out.push({
          key: `${folder}/${photo}`,
          jpg: path.join(GAME_PHOTOS_DIR, folder, photo),
          photographer: String(info.playerName ?? "").trim() || "—",
          receivedMs,
          takenMs: Number.isFinite(takenMs) ? takenMs : null,
          mission: String(info.mission ?? ""),
        });
      } catch {
        // a half-written or broken .json: the photo is left out until it reads
      }
    }
  }
  return out;
}

/** The game's uploads: received while it ran, or in the margins around it with one of its missions. */
async function gameUploads(game: PlayedGame): Promise<Upload[]> {
  const start = Date.parse(game.startedAt);
  const end = Date.parse(game.endedAt);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return [];
  const near = await uploadsBetween(start - BEFORE_MS, end + AFTER_MS);
  const missions = new Set(near.filter((u) => u.receivedMs >= start && u.receivedMs <= end).map((u) => u.mission));
  return near
    .filter((u) => (u.receivedMs >= start && u.receivedMs <= end) || missions.size === 0 || missions.has(u.mission))
    .map((u) => ({ ...u, takenMs: u.takenMs !== null && u.takenMs >= start - TAKEN_SLACK_MS && u.takenMs <= end + TAKEN_SLACK_MS ? u.takenMs : null }))
    .sort((a, b) => (a.takenMs ?? a.receivedMs) - (b.takenMs ?? b.receivedMs) || a.key.localeCompare(b.key))
    .slice(0, MAX_PHOTOS);
}

async function readManifest(id: string): Promise<Manifest | null> {
  if (!EVENT_ID_RE.test(id)) return null;
  try {
    const m = JSON.parse(await readFile(path.join(PHOTOS_DIR, id, "manifest.json"), "utf8")) as Manifest;
    return m.version === MANIFEST_VERSION ? m : null;
  } catch {
    return null;
  }
}

/** The game's developed prints, in the order taken, with their URLs; empty until something was developed. */
export async function storedEventPhotos(id: string): Promise<(StoredPhoto & { src: string; thumbSrc: string })[]> {
  const m = await readManifest(id);
  return (m?.photos ?? []).map((p) => ({ ...p, src: `${URL_PREFIX}/${id}/${p.file}`, thumbSrc: `${URL_PREFIX}/${id}/${p.thumb}` }));
}

/**
 * Looks for the game's photos and develops them when they differ from what is kept (in the background: it never waits
 * for developing). `force` skips the throttle (a game just finished or recomputed).
 */
export async function syncEventPhotos(game: PlayedGame, force = false): Promise<void> {
  if (!EVENT_ID_RE.test(game.id)) return;
  const now = Date.now();
  if (!force && now - (store.lastCheck.get(game.id) ?? 0) < CHECK_EVERY_MS) return;
  if (!force && now - Date.parse(game.endedAt) > WATCH_FOR_MS) return;
  store.lastCheck.set(game.id, now);
  if (store.running === game.id || store.queue.some((q) => q.id === game.id)) return;
  try {
    const uploads = await gameUploads(game);
    if (!uploads.length) return;
    const kept = await readManifest(game.id);
    const keys = uploads.map((u) => u.key).sort();
    if (kept && kept.sources.length === keys.length && kept.sources.every((k, i) => k === keys[i])) return;
    store.queue.push(game);
    void pump();
  } catch (e) {
    console.error(`[event-photos] ${game.id}: cannot look for photos: ${(e as Error).message}`);
  }
}

async function pump() {
  if (store.running) return;
  const game = store.queue.shift();
  if (!game) return;
  store.running = game.id;
  try {
    await developGame(game);
  } catch (e) {
    console.error(`[event-photos] ${game.id}: ${(e as Error).message}`);
  } finally {
    store.running = null;
    void pump();
  }
}

/** Develops every photo of the game anew and swaps the kept prints for the new ones. */
async function developGame(game: PlayedGame) {
  const uploads = await gameUploads(game);
  if (!uploads.length) return;
  const job = path.join(DEVELOP_DIR, `event-${game.id}`);
  await rm(job, { recursive: true, force: true });
  await mkdir(path.join(job, "in"), { recursive: true });
  // in/NNN.jpg in the order taken; develop.py prints a double exposure under its first negative's name.
  const bySource = new Map<string, Upload>();
  for (const [i, u] of uploads.entries()) {
    const file = `${String(i + 1).padStart(3, "0")}.jpg`;
    await copyFile(u.jpg, path.join(job, "in", file));
    bySource.set(file, u);
  }
  const t0 = Date.now();
  console.log(`[event-photos] ${game.id}: developing ${uploads.length} negatives`);
  const ok = await runDevelop(job, `event-${game.id}`, () => {}, RUN_LIMIT_MS);
  if (!ok) {
    await rm(job, { recursive: true, force: true }).catch(() => {});
    throw new Error("develop.py failed");
  }
  const developed = JSON.parse(await readFile(path.join(job, "manifest.json"), "utf8")) as {
    photos: { source: string; file: string; thumb: string; width: number; height: number; look: string; stock: string; exposure: number; roll: number; filter?: string; flash?: string; exposures?: number }[];
    refused: { source: string; reason: string }[];
  };
  const dir = path.join(PHOTOS_DIR, game.id);
  await mkdir(dir, { recursive: true });
  const photos: StoredPhoto[] = [];
  for (const p of developed.photos) {
    const u = bySource.get(p.source);
    if (!u) continue;
    const bytes = await readFile(path.join(job, "out", p.file));
    const hash = createHash("sha256").update(bytes).digest("hex").slice(0, 16);
    await writeFile(path.join(dir, `${hash}.jpg`), bytes);
    await copyFile(path.join(job, "out", p.thumb), path.join(dir, `${hash}_t.jpg`));
    photos.push({
      file: `${hash}.jpg`,
      source: u.key,
      thumb: `${hash}_t.jpg`,
      width: p.width,
      height: p.height,
      takenAt: new Date(u.takenMs ?? u.receivedMs).toISOString(),
      photographer: u.photographer,
      look: p.look,
      stock: p.stock,
      exposure: p.exposure,
      roll: p.roll,
      ...(p.filter ? { filter: p.filter } : {}),
      ...(p.flash ? { flash: p.flash } : {}),
      ...(p.exposures ? { exposures: p.exposures } : {}),
    });
  }
  photos.sort((a, b) => a.takenAt.localeCompare(b.takenAt));
  const manifest: Manifest = { version: MANIFEST_VERSION, developedAt: new Date().toISOString(), sources: uploads.map((u) => u.key).sort(), photos };
  await writeFile(path.join(dir, "manifest.json.part"), JSON.stringify(manifest));
  await rename(path.join(dir, "manifest.json.part"), path.join(dir, "manifest.json"));
  // Prints the new manifest no longer names (a re-development that changed them) go.
  const keep = new Set(["manifest.json", ...photos.flatMap((p) => [p.file, p.thumb])]);
  for (const name of await readdir(dir)) if (!keep.has(name)) await rm(path.join(dir, name), { force: true }).catch(() => {});
  await rm(job, { recursive: true, force: true }).catch(() => {});
  const refused = developed.refused.length ? `, ${developed.refused.length} refused (${developed.refused.map((r) => r.reason).join(", ")})` : "";
  console.log(`[event-photos] ${game.id}: ${photos.length} prints from ${uploads.length} negatives in ${Math.round((Date.now() - t0) / 1000)} s${refused}`);
}
