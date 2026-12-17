import type { GamePhoto } from "../types";

/*
 * A «Фотоклуб Кокет» game's gallery, pure so the page (server) and the hearts (browser) share it: the photographers'
 * blocks and the «Лучшие кадры» top. Hearts themselves are in hearts.ts (the database) and actions.ts.
 */

/** Hearts each member has per game (user decision 2026-12-17), at most one per photo. */
export const HEARTS_PER_GAME = 3;
/** The top of the page: the photos with the most hearts. */
export const TOP_PHOTOS = 5;

export interface PhotoHearts {
  /** Hearts per photo key; photos without any are left out. */
  counts: Record<string, number>;
  /** The keys of the photos the viewer hearted. */
  mine: string[];
}

/**
 * «Лучшие кадры»: up to TOP_PHOTOS photos with at least one heart, most hearts first; a tie goes to the one taken
 * first. Hearts on photos the game no longer shows don't count.
 */
export function topPhotos<P extends GamePhoto>(photos: P[], counts: Record<string, number>): P[] {
  return photos
    .filter((p) => (counts[p.key] ?? 0) > 0)
    .sort((a, b) => counts[b.key] - counts[a.key] || a.takenAt.localeCompare(b.takenAt))
    .slice(0, TOP_PHOTOS);
}

/** One photographer's photos, in the order taken. */
export interface PhotoGroup<P extends GamePhoto = GamePhoto> {
  /** The member's id, else "name:<in-game name>". */
  id: string;
  name: string;
  avatarUrl: string | null;
  photos: P[];
}

/**
 * The gallery's blocks: one per photographer (a linked member's in-game names together), the one with most photos
 * first, then by name.
 */
export function groupByPhotographer<P extends GamePhoto>(photos: P[]): PhotoGroup<P>[] {
  const groups = new Map<string, PhotoGroup<P>>();
  for (const p of photos) {
    const id = p.photographerId ?? `name:${p.photographer}`;
    let g = groups.get(id);
    if (!g) groups.set(id, (g = { id, name: p.photographer, avatarUrl: p.avatarUrl ?? null, photos: [] }));
    g.photos.push(p);
  }
  for (const g of groups.values()) g.photos.sort((a, b) => a.takenAt.localeCompare(b.takenAt));
  return [...groups.values()].sort((a, b) => b.photos.length - a.photos.length || a.name.localeCompare(b.name, "ru"));
}
