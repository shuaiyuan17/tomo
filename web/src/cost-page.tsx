/* The Study's Cost page: one total for the time picked, with the glance figures and the ten-week calendar, then where it went, place by place (docs/web-ui.md). What is asked for less often folds under "More". */
import { memo, useCallback, useId, useMemo, useRef, useState, type ReactNode, type RefCallback } from "react";
import { AlertCircle, CircleDashed, MessageCircle, MessagesSquare, ReceiptText, Users } from "lucide-react";
import type { WebCost, WebCostPlace } from "../../src/web/protocol.js";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { SelectionPill, selectionContent, thumb } from "@/components/ui/selection-pill";
import { Skeleton } from "@/components/ui/skeleton";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { cn } from "@/lib/utils";
import { addDays, calendarStart, cloudOnly, comparison, costHash, costView, cronLines, isDay, localDate, modelLine, partOf, pickedDay, placeName, RANGES, shareText, shortDay, spanOf, taskLines, turnLines, usd,
  type CostPeriod, type CostView } from "./cost.js";
import { Est, Heatmap, moreButton } from "./cost-charts.js";
import { ModelList, useOpenModels, type OpenModels } from "./cost-models.js";
import { Chevron, Fold, Lines, MadeOf, Trend } from "./cost-parts.js";
import { SpaceIcon } from "./space-icon.js";
import { Empty, gutter, meta, rowHover } from "./study-ui.js";
import { useResource, type Resource } from "./study-data.js";
import { useWaitShown } from "./motion.js";
import { useTranslation } from "./i18n/index.js";
import { formatNumber } from "./i18n/format.js";

// i18n-dynamic: cost:error.*

const ERRORS: Record<string, "error.cost_unavailable" | "error.invalid_range"> = { cost_unavailable: "error.cost_unavailable", invalid_range: "error.invalid_range" };
/** Calendar request: far enough back for ten Monday-to-Sunday weeks whatever the browser's own date is. */
const CALENDAR_SPAN_DAYS = 72;
/** Places listed before "Show more". */
const PLACES_SHOWN = 8;
/** The costliest turns listed: of everything, and inside one place. */
const TURNS = 6, PLACE_TURNS = 4;
const sectionHeading = cn(gutter, "m-0 mb-1 text-meta font-medium text-muted-foreground");
/** The total with the glance figures under it, the calendar beside them where there is room. */
const TOP = cn(gutter, "grid grid-cols-1 gap-x-8 gap-y-5 @min-[560px]/study:grid-cols-[minmax(0,1fr)_276px]");
/** The total's room: it keeps it while another day or range loads. */
const TOTAL = "mt-4 min-h-[84px] max-phone:min-h-[76px]";

function Failed({ code, className }: { code: string; className?: string }) {
  const { t } = useTranslation("cost");
  return <Alert variant="destructive" className={className}><AlertCircle aria-hidden="true" /><AlertDescription>{t(ERRORS[code] ?? "error.other")}</AlertDescription></Alert>;
}

function useCost(period: CostPeriod, today: string, reload: number, top: number, place?: string): Resource<WebCost> {
  const [from, to] = spanOf(period, today);
  // Sub-sessions have their own list: among the turns they would only crowd out everything else.
  return useResource<WebCost>(`/cost?from=${from}&to=${to}&top=${top}&topTasks=0${place ? `&place=${encodeURIComponent(place)}` : ""}`, reload)[0];
}

export function CostPage({ reload, focus }: { reload: number; focus: string | null }) {
  // eslint-disable-next-line react-hooks/exhaustive-deps -- `reload` intentionally refreshes today's calendar span
  const from = useMemo(() => addDays(localDate(), -CALENDAR_SPAN_DAYS), [reload]);
  const [calendar] = useResource<WebCost>(`/cost?from=${from}&top=0`, reload);
  const { t } = useTranslation("cost");
  const fade = useWaitShown(calendar.state === "loading");
  if (calendar.state === "loading") return <CostSkeleton />;
  if (calendar.state === "error") return <Failed code={calendar.code} className="mx-3 w-auto" />;
  if (calendar.value.recordedSince === null) return <div role="status" className={cn(fade && "motion-fade")}><Empty icon={<ReceiptText strokeWidth={1.75} />}>
    <span className="block font-medium text-foreground">{t("empty.heading")}</span><span className="mt-1 block">{t("empty.body")}</span></Empty></div>;
  return <div className={cn("viz", fade && "motion-fade")}><Recorded calendar={calendar.value} view={costView(focus, calendar.value.glance.today)} reload={reload} /></div>;
}

