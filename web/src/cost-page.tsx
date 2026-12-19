/* The Study's Cost tab: a ten-week calendar on the left, the picked day on the right (see docs/web-ui.md). */
import { memo, useCallback, useEffect, useId, useMemo, useState, type ReactNode } from "react";
import { AlertCircle } from "lucide-react";
import type { WebCost, WebCostLimits } from "../../src/web/protocol.js";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Progress } from "@/components/ui/progress";
import { SelectionPill, selectionContent } from "@/components/ui/selection-pill";
import { Skeleton } from "@/components/ui/skeleton";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { cn } from "@/lib/utils";
import { addDays, busiestHour, calendarStart, CATEGORIES, categoryOf, clock, costDayHash, dayEyebrow, hourLabel, localDate, longDay, pickDay,
  quotaWindows, resetsIn, share, shortDay, turnMeta, turnTitle, usd, versusTypical } from "./cost.js";
import { Columns, Est, Heatmap, Legend, Ranked, Section, Stat } from "./cost-charts.js";
import { ModelList, useOpenModels } from "./cost-models.js";
import { card, meta } from "./study-ui.js";
import { useResource, type Resource } from "./study-data.js";
import { useWaitShown } from "./motion.js";
import { i18n, useTranslation } from "./i18n/index.js";
import { formatDate, formatNumber } from "./i18n/format.js";

/** Keys this file picks at runtime, from a literal map (tests/i18n-catalogs.test.ts). */
// i18n-dynamic: cost:error.*

const ERRORS: Record<string, "error.cost_unavailable" | "error.invalid_range"> = { cost_unavailable: "error.cost_unavailable", invalid_range: "error.invalid_range" };
/** Calendar request: far enough back for ten Monday-to-Sunday weeks whatever the browser's own date is. */
const CALENDAR_SPAN_DAYS = 72;
const TOP_TURNS = 6;
type Range = "7" | "30";
const RANGES = ["7", "30"] as const satisfies readonly Range[];

function Failed({ resource }: { resource: Resource<unknown> }) {
  const { t } = useTranslation("cost");
  if (resource.state !== "error") return null;
  return <Alert variant="destructive"><AlertCircle aria-hidden="true" /><AlertDescription>{t(ERRORS[resource.code] ?? "error.other")}</AlertDescription></Alert>;
}

