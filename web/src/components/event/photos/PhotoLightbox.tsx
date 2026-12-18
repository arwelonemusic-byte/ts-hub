"use client";

import { useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode, type WheelEvent as ReactWheelEvent } from "react";
import { time } from "@/lib/format";
import type { Locale, T } from "@/lib/i18n";
import type { GamePhoto } from "@/lib/types";
import { buttonClass, Icon } from "../../ui";
import styles from "./PhotoLightbox.module.css";
import { PhotoPrint } from "./PhotoPrint";
import { framedPhoto, saveFile } from "./printFile";

/** How a print rests when nobody points at it: flat, facing the viewer (user request 2026-12-18; it used to rest
 * turned toward the light, 3° / −5°). It tilts only while the pointer is over it. */
const REST = { rx: 0, ry: 0 };
/** The most the pointer tilts it, in degrees. */
const TILT_X = 9;
const TILT_Y = 12;
/** Room the screen keeps around the print: the arrows at the sides, the close button and the controls below. */
const SIDE = 120;
const SIDE_NARROW = 16;
const TOP = 72;
const BOTTOM = 112;
/** A horizontal swipe this long (px) on a touch screen goes to the next or previous photo. */
const SWIPE = 50;
/**
 * Scrolling: this much wheel travel (px) turns one photo, then the wheel rests this long (ms), so a trackpad's
 * long, coasting scroll doesn't run through the whole roll. A pause longer than WHEEL_GAP starts a new count.
 */
const WHEEL_STEP = 40;
const WHEEL_REST = 380;
const WHEEL_GAP = 160;

/** The picture's size that makes the whole print (border included, see printSize) fit in `w` × `h`. */
function fit(photo: GamePhoto, w: number, h: number): { width: number; height: number } {
  const short = Math.min(photo.width, photo.height);
  const a = photo.width / short;
  const b = photo.height / short;
  const s = Math.max(40, Math.min(w / (a + 0.11), h / (b + 0.11)));
  return { width: Math.round(a * s), height: Math.round(b * s) };
}

/** The download's file name: «Another_Castle_03_Prais777.jpg» (mission, place in the roll, photographer). */
function downloadName(missionName: string, n: number, photographer: string): string {
  const part = (s: string) => s.normalize("NFC").replace(/[^\p{L}\p{N}]+/gu, "_").replace(/^_+|_+$/g, "");
  return `${[part(missionName), String(n).padStart(2, "0"), part(photographer)].filter(Boolean).join("_")}.jpg`;
}

function setPose(el: HTMLElement | null, p: { rx: number; ry: number }) {
  if (!el) return;
  el.style.setProperty("--rx", `${p.rx.toFixed(2)}deg`);
  el.style.setProperty("--ry", `${p.ry.toFixed(2)}deg`);
  // The tilt as -1..1 toward the pointer, for the gloss (PhotoPrint.module.css).
  el.style.setProperty("--nx", (p.ry / TILT_Y).toFixed(3));
  el.style.setProperty("--ny", (-p.rx / TILT_X).toFixed(3));
}

/**
 * The photos one at a time, as a print held up to the light: it tilts after the pointer and the gloss catches the
 * light, and a click on it (or Enter / Space) turns it over to who took it; «Скачать» saves the photo in its border. Arrows, ← →, the wheel and swipes go through the roll
 * in the order the photos were taken; Escape or a click beside it closes.
 */
