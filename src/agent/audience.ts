import { formatTomoEvent } from "../tomo-event.js";

/** Audience identifier for an inbound message on a unified dm: session —
 *  "dm" for private messages, the raw "<channel>:<chatId>" key for (summoned)
 *  group messages. */
export function audienceOf(channelName: string, message: { isGroup?: boolean; chatId: string }): string {
  return message.isGroup ? `${channelName}:${message.chatId}` : "dm";
}

/**
 * Note injected when a dm session's inbound audience changes (private DM ↔
 * summoned group, or between two summoned groups). The per-message
 * [group ...] tags say where each message came FROM; this says the audience
 * CHANGED — the moment when tone or private context is most likely to be
 * carried across by mistake. Returns "" when nothing changed.
 *
 * `audiences` lists this turn's inbound audiences in order (one entry for a
 * single message; several for a coalesced batch, which can mix audiences).
 */
export function audienceSwitchNote(
  prev: string | undefined,
  audiences: string[],
  label: (audience: string) => string,
): string {
  if (audiences.length === 0) return "";
  const distinct = [...new Set(audiences)];
  if (distinct.length > 1) {
    return formatTomoEvent(
      "audience",
      `Audience check — the messages below span ${distinct.map(label).join(" and ")}. Mind each message's tag when replying; group replies only via send_message${distinct.includes("dm") ? ", the private DM's in plain text" : ""}.`,
      { name: "check" },
    );
  }
  if (prev === undefined || distinct[0] === prev) return "";
  // Back to the private DM from a summoned group: the summon reminder on the
  // group's turn said "reply NO_REPLY", and when this message is steered into
  // that very turn the model may still be following it. Plain text is how the
  // owner is answered, and a message ending in NO_REPLY is not sent.
  const toDm = distinct[0] === "dm"
    ? " Answer this one in plain text (it goes to the private DM), not ending in NO_REPLY."
    : "";
  return formatTomoEvent(
    "audience",
    `Audience switched — the previous message in this session was from ${label(prev)}; this one is from ${label(distinct[0])}. Re-anchor tone and privacy to the new audience.${toDm}`,
    { name: "switch" },
  );
}

/**
 * Stand-in caller key for a turn whose inbound messages span more than one
 * audience (a coalesced batch mixing the owner's DM with a summoned group, or
 * two summoned groups). It matches no session and no job, so every
 * session-scoped tool refuses rather than picking one of the audiences and
 * granting the widest scope on the riskiest turn.
 *
 * Not a valid session key by construction — the leading NUL cannot occur in a
 * channel name or a chat id.
 */
export const MIXED_AUDIENCE_KEY = "\u0000mixed-audience";

/**
 * The session key a session-scoped tool should be judged against, given the
 * session a turn runs on and that turn's inbound audiences.
 *
 * Normally the session key. NOT for a summoned group: its messages run on the
 * owner's `dm:` session, so every participant is steering a session whose key
 * says "the owner's private DM", and handing that key to a scoped tool gives
 * the group the owner's own scope.
 *
 * - non-`dm:` session → itself, unchanged.
 * - no audiences → the session. A cron, LCM or other background turn the
 *   owner owns outright.
 * - one audience → `dm` means the owner; a group key means that group.
 * - more than one → fail closed. A coalesced batch can mix the owner's DM
 *   with several summoned groups, and no single key is right for all of them;
 *   picking one would grant the WIDEST scope on exactly the turn where a
 *   group's text is in the prompt.
 */
export function scopedCallerKeyFor(sessionKey: string, audiences: readonly string[] | undefined): string {
  if (!sessionKey.startsWith("dm:")) return sessionKey;
  if (!audiences || audiences.length === 0) return sessionKey;
  const distinct = [...new Set(audiences)];
  if (distinct.length > 1) return MIXED_AUDIENCE_KEY;
  return distinct[0] === "dm" ? sessionKey : distinct[0];
}

/**
 * The audience a turn STARTED on one session must carry when it is dispatched
 * onto ANOTHER session — `send_message(mode: "delegate")`, and the handoff of
 * a group's background turn into the summoning `dm:` session.
 *
 * A delegated turn runs with `source: "cron"` on the target session, so
 * without this it registered nothing and every session-scoped tool it called
 * resolved against the TARGET's session key. A participant in a summoned group
 * could therefore say "ask your other conversation to list and remove the
 * clinic reminders": the group turn is scoped to the group, but the turn it
 * spawns on `dm:<owner>` was the owner. The scope has to travel with the
 * request, not be re-derived from wherever it lands.
 *
 * Returns the audience list to register for the dispatched turn, or
 * `undefined` when the caller's own audience is unattributable (MIXED) — the
 * delegate is refused rather than run under a guessed one, same fail-closed
 * rule as `scopedCallerKeyFor`.
 *
 * - caller is a `dm:` session speaking privately → `["dm"]`: the owner, who
 *   keeps their own scope wherever the turn lands.
 * - caller is a `dm:` session carrying a summoned group → `[<group key>]`:
 *   the group travels with the request, so the delegated turn stays
 *   group-scoped even on the owner's own session key.
 * - caller IS a raw group/chat session → `[<its own key>]`, for the same
 *   reason: any participant can steer it.
 */
