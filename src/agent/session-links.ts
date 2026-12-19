import { log } from "../logger.js";
import type { RuntimeId } from "../runtime/ids.js";
import type { RuntimeSession } from "../runtime/session.js";
import type { OwedHandoff } from "../sessions/types.js";
import type { LiveSessionManagerDeps } from "./live-session-manager-deps.js";
import { buildHandoff, HANDOFF_MAX_AGE_MS, recentTurnsSince, seenBoundary } from "./runtime-handoff.js";
import type { RunWithRetryRequest } from "./turn-runner.js";

type LinkDeps = Pick<LiveSessionManagerDeps,
  "opencode" | "getSessionMessages" | "isOwnAudienceTurn" | "clearSdkSessionId" | "setSdkSessionId">;

/** The most transcript records a hand-off reads: far more than its budget shows. */
const HANDOFF_READ_LIMIT = 500;

function sameHandoff(a: OwedHandoff, b: OwedHandoff): boolean {
  return a.runtime === b.runtime && a.sinceSeq === b.sinceSeq && a.untilSeq === b.untilSeq;
}

export interface HandoffTicket {
  readonly key: string;
  readonly runtime: RuntimeId;
  /** What goes ahead of the turn's prompt: the hand-off and a blank line. */
  readonly prefix: string;
}

export class SessionLinks {
  // The registry persists pending history across restarts. Only the current request can settle its ticket.
  private handoffTaken = new Map<string, { owed: OwedHandoff; ticket: HandoffTicket; req: RunWithRetryRequest; carried: boolean }>();
  /**
   * Per key: a switch to OpenCode whose registry write failed at publish
   * (setOpencodeLink), held until the write is retried: what the session set
   * aside had seen when the switch was made, and the hand-off owed (undefined
   * once told meanwhile). The session runs regardless, so its first turn must
   * neither miss the hand-off nor move what the other session counts as seen.
   */
  private unwrittenSwitch = new Map<string, { to: RuntimeId; seen: number; owed: OwedHandoff | undefined }>();
  /**
   * Per key: the transcript records of the turn being dispatched (its
   * `transcriptSeqs`), while it is, for a turn that can take a hand-off. A
   * session built meanwhile is built for it, and a switch made by that build
   * knows exactly which records are that turn's input (see switchLink).
   */
  private turnInDispatch = new Map<string, readonly number[]>();
  /**
   * Per key: the records of the turn a switch was just made for, and the
   * hand-off that switch recorded, until that turn's prompt reaches the
   * session (skipHandedOver) or the next switch replaces it. Matched by the
   * request's own `transcriptSeqs` array, so no other turn's hand-over uses it.
   */
  private skipOnHandOver = new Map<string, { seqs: readonly number[]; owed: OwedHandoff }>();
  /**
   * Per key: a hand-off that held nothing but the input of the turn being
   * sent, and that turn's records: settled when its prompt reaches the
   * session (see handoffPrompt), matched by the same array.
   */
  private settleOnHandOver = new Map<string, { seqs: readonly number[]; owed: OwedHandoff }>();

  constructor(
    private readonly deps: LinkDeps,
    private readonly fullPromptRuntime: (session: RuntimeSession) => RuntimeId | undefined,
  ) {}

  beginTurn(req: RunWithRetryRequest): (() => void) | undefined {
    const { key, transcriptSeqs } = req;
    if (!req.onHandoff || req.steer || !transcriptSeqs) return;
    this.turnInDispatch.set(key, transcriptSeqs);
    return () => {
      if (this.turnInDispatch.get(key) === transcriptSeqs) this.turnInDispatch.delete(key);
    };
  }

  promptHandedOff(key: string, seqs: readonly number[]): void {
    this.skipHandedOver(key, seqs);
    const pending = this.settleOnHandOver.get(key);
    if (pending?.seqs === seqs) {
      this.settleOnHandOver.delete(key);
      this.settleOwed(key, pending.owed);
    }
  }

  discardUnwrittenSwitch(key: string): void {
    this.unwrittenSwitch.delete(key);
  }

  // A failed switch must abort the build. Starting fresh would retire both links.
  backToClaudeLink(key: string): string | undefined {
    const opencode = this.deps.opencode;
    if (!opencode || opencode.getSessionLink(key)?.runtime !== "opencode") return undefined;
    return this.switchLink(key, "claude").id;
  }

