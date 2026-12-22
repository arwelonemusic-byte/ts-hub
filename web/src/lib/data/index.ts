import type { HubEvent, Mission, MissionComment, MissionHistory, PastEvent, UpcomingEvent } from "@/lib/types";
import { fixAndFlankData, type FixAndFlankData } from "./fixAndFlank";
import { gamesData } from "./games";
import type { PlayerRow } from "@/lib/playerList";
import type { PlayerProfile } from "@/lib/playerProfile";
import { photoData, type PhotoData } from "./photos";
import type { Profiles } from "./players";

/**
 * Everything the pages read goes through this interface, so the sources behind it
 * change only in this folder. Missions (missions.ts) and games (games.ts) come from
 * the database.
 */
export interface HubData {
  /** Scheduled events from `now` on, soonest first. */
  listUpcoming(now: Date): Promise<UpcomingEvent[]>;
  /** Played events, newest first. */
  listPast(): Promise<PastEvent[]>;
  getEvent(id: string, now: Date): Promise<HubEvent | null>;
  /** A fingerprint of what changes on a game's page while people look at it (slots, attached plan, photo hearts); null = no such game. */
  getEventVersion(id: string): Promise<string | null>;
  /** Every event (played or scheduled) starting in [from, to), soonest first. */
  listBetween(from: Date, to: Date, now: Date): Promise<HubEvent[]>;
  /** Usual slots in [from, to) an admin called off (ISO starts), which the feed doesn't offer. */
  listSkippedSlots(from: Date, to: Date): Promise<string[]>;
  /** Start of the earliest and latest event on record — the feed's scroll limits. */
  getRange(now: Date): Promise<{ first: Date; last: Date } | null>;
  /** The whole mission catalogue, in no particular order. */
  listMissions(): Promise<Mission[]>;
  getMission(id: string): Promise<Mission | null>;
  /** The mission's Markers.layer file (for the planner), null when it has none. */
  getMarkersLayer(id: string): Promise<string | null>;
  /** A mission's games: scheduled ones soonest first, then played ones newest first. */
  listMissionEvents(missionId: string, now: Date): Promise<HubEvent[]>;
  /** How often a mission was played and the plans drawn for it. */
  getMissionHistory(missionId: string): Promise<MissionHistory>;
  /** Members' feedback on the mission page, newest first. */
  listMissionComments(missionId: string): Promise<MissionComment[]>;
  /** Who has a profile page: what turns a name into a link (components/PlayerLink.tsx). */
  getProfiles(): Promise<Profiles>;
  /** «Игроки»: every member who has played an operation, with their totals, in no particular order. */
  listPlayers(): Promise<PlayerRow[]>;
  /** A member's profile by players.id, null = no such member. Someone who has played no operation has `ops` 0. */
  getPlayerProfile(id: string): Promise<PlayerProfile | null>;
}

export function getHubData(): HubData {
  return gamesData;
}

/** «Мини-игры» → Fix and Flank: its maps, runs and comments (fixAndFlank.ts; mock data until its tables exist). */
export function getFixAndFlankData(): FixAndFlankData {
  return fixAndFlankData;
}

/** «Фотокарточки»: a played game's photos (photos.ts: developed by develop/eventPhotos.ts; a demo roll in dev without them). */
export function getPhotoData(): PhotoData {
  return photoData;
}