export function originAudienceFor(
  callerSessionKey: string,
  audiences: readonly string[] | undefined,
): string[] | undefined {
  const scoped = scopedCallerKeyFor(callerSessionKey, audiences);
  if (scoped === MIXED_AUDIENCE_KEY) return undefined;
  // `scoped === callerSessionKey` means "no narrowing happened" — which on a
  // `dm:` key is the owner's private audience, and on a raw key is the chat
  // itself. The distinction matters: registering "dm" for a raw group caller
  // would hand the group the target session's own scope.
  return [scoped === callerSessionKey && callerSessionKey.startsWith("dm:") ? "dm" : scoped];
}

/** The chat one inbound message came in on. */
export interface TurnOrigin {
  channelName: string;
  chatId: string;
}

/**
 * A message the owner wrote, as the harness received it: what a session may
 * attach when it passes something on (task_message), so the receiver gets the
 * owner's own words, never the model's retelling of them.
 */
export interface OwnerTurnMessage {
  text: string;
  /** Unix ms, as the channel gave it. */
  at: number;
  /** The channel it came in on (imessage, telegram, web). */
  channel: string;
}

/**
 * Who sent one inbound message, as tomo resolved it: the channel and the
 * sender id the channel gave (never anything from the message's text), and
 * the person the people registry binds that handle to, if any. What an MCP
 * server that opted in is told on each call (`tomo/sender`).
 */
export interface TurnSender {
  channel: string;
  id: string;
  person?: string;
}

/**
 * Which turns are live on which session, and therefore what a session-scoped
 * MCP tool should be judged against right now.
 *
 * Per TURN, not per session key. With `steering` on (the default)
 * `InboundBatcher` dispatches a drain outside the per-session queue whenever a
 * live session is busy, so two `runUserTurn` calls run concurrently on one
 * key. A single slot per key let the second turn's cleanup clear the first
 * turn's audience, after which the resolver fell back to the session key —
 * handing a summoned group the owner's DM scope, the exact hole the scoping
 * exists to close.
 *
 * Deliberately NOT `AsyncLocalStorage`. Tool handlers are invoked by the SDK
 * across a transport boundary, so the async context of the caller that started
 * the turn is not guaranteed to reach them; a scheme whose safety depends on
 * that propagation is a scheme that fails open when it stops holding. Taking
 * the union of every live turn's audiences needs no attribution at all: when
 * concurrent turns agree the answer is unambiguous, and when they disagree
 * `scopedCallerKeyFor` already fails closed.
 */
export class TurnAudienceRegistry {
  private live = new Map<string, Map<number, string[]>>();
  /** The chats each live turn's messages came in on (inbound turns only). */
  private origins = new Map<number, TurnOrigin[]>();
  /** The owner's own messages each live turn carries (inbound turns only). */
  private owner = new Map<number, OwnerTurnMessage[]>();
  /** Who sent each live turn's messages, one per message (inbound turns only). */
  private senders = new Map<number, TurnSender[]>();
  /**
   * Background turns running a memory job (the rollup nudge that carries the
   * daily pass or the weekly upkeep), per session: id → the ledger origin
   * (`pass:<day>`, `upkeep:<week>`). Kept apart from `live`: such a turn
   * registers no audience (it is the owner's outright), and registering one
   * would read as unattributable.
   */
  private memoryRuns = new Map<string, Map<number, string>>();
  /** Turns nobody sent (a cron job, a heartbeat, continuity), per session: while one runs, the session's turns have no sole sender. */
  private unsent = new Map<string, Set<number>>();
  private nextId = 1;

  /** `onBegin`: told of each turn as it is registered. */
  constructor(private readonly onBegin?: (sessionKey: string, audiences: readonly string[] | undefined) => void) {}