/** The page once anything is recorded. What it shows is in its address: the time picked and the place open, so a reload keeps them and Back undoes them. */
function Recorded({ calendar, view, reload }: { calendar: WebCost; view: CostView; reload: number }) {
  const { t } = useTranslation("cost");
  const today = calendar.glance.today;
  const { period, place } = view;
  const weeks = useMemo(() => calendar.days.filter((d) => d.date >= calendarStart(today)), [calendar, today]);
  const ringed = useMemo(() => (period === "7" || period === "30" ? spanOf(period, today) : undefined), [period, today]);
  const go = useCallback((next: Partial<CostView>) => { window.location.hash = costHash({ period, place, ...next }); }, [period, place]);
  // Picked again, a day gives way to the range it was picked over.
  const range = useRef<CostPeriod>("today");
  const pick = useCallback((date: string) => {
    if (!isDay(period)) range.current = period;
    go({ period: date === period ? range.current : date === today || !isDay(date) ? "today" : date });
  }, [go, today, period]);
  const cost = useCost(period, today, reload, TURNS);
  const [body, held] = useHeldHeight();
  const [folds, setFolds] = useState<ReadonlySet<string>>(new Set());
  const models = useOpenModels();
  const [all, setAll] = useState(false);
  return <>
    <div className={TOP}>
      <div className="min-w-0">
        <RangePicker period={period} onPeriod={(next) => go({ period: next })} />
        <div className={TOTAL}>
          {cost.state === "ready" ? <Total cost={cost.value} period={period} calendar={calendar} />
            : cost.state === "loading" && <div role="status" aria-label={t("loading")} className="motion-wait"><Skeleton className="h-[52px] w-40 max-phone:h-11" /><Skeleton className="mt-3 h-3 w-64 max-w-full" /></div>}
        </div>
        <Glance cost={calendar} onDay={pick} />
      </div>
      <section aria-label={t("calendar")} className="max-w-[340px]">
        <Heatmap days={weeks} today={today} selected={isDay(period) ? period : period === "today" ? today : ""} range={ringed} onSelect={pick} /></section>
    </div>
    {cost.state === "error" ? <Failed code={cost.code} className="mx-3 mt-8 w-auto" />
      : cost.state === "loading" ? <div aria-hidden="true" className={cn(gutter, "motion-wait mt-9 min-h-60 space-y-4 overflow-hidden")} style={{ height: held || undefined }}>{[0, 1, 2, 3].map((n) => <Skeleton key={n} className="h-5 w-full" />)}</div>
      : (cost.value.totals.turns > 0 || cost.value.cloud.costUsd > 0) && <div ref={body} className="motion-fade mt-9">
        {cost.value.totals.turns > 0 && <Places cost={cost.value} period={period} open={place} onOpen={(id) => go({ place: id })} all={all} onAll={setAll} today={today} reload={reload} />}
        <More cost={cost.value} models={models} open={folds} onOpen={(key, open) => setFolds((now) => { const next = new Set(now); if (open) next.add(key); else next.delete(key); return next; })} />
      </div>}
    {!(cost.state === "ready" && cloudOnly(cost.value)) && <p className={cn(meta, gutter, "m-0 mt-8")}>{t("footnote")}</p>}
  </>;
}

function CostSkeleton() {
  const { t } = useTranslation("cost");
  // Held back a moment (motion-wait), like every other wait: a read that comes back at once shows no placeholder.
  return <div className={cn(TOP, "motion-wait")} role="status" aria-label={t("loading")}>
    <div><Skeleton className="h-8 w-44" /><Skeleton className="mt-4 h-[52px] w-40" /><Skeleton className="mt-3 h-3 w-64 max-w-full" /><Skeleton className="mt-7 h-12 w-full" /></div>
    <Skeleton className="aspect-[10/7] w-full max-w-[340px]" />
  </div>;
}

