"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { makeT, type Locale } from "@/lib/i18n";
import type { GamePhoto } from "@/lib/types";
import { PhotoLightbox } from "./PhotoLightbox";
import { PhotoPrint, printSize } from "./PhotoPrint";
import styles from "./PhotoRoll.module.css";

/** The pictures in the roll are this tall; the width follows each photo's shape. */
const ROLL_HEIGHT = 90;
/**
 * Each print shows this share of its width before the next one covers the rest: at most SHOW_MAX (a light overlap,
 * so the row reads as a pile rather than a grid), and less the more photos there are. A share, not pixels, so the
 * narrow portrait prints aren't buried first.
 */
const SHOW_MAX = 0.9;
/** Up to this many photos the whole roll fits the width; more, and it scrolls at the density FIT_MAX had. */
const FIT_MAX = 32;
/** Never less than this share, even on a phone; past it the roll scrolls too. */
const SHOW_MIN = 0.16;
/** Room at the row's ends for the tilted corners and the lifted print (px); the same as the strip's side padding. */
const PAD = 24;
/** The width the roll is laid out for until the page measures it: the section's widest. */
const ASSUMED_WIDTH = 1216 - 2 * PAD;

/** A stable number in [0, 1) from a string: random-looking, but a print keeps its angle between visits (and the
 * server and the browser agree on it). */
function unit(s: string, salt: number): number {
  let h = 0x811c9dc5 ^ salt;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193);
  return (h >>> 0) / 4294967296;
}

/** Every print lies a little turned, 1.5–5° either way, never straight. */
function tiltOf(id: string): number {
  const angle = 1.5 + unit(id, 1) * 3.5;
  return unit(id, 3) < 0.5 ? -angle : angle;
}

/** The share of each print left showing (the last print shows whole), for photos of these outer widths. */
function layoutShare(widths: number[], avail: number): number {
  // The density at which the first FIT_MAX photos fill the width; with fewer photos that is the whole roll.
  const fitted = widths.slice(0, FIT_MAX);
  const covered = fitted.slice(0, -1).reduce((a, b) => a + b, 0);
  if (!covered) return 1;
  return Math.max(SHOW_MIN, Math.min(SHOW_MAX, (avail - fitted[fitted.length - 1]) / covered));
}

/**
 * «Фотокарточки» on a played game's page: the photos players took in the game, as one row of prints in the order they
 * were taken. Up to FIT_MAX photos fit the page width, centred, overlapping more the more there are; a longer roll
 * scrolls sideways (wheel, trackpad, swipe), faded at the side there is more. A print opens the lightbox there.
 */
export function PhotoRoll({ photos, missionName, locale }: { photos: GamePhoto[]; missionName: string; locale: Locale }) {
  const t = useMemo(() => makeT(locale), [locale]);
  const [open, setOpen] = useState<number | null>(null);
  const [avail, setAvail] = useState(ASSUMED_WIDTH);
  // How far the roll can still scroll each way (px); 0 = at that end, or no scrolling.
  const [more, setMore] = useState({ left: 0, right: 0 });
  const strip = useRef<HTMLDivElement>(null);
  const items = useRef<(HTMLButtonElement | null)[]>([]);

  const measureScroll = useCallback(() => {
    const el = strip.current;
    if (!el) return;
    const left = Math.round(el.scrollLeft);
    const right = Math.round(el.scrollWidth - el.clientWidth - el.scrollLeft);
    setMore((m) => (m.left === left && m.right === right ? m : { left, right }));
  }, []);

  useEffect(() => {
    const el = strip.current;
    if (!el) return;
    const observer = new ResizeObserver(() => {
      setAvail(el.clientWidth - 2 * PAD);
      measureScroll();
    });
    observer.observe(el);
    // An ordinary mouse wheel scrolls the roll sideways while it has somewhere to go; at an end the page scrolls on.
    const onWheel = (e: WheelEvent) => {
      if (Math.abs(e.deltaX) >= Math.abs(e.deltaY) || el.scrollWidth <= el.clientWidth) return;
      const atStart = el.scrollLeft <= 0 && e.deltaY < 0;
      const atEnd = el.scrollLeft >= el.scrollWidth - el.clientWidth - 1 && e.deltaY > 0;
      if (atStart || atEnd) return;
      e.preventDefault();
      el.scrollLeft += e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      observer.disconnect();
      el.removeEventListener("wheel", onWheel);
    };
  }, [measureScroll]);

  const sizes = useMemo(
    () =>
      photos.map((p) => {
        const w = Math.round((ROLL_HEIGHT * p.width) / p.height);
        return { w, outer: printSize(w, ROLL_HEIGHT).width };
      }),
    [photos],
  );
  const show = useMemo(() => layoutShare(sizes.map((s) => s.outer), avail), [sizes, avail]);
  // The row's real width; when it is wider than the page, it scrolls.
  const rowWidth = sizes.reduce((sum, s, i) => sum + (i < sizes.length - 1 ? s.outer * show : s.outer), 0);
  const scrolls = rowWidth > avail + 1;

  useEffect(measureScroll, [measureScroll, show, photos]);

  const close = (last: number) => {
    setOpen(null);
    // Back to the print last looked at (scrolled into view), so keyboard users carry on from there.
    const el = items.current[last];
    el?.focus({ preventScroll: true });
    el?.scrollIntoView({ block: "nearest", inline: "nearest" });
  };

  return (
    <section aria-label={`${t("photos.title")} · ${photos.length}`} className="relative flex w-full max-w-[1216px] flex-col">
      <div
        ref={strip}
        onScroll={measureScroll}
        className={styles.strip}
        style={{ paddingInline: PAD, "--fade-left": more.left > 2 ? "1" : "0", "--fade-right": more.right > 2 ? "1" : "0" } as CSSProperties}
      >
        <ul className={`${styles.row} ${scrolls ? "" : styles.centred}`}>
          {photos.map((p, i) => {
            const tilt = tiltOf(p.id);
            return (
              // Each print slides over the one before, hiding all of it but `show`.
              <li key={p.id} className={styles.slot} style={i ? { marginLeft: -sizes[i - 1].outer * (1 - show) } : undefined}>
                <button
                  ref={(el) => {
                    items.current[i] = el;
                  }}
                  type="button"
                  aria-haspopup="dialog"
                  aria-label={t("photos.open", { n: i + 1, total: photos.length, name: p.photographer })}
                  onClick={() => setOpen(i)}
                  className={styles.item}
                  style={{ "--tilt": `${tilt.toFixed(2)}deg`, "--dy": `${Math.round((unit(p.id, 2) - 0.5) * 8)}px` } as CSSProperties}
                >
                  <PhotoPrint
                    photo={p}
                    width={sizes[i].w}
                    height={ROLL_HEIGHT}
                    number={i + 1}
                    total={photos.length}
                    missionName={missionName}
                    className={styles.print}
                    // A fixed light from the upper left, caught differently by each angle.
                    style={{ "--px": `${Math.round(25 - tilt * 3)}%`, "--py": "15%" } as CSSProperties}
                    t={t}
                  />
                </button>
              </li>
            );
          })}
        </ul>
      </div>
      {open !== null && (
        <PhotoLightbox photos={photos} index={open} onIndex={setOpen} onClose={() => close(open)} missionName={missionName} locale={locale} t={t} />
      )}
    </section>
  );
}
