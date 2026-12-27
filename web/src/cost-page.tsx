/* The Study's Cost page: the picked day first, the ten-week calendar that picks it beside it, then the last 7 or 30 days (see docs/web-ui.md). */
import { memo, useCallback, useEffect, useId, useMemo, useState, type RefCallback } from "react";
import { AlertCircle, ReceiptText } from "lucide-react";
import type { WebCost, WebCostLimits } from "../../src/web/protocol.js";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { SelectionPill, selectionContent, thumb } from "@/components/ui/selection-pill";
import { Skeleton } from "@/components/ui/skeleton";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { cn } from "@/lib/utils";
import { addDays, busiestHour, calendarStart, CATEGORIES, categoryOf, clock, costDayHash, dayEyebrow, hourLabel, localDate, longDay, pickDay,
  quotaWindows, resetsIn, share, shortDay, turnMeta, turnTitle, usd, versusTypical } from "./cost.js";
import { Columns, Est, Heatmap, Legend, moreButton, Ranked, Section, SubHeading } from "./cost-charts.js";
import { ModelList, useOpenModels, type OpenModels } from "./cost-models.js";
import { MeterRow } from "./meter-row.js";
import { Empty, gutter, meta, SectionHeading } from "./study-ui.js";
import { useResource, type Resource } from "./study-data.js";
import { useWaitShown } from "./motion.js";
import { i18n, useTranslation } from "./i18n/index.js";
import { formatDate, formatNumber } from "./i18n/format.js";

// i18n-dynamic: cost:error.*

const ERRORS: Record<string, "error.cost_unavailable" | "error.invalid_range"> = { cost_unavailable: "error.cost_unavailable", invalid_range: "error.invalid_range" };
/** Calendar request: far enough back for ten Monday-to-Sunday weeks whatever the browser's own date is. */
const CALENDAR_SPAN_DAYS = 72;
const TOP_TURNS = 6;
type Range = "7" | "30";
const RANGES = ["7", "30"] as const satisfies readonly Range[];

/** Between two sections of the page. */
const GAP = "mt-[22px]";
/** A sentence under a section's heading or its rows. */
const note = cn(meta, gutter, "m-0");
/**
 * The top of the page. Wide: the picked day and the glance figures on the left, the calendar beside them,
 * then the day's chart and lists across. In between: the day, then the calendar with the figures beside it.
 * Narrow: one column. The day's parts are cells of this grid (its section is `contents`), so the calendar
 * sits between them while the day stays one region.
 */
const TOP = cn("grid grid-cols-1 gap-x-4 [grid-template-areas:'hero'_'cal'_'glance'_'body']",
  "@min-[480px]/study:grid-cols-[300px_minmax(0,1fr)] @min-[480px]/study:[grid-template-areas:'hero_hero'_'cal_glance'_'body_body']",
  "@min-[640px]/study:grid-cols-[minmax(0,1fr)_276px] @min-[640px]/study:[grid-template-areas:'hero_cal'_'glance_cal'_'body_body']");
/** The calendar and the glance figures in it. */
const CAL = cn(GAP, "[grid-area:cal] @min-[640px]/study:mt-0");
// Wide, at the top of its row: what a taller calendar leaves over is shared between the two rows beside it, half over the figures and half under, not one hole between them and the day's total.
const GLANCE = cn(GAP, "[grid-area:glance] @min-[640px]/study:self-start");

