import { cookies } from "next/headers";
import { avatarUrl, discordConfigured, fetchGuildMemberByBot, mapRoleIdsToNames } from "./auth/discord";
import { getSession } from "./auth/session";
import { getDb } from "./db";

/** Who is looking at the page: the signed-in Discord user. */
export interface Viewer {
  discordId: string;
  name: string;
  avatar: string | null;
  /** Discord role names (DISCORD_ROLE_MAP), as of login. */
  roles: string[];
  /** Every Discord role id as the bot last saw it, mapped or not; empty when it couldn't ask (or a dev stand-in). */
  roleIds: string[];
  /** Full hub admin (`HUB_ADMIN_IDS` / `HUB_ADMIN_ROLES`). */
  isAdmin: boolean;
  /** Event admin (`HUB_EVENT_ADMIN_IDS` / `HUB_EVENT_ADMIN_ROLES`, plus full admins): ops, slots, announcements, finishing, and adding mission plans. */
  isEventAdmin: boolean;
  /** @mission officer: adds missions to the catalogue and edits their own. */
  isMissionMaker: boolean;
  /** Still on the Discord server: false once the bot finds they've left (the login cookie lives on for a week). */
  inGuild: boolean;
  /** A dev stand-in, not a real login (see below). */
  dev?: boolean;
}

/** Role names compare without case or spaces: the role map says "MachineGunner", slot templates "Machine Gunner". */
const roleKey = (r: string) => r.toLowerCase().replace(/[\s_-]+/g, "");

export function hasRole(viewer: Viewer, role: string): boolean {
  return viewer.roles.some((r) => roleKey(r) === roleKey(role));
}

const MISSION_MAKER_ROLE = "mission officer";

const list = (v: string | undefined) => (v ?? "").split(",").map((s) => s.trim()).filter(Boolean);
const matchesAnyRole = (roles: string[], targets: string[]) =>
  targets.length > 0 && roles.some((r) => targets.some((t) => roleKey(t) === roleKey(r)));
/** Hub admins: Discord role names (via DISCORD_ROLE_MAP) and/or Discord user IDs. */
const ADMIN_ROLES = list(process.env.HUB_ADMIN_ROLES);
const ADMIN_IDS = list(process.env.HUB_ADMIN_IDS);
/** Event admins (limited tier): Discord role names (via DISCORD_ROLE_MAP) and/or Discord user IDs. */
const EVENT_ADMIN_ROLES = list(process.env.HUB_EVENT_ADMIN_ROLES);
const EVENT_ADMIN_IDS = list(process.env.HUB_EVENT_ADMIN_IDS);

/**
 * On a dev machine without Discord OAuth configured, pages act as if a player
 * from the players table were signed in, so write flows can be tried locally.
 * Galaxy by default; switch with /api/dev/viewer?name=<display name or Discord username>. Display names carry clan
 * tags ("[лампас]VonScheer"), so the username ("vonscheer") is the easy one to type.
 */
export const DEV_VIEWER = process.env.NODE_ENV !== "production" && !discordConfigured();
export const DEV_VIEWER_COOKIE = "ts_hub_dev_viewer";
/** The cookie's value for "nobody signed in" (`/api/dev/viewer?out`). */
export const DEV_SIGNED_OUT = "-";
/** Comma-separated role names for the stand-in (`/api/dev/viewer?name=…&roles=SL,Rifleman`). */
export const DEV_ROLES_COOKIE = "ts_hub_dev_roles";
/** A plain member's roles, when the dev link doesn't say. */
const DEV_DEFAULT_ROLES = ["Rifleman"];
const DEV_DEFAULT = "Galaxy";
const DEV_ADMINS = new Set(["Galaxy"]);
const DEV_EVENT_ADMIN_ROLE = "event admin";

