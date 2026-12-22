import Image from "next/image";
import { Fragment, type ReactNode } from "react";
import { longDate, number, shortDate } from "@/lib/format";
import { plural, type Locale, type T } from "@/lib/i18n";
import { isOp } from "@/lib/missionKind";
import { squadsOf } from "@/lib/squads";
import { planOpenHref, TRAINING_URL } from "@/lib/links";
import type { Award, Briefing, LeaderboardEntry, Mission, MissionHistory, PastEvent, PlanRef, Slot, UpcomingEvent } from "@/lib/types";
import { AuthorLinks, PlayerLink } from "../PlayerLink";
import { buttonClass, ButtonLink, Eyebrow, Icon, ProgressBar, Tag } from "../ui";
import { CopyButton } from "./CopyButton";
import { CopyValue } from "./CopyValue";
import { AwardCard } from "./AwardCard";
import { AttachCodeForm, DetachButton } from "./PlanForms";
import { SlotAdminMenu, SlotButton, type SlotErrors } from "./SlotForms";
import { slottingOpen, takeBlock } from "@/lib/slots";
import type { Viewer } from "@/lib/viewer";

/**
 * A write action the viewer can't take here. Signed-out users are sent to log in;
 * signed-in users see it disabled, `title` saying why (by default: not wired up yet).
 */
function WriteAction({ signedIn, className, children, t, title }: { signedIn: boolean; className: string; children: ReactNode; t: T; title?: string }) {
  if (!signedIn) {
    return (
      <a href="/api/auth/login" className={className}>
        {children}
      </a>
    );
  }
  return (
    <button type="button" disabled title={title ?? t("slots.notWired")} className={className}>
      {children}
    </button>
  );
}

// ---------------------------------------------------------------- briefing

function BriefingSection({ title, gap = "gap-2.5", children }: { title: string; gap?: string; children: ReactNode }) {
  return (
    <section className={`flex flex-col ${gap}`}>
      <Eyebrow>{title}</Eyebrow>
      {children}
    </section>
  );
}

type Block = { list: string[] } | { text: string };

/** A section body as the catalogue stores it: paragraphs split by blank lines, "- " lines as list items. */
function blocks(body: string): Block[] {
  const out: Block[] = [];
  let para: string[] = [];
  let list: string[] = [];
  const flushPara = () => {
    if (para.length) out.push({ text: para.join("\n") });
    para = [];
  };
  const flushList = () => {
    if (list.length) out.push({ list });
    list = [];
  };
  for (const raw of body.split("\n")) {
    const line = raw.trim();
    if (line.startsWith("- ")) {
      flushPara();
      list.push(line.slice(2));
    } else if (!line) {
      flushPara();
      flushList();
    } else {
      flushList();
      para.push(line);
    }
  }
  flushPara();
  flushList();
  return out;
}

/** Sides first, then the author's sections; «Задачи» list items get the numbered badges. */
export function BriefingBody({ b, t }: { b: Briefing; t: T }) {
  const objectives = t("briefing.objectives");
  return (
    <>
      {(b.sides?.for || b.sides?.against) && (
        <div className="flex flex-wrap gap-x-10 gap-y-5">
          {b.sides.for && (
            <BriefingSection title={t("briefing.for")}>
              <p className="type-body-l text-fg-body">{b.sides.for}</p>
            </BriefingSection>
          )}
          {b.sides.against && (
            <BriefingSection title={t("briefing.against")}>
              <p className="type-body-l text-fg-body">{b.sides.against}</p>
            </BriefingSection>
          )}
        </div>
      )}
      {b.sections.map((sec) => (
        <BriefingSection key={sec.title} title={sec.title} gap="gap-3">
          {blocks(sec.body).map((blk, i) =>
            "text" in blk ? (
              <p key={i} className="whitespace-pre-line type-body-l text-fg-body">
                {blk.text}
              </p>
            ) : sec.title === objectives ? (
              <ol key={i} className="flex flex-col gap-3">
                {blk.list.map((o, n) => (
                  <li key={n} className="flex items-start gap-3">
                    <span className="mt-1 rounded-sm bg-accent-subtle px-1.5 py-[5px] type-code-badge text-fg-accent">
                      {String(n + 1).padStart(2, "0")}
                    </span>
                    <span className="type-body-l text-fg-body">{o}</span>
                  </li>
                ))}
              </ol>
            ) : (
              <ul key={i} className="flex list-disc flex-col gap-1 type-body-l text-fg-body">
                {blk.list.map((item, n) => (
                  <li key={n} className="ms-[22.5px]">
                    {item}
                  </li>
                ))}
              </ul>
            ),
          )}
        </BriefingSection>
      ))}
    </>
  );
}