function Failed({ resource, className }: { resource: Resource<unknown>; className?: string }) {
  const { t } = useTranslation("cost");
  if (resource.state !== "error") return null;
  return <Alert variant="destructive" className={className}><AlertCircle aria-hidden="true" /><AlertDescription>{t(ERRORS[resource.code] ?? "error.other")}</AlertDescription></Alert>;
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

  // The page fades in once its skeleton had shown; the picked day has its own fade, per day.
  const fade = useWaitShown(calendar.state === "loading");
  if (calendar.state === "loading") return <CostSkeleton />;
  if (calendar.state === "error") return <Failed resource={calendar} className="mx-3 w-auto" />;
  const value = cal!;
  const quota = value.limits ? <QuotaBar limits={value.limits} /> : null;
  if (value.recordedSince === null) return <div className={cn(fade && "motion-fade")}>{quota}
    <div role="status"><Empty icon={<ReceiptText strokeWidth={1.75} />}>
      <span className="block font-medium text-foreground">{t("empty.heading")}</span><span className="mt-1 block">{t("empty.body")}</span></Empty></div></div>;

  return <div className={cn("viz", fade && "motion-fade")}>
    {quota}
    {/* In the document the calendar and the glance figures come before the day: Tab reaches them before the day's chart, as on the screen. */}
    <div className={TOP}>
      <Section title={t("calendar.heading")} aside={recordedDays < 14 ? t("calendar.since", { day: shortDay(localDate(value.recordedSince)) }) : t("calendar.pick")}
        className={CAL}>
        <div className="max-w-[340px] px-3 pt-1.5"><Heatmap days={calendarDays} today={value.glance.today} selected={selected!} onSelect={select} /></div>
      </Section>
      <Glance cost={value} onSelect={select} />
      <DayPanel resource={day} date={selected!} today={value.glance.today} typical={value.glance.typicalDay?.costUsd} />
    </div>
    <PeriodSections resource={period} range={range} onRange={setRange} />
    <p className={cn(note, "mt-8 max-w-[72ch]")}>{t("footnote")}</p>
  </div>;
}

function CostSkeleton() {
  // Held back a moment (motion-wait), like every other wait: a read that comes back at once shows no placeholder.
  return <div className={cn(TOP, "motion-wait")} role="status" aria-label={i18n.t("cost:loading")}>
    <div className={cn(gutter, "[grid-area:hero]")}><Skeleton className="h-3 w-48" /><Skeleton className="mt-3 h-[52px] w-40" /><Skeleton className="mt-3 h-3 w-64 max-w-full" /></div>
    <div className={cn(gutter, CAL, "max-w-[340px]")}><Skeleton className="h-3 w-24" /><Skeleton className="mt-3 aspect-[10/7] w-full" /></div>
    <div className={cn(gutter, GLANCE)}><Skeleton className="h-3 w-20" /><Skeleton className="mt-3 h-10 w-full" /></div>
    <div className={cn(gutter, "mt-[26px] [grid-area:body]")}><Skeleton className="h-[170px] w-full" /></div>
  </div>;
}

/**
 * The plan's 5-hour and 7-day quota from the newest sample in limits.ndjson; nothing without one.
 * Shown on a phone only: wider, the sidebar's Plan usage is on the same screen, live and refreshable,
 * and a second, older reading beside it would only disagree with it. Its rows are the sidebar's.
 */
export const QuotaBar = memo(function QuotaBar({ limits }: { limits: WebCostLimits }) {
  const { t } = useTranslation(["cost", "common"]);
  const windows = quotaWindows(limits.windows);
  if (!windows.length) return null;
  const now = Date.now();
  const sampled = Date.parse(limits.sampledAt);
  return <section aria-label={t("common:usage.heading")} className="mb-[22px] min-phone:hidden">
    <SectionHeading note={Number.isFinite(sampled) && <span className="min-w-0 truncate" title={t("quota.sampled", { when: formatDate(sampled, { dateStyle: "medium", timeStyle: "medium" }) })}>
      {t("quota.asOf", { when: formatDate(sampled, now - sampled > 86_400_000 ? { hour: "numeric", minute: "2-digit", month: "short", day: "numeric" } : { hour: "numeric", minute: "2-digit" }) })}</span>}>{t("common:usage.heading")}</SectionHeading>
    <div className={cn(gutter, "space-y-3 pt-1.5")}>{windows.map(({ title, window }) => {
      const percent = Math.min(100, Math.max(0, window.percent!));
      const warn = percent >= 80 || window.status === "elevated" || window.status === "allowed_warning" || window.status === "rejected";
      return <MeterRow key={title} name={title} label={t("common:usage.rowLabel", { title })} detail={resetsIn(window.resetsAt, now)}
        value={formatNumber(Math.round(percent) / 100, { style: "percent" })} percent={percent} tone={warn ? "warn" : undefined} />;
    })}</div>
  </section>;
});

