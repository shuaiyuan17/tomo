/**
 * What a task is sent: the owner's messages and its owning session's notes,
 * each stored with its origin. The session's note answers the task's
 * question and lifts a harness pause; only the owner's own word wakes a task
 * at its spend cap or after a self-restart, and passes the cap and gate.
 * Another scope's task is unknown here. Stateless.
 */
import { log } from "../../logger.js";
import { ownerT } from "../../i18n/index.js";
import { isGroupSessionKey } from "../../sessions/keys.js";
import { type SubsessionStore, type TransitionOptions, type TransitionOutcome } from "./store.js";
import type { SubsessionEvent } from "./state-machine.js";
import { type TaskBackend } from "./backend.js";
import { formatRelayEvent, formatReleaseEvent, formatOwnerMessageEvent } from "./prompt.js";
import { PENDING_INPUT_OWNER_RESERVE, TERMINAL_STATUSES, activeTotalMs, appendInput, type InputOrigin, type SubsessionRecord } from "./types.js";
import type { MainRelease, OwnerMessageResult } from "./service-types.js";
import { CONVERSATION_TEXT_MAX, NOT_RELEASABLE, grantQuotaPass, holdInput, inputQueueFull, mainMayRelease, ownerWords, pushConversation, takeAnsweredAsk, waitsForOwnerWord } from "./record-helpers.js";
import { truncate } from "../../truncate.js";
import type { ServiceHost, TaskRef } from "./service-host.js";
import { type TurnInFlight } from "./turn-plan.js";
import { SECRETS_UNKNOWN } from "./spawn-admission.js";

/** What the input paths need from the service. All read at call time. */
export interface TaskInputHost extends ServiceHost {
  available(): boolean;
  /** Looks at held and owed starts again shortly (SubsessionService.armRegistryRecheck). */
  armRegistryRecheck(): void;
  backendFor(record: TaskRef): TaskBackend;
  /** Why these words may not go to a cloud task (SpawnAdmission.cloudTextProblem). */
  cloudTextProblem(texts: readonly string[]): { reason: "secret"; what: string } | { reason: "unchecked" } | undefined;
  /** The turn in flight of each task (see TurnInFlight): the one an interrupt stops. */
  readonly inflight: Pick<ReadonlyMap<string, TurnInFlight>, "get">;
  kick(id: string): void;
  schedule(): void;
  /** queued → active past the slot cap: the owner's words never wait for a slot. */
  startTask(id: string, reason: string): boolean;
  /** Its turn in flight takes new input at its next tool call. */
  takesMidTurnInput(id: string): boolean;
  transition(id: string, event: SubsessionEvent, opts?: TransitionOptions): TransitionOutcome;
}

export class TaskInput {
  constructor(private readonly host: TaskInputHost) {}

  private get deps() { return this.host.deps(); }
  private get store(): SubsessionStore { return this.deps.store; }

  /** The owning session passes something on: the answer to the task's question, a note, or leave to go on after a pause. */
  relay(id: string, text: string, opts: { interrupt?: boolean } = {}): TransitionOutcome & { held?: true; released?: MainRelease; interrupted?: boolean; kept?: "secret" | "unchecked" } {
    if (!this.host.available()) return { ok: false, from: null };
    const target = this.store.get(id);
    if (target?.backend === "managed" || target?.backend === "acp") {
      const problem = this.host.cloudTextProblem([text]);
      if (problem) {
        return { ok: false, from: target.status, record: target, kept: problem.reason, refused: problem.reason === "secret"
          ? `it holds ${problem.what}, and what ${target.backend === "acp" ? "an agent CLI task is told goes to the agent's vendor" : "a cloud task is told leaves this machine"}. Take it out and send it again`
          : `${SECRETS_UNKNOWN}. Turn it on, or try again in a minute` };
      }
    }
    // The turn to interrupt is the one running before this input lands: the
    // delivery can start a new turn (carrying it), which must not be stopped.
    const running = opts.interrupt ? this.host.inflight.get(id) : undefined;
    const inFlight = running?.interruptible ? running : undefined;
    const released = this.releaseByMain(id, text);
    if (released) return released;
    const held = this.holdForOwner(id, text);
    if (held) return held;
    // To a task waiting on its question, this is the answer.
    const outcome = this.deliverInput(id, "note", (r) => formatRelayEvent(text, r.askViaMain?.text), { from: "main", words: text });
    if (!outcome.ok || !opts.interrupt) return outcome;
    return { ...outcome, interrupted: inFlight !== undefined && this.interruptTurn(id, inFlight) };
  }

  /**
   * task_message's interrupt: stop the turn in flight so the new input joins
   * the next; drive() reads it as interrupted (no failure, no pause). False
   * when no turn runs.
   */
  private interruptTurn(id: string, turn: TurnInFlight): boolean {
    // That turn ended while the input was delivered: nothing to stop.
    if (this.host.inflight.get(id) !== turn) return false;
    const record = this.host.safeGet(id);
    const backend = record ? this.host.backendFor(record) : undefined;
    if (!record || !backend?.interruptTurn) return false;
    turn.interrupted = true;
    backend.interruptTurn(record).then((stopped) => {
      if (!stopped) turn.interrupted = false;
    }, (err) => {
      turn.interrupted = false;
      log.warn({ err, id }, "Could not interrupt a sub-session's turn; the message waits for the next one");
    });
    log.info({ id }, "Interrupting a sub-session's turn for a message from the main session");
    return true;
  }