async function devViewer(): Promise<Viewer | null> {
  const jar = await cookies();
  const raw = jar.get(DEV_VIEWER_COOKIE)?.value;
  if (raw === DEV_SIGNED_OUT) return null;
  const rolesRaw = jar.get(DEV_ROLES_COOKIE)?.value;
  const roles = rolesRaw ? list(decodeURIComponent(rolesRaw)) : DEV_DEFAULT_ROLES;
  let name = DEV_DEFAULT;
  try {
    if (raw) name = decodeURIComponent(raw);
  } catch {
    // Not percent-encoded after all: keep the default.
  }
  // Not a member (or players not seeded): the stand-in still works, just without an id or avatar.
  const [m] = await (await getDb()).query(
    `SELECT discord_id, display_name, avatar_url FROM players WHERE display_name = $1 OR lower(username) = lower($1)
     ORDER BY (display_name = $1) DESC LIMIT 1`,
    [name],
  );
  if (m) name = String(m.display_name);
  const isAdmin = DEV_ADMINS.has(name);
  const isEventAdmin =
    isAdmin ||
    (!!m?.discord_id && EVENT_ADMIN_IDS.includes(String(m.discord_id))) ||
    matchesAnyRole(roles, EVENT_ADMIN_ROLES) ||
    roles.some((r) => roleKey(r) === roleKey(DEV_EVENT_ADMIN_ROLE));
  return {
    discordId: m?.discord_id ?? `dev:${name}`,
    name,
    avatar: m?.avatar_url ?? null,
    roles,
    roleIds: [],
    isAdmin,
    isEventAdmin,
    isMissionMaker: roles.some((r) => roleKey(r) === roleKey(MISSION_MAKER_ROLE)),
    inGuild: true,
    dev: true,
  };
}

/**
 * Roles as Discord has them now, checked with the bot at most every 10 minutes per member (the login cookie
 * holds them as of login; the Training Portal refreshes its copy the same way). Falls back to the login's.
 * A login cookie issued after the cached check skips the wait: the Training Portal re-issues it when a test
 * gives the player a role, so a refresh of the Hub then shows the new role (and opens its slots) at once.
 */
const ROLES_TTL_MS = 10 * 60_000;
interface Membership {
  roles: string[];
  roleIds: string[];
  inGuild: boolean;
}
const roleCache = ((globalThis as unknown as { __tsHubRoles?: Map<string, { at: number } & Membership> }).__tsHubRoles ??= new Map());

/**
 * Whether roles checked at `checkedAt` (ms) still stand for a cookie issued at `issuedAt` (JWT seconds).
 * `iat` is cut to the second, so the cookie counts as issued at the end of its second: a check made in that
 * same second is redone once, never on every request (the next check is later than the cookie).
 */
export function rolesCacheFresh(checkedAt: number, now: number, issuedAt?: number): boolean {
  if (now - checkedAt >= ROLES_TTL_MS) return false;
  if (issuedAt !== undefined && (issuedAt + 1) * 1000 > checkedAt) return false;
  return true;
}

async function currentRoles(userId: string, atLogin: string[], issuedAt?: number): Promise<Membership> {
  const hit = roleCache.get(userId);
  if (hit && rolesCacheFresh(hit.at, Date.now(), issuedAt)) return hit;
  const member = await fetchGuildMemberByBot(userId);
  // Left the server: no roles. Discord not answering: the login's roles, asked again next time.
  const inGuild = member !== "NOT_IN_GUILD";
  const roles = !inGuild ? [] : member ? mapRoleIdsToNames(member.roles) : atLogin;
  const roleIds = member && member !== "NOT_IN_GUILD" ? member.roles : [];
  if (member) roleCache.set(userId, { at: Date.now(), roles, roleIds, inGuild });
  return { roles, roleIds, inGuild };
}

export async function getViewer(): Promise<Viewer | null> {
  const session = await getSession();
  if (session) {
    const { roles, roleIds, inGuild } = await currentRoles(session.userId, session.roles, session.issuedAt);
    const isAdmin = ADMIN_IDS.includes(session.userId) || matchesAnyRole(roles, ADMIN_ROLES);
    const isEventAdmin = isAdmin || EVENT_ADMIN_IDS.includes(session.userId) || matchesAnyRole(roles, EVENT_ADMIN_ROLES);
    return {
      discordId: session.userId,
      name: session.displayName,
      avatar: avatarUrl(session.userId, session.avatar),
      roles,
      roleIds,
      isAdmin,
      isEventAdmin,
      isMissionMaker: roles.some((r) => roleKey(r) === roleKey(MISSION_MAKER_ROLE)),
      inGuild,
    };
  }
  return DEV_VIEWER ? devViewer() : null;
}