export function CostPage({ reload, focus }: { reload: number; focus: string | null }) {
  const { t } = useTranslation("cost");
  // eslint-disable-next-line react-hooks/exhaustive-deps -- `reload` intentionally refreshes today's calendar span
  const calendarFrom = useMemo(() => addDays(localDate(), -CALENDAR_SPAN_DAYS), [reload]);
  const [calendar] = useResource<WebCost>(`/cost?from=${calendarFrom}&top=0`, reload);
  const cal = calendar.state === "ready" ? calendar.value : undefined;
  const today = cal?.glance.today;
  const [requested, setRequested] = useState<string | null>(focus);
  // A link or Back/Forward changing the hash moves the page to that day.
  useEffect(() => { setRequested(focus); }, [focus]);
  const selected = today ? pickDay(requested, today) : null;
  const select = useCallback((date: string) => {
    setRequested(date);
    // Replace, not push: picking days is browsing one page, and Back should leave the Study.
    history.replaceState(history.state, "", window.location.pathname + window.location.search + costDayHash(date === today ? null : date));
  }, [today]);
  const [day] = useResource<WebCost>(selected ? `/cost?from=${selected}&to=${selected}&top=${TOP_TURNS}` : null, reload);
  const [range, setRange] = useState<Range>("7");
  const [period] = useResource<WebCost>(today ? `/cost?from=${addDays(today, range === "7" ? -6 : -29)}&to=${today}&top=0` : null, reload);
  const { calendarDays, recordedDays } = useMemo(() => {
    if (!cal) return { calendarDays: [], recordedDays: 0 };
    const start = calendarStart(cal.glance.today);
    const days = cal.days.filter((d) => d.date >= start);
    return { calendarDays: days, recordedDays: days.filter((d) => d.recorded).length };
  }, [cal]);

  // The page fades in once its skeleton had shown; the day panel has its own fade, per day.
  const fade = useWaitShown(calendar.state === "loading");
  if (calendar.state === "loading") return <CostSkeleton />;
  if (calendar.state === "error") return <Failed resource={calendar} />;
  const value = cal!;
  const quota = value.limits ? <QuotaBar limits={value.limits} /> : null;
  if (value.recordedSince === null) return <div className={cn("space-y-4", fade && "motion-fade")}>{quota}
    <div className={cn(card, "px-6 py-10 text-center")} role="status">
      <p className="m-0 font-serif text-[20px]">{t("empty.heading")}</p>
      <p className="mx-auto mt-2 mb-0 max-w-[420px] text-[13px] leading-relaxed text-muted-foreground">{t("empty.body")}</p>
    </div></div>;

  return <div className={cn("viz space-y-4", fade && "motion-fade")}>
    {quota}
    <div className="grid grid-cols-[minmax(0,340px)_minmax(0,1fr)] grid-rows-[auto_auto_1fr] items-start gap-4 [grid-template-areas:'cal_day'_'glance_day'_'range_day'] max-[900px]:grid-cols-2 max-[900px]:grid-rows-none max-[900px]:[grid-template-areas:'cal_glance'_'day_day'_'range_range'] max-phone:grid-cols-1 max-phone:[grid-template-areas:'cal'_'glance'_'day'_'range']">
      <Section title={t("calendar.heading")} aside={recordedDays < 14 ? t("calendar.since", { day: shortDay(localDate(value.recordedSince)) }) : t("calendar.pick")} className="[grid-area:cal]">
        <Heatmap days={calendarDays} today={value.glance.today} selected={selected!} onSelect={select} />
      </Section>
      <Glance cost={value} onSelect={select} />
      <div className="min-w-0 [grid-area:day]"><DayPanel resource={day} date={selected!} today={value.glance.today} typical={value.glance.typicalDay?.costUsd} /></div>
      <PeriodCards resource={period} range={range} onRange={setRange} />
    </div>
    <p className={cn(meta, "px-1 leading-relaxed")}>{t("footnote")}</p>
  </div>;
}

function CostSkeleton() {
  // Held back a moment (motion-wait), like every other wait: a read that comes back at once shows no placeholder.
  return <div className="motion-wait grid grid-cols-[minmax(0,340px)_minmax(0,1fr)] items-start gap-4 max-[900px]:grid-cols-1" role="status" aria-label={i18n.t("cost:loading")}>
    <div className={cn(card, "px-6 py-5")}><Skeleton className="mb-5 h-3 w-24" /><Skeleton className="aspect-[10/7] w-full" /></div>
    <div className={cn(card, "px-6 py-6")}><Skeleton className="h-3 w-28" /><Skeleton className="mt-3 h-7 w-64" /><Skeleton className="mt-5 h-12 w-40" /><Skeleton className="mt-8 h-[150px] w-full" /></div>
  </div>;
}

/**
 * The plan's 5-hour and 7-day quota from the newest sample in limits.ndjson; nothing without one.
 * Shown on a phone only: wider, the sidebar's Plan usage is on the same screen, live and refreshable,
 * and a second, older reading beside it only disagreed with it.
 */
