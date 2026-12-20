import { log } from "../logger.js";
import type { RuntimeSession } from "../runtime/session.js";
import { isDmSessionKey } from "../sessions/keys.js";
import { formatTomoEvent, neutralizeTomoEventTags } from "../tomo-event.js";
import { classifyPromptContextChange, rereadNote, type PromptContextLines } from "../workspace/prompt-context-diff.js";
import type { LiveSessionManagerDeps, PromptContextTicket } from "./live-session-manager-deps.js";

/** What the notes read of the manager's sessions. */
export interface PromptContextNotesHost {
  /** The key's entry in the manager's map, alive or not. */
  liveSession(key: string): RuntimeSession | undefined;
  /** Is the session being retired for an identity-prompt change (prompt-retirement.ts)? */
  isPromptStale(session: RuntimeSession): boolean;
  /** Was the session built with the shared prompt variant? */
  hasSharedPrompt(session: RuntimeSession): boolean;
}

/**
 * What each live session's prompt showed of MEMORY.md and the people roster,
 * and the change notes that tell a session what changed since (a memory or
 * roster edit never retires a session). Owns the snapshot per session, the
 * one note in flight per session, and what a dm: conversation's full prompt
 * showed while its session runs on the shared variant.
 *
 * Only a turn of the session's own audience is ever handed a note, and a
 * session on the shared variant none: both are checked in `take`.
 */
export class PromptContextNotes {
  /** The memory index and roster each live session was built with (or last told about). */
  private promptContext = new WeakMap<RuntimeSession, PromptContextLines>();
  /** The change note in flight for a session, at most one: put back (its
   *  `before` restored) if the turn carrying it did not complete, so the
   *  change is told again. Keyed by the session, so a replacement session
   *  never inherits it. */
  private promptContextUntold = new WeakMap<RuntimeSession, PromptContextTicket>();
  /** What a dm: conversation's full prompt showed (or was last told) when its
   *  session was closed for the shared variant. The full session that resumes
   *  the same conversation sends the SDK's record of that prompt, not the
   *  files as they are by then, so it is compared against this. Dropped when
   *  the conversation is compacted: the record goes with it. */
  private fullPromptContext = new Map<string, { sdkSessionId: string; lines: PromptContextLines }>();

  constructor(
    private readonly deps: Pick<LiveSessionManagerDeps, "promptContextSnapshot" | "isOwnAudienceTurn" | "getSdkSessionId">,
    private readonly host: PromptContextNotesHost,
  ) {}

  /** A session was published: the lines its prompt was built from, handed over by the build itself. */
  remember(session: RuntimeSession, lines: PromptContextLines): void {
    this.promptContext.set(session, lines);
  }

  /**
   * The same for a Claude session, which may resume a conversation whose full
   * prompt was set aside for the shared variant (`keepFull`): a full session
   * resuming that very conversation is compared against what was kept, and
   * any full session takes the kept entry away.
   */
  rememberResumed(key: string, session: RuntimeSession, lines: PromptContextLines, built: { sharedPrompt: boolean; resumeId: string | undefined }): void {
    const kept = built.sharedPrompt ? undefined : this.fullPromptContext.get(key);
    if (!built.sharedPrompt) this.fullPromptContext.delete(key);
    this.promptContext.set(session, kept && kept.sdkSessionId === built.resumeId ? kept.lines : lines);
  }

  /** The key's conversation was compacted (or is about to be): the SDK's record of its full prompt goes with it. */
  forgetFull(key: string): void {
    this.fullPromptContext.delete(key);
  }

  /** The key's current memory index and roster, or undefined (no dep, or unreadable). */
  private read(key: string, strict: boolean): PromptContextLines | undefined {
    if (!this.deps.promptContextSnapshot) return undefined;
    try {
      return this.deps.promptContextSnapshot(key, { strict });
    } catch (err) {
      log.warn({ err, key }, "Could not read the memory index / people roster for the change check");
      return undefined;
    }
  }

