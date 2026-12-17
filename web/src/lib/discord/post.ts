import { createHash } from "node:crypto";
import { getHubData } from "../data";
import { getDb } from "../db";
import { planOpenHref, workshopUrl } from "../links";
import { isPhotoClub, kindOf } from "../missionKind";
import { squadsOf } from "../squads";
import type { Mission } from "../types";
import { DiscordError, DiscordRateLimited, discordRequest, type DiscordEmbed, type DiscordFile, type DiscordMessage } from "./api";
import { planThreadName, renderGamePost, renderPlanNotice, type PostGame } from "./template";

/*
 * A game's announcement in Discord (user decisions 2026-10-09): the hub drives slotting and the Discord post only
 * mirrors it. An admin posts it with «Анонс в Дискорд» (postAnnouncement); from then on every change to the game
 * (slots, time, plan, cancelled, played) calls refreshAnnouncement, which edits the post a moment later. Signing
 * up happens on the site: the post's button links to the game's page.
 *
 * Posts go to DISCORD_ANNOUNCE_CHANNEL_ID as the Tactical Shift bot (DISCORD_BOT_TOKEN), which needs View Channel,
 * Send Messages and Embed Links there. Without both env vars the feature is off (dev): nothing is sent.
 * The look is lib/discord/template.ts. A post deleted in Discord stays deleted: the next edit finds it gone and
 * clears its ids, and the game's page offers «Анонс в Дискорд» again.
 *
 * Plans go to a thread under the post (announcePlan): the first one attached starts it, each later one is a new
 * message there. The bot needs Create Public Threads and Send Messages in Threads in the channel for that.
 * The game page's «Комментарии» read and write the same thread (comments.ts).
 */

