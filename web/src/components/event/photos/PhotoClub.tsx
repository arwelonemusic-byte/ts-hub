"use client";

import { useMemo, useState, useTransition, type CSSProperties, type ReactNode } from "react";
import { makeT, plural, type Locale, type T } from "@/lib/i18n";
import { toggleHeart } from "@/lib/photos/actions";
import { groupByPhotographer, HEARTS_PER_GAME, topPhotos, type PhotoHearts } from "@/lib/photos/gallery";
import type { GamePhoto } from "@/lib/types";
import { Avatar } from "../Avatar";
import { Icon } from "../../ui";
import styles from "./PhotoClub.module.css";
import { PhotoLightbox } from "./PhotoLightbox";
import { PhotoPrint } from "./PhotoPrint";

/** The pictures' height in the gallery and in the top; the width follows each photo's shape. */
const GRID_HEIGHT = 120;
const TOP_HEIGHT = 140;

/** A stable small angle per photo (as the roll's, but quieter: the prints lie side by side). */
function tiltOf(id: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < id.length; i++) h = Math.imul(h ^ id.charCodeAt(i), 0x01000193);
  const u = (h >>> 0) / 4294967296;
  return (u - 0.5) * 3;
}

/**
 * A played «Фотоклуб Кокет» game's page body (user request 2026-12-17): «Лучшие кадры» (the TOP_PHOTOS photos with
 * the most hearts) across the page, then the columns: the photos grouped by photographer, each with its heart, and
 * the page's other sections (`after`, under the gallery; `aside`). One lightbox goes through the gallery in its order.
 * Hearts change here at once and are sent to toggleHeart; the page's LiveRefresh brings everyone else's.
 */
export function PhotoClub({
  eventId,
  photos,
  hearts,
  signedIn,
  missionName,
  locale,
  after,
  aside,
}: {
  eventId: string;
  /** In the order taken. */
  photos: GamePhoto[];
  hearts: PhotoHearts;
  signedIn: boolean;
  missionName: string;
  locale: Locale;
  after: ReactNode;
  aside: ReactNode;
}) {
  const t = useMemo(() => makeT(locale), [locale]);
  // The server's hearts, with the viewer's own change shown before the page comes back with it.
  const [shown, setShown] = useState(hearts);
  const [seen, setSeen] = useState(hearts);
  if (seen !== hearts) {
    setSeen(hearts);
    setShown(hearts);
  }
  const [message, setMessage] = useState<string | null>(null);
  const [, startTransition] = useTransition();
  const [open, setOpen] = useState<number | null>(null);

  const groups = useMemo(() => groupByPhotographer(photos), [photos]);
  // The lightbox goes through the photos as the gallery shows them: photographer by photographer.
  const ordered = useMemo(() => groups.flatMap((g) => g.photos), [groups]);
  const indexOf = useMemo(() => new Map(ordered.map((p, i) => [p.key, i])), [ordered]);
  const top = topPhotos(photos, shown.counts);
  const left = HEARTS_PER_GAME - shown.mine.length;

  const toggle = (key: string) => {
    const had = shown.mine.includes(key);
    if (!had && left <= 0) {
      setMessage(t("photos.hearts.none"));
      return;
    }
    setMessage(null);
    const before = shown;
    const n = (shown.counts[key] ?? 0) + (had ? -1 : 1);
    setShown({
      counts: { ...shown.counts, [key]: n },
      mine: had ? shown.mine.filter((k) => k !== key) : [...shown.mine, key],
    });
    startTransition(async () => {
      try {
        const res = await toggleHeart(eventId, key);
        if ("error" in res) {
          setShown(before);
          setMessage(t(res.error === "noHearts" ? "photos.hearts.none" : "photos.hearts.error"));
        }
      } catch {
        setShown(before);
        setMessage(t("photos.hearts.error"));
      }
    });
  };

  const heart = (p: GamePhoto, size: "s" | "m" = "s") => (
    <HeartButton
      key={`heart-${p.key}`}
      count={shown.counts[p.key] ?? 0}
      mine={shown.mine.includes(p.key)}
      // Signed out, the heart leads to the login.
      onClick={signedIn ? () => toggle(p.key) : null}
      size={size}
      t={t}
    />
  );

  const print = (p: GamePhoto, height: number, rank?: number) => {
    const width = Math.round((height * p.width) / p.height);
    const i = indexOf.get(p.key) ?? 0;
    return (
      <div key={p.key} className={styles.cell}>
        {rank !== undefined && (
          <span className={`${styles.rank} flex size-7 items-center justify-center rounded-full bg-accent type-label-s text-fg-on-accent`}>{rank}</span>
        )}
        <button
          type="button"
          aria-haspopup="dialog"
          aria-label={t("photos.open", { n: i + 1, total: ordered.length, name: p.photographer })}
          onClick={() => setOpen(i)}
          className={styles.item}
          style={{ "--tilt": `${tiltOf(p.id).toFixed(2)}deg` } as CSSProperties}
        >
          <PhotoPrint
            photo={p}
            width={width}
            height={height}
            number={i + 1}
            total={ordered.length}
            missionName={missionName}
            className={styles.print}
            style={{ "--px": "25%", "--py": "15%" } as CSSProperties}
            t={t}
          />
        </button>
        <div className="flex items-center gap-2">
          {heart(p)}
          {rank !== undefined && <span className="max-w-40 truncate type-caption text-fg-secondary">{p.photographer}</span>}
        </div>
      </div>
    );
  };

  return (
    <>
      {top.length > 0 && (
        <section aria-labelledby="photos-top" className="relative flex w-full max-w-[1216px] flex-col gap-5 rounded-xl bg-surface p-6">
          <h2 id="photos-top" className="type-heading-l text-fg">
            {t("photos.top")}
          </h2>
          <div className={`${styles.grid} ${styles.top}`}>{top.map((p, i) => print(p, TOP_HEIGHT, i + 1))}</div>
        </section>
      )}
      <div className="relative flex w-full max-w-[1216px] flex-col gap-4 lg:flex-row lg:items-start">
        <div className="flex min-w-0 flex-1 flex-col gap-4">
          <section aria-labelledby="photos-gallery" className="flex flex-col gap-6 rounded-xl bg-surface p-6">
            <div className="flex flex-wrap items-baseline justify-between gap-x-6 gap-y-2">
              <h2 id="photos-gallery" className="type-heading-l text-fg">
                {t("photos.title")}
              </h2>
              <HeartsLeft left={left} signedIn={signedIn} t={t} />
            </div>
            {message && (
              <p role="status" className="-mt-3 type-body-s text-fg-danger">
                {message}
              </p>
            )}
            {photos.length === 0 && <p className="type-body-m text-fg-secondary">{t("photos.empty")}</p>}
            {groups.map((g) => (
              <div key={g.id} className="flex flex-col gap-4 border-t border-line pt-5 first-of-type:border-t-0 first-of-type:pt-0">
                <div className="flex items-center gap-3">
                  <Avatar name={g.name} src={g.avatarUrl} size={32} />
                  <span className="type-label-l text-fg">{g.name}</span>
                  <span className="type-body-s text-fg-tertiary">{plural(locale, "photos.count", g.photos.length)}</span>
                </div>
                <div className={styles.grid}>{g.photos.map((p) => print(p, GRID_HEIGHT))}</div>
              </div>
            ))}
          </section>
          {after}
        </div>
        <aside className="flex shrink-0 flex-col gap-4 lg:w-[360px]">{aside}</aside>
      </div>
      {open !== null && (
        <PhotoLightbox
          photos={ordered}
          index={open}
          onIndex={setOpen}
          onClose={() => setOpen(null)}
          missionName={missionName}
          locale={locale}
          t={t}
          extra={(p) => heart(p, "m")}
        />
      )}
    </>
  );
}