/** Discord markdown, ready to paste: the sides in bold on their own lines, then a "# " heading per section. */
function briefingText(b: Briefing, t: T): string {
  const lines: string[] = [];
  if (b.sides?.for) lines.push(`**${t("briefing.for")}:** ${b.sides.for}`);
  if (b.sides?.against) lines.push(`**${t("briefing.against")}:** ${b.sides.against}`);
  for (const sec of b.sections) lines.push(`# ${sec.title}`, sec.body.trim());
  return lines.join("\n");
}

export function BriefingPanel({ b, t }: { b: Briefing; t: T }) {
  return (
    // id: the Discord announcement's «Полный брифинг» links here (lib/discord/template.ts).
    <section id="briefing" className="flex scroll-mt-[calc(var(--app-top)+36px)] flex-col gap-7 rounded-xl bg-surface p-6 md:p-8 lg:scroll-mt-[calc(var(--app-top)+12px)]">
      <div className="flex items-baseline justify-between">
        <h2 className="type-heading-l text-fg">{t("briefing.title")}</h2>
        <CopyButton text={briefingText(b, t)} label={t("briefing.copy")} copiedLabel={t("briefing.copied")} />
      </div>
      <BriefingBody b={b} t={t} />
    </section>
  );
}

/** Figma "Briefing (collapsed)": a 60px bar that expands in place. */
export function Collapsible({ title, t, children }: { title: string; t: T; children: ReactNode }) {
  return (
    <details className="group rounded-xl bg-surface">
      <summary className="flex h-15 cursor-pointer list-none items-center justify-between px-6 [&::-webkit-details-marker]:hidden">
        <h2 className="type-heading-m text-fg">{title}</h2>
        <span className="type-label-s text-fg-secondary">
          <span className="group-open:hidden">{t("collapse.show")}</span>
          <span className="hidden group-open:inline">{t("collapse.hide")}</span>
        </span>
      </summary>
      <div className="flex flex-col gap-7 px-6 pb-6">{children}</div>
    </details>
  );
}

// ---------------------------------------------------------------- plan

/** The viewer's own mission plans: their row is where they continue them. */
export const isOwnPlan = (plan: PlanRef, viewerId: string | undefined) => !!viewerId && !plan.event && plan.authorId === viewerId;

/**
 * `showGame` adds which game the plan is for — not needed on that game's own page.
 * `own` relabels the open button: it opens the viewer's own plan for editing.
 */
