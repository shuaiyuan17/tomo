import { audienceSwitchNote, TurnAudienceRegistry, type OwnerTurnMessage, type TurnOrigin, type TurnSender } from "./audience.js";
import { SubagentAudiences } from "./subagent-audiences.js";
import { isDmSessionKey, isTaskSessionKey } from "../sessions/keys.js";
import { BUILT_IN_MCP_SERVER } from "../permissions/policy-config.js";
import type { ToolCall } from "../runtime/tool-gate.js";
import type { UserTurnRequest } from "./agent-turn-types.js";
import { log } from "../logger.js";

export interface TurnScopeDeps {
  subagentAudiencesPath: string;
  ownerEquivalent: (groupKey: string) => boolean;
  groupTitle: (groupKey: string) => string | undefined;
}

/**
 * Per-turn live state owned by the agent: active turn audiences, subagent
 * attribution, in-flight web requests, audience-switch history, and main-thread
 * MCP call attribution (`passSender`).
 */
export class TurnScope {
  readonly turnAudiences: TurnAudienceRegistry;
  readonly subagentAudiences: SubagentAudiences;
  /** Web requests whose turns are in flight per session. Several when owner
   *  browser input joined a running turn (#382); provider batching never
   *  steers into a session while this holds any. */
  private readonly webRequestIds = new Map<string, Set<string>>();
  // Last inbound audience per dm: session ("dm" or a raw group key). With
  // summoning, one session interleaves private and group traffic — this is
  // how the harness detects the hop and reminds the model the audience changed.
  private readonly lastAudiences = new Map<string, string>();
  /** MCP calls the session's own thread made, by the CLI's id, until a `passSender` server asks (soleSender). */
  private readonly mainThreadCalls = new Map<string, Set<string>>();
  private readonly deps: TurnScopeDeps;

  constructor(deps: TurnScopeDeps) {
    this.deps = deps;
    this.turnAudiences = new TurnAudienceRegistry((key, audiences) => this.subagentAudiences.noteGroupTurn(key, audiences));
    this.subagentAudiences = new SubagentAudiences({
      path: deps.subagentAudiencesPath,
      liveAudiences: (key) => this.turnAudiences.liveAudiences(key),
      ownerEquivalent: deps.ownerEquivalent,
    });
  }

  /** A summon persisted from before this start: the owner's session may hold agents of its group. */
  noteInitialSummons(ownerKey: string, summonKeys: readonly string[]): void {
    this.subagentAudiences.noteGroupTurn(ownerKey, summonKeys);
  }

  hasWebRequests(key: string): boolean {
    return this.webRequestIds.has(key);
  }

  lastAudience(key: string): string | undefined {
    return this.lastAudiences.get(key);
  }

  /**
   * Run a user turn with its web request id and audience registered for the
   * duration of `run`. Registered per TURN, not per session: turns overlap
   * under steering, and a per-key slot would let the second cleanup unscope
   * the first.
   */
  async withUserTurn<T>(
    req: Pick<UserTurnRequest, "key" | "audiences" | "origins" | "ownerMessages" | "senders" | "webRequestId">,
    run: () => Promise<T>,
  ): Promise<T> {
    if (req.webRequestId) {
      const requests = this.webRequestIds.get(req.key) ?? new Set<string>();
      requests.add(req.webRequestId);
      this.webRequestIds.set(req.key, requests);
    }
    const turnId = this.turnAudiences.begin(req.key, req.audiences, req.origins, req.ownerMessages, req.senders);
    try {
      return await run();
    } finally {
      this.turnAudiences.end(req.key, turnId);
      if (req.webRequestId) {
        const requests = this.webRequestIds.get(req.key);
        requests?.delete(req.webRequestId);
        if (!requests?.size) this.webRequestIds.delete(req.key);
      }
    }
  }

  /** Audience-switch prefix for a dm session turn (see agent/audience.ts).
   *  Updates tracking state; returns "" when the audience didn't change. */
  noteAudienceSwitch(key: string, audiences: string[]): string {
    if (!isDmSessionKey(key) || audiences.length === 0) return "";
    const prev = this.lastAudiences.get(key);
    this.lastAudiences.set(key, audiences[audiences.length - 1]);
    const note = audienceSwitchNote(prev, audiences, (a) => this.audienceLabel(a));
    return note ? `${note}\n` : "";
  }

  /**
   * Undo noteAudienceSwitch for a turn that never ran (its steer was
   * declined or shared prompt was unavailable), so the turn it is queued as
   * gets the note instead. Only when no other turn has moved the session's
   * last audience since.
   */
  forgetAudienceSwitch(key: string, audiences: string[], before: string | undefined): void {
    if (!isDmSessionKey(key) || this.lastAudiences.get(key) !== audiences[audiences.length - 1]) return;
    if (before === undefined) this.lastAudiences.delete(key);
    else this.lastAudiences.set(key, before);
  }

