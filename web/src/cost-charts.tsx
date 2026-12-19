/* Chart pieces of the Study's Cost page: plain CSS, no chart library. Colours come from `.viz` in styles.css. */
import { memo, useMemo, useState, type ReactNode } from "react";
import type { WebCostDay } from "../../src/web/protocol.js";
import { cn } from "@/lib/utils";
import { bin, calendarWeeks, longDay, monthOf, niceMax, shortDay, usd, weekdayName } from "./cost.js";
import { i18n, useTranslation } from "./i18n/index.js";
import { card, meta } from "./study-ui.js";

const sum = (values: readonly number[]) => values.reduce((a, b) => a + b, 0);

export function Section({ title, aside, children, className, label }: { title: string; aside?: ReactNode; children: ReactNode; className?: string; label?: string }) {
  return <section aria-label={label ?? title} className={cn(card, "min-w-0 px-6 py-5 max-phone:px-4 max-phone:py-4", className)}>
    <div className="mb-4 flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1"><h2 className="eyebrow shrink-0 whitespace-nowrap">{title}</h2>{aside && <div className={cn(meta, "text-right")}>{aside}</div>}</div>
    {children}
  </section>;
}

/** "EST.": every dollar figure on the page is an estimate at API list prices, never a bill. */
export function Est({ className }: { className?: string }) {
  const { t } = useTranslation("cost");
  return <span title={t("est.title")}
    className={cn("ml-1.5 rounded-[5px] border px-1 py-px align-middle font-sans text-[10px] font-medium tracking-[0.04em] text-muted-foreground uppercase", className)}>{t("est.label")}</span>;
}

