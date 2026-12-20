import { isRecord } from "../is-record.js";
import { config } from "../config.js";
import type { Agent } from "../agent.js";
import { buildCronTools } from "./cron-tools.js";
import { buildPetTools } from "./pet-tools.js";
import { buildRecallTools } from "./recall-tools.js";
import { buildPeopleTools } from "./people-tools.js";
import { buildLcmTools } from "./lcm-tools.js";
import { buildHomeTools } from "./home-tools.js";
import { buildCredentialTools } from "./credential-tools.js";
import { buildPermissionTools, PERMISSION_NO_GROUP, PERMISSION_NOT_ASKED, PERMISSION_NOT_SANDBOXED } from "./permission-tools.js";
import { MIXED_AUDIENCE_KEY } from "../agent/audience.js";
import { buildTodoTools } from "./todo-tools.js";
import { buildMemoryTools } from "./memory-tools.js";
import { buildMemoryCheckTools } from "./memory-check-tools.js";
import { memoryLoopActs } from "../memory/close.js";
import { sharedTomoDb } from "../db/index.js";
import { MemoryStore } from "../memory/store.js";
import { groupMemoryDir, isMemoryPathVisible } from "../workspace/memory-index.js";
import { memoryHistoryDir } from "../memory/history.js";
import { MemoryLedger, memoryLedgerMissedPath } from "../memory/ledger.js";
import { groupOrigin, taskOrigin, TURN_ORIGIN } from "../memory/origin.js";
import { join } from "node:path";
import { isDmSessionKey, isGroupSessionKey, isTaskSessionKey, taskIdFromSessionKey, taskSessionKey } from "../sessions/keys.js";
import { contentFileRules } from "../memory/content-file.js";
import { buildTaskOwnerTools, buildTaskSelfTools } from "./subsession-tools.js";
import { buildMessageTools } from "./message-tools.js";
import { callerScope, type CallerScope } from "./caller-scope.js";
import { resolveGroupPolicy } from "../permissions/group-policy.js";
import { homeService } from "../home/service.js";
import { watchBus } from "../watch/bus.js";
import { toClaudeMcpServer } from "./claude-server.js";
import { textResult } from "./define-tool.js";
import type { RuntimeTool } from "../runtime/types.js";

export const TOMO_INTERNAL_MCP_NAME = "tomo-internal";
const TOMO_INTERNAL_MCP_VERSION = "0.1.0";

/** The memory tools' store, on the configured workspace and data dirs, recording its writes in the ledger (tomo.db). */
function memoryStore(): MemoryStore {
  return new MemoryStore({
    memoryDir: join(config.workspaceDir, "memory"),
    historyDir: memoryHistoryDir(config.tomoHome),
    contentFileRules: () => contentFileRules({ workspaceDir: config.workspaceDir, tomoHome: config.tomoHome, extraRoots: config.memory?.contentFileRoots ?? [] }),
    ledger: new MemoryLedger({ dbPath: config.dbPath, missedPath: memoryLedgerMissedPath(config.tomoHome) }),
  });
}

/**
 * In-process MCP server exposing tomo-internal tools to the agent: the tools
 * of `buildTomoInternalTools`, handed to the Claude Agent SDK. The only
 * Claude-specific step is `toClaudeMcpServer`.
 */
export function createTomoInternalMcpServer(agent: Agent, callerSessionKey: string): ReturnType<typeof toClaudeMcpServer> {
  return toClaudeMcpServer(TOMO_INTERNAL_MCP_NAME, TOMO_INTERNAL_MCP_VERSION, buildTomoInternalTools(agent, callerSessionKey).map((tool) => ({
    ...tool,
    // The gate let the call through while its turn was live; a background
    // agent's may have ended since, and the handler judges by the turns live now.
    handler: async (args, extra) => {
      const refusal = agent.ownToolRefusal(callerSessionKey, callIdOf(extra));
      return refusal ? textResult(refusal, true) : tool.handler(args, extra);
    },
  })));
}

/** The CLI's id of the call, which it puts into an MCP request's `_meta`. */
function callIdOf(extra: unknown): string | undefined {
  const meta = isRecord(extra) ? extra._meta : undefined;
  const id = isRecord(meta) ? meta["claudecode/toolUseId"] : undefined;
  return typeof id === "string" ? id : undefined;
}

/**
 * The tomo-internal tools of one session, in the order the model sees them.
 * Runtime-neutral: nothing here knows which agent runtime will serve them.
 *
 * Built per LiveSession, bound to that session's key so tool handlers know
 * which session is calling (the runtime passes no caller context). The key
 * alone is not the caller's scope: a summoned group's turn runs on the
 * owner's dm: key, so anything scoped resolves it at call time through the
 * agent's turn audience registry (`CallerScope`, and `delegateToSession`'s
 * own lookup for `send_message(mode: "delegate")`).
 */
