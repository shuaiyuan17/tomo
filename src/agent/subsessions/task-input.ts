/**
 * What a task is sent: a message the owner wrote to it, and a note or relay
 * from its owning session. Each input is stored with its origin, and only
 * the owner's own words count as theirs (they lift a wait for the owner,
 * pass the slot cap and the gate); the owning session's note lifts only a
 * pause the harness made at one of its limits. A task of another scope is
 * unknown to the session that writes. Nothing is kept here.
 */
import { log } from "../../logger.js";
import { ownerT } from "../../i18n/index.js";
import { type SubsessionStore, type TransitionOptions, type TransitionOutcome } from "./store.js";
import type { SubsessionEvent } from "./state-machine.js";
import { type TaskBackend } from "./backend.js";
import { formatRelayEvent, formatReleaseEvent, formatOwnerMessageEvent } from "./prompt.js";
import type { OwnerTurnMessage } from "../audience.js";
import { PENDING_INPUT_OWNER_RESERVE, TERMINAL_STATUSES, activeTotalMs, appendInput, type InputOrigin, type SubsessionRecord } from "./types.js";
import type { MainRelease, OwnerMessageResult } from "./service-types.js";
import { CONVERSATION_TEXT_MAX, NOT_RELEASABLE, grantQuotaPass, holdInput, inputQueueFull, mainMayRelease, ownerWords, pushConversation, truncate, takeAnsweredAsk } from "./record-helpers.js";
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
  readonly inflight: ReadonlyMap<string, TurnInFlight>;
  kick(id: string): void;
  schedule(): void;
  /** queued → active past the slot cap: the owner's words never wait for a slot. */
  startTask(id: string, reason: string): boolean;
  transition(id: string, event: SubsessionEvent, opts?: TransitionOptions): TransitionOutcome;
}

export class TaskInput {
  constructor(private readonly host: TaskInputHost) {}

  // The service's members under the names the methods below were written with.
  private get deps() { return this.host.deps(); }
  private get store(): SubsessionStore { return this.deps.store; }