  /** Register a turn. Returns the id to pass to `end`. `origins`: the chat of
   *  each inbound message, for a turn the owner (or a group) is typing in.
   *  `ownerMessages`: the owner's own messages in it (private DM ones only). */
  begin(sessionKey: string, audiences: readonly string[] | undefined, origins?: readonly TurnOrigin[], ownerMessages?: readonly OwnerTurnMessage[], senders?: readonly TurnSender[]): number {
    this.onBegin?.(sessionKey, audiences);
    const id = this.nextId++;
    if (senders?.length) this.senders.set(id, senders.map((s) => ({ ...s })));
    if (origins?.length) this.origins.set(id, origins.map((o) => ({ ...o })));
    if (ownerMessages?.length) this.owner.set(id, ownerMessages.map((m) => ({ ...m })));
    let turns = this.live.get(sessionKey);
    if (!turns) {
      turns = new Map();
      this.live.set(sessionKey, turns);
    }
    // A REGISTERED turn whose audience is unknown must not read as "nothing is
    // running" — that is the fail-OPEN case. Record it as unattributable.
    //
    // Only `runUserTurn` registers, so a background turn (cron, continuity,
    // watch chat) contributes nothing and, when it runs alone, resolves to the
    // session key — which is right, it is the owner's. When one overlaps a
    // live summoned-group turn it inherits that group's scope instead. That is
    // narrower than its due, never wider, so it fails safe; `Agent
    // .scopedCallerKey` logs it at debug so the effect is visible.
    turns.set(id, audiences?.length ? [...audiences] : [MIXED_AUDIENCE_KEY]);
    return id;
  }

  end(sessionKey: string, id: number): void {
    this.origins.delete(id);
    this.senders.delete(id);
    this.owner.delete(id);
    const turns = this.live.get(sessionKey);
    if (!turns) return;
    turns.delete(id);
    if (turns.size === 0) this.live.delete(sessionKey);
  }

  /**
   * The one chat every live turn on this session came in on, or undefined.
   * Undefined when no turn is live (a cron job, a heartbeat: nobody is typing),
   * when a live turn registered no origin (a delegated or background turn), and
   * when the live turns' messages came from more than one chat. The same
   * union-of-live-turns rule as `scopedCallerKey`, failing closed the same way.
   */
  turnOrigin(sessionKey: string): TurnOrigin | undefined {
    const turns = this.live.get(sessionKey);
    if (!turns || turns.size === 0) return undefined;
    const all: TurnOrigin[] = [];
    for (const id of turns.keys()) {
      const origins = this.origins.get(id);
      if (!origins) return undefined;
      all.push(...origins);
    }
    const distinct = new Set(all.map((o) => `${o.channelName}\u0000${o.chatId}`));
    return distinct.size === 1 ? { ...all[0] } : undefined;
  }

  /**
   * The one person who sent every message of the turns live on this session,
   * or undefined. Undefined when no turn is live (a cron job, a heartbeat, a
   * task: nobody sent anything), when a live turn registered no senders (a
   * delegated or background turn), when the messages came from more than one
   * sender, and when any live turn's audience is not the session's own (a
   * summoned group on the owner's DM, a mixed batch). The union-of-live-turns
   * rule again: concurrent turns that disagree give nobody.
   */
  soleSender(sessionKey: string): TurnSender | undefined {
    const turns = this.live.get(sessionKey);
    if (!turns || turns.size === 0) return undefined;
    if (this.unsent.get(sessionKey)?.size) return undefined;
    const own = sessionKey.startsWith("dm:") ? "dm" : sessionKey;
    const all: TurnSender[] = [];
    for (const [id, audiences] of turns) {
      if (audiences.some((a) => a !== own)) return undefined;
      const senders = this.senders.get(id);
      if (!senders) return undefined;
      all.push(...senders);
    }
    const distinct = new Set(all.map((s) => `${s.channel}\u0000${s.id}\u0000${s.person ?? ""}`));
    return distinct.size === 1 ? { ...all[0]! } : undefined;
  }

  /**
   * The owner's own messages in the turns live on this session, oldest first.
   * Empty unless the session's live turns are the owner's own (the same
   * fail-closed rule as `isOwnAudienceTurn`: never while a summoned group or
   * a mixed batch is steering it), and when no live turn carries one (a cron
   * job, a heartbeat, a background report: nobody wrote anything).
   */
  ownerMessages(sessionKey: string): OwnerTurnMessage[] {
    const turns = this.live.get(sessionKey);
    if (!turns || turns.size === 0 || !this.isOwnAudienceTurn(sessionKey)) return [];
    const all: OwnerTurnMessage[] = [];
    for (const id of turns.keys()) all.push(...(this.owner.get(id) ?? []).map((m) => ({ ...m })));
    return all.sort((a, b) => a.at - b.at);
  }

  /** A turn nobody sent runs on this session until {@link endUnsent}: {@link soleSender} names nobody meanwhile. */
  beginUnsent(sessionKey: string): number {
    const id = this.nextId++;
    let ids = this.unsent.get(sessionKey);
    if (!ids) this.unsent.set(sessionKey, ids = new Set());
    ids.add(id);
    return id;
  }

