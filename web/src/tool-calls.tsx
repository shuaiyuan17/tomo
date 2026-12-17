import { memo, useMemo, useState } from "react";
import { ArrowUpRightIcon, BotIcon, BrainIcon, CircleCheckIcon, CircleDotIcon, CircleIcon, FilePenLineIcon, FileTextIcon, GlobeIcon, ImageIcon,
  LayersIcon, ListTodoIcon, MessageSquareTextIcon, SearchIcon, TerminalIcon, WrenchIcon, type LucideIcon } from "lucide-react";
import type { TodoEntry, WebSource } from "../../src/web/protocol.js";
import { cn } from "@/lib/utils";
import { Trace, TraceCollapsible, TraceCollapsibleContent, TraceCollapsibleTrigger, TraceDescription, TraceIcon, TraceLine, TraceTitle,
  type TraceStatus } from "@/components/ui/trace";
import { ToolSection } from "@/components/ai/tool";
import { Text } from "./markdown.js";
import { LINK_PROPS, safeHref, sourceHost } from "./links.js";
import { callDuration, elapsedSince, groupDuration, groupLabel, groupStart, todoSections, todoSummary, type ThinkingRow, type TodosRow, type ToolRow,
  type ViewBlock } from "./subagent.js";
import { useTranslation } from "./i18n/index.js";
import { activityIcon, activityLine } from "./activity.js";
import { RunningMark } from "./running-mark.js";
import { useNow } from "./use-now.js";
import { ActivityCard } from "./activity-card.js";
import { toolInputView, toolTitleView } from "./tool-input.js";

/**
 * What the agent does in a turn, as the task view and the main chat both
 * show it: every step is one Trace line (components/ui/trace.tsx) — icon,
 * title, optional description, running / error state — that opens to its
 * detail. A call opens to its INPUT / OUTPUT (rendered only once opened); a
 * run of calls is one folded group whose summary names the running call,
 * shimmering; thinking opens to its text; the turn's todo list and the pages
 * it used are a line each.
 */

const TOOL_ICONS: Record<string, LucideIcon> = {
  Bash: TerminalIcon, Read: FileTextIcon,
  Edit: FilePenLineIcon, Write: FilePenLineIcon, MultiEdit: FilePenLineIcon, NotebookEdit: FilePenLineIcon,
  Grep: SearchIcon, Glob: SearchIcon, WebSearch: SearchIcon, WebFetch: GlobeIcon,
  Agent: BotIcon, Task: BotIcon, TodoWrite: ListTodoIcon,
  SubagentMessage: MessageSquareTextIcon, BackgroundTask: TerminalIcon,
};
/**
 * Rows whose title is a sentence, not a command: a subagent's run, a
 * background task reporting back, and a web search (its query is words, often
 * not English). A Bash call the model described says so (`prose`); a command,
 * path, pattern or URL stays monospace.
 */
const PROSE_TITLES = new Set(["Agent", "Task", "SubagentMessage", "BackgroundTask", "WebSearch"]);
/** What a row's result is called: a subagent hands back a report, a tool returns output. */
const useResultLabel = (name: string, isError: boolean) => {
  const { t } = useTranslation("chat");
  return isError ? t("trace.error") : name === "SubagentMessage" || name === "Agent" || name === "Task" ? t("trace.report") : t("trace.output");
};
/** A tool's trace icon; the Tasks panel marks its subagent and shell tasks with the same ones. */
export const toolIcon = (name: string) => TOOL_ICONS[name] ?? WrenchIcon;

export { RunningMark } from "./running-mark.js";

/** Said to a screen reader after the title: the state the colour or shimmer shows. */
function StateText({ status }: { status?: TraceStatus }) {
  const { t } = useTranslation("chat");
  return status === "running" ? <span className="sr-only">{t("trace.running")}</span>
    : status === "error" ? <span className="sr-only">{t("trace.failed")}</span> : null;
}

/**
 * A line's free-text description: it takes only the room the title leaves (down to a few characters), cut short.
 * Its shrink factor dwarfs the title's, so the title gives up nothing (not even a fraction of a pixel, which would
 * already show an ellipsis) until the description is down to its minimum; then the title gives way too.
 */