export function PlanRow({
  plan,
  missionId,
  t,
  showGame = true,
  own = false,
  syncCopy = false,
  attached = false,
  children,
}: {
  plan: PlanRef;
  missionId: string;
  t: T;
  showGame?: boolean;
  own?: boolean;
  /** The code copies as "/syncplan CODE", ready for the game's chat (a game's attached plan). */
  syncCopy?: boolean;
  /** «прикрепил Galaxy»: the author here is whoever attached the plan to the game. */
  attached?: boolean;
  children?: ReactNode;
}) {
  // The words around the name, which is a link.
  const [before, after] = attached ? t("plan.attachedBy", { name: "\n" }).split("\n") : ["", ""];
  const caption: ReactNode[] = [
    <span key="author">
      {before}
      <PlayerLink name={plan.author} discordId={plan.authorId} />
      {after}
    </span>,
    shortDate(plan.createdAt),
    showGame && plan.event ? t("plan.forGame", { date: shortDate(plan.event.startsAt) }) : null,
  ].filter(Boolean);
  return (
    <div className="flex min-h-15 flex-wrap items-center gap-2.5 rounded-lg bg-inset px-4 py-3">
      <div className="flex min-w-0 flex-1 flex-col">
        {syncCopy ? (
          <span className="flex min-w-0 type-label-s">
            <CopyValue value={plan.code} text={`/syncplan ${plan.code}`} hint={t("mission.copyHint")} copiedLabel={t("mission.copied")} />
          </span>
        ) : (
          <span className="truncate type-label-s text-fg">{plan.title ?? plan.code}</span>
        )}
        <span className="flex flex-wrap items-center gap-x-2 type-caption text-fg-secondary">
          {caption.map((c, i) => (
            <span key={i} className="flex items-center gap-2">
              {i > 0 && <span>·</span>}
              {c}
            </span>
          ))}
        </span>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <ButtonLink href={planOpenHref(plan, missionId)} external size="s">
          {own ? (
            t("plan.editShort")
          ) : (
            // A phone has no room for «Открыть в Планировщике» next to «Открепить».
            <>
              <span className="sm:hidden">{t("plan.openShort")}</span>
              <span className="hidden sm:inline">{t("plan.openInPlanner")}</span>
            </>
          )}
          <Icon name="external" />
        </ButtonLink>
        {children}
      </div>
    </div>
  );
}

/**
 * A scheduled game's plan: the one someone attached (lib/plans). Anyone signed in draws a plan in
 * the planner from here and pastes the code it gives back. Whoever attached it can paste a newer
 * code; an admin can detach it. Other plans for the mission are on the mission page.
 */
export function PlanPanel({
  ev,
  embedUrl,
  signedIn,
  canAttach,
  canDetach,
  t,
}: {
  ev: UpcomingEvent;
  /** The attached plan in the planner's read-only map (planner app/embed). */
  embedUrl: string | null;
  signedIn: boolean;
  /** The game has no plan yet, or the viewer attached it. */
  canAttach: boolean;
  canDetach: boolean;
  t: T;
}) {
  const attached = ev.plan;
  const own = !!attached && canAttach;
  const errors = {
    invalid: t("plan.error.invalid"),
    notFound: t("plan.error.notFound"),
    wrongMap: t("plan.error.wrongMap"),
    forbidden: t("plan.error.forbidden"),
    taken: t("plan.error.taken"),
  };
  return (
    // The hero's plan box jumps here (components/event/Jump.tsx), like «Занять слот» to the slots.
    <section id="plan" className="flex scroll-mt-[calc(var(--app-top)+36px)] flex-col gap-4 rounded-xl bg-surface p-6 lg:scroll-mt-[calc(var(--app-top)+12px)]">
      <div className="flex items-center justify-between">
        <h2 className="type-heading-m text-fg">{t("plan.title")}</h2>
        <Tag>{attached ? t("plan.attachedTag") : t("plan.noneTag")}</Tag>
      </div>
      {attached && (
        <PlanRow plan={attached} missionId={ev.mission.id} t={t} showGame={false} syncCopy attached>
          {canDetach && <DetachButton eventId={ev.id} label={t("plan.detach")} confirmText={t("plan.detachConfirm")} />}
        </PlanRow>
      )}
      {attached && embedUrl && (
        <iframe
          // Keyed by code: a replaced plan reloads the map.
          key={attached.code}
          src={embedUrl}
          title={t("plan.mapTitle", { code: attached.code })}
          loading="lazy"
          className="aspect-[16/10] w-full rounded-lg bg-inset"
        />
      )}
      {(!attached || own || !signedIn) && (
        <div className="flex flex-col gap-3 md:flex-row md:items-start md:gap-6">
          {signedIn ? (
            <ButtonLink href={`/plan/open?event=${encodeURIComponent(ev.id)}`} external className="md:flex-1">
              {t("plan.draw")}
              <Icon name="pencil" />
            </ButtonLink>
          ) : (
            <WriteAction signedIn={false} t={t} className={`${buttonClass("secondary", "m")} md:flex-1`}>
              {t("plan.draw")}
              <Icon name="pencil" />
            </WriteAction>
          )}
          <div className="hidden w-px self-stretch bg-raised md:block" />
          {signedIn ? (
            <AttachCodeForm
              eventId={ev.id}
              placeholder={t("plan.codePlaceholder")}
              label={t(own ? "plan.replace" : "plan.attach")}
              confirmText={own ? t("plan.replaceConfirm") : undefined}
              errors={errors}
            />
          ) : (
            <div className="flex min-w-0 flex-1 items-center gap-2">
              <input
                name="code"
                maxLength={6}
                disabled
                placeholder={t("plan.codePlaceholder")}
                aria-label={t("plan.attach")}
                className="h-11 min-w-0 flex-1 rounded-lg border border-line bg-page px-3 type-code tracking-[0.2em] text-fg uppercase outline-none placeholder:text-fg-faint"
              />
              <WriteAction signedIn={false} t={t} className={buttonClass("primary", "m")}>
                {t("plan.attach")}
              </WriteAction>
            </div>
          )}
        </div>
      )}
    </section>
  );
}

