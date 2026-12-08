"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState, type DragEvent } from "react";
import type { DevelopStatus } from "@/lib/develop/jobs";
import { gearLabels, stockLabel, untilLabel } from "@/lib/develop/labels";
import { MAX_FRAMES, MAX_NEGATIVE_BYTES, multiExposureFrames, readShot, SHOT_HEAD_BYTES, type ShotInfo } from "@/lib/develop/shot";
import { longDate } from "@/lib/format";
import { makeT, plural, type Locale } from "@/lib/i18n";
import { buttonClass, Icon, ProgressBar } from "../ui";

interface Negative {
  id: string;
  file: File;
  url: string;
  shot: ShotInfo;
}

interface Refusal {
  name: string;
  reason: string;
}

const POLL_MS = 1500;
const ACTIVE = new Set(["queued", "developing"]);

/** The order the negatives were shot in (the gallery's order too). */
const byShot = (a: Negative, b: Negative) => a.shot.taken.localeCompare(b.shot.taken) || a.shot.exposure - b.shot.exposure;

/**
 * The upload side of «Проявка плёнки»: negatives dropped or picked here are read in the browser first (the shot
 * info in each JPEG's COM segment), shown as a contact sheet, then uploaded one by one, developed on the box and
 * opened as the member's gallery (/koket/<token>).
 */
