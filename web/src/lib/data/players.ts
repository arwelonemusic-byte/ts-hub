import { getDb } from "../db";
import { isOp } from "../missionKind";
import type { PlayerRow } from "../playerList";
import { TROPHY_ORDER, type PlayerProfile } from "../playerProfile";
import { playedRole, PLAYED_ROLES, type PlayedRole } from "../slots/playedRole";
import type { AwardKind, LeaderboardEntry, Mission, PastEvent } from "../types";

/** Whom an in-game name belongs to (player_names, matched by an admin on /players/names). */
export interface NameOwner {
  id: string;
  name: string;
  avatar: string | null;
  discordId: string | null;
}

export async function loadNameOwners(): Promise<Map<string, NameOwner>> {
  const rows = (await (await getDb()).query(
    "SELECT pn.name, p.id, p.display_name, p.avatar_url, p.discord_id FROM player_names pn JOIN players p ON p.id = pn.player_id",
  )) as { name: string; id: string | number; display_name: string; avatar_url: string | null; discord_id: string | null }[];
  return new Map(rows.map((r) => [r.name, { id: String(r.id), name: r.display_name, avatar: r.avatar_url, discordId: r.discord_id }]));
}

/** What a player did in one game, under any of `names`: someone who came back under another name played it once. */
function inGame(e: PastEvent, names: string[]): { kills: number; deaths: number; awards: AwardKind[] } {
  const total = (board: LeaderboardEntry[] | undefined) => (board ?? []).reduce((n, x) => (names.includes(x.playerName) ? n + x.value : n), 0);
  return {
    kills: total(e.leaderboards?.aiKills),
    deaths: total(e.leaderboards?.deaths),
    awards: e.awards.filter((a) => a.players.some((p) => names.includes(p))).map((a) => a.kind),
  };
}

/**
 * Each member's totals over the played operations, their in-game names together. Names nobody is matched to aren't
 * listed (user decision 2026-12-22): guests who never joined the Discord.
 */
export function playerRows(past: PastEvent[], owners: Map<string, NameOwner>): PlayerRow[] {
  const rows = new Map<string, PlayerRow>();
  for (const e of past) {
    if (!isOp(e.mission)) continue;
    const here = new Map<string, string[]>();
    for (const a of e.attendance) {
      if (!a.attended) continue;
      const owner = owners.get(a.playerName);
      if (!owner) continue;
      const { id } = owner;
      here.set(id, [...(here.get(id) ?? []), a.playerName]);
      if (!rows.has(id)) {
        rows.set(id, {
          id,
          name: owner.name,
          avatar: owner.avatar,
          inGame: [],
          ops: 0,
          kills: 0,
          best: 0,
          deaths: 0,
          deathless: 0,
          awards: 0,
          lastPlayed: e.startsAt,
        });
      }
    }
    for (const [id, names] of here) {
      const row = rows.get(id)!;
      const { kills, deaths, awards } = inGame(e, names);
      row.ops++;
      row.kills += kills;
      row.best = Math.max(row.best, kills);
      row.deaths += deaths;
      if (deaths === 0) row.deathless++;
      row.awards += awards.length;
      if (e.startsAt > row.lastPlayed) row.lastPlayed = e.startsAt;
      for (const n of names) if (!row.inGame.includes(n)) row.inGame.push(n);
    }
  }
  return [...rows.values()];
}

/** Who has a profile page, by everything a name in the hub can come with. Ids are players.id. */
export interface Profiles {
  members: Set<string>;
  byDiscord: Map<string, string>;
  byInGame: Map<string, string>;
}

export function profilesOf(past: PastEvent[], owners: Map<string, NameOwner>): Profiles {
  const out: Profiles = { members: new Set(), byDiscord: new Map(), byInGame: new Map() };
  for (const e of past) {
    if (!isOp(e.mission)) continue;
    for (const a of e.attendance) {
      const owner = a.attended && owners.get(a.playerName);
      if (owner) out.members.add(owner.id);
    }
  }
  for (const [name, o] of owners) {
    if (!out.members.has(o.id)) continue;
    out.byInGame.set(name, o.id);
    if (o.discordId) out.byDiscord.set(o.discordId, o.id);
  }
  return out;
}

export interface MemberRecord {
  id: string;
  name: string;
  avatar: string | null;
  discordId: string | null;
  memberSince: string | null;
  /** In-game names matched to them. */
  names: string[];
  /** Their slots in played games, and the games they're on record as the PL of (known for some games before the hub's slotting). */
  slots: Map<string, { role: string; requiredRole: string | null }>;
  led: Set<string>;
}

