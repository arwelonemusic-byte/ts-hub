import { notFound } from "next/navigation";
import type { ReactNode } from "react";
import { AppHeader } from "@/components/AppHeader";
import { Backdrop, Hero, HeroBox } from "@/components/event/Hero";
import {
  AwardsPanel,
  BriefingBody,
  BriefingPanel,
  Collapsible,
  LeaderboardsPanel,
  MissionPanel,
  OpTotals,
  PlanPanel,
  PlanRow,
  RsvpPanel,
  SlotsPanel,
} from "@/components/event/Panels";
import { buttonClass, ButtonLink, Eyebrow, Icon, ProgressBar } from "@/components/ui";
import { getHubData, getPhotoData } from "@/lib/data";
import { gearLabels, stockLabel } from "@/lib/develop/labels";
import { duration, minutesBetween } from "@/lib/format";
import { plural, type Locale, type T } from "@/lib/i18n";
import { getT } from "@/lib/i18n-server";
import { replayUrl, workshopUrl } from "@/lib/links";
import { canAttachPlan, canDetachPlan } from "@/lib/plans";
import { plannerEmbedUrl } from "@/lib/plans/planner";
import { playerNames, slottingOpen, viewerSlot } from "@/lib/slots";
import { LeaveSlotButton, RsvpButton } from "@/components/event/SlotForms";
import { LiveRefresh } from "@/components/event/LiveRefresh";
import { JumpLink } from "@/components/event/Jump";
import { EventAdminMenu } from "@/components/schedule/Schedule";
import { FinishGameButton } from "@/components/event/FinishGameDialog";
import { BingoPanel } from "@/components/event/BingoPanel";
import { PhotoClub } from "@/components/event/photos/PhotoClub";
import { PhotoRoll } from "@/components/event/photos/PhotoRoll";
import { AnnounceButton } from "@/components/event/AnnounceButton";
import { announcement } from "@/lib/discord/post";
import { getComments, type Comments } from "@/lib/discord/comments";
import { CommentsPanel } from "@/components/event/Comments";
import { isOp, isPhotoClub, isTraining, shownBriefing } from "@/lib/missionKind";
import { slotRoles } from "@/lib/missions";
import type { PhotoHearts } from "@/lib/photos/gallery";
import type { GamePhoto, MissionHistory, PastEvent, UpcomingEvent } from "@/lib/types";
import { getViewer, type Viewer } from "@/lib/viewer";