// ---------------------------------------------------------------- slots

/**
 * Roles on the left, names on the right — same order as the Discord slotting post (HQ first).
 * Signed-in players take a free slot whose role they have and leave their own (lib/slots);
 * an admin gets «…» on every slot. `players` (member names for that menu) is admins only.
 */
export function SlotsPanel({ ev, viewer, players, t }: { ev: UpcomingEvent; viewer: Viewer | null; players: string[] | null; t: T }) {
  const slots = ev.slots;
  const taken = slots.filter((s) => s.playerName).length;
  const groups = squadsOf(slots);
  const errors: SlotErrors = {
    taken: t("slots.error.taken"),
    role: t("slots.needRole", { role: "{name}" }),
    closed: t("slots.error.closed"),
    forbidden: t("slots.error.forbidden"),
    noPlayer: t("slots.error.noPlayer"),
    ambiguous: t("slots.error.ambiguous"),
  };
  const menu = {
    menu: t("slots.admin.menu"),
    assign: t("slots.admin.assign"),
    placeholder: t("slots.admin.placeholder"),
    clear: t("slots.admin.clear"),
    clearConfirm: t("slots.admin.clearConfirm"),
  };

  const action = (s: Slot): ReactNode => {
    const mine = !!viewer && s.playerId === viewer.discordId;
    if (s.playerName) {
      return (
        <>
          <PlayerLink name={s.playerName} discordId={s.playerId} className={`min-w-0 truncate type-label-s ${mine ? "text-fg-accent" : "text-fg"}`} />
          {mine && (viewer!.isEventAdmin || slottingOpen(ev)) && (
            <SlotButton kind="leave" eventId={ev.id} position={s.id} label={t("slots.leave")} errors={errors} />
          )}
        </>
      );
    }
    if (!viewer) {
      return (
        <WriteAction signedIn={false} t={t} className={buttonClass("primary", "xs")}>
          {t("slots.take")}
        </WriteAction>
      );
    }
    const block = takeBlock(viewer, ev, s);
    if (block === "closed") return null;
    if (block === "role") {
      // The hint swaps for a link to the Training Portal on hover or keyboard focus (on a phone, the first tap shows
      // it). Both labels share one grid cell, so the row doesn't change width.
      return (
        <a href={TRAINING_URL} target="_blank" rel="noreferrer" className="group grid min-w-0 justify-items-end type-caption">
          <span className="truncate text-fg-faint [grid-area:1/1] group-hover:invisible group-focus-visible:invisible">
            {t("slots.needRole", { role: s.requiredRole ?? "" })}
          </span>
          <span className="invisible flex items-center gap-1 text-fg-accent [grid-area:1/1] group-hover:visible group-focus-visible:visible">
            {t("slots.training")}
            <Icon name="external-accent" />
          </span>
        </a>
      );
    }
    return <SlotButton kind="take" eventId={ev.id} position={s.id} label={t("slots.take")} errors={errors} />;
  };

  return (
    // «Занять слот» jumps here; on desktop the columns then start just under the sticky header.
    <section id="slots" className="flex scroll-mt-[calc(var(--app-top)+36px)] flex-col gap-6 rounded-xl bg-inset p-5 lg:scroll-mt-[calc(var(--app-top)+12px)]">
      <div className="flex items-baseline justify-between">
        <h2 className="type-heading-xs text-fg">{t("slots.title")}</h2>
        <span className="type-caption text-fg-secondary">{t("slots.taken", { taken, max: slots.length })}</span>
      </div>
      <ProgressBar value={taken} max={slots.length} />
      {players && (
        <datalist id="hub-players">
          {players.map((n) => (
            <option key={n} value={n} />
          ))}
        </datalist>
      )}
      {groups.map(({ groupId, groupName, slots: rows }) => {
        return (
          <div key={groupId} className="flex flex-col">
            <div className="flex items-baseline justify-between pb-1.5 text-fg-tertiary">
              <span className="type-eyebrow">
                {groupId} {groupName}
              </span>
              <span className="type-caption">
                {rows.filter((s) => s.playerName).length} / {rows.length}
              </span>
            </div>
            {rows.map((s) => (
              <div key={s.id} className="flex h-10 items-center gap-2.5 border-t border-line">
                <span className={`min-w-0 flex-1 truncate type-body-s ${s.playerName ? "text-fg-secondary" : "text-fg"}`}>{s.role}</span>
                <div className="flex max-w-[62%] min-w-0 items-center justify-end gap-1.5">
                  {action(s)}
                  {viewer?.isEventAdmin && (
                    <SlotAdminMenu eventId={ev.id} position={s.id} role={s.role} taken={!!s.playerName} labels={menu} errors={errors} />
                  )}
                </div>
              </div>
            ))}
          </div>
        );
      })}
    </section>
  );
}