export function Legend({ items }: { items: { label: string; color: string; hint?: string }[] }) {
  return <ul className="m-0 flex list-none flex-wrap gap-x-4 gap-y-1 p-0">{items.map((item) =>
    <li key={item.label} title={item.hint} className="flex items-center gap-1.5 text-[12px] text-muted-foreground"><span className="size-2.5 rounded-[3px]" style={{ background: item.color }} />{item.label}</li>)}</ul>;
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
  const { totals, bottoms, tops, scale, lines } = useMemo(() => {
    const totals = columns.map((c) => sum(c.parts));
    const bottoms = columns.map((c) => firstPart(c.parts));
    const tops = columns.map((c) => lastPart(c.parts));
    const scale = niceMax(Math.max(0, ...totals));
    return { totals, bottoms, tops, scale, lines: [0, scale / 2, scale] };
  }, [columns]);
  const active = hover != null ? columns[hover] : null;
  const activeTotal = hover != null ? totals[hover] : 0;
  return <div className="relative" role="group" aria-label={t("byHourLabel")}>
    <div className="relative ml-9" style={{ height }}>
      {lines.map((value) => <div key={value} className="absolute right-0 -left-9 flex items-center" style={{ bottom: `${(value / scale) * 100}%`, transform: "translateY(50%)" }}>
        <span className="w-8 pr-1.5 text-right text-[10.5px] tabular-nums text-muted-foreground">{format(value)}</span>
        <span className="h-px flex-1" style={{ background: value === 0 ? "var(--axis)" : "var(--grid)" }} /></div>)}
      <div className="absolute inset-0 flex items-end gap-[2px]" onPointerLeave={() => setHover(null)}>
        {columns.map((column, index) => {
          const total = totals[index];
          const bottom = bottoms[index];
          const top = tops[index];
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
      {active && hover != null && <div role="tooltip" className="pointer-events-none absolute z-10 max-w-[calc(100%-0.5rem)] min-w-[150px] rounded-lg border bg-popover px-3 py-2 shadow-md motion-fade"
        style={{ bottom: `min(${(activeTotal / scale) * 100}% + 8px, 100% - 60px)`, ...(hover / columns.length > 0.5 ? { right: `min(${(1 - hover / columns.length) * 100}%, calc(100% - 150px))` } : { left: `min(${((hover + 1) / columns.length) * 100}%, calc(100% - 150px))` }) }}>
        <p className="m-0 text-[11px] text-muted-foreground">{active.title}</p>
        <p className="m-0 text-[15px] font-semibold tabular-nums">{format(activeTotal)}</p>
        {names.length > 1 && <ul className="m-0 mt-1 list-none space-y-0.5 p-0">{names.map((name, i) => <li key={name} className="flex items-center gap-2 text-[12px]">
          <span className="h-[2px] w-3 rounded-full" style={{ background: colors[i] }} /><span className="tabular-nums">{format(active.parts[i] ?? 0)}</span><span className="text-muted-foreground">{name}</span></li>)}</ul>}
      </div>}
    </div>
    <div className="mt-1.5 ml-9 flex gap-[2px]" aria-hidden="true">{columns.map((column, index) => <span key={column.key} className="relative h-4 min-w-0 flex-1">
      {(labelEvery ? labelEvery(index) : true) && <span className="absolute left-1/2 -translate-x-1/2 text-[10.5px] whitespace-nowrap tabular-nums text-muted-foreground">{column.label}</span>}</span>)}</div>
  </div>;
}

/** Ranked horizontal bars, largest first: name, bar and figure per row. */
export function Ranked({ rows, color = "var(--series-1)", format = usd, label }: { rows: { name: string; value: number; note?: string; /** A line under the bar: what must not be cut with a long name. */ detail?: string; swatch?: string; hint?: string }[]; color?: string; format?: (v: number) => string; label?: string }) {
  const top = Math.max(...rows.map((r) => r.value), 1e-9);
  return <ul aria-label={label} className="m-0 list-none space-y-3 p-0">{rows.map((row, index) => <li key={row.name} title={row.hint ?? `${row.name}: ${format(row.value)}`}>
    <div className="mb-1 flex items-baseline justify-between gap-3">
      <span className="min-w-0 truncate text-[13px]">{row.name}{row.note && <span className="ml-2 text-[11px] text-muted-foreground">{row.note}</span>}</span>
      <span className="shrink-0 text-[13px] tabular-nums">{format(row.value)}</span></div>
    <div className="h-1.5 rounded-full bg-foreground/[0.06]"><div className="growx h-full rounded-full" style={{ width: `${row.value > 0 ? Math.max(0.6, (row.value / top) * 100) : 0}%`, background: row.swatch ?? color, animationDelay: `${index * 30}ms` }} /></div>
    {row.detail && <p className="m-0 mt-1 text-[11px] text-muted-foreground tabular-nums">{row.detail}</p>}
  </li>)}</ul>;
}

/** Every other weekday is labelled: Mon, Wed, Fri, Sun. */
const WEEKDAY_LABELED = [true, false, true, false, true, false, true];
const OVERCOUNTED = "border border-dashed border-muted-foreground/50";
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
          <span className="h-[15px] text-[10px] text-muted-foreground" aria-hidden="true">{startsMonth ? monthOf(first.date) : ""}</span>
          {week.map((day, weekday) => !day ? <span key={weekday} className="aspect-square w-full" />
            : !day.recorded ? <span key={weekday} title={dayTitle(day)} data-day={day.date} className="aspect-square w-full rounded-[4px] bg-foreground/[0.035]" />
            : <button key={weekday} type="button" data-day={day.date} onClick={() => onSelect(day.date)} aria-pressed={selected === day.date}
              title={dayTitle(day)} aria-label={day.overcounted ? t("heatmap.overcountedLabel", { day: longDay(day.date), cost: usd(day.costUsd) }) : t("heatmap.title", { day: longDay(day.date), cost: usd(day.costUsd) })}
              className={cn("relative aspect-square w-full cursor-pointer rounded-[4px] transition-transform outline-offset-2 hover:z-10 hover:scale-110", selected === day.date && "z-10 ring-2 ring-foreground ring-offset-2 ring-offset-card", day.overcounted && OVERCOUNTED)}
              style={{ background: day.overcounted ? "transparent" : `var(--seq-${bin(day.costUsd)})` }} />)}
        </div>;
      })}
    </div>
    <div className="mt-4 flex flex-wrap items-center justify-between gap-x-4 gap-y-2" aria-hidden="true">
      <span className="flex items-center gap-1.5 text-[10.5px] text-muted-foreground">{usd(0)}{[0, 1, 2, 3, 4, 5].map((step) => <span key={step} className="size-3 rounded-[3px]" style={{ background: `var(--seq-${step})` }} />)}{t("heatmap.top", { cost: usd(200) })}</span>
    </div>
    {hasOvercounted && <p className="m-0 mt-2 flex items-center gap-1.5 text-[10.5px] text-muted-foreground"><span className={cn("size-3 shrink-0 rounded-[3px]", OVERCOUNTED)} />{t("heatmap.overcounted")}</p>}
  </div>;
});
