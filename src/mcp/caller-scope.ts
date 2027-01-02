import { config } from "../config.js";
import { isRecord } from "../is-record.js";
import { groupKeyFor, privateMemoryBarFor, type PrivateMemoryBar } from "../agent/private-memory-guard.js";
import type { LiveSessionManager } from "../agent/live-session-manager.js";
import type { OwnerQuestions } from "../agent/owner-questions.js";
import type { ProactiveSendService } from "../agent/proactive-send.js";
import type { SessionAccess } from "../agent/session-access.js";
import type { SubsessionService } from "../agent/subsessions/service.js";
import type { TurnScope } from "../agent/turn-scope.js";
import type { CredentialBroker } from "../credentials/broker.js";
import type { PermissionBroker } from "../permissions/broker.js";
import type { TakeoverService } from "../browser-takeover/service.js";
import type { SessionStore } from "../sessions/store.js";
import type { OwnerText } from "../i18n/index.js";
import { isGroupSessionKey } from "../sessions/keys.js";
import { ownerSessionKey } from "../owner.js";
import { resolveGroupPolicy } from "../permissions/group-policy.js";
import { textResult } from "./define-tool.js";
import { OWN_THREAD_CALL } from "../runtime/types.js";
import type { ProjectMessages } from "../agent/project-messages.js";
import type { ProjectNotes } from "../agent/project-notes.js";
import type { TomoSettings } from "../settings/tomo-settings.js";
import type { ProjectPeers } from "../agent/project-peers.js";
import type { AskOwner } from "./subsession-tools.js";

/** What Tomo's own tools are built from: the daemon's collaborators, each narrowed to what the tools call (`toolPorts` in agent/agent-parts.ts). */
export interface TomoToolPorts {
  /** What a session's turn may reach. */
  access: Pick<SessionAccess, "barredGroupAccess" | "fullAccessGroup" | "groupTaskScope" | "isPrivateMemoryBarred" | "mayAskOwner" | "taskToolsDenied">;
  /** Who the turns in flight on a session are for. */
  turns: Pick<TurnScope, "hasOwnerMessage" | "isOwnAudienceTurn" | "liveGroups" | "ownerStartedAt" | "ownerMessageSeqs" | "ownToolRefusal" | "scopedCallerKey" | "takeMainThreadCall" | "turnOrigin">;
  /** The owner's own turn on their DM on the full prompt: the one that searches group chats and reads memory check findings. */
  ownerFullPromptTurn: (key: string) => boolean;
  /** The ledger origin of a write on this session that is not a message's turn (`TurnScope.memoryOriginFor`, judged with the session's background work). */
  memoryOriginFor: (key: string) => string | undefined;
  /** `lcm_rollup` wrote a session's daily block for this local day (memory/missed-pass.ts). */
  dailyRolledUp: (key: string, day: string) => void;
  send: Pick<ProactiveSendService, "delegateToSession" | "editSentMessage" | "listSessionCatalog" | "postToFeed" | "reactToMessage" | "renameGroupChat" | "sendToSession" | "unsendMessage">;
  sessions: Pick<SessionStore, "getSdkSessionId" | "listAllSessions" | "readTranscriptRange" | "recallTranscript" | "searchTranscript">;
  /** The rollup gate's reservations (lcm_rollup). */
  compact: Pick<LiveSessionManager, "finishCompact" | "reserveCompact">;
  subsessions: SubsessionService | undefined;
  /** The owner's projects, as their main conversation reaches them (agent/project-messages.ts). */
  projects: Pick<ProjectMessages, "create" | "list" | "read" | "send">;
  /** A project's notes for the main conversation, and its one answer to each (agent/project-notes.ts). */
  projectNotes: Pick<ProjectNotes, "reply" | "toMain">;
  /** The owner's everyday settings (settings/tomo-settings.ts). */
  settings: Pick<TomoSettings, "change" | "list">;
  /** A project's messages for another (agent/project-peers.ts). */
  projectPeers: Pick<ProjectPeers, "send">;
  /** ask_owner (agent/owner-questions.ts). */
  questions: Pick<OwnerQuestions, "ask">;
  permissionBroker: PermissionBroker;
  /** The owner's private chat only, never a group; false when nothing was sent. */
  notifyOwner: (text: OwnerText) => Promise<boolean>;
  credentialBroker: CredentialBroker | null;
  /** `browser_takeover`; absent where there is no web UI to take over in. */
  takeover?: TakeoverService;
}

/** The CLI's id of the call, which it puts into an MCP request's `_meta`. */
export function callIdOf(extra: unknown): string | undefined {
  const meta = isRecord(extra) ? extra._meta : undefined;
  const id = isRecord(meta) ? meta["claudecode/toolUseId"] : undefined;
  return typeof id === "string" ? id : undefined;
}

/** Did the session's own thread make this call, and no subagent? Asked once per call: the id is not good for a second. */
export function ownThreadCall(turns: Pick<TurnScope, "takeMainThreadCall">, key: string, extra: unknown): boolean {
  return extra === OWN_THREAD_CALL || turns.takeMainThreadCall(key, callIdOf(extra));
}

/**
 * Who a session's tomo-internal tools act for. The key alone is not the
 * scope: a summoned group's turn runs on the owner's dm: key, so the methods
 * resolve per call through the turn audience registry; the plain fields are
 * fixed when the tool list is built.
 */