  /**
   * relay() of a note alone to a task paused at a harness limit: the pause ends
   * via the scheduler (`release` → queued), the note rides the next turn, and
   * the cause is reset (time cap from here, a `quotaPass`). Undefined when not
   * in such a pause.
   */
  private releaseByMain(id: string, text: string): (TransitionOutcome & { released?: MainRelease }) | undefined {
    const before = this.store.get(id);
    if (!before || !mainMayRelease(before)) return undefined;
    const kind = before.pausedBy!.kind;
    const why = before.waitingReason;
    const now = this.host.now();
    const outcome = this.host.transition(id, "release", {
      reason: `the main session lifted the pause${why ? ` (${why})` : ""}`,
      expectFrom: ["waiting"],
      guard: (r) => (mainMayRelease(r) ? inputQueueFull(r) : NOT_RELEASABLE),
      patch: (r) => {
        appendInput(r, formatReleaseEvent(text, why), { from: "main", words: text });
        if (kind === "active_hours_cap") r.activeAtOwnerInputMs = activeTotalMs(r, now);
        grantQuotaPass(r, now);
        // A fresh count: the note tells it how to go on, and one quiet turn
        // must not pause it again at once.
        if (kind === "no_progress") r.turnsWithoutProgress = 0;
        // Where the owner looks ("Decisions and updates"): who let it go on.
        (r.updates ??= []).push({ at: now, text: ownerT("subsessions")("releasedByMain"), kind: "release" });
      },
    });
    if (!outcome.ok) return outcome.refused === NOT_RELEASABLE ? undefined : outcome;
    log.info({ id, kind, why }, "The main session lifted a sub-session's pause");
    this.host.safely(() => this.host.schedule(), "schedule after a lifted pause");
    return { ...outcome, record: this.host.safeGet(id) ?? outcome.record, released: { kind, ...(why ? { reason: why } : {}) } };
  }

  /** relay() to a task only the owner's own word wakes (a spend cap, a self-restart): kept for that wake. Undefined for any other task. */
  private holdForOwner(id: string, text: string): (TransitionOutcome & { held: true }) | undefined {
    let refused: string | undefined;
    let held = false;
    const record = this.store.update(id, (r) => {
      if (!waitsForOwnerWord(r)) return;
      held = true;
      refused = inputQueueFull(r, PENDING_INPUT_OWNER_RESERVE);
      if (refused) return;
      holdInput(r, formatRelayEvent(text), { from: "main", words: text });
    });
    if (!record || !held) return undefined;
    if (refused) return { ok: false, from: record.status, record, refused, held };
    log.info({ id }, "A note from the main session to a sub-session waiting for the owner's own word; kept for their wake");
    return { ok: true, changed: false, from: record.status, record, held };
  }

  /**
   * The owner wrote to a task (`/s <id> …` or the web panel) from `scope`.
   * `messageId` dedups a replay. On disk when it returns ok; `also` runs in
   * the same write (a throw fails the delivery). `line`: what the task reads
   * in place of `text`, which its conversation keeps.
   */
  ownerMessage(scope: string, id: string, text: string, opts: { messageId?: string; files?: string[]; source?: "panel"; saidAt?: number; also?: () => void; line?: string } = {}): OwnerMessageResult {
    // Not before restart recovery is done (the caller checks available() too).
    if (!this.host.available()) return { ok: false, reason: "unreadable" };
    let record: SubsessionRecord | undefined;
    try {
      record = this.store.get(id);
    } catch {
      return { ok: false, reason: "unreadable" };
    }
    if (!record || record.parentKey !== scope) return { ok: false, reason: "unknown" };
    if (TERMINAL_STATUSES.has(record.status)) return { ok: false, reason: "ended" };
    if (opts.messageId && record.ownerMessageIds.includes(opts.messageId)) return { ok: true, record, duplicate: true };
    // What a cloud task (or an agent CLI task) is told leaves this machine, as its brief did.
    const problem = record.backend === "managed" || record.backend === "acp" ? this.host.cloudTextProblem([text]) : undefined;
    if (problem) return { ok: false, reason: problem.reason };
    // Picked in the owner's conversation and not passed on yet: this message ends the wait, so the pick goes with it.
    const picked = opts.line === undefined && record.askViaMain ? this.deps.questions?.pickForTask(id, record.askViaMain.at) : undefined;
    const read = opts.line ?? (picked ? `${picked}\n\n${text}` : text);
    let outcome: TransitionOutcome;
    try {
      outcome = this.deliverInput(id, "owner_message", (_r, answeredAsk) => formatOwnerMessageEvent(read, opts.files, answeredAsk),
        { from: "owner", words: ownerWords(text, opts.files), ...(opts.source ? { source: opts.source } : {}), saidAt: opts.saidAt ?? this.host.now() }, (r, answeredAsk) => {
        if (opts.messageId) r.ownerMessageIds.push(opts.messageId);
        pushConversation(r, { at: this.host.now(), from: "owner", kind: "message", text: truncate(text.trim(), CONVERSATION_TEXT_MAX),
          ...(answeredAsk ? { answeredAsk } : {}),
          ...(opts.files && opts.files.length > 0 ? { files: opts.files.length } : {}) });
        // In the task's own write (one database transaction): the caller's
        // companion write (the inbox closing the message's record) commits
        // with the message, or neither does.
        opts.also?.();
      });
    } catch {
      return { ok: false, reason: "unreadable" };
    }
    if (!outcome.ok) return { ok: false, reason: outcome.refused ? "full" : "ended" };
    return { ok: true, record: outcome.record, duplicate: false };
  }

