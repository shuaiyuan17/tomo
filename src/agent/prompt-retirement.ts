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

/** Does `key` compact inside its live process (a group with `lcm.groupCompactStyle = "sdk"`)? Tasks are not counted (no identity parts). */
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
 * of sessions marked prompt-stale. Such a session stays in the manager's map,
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
   * Mark prompt-stale the live sessions that compact in-process when the
   * identity parts change (`buildIdentityPrompt`); memory and roster edits are
   * told as notes instead. Why only those: an in-process compaction records the
   * prompt its process started with (SDK 0.3.337), so closing a stale process
   * first lets it record the new text; an LCM-compacted session gains nothing
   * and would lose its background work and warm process. Tasks are left out (no
   * identity parts). Each is retired at its own next idle boundary
   * (retireWhenIdle), never on the spot: that would orphan an in-flight turn.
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

  /**
   * Retire the key's live session at its next idle boundary, whatever kind it
   * is: its static prompt changed (a space's instructions), and the next
   * session resumes the conversation on the new one.
   */
  retireKey(key: string): void {
    for (const [k, session] of this.host.sessions()) {
      if (k !== key || this.promptStale.has(session) || this.host.isClosing(session)) continue;
      this.mark(key, session);
    }
  }

  /** Retire `session` at its next idle boundary (now, if it is idle). */
  private mark(key: string, session: RuntimeSession): void {
    this.promptStale.add(session);
    void this.retireWhenIdle(key, session);
  }

  /**
   * Close a prompt-stale session once truly idle (synchronously if it already
   * is): closing a busy one would make runWithRetry re-run its turn and repeat
   * side effects. Closed via closeToResume: a missing id is stored first and
   * the entry stays, closing, until the child exits, so the next session
   * resumes this conversation and not beside a live writer.
   */
  private async retireWhenIdle(key: string, session: RuntimeSession): Promise<void> {
    // Re-check after waitForIdle: a queued send() can start a turn first.
    // Background tasks count too (close() kills them), up to a cap that starts
    // at the first foreground-idle moment, so a hung task cannot keep a stale
    // prompt forever and a late-launched agent still gets its wait.
    let backgroundDeadline: number | null = null;
    let backgroundCapHit = false;
    // Every exit from a wait re-checks isBusy(): a new turn can start during
    // the wait on background work, and retiring then would reject it.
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
    // shutdown) during the wait: nothing left to retire.
    if (!this.host.isCurrent(key, session)) return;
    this.host.closeToResume(key, session);
    log.info({ key }, "Prompt-stale session retired at idle boundary");
  }
}
