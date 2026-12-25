/* Chart pieces of the Study's Cost page: plain CSS, no chart library. Colours come from `.viz` in styles.css. */
import { memo, useMemo, useState, type ReactNode } from "react";
import type { WebCostDay } from "../../src/web/protocol.js";
import { cn } from "@/lib/utils";
import { bin, calendarWeeks, longDay, monthOf, niceMax, shortDay, usd, weekdayName } from "./cost.js";
import { i18n, useTranslation } from "./i18n/index.js";
import { meta, SectionHeading } from "./study-ui.js";

const sum = (values: readonly number[]) => values.reduce((a, b) => a + b, 0);

/** A section of the page, on the paper itself: its heading, what `aside` says of it beside that, an `action` at the far end, then its rows. */
export function Section({ title, aside, action, children, className, label }: { title: string; aside?: ReactNode; action?: ReactNode; children: ReactNode; className?: string; label?: string }) {
  return <section aria-label={label ?? title} className={cn("min-w-0", className)}>
    <SectionHeading className={action ? "items-center" : undefined} note={<>{aside && <span className="min-w-0 truncate">{aside}</span>}{action && <span className="ml-auto shrink-0">{action}</span>}</>}>{title}</SectionHeading>
    {children}
  </section>;
}

/** A heading inside the picked day, one level under the day's own: the look of the kit's `SectionHeading`, as an h3. */
export function SubHeading({ note, className, children }: { note?: ReactNode; className?: string; children: ReactNode }) {
  return <div className={cn("mb-0.5 flex min-w-0 items-baseline gap-2 px-3 text-[12px] leading-[18px] text-muted-foreground", className)}>
    <h3 className="m-0 min-w-0 truncate text-[12px] leading-[18px] font-medium">{children}</h3>{note}
  </div>;
}

/** "Show more" under a list: a line of quiet text, in the rows' gutter. */
export const moreButton = "mx-3 mt-1 cursor-pointer rounded-md text-[12px] leading-[18px] text-muted-foreground underline-offset-2 transition-colors hover:text-foreground hover:underline pointer-coarse:min-h-9";

/** "EST.": every dollar figure on the page is an estimate at API list prices, never a bill. */
export function Est({ className }: { className?: string }) {
  const { t } = useTranslation("cost");
  return <span title={t("est.title")}
    className={cn("ml-1.5 rounded-[5px] bg-foreground/[0.07] px-1 py-px align-middle font-sans text-[10px] leading-[15px] font-medium tracking-[0.04em] text-muted-foreground uppercase", className)}>{t("est.label")}</span>;
}

export function Legend({ items, className }: { items: { label: string; color: string; hint?: string }[]; className?: string }) {
  return <ul className={cn("m-0 flex list-none flex-wrap gap-x-3.5 gap-y-0.5 p-0 text-[12px] leading-[18px] text-muted-foreground", className)}>{items.map((item) =>
    <li key={item.label} title={item.hint} className="flex items-center gap-1.5"><span className="size-2 rounded-[2px]" style={{ background: item.color }} />{item.label}</li>)}</ul>;
}

export function Stat({ label, value, note }: { label: ReactNode; value: ReactNode; note?: ReactNode }) {
  return <div className="min-w-0"><p className={cn(meta, "m-0")}>{label}</p>
    <p className="m-0 mt-0.5 text-[20px] leading-tight font-semibold tracking-[-0.01em] tabular-nums">{value}</p>
    {note && <p className="m-0 mt-0.5 text-[12px] text-muted-foreground">{note}</p>}</div>;
}

export interface Column { key: string; label: string; title: string; parts: number[] }
const firstPart = (parts: number[]) => parts.findIndex((p) => p > 0);
const lastPart = (parts: number[]) => { let last = 0; parts.forEach((p, i) => { if (p > 0) last = i; }); return last; };
/**
 * Stacked columns: one baseline, 2px surface gaps between segments, a rounded
 * top, hairline grid, and a tooltip on hover and keyboard focus listing every series.
 */