/** The height a block had when it left, for the placeholder that takes its room, so nothing under it jumps up and back. */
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

function RangePicker({ period, onPeriod }: { period: CostPeriod; onPeriod: (period: CostPeriod) => void }) {
  const { t } = useTranslation("cost");
  const pill = useId();
  return <ToggleGroup type="single" value={isDay(period) ? "" : period} onValueChange={(next) => next && onPeriod(next as CostPeriod)} aria-label={t("range.label")} className="isolate -ml-1 w-fit rounded-[9px] bg-fill p-0.5">
    {RANGES.map((value) => <ToggleGroupItem key={value} value={value} className="relative h-7 rounded-[7px]! px-2.5 text-meta font-normal text-muted-foreground focus:z-auto focus-visible:z-auto hover:bg-transparent hover:text-foreground data-[state=on]:bg-transparent data-[state=on]:text-foreground pointer-coarse:h-9 pointer-coarse:px-3">
      {period === value && <SelectionPill layoutId={pill} selected={value} radius={7} className={thumb} />}
      <span className={selectionContent}>{value === "today" ? t("range.today") : t("range.days", { count: Number(value) })}</span></ToggleGroupItem>)}
  </ToggleGroup>;
}

/** The page's one large figure, and in a line under it the day picked, how it compares and how many turns it was. */
function Total({ cost, period, calendar }: { cost: WebCost; period: CostPeriod; calendar: WebCost }) {
  const { t } = useTranslation("cost");
  const day = cost.days.length === 1 ? cost.days[0] : undefined;
  const said = cloudOnly(cost) ? [t("total.cloudOnly")] : day && !day.recorded ? [t("total.notRecorded")] : cost.totals.turns === 0 ? [t("total.nothing")]
    : [cost.totals.overcountedCostUsd > 0 ? t("total.overcounted") : comparison(period, cost, calendar), t("total.turns", { count: cost.totals.turns, turns: formatNumber(cost.totals.turns) })];
  const parts = [isDay(period) ? pickedDay(period) : undefined, ...said].filter((part) => part !== undefined);
  return <div>
    <p className="m-0 font-serif text-figure leading-none tabular-nums" data-testid="cost-total">{usd(cost.totals.costUsd)}<Est className="align-[12px]" /></p>
    <p className="m-0 mt-2.5 text-ui text-muted-foreground" data-testid="cost-said">{parts.map((part, i) => <span key={part}>{i > 0 && " · "}<span className={cn(i === 0 && parts.length > 1 && "font-medium text-foreground")}>{part}</span></span>)}</p>
  </div>;
}

/** The last 7 and 30 days, a typical day and the busiest one, whatever time is picked. */
const Glance = memo(function Glance({ cost, onDay }: { cost: WebCost; onDay: (date: string) => void }) {
  const { t } = useTranslation("cost");
  const { thisWeek, lastWeek, last30, typicalDay, busiestDay } = cost.glance;
  const figures: { label: string; value: string; note: ReactNode }[] = [
    { label: t("range.days", { count: 7 }), value: usd(thisWeek.costUsd), note: thisWeek.comparable && lastWeek.comparable && t("glance.before", { cost: usd(lastWeek.costUsd) }) },
    { label: t("range.days", { count: 30 }), value: usd(last30.costUsd), note: t("glance.perDay", { cost: usd(last30.costUsd / 30) }) },
    { label: t("glance.typical"), value: typicalDay ? usd(typicalDay.costUsd) : "—", note: typicalDay && t("glance.median") },
    { label: t("glance.busiest"), value: busiestDay ? usd(busiestDay.costUsd) : "—", note: busiestDay
      && <button type="button" className="relative cursor-pointer rounded-sm underline decoration-primary/40 underline-offset-[3px] hover:decoration-primary pointer-coarse:after:absolute pointer-coarse:after:-inset-x-2 pointer-coarse:after:-inset-y-2.5" onClick={() => onDay(busiestDay.date)}>{shortDay(busiestDay.date)}</button> },
  ];
  return <dl aria-label={t("glance.heading")} className="m-0 mt-4 grid grid-cols-4 gap-x-3 @min-[560px]/study:mt-5">{figures.map((figure) => <div key={figure.label} className="min-w-0">
    <dt className={meta}>{figure.label}</dt>
    <dd className="m-0 mt-0.5 text-title leading-[22px] font-medium tabular-nums">{figure.value}</dd>
    <dd className={cn(meta, "m-0 tabular-nums")}>{figure.note}</dd>
  </div>)}</dl>;
});

