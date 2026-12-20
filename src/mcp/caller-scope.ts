import { config } from "../config.js";
import type { Agent } from "../agent.js";
import { groupKeyFor, privateMemoryBarFor, type PrivateMemoryBar } from "../agent/private-memory-guard.js";
import { isGroupSessionKey } from "../sessions/keys.js";
import { ownerSessionKey } from "../owner.js";
import { resolveGroupPolicy } from "../permissions/group-policy.js";
import type { AskOwner } from "./subsession-tools.js";

/**
 * Who a session's tomo-internal tools act for, built once per session and
 * handed to each tool group's builder.
 *
 * The key alone is not the caller's scope: a summoned group's turn runs on
 * the owner's dm: key, so the methods here are resolved per tool call through
 * the agent's turn audience registry. The plain fields are decided when the
 * session's tool list is built.
 */
export interface CallerScope {
  agent: Agent;
  /** The session the tools are built for. */
  key: string;
  /** The owner's own DM session: the only one that gets Tomo's home. */
  ownerSession: boolean;
  /**
   * A `groupFullAccess` group's own session (permissions/group-policy.ts): it
   * gets the owner's tools, which its turns use while `fullAccessTurn` holds.
   * Decided once, like `ownerSession`: the config is read at start.
   */
  fullAccessSession: boolean;
  /**
   * A group's own session with `subsessions` on in its policy (permissions/group-policy.ts):
   * the sub-session tools, scoped to the group. Listed from the session's start;
   * whether a call may use them is read on the call (`Agent.groupTaskScope`).
   */
  taskGroupSession: boolean;
  /** The turn in flight belongs to a `groupFullAccess` group (Agent.fullAccessGroup): nothing is barred, and it counts as the owner's own below. */
  fullAccessTurn: () => boolean;
  /**
   * Is the turn in flight this session's own? Resolved per tool call: the
   * server is built once per live session, but a dm: session's audience
   * changes turn to turn while a group is summoned into it. False for a
   * summoned-group turn (unless the group is in `groupFullAccess`) and for a
   * mixed batch.
   */
  isOwnAudience: () => boolean;
  /** The key the schedule and todo tools work under: the turn's scope, or this session's own for a full-access turn. */
  scheduleScope: () => string;
  /** The private-memory bar on the turn in flight (`privateMemoryBarFor`), null when none. */
  barFor: () => PrivateMemoryBar | null;
  /**
   * The one group a barred turn belongs to (as for request_permission), or
   * undefined: a batch spanning several chats.
   */
  groupOf: (bar: PrivateMemoryBar) => string | undefined;
  /**
   * A call a group turn may not make by itself, put to the owner (in full
   * only privately, PermissionBroker.requestAction). Judged by the group the
   * turn belongs to, also when it runs on the owner's dm: session. Undefined
   * when no single group can be asked: the caller's own refusal stands.
   */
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
    if (result.status === "denied") return { content: [{ type: "text" as const, text: `${request.tool} was not run: ${result.reason}` }], isError: true };
    const pending = result.status === "pending" ? result : undefined;
    return { content: [{ type: "text" as const, text: JSON.stringify({
      status: "pending_owner", id: pending?.id, code: pending?.code,
      note: `A group turn cannot make this call by itself, so it was put to the owner as a permission request${pending?.note ? ` (${pending.note})` : ""}. This turn belongs to a group, so the group's permissions apply, even if it runs in the owner's private session. The owner sees the whole call privately; the group sees only that something of this kind waits for them (request ${pending?.code}). Nothing has been done yet. If they allow it, the harness makes the call exactly as you asked and a <tomo-event type="permission"> brings you the result; if not, that event says so. Do not call it again or wait: say you asked the owner, without repeating what the call contains in the group, and end the turn.`,
    }) }] };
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