/** Figma: "Event details · Upcoming" (20:1337) and "Event details · Past" (20:1990). */
export default async function EventPage({ params }: PageProps<"/events/[id]">) {
  const { id } = await params;
  const data = getHubData();
  const [ev, { locale, t }, viewer] = await Promise.all([data.getEvent(id, new Date()), getT(), getViewer()]);
  if (!ev) notFound();
  const now = new Date();
  // «Фотоклуб Кокет» (user request 2026-12-17): a played one's page is its photos, with hearts that stay live.
  const photoClub = ev.status === "past" && isPhotoClub(ev.mission);
  const [history, players, version, roles, announced, comments, photos, hearts, profiles] = await Promise.all([
    data.getMissionHistory(ev.mission.id),
    // Names for an admin's «Посадить» picker.
    ev.status === "upcoming" && viewer?.isEventAdmin ? playerNames() : null,
    ev.status === "upcoming" || photoClub ? data.getEventVersion(ev.id) : null,
    // Required roles for slots an admin adds («Изменить слоты»).
    ev.status === "upcoming" && viewer?.isEventAdmin ? slotRoles() : null,
    // Its Discord announcement («Анонс в Дискорд»), for an admin's link to it.
    ev.status === "upcoming" && viewer?.isEventAdmin ? announcement(ev.id) : null,
    // «Комментарии»: its Discord thread, for members only.
    viewer?.inGuild ? getComments(ev.id) : null,
    // «Фотокарточки»: what players photographed in the game.
    ev.status === "past" ? getPhotoData().listEventPhotos(ev) : [],
    photoClub ? getPhotoData().getHearts(ev.id, viewer?.discordId ?? null) : null,
    data.getProfiles(),
  ]);
  // A real photo's back names its film the way /koket's prints do: «KOKET Золото 200 · со вспышкой».
  const prints: GamePhoto[] = photos.map(({ gear, ...p }) => ({
    ...p,
    ...(p.photographerId && profiles.members.has(p.photographerId) ? { hasProfile: true } : {}),
    ...(gear ? { film: [`KOKET ${stockLabel(t, gear.stock, gear.look)}`, ...gearLabels(t, gear)].join(" · ") } : {}),
  }));

  return (
    <>
      <AppHeader active="events" />
      <main className="relative flex flex-col items-center gap-6 overflow-clip px-4 pb-16 pt-6 md:px-8">
        <Backdrop coverUrl={ev.mission.coverUrl} />
        {version && <LiveRefresh url={`/api/events/${encodeURIComponent(ev.id)}/version`} version={version} />}
        {ev.status === "upcoming" ? (
          <Upcoming ev={ev} history={history} viewer={viewer} players={players} roles={roles ?? []} announced={announced} comments={comments} now={now} locale={locale} t={t} />
        ) : photoClub && hearts ? (
          <PlayedPhotoClub ev={ev} history={history} viewer={viewer} comments={comments} photos={prints} hearts={hearts} now={now} locale={locale} t={t} />
        ) : (
          <Played ev={ev} history={history} viewer={viewer} comments={comments} photos={prints} profiles={Object.fromEntries(profiles.byInGame)} now={now} locale={locale} t={t} />
        )}
      </main>
    </>
  );
}

function Columns({ content, aside }: { content: ReactNode; aside: ReactNode }) {
  return (
    <div className="relative flex w-full max-w-[1216px] flex-col gap-4 lg:flex-row lg:items-start">
      <div className="flex min-w-0 flex-1 flex-col gap-4">{content}</div>
      <aside className="flex shrink-0 flex-col gap-4 lg:w-[360px]">{aside}</aside>
    </div>
  );
}