const PLACE_ICONS = { main: MessageCircle, group: Users, other: MessagesSquare, cleared: CircleDashed };
function PlaceIcon({ place }: { place: WebCostPlace }) {
  const Icon = place.kind === "project" || place.kind === "space" ? undefined : PLACE_ICONS[place.kind];
  return <span className="mr-2 flex size-5 shrink-0 items-center justify-center text-muted-foreground">
    {Icon ? <Icon aria-hidden className="size-4 shrink-0" strokeWidth={1.75} /> : <SpaceIcon icon={place.icon} />}</span>;
}

/** Every place the money went, costliest first; one opens in its row. */
function Places({ cost, period, open, onOpen, all, onAll, today, reload }: { cost: WebCost; period: CostPeriod; open: string | null; onOpen: (id: string | null) => void;
  all: boolean; onAll: (all: boolean) => void; today: string; reload: number }) {
  const { t } = useTranslation("cost");
  const places = cost.places ?? [];
  const rest = places.length > PLACES_SHOWN + 1 ? places.slice(PLACES_SHOWN) : [];
  // The address can name one of those not listed.
  const every = all || rest.some((place) => place.id === open);
  const top = Math.max(...places.map((place) => place.costUsd), 1e-9);
  return <section aria-label={t("places.heading")}>
    <h2 className={sectionHeading}>{t("places.heading")}</h2>
    <ul className="m-0 list-none p-0">{(rest.length > 0 && !every ? places.slice(0, PLACES_SHOWN) : places).map((place) => <li key={place.id}>
      <Collapsible open={open === place.id} onOpenChange={(next) => onOpen(next ? place.id : null)}>
        <CollapsibleTrigger data-press="row" data-place={place.kind} className={cn(rowHover, "group/place grid w-full grid-cols-[minmax(0,1fr)_auto_14px] items-center gap-x-3 rounded-[10px] px-3 py-2.5 text-left @min-[520px]/study:grid-cols-[minmax(0,5fr)_minmax(0,4fr)_56px_36px_14px]")}>
          <span className="flex min-w-0 items-center"><PlaceIcon place={place} />
            <span className={cn("truncate text-ui", (place.deleted || place.kind === "cleared") && "text-muted-foreground")} title={placeName(place)}>{placeName(place)}</span>{" "}
            {place.deleted && <span className="ml-2 shrink-0 text-meta text-muted-foreground">{t("places.deleted")}</span>}</span>{" "}
          <span aria-hidden="true" className="h-1.5 rounded-full @max-[519px]/study:order-last @max-[519px]/study:col-span-3 @max-[519px]/study:mt-2 @max-[519px]/study:ml-7 @max-[519px]/study:h-[3px]">
            <span className="growx block h-full rounded-full bg-(--seq-4)" style={{ width: `${Math.max(0.6, (place.costUsd / top) * 100)}%` }} /></span>
          <span className="text-right text-ui tabular-nums">{partOf(place.costUsd, cost.totals.costUsd)}</span>{" "}
          <span className="text-right text-meta tabular-nums text-muted-foreground @max-[519px]/study:hidden">{shareText(place.costUsd, cost.totals.costUsd)}</span>
          <Chevron className="group-data-[state=open]/place:rotate-90" />
        </CollapsibleTrigger>
        <CollapsibleContent className="pt-3 pr-3 pb-7 pl-10 @max-[519px]/study:pl-3"><PlaceInside place={place} period={period} today={today} reload={reload} /></CollapsibleContent>
      </Collapsible></li>)}</ul>
    {rest.length > 0 && <button type="button" aria-expanded={every} className={moreButton} onClick={() => { if (every && rest.some((place) => place.id === open)) onOpen(null); onAll(!every); }}>
      {every ? t("showFewer") : t("showMore", { count: rest.length, cost: usd(rest.reduce((sum, place) => sum + place.costUsd, 0)) })}</button>}
  </section>;
}