const YIELDS = "min-w-12 shrink-[10000] truncate";

export const ToolCall = memo(function ToolCall({ row, running }: { row: ToolRow; running: boolean }) {
  const result = row.result;
  const { t } = useTranslation("chat");
  const label = useResultLabel(row.name, result?.isError === true);
  const status: TraceStatus | undefined = result?.isError ? "error" : !result && running ? "running" : undefined;
  const now = useNow(status === "running");
  const duration = status === "running" ? elapsedSince(row.ts, now) : callDuration(row);
  // One of Tomo's own tools: a sentence (and what came of it), not the raw call.
  const line = activityLine(row);
  const Icon = status === "running" ? RunningMark : activityIcon(row) ?? toolIcon(row.name);
  const detail = line && (result?.isError ? result.reason : line.detail);
  const title = useMemo(() => toolTitleView(row.name, row.summary), [row.name, row.summary]);
  const input = useMemo(() => row.input ? toolInputView(row.name, row.input, row.inputTruncated) : null, [row.name, row.input, row.inputTruncated]);
  return <TraceCollapsible data-kind="tool" data-activity={line ? row.activity?.kind : undefined}>
    <TraceCollapsibleTrigger>
      <TraceLine status={status}>
        <TraceIcon><Icon /></TraceIcon>
        <TraceTitle className={line || row.prose || PROSE_TITLES.has(row.name) ? undefined : "font-mono text-[11.5px]"} title={line || row.prose ? undefined : title.full}>
          {line?.title ?? (row.prose || !row.summary ? row.summary || row.name : "verb" in title
            ? <>{`${title.verb} `}<span data-path-dir className="opacity-65">{title.dir}</span>{title.base}</> : title.text)}</TraceTitle>
        {/* A detail is free text (an error's reason can be a sentence): it gives way first, cut short, so the line never runs
            past the column and the title (which tool, which task) stays readable. */}
        {detail && <TraceDescription title={detail} className={cn(YIELDS, line?.held && "text-warn")}>{detail}</TraceDescription>}
        {duration && <TraceDescription>{duration}</TraceDescription>}
        <StateText status={status} />
      </TraceLine>
    </TraceCollapsibleTrigger>
    <TraceCollapsibleContent className="space-y-2.5 pt-1 pb-1.5">
      {input && <ToolSection label={t("trace.input")} text={input.text} copy={input.copy} truncated={row.inputTruncated} />}
      {result && (result.output || !result.images) && <ToolSection label={label} text={result.output} truncated={result.truncated} error={result.isError} />}
      {result?.images ? <div className="space-y-1">
        {!result.output && <p className="m-0 font-mono text-[11px] tracking-[0.12em] text-muted-foreground uppercase">{label}</p>}
        <ImageOutput count={result.images} /></div> : null}
    </TraceCollapsibleContent>
  </TraceCollapsible>;
});

/** An image in a tool's output: named, never fetched (the server does not serve its bytes). */
function ImageOutput({ count }: { count: number }) {
  const { t } = useTranslation("chat");
  return <span className="inline-flex items-center gap-1.5 rounded-lg border bg-card/70 px-2 py-1 text-[11.5px] text-muted-foreground">
    <ImageIcon className="size-3.5" aria-hidden="true" />{t("trace.images", { count })}</span>;
}

/** A thinking block: one folded, muted line (sans, never the reply serif), opening in place to the text. */
/**
 * Thinking rows the reader has open, by their text. A reply's thinking shows
 * first in its streamed block, then in the recorded message that replaces
 * it: a new element, which would come up closed under someone reading it.
 */
const openThinking = new Set<string>();
const OPEN_THINKING_KEPT = 50;

