/* Chart pieces of the Study's Cost page: plain CSS, no chart library. Colours come from `.viz` in styles.css. */
import { memo, useMemo, useState } from "react";
import type { WebCostDay } from "../../src/web/protocol.js";
import { cn } from "@/lib/utils";
import { bin, calendarWeeks, longDay, monthLabels, niceMax, shortDay, usd, weekdayName } from "./cost.js";
import { i18n, useTranslation } from "./i18n/index.js";

const sum = (values: readonly number[]) => values.reduce((a, b) => a + b, 0);

/** "Show more" under a list: a line of quiet text, in the rows' gutter. */
export const moreButton = "mx-3 mt-1 cursor-pointer rounded-md text-meta text-muted-foreground underline-offset-2 transition-colors hover:text-foreground hover:underline pointer-coarse:min-h-9";

/** "EST.": every dollar figure on the page is an estimate at API list prices, never a bill. */
export function Est({ className }: { className?: string }) {
  const { t } = useTranslation("cost");
  return <span title={t("est.title")}
    className={cn("ml-1.5 rounded-[5px] bg-fill px-1 py-px align-middle font-sans text-micro font-medium text-muted-foreground uppercase", className)}>{t("est.label")}</span>;
}

export interface Column { key: string; label: string; title: string; parts: number[] }
const firstPart = (parts: number[]) => parts.findIndex((p) => p > 0);
const lastPart = (parts: number[]) => { let last = 0; parts.forEach((p, i) => { if (p > 0) last = i; }); return last; };
/**
 * Stacked columns: one baseline, 2px surface gaps between segments, a rounded
 * top, hairline grid, and a tooltip on hover and keyboard focus listing every series.
 */