/** This week, the last 30 days, a typical day and the busiest one: four small figures, in two rows where the column is narrow. */
const Glance = memo(function Glance({ cost, onSelect }: { cost: WebCost; onSelect: (date: string) => void }) {
  const { thisWeek, lastWeek, last30, typicalDay, busiestDay } = cost.glance;
  const { t } = useTranslation("cost");
  const recorded30 = cost.days.filter((d) => d.date >= last30.from && d.recorded).length;
  const figures = [
    { label: t("glance.thisWeek"), value: usd(thisWeek.costUsd), note: !thisWeek.comparable || !lastWeek.comparable ? t("glance.noComparison") : t("glance.weekBefore", { cost: usd(lastWeek.costUsd) }) },
    { label: t("glance.days30"), value: usd(last30.costUsd), note: !last30.comparable ? t("glance.includesOvercounted")
      : recorded30 > 0 && recorded30 < 30 ? t("glance.recorded", { count: recorded30 }) : t("glance.perDay", { cost: usd(last30.costUsd / 30) }) },
    { label: t("glance.typical"), value: typicalDay ? usd(typicalDay.costUsd) : "—", note: typicalDay ? t("glance.median", { count: typicalDay.days }) : t("glance.noFairDays") },
    { label: t("glance.busiest"), value: busiestDay ? usd(busiestDay.costUsd) : "—", note: busiestDay
      ? <button type="button" className="relative cursor-pointer rounded-sm underline decoration-primary/40 underline-offset-[3px] hover:decoration-primary pointer-coarse:after:absolute pointer-coarse:after:-inset-x-2 pointer-coarse:after:-inset-y-2.5" onClick={() => onSelect(busiestDay.date)}>{shortDay(busiestDay.date)}</button>
      : t("glance.noFairDays") },
  ];
  return <Section title={t("glance.heading")} aside={<><span className="@max-[299px]/glance:hidden">{t("glance.apiEquivalent")}</span><Est /></>} className={cn(GLANCE, "@container/glance")}>
    {/* One under the other beside the calendar, two by two, or in a row (each as wide as it reads) where the four fit. */}
    <dl className={cn(gutter, "m-0 grid grid-cols-1 gap-x-4 gap-y-3 pt-1 @min-[300px]/glance:grid-cols-2 @min-[440px]/glance:flex @min-[440px]/glance:gap-x-8")}>{figures.map((figure) => <div key={figure.label} className="min-w-0">
      <dt className={meta}>{figure.label}</dt>
      <dd className="m-0 mt-0.5 text-[16px] leading-[22px] font-medium tabular-nums">{figure.value}</dd>
      <dd className={cn(meta, "m-0")}>{figure.note}</dd>
    </div>)}</dl>
  </Section>;
});

/**
 * The height a block had when it left, for the placeholder that takes its room. Read as the block is laid out
 * and handed over as it leaves: nothing re-renders while a row in it opens.
 */
function useHeldHeight(): [RefCallback<HTMLElement>, number] {
  const [held, setHeld] = useState(0);
  const measure = useCallback((node: HTMLElement | null) => {
    if (!node || typeof ResizeObserver === "undefined") return;
    let height = 0;
    const observer = new ResizeObserver(() => { height = node.offsetHeight; });
    observer.observe(node);
    return () => { observer.disconnect(); setHeld(height); };
  }, []);
  return [measure, held];
}

/**
 * The picked day: its total as the page's one large figure, cost by hour, by model, and the costliest turns.
 * While another day loads, its total and its chart and lists keep their room, so what is under them does not jump.
 */
