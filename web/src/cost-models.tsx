/* "By model" on the Study's Cost page: one list, for the picked day and for the last 7 or 30 days. */
import { useState } from "react";
import { ChevronRight } from "lucide-react";
import type { WebCost } from "../../src/web/protocol.js";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { cn } from "@/lib/utils";
import { CATEGORIES, modelRows, shareText, usd, type ModelRow } from "./cost.js";
import { formatCompact, formatNumber } from "./i18n/format.js";
import { useTranslation } from "./i18n/index.js";

/** Models listed before "Show more". */
const MODELS_SHOWN = 5;

export interface OpenModels { all: boolean; setAll: (all: boolean) => void; has: (key: string) => boolean; set: (key: string, open: boolean) => void }
/** Which rows are open and whether the small ones show, kept above the list: it unmounts while another day or range loads, and the same model stays open in the next one. */
export function useOpenModels(): OpenModels {
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  const [all, setAll] = useState(false);
  return { all, setAll, has: (key) => open.has(key), set: (key, next) => setOpen((now) => { const out = new Set(now); if (next) out.add(key); else out.delete(key); return out; }) };
}

/**
 * Cost and share per model, costliest first; a row opens to who started its
 * turns, the turns and the tokens. Bars are the calendar's cost hue: the four
 * series colours mean who started a turn.
 */
export function ModelList({ cost, open }: { cost: WebCost; open: OpenModels }) {
  const { t } = useTranslation("cost");
  const { all, setAll } = open;
  const { models, unsplit } = modelRows(cost);
  // Never a "Show 1 more": that row fits where the button would be.
  const foldable = models.length > MODELS_SHOWN + 1;
  const shown = foldable && !all ? models.slice(0, MODELS_SHOWN) : models;
  const rows = unsplit ? [...shown, unsplit] : shown;
  const top = Math.max(...rows.map((r) => r.costUsd), 1e-9);
  const hidden = models.slice(MODELS_SHOWN);
  return <>
    <ul aria-label={t("byModel.label")} className="m-0 list-none space-y-1 p-0">{rows.map((row) => {
      const key = row.model ?? "";
      return <li key={key}><Model row={row} total={cost.totals.costUsd} top={top} open={open.has(key)} onOpen={(next) => open.set(key, next)} /></li>;
    })}</ul>
    {foldable && <button type="button" aria-expanded={all} className="mt-3 text-[12px] text-muted-foreground underline-offset-2 hover:underline" onClick={() => setAll(!all)}>
      {all ? t("period.tasksLess") : t("byModel.more", { count: hidden.length, cost: usd(hidden.reduce((sum, m) => sum + m.costUsd, 0)) })}</button>}
  </>;
}

function Model({ row, total, top, open, onOpen }: { row: ModelRow; total: number; top: number; open: boolean; onOpen: (open: boolean) => void }) {
  const { t } = useTranslation("cost");
  const parts = CATEGORIES.filter((c) => row.byCategory[c.key] > 0);
  const figures = [{ name: t("byModel.turns"), value: formatNumber(row.turns) }, ...(row.tokens ? [
    { name: t("byModel.input"), value: formatCompact(row.tokens.input) }, { name: t("byModel.output"), value: formatCompact(row.tokens.output) },
    { name: t("byModel.cacheRead"), value: formatCompact(row.tokens.cacheRead) }, { name: t("byModel.cacheWrite"), value: formatCompact(row.tokens.cacheCreated) }] : [])];
  return <Collapsible open={open} onOpenChange={onOpen}>
    {/* The spaces between the spans are for the button's spoken name. */}
    <CollapsibleTrigger data-press="row" title={row.model ?? undefined} className="group/model -mx-2 block w-[calc(100%+1rem)] cursor-pointer rounded-md px-2 py-1.5 text-left hover:bg-foreground/[0.04]">
      <span className="mb-1 flex items-baseline justify-between gap-3">
        <span className="flex min-w-0 items-baseline"><span className={cn("truncate text-[13px] group-data-[state=open]/model:break-words group-data-[state=open]/model:whitespace-normal", row.model === null && "text-muted-foreground")}>{row.name}</span>{" "}
          <span className="ml-2 shrink-0 text-[11px] tabular-nums text-muted-foreground">{shareText(row.costUsd, total)}</span>{" "}
          <ChevronRight aria-hidden="true" className="ml-1 size-3 shrink-0 self-center text-muted-foreground transition-transform duration-[var(--motion-enter)] group-data-[state=open]/model:rotate-90" /></span>{" "}
        <span className="shrink-0 text-[13px] tabular-nums">{usd(row.costUsd)}</span></span>
      <span className="block h-1.5 rounded-full bg-foreground/[0.06]"><span className="growx block h-full rounded-full"
        style={{ width: `${row.costUsd > 0 ? Math.max(0.6, (row.costUsd / top) * 100) : 0}%`, background: row.model === null ? "var(--muted-foreground)" : "var(--seq-4)" }} /></span>
    </CollapsibleTrigger>
    <CollapsibleContent className="@container pt-1.5 pb-3">
      {parts.length > 0 && <ul aria-label={t("period.whoLabel")} className="m-0 mb-2.5 list-none space-y-1 border-b p-0 pb-2.5">{parts.map((c) => <li key={c.key} title={c.hint} className="flex items-center gap-2 text-[12px]">
        <span aria-hidden="true" className="size-2 shrink-0 rounded-[2px]" style={{ background: c.color }} /><span className="min-w-0 flex-1">{c.label}</span>{" "}
        <span className="text-[11px] tabular-nums text-muted-foreground">{shareText(row.byCategory[c.key], row.costUsd)}</span>{" "}
        <span className="min-w-14 text-right tabular-nums">{usd(row.byCategory[c.key])}</span></li>)}</ul>}
      {/* Narrow: the cache figures sit under input and output. */}
      <dl className="m-0 grid grid-cols-3 gap-x-4 gap-y-1.5 @sm:flex @sm:gap-x-6">{figures.map(({ name, value }, i) => <div key={name} className={cn(i === 3 && "col-start-2")}>
        <dt className="text-[11px] text-muted-foreground">{name}</dt><dd className="m-0 text-[12px] tabular-nums">{value}</dd></div>)}</dl>
    </CollapsibleContent>
  </Collapsible>;
}