export const QuotaBar = memo(function QuotaBar({ limits }: { limits: WebCostLimits }) {
  const { t } = useTranslation(["cost", "common"]);
  const windows = quotaWindows(limits.windows);
  if (!windows.length) return null;
  const now = Date.now();
  const sampled = Date.parse(limits.sampledAt);
  return <section aria-label={t("common:usage.heading")} className={cn(card, "flex flex-wrap items-center gap-x-8 gap-y-3 px-6 py-3.5 max-phone:px-4 min-phone:hidden")}>
    <p className="eyebrow shrink-0 max-[1100px]:w-full" title={Number.isFinite(sampled) ? t("quota.sampled", { when: formatDate(sampled, { dateStyle: "medium", timeStyle: "medium" }) }) : undefined}>{t("common:usage.heading")}
      {Number.isFinite(sampled) && <span className="normal-case tracking-normal">{t("quota.asOf", { when: formatDate(sampled, now - sampled > 86_400_000 ? { hour: "numeric", minute: "2-digit", month: "short", day: "numeric" } : { hour: "numeric", minute: "2-digit" }) })}</span>}</p>
    <div className="grid min-w-0 flex-1 grid-cols-2 gap-x-8 gap-y-2.5 max-[1100px]:grid-cols-1">{windows.map(({ title, window }) => {
      const percent = Math.min(100, Math.max(0, window.percent!));
      const warn = percent >= 80 || window.status === "elevated" || window.status === "allowed_warning" || window.status === "rejected";
      const reset = resetsIn(window.resetsAt, now);
      return <div key={title} className="flex min-w-0 items-center gap-3">
        <span className="w-12 shrink-0 text-[13px]">{title}</span>
        <Progress max={100} value={percent} aria-label={t("common:usage.rowLabel", { title })} className={cn("h-1.5 min-w-[60px] flex-1 bg-border", warn && "[&>[data-slot=progress-indicator]]:bg-warn")} />
        <span className={cn("shrink-0 text-[13px] tabular-nums", warn ? "font-medium text-warn" : "text-muted-foreground")}>{formatNumber(Math.round(percent) / 100, { style: "percent" })}</span>
        {reset && <span className={cn(meta, "shrink-0 max-phone:hidden")}>{reset}</span>}
      </div>;
    })}</div>
  </section>;
});

const Glance = memo(function Glance({ cost, onSelect }: { cost: WebCost; onSelect: (date: string) => void }) {
  const { thisWeek, lastWeek, last30, typicalDay, busiestDay } = cost.glance;
  const { t } = useTranslation("cost");
  const recorded30 = cost.days.filter((d) => d.date >= last30.from && d.recorded).length;
  return <Section title={t("glance.heading")} aside={<><span className="min-phone:max-[900px]:hidden">{t("glance.apiEquivalent")}</span><Est /></>} className="[grid-area:glance]">
    <div className="grid grid-cols-2 gap-x-4 gap-y-4">
      <Stat label={t("glance.thisWeek")} value={usd(thisWeek.costUsd)} note={!thisWeek.comparable || !lastWeek.comparable ? t("glance.noComparison")
        : t("glance.weekBefore", { cost: usd(lastWeek.costUsd) })} />
      <Stat label={t("glance.days30")} value={usd(last30.costUsd)} note={!last30.comparable ? t("glance.includesOvercounted")
        : recorded30 > 0 && recorded30 < 30 ? t("glance.recorded", { count: recorded30 }) : t("glance.perDay", { cost: usd(last30.costUsd / 30) })} />
      <Stat label={t("glance.typical")} value={typicalDay ? usd(typicalDay.costUsd) : "—"} note={typicalDay ? t("glance.median", { count: typicalDay.days }) : t("glance.noFairDays")} />
      <Stat label={t("glance.busiest")} value={busiestDay ? usd(busiestDay.costUsd) : "—"} note={busiestDay
        ? <button type="button" className="cursor-pointer underline decoration-primary/40 underline-offset-[3px] hover:decoration-primary" onClick={() => onSelect(busiestDay.date)}>{shortDay(busiestDay.date)}</button>
        : t("glance.noFairDays")} />
    </div>
  </Section>;
});