export function buildTomoInternalTools(agent: Agent, callerSessionKey: string): RuntimeTool[] {
  const scope = callerScope(agent, callerSessionKey);
  if (isTaskSessionKey(callerSessionKey)) return withoutDenied(buildSubsessionTools(agent, callerSessionKey), agent.taskToolsDenied(callerSessionKey));

  /**
   * What a group's own session's policy turns off (`tomoTools.deny`), left out
   * of its list. Decided when the session is built, like `taskGroupSession`; a
   * change resumes an idle session with the new list (live-session-manager.ts
   * `groupToolsChanged`), and the gate refuses a call by the policy as it is now
   * (private-memory-guard.ts `policyToolDenial`).
   */
  const denied = isGroupSessionKey(callerSessionKey) && !scope.fullAccessSession ? resolveGroupPolicy(callerSessionKey, config).own.tomoToolsDeny : [];

  return withoutDenied([
    ...buildMessageTools(scope),
    // Scoped to the caller: the cron store is one table shared by every
    // session, and a group chat must not read, remove, aim or re-enable the
    // owner's DM jobs. A getter, not the key: a summoned group's turns run on
    // the owner's dm: session, so the key alone would give the group the
    // owner's scope. A `groupFullAccess` group summoned in works with the
    // owner's jobs and todos; in its own chat, with the group's.
    ...buildCronTools(undefined, () => scope.scheduleScope()),
    ...buildTodoTools({ caller: () => scope.scheduleScope() }),
    ...sessionMemoryTools(scope),
    ...memoryCheckTools(scope),
    ...taskOwnerTools(scope),
    ...buildPetTools(),
    ...buildLcmTools({
      sdkSessionIdFor: () => agent.sdkSessionIdFor(callerSessionKey),
      sdkSessionsDir: config.sdkSessionsDir,
      workspaceDir: config.workspaceDir,
      sessionsDir: config.sessionsDir,
      sessionKey: callerSessionKey,
      reserveCompact: (sdkSessionId) => agent.reserveCompact(callerSessionKey, sdkSessionId),
      finishCompact: (reservation) => agent.finishCompact(reservation),
    }),
    ...sessionPeopleTools(scope),
    ...sessionRecallTools(scope),
    // Tomo's home: the owner's DM session only (a group never gets the
    // tool), and even there refused while a summoned group steers the turn.
    ...(scope.ownerSession || scope.fullAccessSession ? buildHomeTools({
      workspaceDir: config.workspaceDir,
      allowed: scope.ownerSession ? scope.isOwnAudience : scope.fullAccessTurn,
      service: homeService,
    }) : []),
    ...credentialTools(scope),
    ...permissionTools(scope),
  ], denied);
}

/**
 * Per call, like the people tools: a summoned group's turn on the owner's dm:
 * session gets the group's reach (no private/, no MEMORY.md), decided by the
 * same rule as the private-memory guard.
 */
function sessionMemoryTools({ agent, key: callerSessionKey, barFor, groupOf, askOwner }: CallerScope): RuntimeTool[] {
  return buildMemoryTools({
    store: memoryStore,
    // The ledger's origin is resolved with the rest: the owner's own turn,
    // unless the turn in flight is a memory job's (the rollup runner marks
    // it when it dispatches the nudge, Agent.memoryOriginFor); a group's
    // turn is the group's, whatever runs beside it.
    access: () => {
      const bar = barFor();
      if (!bar) {
        // A full-access group's turn has the owner's reach; its writes are still the group's in the ledger.
        const fullGroup = agent.fullAccessGroup(callerSessionKey);
        return { privateBarred: false, canWrite: true, canWriteCore: true, contentFiles: true, origin: fullGroup ? groupOrigin(fullGroup) : agent.memoryOriginFor(callerSessionKey) ?? TURN_ORIGIN };
      }
      // The one group the turn belongs to (as for request_permission):
      // its folder under groups/ is the only place it writes. None for a
      // batch spanning several chats.
      const groupKey = groupOf(bar);
      // The shared memory that group sees (its `memory` policy); a batch of several chats, what all of them see.
      const view = agent.barredGroupAccess(callerSessionKey, groupKey ?? MIXED_AUDIENCE_KEY, { once: false }).memory;
      return { privateBarred: true, canWrite: true, canWriteCore: false, origin: groupOrigin(groupKey), view, ...(groupKey ? { groupDir: groupMemoryDir(groupKey) } : {}) };
    },
    askOwner,
  });
}

/**
 * Closing the nightly memory check's findings: the owner's DM session only,
 * and only once the loop acts (memory.verify.act; off, the tool list is
 * shadow mode's). Per call it refuses any turn that is not the owner's own on
 * the full prompt, before reading anything.
 */
