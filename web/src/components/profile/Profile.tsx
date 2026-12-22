import Image from "next/image";
import Link from "next/link";
import type { CSSProperties, ReactNode } from "react";
import { MemberAvatar } from "@/components/roster/MemberAvatar";
import { Cover } from "@/components/ui";
import { dayMonth, monthYearOf, number } from "@/lib/format";
import { plural, type Locale, type T } from "@/lib/i18n";
import { trophiesPerRow, type PlayerProfile } from "@/lib/playerProfile";
import { PLAYED_ROLES } from "@/lib/slots/playedRole";
import type { AwardKind } from "@/lib/types";

/*
 * The sections of a player's profile (app/players/[id]), option B of the "TS Hub · Профиль игрока" canvas. A section
 * with nothing in it isn't shown.
 */

/** public/illustrations/trophies: the award illustrations cut to their edges, so they all stand equally big. */
const TROPHY_ART: Record<AwardKind, string> = {
  butcher: "butcher",
  demolitionist: "demolitionist",
  rocketman: "rocketman",
  firstBlood: "first-blood",
  firstToDie: "first-to-die",
  returnee: "returnee",
  notForLong: "not-for-long",
  hitYourOwn: "hit-your-own",
  untouchables: "untouchables",
  toughNut: "tough-nut",
};

function SectionTitle({ children, note }: { children: ReactNode; note?: string }) {
  return (
    <div className="flex items-baseline justify-between gap-4">
      <h2 className="type-heading-m text-fg">{children}</h2>
      {note && <span className="text-right type-body-s text-fg-secondary">{note}</span>}
    </div>
  );
}

export function ProfileHero({ profile: p, locale, t }: { profile: PlayerProfile; locale: Locale; t: T }) {
  const totals = [
    ["ops", p.ops],
    ["kills", p.kills],
    ["deaths", p.deaths],
  ] as const;
  return (
    <section className="flex flex-wrap items-center justify-between gap-6">
      <div className="flex min-w-0 items-center gap-5">
        <MemberAvatar name={p.name} src={p.avatar} size={88} />
        <div className="flex min-w-0 flex-col gap-1">
          <h1 className="type-heading-xl wrap-anywhere text-fg sm:type-display-event">{p.name}</h1>
          <p className="type-body-l text-fg-secondary">
            {p.memberSince && t("profile.since", { month: monthYearOf(p.memberSince, locale) })}
            {p.memberSince && p.authored > 0 && " · "}
            {p.authored > 0 && (
              <>
                {t("profile.author")}{" "}
                <Link href={`/missions?author=${encodeURIComponent(p.name)}`} className="whitespace-nowrap text-fg-accent underline-offset-2 hover:underline">
                  {plural(locale, "profile.authored", p.authored)}
                </Link>
              </>
            )}
          </p>
        </div>
      </div>
      {p.ops > 0 && (
        <dl className="flex flex-wrap gap-x-10 gap-y-4">
          {totals.map(([k, n]) => (
            <div key={k} className="flex flex-col-reverse gap-0.5">
              <dt className="type-body-s text-fg-secondary">{plural(locale, `profile.${k}`, n)}</dt>
              <dd className="type-heading-number text-fg">{number(n, locale)}</dd>
            </div>
          ))}
        </dl>
      )}
    </section>
  );
}