function DayPanel({ resource, date, today, typical }: { resource: Resource<WebCost>; date: string; today: string; typical: number | undefined }) {
  const { t } = useTranslation(["cost", "common"]);
  const openModels = useOpenModels();
  const [total, totalHeld] = useHeldHeight();
  const [body, bodyHeld] = useHeldHeight();
  const value = resource.state === "ready" && resource.value.from === date ? resource.value : undefined;
  const failed = resource.state === "error";
  const info = value?.days[0];
  const turns = value?.totals.turns ?? 0;
  const peak = value && busiestHour(value.hours);
  const said = !value ? undefined : !info?.recorded ? t("dayPanel.notRecorded")
    : info.overcounted ? t("dayPanel.overcounted")
    : turns === 0 ? t("dayPanel.noTurns") : undefined;
  const comparison = value && versusTypical(value.totals.costUsd, typical);
  return <section aria-label={longDay(date)} className="contents">
    <div className={cn(gutter, "min-w-0 [grid-area:hero]")}>
      <div className="flex flex-wrap items-baseline gap-x-1.5 text-[13px] leading-5 text-muted-foreground">
        <span>{dayEyebrow(date, today)}</span><span aria-hidden="true">·</span>
        <h2 className="m-0 text-[13px] leading-5 font-medium text-foreground">{longDay(date)}</h2>
      </div>
      {failed ? <Failed resource={resource} className="mt-3" />
        : !value ? <div className="motion-wait min-h-[88px] overflow-hidden pt-1.5 max-phone:min-h-20" role="status" style={{ height: totalHeld || undefined }}>
          <span className="sr-only">{t("common:state.loading")}</span>
          <Skeleton className="h-[52px] w-40 max-phone:h-11" /><Skeleton className="mt-3.5 h-3 w-64 max-w-full" />
        </div>
        : <div ref={total} key={date} className="motion-fade pt-1.5">
          <p className="m-0 font-serif text-[52px] leading-none tracking-[-1.5px] tabular-nums max-phone:text-[44px]" data-testid="day-cost">{usd(value.totals.costUsd)}<Est className="align-[12px]" /></p>
          <p className="m-0 mt-2.5 max-w-[60ch] text-[13px] leading-5 text-muted-foreground">
            {said ?? <>{comparison && <span className="font-medium text-foreground">{comparison} · </span>}
              {peak !== undefined ? t("dayPanel.turnsPeak", { count: turns, hour: hourLabel(peak) }) : t("dayPanel.turns", { count: turns })}</>}</p>
        </div>}
    </div>
    {!value ? !failed && bodyHeld > 0 && <div aria-hidden="true" className="motion-wait overflow-hidden pt-[26px] [grid-area:body]" style={{ height: bodyHeld }}>
      <div className={gutter}><Skeleton className="h-[170px] w-full" /><div className="mt-8 space-y-3"><Skeleton className="h-4 w-full" /><Skeleton className="h-4 w-5/6" /><Skeleton className="h-4 w-2/3" /></div></div>
    </div> : <div ref={body} key={date} className="motion-fade min-w-0 [grid-area:body]">{turns > 0 && <DayBody value={value} open={openModels} />}</div>}
  </section>;
}

