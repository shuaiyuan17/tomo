import type { ReactNode } from "react";
import { ArrowRightIcon, FileIcon } from "lucide-react";
import type { Nodes } from "mdast";
import type { ToolActivity } from "../../src/web/protocol.js";
import { cn } from "@/lib/utils";
import { knownActivity } from "./activity.js";
import { useActivityEnv, useSubsessionById } from "./activity-env.js";
import { useTranslation } from "./i18n/index.js";
import { memoryLines, scheduleTarget, sendChannel, todoAlso, todoSays, type CallState, type NoteActivity } from "./left-facts.js";
import { Text } from "./markdown.js";
import { parseMarkdown } from "./markdown-syntax.js";
import { ModelBadge } from "./model-badge.js";
import { cronJobHash, memoryFileHash } from "./study-data.js";
import type { ToolRow } from "./subagent.js";
import { useTaskSentence } from "./task-name.js";

/**
 * What a row under a reply opens to. The row is its heading and stays in view, so nothing here names it again; it
 * stands on the row's own colour, under its name. Every text in it is whole and rendered, its links lead somewhere.
 */

/** Whether markdown shows anything of it: HTML is left out. */
const shows = (node: Nodes): boolean => "children" in node ? node.children.some(shows) : node.type !== "html";
/** Tomo's own words, as markdown. `quiet`: facts about the thing rather than what was written. */
export function Prose({ children, quiet = false, truncated }: { children: string; quiet?: boolean; truncated?: boolean }) {
  const { t } = useTranslation("activity");
  return <>
    <div data-slot="left-text" className={cn("markdown leading-relaxed! [&_ol]:my-1.5! [&_p]:my-1.5! [&_ul]:my-1.5! [&>:first-child]:mt-0! [&>:last-child]:mb-0!",
      quiet ? "text-meta! text-muted-foreground" : "text-ui! text-foreground")}>{shows(parseMarkdown(children)) ? <Text breaks>{children}</Text> : <p className="whitespace-pre-wrap">{children}</p>}</div>
    {truncated && <Small>{t("card.longer")}</Small>}
  </>;
}
const Small = ({ children }: { children: ReactNode }) => <p className="m-0 text-meta text-muted-foreground [overflow-wrap:anywhere]">{children}</p>;
const Chip = ({ children }: { children: ReactNode }) => <span className="inline-flex max-w-full items-center gap-1 truncate rounded-md border px-1.5 py-0.5 text-micro text-muted-foreground">{children}</span>;
const LEADS = "flex w-fit shrink-0 items-center gap-1 rounded-md text-meta font-medium text-primary underline-offset-2 hover:underline focus-visible:ring-2 focus-visible:ring-ring/40 focus-visible:outline-none pointer-coarse:py-1.5";

/** To the task in the rail, where a row stands for several and so leads to none. */
export function OpenTask({ id }: { id: string }) {
  const { t } = useTranslation("activity");
  const { openTask } = useActivityEnv();
  return openTask ? <button type="button" data-press="control" onClick={() => openTask(id)} className={LEADS}>{t("card.openTask")}<ArrowRightIcon className="size-3.5" aria-hidden="true" /></button> : null;
}

/** A memory file by its whole path (the row has its name), a link to it in the Study's Memory tab (not under private/, which the Study does not open). */
function Path({ path, gone }: { path: string; gone: boolean }) {
  const { t } = useTranslation("activity");
  const hash = memoryFileHash(path), text = "font-mono text-meta [overflow-wrap:anywhere]";
  if (gone || hash === "#study/memory") return <span className={cn(text, "text-muted-foreground")}>memory/{path}</span>;
  return <a href={hash} title={t("card.memoryOpen", { path })} className={cn(text, "text-foreground/80 underline decoration-foreground/25 underline-offset-2 hover:text-foreground hover:decoration-foreground/60")}>memory/{path}</a>;
}
type MemoryActivity = Extract<ToolActivity, { kind: "memory_write" | "memory_str_replace" | "memory_append" | "memory_move" | "memory_delete" }>;
export const isMemory = (activity: ToolActivity | undefined): activity is MemoryActivity => activity?.kind === "memory_write" || activity?.kind === "memory_str_replace"
  || activity?.kind === "memory_append" || activity?.kind === "memory_move" || activity?.kind === "memory_delete";
/** The file's path, in the one place it stands; a moved one's old and new. */
export function MemoryPath({ activity, state }: { activity: MemoryActivity; state: CallState }) {
  const gone = state !== "done" || !!("pathAltered" in activity && activity.pathAltered);
  if (activity.kind === "memory_move") return <><Path path={activity.from} gone /> → <Path path={activity.to} gone={gone} /></>;
  return <Path path={activity.path} gone={gone || activity.kind === "memory_delete"} />;
}