// ---------------------------------------------------------------- mission

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex min-w-0 items-start gap-5 type-body-s">
      <span className="w-[72px] shrink-0 whitespace-nowrap text-fg-tertiary">{label}</span>
      {children}
    </div>
  );
}

/** A Workshop identifier: click to copy, or a dash when the catalogue doesn't have it yet. */
function CopyFact({ label, value, t }: { label: string; value?: string; t: T }) {
  return (
    <Fact label={label}>
      {value ? (
        <CopyValue value={value} hint={t("mission.copyHint")} copiedLabel={t("mission.copied")} />
      ) : (
        <span className="text-fg-tertiary">—</span>
      )}
    </Fact>
  );
}

/**
 * The mission's facts. On an event page it also says how often the mission was played and
 * links to the mission page; on the mission page itself it shows the Workshop ids instead.
 */
function MissionTags({ tags }: { tags: string[] }) {
  return (
    <div className="flex flex-wrap gap-1.5">
      {tags.map((tag) => (
        <Tag key={tag}>{tag}</Tag>
      ))}
    </div>
  );
}

export function MissionPanel({
  mission,
  history,
  locale,
  t,
  onMissionPage = false,
  played = false,
}: {
  mission: Mission;
  history: MissionHistory;
  locale: Locale;
  t: T;
  onMissionPage?: boolean;
  /** A played game's page (Figma 24:3241): the mission's tags instead of its GUID and scenario. The mission page shows them under the title. */
  played?: boolean;
}) {
  // «Для плана»: trainings and photo events have no plans, so no line at all.
  const planning = !isOp(mission) ? null : (
    <Fact label={t("mission.planning")}>
      {mission.planning === false ? (
        <span className="text-fg-secondary">{t("mission.noPlanning")}</span>
      ) : mission.hasMarkersLayer ? (
        <span className="flex items-center gap-1.5 text-fg-success">
          <Icon name="check-circle" />
          {t("mission.markersReady")}
        </span>
      ) : (
        <span className="flex items-center gap-1.5 text-fg-secondary">
          <Icon name="plan-pending" />
          {t("mission.markersMissing")}
        </span>
      )}
    </Fact>
  );
  const ids = (
    <>
      <CopyFact label={t("mission.guid")} value={mission.addonGuid} t={t} />
      <CopyFact label={t("mission.scenario")} value={mission.scenarioId} t={t} />
    </>
  );
  return (
    <section className="flex flex-col gap-4 rounded-xl bg-inset p-5">
      <h2 className="type-heading-xs text-fg">{t("mission.title")}</h2>
      {onMissionPage && mission.tags.length > 0 && <MissionTags tags={mission.tags} />}
      <div className="flex flex-col gap-2.5">
        <Fact label={t("mission.author")}>
          {mission.authorRefs.length ? <AuthorLinks authors={mission.authorRefs} className="text-fg" /> : <span className="text-fg">—</span>}
        </Fact>
        <Fact label={t("mission.map")}>
          <span className="text-fg">{mission.mapLabel}</span>
        </Fact>
        {onMissionPage ? (
          <>
            {ids}
            {planning}
            <Fact label={t("mission.added")}>
              <span className="text-fg">{longDate(mission.addedAt, locale)}</span>
            </Fact>
          </>
        ) : (
          <>
            <Fact label={t("mission.played")}>
              {history.timesPlayed > 0 ? (
                <span className="text-fg-accent">{plural(locale, "mission.times", history.timesPlayed)}</span>
              ) : (
                <span className="text-fg-secondary">{t("mission.played.never")}</span>
              )}
            </Fact>
            {planning}
            {!played && ids}
          </>
        )}
      </div>
      {played && mission.tags.length > 0 && <MissionTags tags={mission.tags} />}
      {!onMissionPage && (
        <ButtonLink href={`/missions/${mission.id}`} className="w-full">
          {t("mission.page")}
          <Icon name="arrow-right" />
        </ButtonLink>
      )}
    </section>
  );
}

