/* The Study's Context tab: how full the window is, what fills it, and what has been rolled up (see docs/web-ui.md). */
import { useState, type ReactNode } from "react";
import type { WebContext } from "../../src/web/protocol.js";
import { Dialog } from "@/components/ui/dialog";
import { Tip } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { compactionFreed, composeWindow, fillLabel, fillPercent, fillTone, formatPercent, rollupCounts, rollupTitle,
  type FillTone, type WindowComposition, type WindowSegment } from "./context-view.js";
import { gutter, meta, row, rowHover, SectionHeading } from "./study-ui.js";
import { Text } from "./markdown.js";
import { formatTokens, formatWhen } from "./study-data.js";
import { i18n, Trans, useTranslation } from "./i18n/index.js";
import { formatNumber } from "./i18n/format.js";

// i18n-dynamic: context:segment.*
// i18n-dynamic: context:level.*

/**
 * The meter is one hue, chosen by how full the window is; the conversation is
 * that hue solid and the always-loaded part a tint of it, so the fill level
 * reads from the colour and the make-up from the tint. Never colour alone:
 * the state is also written beside the number, and every piece is in the legend.
 */
const SOLID: Record<FillTone, string> = { calm: "bg-primary", warn: "bg-warn", critical: "bg-destructive" };
const TINT: Record<FillTone, string> = { calm: "bg-primary/45", warn: "bg-warn/45", critical: "bg-destructive/45" };
const WORDS: Record<FillTone, string> = { calm: "text-primary", warn: "text-warn", critical: "text-destructive" };
const HATCH = "bg-[repeating-linear-gradient(135deg,var(--muted-foreground)_0_1.5px,transparent_1.5px_5px)] opacity-60";
const TRACK = "bg-foreground/[0.09]";
const SEGMENT_NAMES = { conversation: "segment.conversation", fixed: "segment.fixed", used: "segment.used", reserved: "segment.reserved" } as const satisfies Record<WindowSegment["kind"], string>;
const segmentClass = (kind: WindowSegment["kind"], tone: FillTone) => kind === "reserved" ? HATCH : kind === "fixed" ? TINT[tone] : SOLID[tone];
/** What a section says when it has nothing to list. */
const quiet = cn(gutter, "m-0 text-[13px] leading-5 text-muted-foreground");

/** The window as one bar: used pieces from the left with 2px gaps, the rest free. */
export function WindowMeter({ used, max, segments, tone }: { used: number; max: number; segments: WindowSegment[]; tone: FillTone }) {
  const { t } = useTranslation(["context", "common"]);
  return <div role="meter" aria-label={t("common:context.progress")} aria-valuemin={0} aria-valuemax={max} aria-valuenow={Math.min(used, max)}
    aria-valuetext={t("meterValue", { percent: formatPercent(fillPercent(used, max)), state: fillLabel(tone) })} data-tone={tone}
    className={cn("flex h-2 w-full gap-[2px] overflow-hidden rounded-full", TRACK)}>
    {segments.map((segment) => <Tip key={segment.kind} label={t("segmentTitle", { name: t(SEGMENT_NAMES[segment.kind]), tokens: formatNumber(segment.tokens) })}>
      <span data-segment={segment.kind}
        className={cn("h-full min-w-[3px] shrink-0 transition-[width] duration-300 first:rounded-l-full", segmentClass(segment.kind, tone))} style={{ width: `${segment.percent}%` }} />
    </Tip>)}
  </div>;
}

/** One piece of the meter's legend: its swatch, its name, how much, and its share of the window. */
function Key({ swatch, name, tokens, share }: { swatch: string; name: string; tokens: number; share?: string }) {
  return <li className="flex items-baseline gap-1.5 whitespace-nowrap">
    <span aria-hidden="true" className={cn("size-2 shrink-0 self-center rounded-[2px]", swatch)} />
    <span className="text-muted-foreground">{name}</span>
    <span className="tabular-nums">{formatTokens(tokens)}</span>
    {share && <span className="text-muted-foreground tabular-nums">{share}</span>}
  </li>;
}

