/**
 * How the Agent builds what the owner drives by hand: chat commands, and the
 * MCP OAuth manager with the web's MCP admin. Part of the Agent's
 * constructor, in its own file: `agent` is the instance under construction,
 * read only at call time, and every `() => …` getter reads a collaborator the
 * constructor has not built yet.
 */
import type { Agent } from "../agent.js";
import type { AllDeps } from "../all-deps.js";
import type { Channel } from "../channels/types.js";
import { config } from "../config.js";
import { ownerT } from "../i18n/index.js";
import { log } from "../logger.js";
import { McpOAuthManager } from "../mcp/oauth.js";
import { ownerSessionKey } from "../owner.js";
import type { GroupSandboxReload } from "../permissions/sandbox-reload.js";
import type { OwnerRouter } from "../router.js";
import type { SessionStore } from "../sessions/index.js";
import { isGroupSessionKey } from "../sessions/keys.js";
import type { PauseStore } from "../sessions/pause-store.js";
import type { TaskBoard } from "../web/tasks.js";
import { ChatCommandHandler, type ChatCommandDeps } from "./commands.js";
import type { LiveSessionManager } from "./live-session-manager.js";
import type { McpAuthPrompts } from "./mcp-auth-prompts.js";
import { McpWebAdmin, type McpWebAdminDeps } from "./mcp-web-admin.js";
import type { RestartCoordinator } from "./restart-coordinator.js";
import type { createSessionRuntime } from "./session-runtime.js";
import { RewindCoordinator, type RewindCoordinatorDeps } from "./settled-rewind.js";
import { openTaskLines } from "./subsessions/commands.js";

export interface ChatCommandsWiring {
  sessions: SessionStore;
  router: OwnerRouter;
  pauses: PauseStore;
  modelOverrides: Map<string, string>;
  runtime: ReturnType<typeof createSessionRuntime>;
  sandboxReload: GroupSandboxReload;
  isStopping: () => boolean;
  getChannel: (name: string) => Channel | undefined;
  /** Through the Agent instance at call time, like every pending note. */
  queuePendingNote: (sessionKey: string, note: string) => boolean;
  taskSource: () => Pick<TaskBoard, "listFor"> | undefined;
  liveSessions: () => LiveSessionManager;
  rewinds: () => RewindCoordinator;
  mcpOAuthManager: () => McpOAuthManager;
}

export function buildChatCommands(agent: Agent, w: ChatCommandsWiring): ChatCommandHandler {
  const { router, liveSessions, mcpOAuthManager } = w;
  return new ChatCommandHandler({
    isStopping: w.isStopping,
    router,
    sessions: w.sessions,
    pauses: w.pauses,
    modelOverrides: w.modelOverrides,
    providerModels: w.runtime.providerModels,
    closeForNewSession: (key) => liveSessions().closeForNewSession(key),
    closeToResume: (key) => liveSessions().closeToResume(key),
    isSessionLive: (key) => liveSessions().isAlive(key),
    rewindSession: (key, count) => w.rewinds().rewind(key, count),
    queuePendingNote: w.queuePendingNote,
    getExternalMcpStatuses: (key) => mcpOAuthManager().getServerStatuses(
      config.mcpServers ?? {},
      liveSessions().mcp.mountedExternalMcpServers(key),
    ),
    readLiveMcpStatus: (key) => liveSessions().mcp.readMcpStatus(key),
    reconnectMcpServer: (key, serverName) => liveSessions().mcp.reconnectMcpServer(key, serverName),
    startExternalMcpLogin: (serverName) => mcpOAuthManager().startLogin(
      serverName,
      config.mcpServers ?? {},
    ),
    openSubsessions: (key) => {
      try {
        return agent.subsessions ? openTaskLines(ownerT("subsessions"), agent.subsessions, key) : [];
      } catch (err) {
        log.warn({ err }, "/tasks: could not read the sub-sessions");
        return [];
      }
    },
    listTasks: (key, since) => w.taskSource()?.listFor(key, since),
    refreshPolicies: () => w.sandboxReload.refresh(),
    sendToOwnerDm: async (owner, text) => {
      const target = router.dmReplyTarget(ownerSessionKey(owner));
      // Only a private DM: a reply target that is a group must not receive it.
      if (!target || isGroupSessionKey(`${target.channelName}:${target.chatId}`)) return false;
      const dm = w.getChannel(target.channelName);
      if (!dm) return false;
      await dm.send({ chatId: target.chatId, text });
      return true;
    },
  } satisfies AllDeps<ChatCommandDeps, "todoStore">);
}

export interface McpAdminWiring {
  router: OwnerRouter;
  restarts: RestartCoordinator;
  mcpAuthPrompts: McpAuthPrompts;
  liveSessions: () => LiveSessionManager;
}

/** The MCP OAuth manager, and the web Study's MCP view and actions over it. */
export function buildMcpAdmin(w: McpAdminWiring): { mcpOAuthManager: McpOAuthManager; mcpWeb: McpWebAdmin } {
  const mcpOAuthManager = new McpOAuthManager({
    workspaceDir: config.workspaceDir,
    onServerAuthError: (serverName, err) => w.mcpAuthPrompts.handleMcpAuthFailure(serverName, err),
    onServerAuthReady: (serverName, server) =>
      w.liveSessions().mcp.hotMountExternalMcpServer(serverName, server),
  });
  const mcpWeb = new McpWebAdmin({
    oauth: mcpOAuthManager,
    liveMcp: () => w.liveSessions().mcp,
    liveSessions: w.liveSessions,
    ownerSessionKey: () => w.router.ownerSessionKey(),
    requestRestart: (key, reason) => w.restarts.requestRestart(key, reason),
  } satisfies AllDeps<McpWebAdminDeps>);
  return { mcpOAuthManager, mcpWeb };
}

/** `/rewind`, off the session queue (agent/settled-rewind.ts). */
export function buildRewinds(sessions: SessionStore, liveSessions: LiveSessionManager, isStopping: () => boolean): RewindCoordinator {
  return new RewindCoordinator({
    getSdkSessionId: (key) => sessions.getSdkSessionId(key),
    replaceSdkSessionId: (key, expectedId, nextId) => sessions.replaceSdkSessionId(key, expectedId, nextId),
    suspendForRewind: (key) => liveSessions.suspendForRewind(key),
    isStopping,
    workspaceDir: () => config.workspaceDir,
    sdkSessionsDir: () => config.sdkSessionsDir,
  } satisfies AllDeps<RewindCoordinatorDeps>);
}
