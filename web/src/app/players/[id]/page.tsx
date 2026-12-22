import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { AppHeader } from "@/components/AppHeader";
import { MissionCollection, ProfileHero, Records, Roles, Trophies } from "@/components/profile/Profile";
import { Icon } from "@/components/ui";
import { getHubData } from "@/lib/data";
import { getT } from "@/lib/i18n-server";
import { getViewer } from "@/lib/viewer";

export async function generateMetadata({ params }: PageProps<"/players/[id]">): Promise<Metadata> {
  const profile = await getHubData().getPlayerProfile((await params).id);
  return profile?.ops ? { title: `${profile.name} · TS Hub` } : {};
}

/**
 * A player's public profile (user request 2026-12-22), option B of the "TS Hub · Профиль игрока" canvas
 * (https://claude.ai/artifact/ASS1NTdUf4Zn8k2th63HKr). A member who hasn't played an operation has none: only they
 * see the page, with what to do about it.
 */
export default async function PlayerPage({ params }: PageProps<"/players/[id]">) {
  const [{ id }, { locale, t }, viewer] = await Promise.all([params, getT(), getViewer()]);
  const profile = await getHubData().getPlayerProfile(id);
  if (!profile) notFound();
  const own = !!viewer && viewer.discordId === profile.discordId;
  if (!profile.ops && !own) notFound();

  return (
    <>
      <AppHeader active="players" />
      <main className="flex flex-col items-center px-4 pb-16 pt-8 md:px-8">
        <div className="flex w-full max-w-[1216px] flex-col gap-8">
          <Link href="/players" className="flex h-8 items-center gap-1.5 self-start type-label-s text-fg-secondary hover:text-fg">
            <Icon name="chevron-left" />
            {t("players.back")}
          </Link>
          <ProfileHero profile={profile} locale={locale} t={t} />
          {profile.ops ? (
            <>
              <Trophies trophies={profile.trophies} t={t} />
              <Records profile={profile} locale={locale} t={t} />
              <Roles roles={profile.roles} locale={locale} t={t} />
              <MissionCollection profile={profile} locale={locale} t={t} />
            </>
          ) : (
            <p className="rounded-xl bg-surface px-5 py-8 text-center type-body-l text-fg-secondary">{t("profile.empty")}</p>
          )}
        </div>
      </main>
    </>
  );
}