/** Caption fragments on one wrapping line, separated by middle dots. */
function MetaLine({ className, children }: { className?: string; children: ReactNode[] }) {
  const parts = children.filter(Boolean);
  return <span className={cn(meta, "flex flex-wrap items-baseline gap-x-1.5", className)}>
    {parts.map((part, i) => <span key={i} className="inline-flex min-w-0 items-baseline gap-x-1.5">{i > 0 && <span aria-hidden="true">·</span>}{part}</span>)}</span>;
}

/** The page's hero: the share of the window in use, its state in words, and the window drawn as its parts. */
function Window({ value, title, parts }: { value: WebContext; title: string; parts: WindowComposition }) {
  const { t } = useTranslation(["context", "common"]);
  const recorded = value.recordedAt ? t("window.recorded", { when: formatWhen(value.recordedAt) }) : t("window.notRecorded");
  const about = <p className="m-0 truncate text-[13px] leading-5 text-muted-foreground">{title}</p>;
  if (!value.max || value.used === null) return <section className={gutter} aria-label={t("window.heading", { title })}>
    {about}
    <p className="mt-2 mb-0 text-sm text-muted-foreground">{t("window.unavailable")}</p>
    <p className={cn(meta, "mt-1 mb-0")}>{recorded}</p>
  </section>;
  const percent = fillPercent(value.used, value.max);
  const tone = fillTone(percent);
  const share = (tokens: number) => formatPercent(fillPercent(tokens, value.max!));
  const split = parts.segments.some((segment) => segment.kind === "conversation" || segment.kind === "fixed");
  return <section className={gutter} aria-label={t("window.heading", { title })}>
    {about}
    <div className="mt-2 flex flex-wrap items-end gap-x-4 gap-y-2">
      <p className="m-0 font-serif text-[56px] leading-[0.86] tracking-[-1.5px] tabular-nums max-phone:text-[48px]">{formatPercent(percent)}</p>
      <div className="min-w-0 text-[13px] leading-5">
        <p className={cn("m-0 flex items-center gap-1.5 font-medium", WORDS[tone])} data-tone={tone}>
          <span aria-hidden="true" className={cn("size-1.5 shrink-0 rounded-full", SOLID[tone])} />{fillLabel(tone)}</p>
        <p className="m-0 text-muted-foreground">
          <Trans t={t} ns="context" i18nKey="window.tokens" values={{ used: formatNumber(value.used), max: formatNumber(value.max) }}
            components={{ used: <span className="text-foreground tabular-nums" />, max: <span className="tabular-nums" /> }} /></p>
      </div>
    </div>
    <div className="mt-4"><WindowMeter used={value.used} max={value.max} segments={parts.segments} tone={tone} /></div>
    <ul className="m-0 mt-2.5 flex list-none flex-wrap gap-x-5 gap-y-1 p-0 text-[12px] leading-[18px]">
      {split ? <>
        <Key swatch={SOLID[tone]} name={t("segment.conversation")} tokens={parts.conversation} share={share(parts.conversation)} />
        <Key swatch={TINT[tone]} name={t("segment.fixed")} tokens={parts.fixed} share={share(parts.fixed)} />
      </> : <Key swatch={SOLID[tone]} name={t("segment.used")} tokens={value.used} share={share(value.used)} />}
      {parts.reserved > 0 && <Key swatch={HATCH} name={t("segment.reserved")} tokens={parts.reserved} />}
      <Key swatch="bg-foreground/[0.16]" name={t("segment.free")} tokens={parts.free} share={share(parts.free)} />
    </ul>
    <MetaLine className="mt-2.5">
      <span>{value.estimated ? t("window.estimated") : t("window.reported")}</span>
      <span>{recorded}</span>
    </MetaLine>
  </section>;
}

const LEVELS = { daily: "level.daily", weekly: "level.weekly", monthly: "level.monthly", yearly: "level.yearly", legacy: "level.legacy" } as const;
/** A rollup level's name ("daily"); one this page does not know is shown as written. */
function levelName(level: string): string {
  return level in LEVELS ? i18n.t(LEVELS[level as keyof typeof LEVELS], { ns: "context" }) : level;
}

