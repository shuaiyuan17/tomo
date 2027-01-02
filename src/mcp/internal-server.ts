import { progressShape } from "../agent/subsessions/progress-schema.js";
import { projectTaskTools, projectTaskSelfTools } from "./project-task-tools.js";
import { config } from "../config.js";
import { buildCronTools } from "./cron-tools.js";
import { buildPetTools } from "./pet-tools.js";
import { buildRecallTools, storeRecallSource } from "./recall-tools.js";
import { buildPeopleTools } from "./people-tools.js";
import { buildLcmTools } from "./lcm-tools.js";
import { buildHomeTools } from "./home-tools.js";
import { buildCredentialTools } from "./credential-tools.js";
import { buildPermissionTools, PERMISSION_NO_GROUP, PERMISSION_NOT_ASKED, PERMISSION_NOT_SANDBOXED } from "./permission-tools.js";
import { MIXED_AUDIENCE_KEY } from "../agent/audience.js";
import { buildTodoTools } from "./todo-tools.js";
import { buildTakeoverTools } from "./takeover-tools.js";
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
import { isDmSessionKey, isGroupSessionKey, isSpaceSessionKey, isTaskSessionKey, spaceIdFromSessionKey, taskIdFromSessionKey, taskSessionKey } from "../sessions/keys.js";
import { spaceMemoryDir } from "../workspace/memory-index.js";
import { contentFileRules } from "../memory/content-file.js";
import { buildTaskOwnerTools, buildTaskSelfTools } from "./subsession-tools.js";
import { readTaskTranscript } from "../agent/subsessions/task-transcript.js";
import { managedReady, managedRepo } from "../agent/managed/wiring.js";
import { buildMessageTools, postTool } from "./message-tools.js";
import { callIdOf, callerScope, ownThreadCall, type CallerScope, type TomoToolPorts } from "./caller-scope.js";
import { buildProjectTools, mainNotifyTool, projectSendTool } from "./project-tools.js";
import { buildSettingsTools } from "./settings-tools.js";
import { buildQuestionTools, projectQuestionTool } from "./question-tools.js";
import { resolveGroupPolicy } from "../permissions/group-policy.js";
import { homeService } from "../home/service.js";
import { watchBus } from "../watch/bus.js";
import { toClaudeMcpServer } from "./claude-server.js";
import { textResult } from "./define-tool.js";
import { isProjectSessionKey } from "../spaces/project.js";
import type { RuntimeTool } from "../runtime/types.js";

export const TOMO_INTERNAL_MCP_NAME = "tomo-internal";
const TOMO_INTERNAL_MCP_VERSION = "0.1.0";

/** The memory tools' store, on the configured workspace and data dirs, recording its writes in the ledger (tomo.db). */
function memoryStore(): MemoryStore {
  return new MemoryStore({
    memoryDir: join(config.workspaceDir, "memory"),
    workspaceDir: config.workspaceDir,
    historyDir: memoryHistoryDir(config.tomoHome),
    contentFileRules: () => contentFileRules({ workspaceDir: config.workspaceDir, tomoHome: config.tomoHome, extraRoots: config.memory?.contentFileRoots ?? [] }),
    ledger: new MemoryLedger({ dbPath: config.dbPath, missedPath: memoryLedgerMissedPath(config.tomoHome) }),
  });
}

/** The tools of `buildTomoInternalTools`, handed to the Claude Agent SDK. */
export function createTomoInternalMcpServer(ports: TomoToolPorts, callerSessionKey: string): ReturnType<typeof toClaudeMcpServer> {
  return toClaudeMcpServer(TOMO_INTERNAL_MCP_NAME, TOMO_INTERNAL_MCP_VERSION, buildTomoInternalTools(ports, callerSessionKey).map((tool) => ({
    ...tool,
    // The gate let the call through while its turn was live; a background
    // agent's may have ended since, and the handler judges by the turns live now.
    handler: async (args, extra) => {
      const refusal = ports.turns.ownToolRefusal(callerSessionKey, callIdOf(extra));
      return refusal ? textResult(refusal, true) : tool.handler(args, extra);
    },
  })));
}

/**
 * Runtime-neutral, in the order the model sees them, bound to the session's
 * key (the runtime passes no caller). Anything scoped resolves the turn's
 * audience at call time (`CallerScope`).
 */
