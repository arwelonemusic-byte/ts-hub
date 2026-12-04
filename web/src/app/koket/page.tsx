import type { Metadata } from "next";
import { DevelopFilm } from "@/components/koket/DevelopFilm";
import { KoketHeader } from "@/components/koket/KoketHeader";
import { buttonClass } from "@/components/ui";
import { memberJobs } from "@/lib/develop/jobs";
import { getT } from "@/lib/i18n-server";
import { getViewer } from "@/lib/viewer";

export async function generateMetadata(): Promise<Metadata> {
  const { t } = await getT();
  return { title: `${t("koket.title")} · TS Hub` };
}

/**
 * «Проявка плёнки» (user request 2026-12-04, design option C of the KOKET canvas): players who shot with the KOKET
 * camera outside an event upload the negatives the game saved and get their prints developed, for 24 hours.
 * Standalone: no link from the hub yet. Members of the Discord only (it runs on the game server's box).
 */
export default async function KoketPage() {
  const viewer = await getViewer();
  const { t, locale } = await getT();
  const jobs = viewer?.inGuild ? await memberJobs(viewer.discordId) : [];

  return (
    <main className="flex flex-col items-center px-4 pb-24 pt-10 md:px-8">
      <div className="flex w-full max-w-[1056px] flex-col gap-10">
        <KoketHeader name={viewer?.name ?? null} />
        <div className="flex flex-col gap-2">
          <h1 className="type-display-page text-fg">{t("koket.title")}</h1>
          <p className="max-w-[640px] type-body-l text-fg-secondary">{t("koket.intro")}</p>
        </div>
        {!viewer && (
          <div className="flex flex-wrap items-center justify-between gap-4 rounded-xl bg-inset p-7">
            <p className="type-body-m text-fg-body">{t("koket.signIn.text")}</p>
            <a href="/api/auth/login?next=/koket" className={buttonClass("primary", "m")}>
              {t("koket.signIn.button")}
            </a>
          </div>
        )}
        {viewer && !viewer.inGuild && <p className="rounded-xl bg-inset p-7 type-body-m text-fg-body">{t("koket.notMember")}</p>}
        {viewer?.inGuild && <DevelopFilm locale={locale} initialJobs={jobs} />}
      </div>
    </main>
  );
}