export const Thinking = memo(function Thinking({ text, truncated = false, className }: { text: string; truncated?: boolean; className?: string }) {
  const { t } = useTranslation("chat");
  const [open, setOpen] = useState(() => openThinking.has(text));
  const onOpenChange = (next: boolean) => {
    setOpen(next);
    openThinking.delete(text);
    if (next) { openThinking.add(text); if (openThinking.size > OPEN_THINKING_KEPT) openThinking.delete(openThinking.values().next().value!); }
  };
  return <TraceCollapsible data-kind="thinking" open={open} onOpenChange={onOpenChange} className={cn("font-sans", className)}>
    <TraceCollapsibleTrigger>
      <TraceLine><TraceIcon><BrainIcon /></TraceIcon><TraceTitle>{t("trace.thinking")}</TraceTitle></TraceLine>
    </TraceCollapsibleTrigger>
    <TraceCollapsibleContent className="py-1">
      <div className="markdown text-[12.5px]! leading-relaxed! text-muted-foreground [&_:is(h1,h2,h3)]:font-sans [&_:is(h1,h2,h3)]:text-[13px]!">
        <Text>{text + (truncated ? "\n\n…" : "")}</Text></div>
    </TraceCollapsibleContent>
  </TraceCollapsible>;
});

/** `running`: this is the run still growing (its last call without a result is named in the summary). `steps`: the calls with any thinking between them, in order. */
export const ToolGroup = memo(function ToolGroup({ tools, steps, open, onOpenChange, running, className }:
  { tools: ToolRow[]; steps?: Array<ToolRow | ThinkingRow>; open: boolean; onOpenChange: (open: boolean) => void; running: boolean; className?: string }) {
  const { t } = useTranslation("chat");
  const label = groupLabel(tools, running);
  const failed = tools.filter((tool) => tool.result?.isError).length;
  const now = useNow(running);
  const duration = running ? elapsedSince(groupStart(tools), now) : groupDuration(tools);
  return <TraceCollapsible data-kind="group" open={open} onOpenChange={onOpenChange} className={className}>
    <TraceCollapsibleTrigger>
      <TraceLine>
        <TraceIcon>{running ? <RunningMark /> : <LayersIcon />}</TraceIcon>
        <TraceTitle>{label.lead}{label.running && <span className="shimmer">{label.running}</span>}</TraceTitle>
        {failed > 0 && <TraceDescription className="text-destructive/80">{t("trace.failedCount", { count: failed })}</TraceDescription>}
        {duration && <TraceDescription>{duration}</TraceDescription>}
      </TraceLine>
    </TraceCollapsibleTrigger>
    <TraceCollapsibleContent className="py-0.5 pl-1">
      <Trace>
        {(steps ?? tools).map((row) => row.kind === "thinking" ? <Thinking key={row.id} text={row.text} truncated={row.truncated} />
          : <ToolCall key={row.id} row={row} running={running} />)}
      </Trace>
    </TraceCollapsibleContent>
  </TraceCollapsible>;
});

/**
 * The agent's todo list (its latest TodoWrite in the turn): "To-dos · 3 of 7
 * done", opening to what is in progress (its `activeForm`, shimmering while
 * the turn runs), what is left and what is done. Open while the turn runs,
 * folded once it is over, unless the reader chose.
 */
export const TodoList = memo(function TodoList({ row, running, open, onOpenChange }: { row: TodosRow; running: boolean; open: boolean; onOpenChange: (open: boolean) => void }) {
  const { t } = useTranslation("chat");
  const { active, left, done } = todoSections(row.todos);
  return <TraceCollapsible data-kind="todos" open={open} onOpenChange={onOpenChange} className="font-sans">
    <TraceCollapsibleTrigger>
      <TraceLine>
        <TraceIcon><ListTodoIcon /></TraceIcon>
        <TraceTitle>{t("trace.todos")}</TraceTitle>
        <TraceDescription>{todoSummary(row)}</TraceDescription>
      </TraceLine>
    </TraceCollapsibleTrigger>
    <TraceCollapsibleContent className="py-0.5">
      <Trace className="gap-0" aria-label={t("trace.todos")}>
        {active.map((todo, i) => <Todo key={`a${i}`} todo={todo} state="active" running={running} />)}
        {left.map((todo, i) => <Todo key={`l${i}`} todo={todo} state="left" running={running} />)}
        {done.map((todo, i) => <Todo key={`d${i}`} todo={todo} state="done" running={running} />)}
        {row.more > 0 && <p className="m-0 px-1.5 py-0.5 text-[11.5px] text-muted-foreground/70">{t("trace.more", { count: row.more })}</p>}
      </Trace>
    </TraceCollapsibleContent>
  </TraceCollapsible>;
});

