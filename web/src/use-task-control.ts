import { useMemo } from "react";
import { taskAction } from "./api.js";
import type { TaskControl } from "./subagent-view.js";
import { useWebSelector, type WebStore } from "./use-web.js";

/** Stop and "Move to background" on a task of the owner conversation; same gate as a message. */
export function useTaskControl(store: WebStore): TaskControl {
  const bootstrap = useWebSelector(store, (s) => s.bootstrap);
  return useMemo(() => ({ ownerId: bootstrap?.ownerId ?? undefined, act: async (task, action) => {
    if (!bootstrap) return false;
    return (await taskAction(task.sessionId, task.taskId, action, bootstrap, store.refreshBootstrap)).done;
  } }), [bootstrap, store.refreshBootstrap]);
}