/** A length on a scale shared by the rows of one list. */
function Bar({ share, className }: { share: number; className?: string }) {
  return <span aria-hidden="true" className={cn("block h-[3px] rounded-full", TRACK, className)}><span className="block h-full min-w-[2px] rounded-full bg-primary/70" style={{ width: `${share * 100}%` }} /></span>;
}

/** Rows of one table, ranked by size: a name, a bar scaled to the largest row, the figure and its share. */
function Rows({ rows, total, label }: { rows: Array<{ name: string; tokens: number }>; total: number; label: string }) {
  const top = Math.max(1, ...rows.map((entry) => entry.tokens));
  return <ul aria-label={label} className="m-0 list-none p-0">{rows.map((entry) =>
    <li key={entry.name} className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 px-3 py-[7px] text-[13px] leading-5 @min-[460px]/study:grid-cols-[minmax(0,5fr)_minmax(0,7fr)_6.25rem]">
      <span className="truncate">{entry.name}</span>
      <Bar share={entry.tokens / top} className="col-span-2 row-start-2 mt-1.5 @min-[460px]/study:col-span-1 @min-[460px]/study:col-start-2 @min-[460px]/study:row-start-1 @min-[460px]/study:mt-0" />
      <span className="text-right tabular-nums">{formatTokens(entry.tokens)}<span className="ml-2 inline-block w-9 text-[12px] text-muted-foreground">{formatPercent(fillPercent(entry.tokens, total))}</span></span>
    </li>)}</ul>;
}

/** What occupies the window, largest first; then what the SDK lists but has not loaded. */
function Fills({ value, parts }: { value: WebContext; parts: WindowComposition }) {
  const { t } = useTranslation(["context", "common"]);
  // A breakdown that does not measure the current reading is shown as the earlier reading it is: its own total, its own shares.
  return <section aria-label={parts.stale ? t("fills.headingStale") : t("fills.heading")}>
    <SectionHeading note={<span className="min-w-0 truncate tabular-nums">{parts.stale ? t("fills.asideStale", { tokens: formatTokens(parts.listed) }) : t("fills.aside", { tokens: formatTokens(parts.listed) })}</span>}>
      {parts.stale ? t("fills.headingStale") : t("fills.heading")}</SectionHeading>
    {parts.stale && <p className={cn(meta, gutter, "mt-0.5 mb-1")} data-stale-breakdown>{value.estimated ? t("fills.staleEstimated") : t("fills.stale")}</p>}
    <Rows rows={parts.counted} total={parts.listed} label={parts.stale ? t("fills.labelStale") : t("fills.label")} />
    {parts.deferred.length > 0 && <div className={cn(meta, gutter, "mt-2")}>
      <div className="flex flex-wrap items-baseline gap-x-4">
        <p className="m-0 font-medium">{t("deferred.heading")}</p>
        <ul aria-label={t("deferred.label")} className="m-0 flex list-none flex-wrap gap-x-4 p-0">{parts.deferred.map((entry) =>
          <li key={entry.name} className="flex items-baseline gap-1.5 whitespace-nowrap"><span>{entry.name}</span><span className="tabular-nums">{formatTokens(entry.tokens)}</span></li>)}</ul>
      </div>
      <p className="m-0">{t("deferred.note")}</p>
    </div>}
  </section>;
}

function toolList(tools: string[], limit: number): string {
  const shown = tools.slice(0, limit).map((tool) => tool.replace(/:(\d+)$/, " ×$1"));
  return (tools.length > limit ? [...shown, "…"] : shown).join(i18n.t("common:format.listSeparator"));
}