function Upcoming({
  ev,
  history,
  viewer,
  players,
  roles,
  announced,
  comments,
  now,
  locale,
  t,
}: {
  ev: UpcomingEvent;
  history: MissionHistory;
  viewer: Viewer | null;
  players: string[] | null;
  /** The game's Discord post (admins), null when not announced. */
  announced: { url: string } | null;
  /** Required roles for slots an admin adds. */
  roles: string[];
  /** Its Discord thread; null for someone not signed in. */
  comments: Comments | null;
  now: Date;
  locale: Locale;
  t: T;
}) {
  const taken = ev.slots.filter((s) => s.playerName).length;
  const mySlot = viewerSlot(viewer, ev);
  // Slotting closes when the game starts; from then on the admin finishes it («Игра окончена»).
  const started = !slottingOpen(ev);
  const attached = ev.plan;
  // No slots (a training, a photo event, or a mission without a slot template): players sign up with «Я приду!».
  const rsvp = ev.slots.length === 0;
  const coming = !!viewer && ev.rsvps.some((r) => r.discordId === viewer.discordId);
  // Trainings and photo events have no plan; trainings also no Workshop button (photo events are custom missions).
  const op = isOp(ev.mission);
  const training = isTraining(ev.mission);
  const briefing = shownBriefing(ev.mission);
  const rsvpErrors = { closed: t("rsvp.error.closed"), forbidden: t("rsvp.error.forbidden") };
  return (
    <>
      <Hero ev={ev} locale={locale} t={t}>
        <div className="flex gap-3">
          {rsvp ? (
            <HeroBox>
              <div className="flex items-baseline gap-1.5">
                <span className="type-heading-l text-fg">{ev.rsvps.length}</span>
                <span className="type-body-s text-fg-secondary">{plural(locale, "event.coming", ev.rsvps.length)}</span>
              </div>
            </HeroBox>
          ) : (
            <HeroBox>
              <div className="flex items-baseline gap-1.5">
                <span className="type-heading-l text-fg">{taken}</span>
                <span className="type-body-s text-fg-secondary">{t("event.slotted", { max: ev.slots.length })}</span>
              </div>
              <ProgressBar value={taken} max={ev.slots.length} />
            </HeroBox>
          )}
          {/* Same look as a HeroBox, but it takes you to the Plan section. Trainings and photo events have no plan. */}
          {op && (
            <JumpLink target="plan" className="flex min-w-0 flex-1 flex-col gap-2 rounded-lg bg-inset px-4 py-3 hover:bg-raised">
              <Eyebrow>{t("event.plan")}</Eyebrow>
              <span className="flex items-center gap-1.5 type-label-l text-fg">
                <Icon name={attached ? "check-circle" : "plan-pending"} />
                {attached ? `${t("event.plan.ready")} · ${attached.code}` : t("event.plan.none")}
              </span>
            </JumpLink>
          )}
        </div>
        <div className="flex flex-wrap gap-2">
          {viewer?.isEventAdmin && started ? (
            <FinishGameButton eventId={ev.id} locale={locale} label={t("finish.button")} className={`${buttonClass("primary", "m")} flex-1`} />
          ) : rsvp ? (
            !viewer ? (
              <a href="/api/auth/login" className={`${buttonClass("primary", "m")} flex-1`}>
                {t("rsvp.come")}
              </a>
            ) : started && !viewer.isEventAdmin ? null : (
              <RsvpButton
                // A new button per kind: useActionState keeps the action it started with, so swapping kind in place
                // would keep sending «Не приду».
                key={coming ? "skip" : "come"}
                kind={coming ? "skip" : "come"}
                eventId={ev.id}
                label={t(coming ? "rsvp.skip" : "rsvp.come")}
                errors={rsvpErrors}
                className={buttonClass(coming ? "danger" : "primary", "m")}
              />
            )
          ) : mySlot && (viewer!.isEventAdmin || slottingOpen(ev)) ? (
            <LeaveSlotButton eventId={ev.id} label={t("event.leaveSlot")} className={buttonClass("danger", "m")} />
          ) : (
            <JumpLink target="slots" className={`${buttonClass("primary", "m")} flex-1`}>
              {t("event.slotIn")}
            </JumpLink>
          )}
          {/* No Workshop button on a training (user request 2026-10-14). */}
          {!training && (
            <ButtonLink href={workshopUrl(ev.mission)} external>
              {t("event.workshop")}
              <Icon name="external-trailing" />
            </ButtonLink>
          )}
          {viewer?.isEventAdmin &&
            (announced ? (
              <ButtonLink href={announced.url} external>
                {t("announce.open")}
                <Icon name="external-trailing" />
              </ButtonLink>
            ) : (
              !started && (
                <AnnounceButton
                  eventId={ev.id}
                  labels={{
                    button: t("announce.button"),
                    pending: t("announce.pending"),
                    confirm: t("announce.confirm"),
                    errors: {
                      forbidden: t("announce.error.forbidden"),
                      notConfigured: t("announce.error.notConfigured"),
                      notFound: t("announce.error.notFound"),
                      discord: t("announce.error.discord"),
                    },
                  }}
                />
              )
            ))}
          {viewer?.isEventAdmin && (
            <EventAdminMenu eventId={ev.id} startsAt={ev.startsAt} missionName={ev.mission.name} slots={ev.slots} roles={roles} locale={locale} />
          )}
        </div>
      </Hero>
      <Columns
        content={
          <>
            {briefing && <BriefingPanel b={briefing} t={t} />}
            {op && (
              <PlanPanel
                ev={ev}
                embedUrl={ev.plan ? plannerEmbedUrl({ missionId: ev.mission.id, mapKey: ev.mission.mapKey, code: ev.plan.code }) : null}
                signedIn={!!viewer}
                canAttach={canAttachPlan(viewer, ev)}
                canDetach={canDetachPlan(viewer, ev)}
                t={t}
              />
            )}
            <CommentsPanel eventId={ev.id} comments={comments} viewer={viewer} now={now} locale={locale} t={t} />
          </>
        }
        aside={
          <>
            {rsvp ? <RsvpPanel ev={ev} viewer={viewer} locale={locale} t={t} /> : <SlotsPanel ev={ev} viewer={viewer} players={players} t={t} />}
            <MissionPanel mission={ev.mission} history={history} locale={locale} t={t} />
          </>
        }
      />
    </>
  );
}

