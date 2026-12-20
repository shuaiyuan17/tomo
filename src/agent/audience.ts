import { formatTomoEvent, neutralizeTomoEventTags } from "../tomo-event.js";

/** Audience identifier for an inbound message on a unified dm: session —
 *  "dm" for private messages, the raw "<channel>:<chatId>" key for (summoned)
 *  group messages. */
export function audienceOf(channelName: string, message: { isGroup?: boolean; chatId: string }): string {
  return message.isGroup ? `${channelName}:${message.chatId}` : "dm";
}

/**
 * Note for a dm session whose inbound audience changed (DM ↔ summoned group,
 * or between groups), when tone or private context most easily carries over;
 * "" when unchanged. `audiences`: this turn's, in order.
 */
export function audienceSwitchNote(
  prev: string | undefined,
  audiences: string[],
  labelOf: (audience: string) => string,
): string {
  // A group's label carries its title, its members' words.
  const label = (audience: string) => neutralizeTomoEventTags(labelOf(audience));
  const distinct = [...new Set(audiences)];
  const [audience] = distinct;
  if (audience === undefined) return "";
  if (distinct.length > 1) {
    return formatTomoEvent(
      "audience",
      `Audience check — the messages below span ${distinct.map(label).join(" and ")}. Mind each message's tag when replying; group replies only via send_message${distinct.includes("dm") ? ", the private DM's in plain text" : ""}.`,
      { name: "check" },
    );
  }
  if (prev === undefined || audience === prev) return "";
  // Back to the private DM from a summoned group: the summon reminder on the
  // group's turn said "reply NO_REPLY", and when this message is steered into
  // that very turn the model may still be following it. Plain text is how the
  // owner is answered, and a message ending in NO_REPLY is not sent.
  const toDm = audience === "dm"
    ? " Answer this one in plain text (it goes to the private DM), not ending in NO_REPLY."
    : "";
  return formatTomoEvent(
    "audience",
    `Audience switched — the previous message in this session was from ${label(prev)}; this one is from ${label(audience)}. Re-anchor tone and privacy to the new audience.${toDm}`,
    { name: "switch" },
  );
}

/**
 * Caller key for a turn spanning several audiences: matches no session or job,
 * so every scoped tool refuses. The leading NUL makes it no valid session key.
 */
export const MIXED_AUDIENCE_KEY = "\u0000mixed-audience";

/**
 * The key a session-scoped tool is judged against: the session itself, except
 * on a `dm:` session, where one audience gives the owner (`dm`) or that group,
 * none gives the owner (background turns), and several fail closed
 * ({@link MIXED_AUDIENCE_KEY}).
 */
export function scopedCallerKeyFor(sessionKey: string, audiences: readonly string[] | undefined): string {
  if (!sessionKey.startsWith("dm:")) return sessionKey;
  const [audience, ...others] = [...new Set(audiences)];
  if (audience === undefined) return sessionKey;
  if (others.length > 0) return MIXED_AUDIENCE_KEY;
  return audience === "dm" ? sessionKey : audience;
}

/**
 * The audience a turn dispatched onto another session must carry
 * (`send_message` delegate, a group's background turn handed to the summoning
 * `dm:`), or its session-scoped tools would act as the target's owner.
 * Undefined for a mixed caller (refused). A private `dm:` caller: `["dm"]`; one
 * carrying a summoned group: `[<group key>]`; a group: `[<its key>]`.
 */
export function originAudienceFor(
  callerSessionKey: string,
  audiences: readonly string[] | undefined,
): string[] | undefined {
  const scoped = scopedCallerKeyFor(callerSessionKey, audiences);
  if (scoped === MIXED_AUDIENCE_KEY) return undefined;
  // No narrowing means the owner's private audience on a `dm:` key, and the
  // chat itself on a raw key: registering "dm" for a raw group caller would
  // hand the group the target session's own scope.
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
 * Which turns are live on which session, for judging session-scoped tools.
 * Per turn, not per key: with `steering` two turns run on one key at once, and
 * one slot would let the second's cleanup hand a summoned group the owner's
 * scope. Not `AsyncLocalStorage`: tool handlers come across a transport and
 * may lose the context (fails open). Disagreeing live turns make
 * `scopedCallerKeyFor` fail closed.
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
    // An unknown audience records as unattributable, never "nothing running".
    // A background turn registers nothing: alone it is the owner's; beside a
    // summoned group's turn it inherits that narrower scope.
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
    const [first] = all;
    return distinct.size === 1 && first !== undefined ? { ...first } : undefined;
  }

  /**
   * The one person who sent every message of the live turns, or undefined: no
   * live turn, one with no senders, several senders, or any turn not the
   * session's own audience.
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
   * runs the turn (BackgroundTurns.processCronMessage, `memoryOrigin`), not read from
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

  /** The audience a turn dispatched from this session onto another must carry
   *  (`originAudienceFor`). */
  originAudience(sessionKey: string): string[] | undefined {
    return originAudienceFor(sessionKey, this.liveAudiences(sessionKey));
  }

  /** The key a session-scoped tool should be judged against, right now. */
  scopedCallerKey(sessionKey: string): string {
    const turns = this.live.get(sessionKey);
    if (!turns || turns.size === 0) return scopedCallerKeyFor(sessionKey, undefined);
    // The union of every live turn: if they disagree, `scopedCallerKeyFor`
    // fails closed.
    return scopedCallerKeyFor(sessionKey, [...turns.values()].flat());
  }

  /**
   * May a tool read this session's own private surfaces right now (the private
   * people subtree, the session transcript)? The same resolution as
   * `scopedCallerKey`: false while a summoned group steers the session, and
   * when concurrent turns disagree.
   */
  isOwnAudienceTurn(sessionKey: string): boolean {
    return this.scopedCallerKey(sessionKey) === sessionKey;
  }
}

/**
 * Does a turn with these audiences belong to its session? False exactly when
 * the key overstates it (a summoned group on the owner's `dm:`, a mixed
 * batch): then the session's private surfaces must stay closed.
 */
export function isOwnAudienceTurn(sessionKey: string, audiences: readonly string[] | undefined): boolean {
  return scopedCallerKeyFor(sessionKey, audiences) === sessionKey;
}