  /**
   * Before a turn on the key's live session: what changed in MEMORY.md and the
   * people roster since its prompt was built (or since it was last told).
   *
   * - Nothing: undefined.
   * - A small change of whole lines that a note can describe exactly
   *   (classifyPromptContextChange): the note, and a ticket for
   *   `settle` / `restore`. The snapshot moves on, so each change
   *   is told once.
   * - Anything else (lines reordered, a heading added or removed, too many
   *   lines): a note that lists nothing and says to read the files again.
   *   The session is not retired for it: a resumed conversation goes on with
   *   the system prompt the SDK recorded on its first request (`snapshot` in
   *   the SDK's `systemPrompt` option), until it is compacted, so a new
   *   session would show the old text too, and nobody would tell it.
   * - The strict re-read failed: no lines are listed, never a guess. The same
   *   "read them again" note goes out only if the lenient read the prompt
   *   builder does differs from the snapshot, so a persistently unreadable
   *   record is not told on every turn.
   *
   * Undefined too when no live session will take the turn (the next one is
   * built from the current files anyway), when it is already being retired,
   * and when the turn is not the session's own audience (below).
   *
   * One note in flight per session. Turns for one key overlap (a steer joins
   * the turn running), and two notes in flight could not be rolled back
   * independently: one snapshot cannot say "the first change is untold, the
   * second is told". While a note is in flight a later turn gets none; what
   * changed meanwhile is handled by the first turn after it ends.
   */
  take(key: string): PromptContextTicket | undefined {
    // Only a turn of the session's own audience: a summoned group's turn (or
    // a mixed batch) on a dm: session must not be handed private index lines
    // or private people. Nothing is read and the snapshot stays, so the
    // change waits for the owner's next turn.
    if (!this.deps.isOwnAudienceTurn(key)) return undefined;
    const session = this.host.liveSession(key);
    if (!session?.isAlive() || this.host.isPromptStale(session)) return undefined;
    // A session on the shared variant is told nothing and is not retired for
    // a memory change: a group is part of it, and after the switch back to
    // the full prompt the change is told from there (fullPromptContext).
    if (this.host.hasSharedPrompt(session)) return undefined;
    if (this.promptContextUntold.has(session)) return undefined;
    const before = this.promptContext.get(session);
    if (!before) return undefined;
    const strict = this.read(key, true);
    const now = strict ?? this.read(key, false);
    if (!now) return undefined;
    const change = classifyPromptContextChange(before, now);
    if (change.kind === "none") return undefined;
    const listed = strict && change.kind === "note" ? change.body : undefined;
    if (!listed) {
      log.info({ key, reason: change.kind === "reread" ? change.reason : "unreadable" }, "Memory index / roster change not listed in a note; telling the session to read it again");
    }
    const note = formatTomoEvent("memory", listed !== undefined ? neutralizeTomoEventTags(listed) : rereadNote(isDmSessionKey(key)), { name: "changed" });
    const ticket: PromptContextTicket = { session, before, prefix: `${note}\n\n` };
    this.promptContextUntold.set(session, ticket);
    this.promptContext.set(session, now);
    return ticket;
  }

  /**
   * The prompt as `session` should get it. The change note is taken before
   * the turn has its session, and the session can still be replaced after
   * that (an identity change retires one that compacts in-process in
   * getOrCreateLiveSession, a session error retries on a new one). A
   * replacement is built from the current files, so a note written for its predecessor would tell it its prompt
   * shows text it does not: strip it. The ticket travels with the request
   * (`RunWithRetryRequest.contextNote`), so this never matches notes by text.
   */
  promptFor(key: string, ticket: PromptContextTicket | undefined, session: RuntimeSession, prompt: string): string {
    if (!ticket || ticket.session === session || !prompt.startsWith(ticket.prefix)) return prompt;
    log.info({ key }, "Dropping a memory change note written for a session that was replaced");
    return prompt.slice(ticket.prefix.length);
  }

  /** The turn that carried this change note completed: it is told. */
  settle(ticket: PromptContextTicket): void {
    if (this.promptContextUntold.get(ticket.session) === ticket) this.promptContextUntold.delete(ticket.session);
  }

  /**
   * The turn that carried the last change note did not complete. The note is
   * not kept anywhere durable: it describes one session's prompt, and replayed
   * to a replacement session (built from the current files) it would claim
   * lines that may since have changed again. Instead, the same live session
   * goes back to its earlier snapshot, and its next turn describes the change
   * again from the files as they are then. A replaced session has nothing to
   * roll back.
   */
  restore(ticket: PromptContextTicket): void {
    const { session } = ticket;
    if (this.promptContextUntold.get(session) !== ticket) return;
    this.promptContextUntold.delete(session);
    if (session.isAlive()) this.promptContext.set(session, ticket.before);
  }

  /** See `fullPromptContext`. A note in flight is dropped by the switch (`promptFor`), so it counts as untold. */
  keepFull(key: string, session: RuntimeSession): void {
    const lines = this.promptContextUntold.get(session)?.before ?? this.promptContext.get(session);
    const sdkSessionId = session.getSessionId() ?? this.deps.getSdkSessionId(key);
    if (lines && sdkSessionId) this.fullPromptContext.set(key, { sdkSessionId, lines });
  }
}