function Played({
  ev,
  history,
  viewer,
  comments,
  photos,
  profiles,
  now,
  locale,
  t,
}: {
  ev: PastEvent;
  history: MissionHistory;
  viewer: Viewer | null;
  comments: Comments | null;
  /** «Фотокарточки», in the order they were taken. */
  photos: GamePhoto[];
  /** In-game name → players.id, for the bingo cards (drawn in the browser). */
  profiles: Record<string, string>;
  now: Date;
  locale: Locale;
  t: T;
}) {
  const isAdmin = !!viewer?.isAdmin;
  const used = ev.planCode
    ? (history.plans.find((p) => p.code === ev.planCode) ?? { code: ev.planCode, author: ev.planAuthor ?? ev.platoonLeader ?? "—", ...(ev.planAuthorId ? { authorId: ev.planAuthorId } : {}), createdAt: ev.startsAt })
    : null;
  const training = isTraining(ev.mission);
  // A game finished without a recording (a training played without the TS Replay mod; finished by hand) has no
  // replay, no times and no roster until someone lists who came: none of those are shown.
  const recorded = ev.replayCodes.length > 0;
  const known = ev.attendance.some((a) => a.attended);
  return (
    <>
      <Hero ev={ev} locale={locale} t={t}>
        {(recorded || known) && (
          <div className="flex gap-3">
            <HeroBox>
              <Eyebrow>{t("event.attended")}</Eyebrow>
              <div className="flex items-baseline gap-1.5">
                <span className="type-heading-l text-fg">{ev.attended}</span>
                {ev.slotted !== null && (
                  <span className="type-body-s text-fg-secondary">{t("event.ofSlotted", { n: ev.slotted })}</span>
                )}
              </div>
              {ev.slotted !== null && <ProgressBar value={ev.attended} max={ev.slotted} tone="success" />}
            </HeroBox>
            {recorded && (
              <HeroBox>
                <Eyebrow>{t("event.duration")}</Eyebrow>
                <span className="type-heading-xl text-fg">{duration(minutesBetween(ev.startedAt, ev.endedAt), locale)}</span>
              </HeroBox>
            )}
          </div>
        )}
        <div className="flex flex-wrap gap-2">
          {recorded && (
            <ButtonLink href={replayUrl(ev.replayCodes[0], ev)} external variant="primary" className="flex-1">
              <Icon name="play" />
              {t("event.watchReplay")}
            </ButtonLink>
          )}
          {/* A server restart splits an op into several replays. */}
          {ev.replayCodes.slice(1).map((c, i) => (
            <ButtonLink key={c} href={replayUrl(c, ev)} external>
              {t("past.part", { n: i + 2 })}
            </ButtonLink>
          ))}
          {/* No Workshop button on a training (user request 2026-10-14). */}
          {!training && (
            <ButtonLink href={workshopUrl(ev.mission)} external>
              {t("event.workshop")}
              <Icon name="external-trailing" />
            </ButtonLink>
          )}
          {isAdmin && <FinishGameButton eventId={ev.id} recompute locale={locale} label={t("finish.recompute")} className={buttonClass("secondary", "m")} />}
        </div>
      </Hero>
      {/* A training keeps only who came (user decision 2026-10-11): no totals, rankings, awards or plan. */}
      {!training && <OpTotals ev={ev} locale={locale} t={t} />}
      {photos.length > 0 && <PhotoRoll photos={photos} missionName={ev.mission.name} locale={locale} />}
      <Columns
        content={
          <>
            {(known || !training) && <LeaderboardsPanel ev={ev} t={t} attendanceOnly={training} />}
            {ev.mission.briefing && (
              <Collapsible title={t("briefing.title")} t={t}>
                <BriefingBody b={ev.mission.briefing} t={t} />
              </Collapsible>
            )}
            {!training && (
              <Collapsible title={t("plan.title")} t={t}>
                {used ? (
                  <PlanRow plan={used} missionId={ev.mission.id} t={t} showGame={false} />
                ) : (
                  <p className="type-body-m text-fg-secondary">{t("plan.noneLinked")}</p>
                )}
              </Collapsible>
            )}
            <CommentsPanel eventId={ev.id} comments={comments} viewer={viewer} now={now} locale={locale} t={t} />
          </>
        }
        aside={
          <>
            {!training && ev.bingo && <BingoPanel
                bingo={ev.bingo}
                profiles={Object.fromEntries(ev.bingo.winners.flatMap((w) => (profiles[w.playerName] ? [[w.playerName, profiles[w.playerName]]] : [])))}
                locale={locale}
              />}
            {!training && ev.awards.length > 0 && <AwardsPanel awards={ev.awards} t={t} />}
            <MissionPanel mission={ev.mission} history={history} locale={locale} t={t} played />
          </>
        }
      />
    </>
  );
}