export function PhotoLightbox({
  photos,
  index,
  onIndex,
  onClose,
  missionName,
  locale,
  t,
  extra,
}: {
  photos: GamePhoto[];
  index: number;
  onIndex: (i: number) => void;
  onClose: () => void;
  missionName: string;
  locale: Locale;
  t: T;
  /** More controls beside «Скачать» for the photo shown (a photo event's heart). */
  extra?: (photo: GamePhoto) => ReactNode;
}) {
  const photo = photos[index];
  const [flipped, setFlipped] = useState(false);
  const [from, setFrom] = useState<"left" | "right">("right");
  const [tracking, setTracking] = useState(false);
  const [view, setView] = useState<{ w: number; h: number } | null>(null);
  const dialog = useRef<HTMLDivElement>(null);
  const print = useRef<HTMLDivElement>(null);
  const frame = useRef(0);
  const swipe = useRef<{ x: number; y: number } | null>(null);
  const wheel = useRef({ sum: 0, last: 0, restUntil: 0 });
  const [saving, setSaving] = useState(false);

  const go = useCallback(
    (step: 1 | -1) => {
      const next = index + step;
      if (next < 0 || next >= photos.length) return;
      setFrom(step > 0 ? "right" : "left");
      setFlipped(false);
      onIndex(next);
    },
    [index, photos.length, onIndex],
  );

  // The screen's size decides the print's.
  useEffect(() => {
    const measure = () => setView({ w: window.innerWidth, h: window.innerHeight });
    measure();
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, []);

  // The page behind doesn't scroll while the lightbox is open; focus moves into it.
  useEffect(() => {
    const overflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    dialog.current?.focus({ preventScroll: true });
    return () => {
      document.body.style.overflow = overflow;
      cancelAnimationFrame(frame.current);
    };
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
      else if (e.key === "ArrowRight") go(1);
      else if (e.key === "ArrowLeft") go(-1);
      else if (e.key === "Tab" && dialog.current) {
        // Keep Tab inside the lightbox.
        const items = [...dialog.current.querySelectorAll<HTMLElement>('button:not([disabled]), [tabindex="0"]')];
        if (!items.length) return;
        const first = items[0];
        const last = items[items.length - 1];
        if (e.shiftKey && document.activeElement === first) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault();
          first.focus();
        }
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [go, onClose]);

  // The neighbours load in the background, so the next one is there at once.
  useEffect(() => {
    for (const p of [photos[index - 1], photos[index + 1]]) if (p) new Image().src = p.src;
  }, [index, photos]);

  // A new photo starts at rest; so does the first one, once the screen is measured and the print is there.
  const measured = view !== null;
  useEffect(() => setPose(print.current, REST), [photo.id, measured]);

  const onMove = (e: ReactPointerEvent) => {
    if (e.pointerType === "touch" || !print.current) return;
    const box = print.current.parentElement!.getBoundingClientRect();
    const nx = Math.max(-1, Math.min(1, ((e.clientX - box.left) / box.width) * 2 - 1));
    const ny = Math.max(-1, Math.min(1, ((e.clientY - box.top) / box.height) * 2 - 1));
    cancelAnimationFrame(frame.current);
    frame.current = requestAnimationFrame(() =>
      setPose(print.current, { rx: -ny * TILT_X, ry: nx * TILT_Y }),
    );
  };

  const onLeave = () => {
    setTracking(false);
    cancelAnimationFrame(frame.current);
    setPose(print.current, REST);
  };

  // Wheel down or right = the next photo, up or left = the one before.
  const onWheel = (e: ReactWheelEvent) => {
    const w = wheel.current;
    const now = e.timeStamp;
    if (now - w.last > WHEEL_GAP) w.sum = 0;
    w.last = now;
    if (now < w.restUntil) return;
    const delta = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
    // Line-based wheels (Firefox) report lines, not pixels.
    w.sum += e.deltaMode === 1 ? delta * 16 : delta;
    if (Math.abs(w.sum) < WHEEL_STEP) return;
    go(w.sum > 0 ? 1 : -1);
    w.sum = 0;
    w.restUntil = now + WHEEL_REST;
  };

  // «Скачать»: the photo in its white border, made in the browser from the full-size file.
  const download = async () => {
    const name = downloadName(missionName, index + 1, photo.photographer);
    setSaving(true);
    try {
      saveFile(await framedPhoto(photo.src), name);
    } catch {
      // No canvas (or it failed): the bare photo is better than nothing.
      const a = document.createElement("a");
      a.href = photo.src;
      a.download = name;
      a.click();
    } finally {
      setSaving(false);
    }
  };

  const onDown = (e: ReactPointerEvent) => {
    if (e.pointerType === "touch") swipe.current = { x: e.clientX, y: e.clientY };
  };

  const onUp = (e: ReactPointerEvent) => {
    const start = swipe.current;
    swipe.current = null;
    if (!start) return;
    const dx = e.clientX - start.x;
    if (Math.abs(dx) > SWIPE && Math.abs(dx) > Math.abs(e.clientY - start.y)) go(dx < 0 ? 1 : -1);
  };

  const narrow = (view?.w ?? 1200) < 640;
  const size = view ? fit(photo, view.w - 2 * (narrow ? SIDE_NARROW : SIDE), view.h - TOP - BOTTOM) : null;
  const navClass = "flex size-11 items-center justify-center rounded-full bg-raised/80 hover:bg-raised-hover disabled:invisible";

  return (
    <div
      ref={dialog}
      role="dialog"
      aria-modal="true"
      aria-label={t("photos.title")}
      tabIndex={-1}
      className="fixed inset-0 z-50 flex flex-col bg-black/85 outline-none backdrop-blur-sm"
      onMouseDown={(e) => e.target === e.currentTarget && onClose()}
      onWheel={onWheel}
    >
      <div className="flex shrink-0 items-center justify-end px-4 pt-4" style={{ height: TOP }} onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
        <button type="button" onClick={onClose} aria-label={t("photos.close")} className={navClass}>
          <Icon name="close" />
        </button>
      </div>

      <div
        className="relative flex min-h-0 flex-1 items-center justify-center"
        onMouseDown={(e) => e.target === e.currentTarget && onClose()}
        onPointerDown={onDown}
        onPointerUp={onUp}
        onPointerCancel={() => (swipe.current = null)}
      >
        {!narrow && (
          <button type="button" onClick={() => go(-1)} disabled={index === 0} aria-label={t("photos.prev")} className={`${navClass} absolute left-6`}>
            <Icon name="chevron-left-nav" />
          </button>
        )}
        {size && (
          <div
            key={photo.id}
            className={`${styles.held} ${from === "left" ? styles.fromLeft : ""}`}
            onPointerEnter={(e) => e.pointerType !== "touch" && setTracking(true)}
            onPointerMove={onMove}
            onPointerLeave={onLeave}
            // The print itself turns over: a click, or Enter / Space when it has focus.
            role="button"
            tabIndex={0}
            aria-pressed={flipped}
            aria-label={t("photos.flip")}
            title={t("photos.flip")}
            onClick={() => setFlipped((f) => !f)}
            onKeyDown={(e) => {
              if (e.key !== "Enter" && e.key !== " ") return;
              e.preventDefault();
              setFlipped((f) => !f);
            }}
          >
            <PhotoPrint
              photo={photo}
              width={size.width}
              height={size.height}
              full
              back
              flipped={flipped}
              tracking={tracking}
              number={index + 1}
              total={photos.length}
              missionName={missionName}
              printRef={print}
              gloss
              t={t}
            />
          </div>
        )}
        {!narrow && (
          <button
            type="button"
            onClick={() => go(1)}
            disabled={index === photos.length - 1}
            aria-label={t("photos.next")}
            className={`${navClass} absolute right-6`}
          >
            <Icon name="chevron-right-nav" />
          </button>
        )}
      </div>

      <div className="flex shrink-0 items-center justify-center gap-3 px-4 sm:gap-4" style={{ height: BOTTOM }} onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
        {narrow && (
          <button type="button" onClick={() => go(-1)} disabled={index === 0} aria-label={t("photos.prev")} className={navClass}>
            <Icon name="chevron-left-nav" />
          </button>
        )}
        <span className="text-right type-label-m text-fg-secondary tabular-nums sm:min-w-20">{t("photos.counter", { n: index + 1, total: photos.length })}</span>
        {/* The processed photo as a print: front only, in its white border. */}
        <button type="button" onClick={download} disabled={saving} className={buttonClass("secondary", "m")}>
          {t("photos.download")}
        </button>
        {extra?.(photo)}
        {/* When it was taken; a phone has no room for it (the back says it too). */}
        {!narrow && (
          <span className="min-w-20 type-label-m text-fg-secondary tabular-nums" lang={locale}>
            {time(photo.takenAt)}
          </span>
        )}
        {narrow && (
          <button type="button" onClick={() => go(1)} disabled={index === photos.length - 1} aria-label={t("photos.next")} className={navClass}>
            <Icon name="chevron-right-nav" />
          </button>
        )}
      </div>
    </div>
  );
}
