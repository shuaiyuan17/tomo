/* Small parts of the Study's Cost page (cost-page.tsx): a list of plain lines, what a total is made of, a chart, a line that folds. */
import { useState, type ReactNode } from "react";
import { ChevronRight } from "lucide-react";
import type { WebCost, WebCostSplit } from "../../src/web/protocol.js";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { cn } from "@/lib/utils";
import { CATEGORIES, hourLabel, longDay, partOf, shortDay, usd, weekday, weekdayName } from "./cost.js";
import { Columns, moreButton } from "./cost-charts.js";
import { rowHover } from "./study-ui.js";
import { useTranslation } from "./i18n/index.js";

export const Chevron = ({ className }: { className?: string }) =>
  <ChevronRight aria-hidden="true" className={cn("size-3.5 shrink-0 text-muted-foreground transition-transform duration-(--motion-enter)", className)} />;

export interface Line { key: string; name: string; detail?: string | undefined; value: number }

/** Lines shown before "Show more"; never a "Show 1 more", whose line fits where the button would be. */
const LINES_SHOWN = 5;

/** Plain lines, each a name and its cost, under a heading; five, then the rest on request. `bare`: all of them, under what already names the list. */
export function Lines({ heading, rows, bare }: { heading: string; rows: readonly Line[]; bare?: boolean }) {
  const { t } = useTranslation("cost");
  const [all, setAll] = useState(false);
  if (!rows.length) return null;
  const foldable = !bare && rows.length > LINES_SHOWN + 1;
  const rest = rows.slice(LINES_SHOWN);
  const inset = bare && "px-3";
  return <div className="min-w-0">
    {!bare && <h3 className="m-0 mb-0.5 text-meta font-medium text-muted-foreground">{heading}</h3>}
    <ul aria-label={heading} className="m-0 list-none p-0">{(foldable && !all ? rows.slice(0, LINES_SHOWN) : rows).map((row) => <li key={row.key} className={cn("flex items-baseline gap-3 py-[5px]", inset)}>
      <span className="min-w-0 flex-1 truncate text-ui" title={row.name}>{row.name}</span>{" "}
      {row.detail && <span className="shrink-0 text-meta tabular-nums text-muted-foreground">{row.detail}</span>}{" "}
      <span className="min-w-12 shrink-0 text-right text-ui tabular-nums">{usd(row.value)}</span></li>)}</ul>
    {foldable && <button type="button" aria-expanded={all} className={cn(moreButton, "mx-0")} onClick={() => setAll(!all)}>
      {all ? t("showFewer") : t("showMore", { count: rest.length, cost: usd(rest.reduce((sum, row) => sum + row.value, 0)) })}</button>}
  </div>;
}

/** What a total is made of, by what started the turns: one bar, and its key with the figures. */
export function MadeOf({ split }: { split: WebCostSplit }) {
  const { t } = useTranslation("cost");
  const parts = CATEGORIES.filter((c) => split[c.key] > 0);
  const whole = parts.reduce((sum, c) => sum + split[c.key], 0);
  return <div>
    <div aria-hidden="true" className="flex h-1.5 gap-[2px] overflow-hidden rounded-full">{parts.map((c) => <span key={c.key} className="min-w-[3px]" style={{ flexGrow: (split[c.key] / whole) * 100, flexBasis: 0, background: c.color }} />)}</div>
    <ul aria-label={t("byWho")} className="m-0 mt-2 flex list-none flex-wrap gap-x-4 gap-y-1 p-0 text-meta">{parts.map((c) => <li key={c.key} title={c.hint} className="flex items-center gap-1.5">
      <span aria-hidden="true" className="size-2 rounded-[2px]" style={{ background: c.color }} /><span className="text-muted-foreground">{c.label}</span>{" "}<span className="tabular-nums">{partOf(split[c.key], whole)}</span></li>)}</ul>
  </div>;
}

/** Cost by hour for one day, by day for more, stacked by what started the turns. */
export function Trend({ cost }: { cost: WebCost }) {
  const { t } = useTranslation("cost");
  const oneDay = cost.days.length === 1, month = cost.days.length > 10;
  const columns = oneDay ? cost.hours.map((h) => ({ key: String(h.hour), label: String(h.hour), title: `${hourLabel(h.hour)}–${hourLabel(h.hour + 1)}`, parts: CATEGORIES.map((c) => h.byCategory[c.key]) }))
    : cost.days.map((d) => ({ key: d.date, label: month ? shortDay(d.date) : weekdayName(weekday(d.date)), title: longDay(d.date), parts: CATEGORIES.map((c) => d.byCategory[c.key]) }));
  // Dates once a week, and none at either end, where half of one would be cut off.
  return <Columns columns={columns} height={120} label={oneDay ? t("byHour") : t("byDay")} colors={CATEGORIES.map((c) => c.color)} names={CATEGORIES.map((c) => c.label)}
    labelEvery={(i) => (oneDay ? i % 3 === 0 : !month || i % 7 === 4)} />;
}

/** A line that opens to more: its name, and while closed what it comes to. */
export function Fold({ title, summary, open, onOpen, children }: { title: string; summary?: string; open: boolean; onOpen: (open: boolean) => void; children: ReactNode }) {
  return <Collapsible open={open} onOpenChange={onOpen}>
    <CollapsibleTrigger data-press="row" className={cn(rowHover, "group/fold flex w-full items-center gap-2 rounded-[10px] px-3 py-2 text-left pointer-coarse:py-3")}>
      <span className="shrink-0 text-ui">{title}</span>{" "}
      <span className="min-w-0 flex-1 truncate text-right text-meta tabular-nums text-muted-foreground">{summary}</span>
      <Chevron className="group-data-[state=open]/fold:rotate-90" />
    </CollapsibleTrigger>
    <CollapsibleContent className="pt-1 pb-4">{children}</CollapsibleContent>
  </Collapsible>;
}
