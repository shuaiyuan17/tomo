import { join } from "node:path";
import type { Channel } from "../channels/types.js";
import { config } from "../config.js";
import { ownerT } from "../i18n/index.js";
import { log } from "../logger.js";
import { ownerSessionKey } from "../owner.js";
import { OwnerRouter } from "../router.js";
import { SessionStore } from "../sessions/index.js";
import { dmSessionKeyForIdentity, isGroupSessionKey, rawSessionKey, spaceIdFromSessionKey } from "../sessions/keys.js";
import { SummonStore } from "../sessions/summon-store.js";
import type { SpaceStore } from "../spaces/store.js";
import { formatTomoEvent, neutralizeTomoEventTags } from "../tomo-event.js";
import { setMemoryGroupLabels } from "../workspace/index.js";
import { groupMemoryDir } from "../workspace/memory-index.js";
import { MIXED_AUDIENCE_KEY } from "./audience.js";
import { DurableInbox, LEGACY_INBOX_FILENAME } from "./durable-inbox.js";
import type { OwnerAdoption } from "./owner-adoption.js";
import { PendingNotesNotice } from "./pending-notes-notice.js";
import type { PendingNotesQueue } from "./pending-notes-queue.js";
import { RunningAgentsLedger } from "./running-agents-ledger.js";
import type { TurnScope } from "./turn-scope.js";

/**
 * Opening what the agent's parts are built on (agent/agent-parts.ts): the
 * session store, the durable inbox, the running-agents ledger, the router with
 * the summons the last run left; each reads or writes disk when called. And
 * the pending notes quarantine notice, which only installs a hook.
 */

/** The session store; the owner's memory files list names each group's folder by its chat title from it. */
export function openSessionStore(): SessionStore {
  const sessions = new SessionStore(config.sessionsDir, config.historyLimit, config.sdkSessionsDir, { dbPath: config.dbPath, dbMaintenance: true });
  setMemoryGroupLabels((dir) => {
    for (const entry of sessions.listAllSessions()) {
      if (entry.chatTitle && isGroupSessionKey(entry.channelKey) && groupMemoryDir(entry.channelKey) === dir) return entry.chatTitle;
    }
    return undefined;
  });
  return sessions;
}

/** The router, with the summons the last run left and the summon hooks it calls back. */
export function openRouter(parts: {
  sessions: SessionStore;
  turnScope: TurnScope;
  ownerAdoption: OwnerAdoption;
  spaces: SpaceStore;
  pendingNotesQueue: PendingNotesQueue;
  getChannel(name: string): Channel | undefined;
  /** Whether a group's policy still allows its summon (asked per group message). */
  summonAllowed(groupKey: string): boolean;
}): OwnerRouter {
  const { sessions, turnScope, ownerAdoption, spaces, pendingNotesQueue, getChannel, summonAllowed } = parts;
  const summons = new SummonStore(join(config.tomoHome, "data", "summons.json"), config.summonExpiryMinutes * 60_000);
  // A summon from before this start: the owner's session may hold agents of its group (of an unknown one, when the file is unreadable).
  if (config.owner) turnScope.noteInitialSummons(ownerSessionKey(config.owner), summons.isUnreadable() ? [MIXED_AUDIENCE_KEY] : summons.keys());
  const router = new OwnerRouter(config.owner, sessions, config.channelAllowlists, summons,
    (from, to) => ownerAdoption.adoptLegacySession(from, to), summonAllowed);
  router.spaceExists = (key) => {
    const id = spaceIdFromSessionKey(key);
    try { return id !== undefined && spaces.get(id) !== undefined; } catch { return false; }
  };
  // A summon lapsed from inactivity (lazy-detected by the router). The dm
  // session is always told, so its "summoned" context is cleared; the group
  // hears of it only when the lapse was caught while routing a real group
  // message (`notifyGroup`), not on a read from `/summon`, `/status` or
  // `/dismiss`.
  router.onSummonExpired = (channelName, chatId, identity, notifyGroup) => {
    const rawKey = rawSessionKey(channelName, chatId);
    const groupLabel = sessions.getEntry(rawKey)?.chatTitle ?? rawKey;
    pendingNotesQueue.queueNote(dmSessionKeyForIdentity(identity), formatTomoEvent("summon-expired",
      `Your summon into the group "${neutralizeTomoEventTags(groupLabel)}" expired after inactivity — its messages no longer reach this session; the group's own Tomo session has taken back over.`,
      { name: rawKey }));
    if (!notifyGroup) return;
    const channel = getChannel(channelName);
    if (!channel) return;
    channel.send({ chatId, text: ownerT("notices")("group.summonExpired") })
      .catch((err) => log.warn({ err, channel: channelName, chatId }, "Could not post summon expiry notice"));
  };
  return router;
}

/** The notice about a moved-aside pending notes file, told whenever the store moves one aside. */
export function quarantineNotice(sessions: SessionStore, host: Pick<ConstructorParameters<typeof PendingNotesNotice>[0], "notifyOwner" | "hasOwner" | "stopping" | "sessionsDir">): PendingNotesNotice {
  const notice = new PendingNotesNotice({
    quarantined: () => sessions.quarantinedPendingNotes(),
    clear: (asides) => sessions.clearQuarantinedPendingNotes(asides),
    ...host,
  });
  sessions.onPendingNotesQuarantined = () => notice.tell();
  return notice;
}

export function openInbox(): DurableInbox | undefined {
  if (!config.inbox) return undefined;
  try {
    return new DurableInbox({ dbPath: config.dbPath, legacyPath: join(config.tomoHome, "data", LEGACY_INBOX_FILENAME) });
  } catch (err) {
    log.error({ err }, "Durable inbox unavailable; inbound messages are held in memory only");
    return undefined;
  }
}

/** With `config.interruptedAgents` off its file is discarded. */
export function openRunningAgents(sessions: SessionStore): RunningAgentsLedger | undefined {
  const path = join(config.tomoHome, "data", "running-agents.json");
  if (!config.interruptedAgents) {
    RunningAgentsLedger.discard(path, (obj, msg) => log.warn(obj, msg));
    return undefined;
  }
  try {
    return new RunningAgentsLedger({
      path,
      resolveTranscriptPath: (sessionKey, taskId) => {
        const sdkSessionId = sessions.getSdkSessionId(sessionKey);
        return sdkSessionId ? join(config.sdkSessionsDir, sdkSessionId, "subagents", `agent-${taskId}.jsonl`) : undefined;
      },
      warn: (obj, msg) => log.warn(obj, msg),
      autoResume: config.interruptedAgentsAutoResume,
    });
  } catch (err) {
    log.warn({ err }, "Running-agents ledger unavailable; interrupted subagents will not be reported after a restart");
    return undefined;
  }
}