export function Columns({ columns, colors, names, height = 150, format = usd, labelEvery }: { columns: Column[]; colors: string[]; names: string[]; height?: number;
  format?: (v: number) => string; labelEvery?: (index: number) => boolean }) {
  const { t } = useTranslation("cost");
  const [hover, setHover] = useState<number | null>(null);
  const { stacks, scale, lines } = useMemo(() => {
    const stacks = columns.map((column) => ({ column, total: sum(column.parts), bottom: firstPart(column.parts), top: lastPart(column.parts) }));
    const scale = niceMax(Math.max(0, ...stacks.map((stack) => stack.total)));
    return { stacks, scale, lines: [0, scale / 2, scale] };
  }, [columns]);
  const shown = hover != null ? stacks[hover] : undefined;
  const active = shown?.column;
  const activeTotal = shown?.total ?? 0;
  return <div className="relative" role="group" aria-label={t("byHourLabel")}>
    <div className="relative ml-9" style={{ height }}>
      {lines.map((value) => <div key={value} className="absolute right-0 -left-9 flex items-center" style={{ bottom: `${(value / scale) * 100}%`, transform: "translateY(50%)" }}>
        <span className="w-8 pr-1.5 text-right text-[10.5px] tabular-nums text-muted-foreground">{format(value)}</span>
        <span className="h-px flex-1" style={{ background: value === 0 ? "var(--axis)" : "var(--grid)" }} /></div>)}
      <div className="absolute inset-0 flex items-end gap-[2px]" onPointerLeave={() => setHover(null)}>
        {stacks.map(({ column, total, bottom, top }, index) => {
          return <div key={column.key} data-col tabIndex={0} role="img" aria-label={`${column.title}: ${format(total)}`}
            onPointerEnter={() => setHover(index)} onFocus={() => setHover(index)} onBlur={() => setHover(null)}
            className="relative flex h-full min-w-0 flex-1 flex-col-reverse items-center rounded-sm outline-offset-1">
            {hover === index && <span className="absolute inset-x-[-1px] inset-y-0 rounded-sm bg-foreground/[0.05]" />}
            {/* The column grows as one piece from the axis: grown part by part, the upper parts floated free. */}
            <span data-slot="column-stack" className="vgrow relative flex h-full w-full flex-col-reverse items-center" style={{ animationDelay: `${index * 8}ms` }}>
            {column.parts.map((part, i) => {
              if (part <= 0) return null;
              const gap = i > bottom ? 2 : 0;
              return <span key={i} className={cn("bar relative w-full max-w-[24px] shrink-0", i === top && "rounded-t-[4px]")}
                style={{ height: `calc(${(part / scale) * 100}% - ${gap}px)`, marginBottom: gap, minHeight: 1, background: colors[i] }} />;
            })}</span>
          </div>;
        })}
      </div>
      {/* It floats over the chart: a shadow, no edge. */}
      {active && hover != null && <div role="tooltip" className="pointer-events-none absolute z-10 max-w-[calc(100%-0.5rem)] min-w-[150px] rounded-[10px] bg-popover px-3 py-2 shadow-(--shadow-float) motion-fade"
        style={{ bottom: `min(${(activeTotal / scale) * 100}% + 8px, 100% - 60px)`, ...(hover / columns.length > 0.5 ? { right: `min(${(1 - hover / columns.length) * 100}%, calc(100% - 150px))` } : { left: `min(${((hover + 1) / columns.length) * 100}%, calc(100% - 150px))` }) }}>
        <p className="m-0 text-[12px] text-muted-foreground">{active.title}</p>
        <p className="m-0 text-[15px] font-semibold tabular-nums">{format(activeTotal)}</p>
        {names.length > 1 && <ul className="m-0 mt-1 list-none space-y-0.5 p-0">{names.map((name, i) => <li key={name} className="flex items-center gap-2 text-[12px]">
          <span className="h-[2px] w-3 rounded-full" style={{ background: colors[i] }} /><span className="tabular-nums">{format(active.parts[i] ?? 0)}</span><span className="text-muted-foreground">{name}</span></li>)}</ul>}
      </div>}
    </div>
    <div className="mt-1.5 ml-9 flex gap-[2px]" aria-hidden="true">{columns.map((column, index) => <span key={column.key} className="relative h-4 min-w-0 flex-1">
      {(labelEvery ? labelEvery(index) : true) && <span className="absolute left-1/2 -translate-x-1/2 text-[10.5px] whitespace-nowrap tabular-nums text-muted-foreground">{column.label}</span>}</span>)}</div>
  </div>;
}

/** The thin bar under a row: its share of the list's largest. */
export function Bar({ value, top, color, delay }: { value: number; top: number; color: string; delay?: number }) {
  return <span className="col-span-2 mt-1.5 block h-[3px] rounded-full bg-foreground/[0.08]"><span className="growx block h-full rounded-full"
    style={{ width: `${value > 0 ? Math.max(0.6, (value / top) * 100) : 0}%`, background: color, animationDelay: delay ? `${delay}ms` : undefined }} /></span>;
}

/**
 * Ranked rows, largest first: a name, the figure at the far end, a thin bar under them.
 * `note` is a word or two after the name (a share); `detail` is a line of its own, never cut with a long name.
 */
