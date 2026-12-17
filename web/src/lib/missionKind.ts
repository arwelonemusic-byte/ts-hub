import type { Mission } from "./types";

/**
 * What a mission's games are (`missions.kind`, migration 015):
 * - "op": an operation, with slots, a plan, a Markers.layer and combat stats;
 * - "training": a training (Wednesday drills), «Тренировка»;
 * - "photo": «Фотоклуб Кокет», a photo event with the KOKET camera: no AI, no shooting (user request 2026-12-17).
 * Trainings and photo events alike take «Я приду!» instead of slots, have no plan and no stats, and stay out of the
 * Миссии catalog. Ask what a check means (isOp) rather than which kind it is, where both behave alike.
 */
export type MissionKind = "op" | "training" | "photo";

export const MISSION_KINDS: MissionKind[] = ["op", "training", "photo"];

type HasKind = Pick<Mission, "kind">;

export const kindOf = (m: HasKind): MissionKind => m.kind ?? "op";

/** An operation: slots, plan, Markers.layer, combat stats, bingo and awards. Trainings and photo events have none. */
export const isOp = (m: HasKind) => kindOf(m) === "op";
export const isTraining = (m: HasKind) => kindOf(m) === "training";
export const isPhotoClub = (m: HasKind) => kindOf(m) === "photo";

/** The i18n key of the hero's kicker and the kind's chip: «Operation», «Тренировка», «Фотоклуб Кокет». */
export function kickerKey(m: HasKind): "event.kicker" | "event.kicker.training" | "event.kicker.photo" {
  const kind = kindOf(m);
  if (kind === "training") return "event.kicker.training";
  if (kind === "photo") return "event.kicker.photo";
  return "event.kicker";
}

export const isMissionKind = (v: unknown): v is MissionKind => MISSION_KINDS.includes(v as MissionKind);

/**
 * The briefing as the pages show it: a photo event has no sides (user request 2026-12-17: no «За кого / Против кого»,
 * the briefing only describes the event). The mission keeps them, so going back to "op" gives them back.
 */
export function shownBriefing(m: Pick<Mission, "kind" | "briefing">): Mission["briefing"] {
  if (!m.briefing || !isPhotoClub(m) || !m.briefing.sides) return m.briefing;
  return { sections: m.briefing.sections };
}