  /** The owning session passes something on. */
  relay(id: string, text: string, ownerMessages: readonly OwnerTurnMessage[] = [], opts: { interrupt?: boolean } = {}): TransitionOutcome & { held?: "answer" | "paused"; released?: MainRelease; interrupted?: boolean; kept?: "secret" | "unchecked" } {
    if (!this.host.available()) return { ok: false, from: null };
    const target = this.store.get(id);
    if (target?.backend === "managed" || target?.backend === "acp") {
      const problem = this.host.cloudTextProblem([text, ...ownerMessages.map((m) => m.text)]);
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
    if (ownerMessages.length === 0) {
      // A pause the harness made at one of its limits (usage, time on its
      // own, no progress, failing turns) is there so the owner knows, not to
      // keep the owning session out: it speaks for the owner, and its note
      // lifts the pause, on the record as its doing.
      const released = this.releaseByMain(id, text);
      if (released) return released;
      // Any other wait for the owner ends only with the owner's own words:
      // a question (the session must not answer it for them: a note would
      // only make the task ask again, and the two could go round for good),
      // a stop the owner made, a self-restart, and a wait that recorded
      // nothing (fail closed). The note is kept, held, and goes to the task
      // with the owner's word.
      const held = this.holdForAnswer(id, text);
      if (held) return held;
    }
    // The owning session's own words are a note from it, never the owner's
    // word: only messages the harness copied from the owner's own turn
    // (`ownerMessages`) count as the owner's input, for everything gated on
    // the owner (the wall-clock cap, the quota gate, the handback). A task
    // waiting on a question it handed to the main session is woken either
    // way, and told whether the owner's answer came with it.
    const origin: InputOrigin = ownerMessages.length > 0
      ? { from: "owner", words: ownerMessages.map((m) => m.text).join("\n\n"), saidAt: Math.max(...ownerMessages.map((m) => m.at)) }
      : { from: "main", words: text };
    // Framed as the answer to the question the main session put to the owner
    // (an old record's question sent straight to the owner too). A note
    // with none of the owner's words is the session's own (autonomous) work:
    // it queues a task waiting on something external, never past the cap.
    const outcome = this.deliverInput(id, ownerMessages.length > 0 ? "relay" : "note", (r, answeredAsk) => formatRelayEvent(text, r.askViaMain?.text, ownerMessages, answeredAsk), origin);
    if (!outcome.ok || !opts.interrupt) return outcome;
    return { ...outcome, interrupted: inFlight !== undefined && this.interruptTurn(id, inFlight) };
  }

  /**
   * Stop the task's turn in flight so the input just delivered goes in the
   * next one (task_message's interrupt). The session and what the turn did
   * stay; drive() reads the stopped turn as interrupted (no failure, no
   * pause) and runs the next turn with its inputs and the new one. False
   * when no turn of it runs (the input waits for its turn as usual).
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
   * relay() of a note alone to a task the harness paused at one of its limits
   * (`MAIN_RELEASABLE_PAUSES`): the pause ends and the note goes with the
   * task's next turn. Through the scheduler (`release` → queued): the
   * session's own act takes a slot like its other notes. What made the pause
   * is not left to make it again at once: a time cap counts from here, and a
   * usage pause leaves a `quotaPass`. Undefined when the task is not in such
   * a pause (the caller holds the note or delivers it as usual).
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

  /** relay() of a note alone to a task waiting for the owner: kept for the owner's wake ("answer" to a recorded question, else "paused"); undefined when the task is not waiting for the owner. */
  private holdForAnswer(id: string, text: string): (TransitionOutcome & { held: "answer" | "paused" }) | undefined {
    let refused: string | undefined;
    let held: "answer" | "paused" | undefined;
    const record = this.store.update(id, (r) => {
      if (r.status !== "waiting" || r.waitingOn !== "owner") return;
      held = r.askViaMain ? "answer" : "paused";
      refused = inputQueueFull(r, PENDING_INPUT_OWNER_RESERVE);
      if (refused) return;
      holdInput(r, formatRelayEvent(text), { from: "main", words: text });
    });
    if (!record || !held) return undefined;
    if (refused) return { ok: false, from: record.status, record, refused, held };
    log.info({ id, held }, "A note from the main session to a sub-session waiting for the owner; kept for their wake");
    return { ok: true, changed: false, from: record.status, record, held };
  }

  /**
   * The owner wrote to a task (`/s <id> …`, or the web task panel).
   * `scope` is the session the owner wrote from: a task owned by
   * another scope is unknown here. `messageId` dedups a replayed delivery.
   * The message is on disk (the task's pendingInput) when this returns ok.
   * `also` runs inside that same write (a throw from it fails the delivery:
   * nothing is written).
   */
  ownerMessage(scope: string, id: string, text: string, opts: { messageId?: string; files?: string[]; source?: "panel"; saidAt?: number; also?: () => void } = {}): OwnerMessageResult {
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
    let outcome: TransitionOutcome;
    try {
      outcome = this.deliverInput(id, "owner_message", (_r, answeredAsk) => formatOwnerMessageEvent(text, opts.files, answeredAsk),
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
    event: Extract<SubsessionEvent, "relay" | "note" | "owner_message">,
    prompt: (record: SubsessionRecord, answeredAsk: string | undefined) => string,
    origin: InputOrigin,
    extra?: (record: SubsessionRecord, answeredAsk: string | undefined) => void,
  ): TransitionOutcome {
    const now = this.host.now();
    const outcome = this.host.transition(id, event, {
      reason: event === "owner_message" ? "a message from the owner" : "a message from the main session",
      // A task waiting on the owner always takes their word, even past the
      // limit: only it wakes the task, which then works the queue down.
      guard: (r) => (origin.from === "owner" && r.status === "waiting" && r.waitingOn === "owner" ? undefined : inputQueueFull(r)),
      patch: (r) => {
        // Their word to a finished task answers what its report asked of them:
        // out of "Needs you", unless the task or the owning session asks again.
        const answeredAsk = origin.from === "owner" ? takeAnsweredAsk(r, origin.saidAt) : undefined;
        if (answeredAsk) (r.updates ??= []).push({ at: now, text: ownerT("subsessions")("askAnswered"), kind: "release" });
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
    if (outcome.record.status !== "queued") {
      this.host.kick(id);
      return outcome;
    }
    // Queued: the main session's own note waits for its slot and goes with
    // the first turn (a note that woke a waiting task asks the scheduler for
    // one now). The owner's words never wait for a slot, whether they came as
    // a message or attached to a relay: they start the task, like
    // `/s <id> start`.
    if (origin.from !== "owner") {
      // The note is on the task already: a failed start must not fail its delivery.
      if (outcome.changed) this.host.safely(() => this.host.schedule(), "schedule after a note");
      return outcome;
    }
    try {
      this.host.startTask(id, "the owner wrote to it");
    } catch (err) {
      // The message is on the task already: it must not be reported as
      // undelivered (the caller would hand it to the owning session too).
      // The scheduler starts it from the table at the next recheck (and
      // after a restart), past the slot cap.
      log.error({ err, id }, "Could not start a queued sub-session for the owner's message; trying again shortly");
      this.host.armRegistryRecheck();
    }
    return { ...outcome, record: this.host.safeGet(id) ?? outcome.record };
  }
}
