import { statSync } from "node:fs";
import { getSdkSessionPath } from "../sessions/index.js";
import { log } from "../logger.js";
import { prepareSessionRewind, RewindError, rewindFailureMessage, SessionHistoryChangedError, type PreparedRewind } from "./session-rewind.js";
import { sleep } from "../sleep.js";
import type { RewindOutcome } from "./agent-turn-types.js";

export interface SettleOptions {
  /** The transcript must be unchanged for this long before it is read. */
  quietMs?: number;
  /** Give up waiting for quiet after this long and let the snapshot guard decide. */
  maxWaitMs?: number;
  pollMs?: number;
  /** Total prepare attempts when the snapshot guard trips (1 + retries). */
  attempts?: number;
  /** Shutdown. Checked between every wait and attempt; a fork prepared after
   *  it fired is discarded, never published. */
  signal?: AbortSignal;
}

const DEFAULTS: Required<Omit<SettleOptions, "signal">> = { quietMs: 500, maxWaitMs: 5_000, pollMs: 50, attempts: 3 };

export const HISTORY_KEPT_CHANGING = rewindFailureMessage({ kind: "kept_changing" });

function fileVersion(path: string): { version: string; mtimeMs: number } {
  try {
    const { dev, ino, size, mtimeNs, ctimeNs, mtimeMs } = statSync(path, { bigint: true });
    return { version: [dev, ino, size, mtimeNs, ctimeNs].join(":"), mtimeMs: Number(mtimeMs) };
  } catch {
    // Missing or unreadable: nothing is being appended to it; prepare reports it.
    return { version: "unavailable", mtimeMs: 0 };
  }
}

/**
 * Wait until the file has not changed for `quietMs`, measured from its last
 * modification — so a transcript that went quiet long ago costs no wait.
 * Resolves false if it was still changing at `maxWaitMs`.
 */
export async function waitForQuietFile(path: string, quietMs: number, maxWaitMs: number, pollMs: number, signal?: AbortSignal): Promise<boolean> {
  const deadline = Date.now() + maxWaitMs;
  const initial = fileVersion(path);
  let version = initial.version;
  let quietSince = Math.min(Date.now(), initial.mtimeMs);
  while (Date.now() - quietSince < quietMs) {
    if (Date.now() >= deadline || signal?.aborted) return false;
    await sleep(pollMs);
    const next = fileVersion(path).version;
    if (next !== version) {
      version = next;
      quietSince = Date.now();
    }
  }
  return true;
}

/**
 * prepareSessionRewind, made robust to the writer /rewind itself just stopped.
 *
 * Closing a live session ends the SDK's event stream at once, but the CLI
 * child is still exiting and appends its exit-time records (last-prompt,
 * cost-state, …) to the transcript afterwards. A snapshot taken in that window
 * trips the guard. So: wait for the transcript to go quiet, prepare, and
 * publish; if the guard still trips — during prepare or at `publish` — discard
 * the fork and try again, up to `attempts` times in all. Any other failure is
 * final. `publish` must be synchronous (the guard must not yield before the
 * link swap); a throw from it discards the fork.
 */
export async function prepareSettledSessionRewind(
  sessionId: string,
  count: number,
  workspaceDir: string,
  sdkSessionsDir: string,
  publish: (prepared: PreparedRewind) => void,
  options: SettleOptions = {},
): Promise<PreparedRewind> {
  const { quietMs, maxWaitMs, pollMs, attempts } = { ...DEFAULTS, ...options };
  const { signal } = options;
  const aborted = () => new RewindError({ kind: "stopping" });
  const path = getSdkSessionPath(sessionId, sdkSessionsDir);
  for (let attempt = 1; ; attempt++) {
    if (signal?.aborted) throw aborted();
    if (!await waitForQuietFile(path, quietMs, maxWaitMs, pollMs, signal)) {
      if (signal?.aborted) throw aborted();
      log.warn({ sessionId, attempt, maxWaitMs }, "Rewind: transcript still changing; trying anyway");
    }
    try {
      const prepared = await prepareSessionRewind(sessionId, count, workspaceDir, sdkSessionsDir);
      try {
        if (signal?.aborted) throw aborted();
        publish(prepared);
      } catch (err) {
        await prepared.discard();
        throw err;
      }
      return prepared;
    } catch (err) {
      if (!(err instanceof SessionHistoryChangedError)) throw err;
      if (attempt >= attempts) {
        log.warn({ sessionId, attempts }, "Rewind: transcript kept changing; giving up");
        throw new SessionHistoryChangedError("kept_changing");
      }
      log.info({ sessionId, attempt }, "Rewind: transcript changed while preparing; retrying");
    }
  }
}