/**
 * A played «Фотоклуб Кокет» game (user request 2026-12-17): its photos are the page. No replay (the recording only
 * found the photos and who came), no totals, rankings, awards, bingo or plan. «Лучшие кадры» across the page, then
 * the photos by photographer with hearts (components/event/photos/PhotoClub.tsx).
 */
function PlayedPhotoClub({
  ev,
  history,
  viewer,
  comments,
  photos,
  hearts,
  now,
  locale,
  t,
}: {
  ev: PastEvent;
  history: MissionHistory;
  viewer: Viewer | null;
  comments: Comments | null;
  photos: GamePhoto[];
  hearts: PhotoHearts;
  now: Date;
  locale: Locale;
  t: T;
}) {
  const known = ev.attendance.some((a) => a.attended);
  const photographers = new Set(photos.map((p) => p.photographerId ?? `name:${p.photographer}`)).size;
  const briefing = shownBriefing(ev.mission);
  return (
    <>
      <Hero ev={ev} locale={locale} t={t}>
        <div className="flex gap-3">
          {known && (
            <HeroBox>
              <Eyebrow>{t("event.attended")}</Eyebrow>
              <span className="type-heading-l text-fg">{ev.attended}</span>
            </HeroBox>
          )}
          <HeroBox>
            <Eyebrow>{t("event.photos")}</Eyebrow>
            <span className="type-heading-l text-fg">{photos.length}</span>
          </HeroBox>
          <HeroBox>
            <Eyebrow>{t("event.photographers")}</Eyebrow>
            <span className="type-heading-l text-fg">{photographers}</span>
          </HeroBox>
        </div>
        <div className="flex flex-wrap gap-2">
          <ButtonLink href={workshopUrl(ev.mission)} external>
            {t("event.workshop")}
            <Icon name="external-trailing" />
          </ButtonLink>
          {viewer?.isAdmin && <FinishGameButton eventId={ev.id} recompute locale={locale} label={t("finish.recompute")} className={buttonClass("secondary", "m")} />}
        </div>
      </Hero>
      <PhotoClub
        eventId={ev.id}
        photos={photos}
        hearts={hearts}
        signedIn={!!viewer}
        missionName={ev.mission.name}
        locale={locale}
        after={
          <>
            {briefing && (
              <Collapsible title={t("briefing.title")} t={t}>
                <BriefingBody b={briefing} t={t} />
              </Collapsible>
            )}
            <CommentsPanel eventId={ev.id} comments={comments} viewer={viewer} now={now} locale={locale} t={t} />
          </>
        }
        aside={
          <>
            {known && <LeaderboardsPanel ev={ev} t={t} attendanceOnly />}
            <MissionPanel mission={ev.mission} history={history} locale={locale} t={t} played />
          </>
        }
      />
    </>
  );
}