function DayPanel({ resource, date, today, typical }: { resource: Resource<WebCost>; date: string; today: string; typical: number | undefined }) {
  const { t } = useTranslation(["cost", "common"]);
  const openModels = useOpenModels();
  const value = resource.state === "ready" && resource.value.from === date ? resource.value : undefined;
  const header = (body: ReactNode) => <section aria-label={longDay(date)} className={cn(card, "min-w-0 px-6 py-6 max-phone:px-4 max-phone:py-5")}>
    <p className="eyebrow">{dayEyebrow(date, today)}</p>
    <h2 className="mt-1 mb-0 font-serif text-[24px] leading-tight font-normal tracking-[-0.3px]">{longDay(date)}</h2>
    {body}
  </section>;
  if (resource.state === "error") return header(<div className="mt-4"><Failed resource={resource} /></div>);
  if (!value) return header(<div className="motion-wait mt-5 space-y-5" role="status">
    <span className="sr-only">{t("common:state.loading")}</span>
    <Skeleton className="h-12 w-36" />
    <Skeleton className="h-[140px] w-full" />
    <div className="space-y-2.5"><Skeleton className="h-4 w-full" /><Skeleton className="h-4 w-5/6" /><Skeleton className="h-4 w-2/3" /></div>
  </div>);
  const info = value.days[0];
  const turns = value.totals.turns;
  const peak = busiestHour(value.hours);
  const note = !info?.recorded ? t("dayPanel.notRecorded")
    : info.overcounted ? t("dayPanel.overcounted")
    : turns === 0 ? t("dayPanel.noTurns") : undefined;
  const top = value.topTurns;
  const topShare = share(top.reduce((s, t) => s + t.costUsd, 0), value.totals.costUsd);
  const comparison = versusTypical(value.totals.costUsd, typical);
  return header(<div key={date} className="motion-fade">
    <div className="mt-4 flex flex-wrap items-end gap-x-8 gap-y-3">
      <p className="m-0 font-serif text-[52px] leading-none tracking-[-1.5px] tabular-nums max-phone:text-[44px]" data-testid="day-cost">{usd(value.totals.costUsd)}<Est className="align-[12px]" /></p>
      <p className="m-0 max-w-[360px] pb-1 text-[13px] leading-snug text-muted-foreground">
        {note ?? <>{comparison && <span className="font-medium text-foreground">{comparison} · </span>}
          {peak !== undefined ? t("dayPanel.turnsPeak", { count: turns, hour: hourLabel(peak) }) : t("dayPanel.turns", { count: turns })}</>}</p>
    </div>
    {turns > 0 && <>
      <div className="mt-6 mb-3 flex flex-wrap items-center justify-between gap-2"><Legend items={CATEGORIES.map((c) => ({ label: c.label, color: c.color, hint: c.hint }))} /><span className={meta}>{t("byHour")}</span></div>
      <Columns columns={value.hours.map((h) => ({ key: String(h.hour), label: String(h.hour), title: `${hourLabel(h.hour)}–${hourLabel(h.hour + 1)}`,
        parts: CATEGORIES.map((c) => h.byCategory[c.key]) }))} colors={CATEGORIES.map((c) => c.color)} names={CATEGORIES.map((c) => c.label)} labelEvery={(i) => i % 3 === 0} />
    </>}
    {turns > 0 && <>
      <h3 className="eyebrow mt-7 mb-3">{t("byModel.heading")}</h3>
      <ModelList cost={value} open={openModels} />
    </>}
    {top.length > 0 && <>
      <h3 className="eyebrow mt-7 mb-1">{t("dayPanel.whereHeading")}</h3>
      <ol className="m-0 list-none p-0" aria-label={t("dayPanel.costliest")}>{top.map((turn) => {
        const category = categoryOf(turn.category);
        return <li key={`${turn.ts}:${turn.session.label}`} className="flex items-baseline gap-3 border-b py-2.5 last:border-b-0">
          <span className="w-[62px] shrink-0 text-[12px] tabular-nums text-muted-foreground">{clock(turn.ts, value.timeZone)}</span>
          <span className="mt-1 size-2 shrink-0 self-start rounded-[2px]" style={{ background: category.color }} title={category.label} />
          <span className="min-w-0 flex-1"><span className="block truncate text-[13px]">{turnTitle(turn)}</span>
            <span className="block truncate text-[11px] text-muted-foreground">{turnMeta(turn)}</span></span>
          <span className="shrink-0 text-[13px] font-medium tabular-nums">{usd(turn.costUsd, true)}</span></li>;
      })}</ol>
      <p className={cn(meta, "mt-2 mb-0 leading-relaxed")}>{top.length === turns ? t("dayPanel.all", { count: turns }) : t("dayPanel.largest", { count: turns, top: top.length, share: topShare })}{t("dayPanel.subagents")}</p>
    </>}
  </div>);
}