/** Lines put in or taken out, as they are in the file: told apart by the sign before each and the strike through what went, not by colour alone. */
function Lines({ text, how }: { text: string; how: "added" | "removed" }) {
  const { t } = useTranslation("activity");
  const Tag = how === "added" ? "ins" : "del", sign = how === "added" ? "+" : "−";
  return <Tag data-lines={how} className={cn("block no-underline", how === "removed" ? "text-muted-foreground" : "text-foreground")}>
    <span className="sr-only">{how === "added" ? t("row.linesAdded") : t("row.linesRemoved")}</span>
    {text.split("\n").map((line, i) => <span key={i} className="flex gap-2">
      <span aria-hidden="true" className={cn("w-2 shrink-0 text-center select-none", how === "added" ? "text-changed" : "text-destructive")}>{sign}</span>
      <span className={cn("min-w-0 flex-1 whitespace-pre-wrap [overflow-wrap:anywhere]", how === "removed" && "line-through decoration-muted-foreground/60")}>{line || " "}</span></span>)}
  </Tag>;
}
function MemoryDetail({ activity, state, path }: { activity: MemoryActivity; state: CallState; path: boolean }) {
  const { t } = useTranslation("activity");
  const lines = memoryLines(activity, state);
  return <>
    {path && <p className="m-0 leading-5"><MemoryPath activity={activity} state={state} /></p>}
    {lines && <div className="text-ui leading-relaxed">
      {lines.removed && <Lines text={lines.removed} how="removed" />}
      {lines.added && (lines.whole ? <p className="m-0 whitespace-pre-wrap text-foreground [overflow-wrap:anywhere]">{lines.added}</p> : <Lines text={lines.added} how="added" />)}
    </div>}
    {lines?.truncated && <Small>{t("card.longer")}</Small>}
    {lines?.whole && <Small>{t("card.memoryReplaced")}</Small>}
  </>;
}

function SendDetail({ activity }: { activity: Extract<ToolActivity, { kind: "send_message" }> }) {
  const { t } = useTranslation(["activity", "common"]);
  const channel = sendChannel(activity, t);
  const carries = !!activity.media?.length || !!activity.stickers || !!activity.replyTo || !!activity.effect;
  return <>
    {activity.text && <Prose truncated={activity.textTruncated}>{activity.text}</Prose>}
    {activity.mode === "delegate" && <Small>{t("card.delegateNote")}</Small>}
    {carries && <div className="flex flex-wrap gap-1.5">
      {activity.media?.map((file, i) => <Chip key={`m${i}`}><FileIcon className="size-3" aria-hidden="true" />{file}</Chip>)}
      {activity.stickers ? <Chip>{t("card.stickers", { count: activity.stickers })}</Chip> : null}
      {activity.replyTo && <Chip>{t("card.replyTo", { text: activity.replyTo })}</Chip>}
      {activity.effect && <Chip>{t("card.effect", { effect: activity.effect })}</Chip>}
    </div>}
    {channel && <Small>{channel}</Small>}
  </>;
}

function ScheduleDetail({ row, activity }: { row: ToolRow; activity: Extract<ToolActivity, { kind: "schedule_create" }> }) {
  const { t } = useTranslation("activity");
  const target = scheduleTarget(activity, useActivityEnv()), id = row.result?.outcome?.id;
  return <>
    <Prose truncated={activity.messageTruncated}>{activity.message}</Prose>
    {target && <Small>{t("card.toSession", { name: target })}</Small>}
    {id && <a href={cronJobHash(id)} data-press="control" className={LEADS}>{t("card.openCron")}<ArrowRightIcon className="size-3.5" aria-hidden="true" /></a>}
  </>;
}

function NoteDetail({ row, activity }: { row: ToolRow; activity: NoteActivity }) {
  const { t } = useTranslation("activity");
  const delivery = row.result?.outcome?.delivery;
  return <>
    {activity.text && <Prose truncated={activity.textTruncated}>{activity.text}</Prose>}
    {delivery === "queued" && <Small>{t("card.noteQueued")}</Small>}
    {delivery === "released" && <Small>{t("card.noteReleased")}</Small>}
  </>;
}
function SpawnDetail({ row, activity }: { row: ToolRow; activity: Extract<ToolActivity, { kind: "task_spawn" }> }) {
  const id = row.result?.outcome?.id, task = useSubsessionById(id);
  return <>
    {activity.brief && <Prose truncated={activity.briefTruncated}>{activity.brief}</Prose>}
    <p className="m-0 flex"><ModelBadge model={task?.model ?? activity.model} className="ml-0" /></p>
  </>;
}

/** What the call did or carried, by its kind. A failed one shows what did not go through. */
function Said({ row, state, path }: { row: ToolRow; state: CallState; path: boolean }) {
  const { t } = useTranslation(["activity", "common"]);
  const activity = knownActivity(row), outcome = row.result?.outcome;
  switch (activity?.kind) {
    case "task_spawn": return <SpawnDetail row={row} activity={activity} />;
    case "task_message": case "main_notify": case "project_message": return <NoteDetail row={row} activity={activity} />;
    case "task_cancel": return activity.reason && <Prose quiet>{activity.reason}</Prose>;
    case "send_message": return <SendDetail activity={activity} />;
    case "todo_add": case "todo_resolve": {
      const says = state === "error" ? [] : [...todoSays(activity, outcome, state, t), ...todoAlso(activity, outcome, state, t)];
      return says.length ? <Prose quiet>{says.join(t("common:format.separator"))}</Prose> : null;
    }
    case "schedule_create": return <ScheduleDetail row={row} activity={activity} />;
    default: return isMemory(activity) ? <MemoryDetail activity={activity} state={state} path={path} /> : null;
  }
}

/** One call, opened. `path`: a memory file's path, unless it stands in for the name above (a row of several). */
export function LeftDetail({ row, state, path = true }: { row: ToolRow; state: CallState; path?: boolean }) {
  const outcome = row.result?.outcome, wrong = useTaskSentence(row, outcome?.noop ?? outcome?.note), reason = useTaskSentence(row, row.result?.reason);
  return <div data-slot="left-detail" className="flex flex-col gap-1.5 empty:hidden">
    {state === "error" && reason && <p className="m-0 text-meta text-destructive [overflow-wrap:anywhere]">{reason}</p>}
    <Said row={row} state={state} path={path} />
    {/* It returned, but did not (quite) do what its name says. */}
    {wrong && <p className="m-0 text-meta text-warn [overflow-wrap:anywhere]">{wrong}</p>}
  </div>;
}
