"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useState } from "react";
import { number, shortDate } from "@/lib/format";
import { makeT, type Locale } from "@/lib/i18n";
import {
  filterPlayers,
  firstDir,
  matchedInGame,
  parsePlayerQuery,
  PLAYER_SORTS,
  playerSearch,
  type PlayerQuery,
  type PlayerRow,
  type PlayerSort,
} from "@/lib/playerList";
import { buttonClass, Icon } from "../ui";
import { MemberAvatar } from "./MemberAvatar";

const STATS = PLAYER_SORTS.filter((s) => s !== "name");
const FIELD = "h-11 w-full rounded-lg border border-line bg-surface type-body-m text-fg outline-none focus:border-line-strong";

/**
 * «Игроки»: a table sorted by its column headers, the same column again turns the order around. Phones have room for
 * one number: they show the one the list is sorted by and pick it in a select.
 */
export function PlayerList({ players, locale }: { players: PlayerRow[]; locale: Locale }) {
  const t = makeT(locale);
  // From the URL, not the server's render, so Back brings the search and the order back (as in MissionCatalog).
  const params = useSearchParams();
  const [query, setQuery] = useState(() => parsePlayerQuery(params));
  const update = (patch: Partial<PlayerQuery>) => {
    const next = { ...query, ...patch };
    setQuery(next);
    window.history.replaceState(null, "", playerSearch(next) || window.location.pathname);
  };
  const sortBy = (sort: PlayerSort) =>
    update({ sort, dir: sort === query.sort ? (query.dir === "asc" ? "desc" : "asc") : firstDir(sort) });

  const shown = filterPlayers(players, query);
  // Sorted by name, a phone still shows a number: how many operations.
  const phoneStat = query.sort === "name" ? "ops" : query.sort;
  const cell = (s: PlayerSort) => (s === phoneStat ? "" : "hidden lg:table-cell");
  const value = (p: PlayerRow, s: Exclude<PlayerSort, "name">) => (s === "lastPlayed" ? shortDate(p.lastPlayed) : number(p[s], locale));

  const header = (s: PlayerSort, align: string) => {
    const on = query.sort === s;
    return (
      <th key={s} scope="col" aria-sort={on ? (query.dir === "asc" ? "ascending" : "descending") : undefined} className={`p-0 ${cell(s)} ${s === "name" ? "table-cell!" : ""}`}>
        <button
          type="button"
          onClick={() => sortBy(s)}
          className={`flex h-11 w-full items-center gap-1 px-3 type-caption-strong whitespace-nowrap hover:text-fg ${align} ${on ? "text-fg" : "text-fg-secondary"}`}
        >
          {t(`players.col.${s}`)}
          <Icon name="chevron-down" className={`${on ? "" : "invisible"} ${query.dir === "asc" ? "rotate-180" : ""}`} />
        </button>
      </th>
    );
  };

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-col gap-3 sm:flex-row">
        <label className="relative flex w-full items-center sm:max-w-[360px]">
          <span className="sr-only">{t("players.find")}</span>
          <Icon name="search" className="pointer-events-none absolute left-3" />
          <input
            type="search"
            value={query.q}
            onChange={(e) => update({ q: e.target.value })}
            placeholder={t("players.find")}
            className={`${FIELD} pr-3 pl-9 placeholder:text-fg-tertiary`}
          />
        </label>
        <label className="relative flex items-center sm:w-60 lg:hidden">
          <span className="sr-only">{t("catalog.sort")}</span>
          <select
            value={query.sort}
            onChange={(e) => update({ sort: e.target.value as PlayerSort, dir: firstDir(e.target.value as PlayerSort) })}
            className={`${FIELD} cursor-pointer appearance-none pr-9 pl-3`}
          >
            {PLAYER_SORTS.map((s) => (
              <option key={s} value={s}>
                {t(`players.col.${s}`)}
              </option>
            ))}
          </select>
          <Icon name="chevron-down" className="pointer-events-none absolute right-2.5" />
        </label>
      </div>

      {shown.length === 0 ? (
        <div className="flex flex-col items-center gap-3 rounded-xl border border-dashed border-line-strong px-4 py-12 text-center">
          <span className="type-label-m text-fg-label">{t(players.length ? "players.empty.search" : "players.empty.none")}</span>
          {query.q && (
            <button type="button" onClick={() => update({ q: "" })} className={buttonClass("secondary", "m")}>
              {t("players.resetSearch")}
            </button>
          )}
        </div>
      ) : (
        <div className="overflow-hidden rounded-xl bg-surface px-2">
          <table className="w-full border-collapse">
            <thead>
              <tr>
                {header("name", "justify-start")}
                {STATS.map((s) => header(s, "justify-end"))}
              </tr>
            </thead>
            <tbody>
              {shown.map((p) => {
                const alias = matchedInGame(p, query.q);
                return (
                  <tr key={p.id} className="border-t border-line">
                    <th scope="row" className="relative w-full max-w-0 px-3 py-2.5 text-left">
                      <span className="flex items-center gap-3">
                        <MemberAvatar name={p.name} src={p.avatar} size={36} />
                        <span className="flex min-w-0 flex-col">
                          {p.memberId ? (
                            // The link covers its whole cell.
                            <Link href={`/players/${p.memberId}`} className="truncate type-label-m text-fg underline-offset-2 after:absolute after:inset-0 hover:underline">
                              {p.name}
                            </Link>
                          ) : (
                            <span className="truncate type-label-m text-fg">{p.name}</span>
                          )}
                          {alias && <span className="truncate type-caption text-fg-secondary">{t("players.inGame", { name: alias })}</span>}
                        </span>
                      </span>
                    </th>
                    {STATS.map((s) => (
                      <td
                        key={s}
                        // The chevron's width on the right, so numbers line up with their header's text.
                        className={`py-2.5 pr-8 pl-3 text-right whitespace-nowrap tabular-nums ${cell(s)} ${
                          query.sort === s ? "type-label-m text-fg" : "type-body-m text-fg-secondary"
                        }`}
                      >
                        {value(p, s)}
                      </td>
                    ))}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
