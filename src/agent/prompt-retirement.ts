import { createHash } from "node:crypto";
import { log } from "../logger.js";
import type { RuntimeSession } from "../runtime/session.js";
import { isTaskSessionKey } from "../sessions/keys.js";
import { flattenSystemPrompt } from "../workspace/system-prompt-blocks.js";
import type { LiveSessionManagerDeps } from "./live-session-manager-deps.js";
import { usesLcmCompact } from "./sdk-options.js";

/**
 * How long a prompt-stale session may wait for its background tasks before it
 * is retired anyway. Long enough for a typical subagent run, short enough that
 * a hung task cannot pin a stale system prompt for the rest of the day.
 */
export const PROMPT_RETIRE_BACKGROUND_WAIT_MS = 2 * 60 * 60 * 1000;

/**
 * After the background set drains, how long the follow-up turn that reports
 * the finished task counts as still due: a prompt-stale retirement waits this
 * long for it, and the idle reaper, a compact reservation and the
 * prompt-variant switch hold off for this long.
 */
export const TASK_REPORT_WAIT_MS = 10 * 60 * 1000;

/**
 * Whether the session on `key` compacts inside its live process (SDK
 * auto-compaction is on for it: a group with `lcm.groupCompactStyle = "sdk"`)
 * rather than through tomo's LCM (an on-disk rewrite and a reload). Task
 * sessions compact in-process too (`/compact`), but are not counted here:
 * only the identity sweep asks, and a task's prompt has no identity parts.
 * See PromptRetirement.sweep.
 */
function compactsInProcess(key: string): boolean {
  return !isTaskSessionKey(key) && !usesLcmCompact(key);
}

/** What the retirement reads of the manager's session map, and the close it asks for. */
export interface PromptRetirementHost {
  /** Every session in the manager's map, by key. */
  sessions(): Iterable<[string, RuntimeSession]>;
  /** A reaped session whose CLI child is still exiting. */
  isClosing(session: RuntimeSession): boolean;
  /** Is `session` still the key's entry in the map? */
  isCurrent(key: string, session: RuntimeSession): boolean;
  /** The manager's close for a session whose conversation goes on (`closeToResume`). */
  closeToResume(key: string, session: RuntimeSession): void;
}

/**
 * Which live sessions run on an out-of-date identity prompt, and their
 * retirement. Owns the hash of the identity prompt as last seen and the set
 * of sessions marked prompt-stale. Such a session STAYS in the manager's map,
 * so an in-flight conversation keeps its steering target; each is retired at
 * its own next idle boundary instead of all at once.
 */
export class PromptRetirement {
  private promptStale = new Set<RuntimeSession>();
  private lastPromptHash: string = "";

  constructor(private readonly deps: Pick<LiveSessionManagerDeps, "buildIdentityPrompt">, private readonly host: PromptRetirementHost) {}

  /** Is `session` marked prompt-stale (a retirement is in charge of it)? */
  has(session: RuntimeSession): boolean {
    return this.promptStale.has(session);
  }

  /** `session` was closed by another path: its mark goes with it. */
  forget(session: RuntimeSession): void {
    this.promptStale.delete(session);
  }

  /** Shutdown: also a mark a waiting retirement still holds on a session no longer mapped. */
  clear(): void {
    this.promptStale.clear();
  }

  /**
   * Detect changes to the prompt's IDENTITY parts (SOUL, AGENT, IDENTITY,
   * harness rules — `buildIdentityPrompt`) and mark the live sessions that
   * compact IN-PROCESS prompt-stale (`compactsInProcess`). MEMORY.md and
   * people-roster edits do not count: a live session is told about those as a
   * note before its next turn (prompt-context-notes.ts).
   *
   * WHY ONLY THOSE. The SDK records a conversation's system prompt and every
   * resume sends that record, whatever prompt it is handed. A compaction
   * inside a live process (SDK auto-compaction, `/compact`) writes a new
   * record: the prompt THAT PROCESS was started with (checked on SDK
   * 0.3.337). So for a session that compacts in-process, closing a stale
   * process before its compaction is what lets the compaction record the new
   * text. A session tomo's LCM compacts (on disk, then a reload: a new process
   * built from the current files) gains nothing from a retirement — the
   * resume replays the record either way — and lost its background work, MCP
   * connections and warm process for it. Those are left alone.
   *
   * A task session (`task:`) compacts in-process too, but is left out: its
   * prompt does not include the identity parts.
   *
   * A stale session is not retired on the spot: yanking a busy one out of the
   * map orphaned its in-flight turn as a steering target. Each is retired at
   * its own next idle boundary (no turn in flight, no queued/steered work) by
   * retireWhenIdle, so active conversations finish undisturbed.
   */
  sweep(): void {
    const currentHash = createHash("sha256").update(flattenSystemPrompt(this.deps.buildIdentityPrompt())).digest("hex");
    if (this.lastPromptHash && currentHash !== this.lastPromptHash) {
      log.info("System prompt changed; retiring live sessions that compact in-process at their next idle boundary");
      for (const [key, session] of this.host.sessions()) {
        // A closing (reaped) entry is already on its way out; retiring it
        // would drop it from the map before its CLI has exited.
        if (this.promptStale.has(session) || this.host.isClosing(session)) continue;
        if (!compactsInProcess(key)) continue;
        this.mark(key, session);
      }
    }
    this.lastPromptHash = currentHash;
  }

