import { audienceSwitchNote, MIXED_AUDIENCE_KEY, TurnAudienceRegistry, type TurnOrigin, type TurnSender } from "./audience.js";
import { SubagentAudiences } from "./subagent-audiences.js";
import { isDmSessionKey, isGroupSessionKey, isTaskSessionKey } from "../sessions/keys.js";
import { BUILT_IN_MCP_SERVER } from "../permissions/policy-config.js";
import type { ToolCall } from "../runtime/tool-gate.js";
import type { UserTurnRequest } from "./agent-turn-types.js";
import { log } from "../logger.js";
import { UNSENT_ORIGIN } from "../memory/origin.js";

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
   *  browser input joined a running turn; provider batching never steers into
   *  a session while this holds any. */
  private readonly webRequestIds = new Map<string, Set<string>>();
  // Last inbound audience per dm: session ("dm" or a raw group key). With
  // summoning, one session interleaves private and group traffic; this detects
  // the hop so the model is told the audience changed.
  private readonly lastAudiences = new Map<string, string>();
  /** MCP calls the session's own thread made, by the CLI's id, until one is asked about (takeMainThreadCall). */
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

  /** Run a user turn with its web request id and audience registered, per turn (turns overlap under steering). */
  async withUserTurn<T>(
    req: Pick<UserTurnRequest, "key" | "audiences" | "origins" | "senders" | "webRequestId">,
    run: (turnId: number) => Promise<T>,
  ): Promise<T> {
    if (req.webRequestId) {
      const requests = this.webRequestIds.get(req.key) ?? new Set<string>();
      requests.add(req.webRequestId);
      this.webRequestIds.set(req.key, requests);
    }
    const turnId = this.turnAudiences.begin(req.key, req.audiences, req.origins, req.senders);
    try {
      return await run(turnId);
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
    const latest = audiences.at(-1);
    if (!isDmSessionKey(key) || latest === undefined) return "";
    const prev = this.lastAudiences.get(key);
    this.lastAudiences.set(key, latest);
    const note = audienceSwitchNote(prev, audiences, (a) => this.audienceLabel(a));
    return note ? `${note}\n` : "";
  }

  /** Undo noteAudienceSwitch for a turn that never ran, so its requeued turn gets the note, unless another turn moved it since. */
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
      // overlaps a live summoned-group turn: it registers no audience of its
      // own and picks up the group's. Narrower, never wider, but worth seeing
      // when a scheduled job reports it could not touch its own task.
      log.debug({ sessionKey, scopedTo: scoped }, "Session-scoped tool call narrowed to the turn's audience");
    }
    return scoped;
  }

  /** Is the turn in flight the session's own, i.e. may tools read this session's private surfaces? */
  isOwnAudienceTurn(sessionKey: string, agentId?: string): boolean {
    return this.turnsFor(sessionKey, agentId).isOwnAudienceTurn(sessionKey);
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

  /** The turn's sole sender when it is the session's own audience (soleSender), told to `passSender` servers per call. */
  soleSender(sessionKey: string, callId: string | undefined): TurnSender | undefined {
    // Only a call the session's own thread made: a subagent may have been started by another turn, another sender.
    return this.takeMainThreadCall(sessionKey, callId) ? this.turnAudiences.soleSender(sessionKey) : undefined;
  }

  /** Did the session's own thread make this call? Once: the id is not good for a second. */
  takeMainThreadCall(sessionKey: string, callId: string | undefined): boolean {
    return callId !== undefined && this.mainThreadCalls.get(sessionKey)?.delete(callId) === true;
  }

  /** {@link TurnAudienceRegistry.hasOwnerMessage}. */
  hasOwnerMessage(sessionKey: string): boolean {
    return this.turnAudiences.hasOwnerMessage(sessionKey);
  }

  /** {@link TurnAudienceRegistry.ownerStartedAt}. */
  ownerStartedAt(sessionKey: string): number | undefined {
    return this.turnAudiences.ownerStartedAt(sessionKey);
  }

  /** {@link TurnAudienceRegistry.ownerMessageSeqs}. */
  ownerMessageSeqs(sessionKey: string): ReadonlySet<number> {
    return this.turnAudiences.ownerMessageSeqs(sessionKey);
  }

  /** The groups with a part in the turns live on this session; undefined when there is none, or one of them is not known. */
  liveGroups(sessionKey: string): string[] | undefined {
    const live = this.turnAudiences.liveAudiences(sessionKey) ?? [];
    const groups = live.filter((a) => isGroupSessionKey(a));
    return groups.length > 0 && !live.includes(MIXED_AUDIENCE_KEY) ? groups : undefined;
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
   * What the write ledger records a write on this session under when it is
   * not a message's: what the code that runs the turn registered, a memory
   * job or `UNSENT_ORIGIN` (a scheduled job, a heartbeat), and not beside
   * background work, whose subagents write through the same tools. Undefined
   * for every other turn, whoever started it: the turn is a message's.
   */
  memoryOriginFor(sessionKey: string, hasBackgroundWork: boolean): string | undefined {
    return hasBackgroundWork ? undefined : this.turnAudiences.memoryRunOrigin(sessionKey);
  }

  /** A turn nobody sent runs on this session until the returned function is called (TurnAudienceRegistry.beginUnsent). */
  beginUnsentTurn(sessionKey: string): () => void {
    const id = this.turnAudiences.beginUnsent(sessionKey);
    return () => this.turnAudiences.endUnsent(sessionKey, id);
  }

  /**
   * A turn on this session was handed the owner's own words in a note (a
   * message a restart cut short, one to a sub-session too old to deliver,
   * the mirror of what they told a sub-session): its writes may be what the
   * owner said, so a scheduled turn's are no longer `UNSENT_ORIGIN`.
   */
  messageWordsHandedTo(sessionKey: string): void {
    this.turnAudiences.dropMemoryRuns(sessionKey, UNSENT_ORIGIN);
  }

  /** The chat the turn in flight came in on (for `request_credential`); null for background turns and multi-chat batches. */
  turnOrigin(sessionKey: string): TurnOrigin | null {
    return this.turnAudiences.turnOrigin(sessionKey) ?? null;
  }
}
