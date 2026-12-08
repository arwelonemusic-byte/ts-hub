/*
 * A KOKET negative's shot info (Koket Camera addon, TS_PhotoShotInfo): the camera writes it into the
 * JPEG as a COM segment, "look=portra;stock=koket_portret_400;exposure=12;roll=36;taken=2026-12-04T14:05:33Z;
 * neg=c41;base=EBA569". `neg` + `base` mark a negative (c41 colour, bw black and white) and how to invert it.
 * A lens filter adds "filter=red;ft=880:80:10" (already baked into the negative by the camera; shown only).
 * A frame lit by the camera's flash adds "flash=fe15u" (the flash's id; its light is in the frame already).
 * "rollid=<id>" names the roll; "hold=1" says the film wasn't wound on after the shot, so the next one exposed the same
 * frame: the developer prints frames of one roll and number as one picture when all but the last say hold.
 * No Node imports: the page reads the files in the browser with the same code before uploading them.
 */

export type NegativeKind = "c41" | "bw";

export interface ShotInfo {
  look: string;
  stock: string;
  /** Frame on the roll, from 1 (0 = unknown). */
  exposure: number;
  /** Exposures on the roll (0 = unknown). */
  roll: number;
  /** ISO UTC, from the photographer's clock. */
  taken: string;
  negative: NegativeKind;
  /** RRGGBB */
  base: string;
  /** Lens filter id (red, yellow, green), "" without one. */
  filter: string;
  /** Id of the flash that fired for the frame (fe15u), "" without one. */
  flash: string;
  /** The roll this frame is on, "" when the negative doesn't say. */
  rollId: string;
  /** The film wasn't wound on after this shot: the next exposure went on the same frame (a double exposure). */
  hold: boolean;
}

/** Why a file can't be developed. */
export type ShotRefusal = "notJpeg" | "noInfo" | "notNegative";

/** The first COM segment's text, null when the headers have none; "notJpeg" when it isn't a JPEG. */
export function jpegComment(bytes: Uint8Array): string | null | "notJpeg" {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return "notJpeg";
  let i = 2;
  while (i + 4 <= bytes.length) {
    if (bytes[i] !== 0xff) return null;
    const marker = bytes[i + 1];
    if (marker === 0xda) return null; // start of scan: no more headers
    const length = (bytes[i + 2] << 8) | bytes[i + 3];
    if (marker === 0xfe) {
      let text = "";
      for (let k = i + 4; k < Math.min(i + 2 + length, bytes.length); k++) text += String.fromCharCode(bytes[k]);
      return text;
    }
    i += 2 + length;
  }
  return null;
}

const PLAIN = /^[A-Za-z0-9_:-]{0,48}$/;

/** The shot info of a negative's first bytes (64 KB is plenty: the COM segment sits right after APP0). */
export function readShot(bytes: Uint8Array): ShotInfo | ShotRefusal {
  const text = jpegComment(bytes);
  if (text === "notJpeg") return "notJpeg";
  if (!text) return "noInfo";
  const v: Record<string, string> = {};
  for (const part of text.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const value = part.slice(eq + 1);
    if (PLAIN.test(value)) v[part.slice(0, eq)] = value;
  }
  if (v.neg !== "c41" && v.neg !== "bw") return "notNegative";
  if (!/^[0-9A-Fa-f]{6}$/.test(v.base ?? "")) return "notNegative";
  const int = (s: string | undefined) => (s && /^\d+$/.test(s) ? Number(s) : 0);
  return {
    look: v.look ?? "",
    stock: v.stock ?? "",
    exposure: int(v.exposure),
    roll: int(v.roll),
    taken: v.taken ?? "",
    negative: v.neg,
    base: v.base.toUpperCase(),
    filter: v.filter ?? "",
    flash: v.flash ?? "",
    rollId: v.rollid ?? "",
    hold: v.hold === "1",
  };
}

/** The negatives that the developer will print as one double exposure, by "rollId|exposure": frames of one roll and
 *  number of which at least one was held (develop.frame_groups decides exactly; this is for the contact sheet). */
export function multiExposureFrames(shots: ShotInfo[]): Map<string, number> {
  const count = new Map<string, number>();
  const held = new Set<string>();
  for (const s of shots) {
    if (!s.rollId || !s.exposure) continue;
    const key = `${s.rollId}|${s.exposure}`;
    count.set(key, (count.get(key) ?? 0) + 1);
    if (s.hold) held.add(key);
  }
  return new Map([...count].filter(([key, n]) => n > 1 && held.has(key)));
}

/** Bytes read from the start of each file for `readShot`. */
export const SHOT_HEAD_BYTES = 65536;
/** The most a negative may weigh: a 4K crop at q92 is ~2 MB. */
export const MAX_NEGATIVE_BYTES = 8 * 1024 * 1024;
/** The most frames one development takes: two rolls. */
export const MAX_FRAMES = 72;