  /**
   * Park the source and record the target's missing history in one write.
   * A declined steer can precede the previous reply in the transcript. Park
   * before that input, but include the reply in the target's range. If the
   * source still missed an earlier hand-off, keep its older boundary.
   * Skip queued inputs immediately and the current input only on delivery.
   */
  private switchLink(key: string, to: RuntimeId, startId?: string): { id: string | undefined } {
    const opencode = this.deps.opencode!;
    const held = this.unwrittenSwitch.get(key);
    let seen: number;
    let owed: OwedHandoff | undefined;
    if (held?.to === to) {
      ({ seen, owed } = held);
    } else {
      this.unwrittenSwitch.delete(key);
      const from = opencode.getSessionLink(key)?.runtime;
      const messages = this.deps.getSessionMessages(key);
      const before = this.owedFor(key);
      const turn = this.turnInDispatch.get(key) ?? [];
      const boundary = seenBoundary(messages);
      const turnStart = turn.length > 0 ? Math.min(...turn) - 1 : undefined;
      const untilSeq = Math.max(boundary, ...turn);
      // Human records after the turn's own, up to the reply that ends the
      // range: inputs queued for later turns (steers declined behind that
      // reply), which their own prompts carry. Left out from the start.
      const ownLast = turn.length ? Math.max(...turn) : untilSeq;
      const later = messages
        .filter((m) => m.role === "user" && typeof m.seq === "number" && m.seq > ownLast && m.seq <= untilSeq)
        .map((m) => m.seq!);
      seen = from !== undefined && from !== to && before?.runtime === from ? before.sinceSeq : turnStart ?? boundary;
      const parkedSeen = opencode.parkedSeenSeq(key, to);
      const switching = from !== undefined ? from !== to : parkedSeen !== undefined;
      owed = switching && opencode.enabled()
        ? {
          runtime: to,
          sinceSeq: parkedSeen ?? recentTurnsSince(messages, { untilSeq, skip: turn, floorSeq: opencode.conversationStartSeq(key) }),
          untilSeq,
          ...(later.length > 0 ? { skip: later } : {}),
        }
        : undefined;
      if (owed && turn.length > 0) this.skipOnHandOver.set(key, { seqs: turn, owed });
      else this.skipOnHandOver.delete(key);
    }
    try {
      const moved = opencode.switchRuntimeLink(key, to, seen, startId, owed && { sinceSeq: owed.sinceSeq, untilSeq: owed.untilSeq, ...(owed.skip ? { skip: owed.skip } : {}) });
      this.unwrittenSwitch.delete(key);
      return moved;
    } catch (err) {
      if (to === "opencode") this.unwrittenSwitch.set(key, { to, seen, owed });
      throw err;
    }
  }

  /**
   * The prompt of the turn a switch was made for reached the session: its
   * records are now that session's own, and the hand-off owed (if it is
   * still the one that switch recorded) leaves them out from here on, in
   * memory or in the registry. Bookkeeping: a write that fails is logged,
   * and the records are at worst told once more.
   */
  private skipHandedOver(key: string, seqs: readonly number[]): void {
    const pending = this.skipOnHandOver.get(key);
    if (pending?.seqs !== seqs) return;
    this.skipOnHandOver.delete(key);
    const skip = [...seqs];
    const held = this.unwrittenSwitch.get(key);
    if (held) {
      if (held.owed && sameHandoff(held.owed, pending.owed)) held.owed = { ...held.owed, skip: [...new Set([...(held.owed.skip ?? []), ...skip])] };
      return;
    }
    try {
      this.deps.opencode?.skipHandoffInput(key, pending.owed, skip);
    } catch (err) {
      log.warn({ err, key }, "Could not record the switching turn's input as its session's own");
    }
  }

  /** The hand-off the key owes its session: one held with a switch not yet written, else the registry's. */
  private owedFor(key: string): OwedHandoff | undefined {
    const held = this.unwrittenSwitch.get(key);
    return held ? held.owed : this.deps.opencode?.owedHandoff(key);
  }

  /** The hand-off was told: nothing is owed any more, in memory or in the registry. */
  private settleOwed(key: string, owed: OwedHandoff): void {
    const held = this.unwrittenSwitch.get(key);
    if (held) {
      if (held.owed && sameHandoff(held.owed, owed)) held.owed = undefined;
      return;
    }
    try {
      this.deps.opencode?.settleHandoff(key, owed);
    } catch (err) {
      // Still owed: told once more on the next turn, never lost.
      log.warn({ err, key }, "Could not record the hand-off as told");
    }
  }