export interface RewindCoordinatorDeps {
  getSdkSessionId: (key: string) => string | undefined;
  replaceSdkSessionId: (key: string, expectedId: string, nextId: string | undefined) => void;
  suspendForRewind: (key: string) => Promise<{ stoppedTurn: boolean; droppedMessages: number; release(): void }>;
  isStopping: () => boolean;
  workspaceDir: () => string;
  sdkSessionsDir: () => string;
}

/**
 * Serializes `/rewind` per session key and coordinates shutdown abort/drain.
 * Not on the session queue (the owner reaches for it when a turn is stuck).
 */
export class RewindCoordinator {
  private readonly rewinds = new Map<string, Promise<void>>();
  private readonly activeRewinds = new Set<Promise<unknown>>();
  private readonly abortController = new AbortController();

  constructor(private readonly deps: RewindCoordinatorDeps) {}

  rewind(key: string, count: number): Promise<RewindOutcome> {
    const previous = this.rewinds.get(key) ?? Promise.resolve();
    const run = previous.then(() => this.rewindNow(key, count));
    const settled = run.then(() => {}, () => {});
    this.rewinds.set(key, settled);
    this.activeRewinds.add(settled);
    void settled.then(() => {
      this.activeRewinds.delete(settled);
      if (this.rewinds.get(key) === settled) this.rewinds.delete(key);
    });
    return run;
  }

  /** Abort in-flight rewinds and wait for them under the caller's bounded shutdown step. */
  async stop(runBounded: (run: () => Promise<unknown>) => Promise<void>): Promise<void> {
    this.abortController.abort();
    if (this.activeRewinds.size === 0) return;
    const rewinds = [...this.activeRewinds];
    await runBounded(() => Promise.allSettled(rewinds));
  }

  private async rewindNow(key: string, count: number): Promise<RewindOutcome> {
    const stopping = () => new RewindError({ kind: "stopping" });
    if (this.deps.isStopping()) throw stopping();
    // A brand-new conversation has no stored SDK id until its first turn
    // returns a result — so a FIRST turn that is stuck has none either. There
    // is nothing to fork, but the owner still needs the turn stopped.
    // Always suspended, even then: the first turn may still be building its
    // session (not yet busy), and only the hold plus the interrupt stop it.
    const stopOnly = !this.deps.getSdkSessionId(key);
    const suspension = await this.deps.suspendForRewind(key);
    try {
      if (this.deps.isStopping()) throw stopping();
      const sid = this.deps.getSdkSessionId(key);
      if (stopOnly && !sid) {
        if (!suspension.stoppedTurn) throw new RewindError({ kind: "no_conversation" });
        return { count: 0, preview: "", stoppedTurn: suspension.stoppedTurn, droppedMessages: suspension.droppedMessages, nothingToRewind: true };
      }
      if (!sid) throw new RewindError({ kind: "no_conversation" });
      const rewind = await prepareSettledSessionRewind(sid, count, this.deps.workspaceDir(), this.deps.sdkSessionsDir(), (prepared) => {
        if (this.deps.isStopping()) throw stopping();
        prepared.assertUnchanged();
        this.deps.replaceSdkSessionId(key, sid, prepared.sessionId);
      }, { signal: this.abortController.signal });
      return { count: rewind.count, preview: rewind.preview, stoppedTurn: suspension.stoppedTurn, droppedMessages: suspension.droppedMessages };
    } finally {
      suspension.release();
    }
  }
}