/** Under the day's total: cost by hour across the column, then the costliest turns and the models. */
function DayBody({ value, open }: { value: WebCost; open: OpenModels }) {
  const { t } = useTranslation("cost");
  const turns = value.totals.turns;
  const top = value.topTurns;
  return <>
    <SubHeading className="mt-[26px] flex-wrap justify-between gap-y-0.5" note={<Legend items={CATEGORIES.map((c) => ({ label: c.label, color: c.color, hint: c.hint }))} />}>{t("byHour")}</SubHeading>
    <div className={cn(gutter, "pt-2.5")}><Columns columns={value.hours.map((h) => ({ key: String(h.hour), label: String(h.hour), title: `${hourLabel(h.hour)}–${hourLabel(h.hour + 1)}`,
      parts: CATEGORIES.map((c) => h.byCategory[c.key]) }))} colors={CATEGORIES.map((c) => c.color)} names={CATEGORIES.map((c) => c.label)} labelEvery={(i) => i % 3 === 0} /></div>
    {/* The turns lead where there are two columns; in the document the models come first, as when they are stacked. */}
    <div className={cn(GAP, "grid grid-cols-1 gap-x-3 gap-y-[22px] @min-[640px]/study:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]")}>
      <div className="min-w-0 @min-[640px]/study:order-2">
        <SubHeading>{t("byModel.heading")}</SubHeading>
        <ModelList cost={value} open={open} />
      </div>
      {top.length > 0 && <div className="min-w-0">
        <SubHeading>{t("dayPanel.whereHeading")}</SubHeading>
        <ol className="m-0 mx-3 list-none p-0" aria-label={t("dayPanel.costliest")}>{top.map((turn) => {
          const category = categoryOf(turn.category);
          const title = turnTitle(turn);
          return <li key={`${turn.ts}:${turn.session.label}`} className="flex items-baseline gap-3 border-b py-2 last:border-b-0">
            <span className="w-[58px] shrink-0 text-[12px] tabular-nums text-muted-foreground">{clock(turn.ts, value.timeZone)}</span>
            <span className="mt-1.5 size-2 shrink-0 self-start rounded-[2px]" style={{ background: category.color }} title={category.label} />
            <span className="min-w-0 flex-1"><span className="line-clamp-2 text-[13px] leading-5 [overflow-wrap:anywhere]" title={title}>{title}</span>
              <span className={cn(meta, "block")}>{turnMeta(turn)}</span></span>
            <span className="shrink-0 text-[13px] leading-5 tabular-nums">{usd(turn.costUsd, true)}</span></li>;
        })}</ol>
        <p className={cn(note, "pt-2")}>{top.length === turns ? t("dayPanel.all", { count: turns }) : t("dayPanel.largest", { count: turns, top: top.length, share: share(top.reduce((s, t) => s + t.costUsd, 0), value.totals.costUsd) })}{t("dayPanel.subagents")}</p>
      </div>}
    </div>
  </>;
}

/** The last 7 or 30 days: who started the turns, by model, then scheduled jobs, groups, sub-sessions and cloud tasks, in two columns where there is room. */
const PeriodSections = memo(function PeriodSections({ resource, range, onRange }: { resource: Resource<WebCost>; range: Range; onRange: (range: Range) => void }) {
  const { t } = useTranslation(["cost", "common"]);
  const openModels = useOpenModels();
  const value = resource.state === "ready" ? resource.value : undefined;
  // The selected range's thumb glides between the two (one shared element).
  const pill = useId();
  const toggle = <ToggleGroup type="single" value={range} onValueChange={(next) => next && onRange(next as Range)} aria-label={t("period.label")} className="isolate -my-[5px] rounded-[9px] bg-foreground/[0.06] p-0.5 pointer-coarse:my-0">
    {RANGES.map((value) => <ToggleGroupItem key={value} value={value} className="relative h-6 rounded-[7px]! px-2 text-[12px] font-normal text-muted-foreground focus:z-auto focus-visible:z-auto hover:bg-transparent hover:text-foreground data-[state=on]:bg-transparent data-[state=on]:text-foreground pointer-coarse:h-9 pointer-coarse:px-3">
      {range === value && <SelectionPill layoutId={pill} selected={value} radius={7} className={thumb} />}
      <span className={selectionContent}>{t("period.days", { count: Number(value) })}</span></ToggleGroupItem>)}
  </ToggleGroup>;
  const total = value?.totals.costUsd ?? 0;
  const overcounted = !!value && value.totals.overcountedCostUsd > 0;
  const stack = "flex min-w-0 flex-col gap-y-[22px] empty:hidden";
  // Two stacks side by side where there is room, each closing up on itself: a section that opens or runs long moves only what is under it.
  return <div className="mt-10 grid grid-cols-1 items-start gap-x-3 gap-y-[22px] @min-[640px]/study:grid-cols-2">
    <div className={stack}>
      <Section title={t("period.who")} action={toggle}>
        {resource.state === "error" ? <Failed resource={resource} className="mx-3 mt-2 w-auto" />
          : !value ? <p className={cn(gutter, "m-0 py-[7px] text-[13px] leading-5 text-muted-foreground")} role="status">{t("common:state.loading")}</p>
          : !value.totals.turns ? <p className={cn(gutter, "m-0 py-[7px] text-[13px] leading-5 text-muted-foreground")}>{t("period.noTurns", { count: Number(range) })}</p>
          : <><Ranked label={t("period.whoLabel")} rows={CATEGORIES.map((c) => ({ name: c.label, value: value.totals.byCategory[c.key], note: formatNumber(share(value.totals.byCategory[c.key], total) / 100, { style: "percent" }), swatch: c.color, hint: c.hint }))} />
            <p className={cn(note, "pt-1.5")}>{t("period.note", { count: value.totals.turns, turns: formatNumber(value.totals.turns) })}{overcounted ? t("period.overcounted") : ""}</p></>}
      </Section>
      {value && value.crons.length > 0 && <Section title={t("period.scheduled")} aside={t("period.last", { count: Number(range) })}>
        <Ranked label={t("period.scheduledLabel")} color="var(--series-3)" rows={value.crons.slice(0, 6).map((cron) => ({ name: cron.name, value: cron.costUsd,
          detail: cron.runs > 1 ? t("period.runsEach", { count: cron.runs, each: usd(cron.costUsd / cron.runs, true) }) : t("period.runs", { count: cron.runs }) }))} />
      </Section>}
      {value && value.groups && value.groups.length > 0 && <GroupsCard groups={value.groups} range={range} />}
    </div>
    <div className={stack}>
      {value && value.totals.turns > 0 && <Section title={t("byModel.heading")} aside={t("period.last", { count: Number(range) })}>
        <ModelList cost={value} open={openModels} />
      </Section>}
      {value && (value.tasks.list.length > 0 || value.tasks.unattributedRelayCostUsd > 0) && <TasksCard tasks={value.tasks} range={range} />}
      {value && value.cloud.costUsd > 0 && <CloudCard cloud={value.cloud} range={range} />}
    </div>
  </div>;
});

