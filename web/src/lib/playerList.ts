/**
 * «Игроки», the public list: everyone who has played an operation, with their totals. Trainings and photo events don't
 * count (user decision 2026-12-22). Safe for the client: the rows and their order; lib/data/players.ts builds them.
 */
export interface PlayerRow {
  /** "m<players.id>" for a member, "n:<in-game name>" for a name no admin has matched to one yet. */
  id: string;
  /** Their profile, /players/<memberId>; null for an unmatched name. */
  memberId: string | null;
  /** The member's display name, or the unmatched in-game name. */
  name: string;
  avatar: string | null;
  /** A member's in-game names, so a search by either finds them. */
  inGame: string[];
  ops: number;
  kills: number;
  /** Most bots killed in one operation. */
  best: number;
  deaths: number;
  /** Operations without a death. */
  deathless: number;
  awards: number;
  /** ISO start of the latest operation. */
  lastPlayed: string;
}

/** The sortable columns in their order; the first is the default and stays out of the URL. */
export const PLAYER_SORTS = ["ops", "kills", "best", "deaths", "deathless", "awards", "lastPlayed", "name"] as const;
export type PlayerSort = (typeof PLAYER_SORTS)[number];

/** Search and order, mirrored in the URL (?q=&sort=&dir=). */
export interface PlayerQuery {
  q: string;
  sort: PlayerSort;
  dir: "asc" | "desc";
}

/** Numbers and dates start from the biggest, names from А. */
export const firstDir = (sort: PlayerSort): PlayerQuery["dir"] => (sort === "name" ? "asc" : "desc");

export function parsePlayerQuery(p: { get(key: string): string | null }): PlayerQuery {
  const sort = PLAYER_SORTS.find((s) => s === p.get("sort")) ?? PLAYER_SORTS[0];
  const dir = p.get("dir");
  return { q: p.get("q") ?? "", sort, dir: dir === "asc" || dir === "desc" ? dir : firstDir(sort) };
}

export function playerSearch(q: PlayerQuery): string {
  const p = new URLSearchParams();
  if (q.q) p.set("q", q.q);
  if (q.sort !== PLAYER_SORTS[0]) p.set("sort", q.sort);
  if (q.dir !== firstDir(q.sort)) p.set("dir", q.dir);
  const s = p.toString();
  return s ? `?${s}` : "";
}

const lower = (s: string) => s.toLocaleLowerCase("ru");
/** Clan tags and symbols don't lead the order: "[BS] Jenya" sorts under J, "[BS]_XxX" under X. */
const sortName = (s: string) => s.replace(/\[[^\]]*\]/g, "").replace(/^[^\p{L}\p{N}]+/u, "") || s;
const byName = (a: PlayerRow, b: PlayerRow) => sortName(a.name).localeCompare(sortName(b.name), "ru") || a.id.localeCompare(b.id);

/** The in-game name a search found a member by, when their display name doesn't have it. */
export function matchedInGame(row: PlayerRow, q: string): string | null {
  const needle = lower(q.trim());
  if (!needle || lower(row.name).includes(needle)) return null;
  return row.inGame.find((n) => lower(n).includes(needle)) ?? null;
}

/** Ties go to whoever played more, then by name, whichever way the column runs. */
export function filterPlayers(rows: PlayerRow[], q: PlayerQuery): PlayerRow[] {
  const needle = lower(q.q.trim());
  const sign = q.dir === "asc" ? 1 : -1;
  const compare = (a: PlayerRow, b: PlayerRow) => {
    if (q.sort === "name") return byName(a, b);
    if (q.sort === "lastPlayed") return a.lastPlayed.localeCompare(b.lastPlayed);
    return a[q.sort] - b[q.sort];
  };
  return rows
    .filter((r) => !needle || lower(r.name).includes(needle) || r.inGame.some((n) => lower(n).includes(needle)))
    .sort((a, b) => sign * compare(a, b) || b.ops - a.ops || byName(a, b));
}
