/**
 * How the daemon builds the task bridge host: each task's own `task_*`
 * tools (local flavour: the task runs on this machine, so a MEDIA: path
 * means something), its tool calls counted toward its turn. No memory or
 * schedule tools: a vendor CLI gets only what lets it report.
 */
import { join } from "node:path";
import { buildTaskSelfTools } from "../../mcp/subsession-tools.js";
import type { SubsessionService } from "../subsessions/service.js";
import type { TaskToolDefinition } from "../managed/tools.js";
import { TaskBridgeHost } from "./task-bridge-server.js";

export function createTaskBridgeHost(service: () => SubsessionService | undefined, tomoHome: string): TaskBridgeHost {
  return new TaskBridgeHost({
    runDir: join(tomoHome, "run"),
    tools: (key) => buildTaskSelfTools({ service, key }) as unknown as TaskToolDefinition[],
    noteToolUse: (key) => service()?.noteToolUse(key),
  });
}