/** «Сердечки: ♥♥♡»: how many the viewer has left to give; signed out, a call to log in. */
function HeartsLeft({ left, signedIn, t }: { left: number; signedIn: boolean; t: T }) {
  if (!signedIn) {
    return (
      <a href="/api/auth/login" className="type-body-s text-fg-secondary underline-offset-2 hover:text-fg hover:underline">
        {t("photos.hearts.signIn")}
      </a>
    );
  }
  return (
    <span className="flex items-center gap-2 type-body-s text-fg-secondary" aria-label={t("photos.hearts.left", { n: left, max: HEARTS_PER_GAME })}>
      {t("photos.hearts.label")}
      <span className="flex gap-0.5" aria-hidden>
        {Array.from({ length: HEARTS_PER_GAME }, (_, i) => (
          <Icon key={i} name={i < left ? "heart-filled" : "heart"} />
        ))}
      </span>
    </span>
  );
}

function HeartButton({ count, mine, onClick, size, t }: { count: number; mine: boolean; onClick: (() => void) | null; size: "s" | "m"; t: T }) {
  const label = t(mine ? "photos.heart.take" : "photos.heart.give");
  const className = `flex items-center gap-1.5 rounded-full ${size === "m" ? "h-11 px-4" : "h-8 px-3"} ${
    mine ? "bg-danger-subtle text-fg-danger" : "bg-raised/80 text-fg-secondary hover:bg-raised-hover hover:text-fg"
  } type-label-s tabular-nums`;
  const body = (
    <>
      <Icon name={mine ? "heart-filled" : "heart"} />
      {count > 0 && count}
    </>
  );
  if (!onClick) {
    return (
      <a href="/api/auth/login" aria-label={`${t("photos.hearts.signIn")} · ${count}`} title={t("photos.hearts.signIn")} className={className}>
        {body}
      </a>
    );
  }
  return (
    <button type="button" onClick={onClick} aria-pressed={mine} aria-label={`${label} · ${count}`} title={label} className={className}>
      {body}
    </button>
  );
}