/** Every kind of award they've won, with how many times. Two to a row on phones. */
export function Trophies({ trophies, t }: { trophies: PlayerProfile["trophies"]; t: T }) {
  if (!trophies.length) return null;
  const perRow = trophiesPerRow(trophies.length);
  return (
    <section aria-label={t("profile.trophies")} className="pt-8">
      <ul
        className="mx-auto flex flex-wrap justify-center gap-y-10"
        // A fifth of the page each, however many there are; the list is as wide as one row, so the next starts a new one.
        style={{ "--per-row": perRow, maxWidth: perRow * 243.2 } as CSSProperties}
      >
        {trophies.map(({ kind, count }) => (
          <li key={kind} className="flex w-1/2 flex-col items-center gap-4 md:w-[calc(100%/var(--per-row)-0.1px)]">
            <Image src={`/illustrations/trophies/${TROPHY_ART[kind]}.png`} alt="" width={120} height={120} className="size-30 object-contain" />
            <div className="flex w-full flex-col items-center gap-1 px-2 text-center">
              <span className="type-heading-number text-fg-accent">×{count}</span>
              <span className="type-heading-xxs text-fg">{t(`award.${kind}`)}</span>
              <span className="max-w-[200px] type-body-s text-fg-secondary">{t(`award.how.${kind}`)}</span>
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}

export function Records({ profile: p, locale, t }: { profile: PlayerProfile; locale: Locale; t: T }) {
  const records: { key: string; n: number; note: string }[] = [];
  if (p.best) records.push({ key: "best", n: p.best.kills, note: `${p.best.missionName}, ${dayMonth(p.best.at, locale)}` });
  // One operation isn't a run of them.
  if (p.streak.length > 1) {
    const from = dayMonth(p.streak.from, locale);
    records.push({
      key: "streak",
      n: p.streak.length,
      note: p.streak.running ? t("profile.streak.running", { from }) : t("profile.streak.over", { from, to: dayMonth(p.streak.to, locale) }),
    });
  }
  if (p.deathless) records.push({ key: "deathless", n: p.deathless, note: plural(locale, "profile.deathless.of", p.ops) });
  if (!records.length) return null;
  return (
    <section className="flex flex-col gap-4">
      <SectionTitle>{t("profile.records")}</SectionTitle>
      <ul className="grid gap-3 md:grid-cols-3">
        {records.map((r) => (
          <li key={r.key} className="flex items-center gap-5 rounded-xl bg-surface p-5">
            <span className="type-display-event text-fg">{number(r.n, locale)}</span>
            <span className="flex min-w-0 flex-col gap-0.5">
              <span className="type-label-l text-fg">{plural(locale, `profile.${r.key}`, r.n)}</span>
              <span className="type-body-s text-fg-secondary">{r.note}</span>
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}

/** Leadership first and in accent, zeros included: an empty bar is an invitation. «Другие» stays grey. */
export function Roles({ roles, locale, t }: { roles: PlayerProfile["roles"]; locale: Locale; t: T }) {
  if (!roles) return null;
  return (
    <section className="flex flex-col gap-4">
      <SectionTitle note={t("profile.roles.since", { games: plural(locale, "players.games", roles.games), month: monthYearOf(roles.since, locale) })}>
        {t("profile.roles")}
      </SectionTitle>
      <ul className="grid gap-x-12 gap-y-6 sm:grid-cols-2 lg:grid-cols-5">
        {PLAYED_ROLES.map((role) => {
          const n = roles.counts[role];
          const other = role === "other";
          return (
            <li key={role} className="flex flex-col gap-2.5">
              <span className="flex items-baseline justify-between gap-3">
                <span className={`type-heading-xs ${other ? "text-fg-secondary" : "text-fg"}`}>{t(`profile.role.${role}`)}</span>
                <span className={`type-heading-number ${n && !other ? "text-fg" : "text-fg-secondary"}`}>{n}</span>
              </span>
              <span aria-hidden className="h-1 overflow-hidden rounded-[2px] bg-raised">
                <span className={`block h-full rounded-[2px] ${other ? "bg-dot-played" : "bg-accent"}`} style={{ width: `${(n / roles.games) * 100}%` }} />
              </span>
              <span className="type-body-s text-fg-secondary">{t(`profile.role.${role}.name`)}</span>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

export function MissionCollection({ profile: p, locale, t }: { profile: PlayerProfile; locale: Locale; t: T }) {
  const n = p.missions.length;
  return (
    <section className="flex flex-col gap-4">
      <SectionTitle note={t("profile.missions.of", { n, total: n + p.unplayed })}>{t("profile.missions")}</SectionTitle>
      <ul className="grid grid-cols-2 gap-3 sm:grid-cols-[repeat(auto-fill,minmax(180px,1fr))]">
        {p.missions.map((m) => (
          <li key={m.id}>
            <Link href={`/missions/${m.id}`} className="block rounded-lg ring-line-strong hover:ring-1">
              <Cover mission={m} sizes="(min-width: 640px) 200px, 50vw" noCoverLabel={t("past.noCover")} />
            </Link>
          </li>
        ))}
        {p.unplayed > 0 && (
          <li>
            <Link
              href="/missions"
              className="flex aspect-[16/10] flex-col items-center justify-center gap-0.5 rounded-lg border border-dashed border-line-strong text-center type-body-s text-fg-secondary hover:text-fg"
            >
              <span className="type-heading-m text-fg">{p.unplayed}</span>
              {plural(locale, "profile.unplayed", p.unplayed)}
            </Link>
          </li>
        )}
      </ul>
    </section>
  );
}
