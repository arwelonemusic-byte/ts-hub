import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { MAX_FRAMES, MAX_NEGATIVE_BYTES, readShot, type ShotInfo, type ShotRefusal } from "./shot";

/*
 * «Проявка плёнки» (/koket): a member uploads the KOKET negatives the game saved, the box develops them
 * (tools/develop/develop.py: invert with the negative's own base, then the stock's film look) and the prints wait
 * in a gallery only they can open, for 24 hours.
 *
 * A job lives in HUB_DEVELOP_DIR/<token>/ (job.json, in/, out/, manifest.json), so a finished gallery survives a
 * restart; the queue itself is in memory (a job cut short by a restart reads as «interrupted»). Uploading is one
 * request per file, so no request is bigger than one negative. Jobs develop one at a time, one active job per
 * member; the Python child inherits the ts-hub unit's CPU and memory caps, so the game server keeps its share.
 */

// turbopackIgnore: runtime folders, not something for the build to trace.
export const DEVELOP_DIR = process.env.HUB_DEVELOP_DIR || path.join(/* turbopackIgnore: true */ process.cwd(), ".data", "develop");
const SCRIPT = path.join(/* turbopackIgnore: true */ process.cwd(), "tools", "develop", "develop.py");
const PYTHON = process.env.HUB_DEVELOP_PYTHON || (process.platform === "win32" ? "python" : "python3");

/** A gallery is kept this long after it was developed (user decision 2026-12-04). */
export const KEEP_MS = 24 * 3600_000;
/** Jobs waiting at once, across members. */
const MAX_QUEUE = 20;
/** A development that runs longer is stopped (72 frames take ~2 minutes). */
const RUN_LIMIT_MS = 15 * 60_000;
const SWEEP_EVERY_MS = 10 * 60_000;

const TOKEN_RE = /^[0-9a-f]{32}$/;
const OUT_FILE_RE = /^\d{2,3}(?:_t)?\.jpg$/;

export type DevelopPhase = "uploading" | "queued" | "developing" | "ready" | "failed";
export type DevelopError = "interrupted" | "failed" | "empty";

interface JobFile {
  token: string;
  owner: string;
  createdAt: string;
  finishedAt: string | null;
  phase: DevelopPhase;
  error: DevelopError | null;
  /** The uploaded negatives in upload order: in/NN.jpg and the file name it came with. */
  files: { file: string; name: string; shot: ShotInfo }[];
}

export interface DevelopStatus {
  token: string;
  phase: DevelopPhase;
  error: DevelopError | null;
  /** Negatives uploaded. */
  total: number;
  /** Developed so far. */
  done: number;
  /** Jobs before this one while it's queued (the running one included). */
  ahead: number;
  createdAt: string;
  /** When the gallery goes away (ready or failed jobs). */
  expiresAt: string | null;
}

export interface DevelopedPhoto {
  file: string;
  thumb: string;
  width: number;
  height: number;
  size: number;
  crc: number;
  look: string;
  negative: string;
  stock: string;
  exposure: number;
  roll: number;
  taken: string;
  /** Lens filter id, "" or absent without one (galleries developed before filters have none). */
  filter?: string;
  /** Id of the flash that fired for the frame, "" or absent without one (galleries developed before the flash have none). */
  flash?: string;
  /** A double (multiple) exposure: how many exposures the frame got (absent for a single one). */
  exposures?: number;
  /** ... and its negatives' names as uploaded, in the order taken (the first is `name`). */
  sources?: string[];
  /** The negative's name as uploaded. */
  name: string;
}

export interface Gallery {
  token: string;
  createdAt: string;
  expiresAt: string;
  photos: DevelopedPhoto[];
  refused: { name: string; reason: string }[];
}

/** «Скачать всё»'s file names: the archive and each print in it (the page builds it framed, the zip route bare). */
export function galleryZipNames(gallery: Gallery): { archive: string; prints: string[] } {
  return {
    archive: `KOKET_${gallery.createdAt.slice(0, 10)}.zip`,
    prints: gallery.photos.map((p, i) => `KOKET_${String(i + 1).padStart(2, "0")}${p.stock ? `_${p.stock}` : ""}.jpg`),
  };
}

type Live = { job: JobFile; done: number };
type Store = { live: Map<string, Live>; queue: string[]; running: string | null; lastSweep: number };
const g = globalThis as unknown as { __tsHubDevelop?: Store };
const store: Store = (g.__tsHubDevelop ??= { live: new Map(), queue: [], running: null, lastSweep: 0 });

const jobDir = (token: string) => path.join(DEVELOP_DIR, token);
const isToken = (s: string) => TOKEN_RE.test(s);
const ACTIVE: DevelopPhase[] = ["uploading", "queued", "developing"];

async function readJob(token: string): Promise<JobFile | null> {
  if (!isToken(token)) return null;
  try {
    return JSON.parse(await readFile(path.join(jobDir(token), "job.json"), "utf8")) as JobFile;
  } catch {
    return null;
  }
}

