import Link from "next/link";
import { AppHeader } from "@/components/AppHeader";
import { PlayerList } from "@/components/roster/PlayerList";
import { buttonClass } from "@/components/ui";
import { getHubData } from "@/lib/data";
import { plural } from "@/lib/i18n";
import { getT } from "@/lib/i18n-server";
import { unmatchedNames } from "@/lib/roster/links";
import { getViewer } from "@/lib/viewer";

/**
 * «Игроки», open to everyone (user request 2026-12-22): the members who have played operations, with search and an order by any
 * total. Admins get to the name matching (/players/names) from here.
 */
export default async function PlayersPage() {
  const [{ locale, t }, viewer, players] = await Promise.all([getT(), getViewer(), getHubData().listPlayers()]);
  const unmatched = viewer?.isAdmin ? await unmatchedNames() : 0;

  return (
    <>
      <AppHeader active="players" />
      <main className="flex flex-col items-center px-4 pb-16 pt-10 md:px-8">
        <div className="flex w-full max-w-[1216px] flex-col gap-8">
          <div className="flex flex-wrap items-end justify-between gap-4">
            <div className="flex flex-col gap-2">
              <h1 className="type-display-page text-fg">{t("players.title")}</h1>
              <p className="type-body-l text-fg-secondary">
                {plural(locale, "feed.players", players.length)} · {t("players.scope")}
              </p>
            </div>
            {viewer?.isAdmin && (
              <Link href="/players/names" className={buttonClass("secondary", "m")}>
                {t("players.names.title")}
                {unmatched > 0 && <span className="text-fg-accent">{unmatched}</span>}
              </Link>
            )}
          </div>
          <PlayerList players={players} locale={locale} />
        </div>
      </main>
    </>
  );
}
