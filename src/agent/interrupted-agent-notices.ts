import { config } from "../config.js";
import { CONTINUITY_DELIVERY_NOTE } from "../continuity-defaults.js";
import { ownerT, type OwnerText } from "../i18n/index.js";
import { log } from "../logger.js";
import { isTaskSessionKey } from "../sessions/keys.js";
import type { SessionStore } from "../sessions/index.js";
import { formatTomoEvent } from "../tomo-event.js";
import type { UsageSource } from "../usage/ledger.js";
import type { PendingNotesQueue } from "./pending-notes-queue.js";
import { formatInterruptedAgentsNotice, isResumable, MAX_AUTO_RESUMES, type RunningAgentsLedger, type RunningTaskRecord } from "./running-agents-ledger.js";

/** What telling sessions about cut-off background work needs from the agent. All read at call time. */
export interface InterruptedAgentNoticesDeps {
  runningAgents(): RunningAgentsLedger | undefined;
  sessions(): Pick<SessionStore, "listActiveEntries">;
  pendingNotesQueue(): Pick<PendingNotesQueue, "peekNotes">;
  /** Queue a note for a session's next turn; false when it could not be kept. */
  queuePendingNote(sessionKey: string, note: string): boolean;
  /** Run a task on a session's queue (Agent.enqueueForSession). */
  enqueueForSession(sessionKey: string, task: () => Promise<void>): Promise<void>;
  /** A background turn on a session (Agent.processContinuity). */
  processContinuity(prompt: string, key: string, audiences: string[] | undefined, turnKind: OwnerText, usageSource: UsageSource): Promise<void>;
  notifyOwner(text: OwnerText): Promise<boolean>;
}

/**
 * Tells sessions which of their subagents and background commands a restart
 * or a forced compaction cut off. Holds no state of its own: the ledger and
 * the pending-notes store do.
 */
export class InterruptedAgentNotices {
  constructor(private readonly deps: InterruptedAgentNoticesDeps) {}

  // The agent's members under the names the methods below were written with.
  private get runningAgents() { return this.deps.runningAgents(); }
  private get sessions() { return this.deps.sessions(); }
  private get pendingNotesQueue() { return this.deps.pendingNotesQueue(); }
  private queuePendingNote(sessionKey: string, note: string): boolean { return this.deps.queuePendingNote(sessionKey, note); }
  private enqueueForSession(sessionKey: string, task: () => Promise<void>): Promise<void> { return this.deps.enqueueForSession(sessionKey, task); }
  private processContinuity(prompt: string, key: string, audiences: string[] | undefined, turnKind: OwnerText, usageSource: UsageSource): Promise<void> {
    return this.deps.processContinuity(prompt, key, audiences, turnKind, usageSource);
  }
  private notifyOwner(text: OwnerText): Promise<boolean> { return this.deps.notifyOwner(text); }

  /**
   * Tell each session which of its subagents and background commands the last
   * restart or crash cut off — that session ONLY (never rerouted: an agent id
   * is only addressable from the SDK session that started it). Nothing is
   * resumed; the model decides.
   *
   * CUSTODY HAND-OFF, as for the durable inbox's `interrupted` note: the list
   * goes into the durable pending-notes store, which keeps a note until a turn
   * that TOOK it ran to its normal result (a turn that failed, was refused, or
   * was cut short puts it back). Only once it is persisted there is the ledger
   * entry dropped; a note that could not be persisted leaves the entry, so the
   * next start tells the session again. A background turn is then queued so
   * the note reaches the model now rather than at the next message.
   *
   * With `interruptedAgents.autoResume` the note and the turn ask for each
   * resumable subagent to be resumed right away. They only remind: the resume
   * cap is enforced by the SendMessage hook (RunningAgentsLedger.gateResume),
   * so a repeated reminder is harmless. An agent found interrupted again past
   * its limit is reported to the owner directly, until that send succeeds.
   */
  notifyInterruptedAgents(): void {
    const ledger = this.runningAgents;
    if (!ledger) return;
    const known = new Set(this.sessions.listActiveEntries().map((e) => e.channelKey));
    // A note an earlier start handed off but no turn finished with is still
    // owed: give it its turn again now, not only at the next message.
    const owed = new Set([...known].filter((key) =>
      this.pendingNotesQueue.peekNotes(key).some((n) => n.includes('<tomo-event type="interrupted-agents"'))));
    for (const [key, records] of ledger.pendingBySession()) {
      if (!known.has(key)) {
        log.warn({ sessionKey: key, count: records.length }, "Interrupted subagents belong to an unknown session; dropping the notice");
        ledger.acknowledge(key);
        continue;
      }
      const autoResume = config.interruptedAgentsAutoResume
        ? { failed: new Set(records.filter((r) => isResumable(r) && ledger.resumeCount(key, r.taskId) >= MAX_AUTO_RESUMES).map((r) => r.taskId)) }
        : undefined;
      if (!this.queuePendingNote(key, formatTomoEvent("interrupted-agents", formatInterruptedAgentsNotice(records, undefined, autoResume)))) {
        log.error({ sessionKey: key }, "Could not persist the interrupted-subagents note; kept for the next start");
        continue;
      }
      ledger.acknowledge(key);
      owed.add(key);
      log.info({ sessionKey: key, ids: records.map((r: RunningTaskRecord) => r.taskId) }, "Reporting subagents interrupted by the last restart");
    }
    this.sendOwedResumeFailures(ledger);
    const prompt = formatTomoEvent(
      "interrupted-agents",
      config.interruptedAgentsAutoResume
        ? "Startup check after a restart: if a note above lists interrupted subagents, for each resumable one use SendMessage to resume it right away, "
          + "unless the owner has explicitly said not to, or it has already been resumed or has finished since (check the conversation): "
          + "tell it it was interrupted by a restart, have it first check how far it got and which side effects "
          + "(commits, pushes, messages sent, files changed) already happened, then continue without redoing them. "
          + "Skip any the note marks otherwise; Explore/Plan subagents and background commands cannot be resumed. "
          + `If no note lists any, there is nothing to do. ${CONTINUITY_DELIVERY_NOTE}`
        : "Startup check after a restart: if a note above lists interrupted subagents or commands, decide whether each is "
          + `still worth continuing; otherwise there is nothing to do. ${CONTINUITY_DELIVERY_NOTE}`,
      { name: "check" },
    );
    for (const key of owed) {
      // A sub-session's note waits for its own next turn (the resume after
      // this restart): it is not woken outside its scheduler.
      if (isTaskSessionKey(key)) continue;
      this.enqueueForSession(key, () => this.processContinuity(prompt, key, undefined, ownerT("notices")("suppressed.turn.interruptedAgents"), "restart"))
        .catch((err) => log.error({ err, sessionKey: key }, "Interrupted-subagents notice failed in queue"));
    }
  }