/** What one place spent it on: its sub-sessions, its scheduled jobs and its costliest turns. */
function PlaceInside({ place, period, today, reload }: { place: WebCostPlace; period: CostPeriod; today: string; reload: number }) {
  const { t } = useTranslation("cost");
  const resource = useCost(period, today, reload, PLACE_TURNS, place.id);
  if (resource.state === "error") return <Failed code={resource.code} />;
  if (resource.state === "loading") return <div role="status" aria-label={t("loading")} className="motion-wait min-h-40 space-y-4">{[0, 1, 2].map((n) => <Skeleton key={n} className="h-5 w-full" />)}</div>;
  const cost = resource.value;
  const tasks = taskLines(cost), crons = cronLines(cost), turns = turnLines(cost);
  const lists = [tasks.length || crons.length, turns.length].filter(Boolean).length;
  const budget = place.budget && t("places.budget", { today: usd(place.budget.todayUsd, true), limit: usd(place.budget.dailyUsd, true) });
  return <div className="space-y-5">
    <MadeOf split={cost.totals.byCategory} />
    {lists > 0 && <div className={cn("grid grid-cols-1 gap-x-10 gap-y-5", lists > 1 && "@min-[640px]/study:grid-cols-2")}>
      {(tasks.length > 0 || crons.length > 0) && <div className="min-w-0 space-y-5"><Lines heading={t("tasks")} rows={tasks} /><Lines heading={t("scheduled")} rows={crons} /></div>}
      <Lines heading={t("turns")} rows={turns} />
    </div>}
    <p className="m-0 text-ui text-muted-foreground">{[modelLine(cost, 3), budget].filter(Boolean).join(" · ")}</p>
  </div>;
}

/** What is asked for less often, each folded to a line. */
function More({ cost, models, open, onOpen }: { cost: WebCost; models: OpenModels; open: ReadonlySet<string>; onOpen: (key: string, open: boolean) => void }) {
  const { t } = useTranslation("cost");
  const crons = cronLines(cost), turns = turnLines(cost);
  const fold = (key: string) => ({ open: open.has(key), onOpen: (next: boolean) => onOpen(key, next) });
  return <section aria-label={t("more")} className="mt-9 first:mt-0">
    <h2 className={sectionHeading}>{t("more")}</h2>
    {cost.totals.turns > 0 && <><Fold title={t("trend")} {...fold("trend")}><div className={cn(gutter, "pt-2")}><Trend cost={cost} /><div className="mt-4"><MadeOf split={cost.totals.byCategory} /></div></div></Fold>
    <Fold title={t("models")} summary={modelLine(cost, 1)} {...fold("models")}><ModelList cost={cost} open={models} /></Fold></>}
    {crons.length > 0 && <Fold title={t("scheduled")} summary={usd(crons.reduce((sum, cron) => sum + cron.value, 0))} {...fold("scheduled")}><Lines heading={t("scheduled")} bare rows={crons} /></Fold>}
    {turns.length > 0 && <Fold title={t("turns")} summary={usd(turns[0]?.value ?? 0)} {...fold("turns")}><Lines heading={t("turns")} bare rows={turns} /></Fold>}
    {cost.cloud.costUsd > 0 && <Fold title={t("cloud")} summary={t("cloudBilled", { cost: usd(cost.cloud.costUsd) })} {...fold("cloud")}>
      <Lines heading={t("cloud")} bare rows={cost.cloud.list.map((task) => ({ key: task.id, name: task.title ?? t("unnamed", { count: 1 }), value: task.costUsd }))} /></Fold>}
  </section>;
}