async function saveJob(job: JobFile) {
  const file = path.join(jobDir(job.token), "job.json");
  await writeFile(`${file}.part`, JSON.stringify(job));
  await rename(`${file}.part`, file);
}

/** The job as it is now: the live copy while this process runs it, else the file (an active one there was cut short). */
async function current(token: string): Promise<{ job: JobFile; done: number } | null> {
  const live = store.live.get(token);
  if (live) return live;
  const job = await readJob(token);
  if (!job) return null;
  if (ACTIVE.includes(job.phase)) return { job: { ...job, phase: "failed", error: "interrupted" }, done: 0 };
  // Past its 24 hours it's gone at once, whether or not the sweep has come by yet.
  if (Date.parse(expiresAt(job) ?? "") < Date.now()) {
    await rm(jobDir(token), { recursive: true, force: true }).catch(() => {});
    return null;
  }
  return { job, done: job.phase === "ready" ? job.files.length : 0 };
}

function expiresAt(job: JobFile): string | null {
  if (ACTIVE.includes(job.phase)) return null;
  return new Date(Date.parse(job.finishedAt ?? job.createdAt) + KEEP_MS).toISOString();
}

function toStatus(job: JobFile, done: number): DevelopStatus {
  const queued = store.queue.indexOf(job.token);
  return {
    token: job.token,
    phase: job.phase,
    error: job.error,
    total: job.files.length,
    done,
    ahead: queued < 0 ? 0 : queued + (store.running ? 1 : 0),
    createdAt: job.createdAt,
    expiresAt: expiresAt(job),
  };
}

/** Deletes galleries past their 24 hours (and uploads never started), at most every ten minutes. */
export async function sweep(force = false) {
  if (!force && Date.now() - store.lastSweep < SWEEP_EVERY_MS) return;
  store.lastSweep = Date.now();
  let names: string[];
  try {
    names = await readdir(DEVELOP_DIR);
  } catch {
    return;
  }
  for (const token of names) {
    if (!isToken(token) || store.live.has(token)) continue;
    const job = await readJob(token);
    const since = Date.parse(job?.finishedAt ?? job?.createdAt ?? "") || 0;
    if (Date.now() - since > KEEP_MS) await rm(jobDir(token), { recursive: true, force: true }).catch(() => {});
  }
}

/** A new job for the member's negatives; refused while they have one queued or developing. */
export async function createJob(owner: string): Promise<{ token: string } | { error: "busy" | "full"; token?: string }> {
  void sweep();
  for (const live of store.live.values()) {
    if (live.job.owner !== owner) continue;
    if (live.job.phase === "uploading") {
      // An upload left half-way (the tab closed): it's replaced by the new one.
      store.live.delete(live.job.token);
      await rm(jobDir(live.job.token), { recursive: true, force: true }).catch(() => {});
    } else if (live.job.phase === "queued" || live.job.phase === "developing") {
      return { error: "busy", token: live.job.token };
    }
  }
  if (store.queue.length >= MAX_QUEUE) return { error: "full" };
  const token = randomBytes(16).toString("hex");
  const job: JobFile = { token, owner, createdAt: new Date().toISOString(), finishedAt: null, phase: "uploading", error: null, files: [] };
  await mkdir(path.join(jobDir(token), "in"), { recursive: true });
  await saveJob(job);
  store.live.set(token, { job, done: 0 });
  return { token };
}

/** One negative into an uploading job. */
export async function addNegative(
  token: string,
  owner: string,
  name: string,
  bytes: Uint8Array,
): Promise<{ ok: true; count: number } | { error: ShotRefusal | "tooBig" | "tooMany" | "notFound" | "closed" }> {
  const live = store.live.get(token);
  if (!live || live.job.owner !== owner) return { error: "notFound" };
  if (live.job.phase !== "uploading") return { error: "closed" };
  if (bytes.length > MAX_NEGATIVE_BYTES) return { error: "tooBig" };
  if (bytes[bytes.length - 2] !== 0xff || bytes[bytes.length - 1] !== 0xd9) return { error: "notJpeg" };
  const shot = readShot(bytes);
  if (typeof shot === "string") return { error: shot };
  if (live.job.files.length >= MAX_FRAMES) return { error: "tooMany" };
  // The slot is taken before the first await, so files sent at once never share a number.
  const file = `${String(live.job.files.length + 1).padStart(2, "0")}.jpg`;
  live.job.files.push({ file, name: name.slice(0, 120), shot });
  await writeFile(path.join(jobDir(token), "in", file), bytes);
  await saveJob(live.job);
  return { ok: true, count: live.job.files.length };
}