function Todo({ todo, state, running }: { todo: TodoEntry; state: "active" | "left" | "done"; running: boolean }) {
  const Icon = state === "done" ? CircleCheckIcon : state === "active" ? CircleDotIcon : CircleIcon;
  const status: TraceStatus | undefined = state === "active" && running ? "running" : state === "left" ? "pending" : undefined;
  const { t } = useTranslation("chat");
  const said = state === "active" && running ? todo.activeForm ?? todo.content : todo.content;
  return <div className="flex px-1.5 py-0.5" data-todo={state}>
    <TraceLine status={status} className={cn("items-start", state === "active" && "text-foreground/85")}>
      <TraceIcon className="mt-[2.5px]"><Icon /></TraceIcon>
      <TraceTitle className={cn("whitespace-normal [overflow-wrap:anywhere]", state === "done" && "line-through decoration-muted-foreground/40")}>{said}</TraceTitle>
      <span className="sr-only">{state === "done" ? t("trace.todoDone") : state === "active" ? t("trace.todoActive") : t("trace.todoLeft")}</span>
    </TraceLine>
  </div>;
}

/** The pages a turn used: one folded line opening to a link per page (title when known, and its host). Nothing is fetched until a link is clicked. */
export const Sources = memo(function Sources({ sources, open, onOpenChange }: { sources: WebSource[]; open: boolean; onOpenChange: (open: boolean) => void }) {
  const { t } = useTranslation("chat");
  const shown = useMemo(() => sources.filter((source) => safeHref(source.url)), [sources]);
  if (!shown.length) return null;
  return <TraceCollapsible data-kind="sources" open={open} onOpenChange={onOpenChange} className="font-sans">
    <TraceCollapsibleTrigger>
      <TraceLine>
        <TraceIcon><GlobeIcon /></TraceIcon>
        <TraceTitle>{t("trace.sources")}</TraceTitle>
        <TraceDescription>{shown.length}</TraceDescription>
      </TraceLine>
    </TraceCollapsibleTrigger>
    <TraceCollapsibleContent className="py-0.5">
      <Trace className="gap-0">
        {shown.map((source) => {
          const host = sourceHost(source.url);
          return <a key={source.url} href={source.url} {...LINK_PROPS} title={source.url} data-press="row"
            className="flex w-fit max-w-full min-w-0 rounded-lg px-1.5 py-0.5 no-underline! outline-none hover:bg-foreground/[0.06] focus-visible:ring-2 focus-visible:ring-ring/30">
            <TraceLine>
              <TraceTitle className="text-foreground/85">{source.title ?? shortUrl(source.url)}<span className="sr-only">{t("trace.newTab")}</span></TraceTitle>
              {source.title && <TraceDescription className={YIELDS}>{host}</TraceDescription>}
              <TraceIcon><ArrowUpRightIcon /></TraceIcon>
            </TraceLine>
          </a>;
        })}
      </Trace>
    </TraceCollapsibleContent>
  </TraceCollapsible>;
});

/** A page without a title: its URL without the scheme. */
const shortUrl = (url: string) => url.replace(/^https?:\/\/(www\.)?/, "").replace(/\/$/, "");

export type TurnStep = Extract<ViewBlock, { kind: "tool" | "group" | "thinking" | "todos" | "sources" | "card" | "more" }>;
const isTurnStep = (block: ViewBlock): block is TurnStep => block.kind !== "text" && block.kind !== "message";

/**
 * A turn's blocks past its sixth card: "4 more activities", opening to them
 * in order (cards and lines). Folded unless the reader opened it.
 */