  endUnsent(sessionKey: string, id: number): void {
    const ids = this.unsent.get(sessionKey);
    if (!ids) return;
    ids.delete(id);
    if (ids.size === 0) this.unsent.delete(sessionKey);
  }

  /**
   * A background turn on this session runs a memory job (its origin, see
   * memory/origin.ts) until {@link endMemoryRun}. Registered by the code that
   * runs the turn (Agent.processCronMessage, `memoryOrigin`), not read from
   * the prompt.
   */
  beginMemoryRun(sessionKey: string, origin: string): number {
    const id = this.nextId++;
    let runs = this.memoryRuns.get(sessionKey);
    if (!runs) {
      runs = new Map();
      this.memoryRuns.set(sessionKey, runs);
    }
    runs.set(id, origin);
    return id;
  }

  endMemoryRun(sessionKey: string, id: number): void {
    const runs = this.memoryRuns.get(sessionKey);
    if (!runs) return;
    runs.delete(id);
    if (runs.size === 0) this.memoryRuns.delete(sessionKey);
  }

  /**
   * The memory job a write on this session right now belongs to, or
   * undefined. Only when exactly one memory-job turn is live and no inbound
   * turn is (a message steered in, or a turn running beside it): a tool call
   * cannot be told apart between concurrent turns, and then the write is
   * the turn's, not the job's.
   */
  memoryRunOrigin(sessionKey: string): string | undefined {
    const runs = this.memoryRuns.get(sessionKey);
    if (!runs || runs.size !== 1) return undefined;
    if ((this.live.get(sessionKey)?.size ?? 0) > 0) return undefined;
    return [...runs.values()][0];
  }

  /** The ids of the turns registered live on this session right now. Ids are
   *  unique across sessions and never reused, so a grant tied to them ends
   *  when its turns do (`src/permissions/broker.ts`). */
  liveTurnIds(sessionKey: string): number[] {
    return [...(this.live.get(sessionKey)?.keys() ?? [])];
  }

  /** Is turn `id` still live, on any session? */
  isLive(id: number): boolean {
    for (const turns of this.live.values()) if (turns.has(id)) return true;
    return false;
  }

  /** The audiences of every turn live on this session right now, or
   *  undefined when none is. */
  liveAudiences(sessionKey: string): string[] | undefined {
    const turns = this.live.get(sessionKey);
    if (!turns || turns.size === 0) return undefined;
    return [...new Set([...turns.values()].flat())];
  }

  /** The audience a turn dispatched FROM this session onto another one must
   *  carry. Undefined when this session's live turns are unattributable —
   *  see `originAudienceFor`. */
  originAudience(sessionKey: string): string[] | undefined {
    return originAudienceFor(sessionKey, this.liveAudiences(sessionKey));
  }

  /** The key a session-scoped tool should be judged against, right now. */
  scopedCallerKey(sessionKey: string): string {
    const turns = this.live.get(sessionKey);
    // No live turn: a cron, LCM or other background turn the owner owns
    // outright.
    if (!turns || turns.size === 0) return scopedCallerKeyFor(sessionKey, undefined);
    // The union of every live turn. A tool call cannot be attributed to one of
    // several concurrent turns, so if they disagree, `scopedCallerKeyFor`
    // fails closed for us — one rule, not two.
    return scopedCallerKeyFor(sessionKey, [...turns.values()].flat());
  }

  /**
   * May a tool read this session's OWN private surfaces right now — the
   * private people subtree, the session transcript?
   *
   * `isOwnAudienceTurn` over the same resolution as `scopedCallerKey`, so
   * there is one rule and one fail-closed path, not two. False while a
   * summoned group is steering the session, and false when concurrent turns
   * disagree about who is.
   */
  isOwnAudienceTurn(sessionKey: string): boolean {
    return this.scopedCallerKey(sessionKey) === sessionKey;
  }
}

/**
 * Does a turn with these audiences belong to the session it runs on?
 *
 * True for an ordinary turn — a group session's own messages, the owner's own
 * DM messages, and background turns (cron, LCM) that record no audience.
 *
 * False exactly when the session key overstates the turn's audience: a
 * summoned group's messages running on the owner's `dm:` session, and a
 * mixed or unattributable batch (which fails closed via `scopedCallerKeyFor`).
 * Those are the turns where the session's own private surfaces — the private
 * people subtree and the DM transcript — must not be readable, because the
 * text steering the turn came from a group.
 */
export function isOwnAudienceTurn(sessionKey: string, audiences: readonly string[] | undefined): boolean {
  return scopedCallerKeyFor(sessionKey, audiences) === sessionKey;
}