function memoryCheckTools({ agent, key: callerSessionKey, ownerSession }: CallerScope): RuntimeTool[] {
  return ownerSession && memoryLoopActs() ? buildMemoryCheckTools({
    db: () => sharedTomoDb(config.dbPath),
    historyDir: () => memoryHistoryDir(config.tomoHome),
    allowed: () => agent.canResolveMemoryChecks(callerSessionKey),
    acts: memoryLoopActs,
  }) : [];
}

/**
 * The owner's DM spawns and steers sub-sessions; a summoned group's turn on
 * it may not by itself (scope undefined): task_spawn becomes a request to the
 * owner in that group (askOwner), and runs as the owner's own once allowed.
 * The others stay refused: their answers would show the owner's tasks to the
 * group. A `groupFullAccess` group's own session gets them too, scoped to the
 * group: its tasks report back to it. So does a group whose policy has
 * `subsessions` on, for its own turns only; its tasks get the group's limits
 * (group-policy.ts taskAccess), and no message of its chat counts as the
 * owner's own words (`groupScope`).
 */
function taskOwnerTools(scope: CallerScope): RuntimeTool[] {
  const { agent, key: callerSessionKey, ownerSession, fullAccessSession, taskGroupSession, isOwnAudience, fullAccessTurn, askOwner } = scope;
  return (ownerSession || fullAccessSession || taskGroupSession) && agent.subsessions ? buildTaskOwnerTools({
    service: () => agent.subsessions,
    scope: () => (taskGroupSession ? agent.groupTaskScope(callerSessionKey)
      : (ownerSession ? isOwnAudience() : fullAccessTurn()) ? callerSessionKey : undefined),
    ...(taskGroupSession ? { groupScope: true } : {}),
    ownerMessages: () => agent.turnOwnerMessages(callerSessionKey),
    managedReady: () => agent.managedReady(),
    managedRepo: (repo, branch) => agent.managedRepo(repo, branch),
    acpAgents: () => (config.acp.enabled ? config.acp.agents : undefined),
    // A summoned group's turn asks the owner in that group; allowed, the call runs as the owner's own.
    // Not for a `subsessions` group: a turn it may not manage them on is refused.
    ...(taskGroupSession ? {} : { askOwner, ownerScope: callerSessionKey }),
    // A group's task runs on Claude only (runtime/select.ts): no OpenCode model is offered to it.
    providerModels: config.runtimes.opencode.enabled && !taskGroupSession ? config.runtimes.opencode.models : [],
  }) : [];
}

/**
 * Group sessions never see private people records through these tools: the
 * same boundary as the private memory subtree they live in. A getter, as for
 * the cron tools; `isOwnAudience` fails closed on a mixed batch.
 */
function sessionPeopleTools({ agent, key: callerSessionKey, isOwnAudience, fullAccessTurn, barFor, groupOf }: CallerScope): RuntimeTool[] {
  return buildPeopleTools({
    includePrivate: () => (isOwnAudience() && !isGroupSessionKey(callerSessionKey)) || fullAccessTurn(),
    // A group whose `memory.visible` does not name people/ sees no record at all (as its prompt's roster).
    hidden: () => {
      const bar = barFor();
      if (!bar) return false;
      const groupKey = groupOf(bar);
      return !isMemoryPathVisible("people", agent.barredGroupAccess(callerSessionKey, groupKey ?? MIXED_AUDIENCE_KEY, { once: false }).memory);
    },
  });
}

/**
 * Bound to the calling session's key: recall reads only the caller's own
 * transcript, so group sessions cannot search DM history. During a summon
 * that transcript is the owner's private DM history and the turn belongs to
 * a group, so recall refuses for such a turn (canSearch) rather than search a
 * narrower slice.
 */
function sessionRecallTools({ agent, key: callerSessionKey, ownerSession, isOwnAudience }: CallerScope): RuntimeTool[] {
  return buildRecallTools({
    search: (opts) => agent.searchSessionTranscript(callerSessionKey, opts),
    recall: (opts) => agent.recallSessionTranscript(callerSessionKey, opts),
    // Counted so the share of searches that find nothing can be watched
    // (tomo_recall_searches_total). The outcome only: never the query.
    onSearch: ({ matched, stopped }) => watchBus.publish({
      type: "recall", sessionKey: callerSessionKey, matched, stopped,
    }),
    canSearch: isOwnAudience,
    // scope "all" (this conversation and every group chat): the owner's
    // DM session only, and there only on a turn that is the owner's alone
    // and runs on the full prompt (Agent.canRecallGroupChats). One way:
    // no session gets a way to search the owner's DM from elsewhere.
    ...(ownerSession ? {
      scopeAll: {
        allowed: () => agent.canRecallGroupChats(callerSessionKey),
        groups: () => agent.groupRecallSources(),
        recallGroup: (key: string, opts: Parameters<Agent["recallGroupTranscript"]>[1]) => agent.recallGroupTranscript(key, opts),
      },
    } : {}),
  });
}