  private deliverInput(
    id: string,
    event: Extract<SubsessionEvent, "note" | "owner_message">,
    prompt: (record: SubsessionRecord, answeredAsk: string | undefined) => string,
    origin: InputOrigin,
    extra?: (record: SubsessionRecord, answeredAsk: string | undefined) => void,
  ): TransitionOutcome {
    const now = this.host.now();
    let answerSeq: number | undefined;
    let seq = 0;
    let endsOwnerWait = false;
    const outcome = this.host.transition(id, event, {
      reason: event === "owner_message" ? "a message from the owner" : "a message from the main session",
      // A task waiting on the owner always takes their word, even past the
      // limit: only it wakes the task, which then works the queue down.
      guard: (r) => {
        endsOwnerWait = r.status === "waiting" && r.waitingOn === "owner";
        if (origin.from !== "owner" && waitsForOwnerWord(r)) return "it waits for the owner's own word";
        return origin.from === "owner" && endsOwnerWait ? undefined : inputQueueFull(r);
      },
      patch: (r) => {
        // Their word to a finished task answers what its report asked of them:
        // out of "Needs you", unless the task or the owning session asks again.
        const answeredAsk = origin.from === "owner" ? takeAnsweredAsk(r, origin.saidAt) : undefined;
        // The patch sees the status after the transition; the guard saw it before.
        if (endsOwnerWait) answerSeq = r.nextInputSeq;
        if (answeredAsk) (r.updates ??= []).push({ at: now, text: ownerT("subsessions")("askAnswered"), kind: "release" });
        seq = r.nextInputSeq;
        appendInput(r, prompt(r, answeredAsk), origin);
        // The owner's word: the wall-clock cap counts from here again. A note
        // the main session wrote itself is not their word.
        if (origin.from === "owner") {
          r.activeAtOwnerInputMs = activeTotalMs(r, now);
          // Their go-ahead after a usage pause holds past this one turn (see `quotaPass`).
          grantQuotaPass(r, now);
        }
        extra?.(r, answeredAsk);
      },
    });
    if (!outcome.ok) return outcome;
    // What ends a wait on the owner or on the task's question may be the yes
    // to what it asked: never handed over mid-turn (only steering is), it goes
    // with the task's next turn, as does everything after it.
    const running = answerSeq !== undefined ? this.host.inflight.get(id) : undefined;
    if (running && answerSeq !== undefined) running.joinsBefore = Math.min(running.joinsBefore ?? Infinity, answerSeq);
    this.noteWaiting(outcome.record, seq, origin);
    if (outcome.record.status !== "queued") {
      this.host.kick(id);
      return outcome;
    }
    // Queued: the main session's own note waits for its slot (a note that
    // woke a waiting task asks the scheduler for one now). The owner's
    // message starts the task like `/s <id> start`.
    if (origin.from !== "owner") {
      // The note is on the task already: a failed start must not fail its delivery.
      if (outcome.changed) this.host.safely(() => this.host.schedule(), "schedule after a note");
      return outcome;
    }
    try {
      this.host.startTask(id, "the owner wrote to it");
    } catch (err) {
      // The message is on the task already: reporting it undelivered would
      // make the caller hand it to the owning session too. The scheduler
      // starts it from the table at the next recheck (and after a restart),
      // past the slot cap.
      log.error({ err, id }, "Could not start a queued sub-session for the owner's message; trying again shortly");
      this.host.armRegistryRecheck();
    }
    return { ...outcome, record: this.host.safeGet(id) ?? outcome.record };
  }

  /** Input for the turn in flight: what that turn waits on may give way to it. Not for what a group passes to its own task. */
  private noteWaiting(record: SubsessionRecord, seq: number, origin: InputOrigin): void {
    const { id, sessionKey, parentKey } = record;
    const turn = this.host.inflight.get(id);
    if (!turn || (isGroupSessionKey(parentKey) && !(origin.from === "owner" && origin.source === "panel"))) return;
    this.deps.messageWaits?.(sessionKey, () => this.host.inflight.get(id) === turn && turn.through < seq
      && seq < (turn.joinsBefore ?? Infinity) && this.host.takesMidTurnInput(id));
  }
}