export function DevelopFilm({ locale, initialJobs }: { locale: Locale; initialJobs: DevelopStatus[] }) {
  const t = makeT(locale);
  const router = useRouter();
  const [negatives, setNegatives] = useState<Negative[]>([]);
  const [refused, setRefused] = useState<Refusal[]>([]);
  const [dragging, setDragging] = useState(false);
  const [job, setJob] = useState<DevelopStatus | null>(() => initialJobs.find((j) => ACTIVE.has(j.phase)) ?? null);
  const [upload, setUpload] = useState<{ n: number; total: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const urls = useRef<string[]>([]);

  // The object URLs of the contact sheet go when the page does.
  useEffect(() => () => urls.current.forEach((u) => URL.revokeObjectURL(u)), []);

  const addFiles = useCallback(
    async (files: File[]) => {
      const added: Negative[] = [];
      const refusals: Refusal[] = [];
      const known = new Set(negatives.map((n) => `${n.file.name}:${n.file.size}`));
      let count = negatives.length;
      for (const file of files) {
        const key = `${file.name}:${file.size}`;
        if (known.has(key)) {
          refusals.push({ name: file.name, reason: "duplicate" });
          continue;
        }
        if (file.size > MAX_NEGATIVE_BYTES) {
          refusals.push({ name: file.name, reason: "tooBig" });
          continue;
        }
        const shot = readShot(new Uint8Array(await file.slice(0, SHOT_HEAD_BYTES).arrayBuffer()));
        if (typeof shot === "string") {
          refusals.push({ name: file.name, reason: shot });
          continue;
        }
        if (count >= MAX_FRAMES) {
          refusals.push({ name: file.name, reason: "tooMany" });
          continue;
        }
        const url = URL.createObjectURL(file);
        urls.current.push(url);
        known.add(key);
        count++;
        added.push({ id: key, file, url, shot });
      }
      setNegatives((list) => [...list, ...added].sort(byShot));
      setRefused(refusals);
      setError(null);
    },
    [negatives],
  );

  const remove = (id: string) => setNegatives((list) => list.filter((n) => n.id !== id));

  const onDrop = (e: DragEvent) => {
    e.preventDefault();
    setDragging(false);
    void addFiles(Array.from(e.dataTransfer.files));
  };

  // A development in the queue or on the box: poll it, then open its gallery.
  useEffect(() => {
    if (!job || !ACTIVE.has(job.phase)) return;
    const timer = setInterval(async () => {
      const res = await fetch(`/api/koket/jobs/${job.token}`, { cache: "no-store" }).catch(() => null);
      if (!res?.ok) return;
      const status = (await res.json()) as DevelopStatus;
      setJob(status);
      if (status.phase === "ready") router.push(`/koket/${status.token}`);
    }, POLL_MS);
    return () => clearInterval(timer);
  }, [job, router]);

  const develop = async () => {
    setError(null);
    const created = await fetch("/api/koket/jobs", { method: "POST" }).catch(() => null);
    const body = (await created?.json().catch(() => null)) as { token?: string; error?: string } | null;
    if (!created?.ok || !body?.token) {
      setError(t(body?.error === "busy" ? "koket.error.busy" : body?.error === "full" ? "koket.error.full" : "koket.error.network"));
      return;
    }
    const token = body.token;
    const refusals: Refusal[] = [];
    setUpload({ n: 0, total: negatives.length });
    for (const [i, n] of negatives.entries()) {
      const res = await fetch(`/api/koket/jobs/${token}/negatives?name=${encodeURIComponent(n.file.name)}`, {
        method: "POST",
        headers: { "Content-Type": "image/jpeg" },
        body: n.file,
      }).catch(() => null);
      if (!res) {
        setUpload(null);
        setError(t("koket.error.network"));
        return;
      }
      if (!res.ok) {
        const refusal = (await res.json().catch(() => null)) as { error?: string } | null;
        refusals.push({ name: n.file.name, reason: refusal?.error ?? "unreadable" });
      }
      setUpload({ n: i + 1, total: negatives.length });
    }
    const started = await fetch(`/api/koket/jobs/${token}/start`, { method: "POST" }).catch(() => null);
    setUpload(null);
    setRefused(refusals);
    if (!started?.ok) {
      setError(t(refusals.length === negatives.length ? "koket.failed.empty" : "koket.error.network"));
      return;
    }
    setJob((await started.json()) as DevelopStatus);
    setNegatives([]);
  };

  const working = upload !== null || (job !== null && ACTIVE.has(job.phase));
  const films = initialJobs.filter((j) => !ACTIVE.has(j.phase));
  const stocks = Object.entries(
    negatives.reduce<Record<string, number>>((acc, n) => {
      const label = stockLabel(t, n.shot.stock, n.shot.look);
      acc[label] = (acc[label] ?? 0) + 1;
      return acc;
    }, {}),
  );
  // Negatives the developer will print together: double (multiple) exposures, by "rollId|exposure"
  const multi = multiExposureFrames(negatives.map((n) => n.shot));
  const exposuresOf = (shot: ShotInfo) => multi.get(`${shot.rollId}|${shot.exposure}`) ?? 1;

  return (
    <div className="flex flex-col gap-10">
      {!working && (
        <section aria-label={t("koket.sheet.title")} className="flex flex-col gap-5 rounded-xl bg-inset p-5 md:p-7">
          <div
            onDragOver={(e) => {
              e.preventDefault();
              setDragging(true);
            }}
            onDragLeave={() => setDragging(false)}
            onDrop={onDrop}
            className={`flex flex-wrap items-center justify-between gap-4 rounded-lg border-[1.5px] border-dashed p-6 md:p-7 ${dragging ? "border-line-accent bg-accent-subtle" : "border-line-strong"}`}
          >
            <div className="flex flex-col gap-1">
              <p className="type-label-l text-fg">{t("koket.drop.title")}</p>
              <p className="type-caption text-fg-secondary">{t("koket.drop.hint", { max: MAX_FRAMES })}</p>
            </div>
            <button type="button" onClick={() => input.current?.click()} className={buttonClass("secondary", "m")}>
              {t("koket.drop.pick")}
            </button>
            <input
              ref={input}
              type="file"
              accept=".jpg,.jpeg,image/jpeg"
              multiple
              hidden
              onChange={(e) => {
                void addFiles(Array.from(e.target.files ?? []));
                e.target.value = "";
              }}
            />
          </div>

          {negatives.length > 0 && (
            <>
              <div className="flex flex-wrap items-baseline justify-between gap-3">
                <p className="type-label-l text-fg">
                  {t("koket.sheet.title")} · {plural(locale, "koket.sheet.count", negatives.length)}
                </p>
                <div className="flex items-center gap-4">
                  <p className="type-caption text-fg-secondary">{stocks.map(([label, n]) => `${label} × ${n}`).join(" · ")}</p>
                  <button type="button" onClick={() => setNegatives([])} className="type-caption-strong text-fg-secondary hover:text-fg">
                    {t("koket.sheet.clear")}
                  </button>
                </div>
              </div>
              <ul className="grid grid-cols-[repeat(auto-fill,minmax(168px,1fr))] gap-3">
                {negatives.map((n) => (
                  <li key={n.id} className="group relative flex flex-col gap-2 rounded-lg bg-surface p-2">
                    {/* eslint-disable-next-line @next/next/no-img-element -- a local file's object URL */}
                    <img src={n.url} alt="" className="aspect-[3/2] w-full rounded-xs bg-black object-contain" />
                    <div className="flex items-center justify-between gap-2 type-caption">
                      <span className="text-fg-body tabular-nums">
                        {n.shot.roll ? t("koket.frame", { n: n.shot.exposure, roll: n.shot.roll }) : t("koket.frameShort", { n: n.shot.exposure })}
                      </span>
                      <span className={`rounded-full px-2 ${n.shot.negative === "c41" ? "bg-accent-subtle text-fg-accent" : "bg-raised text-fg-body"}`}>
                        {stockLabel(t, n.shot.stock, n.shot.look)}
                      </span>
                    </div>
                    {(n.shot.filter || n.shot.flash || exposuresOf(n.shot) > 1) && (
                      <div className="type-caption text-fg-secondary">
                        {gearLabels(t, { ...n.shot, exposures: exposuresOf(n.shot) }).join(" · ")}
                      </div>
                    )}
                    <button
                      type="button"
                      onClick={() => remove(n.id)}
                      aria-label={t("koket.sheet.remove", { name: n.file.name })}
                      className="absolute right-3 top-3 flex size-7 items-center justify-center rounded-full bg-overlay opacity-0 transition-opacity focus-visible:opacity-100 group-hover:opacity-100"
                    >
                      <Icon name="close" />
                    </button>
                  </li>
                ))}
              </ul>
            </>
          )}

          {refused.length > 0 && (
            <ul className="flex flex-col gap-1 rounded-md bg-danger-subtle px-4 py-3 type-caption text-fg-danger">
              {refused.map((r) => (
                <li key={`${r.name}:${r.reason}`}>{t(`koket.refused.${r.reason}`, { name: r.name, max: MAX_FRAMES })}</li>
              ))}
            </ul>
          )}
          {error && <p className="type-body-s text-fg-danger">{error}</p>}

          {negatives.length > 0 && (
            <div className="flex justify-end">
              <button type="button" onClick={develop} className={buttonClass("primary", "m")}>
                {plural(locale, "koket.develop", negatives.length)}
              </button>
            </div>
          )}
        </section>
      )}

      {working && (
        <section aria-live="polite" className="flex flex-col gap-3.5 rounded-xl bg-inset p-5 md:p-7">
          <p className="type-label-l text-fg">
            {upload
              ? t("koket.uploading", { n: upload.n, total: upload.total })
              : job?.phase === "queued"
                ? t("koket.queued", { n: job.ahead })
                : t("koket.developing", { n: job?.done ?? 0, total: job?.total ?? 0 })}
          </p>
          <ProgressBar value={upload ? upload.n : (job?.done ?? 0)} max={upload ? upload.total : (job?.total ?? 1)} />
          {!upload && <p className="type-caption text-fg-secondary">{t("koket.progressHint")}</p>}
        </section>
      )}

      {job?.phase === "failed" && <p className="type-body-s text-fg-danger">{t(`koket.failed.${job.error ?? "failed"}`)}</p>}

      {films.length > 0 && (
        <section aria-label={t("koket.films.title")} className="flex flex-col gap-3">
          <h2 className="type-heading-s text-fg">{t("koket.films.title")}</h2>
          <ul className="flex flex-col divide-y divide-line rounded-xl bg-surface">
            {films.map((f) => (
              <li key={f.token} className="flex flex-wrap items-center justify-between gap-3 px-5 py-3.5">
                <span className="type-label-m text-fg-body">
                  {longDate(f.createdAt, locale)} · {plural(locale, "koket.photos", f.total)}
                </span>
                {f.phase === "ready" ? (
                  <span className="flex items-center gap-4">
                    <span className="type-caption text-fg-secondary">{t("koket.films.until", { until: untilLabel(f.expiresAt ?? f.createdAt, locale) })}</span>
                    <Link href={`/koket/${f.token}`} className={buttonClass("secondary", "s")}>
                      {t("koket.films.open")}
                    </Link>
                  </span>
                ) : (
                  <span className="type-caption text-fg-danger">{t("koket.films.failed")}</span>
                )}
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}