/** What cloud tasks cost in the range: real money on the API key, so apart from the estimates. */
export function CloudCard({ cloud, range }: { cloud: WebCost["cloud"]; range: Range }) {
  const { t } = useTranslation("cost");
  return <Section title={t("period.cloud")} aside={t("period.last", { count: Number(range) })}>
    <p className={cn(note, "pb-1")} data-testid="cost-cloud-total">{t("period.cloudTotal", { total: usd(cloud.costUsd, true) })}</p>
    <Ranked label={t("period.cloudLabel")} color="var(--series-4)" format={(value) => usd(value, true)} rows={cloud.list.slice(0, TASKS_SHOWN).map((task) => ({ name: task.label, value: task.costUsd }))} />
  </Section>;
}

/** Shown before "Show more". */
const TASKS_SHOWN = 6;

/** Spend group by group in the range, with today's against its daily budget when it has one. */
function GroupsCard({ groups, range }: { groups: NonNullable<WebCost["groups"]>; range: Range }) {
  const { t } = useTranslation("cost");
  return <Section title={t("period.groups")} aside={t("period.last", { count: Number(range) })}>
    <p className={cn(note, "pb-1")}>{t("period.groupsNote")}</p>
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
    <p className={cn(note, "pb-1")} data-testid="cost-tasks-total">{t("period.tasksTotal", { total: usd(tasks.selfCostUsd + relay), self: usd(tasks.selfCostUsd), relay: usd(relay) })}</p>
    {list.length > 0 && <Ranked label={t("period.tasksLabel")} color="var(--series-4)" rows={list.map((task) => ({ name: task.label, value: task.costUsd,
      detail: task.relayCostUsd > 0 ? t("period.taskRelay", { turns: t("period.turns", { count: task.turns }), relay: usd(task.relayCostUsd, true) }) : t("period.turns", { count: task.turns }) }))} />}
    {(hidden > 0 || all) && tasks.list.length > TASKS_SHOWN && <button type="button" aria-expanded={all} className={moreButton} onClick={() => setAll(!all)}>
      {all ? t("period.tasksLess") : t("period.tasksMore", { count: hidden })}</button>}
    {tasks.unattributedRelayCostUsd > 0 && <p className={cn(note, "pt-2")}>{t("period.tasksUnattributed", { cost: usd(tasks.unattributedRelayCostUsd, true) })}</p>}
  </Section>;
}
