import { useRef, useState } from "react";
import type { WebTask } from "../../src/web/protocol.js";

/** The task whose view is open. The board drops one a minute after it ends: the view keeps its last copy. */
export function useOpenedTask(tasks: readonly WebTask[]): { task: WebTask | undefined; open: (task: WebTask | undefined) => void } {
  const [opened, setOpened] = useState<WebTask>();
  const last = useRef<WebTask | undefined>(undefined);
  const same = (t: WebTask | undefined) => t !== undefined && t.sessionId === opened?.sessionId && t.taskId === opened.taskId;
  const copy = same(last.current) ? last.current : opened;
  const task = tasks.find(same) ?? (copy && { ...copy, state: copy.state === "running" ? "ended" as const : copy.state });
  last.current = task;
  return { task, open: setOpened };
}
