import { join } from "node:path";
import { config } from "../config.js";
import { buildTaskOwnerTools } from "../mcp/subsession-tools.js";
import { buildTodoTools } from "../mcp/todo-tools.js";
import type { Agent } from "../agent.js";
import { TaskBridgeHost } from "./acp/task-bridge-server.js";
import type { TaskToolDefinition } from "./managed/tools.js";

/** One native turn gets only Tomo's owner-scoped tools. Recheck its audience on every RPC. */
export function ownerProviderBridge(agent: Agent, key: string, allowed: () => boolean, noteToolUse: () => void) {
  const host = new TaskBridgeHost({
    runDir: join(config.tomoHome, "run", "owner"),
    serverName: "tomo_owner",
    tools: () => {
      if (!allowed()) return [];
      const tools = [
        ...buildTodoTools({ caller: () => agent.scopedCallerKey(key) }),
        ...(agent.subsessions ? buildTaskOwnerTools({
          service: () => agent.subsessions,
          scope: () => allowed() ? key : undefined,
          acpAgents: () => config.acp?.enabled ? config.acp.agents : undefined,
          ownerMessages: () => agent.turnOwnerMessages(key),
        }) : []),
      ];
      return tools as unknown as TaskToolDefinition[];
    },
    noteToolUse,
  });
  return host.openFor(key);
}