  /**
   * A forced compaction closed `key`'s session and with it these background
   * tasks (agent/force-compactor.ts): told and resumed exactly like work a
   * restart cut off (notifyInterruptedAgents) — the ledger already holds them
   * as interrupted, the note goes to the durable pending-notes store before
   * the ledger entry is dropped (a note that cannot be stored leaves it for
   * the next start), and a background turn brings it to the model now. A
   * sub-session's note waits for its own next turn.
   */
  reportForceInterrupted(key: string, current: RunningTaskRecord[]): void {
    const ledger = this.runningAgents;
    if (!ledger) return;
    // Everything still owed for the key (an earlier note that could not be
    // stored included): the acknowledgement below drops all of it.
    const records = ledger.pendingBySession().get(key) ?? current;
    const autoResume = config.interruptedAgentsAutoResume
      ? { failed: new Set(records.filter((r) => isResumable(r) && ledger.resumeCount(key, r.taskId) >= MAX_AUTO_RESUMES).map((r) => r.taskId)) }
      : undefined;
    if (!this.queuePendingNote(key, formatTomoEvent("interrupted-agents", formatInterruptedAgentsNotice(records, undefined, autoResume, "force-compact")))) {
      log.error({ sessionKey: key }, "Could not persist the note about work a forced compaction interrupted; kept for the next start");
      return;
    }
    ledger.acknowledge(key);
    log.info({ sessionKey: key, ids: records.map((r) => r.taskId) }, "Reporting background work a forced compaction interrupted");
    if (isTaskSessionKey(key)) return;
    const prompt = formatTomoEvent(
      "interrupted-agents",
      config.interruptedAgentsAutoResume
        ? "Check after a forced compaction: the note above lists the background work it cut off. For each resumable subagent use SendMessage to resume it right away, "
          + "unless the owner has explicitly said not to, or it has already been resumed or has finished since: "
          + "tell it it was interrupted when the session was compacted, have it first check how far it got and which side effects "
          + "(commits, pushes, messages sent, files changed) already happened, then continue without redoing them. "
          + "Skip any the note marks otherwise; Explore/Plan subagents and background commands cannot be resumed (rerun them if still needed). "
          + CONTINUITY_DELIVERY_NOTE
        : "Check after a forced compaction: the note above lists the background work it cut off; decide whether each is still worth continuing. "
          + CONTINUITY_DELIVERY_NOTE,
      { name: "check" },
    );
    this.enqueueForSession(key, () => this.processContinuity(prompt, key, undefined, ownerT("notices")("suppressed.turn.interruptedAgents"), "background"))
      .catch((err) => log.error({ err, sessionKey: key }, "Forced-compaction resume turn failed in queue"));
  }

  /** Tell the owner (no model turn) which subagents failed past their resume limit; unsent ones are tried again next start. */
  private sendOwedResumeFailures(ledger: RunningAgentsLedger): void {
    const bySession = new Map<string, string[]>();
    for (const { sessionKey, taskId } of ledger.owedFailureNotices()) bySession.set(sessionKey, [...(bySession.get(sessionKey) ?? []), taskId]);
    for (const [sessionKey, ids] of bySession) {
      log.warn({ sessionKey, ids }, "Interrupted subagents are past their resume limit; reporting them as failed");
      void this.notifyOwner(ownerT("notices")("interruptedAgents.autoResumeFailed", {
        count: ids.length, session: sessionKey, max: MAX_AUTO_RESUMES, agents: ids.join("\n"),
      }))
        .then((sent) => { if (sent) ledger.failureNoticeSent(sessionKey, ids); })
        .catch((err) => log.warn({ err, sessionKey }, "Could not tell the owner about failed interrupted subagents"));
    }
  }
}