/** Absent while the broker is off. On a group session they are listed and refuse, so the model can say why. */
function credentialTools({ agent, key: callerSessionKey, isOwnAudience, fullAccessTurn }: CallerScope): RuntimeTool[] {
  return agent.credentialBroker
    ? buildCredentialTools({
      broker: agent.credentialBroker,
      sessionKey: callerSessionKey,
      // Never a group's, full access or not: the value is typed as the next
      // message in the chat the turn came from, which for a group is the group.
      canUse: () => isOwnAudience() && isDmSessionKey(callerSessionKey) && !fullAccessTurn(),
      origin: () => agent.turnOrigin(callerSessionKey),
    })
    : [];
}

/**
 * On every session: a group's own, and the owner's dm: session for a summoned
 * group's turns. It refuses on a turn that is not sandboxed (the owner's own)
 * and on one no single group can be held to.
 */
function permissionTools({ agent, key: callerSessionKey, barFor, groupOf }: CallerScope): RuntimeTool[] {
  return buildPermissionTools({
    broker: agent.permissionBroker,
    sessionKey: callerSessionKey,
    scope: () => {
      const bar = barFor();
      if (!bar) return { refusal: PERMISSION_NOT_SANDBOXED };
      const groupKey = groupOf(bar);
      if (!groupKey) return { refusal: PERMISSION_NO_GROUP };
      return agent.mayAskOwner(callerSessionKey, groupKey) ? { groupKey } : { refusal: PERMISSION_NOT_ASKED };
    },
  });
}

/** `tools` without those named in `denied`. */
function withoutDenied(tools: RuntimeTool[], denied: readonly string[]): RuntimeTool[] {
  return denied.length === 0 ? tools : tools.filter((tool) => !denied.includes(tool.name));
}

/**
 * The tools of an owner's task as a host that registers one catalog for
 * every session needs them (runtime/opencode): names, descriptions and
 * schemas of the owner-scoped set, whatever any record says. Not for calling:
 * each session runs the handlers of its own key's set.
 */
export function ownerTaskToolCatalog(agent: Agent): RuntimeTool[] {
  return buildSubsessionTools(agent, taskSessionKey("s1"), { ownerScoped: true });
}

/**
 * A sub-session's tools: a whitelist, not the main set minus a few. It
 * reports through its task_* tools, schedules check-backs on its own key,
 * reads the people roster and memory, and (the owner's tasks) writes under
 * memory/projects/. No send_message (it speaks only to its owning scope,
 * through task_reply and task_ask), no other memory writes, no people writes,
 * no todos, no home, no credentials.
 */
function buildSubsessionTools(agent: Agent, taskKey: string, catalog?: { ownerScoped: true }): RuntimeTool[] {
  // Privacy follows the owning scope; unknown fails closed (as a group).
  const groupScope = (): boolean => (catalog ? false : agent.isPrivateMemoryBarred(taskKey));
  return [
    ...buildTaskSelfTools({ service: () => agent.subsessions, key: taskKey }),
    // Bound to the task key: a task schedules check-backs on itself only.
    ...buildCronTools(undefined, taskKey),
    // No recall: a task's turns are not recorded in a Tomo transcript (its
    // output never reaches a chat), so there is nothing to search; its
    // record (task_status) and the SDK's own context are what it has.
    ...buildPeopleTools({
      includePrivate: () => !groupScope(),
      hidden: () => groupScope() && !isMemoryPathVisible("people", agent.barredGroupAccess(taskKey, taskKey, { once: false }).memory),
    }).filter((t) => t.name === "list_people"),
    // The owner's task writes whole files and appends, under projects/ only,
    // marked with its id (MemoryStore holds it to that); the rest of what
    // should be saved goes in its report. A group-scoped task reads only.
    ...buildMemoryTools({
      store: memoryStore,
      access: () => {
        if (!groupScope()) {
          const id = taskIdFromSessionKey(taskKey);
          return id
            ? { privateBarred: false, canWrite: true, canWriteCore: false, contentFiles: true, subsession: id, origin: taskOrigin(id) }
            : { privateBarred: false, canWrite: false, canWriteCore: false };
        }
        // A group-scoped task sees its own group's folder, no other's.
        const parent = agent.subsessions?.parentKeyOf(taskKey);
        const view = agent.barredGroupAccess(taskKey, taskKey, { once: false }).memory;
        return { privateBarred: true, canWrite: false, canWriteCore: false, view, ...(parent && isGroupSessionKey(parent) ? { groupDir: groupMemoryDir(parent) } : {}) };
      },
      ...(groupScope() ? { readOnly: true } : { subsession: true }),
    }),
  ];
}
