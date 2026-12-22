import type { PlayedRole } from "./slots/playedRole";
import type { AwardKind, ISODate, Mission } from "./types";

/** A member's public page (/players/<id>): what they did in the played operations. No trainings or photo events. */
export interface PlayerProfile {
  id: string;
  name: string;
  avatar: string | null;
  discordId: string | null;
  /** When they joined the Discord; unknown for some. */
  memberSince: ISODate | null;
  /** Missions of theirs in the catalogue. */
  authored: number;
  ops: number;
  kills: number;
  deaths: number;
  /** Awards won, the most frequent first. */
  trophies: { kind: AwardKind; count: number }[];
  /** Most bots killed in one operation; null = none killed yet. */
  best: { kills: number; missionName: string; at: ISODate } | null;
  /** The longest run of operations without missing one. `running`: it reaches the latest one played. */
  streak: { length: number; from: ISODate; to: ISODate; running: boolean };
  /** Operations without a death. */
  deathless: number;
  /** Operations they had a slot in (or led), by role; null = none: slots are known since the hub does the slotting. */
  roles: { counts: Record<PlayedRole, number>; games: number; since: ISODate } | null;
  /** Missions they've played, the latest first. */
  missions: Pick<Mission, "id" | "name" | "mapLabel" | "coverUrl">[];
  /** Missions in the catalogue they haven't played. */
  unplayed: number;
}

/** Equal counts: the ones to be proud of first. */
export const TROPHY_ORDER: AwardKind[] = [
  "untouchables",
  "butcher",
  "firstBlood",
  "demolitionist",
  "rocketman",
  "returnee",
  "toughNut",
  "notForLong",
  "firstToDie",
  "hitYourOwn",
];

/** Trophies per row: up to five in one row, more in two rows as even as they get (7 = 4 + 3). */
export const trophiesPerRow = (n: number) => (n <= 5 ? n : Math.ceil(n / 2));
