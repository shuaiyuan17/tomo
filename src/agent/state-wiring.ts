/**
 * How the Agent opens the state everything else is built on: the session
 * store and what keeps per-session state beside it, then the durable records
 * (pending notes, the inbox, the running-agents ledger). Part of the Agent's
 * constructor, in its own file: `agent` is the instance under construction,
 * read only at call time, and every `() => …` getter reads a collaborator the
 * constructor has not built yet.
 */
import { join } from "node:path";
import type { Agent } from "../agent.js";
import type { AllDeps } from "../all-deps.js";
import { config } from "../config.js";
import { log } from "../logger.js";
import { resolveGroupPolicy } from "../permissions/group-policy.js";
import type { OwnerRouter } from "../router.js";
import { SessionStore } from "../sessions/index.js";
import { isGroupSessionKey } from "../sessions/keys.js";
import { watchBus } from "../watch/bus.js";
import { setMemoryGroupLabels } from "../workspace/index.js";
import { groupMemoryDir } from "../workspace/memory-index.js";
import { ContextNudger } from "./context-nudger.js";
import { DurableInbox, LEGACY_INBOX_FILENAME } from "./durable-inbox.js";
import { OwnerAdoption } from "./owner-adoption.js";
import { PendingNotesNotice } from "./pending-notes-notice.js";
import { PendingNotesQueue } from "./pending-notes-queue.js";
import { RunningAgentsLedger } from "./running-agents-ledger.js";
import { TurnScope, type TurnScopeDeps } from "./turn-scope.js";

/** The session store, the turn scope over it, legacy owner adoption and the context nudger. */
export function buildSessionState(agent: Agent, modelOverrides: Map<string, string>) {
  const sessions = new SessionStore(config.sessionsDir, config.historyLimit, config.sdkSessionsDir, { dbPath: config.dbPath, dbMaintenance: true });
  const turnScope = new TurnScope({
    subagentAudiencesPath: join(config.tomoHome, "data", "subagent-audiences.json"),
    ownerEquivalent: (groupKey) => resolveGroupPolicy(groupKey, config).own.ownerEquivalent,
    groupTitle: (groupKey) => sessions.getEntry(groupKey)?.chatTitle,
  } satisfies AllDeps<TurnScopeDeps>);
  // The owner's memory files list names each group's folder by its chat title.
  setMemoryGroupLabels((dir) => {
    for (const entry of sessions.listAllSessions()) {
      if (entry.chatTitle && isGroupSessionKey(entry.channelKey) && groupMemoryDir(entry.channelKey) === dir) return entry.chatTitle;
    }
    return undefined;
  });
  const ownerAdoption = new OwnerAdoption(sessions, modelOverrides);
  const contextNudger = new ContextNudger(
    sessions,
    (message, sessionKey, options) => agent.handleCronMessage(message, sessionKey, options),
  );
  return { sessions, turnScope, ownerAdoption, contextNudger };
}

export interface DurableRecordsWiring {
  sessions: SessionStore;
  isStopping: () => boolean;
  router: () => OwnerRouter;
}

/**
 * The pending notes queue and its quarantine notice, the durable inbox (when
 * `config.inbox` is on and it opens) and the running-agents ledger (when
 * `config.interruptedAgents` is on; otherwise its file is discarded).
 */
export function openDurableRecords(agent: Agent, w: DurableRecordsWiring) {
  const { sessions } = w;
  const pendingNotesQueue = new PendingNotesQueue(sessions);
  const pendingNotesNotice = new PendingNotesNotice({
    quarantined: () => sessions.quarantinedPendingNotes(),
    clear: (asides) => sessions.clearQuarantinedPendingNotes(asides),
    notifyOwner: (text) => agent.notifyOwner(text),
    hasOwner: () => !!w.router().ownerSessionKey(),
    stopping: w.isStopping,
    sessionsDir: () => config.sessionsDir,
  });
  sessions.onPendingNotesQuarantined = () => pendingNotesNotice.tell();
  let inbox: DurableInbox | undefined;
  if (config.inbox) {
    try {
      inbox = new DurableInbox({ dbPath: config.dbPath, legacyPath: join(config.tomoHome, "data", LEGACY_INBOX_FILENAME) });
    } catch (err) {
      log.error({ err }, "Durable inbox unavailable; inbound messages are held in memory only");
    }
  }
  let runningAgents: RunningAgentsLedger | undefined;
  let detachRunningAgents: (() => void) | undefined;
  if (config.interruptedAgents) {
    try {
      runningAgents = new RunningAgentsLedger({
        path: join(config.tomoHome, "data", "running-agents.json"),
        resolveTranscriptPath: (sessionKey, taskId) => {
          const sdkSessionId = sessions.getSdkSessionId(sessionKey);
          return sdkSessionId ? join(config.sdkSessionsDir, sdkSessionId, "subagents", `agent-${taskId}.jsonl`) : undefined;
        },
        warn: (obj, msg) => log.warn(obj, msg),
        autoResume: config.interruptedAgentsAutoResume,
      });
      detachRunningAgents = runningAgents.attach(watchBus);
    } catch (err) {
      log.warn({ err }, "Running-agents ledger unavailable; interrupted subagents will not be reported after a restart");
    }
  } else {
    RunningAgentsLedger.discard(join(config.tomoHome, "data", "running-agents.json"), (obj, msg) => log.warn(obj, msg));
  }
  return { pendingNotesQueue, pendingNotesNotice, inbox, runningAgents, detachRunningAgents };
}
