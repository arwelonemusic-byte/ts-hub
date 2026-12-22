import { bareSlotName } from "../missions/slotRoles";

/**
 * The roles a player profile counts (user decision 2026-12-22): leadership first, so people want to take it more often,
 * and everything else in «Другие». Always in this order.
 */
export const PLAYED_ROLES = ["PL", "SL", "FTL", "Grenadier", "other"] as const;
export type PlayedRole = (typeof PLAYED_ROLES)[number];

interface NamedSlot {
  role: string;
  requiredRole?: string | null;
}

const key = (s: string | null | undefined) => (s ?? "").toLowerCase().replace(/[\s_-]+/g, "");
/** What mission makers call the PL's slot, without dots or spaces. The deputy («Зам. ком. взвода») isn't one. */
const PL_NAMES = ["pl", "platoonleader", "комвзвода", "командирвзвода"];

/**
 * The platoon leader's slot, by its Discord role or by its name: missions often ask only for the SL role there. A name
 * this list doesn't know makes it an SL's slot, going by the role.
 */
export function isPlSlot(slot: NamedSlot): boolean {
  if (key(slot.requiredRole) === "pl") return true;
  // "PL (Галактика)" is a PL too: what follows a bracket or a comma is a note.
  const name = bareSlotName(slot.role).split(/[(,/]/)[0].replace(/[.\s]+/g, "");
  return PL_NAMES.includes(name);
}

/** Which of the profile's roles a slot counts as: the PL by isPlSlot, the rest by the Discord role it needs. */
export function playedRole(slot: NamedSlot): PlayedRole {
  if (isPlSlot(slot)) return "PL";
  const role = key(slot.requiredRole);
  if (role === "sl") return "SL";
  if (role === "ftl") return "FTL";
  if (role === "grenadier") return "Grenadier";
  return "other";
}