const channel = () => process.env.DISCORD_ANNOUNCE_CHANNEL_ID || null;
/** Role ids pinged when a post goes up, comma-separated (production: @Анонсы,@Reforger); empty for a test channel. */
const pingRoles = () =>
  (process.env.DISCORD_ANNOUNCE_PING_ROLES ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter((s) => /^\d+$/.test(s));
const hubUrl = () => (process.env.NEXT_PUBLIC_BASE_URL ?? "https://hub.tacticalshift.ru").replace(/\/$/, "");
const absolute = (url: string | null) => (url ? (/^https?:\/\//.test(url) ? url : `${hubUrl()}${url}`) : null);

export const announceConfigured = () => !!(process.env.DISCORD_BOT_TOKEN && channel());

/** Where an announced game's post is, for its page's link; null when it has none. */
export async function announcement(eventId: string): Promise<{ url: string } | null> {
  const [row] = (await (await getDb()).query("SELECT discord_channel_id, discord_message_id FROM events WHERE id = $1", [eventId])) as {
    discord_channel_id: string | null;
    discord_message_id: string | null;
  }[];
  if (!row?.discord_message_id) return null;
  return { url: `https://discord.com/channels/${process.env.DISCORD_GUILD_ID}/${row.discord_channel_id}/${row.discord_message_id}` };
}

function missionOf(m: Mission): PostGame["mission"] {
  return {
    name: m.name,
    mapLabel: m.mapLabel,
    authors: m.authors,
    tags: m.tags,
    // A photo event has no sides (user request 2026-12-17): no «За кого / Против кого».
    sides: isPhotoClub(m) ? null : (m.briefing?.sides ?? null),
    briefing: m.briefing?.sections ?? [],
    coverUrl: absolute(m.coverUrl),
    workshopUrl: workshopUrl(m),
  };
}

/** The game as its post shows it; null when there's no such game. */
export async function postGame(eventId: string): Promise<PostGame | null> {
  const url = `${hubUrl()}/events/${encodeURIComponent(eventId)}`;
  const ev = await getHubData().getEvent(eventId, new Date());
  if (ev?.status === "upcoming") {
    const squads = squadsOf(ev.slots).map((sq) => ({
      groupId: sq.groupId,
      name: sq.groupName,
      slots: sq.slots.map((s) => ({ role: s.role, requiredRole: s.requiredRole, player: s.playerName, playerId: s.playerId })),
    }));
    return {
      status: "scheduled",
      url,
      startsAt: ev.startsAt,
      mission: missionOf(ev.mission),
      squads,
      slotted: ev.slots.filter((s) => s.playerName).length,
      slotCount: ev.slots.length,
      plan: ev.plan
        ? { code: ev.plan.code, title: ev.plan.title, author: ev.plan.author, url: absolute(planOpenHref(ev.plan, ev.mission.id))! }
        : null,
      pingRoles: pingRoles(),
      kind: kindOf(ev.mission),
      rsvps: ev.rsvps.map((r) => r.name),
    };
  }
  if (ev) {
    return {
      status: "played",
      url,
      startsAt: ev.startsAt,
      mission: missionOf(ev.mission),
      squads: [],
      slotted: 0,
      slotCount: 0,
      plan: null,
      attended: ev.attended,
      pingRoles: pingRoles(),
      kind: kindOf(ev.mission),
      rsvps: [],
    };
  }
  // Cancelled games aren't in the hub's game lists any more.
  const [row] = (await (await getDb()).query("SELECT mission_id, starts_at FROM events WHERE id = $1 AND status = 'cancelled'", [eventId])) as {
    mission_id: string;
    starts_at: Date | string;
  }[];
  const mission = row && (await getHubData().getMission(row.mission_id));
  if (!mission) return null;
  return {
    status: "cancelled",
    url,
    startsAt: new Date(row.starts_at).toISOString(),
    mission: missionOf(mission),
    squads: [],
    slotted: 0,
    slotCount: 0,
    plan: null,
    pingRoles: pingRoles(),
    kind: kindOf(mission),
    rsvps: [],
  };
}

const clip = (s: string | undefined, n: number) => (s && s.length > n ? `${s.slice(0, n - 1)}…` : s);
const embedLength = (e: DiscordEmbed) =>
  (e.title?.length ?? 0) + (e.description?.length ?? 0) + (e.author?.name.length ?? 0) + (e.footer?.text.length ?? 0) +
  (e.fields ?? []).reduce((n, f) => n + f.name.length + f.value.length, 0);

/** Trim a message to Discord's limits, so a big game or a long template can't get the post refused. */
export function fitLimits(msg: DiscordMessage): DiscordMessage {
  const embeds = (msg.embeds ?? []).slice(0, 10).map((e) => {
    const out: DiscordEmbed = {
      ...e,
      title: clip(e.title, 256),
      description: clip(e.description, 4096),
      author: e.author && { ...e.author, name: clip(e.author.name, 256)! },
      footer: e.footer && { ...e.footer, text: clip(e.footer.text, 2048)! },
      fields: e.fields?.map((f) => ({ ...f, name: clip(f.name, 256) || "​", value: clip(f.value, 1024) || "​" })),
    };
    let dropped = 0;
    while (out.fields?.length && (out.fields.length > 25 || embedLength(out) > 6000)) {
      out.fields.pop();
      dropped++;
    }
    if (dropped && out.fields) {
      out.fields.pop();
      out.fields.push({ name: "​", value: `…и ещё ${dropped + 1} — на сайте` });
    }
    return out;
  });
  return { ...msg, content: clip(msg.content, 2000), embeds };
}

/**
 * Exactly what an edit sends: missing parts empty, so an edit replaces the whole post. The image isn't part of it:
 * it's attached once, when the post goes up, and an edit that doesn't mention attachments keeps it.
 */
function render(game: PostGame): { body: DiscordMessage; hash: string; image: string | null } {
  const { image, ...rest } = renderGamePost(game);
  const msg = fitLimits(rest);
  const body: DiscordMessage = { content: msg.content ?? "", embeds: msg.embeds ?? [], components: msg.components ?? [], allowed_mentions: msg.allowed_mentions ?? { parse: [] } };
  return { body, hash: createHash("md5").update(JSON.stringify(body)).digest("hex"), image: image ?? null };
}

/** The image to attach, downloaded from its URL; null when it can't be had (the post then goes up without it). */
async function imageFile(url: string | null): Promise<DiscordFile | null> {
  if (!url) return null;
  try {
    const res = await fetch(url, { cache: "no-store", signal: AbortSignal.timeout(10_000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const type = res.headers.get("content-type") ?? "";
    const data = await res.blob();
    if (!type.startsWith("image/") || data.size > 9_500_000) throw new Error(`${type}, ${data.size} bytes`);
    return { name: `cover.${type.includes("png") ? "png" : type.includes("webp") ? "webp" : "jpg"}`, data };
  } catch (err) {
    console.error(`[discord] cover ${url} not attached:`, err);
    return null;
  }
}

// One post or edit at a time per game (a create racing an edit would post twice), and edits wait a moment so a
// burst of sign-ups becomes one edit. On globalThis so dev reloads share it.
const g = globalThis as unknown as { __tsHubDiscord?: Map<string, { chain: Promise<unknown>; timer?: ReturnType<typeof setTimeout> }> };
const queues = (g.__tsHubDiscord ??= new Map());
const EDIT_DELAY_MS = 2000;

function serial<T>(eventId: string, job: () => Promise<T>): Promise<T> {
  const q = queues.get(eventId) ?? { chain: Promise.resolve() };
  queues.set(eventId, q);
  const run = q.chain.then(job, job);
  q.chain = run.catch(() => undefined);
  return run;
}

type Row = { discord_channel_id: string | null; discord_message_id: string | null; discord_hash: string | null };
const postRow = async (eventId: string) =>
  ((await (await getDb()).query("SELECT discord_channel_id, discord_message_id, discord_hash FROM events WHERE id = $1", [eventId])) as Row[])[0];

export type AnnounceResult = { url: string } | { error: "notConfigured" | "notFound" | "discord" };

/** «Анонс в Дискорд»: post a scheduled game's announcement (or return the one it has). */
export function postAnnouncement(eventId: string): Promise<AnnounceResult> {
  return serial(eventId, async () => {
    const ch = channel();
    if (!announceConfigured() || !ch) return { error: "notConfigured" } as const;
    const row = await postRow(eventId);
    if (row?.discord_message_id) return (await announcement(eventId))!;
    const game = await postGame(eventId);
    if (!row || game?.status !== "scheduled") return { error: "notFound" } as const;
    const { body, hash, image } = render(game);
    const file = await imageFile(image);
    try {
      const sent = await discordRequest<{ id: string }>(
        "POST",
        `/channels/${ch}/messages`,
        file ? { ...body, attachments: [{ id: 0, filename: file.name }] } : body,
        file ? [file] : [],
      );
      await (await getDb()).query(
        "UPDATE events SET discord_channel_id = $2, discord_message_id = $3, discord_hash = $4 WHERE id = $1",
        [eventId, ch, sent.id, hash],
      );
    } catch (err) {
      console.error(`[discord] posting ${eventId} failed:`, err);
      return { error: "discord" } as const;
    }
    // A plan attached before the post goes up starts its thread now.
    if (game.plan) await postPlanNotice(eventId, game.plan.code).catch(planNoticeFailed(eventId, game.plan.code));
    return (await announcement(eventId))!;
  });
}

/** Someone attached plan `code` to the game: say so in the thread under its post (if it has one). Never throws. */
export function announcePlan(eventId: string, code: string): void {
  if (!announceConfigured()) return;
  serial(eventId, () => postPlanNotice(eventId, code)).catch(planNoticeFailed(eventId, code));
}

const planNoticeFailed = (eventId: string, code: string) => (err: unknown) => {
  // Rate limited: again later (it skips itself if the plan was replaced by then).
  if (err instanceof DiscordRateLimited) setTimeout(() => announcePlan(eventId, code), err.retryAfterMs);
  else console.error(`[discord] plan notice for ${eventId} failed:`, err);
};

export const isDiscord = (err: unknown, code: number) => err instanceof DiscordError && err.code === code;

/** The announced game's post, whose thread holds the plans and the comments; null when it isn't announced. */
export async function threadOf(eventId: string): Promise<{ channel: string; thread: string } | null> {
  const row = await postRow(eventId);
  if (!row?.discord_message_id || !row.discord_channel_id) return null;
  // A thread started from a message has the message's id.
  return { channel: row.discord_channel_id, thread: row.discord_message_id };
}

/** The thread's page in Discord. */
export const threadUrl = (thread: string) => `https://discord.com/channels/${process.env.DISCORD_GUILD_ID}/${thread}`;

/**
 * `send` something to the thread under the game's post. When there's no thread yet (the first plan or comment), or
 * someone deleted it, it starts one; when it was archived after a quiet week, it reopens it; then it sends again.
 */
export async function inThread<T>(at: { channel: string; thread: string }, game: PostGame, send: () => Promise<T>): Promise<T> {
  try {
    return await send();
  } catch (err) {
    if (isDiscord(err, 10003)) {
      // Unknown Channel: no thread.
      try {
        await discordRequest("POST", `/channels/${at.channel}/messages/${at.thread}/threads`, {
          name: planThreadName(game),
          auto_archive_duration: 10080, // a week without messages; a new plan or comment reopens it
        });
      } catch (e) {
        if (!isDiscord(e, 160004)) throw e; // 160004: the message has a thread already
      }
    } else if (isDiscord(err, 50083)) {
      // Archived after a quiet week.
      await discordRequest("PATCH", `/channels/${at.thread}`, { archived: false });
    } else throw err;
    return await send();
  }
}

async function postPlanNotice(eventId: string, code: string): Promise<void> {
  const at = await threadOf(eventId);
  if (!at) return;
  const game = await postGame(eventId);
  // Replaced again since (the newer plan's notice is next in line), detached, or the game is over.
  if (game?.status !== "scheduled" || game.plan?.code !== code) return;
  const notice = renderPlanNotice(game)!;
  await inThread(at, game, () => discordRequest("POST", `/channels/${at.thread}/messages`, notice));
}

/** The game changed: bring its post (if it has one) up to date a moment from now. Never throws. */
export function refreshAnnouncement(eventId: string, delayMs = EDIT_DELAY_MS): void {
  if (!announceConfigured()) return;
  const q = queues.get(eventId) ?? { chain: Promise.resolve() };
  queues.set(eventId, q);
  if (q.timer) return; // an edit is already coming (or waiting out a rate limit) and will read the latest state
  q.timer = setTimeout(() => {
    q.timer = undefined;
    serial(eventId, () => editPost(eventId)).catch((err) => {
      // Discord wants a long pause: edit then, with the game as it is by then (every change meanwhile in one edit).
      if (err instanceof DiscordRateLimited) refreshAnnouncement(eventId, err.retryAfterMs);
      else console.error(`[discord] updating ${eventId} failed:`, err);
    });
  }, delayMs);
}

/**
 * The server just started (a deploy): an edit that was due when it stopped would wait for the game's next change, so
 * check every announced upcoming game, and those of the past week (finished or cancelled just before the deploy, or
 * changed in the database by hand). A post that's up to date costs no Discord call (discord_hash).
 */
export async function resyncAnnouncements(): Promise<void> {
  if (!announceConfigured()) return;
  const rows = (await (await getDb()).query(
    `SELECT id FROM events WHERE discord_message_id IS NOT NULL AND (status = 'scheduled' OR starts_at > NOW() - INTERVAL '7 days')
     ORDER BY starts_at`,
  )) as { id: string }[];
  rows.forEach((r, i) => refreshAnnouncement(r.id, EDIT_DELAY_MS + i * 1000));
}

async function editPost(eventId: string): Promise<void> {
  const row = await postRow(eventId);
  if (!row?.discord_message_id || !row.discord_channel_id) return;
  const game = await postGame(eventId);
  if (!game) return;
  const { body, hash } = render(game);
  if (hash === row.discord_hash) return;
  const db = await getDb();
  try {
    await discordRequest("PATCH", `/channels/${row.discord_channel_id}/messages/${row.discord_message_id}`, body);
  } catch (err) {
    if (err instanceof DiscordError && err.status === 404) {
      // Deleted in Discord: forget it, so the page offers «Анонс в Дискорд» again.
      await db.query("UPDATE events SET discord_channel_id = NULL, discord_message_id = NULL, discord_hash = NULL WHERE id = $1", [eventId]);
      return;
    }
    throw err;
  }
  await db.query("UPDATE events SET discord_hash = $2 WHERE id = $1", [eventId, hash]);
}