  // A summoned group must never receive the owner's history, even on retry.
  handoffPrompt(req: RunWithRetryRequest, session: RuntimeSession, prompt: string): string {
    const { key } = req;
    if (!req.onHandoff || req.steer || !this.deps.opencode?.enabled()) return prompt;
    const owed = this.owedFor(key);
    let taken = this.handoffTaken.get(key);
    // Replaced by a switch since it was taken: that ticket tells nothing any more.
    if (taken && (!owed || !sameHandoff(taken.owed, owed))) {
      this.handoffTaken.delete(key);
      taken = undefined;
    }
    if (!owed) return prompt;
    if (!taken && owed.at !== undefined && Date.now() - owed.at > HANDOFF_MAX_AGE_MS) {
      log.info({ key, runtime: owed.runtime, sinceSeq: owed.sinceSeq, untilSeq: owed.untilSeq, at: new Date(owed.at).toISOString() }, "Dropping a hand-off owed for too long: the conversation went on without it");
      this.settleOwed(key, owed);
      return prompt;
    }
    if (taken && taken.req !== req) return prompt;
    const fits = this.fullPromptRuntime(session) === owed.runtime && this.deps.isOwnAudienceTurn(key);
    if (taken) {
      taken.carried = fits;
      return fits ? taken.ticket.prefix + prompt : prompt;
    }
    if (!fits) return prompt;
    // From the transcript itself: after a restart the tail in memory may
    // start after the seq the session had seen.
    const { records, complete } = this.deps.opencode.transcriptRange(key, owed.sinceSeq + 1, owed.untilSeq, HANDOFF_READ_LIMIT);
    // Part of the transcript could not be read: what is missing cannot be
    // told from what was never said, and settling would lose it for good.
    // Not told this turn; still owed, and read again by the next one.
    if (!complete) {
      log.warn({ key, runtime: owed.runtime, sinceSeq: owed.sinceSeq, untilSeq: owed.untilSeq }, "Could not read the transcript for the hand-off; it stays owed");
      return prompt;
    }
    const text = buildHandoff(records, {
      ...owed,
      ...(req.transcriptSeqs ? { turnSeqs: req.transcriptSeqs } : {}),
      earlierMissing: records.length >= HANDOFF_READ_LIMIT,
    });
    if (text === undefined) {
      // Nothing left to tell but this turn's own input: told once its prompt
      // reaches the session (settleOnHandOver). A turn that ends before that
      // leaves it owed, and the next turn is told that input.
      const ownInput = req.transcriptSeqs !== undefined && buildHandoff(records, owed) !== undefined;
      if (ownInput) this.settleOnHandOver.set(key, { seqs: req.transcriptSeqs!, owed });
      else this.settleOwed(key, owed);
      return prompt;
    }
    const ticket: HandoffTicket = { key, runtime: owed.runtime, prefix: `${text}\n\n` };
    this.handoffTaken.set(key, { owed, ticket, req, carried: true });
    req.onHandoff(ticket);
    log.info({ key, runtime: owed.runtime, sinceSeq: owed.sinceSeq, untilSeq: owed.untilSeq, chars: text.length }, "Handing the session what was said while the conversation ran on another runtime");
    return ticket.prefix + prompt;
  }

  /**
   * The turn that carried this hand-off ended. `told`: it ran to its result
   * and was not stopped or cut by shutdown (the turn runner's rule for the
   * memory note). Told, and carried by the prompt that last reached a
   * session: settled, in the registry too. Otherwise it stays owed, and the
   * next turn renders it anew. A ticket the key no longer holds (another
   * switch replaced it, /new dropped it) changes nothing.
   */
  settleHandoff(ticket: HandoffTicket, told: boolean): void {
    const taken = this.handoffTaken.get(ticket.key);
    if (taken?.ticket !== ticket) return;
    this.handoffTaken.delete(ticket.key);
    if (told && taken.carried) this.settleOwed(ticket.key, taken.owed);
  }

  // Clearing a missing OpenCode conversation would also retire the parked Claude link.
  keepsLinkOnMissingConversation(key: string): boolean {
    return this.deps.opencode?.getSessionLink(key)?.runtime === "opencode";
  }

  // Retire a missing Claude id and keep the parked OpenCode id in one registry write.
  clearLinkKeepingOpencode(key: string): void {
    const opencode = this.deps.opencode;
    if (opencode?.getSessionLink(key)?.runtime === "claude" && opencode.resumeId(key) !== undefined) {
      opencode.retireKeepingParked(key);
      log.info({ key }, "The Claude conversation is gone; the OpenCode conversation set aside on its entry stays with the key");
      return;
    }
    this.deps.clearSdkSessionId(key);
  }

  setOpencodeLink(key: string, sid: string): void {
    const held = this.switchLink(key, "opencode", sid).id;
    if (held !== sid) this.deps.setSdkSessionId(key, sid, held, "opencode");
  }
}