export function Columns({ columns, colors, names, height = 150, format = usd, labelEvery, label }: { columns: Column[]; colors: string[]; names: string[]; height?: number;
  format?: (v: number) => string; labelEvery?: (index: number) => boolean; label: string }) {
  const [hover, setHover] = useState<number | null>(null);
  const { stacks, scale, lines } = useMemo(() => {
    const stacks = columns.map((column) => ({ column, total: sum(column.parts), bottom: firstPart(column.parts), top: lastPart(column.parts) }));
    const scale = niceMax(Math.max(0, ...stacks.map((stack) => stack.total)));
    return { stacks, scale, lines: [0, scale / 2, scale] };
  }, [columns]);
  const shown = hover != null ? stacks[hover] : undefined;
  const active = shown?.column;
  const activeTotal = shown?.total ?? 0;
  return <div className="relative" role="group" aria-label={label}>
    <div className="relative ml-9" style={{ height }}>
      {lines.map((value) => <div key={value} className="absolute right-0 -left-9 flex items-center" style={{ bottom: `${(value / scale) * 100}%`, transform: "translateY(50%)" }}>
        <span className="w-8 pr-1.5 text-right text-micro tabular-nums text-muted-foreground">{format(value)}</span>
        <span className="h-px flex-1" style={{ background: value === 0 ? "var(--axis)" : "var(--grid)" }} /></div>)}
      <div className="absolute inset-0 flex items-end gap-[2px]" onPointerLeave={() => setHover(null)}>
        {stacks.map(({ column, total, bottom, top }, index) => {
          return <div key={column.key} data-col tabIndex={0} role="img" aria-label={`${column.title}: ${format(total)}`}
            onPointerEnter={() => setHover(index)} onFocus={() => setHover(index)} onBlur={() => setHover(null)}
            className="relative flex h-full min-w-0 flex-1 flex-col-reverse items-center rounded-sm outline-offset-1">
            {hover === index && <span className="absolute inset-x-[-1px] inset-y-0 rounded-sm bg-fill" />}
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
        <p className="m-0 text-meta text-muted-foreground">{active.title}</p>
        <p className="m-0 text-prose font-semibold tabular-nums">{format(activeTotal)}</p>
        {names.length > 1 && <ul className="m-0 mt-1 list-none space-y-0.5 p-0">{names.map((name, i) => <li key={name} className="flex items-center gap-2 text-meta">
          <span className="h-[2px] w-3 rounded-full" style={{ background: colors[i] }} /><span className="tabular-nums">{format(active.parts[i] ?? 0)}</span><span className="text-muted-foreground">{name}</span></li>)}</ul>}
      </div>}
    </div>
    <div className="mt-1.5 ml-9 flex gap-[2px]" aria-hidden="true">{columns.map((column, index) => <span key={column.key} className="relative h-4 min-w-0 flex-1">
      {(labelEvery ? labelEvery(index) : true) && <span className="absolute left-1/2 -translate-x-1/2 text-micro whitespace-nowrap tabular-nums text-muted-foreground">{column.label}</span>}</span>)}</div>
  </div>;
}

/** The thin bar under a row: its share of the list's largest. */
export function Bar({ value, top, color, delay }: { value: number; top: number; color: string; delay?: number }) {
  return <span className="col-span-2 mt-1.5 block h-[3px] rounded-full bg-track"><span className="growx block h-full rounded-full"
    style={{ width: `${value > 0 ? Math.max(0.6, (value / top) * 100) : 0}%`, background: color, animationDelay: delay ? `${delay}ms` : undefined }} /></span>;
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
export const Heatmap = memo(function Heatmap({ days, today, selected, range, onSelect }: { days: readonly WebCostDay[]; today: string; selected: string;
  /** First and last day of a longer range the page shows: its days are ringed, more thinly than a picked one. */ range?: readonly [string, string] | undefined; onSelect: (date: string) => void }) {
  const { t, i18n: language } = useTranslation("cost");
  const { weeks, months, hasOvercounted } = useMemo(
    () => { const weeks = calendarWeeks(days, today); return { weeks, months: monthLabels(weeks), hasOvercounted: days.some((d) => d.overcounted) }; },
    // eslint-disable-next-line react-hooks/exhaustive-deps -- language.language triggers re-wording of titles on locale switch
    [days, today, language.language],
  );
  return <div>
    <div className="flex gap-[3px]">
      <div className="mr-1 flex flex-col gap-[3px] pt-[18px]" aria-hidden="true">{WEEKDAY_LABELED.map((labeled, i) => <span key={i} className="flex flex-1 items-center text-micro text-muted-foreground">{labeled ? weekdayName(i) : ""}</span>)}</div>
      {weeks.map((week, index) => {
        return <div key={index} className="flex min-w-0 flex-1 flex-col gap-[3px]">
          <span className="h-4 text-micro whitespace-nowrap text-muted-foreground" aria-hidden="true">{months[index]}</span>
          {week.map((day, weekday) => !day ? <span key={weekday} className="aspect-square w-full" />
            : !day.recorded ? <span key={weekday} title={dayTitle(day)} data-day={day.date} className="aspect-square w-full rounded-[4px] bg-well" />
            : <button key={weekday} type="button" data-day={day.date} onClick={() => onSelect(day.date)} aria-pressed={selected === day.date}
              title={dayTitle(day)} aria-label={day.overcounted ? t("heatmap.overcountedLabel", { day: longDay(day.date), cost: usd(day.costUsd) }) : t("heatmap.title", { day: longDay(day.date), cost: usd(day.costUsd) })}
              className={cn("relative aspect-square w-full cursor-pointer rounded-[4px] [scale:var(--grow)] transition-[--grow] outline-offset-2 hover:z-10 hover:[--grow:1.1]", selected === day.date ? "z-10 ring-2 ring-foreground ring-offset-2 ring-offset-background"
                : range && day.date >= range[0] && day.date <= range[1] && "ring-1 ring-foreground/70 ring-offset-1 ring-offset-background",
                day.overcounted ? OVERCOUNTED : bin(day.costUsd) === 0 && NOTHING)}
              style={{ background: day.overcounted ? "transparent" : `var(--seq-${bin(day.costUsd)})` }} />)}
        </div>;
      })}
    </div>
    <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-1.5 text-micro text-muted-foreground">
      <span className="flex items-center gap-1.5" aria-hidden="true">{usd(0)}{[0, 1, 2, 3, 4, 5].map((step) => <span key={step} className={cn("size-2.5 rounded-[3px]", step === 0 && NOTHING)} style={{ background: `var(--seq-${step})` }} />)}{t("heatmap.top", { cost: usd(200) })}</span>
      {hasOvercounted && <p className="m-0 flex items-center gap-1.5"><span className={cn("size-2.5 shrink-0 rounded-[3px]", OVERCOUNTED)} />{t("heatmap.overcounted")}</p>}
    </div>
  </div>;
});