export async function loadMember(id: string): Promise<MemberRecord | null> {
  if (!/^\d{1,18}$/.test(id)) return null;
  const db = await getDb();
  const [members, names, slots, led] = await Promise.all([
    db.query("SELECT id, display_name, avatar_url, discord_id, member_since FROM players WHERE id = $1", [id]) as Promise<
      { id: string | number; display_name: string; avatar_url: string | null; discord_id: string | null; member_since: Date | string | null }[]
    >,
    db.query("SELECT name FROM player_names WHERE player_id = $1", [id]) as Promise<{ name: string }[]>,
    db.query("SELECT event_id, role, required_role FROM event_slots WHERE player_id = $1", [id]) as Promise<
      { event_id: string; role: string; required_role: string | null }[]
    >,
    db.query("SELECT id FROM events WHERE platoon_leader_id = $1", [id]) as Promise<{ id: string }[]>,
  ]);
  const [m] = members;
  if (!m) return null;
  return {
    id: String(m.id),
    name: m.display_name,
    avatar: m.avatar_url,
    discordId: m.discord_id,
    memberSince: m.member_since ? new Date(m.member_since).toISOString() : null,
    names: names.map((n) => n.name),
    slots: new Map(slots.map((s) => [s.event_id, { role: s.role, requiredRole: s.required_role }])),
    led: new Set(led.map((e) => e.id)),
  };
}

export function playerProfile(member: MemberRecord, past: PastEvent[], missions: Mission[]): PlayerProfile {
  const games = past.filter((e) => isOp(e.mission)).sort((a, b) => a.startsAt.localeCompare(b.startsAt));
  const trophies = new Map<AwardKind, number>();
  const counts = Object.fromEntries(PLAYED_ROLES.map((r) => [r, 0])) as Record<PlayedRole, number>;
  const played = new Map<string, Mission>();
  const p = { ops: 0, kills: 0, deaths: 0, deathless: 0, roleGames: 0 };
  let since: string | null = null;
  let best: PlayerProfile["best"] = null;
  let streak: PlayerProfile["streak"] = { length: 0, from: "", to: "", running: false };
  let run: { length: number; from: string } = { length: 0, from: "" };

  for (const e of games) {
    const names = e.attendance.filter((a) => a.attended && member.names.includes(a.playerName)).map((a) => a.playerName);
    if (!names.length) {
      run = { length: 0, from: "" };
      continue;
    }
    const g = inGame(e, names);
    p.ops++;
    p.kills += g.kills;
    p.deaths += g.deaths;
    if (g.deaths === 0) p.deathless++;
    for (const kind of g.awards) trophies.set(kind, (trophies.get(kind) ?? 0) + 1);
    if (g.kills > (best?.kills ?? 0)) best = { kills: g.kills, missionName: e.mission.name, at: e.startsAt };

    run = { length: run.length + 1, from: run.from || e.startsAt };
    // An equal later run wins: it's the one that may still be going.
    if (run.length >= streak.length) streak = { ...run, to: e.startsAt, running: e === games.at(-1) };

    const slot = member.slots.get(e.id);
    const role = slot ? playedRole(slot) : member.led.has(e.id) ? "PL" : null;
    if (role) {
      counts[role]++;
      p.roleGames++;
      since ??= e.startsAt;
    }
    // Set again, so the map's order is by the latest game.
    played.delete(e.mission.id);
    played.set(e.mission.id, e.mission);
  }

  const catalogue = missions.filter((m) => isOp(m) && !m.archived);
  return {
    id: member.id,
    name: member.name,
    avatar: member.avatar,
    discordId: member.discordId,
    memberSince: member.memberSince,
    authored: member.discordId ? catalogue.filter((m) => m.authorIds.includes(member.discordId!)).length : 0,
    ops: p.ops,
    kills: p.kills,
    deaths: p.deaths,
    trophies: [...trophies]
      .map(([kind, count]) => ({ kind, count }))
      .sort((a, b) => b.count - a.count || TROPHY_ORDER.indexOf(a.kind) - TROPHY_ORDER.indexOf(b.kind)),
    best,
    streak,
    deathless: p.deathless,
    roles: since ? { counts, games: p.roleGames, since } : null,
    missions: [...played.values()].reverse().map(({ id, name, mapLabel, coverUrl }) => ({ id, name, mapLabel, coverUrl })),
    unplayed: catalogue.filter((m) => !played.has(m.id)).length,
  };
}