// ---------------------------------------------------------------- played op

/** Figma "Op totals" (24:3476): an 80px illustration over each number. */
export function OpTotals({ ev, locale, t }: { ev: PastEvent; locale: Locale; t: T }) {
  const s = ev.stats;
  const items: { label: string; value?: number; art: string; flip?: boolean; danger?: boolean }[] = [
    { label: t("totals.shots"), value: s.shots, art: "player-shots" },
    // The same drawing as the bots' shots, facing the other way.
    { label: t("totals.aiShots"), value: s.aiShots, art: "bot-shots", flip: true },
    { label: t("totals.deaths"), value: s.deaths, art: "players-died" },
    { label: t("totals.aiKilled"), value: s.aiKilled, art: "bots-killed" },
    { label: t("totals.knockdowns"), value: s.knockdowns, art: "knockdowns" },
    { label: t("totals.friendlyFire"), value: s.friendlyFire, art: "friendly-fire", danger: true },
  ];
  return (
    <div className="relative grid w-full max-w-[1216px] grid-cols-2 gap-6 rounded-xl px-6 py-5 sm:grid-cols-3 lg:flex">
      {items
        .filter((i) => i.value !== undefined)
        .map((i) => (
          <div key={i.art} className="flex min-w-0 flex-1 flex-col items-center gap-4 text-center">
            <div className={`relative size-20 shrink-0 ${i.flip ? "-scale-x-100" : ""}`}>
              <Image src={`/illustrations/stats/${i.art}.png`} alt="" fill sizes="80px" className="object-cover" />
            </div>
            <div className="flex flex-col items-center gap-1">
              <Eyebrow>{i.label}</Eyebrow>
              <span className={`type-heading-number ${i.danger ? "text-fg-danger" : "text-fg"}`}>{number(i.value!, locale)}</span>
            </div>
          </div>
        ))}
    </div>
  );
}

const MEDALS = ["medal-gold", "medal-silver", "medal-bronze"];

/** Competition ranking: ties share a rank (1, 2, 2, 4). With `medals`, ranks 1–3 get a medal instead of the number. */
/** «Соотношение» on the kills card: the share of shots that killed, "4,9%"; a dash with no shots. */
const killRatio = (kills: number, shots: number) =>
  shots ? `${(Math.round((kills / shots) * 1000) / 10).toLocaleString("ru-RU")}%` : "—";

