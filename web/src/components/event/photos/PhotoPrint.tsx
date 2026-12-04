"use client";

import { Caveat } from "next/font/google";
import { useId, type CSSProperties, type Ref } from "react";
import { shortDate, time } from "@/lib/format";
import type { T } from "@/lib/i18n";
import type { GamePhoto } from "@/lib/types";
import styles from "./PhotoPrint.module.css";

// The handwriting on the back. It has Cyrillic, so Russian names are written in the same hand.
const caveat = Caveat({ subsets: ["latin", "cyrillic"] });

/** The white border, as a share of the picture's short side (a classic bordered print). */
const BORDER = 0.055;

/** Outer size of a print whose picture is `w` × `h`. */
export function printSize(w: number, h: number): { width: number; height: number; border: number } {
  const border = Math.round(Math.min(w, h) * BORDER);
  return { width: w + 2 * border, height: h + 2 * border, border };
}

const pad = (n: number) => String(n).padStart(2, "0");

/**
 * One photo as a printed paper photo: glossy front with a white border; with `back`, also its reverse (the paper's
 * print, the lab's line, and who took it written by hand), shown when `flipped`. The tilt and the light are CSS
 * variables (see PhotoPrint.module.css) that the lightbox sets on `printRef` as the pointer moves.
 */
export function PhotoPrint({
  photo,
  width,
  height,
  full = false,
  back = false,
  gloss = false,
  flipped = false,
  tracking = false,
  number,
  total,
  missionName,
  printRef,
  style,
  className = "",
  t,
}: {
  photo: GamePhoto;
  /** The picture's size in px; the border goes around it. */
  width: number;
  height: number;
  /** Load the full-size photo (the lightbox) rather than the roll's copy. */
  full?: boolean;
  back?: boolean;
  /** The lightbox's gloss, a light up and to the left that answers the tilt; without it, the roll's fixed glare. */
  gloss?: boolean;
  flipped?: boolean;
  /** The pointer is over it: follow the tilt quickly. */
  tracking?: boolean;
  /** Its place in the roll, from 1. */
  number: number;
  total: number;
  missionName: string;
  printRef?: Ref<HTMLDivElement>;
  style?: CSSProperties;
  className?: string;
  t: T;
}) {
  const patternId = useId();
  const size = printSize(width, height);
  const day = shortDate(photo.takenAt);
  return (
    <div
      ref={printRef}
      className={`${styles.print} ${tracking ? styles.tracking : ""} ${className}`}
      style={{ width: size.width, height: size.height, "--border": `${size.border}px`, ...style } as CSSProperties}
    >
      <div className={`${styles.flipper} ${flipped ? styles.flipped : ""}`}>
        <div className={`${styles.face} ${styles.front}`}>
          {/* The roll's copy shows at once while the full photo loads over it. */}
          <div className={styles.image} style={{ backgroundImage: `url(${photo.thumb})` }}>
            {/* eslint-disable-next-line @next/next/no-img-element -- already sized copies from /uploads; next/image would only re-encode them */}
            <img src={full ? photo.src : photo.thumb} alt="" width={photo.width} height={photo.height} draggable={false} loading={full ? "eager" : "lazy"} />
          </div>
          <div className={gloss ? styles.gloss : styles.glare} />
        </div>
        {back && (
          <div className={`${styles.face} ${styles.back}`} aria-hidden={!flipped}>
            <svg className={styles.backprint} aria-hidden>
              <defs>
                <pattern id={patternId} patternUnits="userSpaceOnUse" width="300" height="56" patternTransform="rotate(-24)">
                  <text x="0" y="30" fontSize="11" letterSpacing="2.5" fill="currentColor" fontFamily="var(--font-roboto), sans-serif">
                    {t("photos.back.paper")}
                  </text>
                </pattern>
              </defs>
              <rect width="100%" height="100%" fill={`url(#${patternId})`} />
            </svg>
            <div className={`${styles.note} ${caveat.className}`}>
              <span className={styles.noteBy}>{t("photos.back.by")}</span>
              <span className={styles.noteName}>{photo.photographer}</span>
              <span className={styles.noteLine}>
                {day}, {time(photo.takenAt)}
              </span>
              <span className={styles.noteLine}>«{missionName}»</span>
            </div>
            <span className={styles.labline}>
              № {pad(photo.frame ?? number)}/{pad(photo.roll || total)} · {photo.film ?? "TS 400"} · {day}
            </span>
          </div>
        )}
      </div>
    </div>
  );
}