export function Ranked({ rows, color = "var(--series-1)", format = usd, label }: { rows: { name: string; value: number; note?: string; detail?: string; swatch?: string; hint?: string }[]; color?: string; format?: (v: number) => string; label?: string }) {
  const top = Math.max(...rows.map((r) => r.value), 1e-9);
  // Name, note and detail come before the figure in the document, as they read; the grid puts the figure at the end of the first line.
  return <ul aria-label={label} className="m-0 list-none p-0">{rows.map((row, index) => <li key={row.name} title={row.hint ?? `${row.name}: ${format(row.value)}`}
    className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-3 px-3 py-[7px]">
    <span className="col-start-1 row-start-1 flex min-w-0 items-baseline gap-2 text-[13px] leading-5"><span className="truncate">{row.name}</span>{row.note && <span className="shrink-0 text-[12px] text-muted-foreground tabular-nums">{row.note}</span>}</span>
    {row.detail && <span className={cn(meta, "col-start-1 row-start-2 tabular-nums")}>{row.detail}</span>}
    <span className="col-start-2 row-start-1 text-[13px] leading-5 tabular-nums">{format(row.value)}</span>
    <Bar value={row.value} top={top} color={row.swatch ?? color} delay={index * 30} />
  </li>)}</ul>;
}

/** Every other weekday is labelled: Mon, Wed, Fri, Sun. */
const WEEKDAY_LABELED = [true, false, true, false, true, false, true];
const OVERCOUNTED = "border border-dashed border-muted-foreground/50";
/** A day that cost nothing is the paper's own colour: a faint edge keeps it a day to pick. */
const NOTHING = "inset-shadow-[0_0_0_1px_var(--axis)]";
function dayTitle(day: WebCostDay): string {
  if (!day.recorded) return i18n.t("cost:heatmap.nothing", { day: shortDay(day.date) });
  return day.overcounted ? i18n.t("cost:heatmap.overcountedTitle", { day: shortDay(day.date), cost: usd(day.costUsd) }) : i18n.t("cost:heatmap.title", { day: shortDay(day.date), cost: usd(day.costUsd) });
}

/**
 * Ten weeks, Monday to Sunday, ending with `today`'s week. A day before the
 * ledger started is a faint, unpickable cell; an over-counted one a dashed box.
 */
export const Heatmap = memo(function Heatmap({ days, today, selected, onSelect }: { days: readonly WebCostDay[]; today: string; selected: string; onSelect: (date: string) => void }) {
  const { t, i18n: language } = useTranslation("cost");
  const { weeks, hasOvercounted } = useMemo(
    () => ({ weeks: calendarWeeks(days, today), hasOvercounted: days.some((d) => d.overcounted) }),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- language.language triggers re-wording of titles on locale switch
    [days, today, language.language],
  );
  return <div>
    <div className="flex gap-[3px]">
      <div className="mr-1 flex flex-col gap-[3px] pt-[18px]" aria-hidden="true">{WEEKDAY_LABELED.map((labeled, i) => <span key={i} className="flex flex-1 items-center text-[10px] text-muted-foreground">{labeled ? weekdayName(i) : ""}</span>)}</div>
      {weeks.map((week, index) => {
        const first = week.find(Boolean);
        const startsMonth = first && (Number(first.date.slice(8)) <= 7 || index === 0);
        return <div key={index} className="flex min-w-0 flex-1 flex-col gap-[3px]">
          <span className="h-[15px] text-[10px] whitespace-nowrap text-muted-foreground" aria-hidden="true">{startsMonth ? monthOf(first.date) : ""}</span>
          {week.map((day, weekday) => !day ? <span key={weekday} className="aspect-square w-full" />
            : !day.recorded ? <span key={weekday} title={dayTitle(day)} data-day={day.date} className="aspect-square w-full rounded-[4px] bg-foreground/[0.035]" />
            : <button key={weekday} type="button" data-day={day.date} onClick={() => onSelect(day.date)} aria-pressed={selected === day.date}
              title={dayTitle(day)} aria-label={day.overcounted ? t("heatmap.overcountedLabel", { day: longDay(day.date), cost: usd(day.costUsd) }) : t("heatmap.title", { day: longDay(day.date), cost: usd(day.costUsd) })}
              className={cn("relative aspect-square w-full cursor-pointer rounded-[4px] [scale:var(--grow)] transition-[--grow] outline-offset-2 hover:z-10 hover:[--grow:1.1]", selected === day.date && "z-10 ring-2 ring-foreground ring-offset-2 ring-offset-background",
                day.overcounted ? OVERCOUNTED : bin(day.costUsd) === 0 && NOTHING)}
              style={{ background: day.overcounted ? "transparent" : `var(--seq-${bin(day.costUsd)})` }} />)}
        </div>;
      })}
    </div>
    <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-1.5 text-[10.5px] leading-4 text-muted-foreground">
      <span className="flex items-center gap-1.5" aria-hidden="true">{usd(0)}{[0, 1, 2, 3, 4, 5].map((step) => <span key={step} className={cn("size-2.5 rounded-[3px]", step === 0 && NOTHING)} style={{ background: `var(--seq-${step})` }} />)}{t("heatmap.top", { cost: usd(200) })}</span>
      {hasOvercounted && <p className="m-0 flex items-center gap-1.5"><span className={cn("size-2.5 shrink-0 rounded-[3px]", OVERCOUNTED)} />{t("heatmap.overcounted")}</p>}
    </div>
  </div>;
});