export interface CallerScope extends TomoToolPorts {
  /** The session the tools are built for. */
  key: string;
  /** The owner's own DM session: the only one that gets Tomo's home. */
  ownerSession: boolean;
  /** A `groupFullAccess` group's own session: it gets the owner's tools, used while `fullAccessTurn` holds. */
  fullAccessSession: boolean;
  /** A group's own session with `subsessions` on: listed from the start, each call checked (`SessionAccess.groupTaskScope`). */
  taskGroupSession: boolean;
  /** The turn in flight belongs to a `groupFullAccess` group (SessionAccess.fullAccessGroup): nothing is barred, and it counts as the owner's own below. */
  fullAccessTurn: () => boolean;
  /** Per call. False for a summoned group's turn (unless `groupFullAccess`) and a mixed batch. */
  isOwnAudience: () => boolean;
  /** The key the schedule and todo tools work under: the turn's scope, or this session's own for a full-access turn. */
  scheduleScope: () => string;
  /** The private-memory bar on the turn in flight (`privateMemoryBarFor`), null when none. */
  barFor: () => PrivateMemoryBar | null;
  /** Undefined for a batch spanning several chats. */
  groupOf: (bar: PrivateMemoryBar) => string | undefined;
  /** The owner's own DM, this call made by the session's own thread on a turn a message of the owner's is part of, no group in it. Asked once per call (`extra`: the tool handler's). */
  onOwnersMessage: (extra: unknown) => boolean;
  /**
   * As `onOwnersMessage`, and stricter: `startedAt`, the transcript seq of the
   * owner's message the turn began with; "joined" when they wrote into a turn
   * something else started. Undefined where `onOwnersMessage` is false. Asked
   * once per call, instead of it.
   */
  ownersTurn: (extra: unknown) => { startedAt: number } | "joined" | undefined;
  /** The owner's own DM, this call made by the session's own thread on a turn no group has a part in, whatever started it. Asked once per call. */
  onOwnThread: (extra: unknown) => boolean;
  /** Judged by the turn's group, also on the owner's session; undefined when no single group can be asked. */
  askOwner: AskOwner;
  /** `askOwner` for task_spawn, which can also be asked about for a turn several chats share, when each group in it may ask. */
  askOwnerToSpawn: AskOwner;
}

export function callerScope(ports: TomoToolPorts, key: string): CallerScope {
  const { access, turns, permissionBroker } = ports;
  const fullAccessTurn = (): boolean => access.fullAccessGroup(key) !== undefined;
  const isOwnAudience = (): boolean => turns.isOwnAudienceTurn(key) || fullAccessTurn();
  const fullAccessSession = resolveGroupPolicy(key, config).own.ownerEquivalent;
  const barFor = () => privateMemoryBarFor(isGroupSessionKey(key), isOwnAudience, fullAccessTurn);
  const groupOf = (bar: PrivateMemoryBar) => groupKeyFor(bar, key, () => turns.scopedCallerKey(key));
  /** Undefined for the owner's own turn, or a batch spanning several chats. */
  const askingGroup = (): string[] | undefined => {
    const bar = barFor();
    const groupKey = bar ? groupOf(bar) : undefined;
    return groupKey ? [groupKey] : undefined;
  };
  // A subagent may have been started by a turn the owner had no part in: a call not known to be the thread's own counts as one.
  const onOwnThread = (extra: unknown): boolean => ownerSession && turns.isOwnAudienceTurn(key)
    && ownThreadCall(turns, key, extra);
  const askingAs = (askingGroups: () => string[] | undefined): AskOwner => async (request, run) => {
    const [groupKey, ...otherGroups] = askingGroups() ?? [];
    // Judged with the limits of every group in the turn (barredGroupAccess).
    if (!groupKey || !access.mayAskOwner(key, groupKey)) return undefined;
    const result = await permissionBroker.requestAction({ sessionKey: key, groupKey, ...(otherGroups.length > 0 ? { otherGroups } : {}), ...request, run });
    if (result.status === "denied") return textResult(`${request.tool} was not run: ${result.reason}`, true);
    const pending = result.status === "pending" ? result : undefined;
    return textResult(JSON.stringify({
      status: "pending_owner", id: pending?.id, code: pending?.code,
      note: `A group turn cannot make this call by itself, so it was put to the owner as a permission request${pending?.note ? ` (${pending.note})` : ""}. ${otherGroups.length > 0 ? "Several groups have a part in this turn, so their permissions apply, even if it runs in the owner's private session. The owner sees the whole call privately; the groups were told nothing." : `This turn belongs to a group, so the group's permissions apply, even if it runs in the owner's private session. The owner sees the whole call privately; the group sees only that something of this kind waits for them (request ${pending?.code}).`} Nothing has been done yet. If they allow it, the harness makes the call exactly as you asked and a <tomo-event type="permission"> brings you the result; if not, that event says so. Do not call it again or wait: say you asked the owner, without repeating what the call contains in the group, and end the turn.`,
    }));
  };
  const ownerSession = !!config.owner && key === ownerSessionKey(config.owner);
  return {
    ...ports,
    key,
    ownerSession,
    fullAccessSession,
    taskGroupSession: !fullAccessSession && resolveGroupPolicy(key, config).tasks,
    fullAccessTurn,
    isOwnAudience,
    scheduleScope: () => (fullAccessTurn() ? key : turns.scopedCallerKey(key)),
    barFor,
    groupOf,
    onOwnersMessage: (extra) => onOwnThread(extra) && turns.hasOwnerMessage(key),
    ownersTurn: (extra) => {
      if (!onOwnThread(extra)) return undefined;
      const startedAt = turns.ownerStartedAt(key);
      if (startedAt !== undefined) return { startedAt };
      return turns.hasOwnerMessage(key) ? "joined" : undefined;
    },
    onOwnThread,
    askOwner: askingAs(askingGroup),
    askOwnerToSpawn: askingAs(() => askingGroup() ?? (barFor() ? turns.liveGroups(key) : undefined)),
  };
}