/** A's "Who started it" and "Scheduled jobs", over the last 7 or 30 days. */
const PeriodCards = memo(function PeriodCards({ resource, range, onRange }: { resource: Resource<WebCost>; range: Range; onRange: (range: Range) => void }) {
  const { t } = useTranslation(["cost", "common"]);
  const openModels = useOpenModels();
  const value = resource.state === "ready" ? resource.value : undefined;
  // The selected range's fill glides between the two (one shared element); only the group's outer corners are round.
  const pill = useId();
  const toggle = <ToggleGroup type="single" value={range} onValueChange={(next) => next && onRange(next as Range)} variant="outline" size="sm" aria-label={t("period.label")} className="isolate mb-1">
    {RANGES.map((value, i) => <ToggleGroupItem key={value} value={value} className="relative h-7 px-2.5 text-[12px] focus:z-auto focus-visible:z-auto data-[state=on]:bg-transparent">
      {range === value && <SelectionPill layoutId={pill} selected={value} className="bg-accent"
        radius={i === 0 ? { topLeft: 9, bottomLeft: 9, topRight: 0, bottomRight: 0 } : { topLeft: 0, bottomLeft: 0, topRight: 9, bottomRight: 9 }} />}
      <span className={selectionContent}>{t("period.days", { count: Number(value) })}</span></ToggleGroupItem>)}
  </ToggleGroup>;
  const total = value?.totals.costUsd ?? 0;
  const overcounted = !!value && value.totals.overcountedCostUsd > 0;
  return <div className="min-w-0 space-y-4 [grid-area:range] max-[900px]:grid max-[900px]:grid-cols-2 max-[900px]:items-start max-[900px]:gap-4 max-[900px]:space-y-0 max-phone:grid-cols-1">
    <Section title={t("period.who")} aside={toggle}>
      {resource.state === "error" ? <Failed resource={resource} />
        : !value ? <p className="m-0 text-sm text-muted-foreground" role="status">{t("common:state.loading")}</p>
        : !value.totals.turns ? <p className="m-0 text-[13px] text-muted-foreground">{t("period.noTurns", { count: Number(range) })}</p>
        : <><Ranked label={t("period.whoLabel")} rows={CATEGORIES.map((c) => ({ name: c.label, value: value.totals.byCategory[c.key], note: formatNumber(share(value.totals.byCategory[c.key], total) / 100, { style: "percent" }), swatch: c.color, hint: c.hint }))} />
          <p className={cn(meta, "mt-4 mb-0 leading-relaxed")}>{t("period.note", { count: value.totals.turns, turns: formatNumber(value.totals.turns) })}{overcounted ? t("period.overcounted") : ""}</p></>}
    </Section>
    {value && value.totals.turns > 0 && <Section title={t("byModel.heading")} aside={t("period.last", { count: Number(range) })}>
      <ModelList cost={value} open={openModels} />
    </Section>}
    {value && value.crons.length > 0 && <Section title={t("period.scheduled")} aside={t("period.last", { count: Number(range) })}>
      <Ranked label={t("period.scheduledLabel")} color="var(--series-3)" rows={value.crons.slice(0, 6).map((cron) => ({ name: cron.name, value: cron.costUsd,
        note: cron.runs > 1 ? t("period.runsEach", { count: cron.runs, each: usd(cron.costUsd / cron.runs, true) }) : t("period.runs", { count: cron.runs }) }))} />
    </Section>}
    {value && value.groups && value.groups.length > 0 && <GroupsCard groups={value.groups} range={range} />}
    {value && (value.tasks.list.length > 0 || value.tasks.unattributedRelayCostUsd > 0) && <TasksCard tasks={value.tasks} range={range} />}
    {value && value.cloud.costUsd > 0 && <CloudCard cloud={value.cloud} range={range} />}
  </div>;
});