/** Every negative is in: the job joins the queue. */
export async function startJob(token: string, owner: string): Promise<DevelopStatus | { error: "notFound" | "empty" | "closed" }> {
  const live = store.live.get(token);
  if (!live || live.job.owner !== owner) return { error: "notFound" };
  if (live.job.phase !== "uploading") return { error: "closed" };
  if (live.job.files.length === 0) return { error: "empty" };
  live.job.phase = "queued";
  await saveJob(live.job);
  store.queue.push(token);
  void pump();
  return toStatus(live.job, 0);
}

export async function jobStatus(token: string, owner: string): Promise<DevelopStatus | null> {
  const found = await current(token);
  if (!found || found.job.owner !== owner) return null;
  return toStatus(found.job, found.done);
}

/** The member's jobs still kept, newest first (the page lists their galleries). */
export async function memberJobs(owner: string): Promise<DevelopStatus[]> {
  await sweep();
  let names: string[] = [];
  try {
    names = await readdir(DEVELOP_DIR);
  } catch {
    return [];
  }
  const out: DevelopStatus[] = [];
  for (const token of names) {
    if (!isToken(token)) continue;
    const found = await current(token);
    if (!found || found.job.owner !== owner || found.job.phase === "uploading") continue;
    out.push(toStatus(found.job, found.done));
  }
  return out.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

/** A developed job's prints, for its owner. */
export async function getGallery(token: string, owner: string): Promise<Gallery | null> {
  const found = await current(token);
  if (!found || found.job.owner !== owner || found.job.phase !== "ready") return null;
  const job = found.job;
  try {
    const manifest = JSON.parse(await readFile(path.join(jobDir(token), "manifest.json"), "utf8")) as {
      photos: (Omit<DevelopedPhoto, "name"> & { source: string })[];
      refused: { source: string; reason: string }[];
    };
    const nameOf = (source: string) => job.files.find((f) => f.file === source)?.name ?? source;
    return {
      token,
      createdAt: job.createdAt,
      expiresAt: expiresAt(job) ?? job.createdAt,
      photos: manifest.photos.map(({ source, sources, ...p }) => ({
        ...p,
        name: nameOf(source),
        ...(sources ? { sources: sources.map(nameOf) } : {}),
      })),
      refused: manifest.refused.map((r) => ({ name: nameOf(r.source), reason: r.reason })),
    };
  } catch {
    return null;
  }
}

/** The file behind /koket/<token>/files/<name>, for the gallery's owner; null otherwise. */
export async function galleryFile(token: string, owner: string, name: string): Promise<string | null> {
  if (!isToken(token) || !OUT_FILE_RE.test(name)) return null;
  const found = await current(token);
  if (!found || found.job.owner !== owner || found.job.phase !== "ready") return null;
  return path.join(jobDir(token), "out", name);
}

/** Runs the next queued job, one at a time. */
async function pump() {
  if (store.running) return;
  const token = store.queue.shift();
  if (!token) return;
  const live = store.live.get(token);
  if (!live) return void pump();
  store.running = token;
  live.job.phase = "developing";
  await saveJob(live.job).catch(() => {});
  const ok = await develop(live);
  live.job.phase = ok ? "ready" : "failed";
  live.job.error = ok ? null : live.job.files.length ? "failed" : "empty";
  live.job.finishedAt = new Date().toISOString();
  await saveJob(live.job).catch(() => {});
  store.live.delete(token);
  store.running = null;
  void pump();
}

/** develop.py over the job's folder; true when it wrote the manifest. */
function develop(live: Live): Promise<boolean> {
  return runDevelop(jobDir(live.job.token), live.job.token, (done) => (live.done = done), RUN_LIMIT_MS);
}

/**
 * develop.py over a folder (in/ → out/ + manifest.json), shared with the games' photos (eventPhotos.ts); `onProgress`
 * gets the frames done so far. True when it wrote the manifest.
 */
export function runDevelop(dir: string, label: string, onProgress: (done: number) => void, limitMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(ok);
    };
    const child = spawn(PYTHON, ["-I", SCRIPT, dir], { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, PYTHONIOENCODING: "utf-8", PYTHONDONTWRITEBYTECODE: "1" } });
    const timer = setTimeout(() => child.kill("SIGKILL"), limitMs);
    let buffer = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      buffer += chunk;
      let nl: number;
      while ((nl = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        const m = /^progress (\d+) (\d+)$/.exec(line);
        if (m) onProgress(Number(m[1]));
      }
    });
    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => (stderr = (stderr + chunk).slice(-4000)));
    child.on("error", (err) => {
      console.error(`[develop] ${label}: cannot start ${PYTHON}: ${err.message}`);
      finish(false);
    });
    child.on("close", async (code) => {
      if (code !== 0) console.error(`[develop] ${label}: develop.py exited with ${code}\n${stderr}`);
      const manifest = await readFile(path.join(dir, "manifest.json"), "utf8").catch(() => null);
      finish(code === 0 && manifest !== null);
    });
  });
}