export function buildTomoInternalTools(ports: TomoToolPorts, callerSessionKey: string): RuntimeTool[] {
  // A space has its own memory and nothing else (sdk-options.ts, opencode-wiring.ts), unless it is a project.
  if (isSpaceSessionKey(callerSessionKey)) return isProjectSessionKey(callerSessionKey) ? projectTools(ports, callerSessionKey) : spaceMemoryTools(callerSessionKey);
  const scope = callerScope(ports, callerSessionKey);
  if (isTaskSessionKey(callerSessionKey)) return withoutDenied(buildSubsessionTools(ports, callerSessionKey), ports.access.taskToolsDenied(callerSessionKey));

  /** Fixed when built; a change resumes an idle session with the new list, and the gate refuses by the current policy. */
  const denied = isGroupSessionKey(callerSessionKey) && !scope.fullAccessSession ? resolveGroupPolicy(callerSessionKey, config).own.tomoToolsDeny : [];

  return withoutDenied([
    ...buildMessageTools(scope),
    ...buildQuestionTools(scope),
    // A getter, not the key: a summoned group runs on the owner's session. A
    // `groupFullAccess` group summoned in gets the owner's jobs and todos.
    ...buildCronTools(undefined, () => scope.scheduleScope()),
    ...buildTodoTools({ caller: () => scope.scheduleScope() }),
    ...sessionMemoryTools(scope),
    ...memoryCheckTools(scope),
    ...taskOwnerTools(scope),
    ...buildProjectTools(scope),
    ...buildSettingsTools(scope),
    ...buildPetTools(),
    ...buildLcmTools({
      sdkSessionIdFor: () => ports.sessions.getSdkSessionId(callerSessionKey),
      sdkSessionsDir: config.sdkSessionsDir,
      workspaceDir: config.workspaceDir,
      sessionsDir: config.sessionsDir,
      sessionKey: callerSessionKey,
      reserveCompact: (sdkSessionId) => ports.compact.reserveCompact(callerSessionKey, sdkSessionId),
      finishCompact: (reservation, untriggered) => ports.compact.finishCompact(reservation, untriggered),
      dailyRolledUp: (day) => ports.dailyRolledUp(callerSessionKey, day),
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
    ...ownerTakeoverTools(scope),
  ], denied);
}

/**
 * A space's memory tools, in its own folder (`private/spaces/<id>/`). Not in
 * the ledger: the nightly check and the outside-edit scan leave the spaces'
 * memory alone. A key that names no well-formed space gets none.
 */
function spaceMemoryTools(callerSessionKey: string): RuntimeTool[] {
  const id = spaceIdFromSessionKey(callerSessionKey);
  if (id === undefined) return [];
  const spaceDir = spaceMemoryDir(id);
  return buildMemoryTools({
    store: () => new MemoryStore({ memoryDir: join(config.workspaceDir, "memory"), historyDir: memoryHistoryDir(config.tomoHome) }),
    access: () => ({ privateBarred: false, canWrite: true, canWriteCore: false, spaceDir, origin: callerSessionKey }),
    spaceDir,
  });
}

/**
 * A project coordinator's tools. Memory: it reads what the owner's turn reads
 * and writes its own folder only, in the ledger under its session key (so the
 * nightly check judges those writes as it does a task's). Schedules: its own.
 * `post_message`: its own feed. Tasks: its own, local ones only (every turn here is
 * the owner's alone, so the scope never changes). None of the message tools:
 * a project writes to no chat, and its own `send_message` names other projects only.
 */
function projectTools(ports: TomoToolPorts, callerSessionKey: string): RuntimeTool[] {
  const id = spaceIdFromSessionKey(callerSessionKey);
  if (id === undefined) return [];
  const ownSpaceDir = spaceMemoryDir(id);
  // What leaves the project's page is the coordinator's word, not a subagent's.
  const ownThread = (extra: unknown): boolean => ownThreadCall(ports.turns, callerSessionKey, extra);
  return [
    postTool(ports.send, callerSessionKey),
    projectQuestionTool(ports.questions, callerSessionKey),
    mainNotifyTool(ports.projectNotes, callerSessionKey, ownThread),
    projectSendTool(ports.projectPeers, callerSessionKey, ownThread),
    ...buildCronTools(undefined, callerSessionKey),
    ...buildMemoryTools({
      store: memoryStore,
      access: () => ({ privateBarred: false, canWrite: true, canWriteCore: false, ownSpaceDir, origin: callerSessionKey }),
      ownSpaceDir,
    }),
    ...(ports.subsessions ? projectTaskTools(ports, callerSessionKey, id, ports.subsessions) : []),
    // Its own conversation and no other: every turn here is the owner's alone, and there is no wider scope to ask for.
    ...buildRecallTools({
      ...(({ search, recall }) => ({ search, recall }))(storeRecallSource(ports.sessions, callerSessionKey)),
      onSearch: ({ matched, stopped }) => watchBus.publish({ type: "recall", sessionKey: callerSessionKey, matched, stopped }),
      ownOnly: true,
    }),
  ];
}

/** The owner's DM only, and refused on a turn a group is part of (a summoned group, full access or not). */
function ownerTakeoverTools({ takeover, key: callerSessionKey, ownerSession, turns }: CallerScope): RuntimeTool[] {
  return takeover && ownerSession ? buildTakeoverTools({
    service: takeover,
    sessionKey: callerSessionKey,
    requester: () => (turns.isOwnAudienceTurn(callerSessionKey) ? { kind: "owner" } : undefined),
  }) : [];
}

/** Per call: a summoned group's turn gets the group's reach, by the private-memory guard's rule. */
function sessionMemoryTools({ access, memoryOriginFor, key: callerSessionKey, barFor, groupOf, askOwner }: CallerScope): RuntimeTool[] {
  return buildMemoryTools({
    store: memoryStore,
    // The owner's turn unless it is a memory job's, a scheduled job's or a heartbeat's
    // (TurnScope.memoryOriginFor); a group's turn is the group's.
    access: () => {
      const bar = barFor();
      if (!bar) {
        // A full-access group's turn has the owner's reach; its writes are still the group's in the ledger.
        const fullGroup = access.fullAccessGroup(callerSessionKey);
        return { privateBarred: false, canWrite: true, canWriteCore: true, contentFiles: true, origin: fullGroup ? groupOrigin(fullGroup) : memoryOriginFor(callerSessionKey) ?? TURN_ORIGIN };
      }
      // The one group the turn belongs to (as for request_permission):
      // its folder under groups/ is the only place it writes. None for a
      // batch spanning several chats.
      const groupKey = groupOf(bar);
      // The shared memory that group sees (its `memory` policy); a batch of several chats, what all of them see.
      const view = access.barredGroupAccess(callerSessionKey, groupKey ?? MIXED_AUDIENCE_KEY, { once: false }).memory;
      return { privateBarred: true, canWrite: true, canWriteCore: false, origin: groupOrigin(groupKey), view, ...(groupKey ? { groupDir: groupMemoryDir(groupKey) } : {}) };
    },
    askOwner,
  });
}

/** Owner DM only, with the loop acting; each call refuses a turn not the owner's own on the full prompt before reading anything. */
function memoryCheckTools({ ownerFullPromptTurn, key: callerSessionKey, ownerSession }: CallerScope): RuntimeTool[] {
  return ownerSession && memoryLoopActs() ? buildMemoryCheckTools({
    db: () => sharedTomoDb(config.dbPath),
    historyDir: () => memoryHistoryDir(config.tomoHome),
    allowed: () => ownerFullPromptTurn(callerSessionKey),
    acts: memoryLoopActs,
  }) : [];
}

/**
 * The owner's DM; on a turn a summoned group has a part in, task_spawn starts
 * when the owner wrote in it too, else becomes a request to the owner, and the
 * rest stay refused (their answers show the owner's tasks).
 * A `groupFullAccess` group's session, and one with `subsessions` on for its
 * own turns (group limits, no message counts as the owner's words), get them
 * scoped to the group.
 */
function taskOwnerTools(scope: CallerScope): RuntimeTool[] {
  const { access, subsessions, sessions, key: callerSessionKey, ownerSession, fullAccessSession, taskGroupSession, isOwnAudience, fullAccessTurn, askOwnerToSpawn, turns, notifyOwner } = scope;
  return (ownerSession || fullAccessSession || taskGroupSession) && subsessions ? buildTaskOwnerTools({
    service: () => subsessions,
    scope: () => (taskGroupSession ? access.groupTaskScope(callerSessionKey)
      : (ownerSession ? isOwnAudience() : fullAccessTurn()) ? callerSessionKey : undefined),
    ...(taskGroupSession ? { groupScope: true } : {}),
    managedReady,
    managedRepo,
    transcript: (record, turns) => readTaskTranscript(config.sdkSessionsDir, sessions.getSdkSessionId(record.sessionKey), turns),
    acpAgents: () => (config.acp.enabled ? config.acp.agents : undefined),
    // Allowed, the call runs as the owner's own.
    // Not for a `subsessions` group: a turn it may not manage them on is refused.
    ...(taskGroupSession ? {} : { askOwner: askOwnerToSpawn, ownerScope: callerSessionKey }),
    ...(ownerSession ? { onOwnersWord: {
      // A subagent may have been started by a turn the owner had no part in: a call not known to be the thread's own counts as one.
      holds: (extra) => ownThreadCall(turns, callerSessionKey, extra) && turns.hasOwnerMessage(callerSessionKey),
      tellOwner: notifyOwner,
    } } : {}),
    // A group's task runs on Claude only (runtime/select.ts): no OpenCode model is offered to it.
    providerModels: config.runtimes.opencode.enabled && !taskGroupSession ? config.runtimes.opencode.models : [],
    ...(config.subsessions.defaultModel ? { defaultModel: config.subsessions.defaultModel } : {}),
  }) : [];
}

/** Groups never see private people records; `isOwnAudience` fails closed on a mixed batch. */
function sessionPeopleTools({ access, key: callerSessionKey, isOwnAudience, fullAccessTurn, barFor, groupOf }: CallerScope): RuntimeTool[] {
  return buildPeopleTools({
    workspaceDir: config.workspaceDir,
    includePrivate: () => (isOwnAudience() && !isGroupSessionKey(callerSessionKey)) || fullAccessTurn(),
    // A group whose `memory.visible` does not name people/ sees no record at all (as its prompt's roster).
    hidden: () => {
      const bar = barFor();
      if (!bar) return false;
      const groupKey = groupOf(bar);
      return !isMemoryPathVisible("people", access.barredGroupAccess(callerSessionKey, groupKey ?? MIXED_AUDIENCE_KEY, { once: false }).memory);
    },
  });
}

/** Only the caller's own transcript; during a summon it is the owner's private history, so recall refuses that turn. */
function sessionRecallTools({ sessions, ownerFullPromptTurn, key: callerSessionKey, ownerSession, isOwnAudience }: CallerScope): RuntimeTool[] {
  const source = storeRecallSource(sessions, callerSessionKey);
  return buildRecallTools({
    search: source.search,
    recall: source.recall,
    // Counted so the share of searches that find nothing can be watched
    // (tomo_recall_searches_total). The outcome only: never the query.
    onSearch: ({ matched, stopped }) => watchBus.publish({
      type: "recall", sessionKey: callerSessionKey, matched, stopped,
    }),
    canSearch: isOwnAudience,
    // Owner DM only, on a turn that is the owner's alone on the full prompt.
    // One way: nothing searches the owner's DM from elsewhere.
    ...(ownerSession ? {
      scopeAll: {
        allowed: () => ownerFullPromptTurn(callerSessionKey),
        groups: source.groups,
        recallGroup: source.recallGroup,
      },
    } : {}),
  });
}

/** Absent while the broker is off. On a group session they are listed and refuse, so the model can say why. */
function credentialTools({ credentialBroker, turns, key: callerSessionKey, isOwnAudience, fullAccessTurn }: CallerScope): RuntimeTool[] {
  return credentialBroker
    ? buildCredentialTools({
      broker: credentialBroker,
      sessionKey: callerSessionKey,
      // Never a group's, full access or not: the value is typed as the next
      // message in the chat the turn came from, which for a group is the group.
      canUse: () => isOwnAudience() && isDmSessionKey(callerSessionKey) && !fullAccessTurn(),
      origin: () => turns.turnOrigin(callerSessionKey),
    })
    : [];
}

/** Refuses an unsandboxed turn (the owner's own) and one no single group can be held to. */
function permissionTools({ access, permissionBroker, key: callerSessionKey, barFor, groupOf }: CallerScope): RuntimeTool[] {
  return buildPermissionTools({
    broker: permissionBroker,
    sessionKey: callerSessionKey,
    scope: () => {
      const bar = barFor();
      if (!bar) return { refusal: PERMISSION_NOT_SANDBOXED };
      const groupKey = groupOf(bar);
      if (!groupKey) return { refusal: PERMISSION_NO_GROUP };
      return access.mayAskOwner(callerSessionKey, groupKey) ? { groupKey } : { refusal: PERMISSION_NOT_ASKED };
    },
  });
}

/** `tools` without those named in `denied`. */
function withoutDenied(tools: RuntimeTool[], denied: readonly string[]): RuntimeTool[] {
  return denied.length === 0 ? tools : tools.filter((tool) => !denied.includes(tool.name));
}

/**
 * For a host with one catalog for every session (OpenCode): the owner's tools,
 * then their task's, each name once. Registration must accept both shapes.
 * Each session still exposes and validates only its own schema.
 */
export function ownerToolCatalog(ports: TomoToolPorts, ownerKey: string): RuntimeTool[] {
  const tools = new Map<string, RuntimeTool>();
  for (const tool of [...buildTomoInternalTools(ports, ownerKey), ...ownerTaskToolCatalog(ports)]) {
    const existing = tools.get(tool.name);
    if (!existing) tools.set(tool.name, tool);
    else if (tool.name === "task_progress") {
      tools.set(tool.name, { ...existing, inputSchema: { ...existing.inputSchema, ...progressShape, steps: progressShape.steps.optional() } });
    }
  }
  return [...tools.values()];
}

/** An owner's task's tools for that catalog: names and schemas only, never called. */
export function ownerTaskToolCatalog(ports: TomoToolPorts): RuntimeTool[] {
  return buildSubsessionTools(ports, taskSessionKey("s1"), { ownerScoped: true });
}

/**
 * A whitelist: task_* tools, check-backs on its own key, people and memory
 * reads, and (owner's tasks) writes under memory/projects/. It speaks only to
 * its owning scope.
 */
function buildSubsessionTools({ access, subsessions, takeover }: TomoToolPorts, taskKey: string, catalog?: { ownerScoped: true }): RuntimeTool[] {
  // Privacy follows the owning scope; unknown fails closed (as a group).
  const groupScope = (): boolean => (catalog ? false : access.isPrivateMemoryBarred(taskKey));
  /** The space that owns the task, when one does: a project's task reads memory and never writes it. */
  const spaceParent = (): string | undefined => {
    const parent = catalog ? undefined : subsessions?.parentKeyOf(taskKey);
    return parent !== undefined && isSpaceSessionKey(parent) ? parent : undefined;
  };
  return [
    ...(spaceParent() && subsessions?.byKey(taskKey)?.projectTask
      ? projectTaskSelfTools(subsessions, taskKey)
      : buildTaskSelfTools({ service: () => subsessions, key: taskKey })),
    // Bound to the task key: a task schedules check-backs on itself only.
    ...buildCronTools(undefined, taskKey),
    // No recall: a task's turns are not recorded in a Tomo transcript (its
    // output never reaches a chat), so there is nothing to search; its
    // record (task_progress) and the SDK's own context are what it has.
    ...buildPeopleTools({
      workspaceDir: config.workspaceDir,
      includePrivate: () => !groupScope(),
      hidden: () => groupScope() && !isMemoryPathVisible("people", access.barredGroupAccess(taskKey, taskKey, { once: false }).memory),
    }).filter((t) => t.name === "list_people"),
    // The owner's task writes whole files and appends, under projects/ only,
    // marked with its id (MemoryStore holds it to that); the rest of what
    // should be saved goes in its report. A group-scoped task reads only.
    ...buildMemoryTools({
      store: memoryStore,
      access: () => {
        const space = spaceParent();
        if (space !== undefined) {
          // What its coordinator reads, its project's notes listed with the rest (fenced, as any space's: they are
          // not the task's own); what it learned goes in its report, and the coordinator decides what to keep.
          const project = isProjectSessionKey(space) ? spaceIdFromSessionKey(space) : undefined;
          return { privateBarred: false, canWrite: false, canWriteCore: false, ...(project ? { ownSpaceDir: spaceMemoryDir(project) } : {}) };
        }
        if (!groupScope()) {
          const id = taskIdFromSessionKey(taskKey);
          return id
            ? { privateBarred: false, canWrite: true, canWriteCore: false, contentFiles: true, subsession: id, origin: taskOrigin(id) }
            : { privateBarred: false, canWrite: false, canWriteCore: false };
        }
        // A group-scoped task sees its own group's folder, no other's.
        const parent = subsessions?.parentKeyOf(taskKey);
        const view = access.barredGroupAccess(taskKey, taskKey, { once: false }).memory;
        return { privateBarred: true, canWrite: false, canWriteCore: false, view, ...(parent && isGroupSessionKey(parent) ? { groupDir: groupMemoryDir(parent) } : {}) };
      },
      ...(groupScope() || spaceParent() !== undefined ? { readOnly: true } : { subsession: true }),
    }),
    // The owner's own tasks; one a group started never gets it (its privacy is the group's).
    ...(takeover && !groupScope() ? buildTakeoverTools({
      service: takeover,
      sessionKey: taskKey,
      task: true,
      requester: () => {
        if (groupScope()) return undefined;
        const record = subsessions?.byKey(taskKey);
        return record ? { kind: "task", taskId: record.id, title: record.title } : undefined;
      },
    }) : []),
  ];
}