/**
 * `of` with `detail`: the value opens a card on hover (or a tap, or focus) with the kills, the shots fired and their
 * ratio (AI kills, user decision 2026-10-13: the shots out of the row itself).
 */
function Board({
  title,
  rows,
  medals = false,
  fill = true,
  detail,
}: {
  title: string;
  rows: (LeaderboardEntry & { of?: number })[];
  medals?: boolean;
  /** Takes an equal share of a row of boards; off for boards stacked in a column. */
  fill?: boolean;
  detail?: { kills: string; shots: string; ratio: string };
}) {
  return (
    <div className={`flex min-w-0 flex-col gap-1 ${fill ? "flex-1" : ""}`}>
      <Eyebrow>{title}</Eyebrow>
      <div className="flex flex-col">
        {rows.map((r) => {
          const rank = rows.findIndex((x) => x.value === r.value) + 1;
          const zero = r.value === 0;
          return (
          <div key={r.playerName} className="flex h-10 items-center gap-3 border-t border-line">
            {medals && rank <= 3 && !zero ? (
              <Image src={`/icons/${MEDALS[rank - 1]}.svg`} alt={String(rank)} width={18} height={18} className="shrink-0" />
            ) : (
              <span className="w-[18px] shrink-0 type-code text-fg-tertiary">{rank}</span>
            )}
            <span className="flex min-w-0 flex-1">
              <PlayerLink name={r.playerName} inGame className={`truncate type-label-m ${zero ? "text-fg-secondary" : "text-fg"}`} />
            </span>
            {detail && r.of !== undefined ? (
              <div className="group relative">
                <button
                  type="button"
                  className={`cursor-default type-heading-xxs underline decoration-line-strong decoration-dotted underline-offset-4 ${zero ? "text-fg-secondary" : "text-fg"}`}
                >
                  {r.value}
                </button>
                <div
                  role="tooltip"
                  className="pointer-events-none absolute top-full right-0 z-20 mt-1.5 hidden w-max grid-cols-[auto_auto] gap-x-4 gap-y-1 rounded-lg bg-raised px-3 py-2.5 shadow-floating ring-1 ring-line-strong group-focus-within:grid group-hover:grid"
                >
                  {[
                    [detail.kills, String(r.value)],
                    [detail.shots, String(r.of)],
                    [detail.ratio, killRatio(r.value, r.of)],
                  ].map(([label, value]) => (
                    <Fragment key={label}>
                      <span className="type-caption text-fg-tertiary">{label}</span>
                      <span className="text-right type-label-s text-fg">{value}</span>
                    </Fragment>
                  ))}
                </div>
              </div>
            ) : (
              <span className={`type-heading-xxs ${zero ? "text-fg-secondary" : "text-fg"}`}>{r.value}</span>
            )}
          </div>
          );
        })}
      </div>
    </div>
  );
}

/** «Кто придёт» on a game without slots: the members who pressed «Я приду!», in sign-up order. */
export function RsvpPanel({ ev, viewer, locale, t }: { ev: UpcomingEvent; viewer: Viewer | null; locale: Locale; t: T }) {
  return (
    // «Я приду!» and links to #slots land here, as on a slotted game.
    <section id="slots" className="flex scroll-mt-[calc(var(--app-top)+36px)] flex-col gap-4 rounded-xl bg-inset p-5 lg:scroll-mt-[calc(var(--app-top)+12px)]">
      <div className="flex items-baseline justify-between">
        <h2 className="type-heading-xs text-fg">{t("rsvp.title")}</h2>
        <span className="type-caption text-fg-secondary">{plural(locale, "rsvp.count", ev.rsvps.length)}</span>
      </div>
      {ev.rsvps.length > 0 ? (
        <div className="flex flex-wrap gap-1.5">
          {ev.rsvps.map((r) => (
            <PlayerLink key={r.discordId} name={r.name} discordId={r.discordId} className="flex">
              <Tag outline={r.discordId === viewer?.discordId}>{r.name}</Tag>
            </PlayerLink>
          ))}
        </div>
      ) : (
        <p className="type-body-s text-fg-secondary">{t("rsvp.none")}</p>
      )}
    </section>
  );
}