function Stretches({ value }: { value: WebContext }) {
  const sections = value.analysis ? [...value.analysis.sections].sort((a, b) => b.tokens - a.tokens).slice(0, 12) : [];
  const { t } = useTranslation(["context", "common"]);
  const top = Math.max(1, ...sections.map((section) => section.tokens));
  return <section aria-label={t("stretches.heading")} className="min-w-0">
    <SectionHeading className="flex-wrap gap-y-0" note={value.analysis && <span className="tabular-nums">{t("stretches.aside", { count: value.analysis.totalMessages, messages: formatNumber(value.analysis.totalMessages), tokens: formatTokens(value.analysis.totalTokens) })}</span>}>
      {t("stretches.heading")}</SectionHeading>
    {value.analysisStatus === "too_large" ? <p className={quiet}><Trans t={t} ns="context" i18nKey="stretches.tooLarge" components={{ cmd: <code className="font-mono" /> }} /></p>
      : !value.analysis || !sections.length ? <p className={quiet}>{t("stretches.empty")}</p>
      : <ul className="m-0 list-none p-0">{sections.map((section) => {
        const name = section.type === "conversation" ? t("segment.conversation") : section.type === "tool_ops" ? t("stretches.tools", { tools: toolList(section.toolsUsed, 4) }) : t("stretches.mixed", { tools: toolList(section.toolsUsed, 3) });
        return <li key={section.id} className="px-3 py-2">
          <div className="flex items-baseline gap-3 text-[13px] leading-5">
            <span className="min-w-0 flex-1 truncate" title={name}><span className="mr-2 text-[12px] text-muted-foreground tabular-nums">#{section.id}</span>{name}</span>
            <span className="shrink-0 tabular-nums">{formatTokens(section.tokens)}</span>
          </div>
          <Bar share={section.tokens / top} className="mt-1.5" />
          <p className={cn(meta, "mt-1.5 mb-0")}>{section.toolCallCount
            ? t("stretches.metaTools", { count: section.messageCount, calls: section.toolCallCount, when: formatWhen(Date.parse(section.earliestAt)) })
            : t("stretches.meta", { count: section.messageCount, when: formatWhen(Date.parse(section.earliestAt)) })}</p>
        </li>; })}</ul>}
  </section>;
}

type Block = WebContext["summaries"][number];

/** What a rollup block is, on one caption line: its level, how many events it summarises, when it was written. */
function BlockMeta({ block, className }: { block: Block; className?: string }) {
  const { t } = useTranslation("context");
  return <MetaLine className={className}>
    <span>{levelName(block.level)}</span>
    {block.eventsSummarized > 0 && <span className="tabular-nums"><Trans t={t} ns="context" i18nKey="rollups.events" count={block.eventsSummarized} values={{ events: formatNumber(block.eventsSummarized) }} components={{ unit: <span /> }} /></span>}
    {block.timestamp && <span>{t("rollups.rolledUp", { when: formatWhen(Date.parse(block.timestamp)) })}</span>}
  </MetaLine>;
}

/** The rollup blocks as a timeline, newest first. A row opens the block's summary to read. */
function Rollups({ value }: { value: WebContext }) {
  const { t } = useTranslation(["context", "common"]);
  const counts = rollupCounts(value.summaries);
  // The block whose dialog is open; the last one stays while the dialog fades out.
  const [open, setOpen] = useState<Block | null>(null);
  const [shown, setShown] = useState(open);
  if (open && open !== shown) setShown(open);
  const last = value.summaries.length - 1;
  return <section aria-label={t("rollups.heading")} className="min-w-0">
    <SectionHeading className="flex-wrap gap-y-0" note={value.summaries.length > 0 && <span className="tabular-nums">{counts.map((c) => t("rollups.count", { count: c.count, level: levelName(c.level) })).join(" · ")}</span>}>
      {t("rollups.heading")}</SectionHeading>
    {!value.summaries.length ? <p className={quiet}>{t("rollups.empty")}</p>
      : <ol aria-label={t("rollups.label")} className="m-0 list-none p-0">{value.summaries.map((block, i) =>
        <li key={`${block.tag}:${block.timestamp}:${i}`} className="flex min-w-0">
          <button type="button" data-press="row" data-rollup={block.tag} aria-haspopup="dialog" onClick={() => setOpen(block)}
            className={cn(row, rowHover, "relative flex min-w-0 flex-1 items-start gap-3 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring/60 focus-visible:ring-inset")}>
            {/* The timeline: a dot on each block, and a rail from one to the next that stops short of the dots. */}
            {i > 0 && <span aria-hidden="true" className="absolute top-0 left-[15.5px] h-[12px] w-px bg-foreground/[0.16]" />}
            {i < last && <span aria-hidden="true" className="absolute top-[28px] bottom-0 left-[15.5px] w-px bg-foreground/[0.16]" />}
            <span aria-hidden="true" className={cn("mt-[6px] size-2 shrink-0 rounded-full border-[1.5px] border-primary/80", block.level === "legacy" && "border-muted-foreground/60")} />
            <span className="min-w-0 flex-1">
              <span className="block truncate text-[13px] leading-5 font-medium" title={block.tag}>{rollupTitle(block.tag)}</span>
              <BlockMeta block={block} className="mt-0.5" />
            </span>
          </button>
        </li>)}</ol>}
    {value.summariesTruncated && <p className={cn(meta, gutter, "mt-1.5 mb-0")}>{t("rollups.truncated")}</p>}
    <Dialog open={open !== null} onOpenChange={(next) => { if (!next) setOpen(null); }} closeLabel={t("common:action.close")} className="sm:max-w-xl"
      title={shown && rollupTitle(shown.tag)}>
      {shown && <div data-rollup-dialog={shown.tag}>
        <BlockMeta block={shown} className="mb-3" />
        <div className="markdown text-[14px]"><Text>{shown.content}</Text></div>
        {shown.truncated && <p className={cn(meta, "mt-3 mb-0")}>{t("rollups.shortened")}</p>}
      </div>}
    </Dialog>
  </section>;
}