  /** Retire `session` at its next idle boundary (now, if it is idle). */
  private mark(key: string, session: RuntimeSession): void {
    this.promptStale.add(session);
    void this.retireWhenIdle(key, session);
  }

  /**
   * Close a prompt-stale session once it is truly idle — the next message for
   * its key then starts a process with the new prompt, which the session's
   * next in-process compaction records. An already-idle
   * session closes synchronously (its idle boundary is now). Closing a busy
   * session instead would reject its in-flight turn, and runWithRetry's
   * reset-and-retry branch would re-run the whole turn, repeating side effects
   * its first half already performed — so the close waits for true idleness.
   *
   * Closed like any session whose conversation goes on (closeToResume): an
   * SDK id the registry has not stored yet is stored first (a refused write
   * is logged, and the session closes anyway), and the entry stays, closing,
   * until the CLI child has exited. Retiring used to drop the entry at once
   * and skip the store, so the next session could resume another
   * conversation than this one, next to a child still writing.
   */
  private async retireWhenIdle(key: string, session: RuntimeSession): Promise<void> {
    // waitForIdle resolves when no turn is in flight, but a queued send()
    // woken by the same turn-completion can start a new turn before this
    // continuation runs — re-check so a live conversation is never cut.
    //
    // Background tasks count too. A turn that launched a background subagent
    // ends while the subagent keeps working, and close() kills it mid-run —
    // so an edit to a prompt file (SOUL.md…) during a long agent run used to
    // cut the agent off. Wait for the SDK to report the
    // background set empty, but only up to a cap: a hung task must not keep
    // a stale prompt alive forever.
    // The cap starts at the first foreground-idle moment with background work,
    // not when retirement was scheduled: a long turn must not use it up and
    // leave a subagent it launched at the very end with no wait at all.
    let backgroundDeadline: number | null = null;
    let backgroundCapHit = false;
    // Every exit from a wait re-checks isBusy(): a new turn can start while
    // we wait on background work, and retiring then would reject it.
    // A runtime with no background tasks is never waited on: idle is idle.
    const tasks = session.tasks;
    const waitingOnBackground = () =>
      !!tasks && (tasks.hasActiveBackgroundTasks() || tasks.isAwaitingTaskReport());
    while (session.isAlive() && (session.isBusy() || (waitingOnBackground() && !backgroundCapHit))) {
      if (session.isBusy()) {
        await session.waitForIdle();
        continue;
      }
      backgroundDeadline ??= Date.now() + PROMPT_RETIRE_BACKGROUND_WAIT_MS;
      const remaining = backgroundDeadline - Date.now();
      if (remaining <= 0) {
        backgroundCapHit = true;
      } else if (tasks?.hasActiveBackgroundTasks()) {
        log.info({ key }, "Prompt-stale session has live background tasks; deferring retirement");
        if (!(await tasks.waitForBackgroundIdle(remaining))) backgroundCapHit = true;
      } else {
        // Drained: wait for the follow-up turn that reports the task's
        // result. Bounded separately, since the result may instead have been
        // folded into a turn that was already running.
        if (!(await session.waitForTurnStart(Math.min(remaining, TASK_REPORT_WAIT_MS)))) {
          backgroundCapHit = true;
        }
      }
      if (backgroundCapHit) {
        log.warn({ key }, "Prompt-stale session's background work outlasted the wait; retiring at the next idle boundary");
      }
    }
    this.promptStale.delete(session);
    // Replaced or closed by another path (error reset, compact reload,
    // shutdown) while we waited — nothing left to retire.
    if (!this.host.isCurrent(key, session)) return;
    this.host.closeToResume(key, session);
    log.info({ key }, "Prompt-stale session retired at idle boundary");
  }
}
