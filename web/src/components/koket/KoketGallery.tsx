"use client";

import Link from "next/link";
import { useState, type CSSProperties, type MouseEvent as ReactMouseEvent } from "react";
import { untilLabel } from "@/lib/develop/labels";
import { time } from "@/lib/format";
import { makeT, plural, type Locale } from "@/lib/i18n";
import type { GamePhoto } from "@/lib/types";
import { PhotoLightbox } from "../event/photos/PhotoLightbox";
import { PhotoPrint } from "../event/photos/PhotoPrint";
import { framedZip, saveFile } from "../event/photos/printFile";
import { buttonClass } from "../ui";

/** The picture's short side in the grid (px). */
const SHORT = 160;

/** -2.5..2.5 degrees, stable per photo: prints laid out by hand, never straight. */
function tiltOf(id: string): number {
  let h = 0;
  for (const c of id) h = (h * 31 + c.charCodeAt(0)) | 0;
  const t = ((h >>> 0) % 1000) / 1000;
  return (t - 0.5) * 5 || 1;
}

/**
 * A developed film as a grid of prints with their frame, stock and time; a print opens the hub's photo lightbox
 * (tilt, flip to the back, «Скачать» in its white border). «Скачать всё» is every print, framed the same way, as one zip.
 */
export function KoketGallery({
  token,
  photos,
  createdAt,
  zipNames,
  expiresAt,
  refused,
  locale,
}: {
  token: string;
  photos: GamePhoto[];
  /** When the film was developed: the zip's files carry it. */
  createdAt: string;
  /** The zip's name and its prints' names, in the order of `photos` (galleryZipNames). */
  zipNames: { archive: string; prints: string[] };
  expiresAt: string;
  refused: string[];
  locale: Locale;
}) {
  const t = makeT(locale);
  const [open, setOpen] = useState<number | null>(null);
  /** «Скачать всё» at work: the print being made (1-based) and how many. */
  const [zipping, setZipping] = useState<{ n: number; total: number } | null>(null);
  const mission = t("koket.gallery.mission");
  const zipHref = `/koket/${token}/zip`;

  // «Скачать всё»: the prints in their white border, framed and zipped here like «Скачать» in the lightbox.
  // Without a canvas (or if it fails) the link goes on to the server's zip of the bare prints.
  const downloadAll = async (e: ReactMouseEvent<HTMLAnchorElement>) => {
    e.preventDefault();
    if (zipping) return;
    setZipping({ n: 1, total: photos.length });
    try {
      const prints = photos.map((p, i) => ({ src: p.src, name: zipNames.prints[i] }));
      const zip = await framedZip(prints, new Date(createdAt), (done, total) => setZipping({ n: Math.min(done + 1, total), total }));
      saveFile(zip, zipNames.archive);
    } catch {
      const a = document.createElement("a");
      a.href = zipHref;
      a.click();
    } finally {
      setZipping(null);
    }
  };

  return (
    <div className="flex flex-col gap-8">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div className="flex flex-col gap-1">
          <h1 className="type-display-page text-fg">{t("koket.gallery.title")}</h1>
          <p className="type-body-m text-fg-secondary">
            {plural(locale, "koket.photos", photos.length)} · {t("koket.gallery.until", { until: untilLabel(expiresAt, locale) })}
          </p>
        </div>
        <div className="flex flex-wrap gap-3">
          <Link href="/koket" className={buttonClass("secondary", "m")}>
            {t("koket.gallery.more")}
          </Link>
          {photos.length > 0 && (
            <a href={zipHref} onClick={downloadAll} aria-busy={zipping !== null} className={buttonClass("outline", "m")}>
              {zipping ? t("koket.gallery.zipping", { n: zipping.n, total: zipping.total }) : t("koket.gallery.zip")}
            </a>
          )}
        </div>
      </div>

      {refused.length > 0 && (
        <p className="rounded-md bg-danger-subtle px-4 py-3 type-caption text-fg-danger">{t("koket.gallery.refused", { names: refused.join(", ") })}</p>
      )}

      <ul className="grid grid-cols-[repeat(auto-fill,minmax(260px,1fr))] items-center gap-x-6 gap-y-8">
        {photos.map((p, i) => {
          const landscape = p.width >= p.height;
          const w = landscape ? Math.round((SHORT * p.width) / p.height) : SHORT;
          const h = landscape ? SHORT : Math.round((SHORT * p.height) / p.width);
          return (
            <li key={p.id} className="flex flex-col items-center gap-3">
              <button
                type="button"
                onClick={() => setOpen(i)}
                aria-label={t("koket.gallery.open", { n: i + 1, total: photos.length })}
                className="rounded-xs transition-transform duration-200 hover:scale-[1.03] focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-line-accent"
                style={{ transform: `rotate(${tiltOf(p.id).toFixed(2)}deg)` } as CSSProperties}
              >
                <PhotoPrint photo={p} width={w} height={h} number={i + 1} total={photos.length} missionName={mission} t={t} className="drop-shadow-xl" />
              </button>
              <p className="type-caption text-fg-secondary tabular-nums">
                {[p.frame && p.roll ? t("koket.frame", { n: p.frame, roll: p.roll }) : null, p.film, time(p.takenAt)].filter(Boolean).join(" · ")}
              </p>
            </li>
          );
        })}
      </ul>

      {open !== null && <PhotoLightbox photos={photos} index={open} onIndex={setOpen} onClose={() => setOpen(null)} missionName={mission} locale={locale} t={t} />}
    </div>
  );
}
