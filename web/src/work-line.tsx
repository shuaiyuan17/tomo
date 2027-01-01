import type { ComponentProps } from "react";
import { ChevronUp } from "lucide-react";
import type { WebTask } from "../../src/web/protocol.js";
import { cn } from "@/lib/utils";
import { i18n } from "./i18n/index.js";
import { isShellTask, shellLabel } from "./shell.js";
import { StatusMark, taskMark } from "./status-mark.js";
import { stateLabel, type TaskWork } from "./tasks.js";

/** "2 running in the background"; while the turn waits on one of them, only how many run. */
const workLabel = ({ running, foreground }: TaskWork): string =>
  foreground ? i18n.t("tasks:subsession.work.short", { count: running }) : i18n.t("tasks:subsession.work.running", { count: running });

/**
 * What runs beside a conversation, in one line on its message box: how many, and the newest's title. It opens
 * upwards. A sub-session's (subsession-view.tsx) has a line to itself; a conversation's (conversation-work.tsx)
 * is at the end of the status line, so in a narrow one (a container `work`) it says only how many.
 */
export function WorkLine({ work, open, className, ...props }: { work: TaskWork; open: boolean } & ComponentProps<"button">) {
  const { running, latest, rows } = work;
  // Held open past the last one's end, it says how that ended.
  const last = running === 0 ? rows.flatMap((row) => row.folded ?? [row.task]).reduce<WebTask | undefined>((a, b) => (a && (a.endedAt ?? 0) > (b.endedAt ?? 0) ? a : b), undefined)?.state ?? "ended" : undefined;
  return <button type="button" data-press="row" {...props}
    className={cn("group flex cursor-pointer items-center gap-2 rounded-lg px-1 text-left text-meta text-muted-foreground transition-colors hover:text-foreground", className)}>
    <StatusMark status={last ? taskMark(last) : "running"} />
    {last ? <span className="shrink-0">{stateLabel(last)}</span> : <>
      <span className="shrink-0 @max-md/work:sr-only">{workLabel(work)}</span>
      <span aria-hidden="true" className="hidden shrink-0 @max-md/work:inline">{i18n.t("tasks:subsession.work.short", { count: running })}</span></>}
    <span className="min-w-0 flex-1 truncate opacity-80 @max-md/work:hidden">{latest ? isShellTask(latest.taskType) ? shellLabel(latest.description) : latest.description : null}</span>
    <ChevronUp aria-hidden="true" className={cn("size-3.5 shrink-0 transition-transform duration-(--motion-move)", open && "rotate-180")} /></button>;
}