/** Who played, rankings and friendly fire; a training (`attendanceOnly`) shows only who came. */
export function LeaderboardsPanel({ ev, t, attendanceOnly }: { ev: PastEvent; t: T; attendanceOnly?: boolean }) {
  const players = ev.attendance
    .filter((a) => a.attended)
    .map((a) => a.playerName)
    // Code-point order, as in the design: plain names, then clan-tagged ([BS], [En-Y]…), then Cyrillic.
    .sort();
  const ff = ev.friendlyFireIncidents ?? [];
  // Everyone who played is on «Убийства ботов» (user request 2026-10-13): those with none at the end, by name. With
  // shots stored (games since 2026-10-13, older ones back-filled), each kill count opens a card with the shots.
  const boards = ev.leaderboards;
  const shots = boards?.shots && new Map(boards.shots.map((r) => [r.playerName, r.value]));
  const aiKills = boards && [
    ...boards.aiKills,
    ...players.filter((p) => !boards.aiKills.some((r) => r.playerName === p)).map((playerName) => ({ playerName, value: 0 })),
  ].map((r) => (shots ? { ...r, of: shots.get(r.playerName) ?? 0 } : r));
  return (
    <section className="flex flex-col gap-6 rounded-xl bg-surface p-6">
      <h2 className="type-heading-m text-fg">{t(attendanceOnly ? "boards.came" : "boards.title")}</h2>
      <div className="flex flex-col gap-2">
        <Eyebrow>{t("boards.players")}</Eyebrow>
        <div className="flex flex-wrap gap-1.5">
          {players.map((p) => (
            <PlayerLink key={p} name={p} inGame className="flex">
              <Tag>{p}</Tag>
            </PlayerLink>
          ))}
        </div>
      </div>
      {boards && aiKills && !attendanceOnly && (
        <div className="flex flex-col gap-8 md:flex-row">
          <Board
            title={t("boards.aiKills")}
            rows={aiKills}
            medals
            detail={{ kills: t("boards.card.kills"), shots: t("boards.card.shots"), ratio: t("boards.card.ratio") }}
          />
          {/* The kills list holds everyone, so deaths and knockouts share the other column. */}
          <div className="flex min-w-0 flex-1 flex-col gap-8">
            <Board title={t("boards.deaths")} rows={boards.deaths} fill={false} />
            {boards.knockouts && boards.knockouts.length > 0 && <Board title={t("boards.knockouts")} rows={boards.knockouts} fill={false} />}
          </div>
        </div>
      )}
      {ff.length > 0 && !attendanceOnly && (
        <div className="flex flex-col gap-1">
          <Eyebrow className="text-fg-danger">{t("boards.friendlyFire")}</Eyebrow>
          {/* Plain rows (user decision 2026-10-10): the replay link lives in the hero («Смотреть повтор»). */}
          {ff.map((f, i) => (
            <div key={i} className="flex h-10 items-center gap-3 border-t border-line">
              <span className="flex min-w-0 flex-1 items-center gap-3 type-label-m text-fg">
                <PlayerLink name={f.shooter} inGame className="truncate" />
                <Icon name="arrow-right-ff" />
                <PlayerLink name={f.victim} inGame className="truncate" />
              </span>
              {f.at && <span className="type-caption text-fg-secondary">{f.at}</span>}
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

/** Figma "Ачивки" (26:3520). */
export function AwardsPanel({ awards, t }: { awards: Award[]; t: T }) {
  return (
    <section className="flex flex-col gap-4 rounded-xl bg-inset p-6">
      <h2 className="type-heading-m text-fg">{t("awards.title")}</h2>
      <div className="flex flex-col gap-2">
        {awards.map((a) => (
          <AwardCard key={a.kind} award={a} t={t} />
        ))}
      </div>
    </section>
  );
}