function MoreActivity({ block, running, choices, onChoice }: { block: Extract<ViewBlock, { kind: "more" }>; running: boolean;
  choices: Readonly<Record<string, boolean>>; onChoice: (key: string, open: boolean) => void }) {
  const { t } = useTranslation("activity");
  return <TraceCollapsible data-kind="more" open={choices[block.key] ?? false} onOpenChange={(value) => onChoice(block.key, value)} className="font-sans">
    <TraceCollapsibleTrigger>
      <TraceLine><TraceIcon><LayersIcon /></TraceIcon><TraceTitle>{t("card.more", { count: block.cards })}</TraceTitle></TraceLine>
    </TraceCollapsibleTrigger>
    <TraceCollapsibleContent className="space-y-1.5 py-1">
      {block.blocks.filter(isTurnStep).map((inner) => <TurnBlock key={"key" in inner ? inner.key : inner.row.id} block={inner} running={running} choices={choices} onChoice={onChoice} />)}
    </TraceCollapsibleContent>
  </TraceCollapsible>;
}

/** Whether `choices` changed for any key this block (or its open children) reads. */
function sameTurnBlockChoice(block: TurnStep, a: Readonly<Record<string, boolean>>, b: Readonly<Record<string, boolean>>): boolean {
  if (a === b) return true;
  switch (block.kind) {
    case "tool":
    case "thinking":
      return true;
    case "group":
    case "todos":
    case "sources":
      return a[block.key] === b[block.key];
    case "card": {
      const key = `raw:${block.rows[0].toolUseId}`;
      return a[key] === b[key];
    }
    case "more":
      if (a[block.key] !== b[block.key]) return false;
      return !a[block.key] || block.blocks.every((inner) => !isTurnStep(inner) || sameTurnBlockChoice(inner, a, b));
  }
}

/**
 * One step block of a turn, with its open/closed state: `choices` holds the
 * reader's choice per block key. Groups and Sources start folded; a todo
 * list starts open while its turn runs and folded once it is over.
 */
export const TurnBlock = memo(function TurnBlock({ block, running, choices, onChoice }:
  { block: TurnStep; running: boolean; choices: Readonly<Record<string, boolean>>; onChoice: (key: string, open: boolean) => void }) {
  switch (block.kind) {
    case "tool": return <ToolCall row={block.row} running={running} />;
    case "thinking": return <Thinking text={block.row.text} truncated={block.row.truncated} />;
    case "group": return <ToolGroup tools={block.tools} steps={block.steps} running={running} open={choices[block.key] ?? false}
      onOpenChange={(value) => onChoice(block.key, value)} />;
    case "todos": return <TodoList row={block.row} running={running} open={choices[block.key] ?? running} onOpenChange={(value) => onChoice(block.key, value)} />;
    case "sources": return <Sources sources={block.sources} open={choices[block.key] ?? false} onOpenChange={(value) => onChoice(block.key, value)} />;
    // A card's raw-data panel is kept open by its call (`raw:<id>`), so paging and live updates do not close it.
    case "card": return <ActivityCard rows={block.rows} running={running} rawOpen={choices[`raw:${block.rows[0].toolUseId}`] ?? false}
      onRawOpen={(value) => onChoice(`raw:${block.rows[0].toolUseId}`, value)} />;
    case "more": return <MoreActivity block={block} running={running} choices={choices} onChoice={onChoice} />;
  }
}, (before, after) =>
  before.block === after.block
  && before.running === after.running
  && before.onChoice === after.onChoice
  && sameTurnBlockChoice(after.block, before.choices, after.choices),
);

/** The server met transcript lines it could not read (a changed SDK format, a corrupt line): say so rather than show less in silence. */
export function UnreadableNote({ children, className }: { children?: string; className?: string }) {
  const { t } = useTranslation("chat");
  return <p role="note" className={cn("m-0 text-[11.5px] text-muted-foreground", className)}>{children ?? t("trace.unreadable")}</p>;
}

/** The main chat's note, styled like its "Older tool calls not shown". */
export function ToolsUnreadableNote() {
  const { t } = useTranslation("chat");
  return <UnreadableNote className="mx-auto mb-4 max-w-[740px] text-center">{t("trace.toolsUnreadable")}</UnreadableNote>;
}