/** What cloud tasks cost in the range: real money on the API key, so apart from the estimates. */
export function CloudCard({ cloud, range }: { cloud: WebCost["cloud"]; range: Range }) {
  const { t } = useTranslation("cost");
  return <Section title={t("period.cloud")} aside={t("period.last", { count: Number(range) })}>
    <p className={cn(meta, "mt-0 mb-3 leading-relaxed")} data-testid="cost-cloud-total">{t("period.cloudTotal", { total: usd(cloud.costUsd, true) })}</p>
    <Ranked label={t("period.cloudLabel")} color="var(--series-4)" format={(value) => usd(value, true)} rows={cloud.list.slice(0, TASKS_SHOWN).map((task) => ({ name: task.label, value: task.costUsd }))} />
  </Section>;
}

/** Shown before "Show more". */
const TASKS_SHOWN = 6;

/** Spend group by group in the range, with today's against its daily budget when it has one. */
function GroupsCard({ groups, range }: { groups: NonNullable<WebCost["groups"]>; range: Range }) {
  const { t } = useTranslation("cost");
  return <Section title={t("period.groups")} aside={t("period.last", { count: Number(range) })}>
    <p className={cn(meta, "mt-0 mb-3 leading-relaxed")}>{t("period.groupsNote")}</p>
    <Ranked label={t("period.groupsLabel")} color="var(--series-2)" rows={groups.slice(0, TASKS_SHOWN).map((group) => {
      const turns = t("period.turns", { count: group.turns });
      const today = usd(group.todayUsd, true);
      const note = group.dailyUsd === undefined ? t("period.groupToday", { turns, today })
        : group.todayUsd >= group.dailyUsd ? t("period.groupOver", { turns, today, limit: usd(group.dailyUsd, true) })
        : t("period.groupBudget", { turns, today, limit: usd(group.dailyUsd, true) });
      return { name: group.label, value: group.costUsd, detail: note };
    })} />
  </Section>;
}

/**
 * Every sub-session in the range: its own turns plus what the main
 * conversation spent on it (its report, what it handed over for the owner),
 * with the category's total on top.
 */
function TasksCard({ tasks, range }: { tasks: WebCost["tasks"]; range: Range }) {
  const { t } = useTranslation("cost");
  const [all, setAll] = useState(false);
  const relay = tasks.relayCostUsd + tasks.unattributedRelayCostUsd;
  const list = all ? tasks.list : tasks.list.slice(0, TASKS_SHOWN);
  const hidden = tasks.list.length - list.length;
  return <Section title={t("period.tasks")} aside={t("period.last", { count: Number(range) })}>
    <p className={cn(meta, "mt-0 mb-3 leading-relaxed")} data-testid="cost-tasks-total">{t("period.tasksTotal", { total: usd(tasks.selfCostUsd + relay), self: usd(tasks.selfCostUsd), relay: usd(relay) })}</p>
    {list.length > 0 && <Ranked label={t("period.tasksLabel")} color="var(--series-4)" rows={list.map((task) => ({ name: task.label, value: task.costUsd,
      note: task.relayCostUsd > 0 ? t("period.taskRelay", { turns: t("period.turns", { count: task.turns }), relay: usd(task.relayCostUsd, true) }) : t("period.turns", { count: task.turns }) }))} />}
    {(hidden > 0 || all) && tasks.list.length > TASKS_SHOWN && <button type="button" className="mt-3 text-[12px] text-muted-foreground underline-offset-2 hover:underline" onClick={() => setAll(!all)}>
      {all ? t("period.tasksLess") : t("period.tasksMore", { count: hidden })}</button>}
    {tasks.unattributedRelayCostUsd > 0 && <p className={cn(meta, "mt-3 mb-0 leading-relaxed")}>{t("period.tasksUnattributed", { cost: usd(tasks.unattributedRelayCostUsd, true) })}</p>}
  </Section>;
}
