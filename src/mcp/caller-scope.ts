import { config } from "../config.js";
import type { Agent } from "../agent.js";
import { groupKeyFor, privateMemoryBarFor, type PrivateMemoryBar } from "../agent/private-memory-guard.js";
import { isGroupSessionKey } from "../sessions/keys.js";
import { ownerSessionKey } from "../owner.js";
import { resolveGroupPolicy } from "../permissions/group-policy.js";
import { textResult } from "./define-tool.js";
import type { AskOwner } from "./subsession-tools.js";

/**
 * Who a session's tomo-internal tools act for. The key alone is not the
 * scope: a summoned group's turn runs on the owner's dm: key, so the methods
 * resolve per call through the turn audience registry; the plain fields are
 * fixed when the tool list is built.
 */
export interface CallerScope {
  agent: Agent;
  /** The session the tools are built for. */
  key: string;
  /** The owner's own DM session: the only one that gets Tomo's home. */
  ownerSession: boolean;
  /** A `groupFullAccess` group's own session: it gets the owner's tools, used while `fullAccessTurn` holds. */
  fullAccessSession: boolean;
  /** A group's own session with `subsessions` on: listed from the start, each call checked (`Agent.groupTaskScope`). */
  taskGroupSession: boolean;
  /** The turn in flight belongs to a `groupFullAccess` group (Agent.fullAccessGroup): nothing is barred, and it counts as the owner's own below. */
  fullAccessTurn: () => boolean;
  /** Per call. False for a summoned group's turn (unless `groupFullAccess`) and a mixed batch. */
  isOwnAudience: () => boolean;
  /** The key the schedule and todo tools work under: the turn's scope, or this session's own for a full-access turn. */
  scheduleScope: () => string;
  /** The private-memory bar on the turn in flight (`privateMemoryBarFor`), null when none. */
  barFor: () => PrivateMemoryBar | null;
  /** Undefined for a batch spanning several chats. */
  groupOf: (bar: PrivateMemoryBar) => string | undefined;
  /** Judged by the turn's group, also on the owner's session; undefined when no single group can be asked. */
  askOwner: AskOwner;
}

export function callerScope(agent: Agent, key: string): CallerScope {
  const fullAccessTurn = (): boolean => agent.fullAccessGroup(key) !== undefined;
  const isOwnAudience = (): boolean => agent.isOwnAudienceTurn(key) || fullAccessTurn();
  const fullAccessSession = resolveGroupPolicy(key, config).own.ownerEquivalent;
  const barFor = () => privateMemoryBarFor(isGroupSessionKey(key), isOwnAudience, fullAccessTurn);
  const groupOf = (bar: PrivateMemoryBar) => groupKeyFor(bar, key, () => agent.scopedCallerKey(key));
  /** Undefined for the owner's own turn, or a batch spanning several chats. */
  const askingGroup = (): string | undefined => {
    const bar = barFor();
    return bar ? groupOf(bar) : undefined;
  };
  const askOwner: AskOwner = async (request, run) => {
    const groupKey = askingGroup();
    if (!groupKey || !agent.mayAskOwner(key, groupKey)) return undefined;
    const result = await agent.permissionBroker.requestAction({ sessionKey: key, groupKey, ...request, run });
    if (result.status === "denied") return textResult(`${request.tool} was not run: ${result.reason}`, true);
    const pending = result.status === "pending" ? result : undefined;
    return textResult(JSON.stringify({
      status: "pending_owner", id: pending?.id, code: pending?.code,
      note: `A group turn cannot make this call by itself, so it was put to the owner as a permission request${pending?.note ? ` (${pending.note})` : ""}. This turn belongs to a group, so the group's permissions apply, even if it runs in the owner's private session. The owner sees the whole call privately; the group sees only that something of this kind waits for them (request ${pending?.code}). Nothing has been done yet. If they allow it, the harness makes the call exactly as you asked and a <tomo-event type="permission"> brings you the result; if not, that event says so. Do not call it again or wait: say you asked the owner, without repeating what the call contains in the group, and end the turn.`,
    }));
  };
  return {
    agent,
    key,
    ownerSession: !!config.owner && key === ownerSessionKey(config.owner),
    fullAccessSession,
    taskGroupSession: !fullAccessSession && resolveGroupPolicy(key, config).tasks,
    fullAccessTurn,
    isOwnAudience,
    scheduleScope: () => (fullAccessTurn() ? key : agent.scopedCallerKey(key)),
    barFor,
    groupOf,
    askOwner,
  };
}