  private audienceLabel(audience: string): string {
    if (audience === "dm") return "the private DM";
    const title = this.deps.groupTitle(audience);
    return title ? `the group "${title}" (${audience})` : `the group ${audience}`;
  }

  /** The turns a call on this session is judged by: those live on it, but for a group's subagent the turn that started it. */
  turnsFor(sessionKey: string, agentId: string | undefined): TurnAudienceRegistry {
    return (agentId !== undefined ? this.subagentAudiences.registryFor(sessionKey, agentId) : undefined) ?? this.turnAudiences;
  }

  /** The session key a session-scoped MCP tool should be judged against for
   *  the turn in flight. See TurnAudienceRegistry for why this is not simply
   *  `sessionKey`. */
  scopedCallerKey(sessionKey: string, agentId?: string): string {
    const scoped = this.turnsFor(sessionKey, agentId).scopedCallerKey(sessionKey);
    if (scoped !== sessionKey) {
      // Also fires for a background turn (cron, continuity, watch chat) that
      // happens to overlap a live summoned-group turn on this session: those
      // do not run through runUserTurn and so register no audience of their
      // own, and pick up the group's. Narrower than they would otherwise get,
      // never wider — but worth being able to see when a scheduled job
      // reports that it could not touch its own scheduled task.
      log.debug({ sessionKey, scopedTo: scoped }, "Session-scoped tool call narrowed to the turn's audience");
    }
    return scoped;
  }

  /**
   * Is the turn in flight the session's own — i.e. may tools read this
   * session's private surfaces?
   */
  isOwnAudienceTurn(sessionKey: string, agentId?: string): boolean {
    return this.turnsFor(sessionKey, agentId).isOwnAudienceTurn(sessionKey);
  }

  /** The owner's own messages in the turns live on this session (empty
   *  unless they are the owner's own): what task_message may attach. */
  turnOwnerMessages(sessionKey: string): OwnerTurnMessage[] {
    return this.turnAudiences.ownerMessages(sessionKey);
  }

  /** A session's side of `subagentAudiences`. None for a task: its one scope never changes. */
  subagentScope(sessionKey: string) {
    if (isTaskSessionKey(sessionKey)) return undefined;
    const gate = this.subagentAudiences.gate(sessionKey, (call) => call.kind === "mcp" && call.server === BUILT_IN_MCP_SERVER);
    return {
      gate: (call: ToolCall) => { this.noteMainThreadCall(sessionKey, call); return gate(call); },
      started: (agentId: string) => { this.subagentAudiences.started(sessionKey, agentId); },
      matched: (callId: string | undefined, agentId: string) => { this.subagentAudiences.matched(sessionKey, callId, agentId); },
      answered: (callId: string, failed: boolean) => { this.subagentAudiences.answered(sessionKey, callId, failed); },
    };
  }

  /** Why one of Tomo's own tools must not answer the call `callId` any more, or null (agent/subagent-audiences.ts). */
  ownToolRefusal(sessionKey: string, callId: string | undefined): string | null {
    return this.subagentAudiences.ownToolRefusal(sessionKey, callId);
  }

  /**
   * Who sent the turn live on this session, when exactly one person did and the
   * turn is the session's own audience's (TurnAudienceRegistry.soleSender).
   * What an MCP server with `passSender` is told on each call; resolved per call.
   */
  soleSender(sessionKey: string, callId: string | undefined): TurnSender | undefined {
    // Only a call the session's own thread made: a subagent may have been started by another turn, another sender.
    const own = this.mainThreadCalls.get(sessionKey);
    if (callId === undefined || !own?.delete(callId)) return undefined;
    return this.turnAudiences.soleSender(sessionKey);
  }

  /** Note an MCP call the session's own thread made (no subagent's), by the CLI's id; at most 100 per session. */
  private noteMainThreadCall(sessionKey: string, call: ToolCall): void {
    if (call.kind !== "mcp" || call.callId === undefined || call.caller?.agentId !== undefined) return;
    const own = this.mainThreadCalls.get(sessionKey) ?? new Set<string>();
    own.add(call.callId);
    if (own.size > 100) own.delete(own.values().next().value!);
    this.mainThreadCalls.set(sessionKey, own);
  }

  /**
   * The memory job the turn in flight on this session runs (`pass:<day>`,
   * `upkeep:<week>`), for the write ledger's origin; undefined for any other
   * turn, while an inbound turn runs beside it, and while the session has
   * background work running.
   */
  memoryOriginFor(sessionKey: string, hasBackgroundWork: boolean): string | undefined {
    const origin = this.turnAudiences.memoryRunOrigin(sessionKey);
    if (origin === undefined || hasBackgroundWork) return undefined;
    return origin;
  }

  /**
   * The chat the turn in flight on this session came in on, for a request that
   * must be answered where the owner is typing (`request_credential`). Null
   * for a cron, heartbeat or other background turn, and for a batch or
   * concurrent turns spanning more than one chat.
   */
  turnOrigin(sessionKey: string): TurnOrigin | null {
    return this.turnAudiences.turnOrigin(sessionKey) ?? null;
  }
}