function Compactions({ value }: { value: WebContext }) {
  const { t } = useTranslation(["context", "common"]);
  const list = value.recentCompactions?.slice().reverse() ?? [];
  if (!list.length) return null;
  const top = Math.max(1, ...list.map((c) => c.preTokens ?? 0));
  return <section aria-label={t("compactions.heading")} className="min-w-0">
    <SectionHeading className="flex-wrap gap-y-0" note={<span className="tabular-nums">{t("compactions.seen", { count: list.length })}</span>}>{t("compactions.heading")}</SectionHeading>
    <ul className="m-0 list-none p-0">{list.map((c, i) => { const freed = compactionFreed(c.preTokens, c.postTokens);
      return <li key={i} className="grid grid-cols-[minmax(0,1fr)_auto] items-baseline gap-x-3 px-3 py-2 text-[13px] leading-5">
        <span>{formatWhen(c.timestamp)}</span>
        <span className="text-right tabular-nums">{c.preTokens !== undefined ? formatTokens(c.preTokens) : "?"} <span className="text-muted-foreground">→</span> {c.postTokens !== undefined ? formatTokens(c.postTokens) : "?"}
          {freed !== null && <span className="ml-2 text-[12px] text-muted-foreground">−{formatPercent(freed)}</span>}</span>
        {/* Before as the tinted length, after as the solid one, on one scale across the list. */}
        {c.preTokens !== undefined && <span aria-hidden="true" className={cn("relative col-span-2 mt-1.5 h-[3px] rounded-full", TRACK)}>
          <span className="absolute inset-y-0 left-0 rounded-full bg-primary/30" style={{ width: `${c.preTokens / top * 100}%` }} />
          {c.postTokens !== undefined && <span className="absolute inset-y-0 left-0 min-w-[2px] rounded-full bg-primary/80" style={{ width: `${Math.min(c.postTokens, c.preTokens) / top * 100}%` }} />}</span>}
      </li>; })}</ul>
  </section>;
}

/** The page for one loaded reading: no fetching, so it can be rendered as is. */
export function ContextView({ value, title }: { value: WebContext; title: string }) {
  const parts = composeWindow(value.breakdown, value.used ?? 0, value.max ?? 0, value.estimated);
  return <div className="space-y-[22px]">
    <Window value={value} title={title} parts={parts} />
    {parts.counted.length > 0 && <Fills value={value} parts={parts} />}
    {/* Side by side only where each column still holds a row's name and its figure. */}
    <div className="grid grid-cols-1 items-start gap-x-6 gap-y-[22px] @min-[720px]/study:grid-cols-2">
      <div className="min-w-0 space-y-[22px]">
        <Stretches value={value} />
        <Compactions value={value} />
      </div>
      <Rollups value={value} />
    </div>
  </div>;
}
