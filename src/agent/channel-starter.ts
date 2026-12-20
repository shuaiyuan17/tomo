/**
 * Starts the channels so that one that cannot start does not take the others
 * down.
 *
 * - A setup problem we recognise (imsg missing, no Full Disk Access, a
 *   Telegram token Telegram does not accept) is reported as down with a reason
 *   and a fix, torn down, and left out until the next start: fixing it takes
 *   the person, and a restart.
 * - A passing failure the channel retries by itself (it rejects with
 *   {@link ChannelStartRetrying}: Telegram unreachable) is reported as down,
 *   kept, and reported up when it recovers.
 * - Anything else (a failure nobody recognised, a bug) fails the start: the
 *   channel's state is unknown, a clean process is the safe retry, and the
 *   LaunchAgent paces it. So does a start where no channel came up at all.
 */
import { ChannelStartRetrying, type Channel } from "../channels/types.js";
import { log } from "../logger.js";
import { explainChannelStartError, type StartupProblem } from "../startup-errors.js";
import type { ChannelHealth } from "../startup-report.js";

/** How long a failed channel's teardown may take before startup moves on without it. */
const FAILED_CHANNEL_TEARDOWN_MS = 5_000;

export class NoChannelStartedError extends Error {
  constructor(readonly problems: ReadonlyArray<{ channel: string; problem: StartupProblem }>) {
    super(`No channel could start. ${problems.map((p) => `${p.channel}: ${p.problem.reason}`).join(" ")}`);
    this.name = "NoChannelStartedError";
  }
}

export interface StartChannelsOptions {
  onHealth?: (channel: string, health: ChannelHealth) => void;
  explain?: (channel: string, err: unknown) => StartupProblem;
  now?: () => number;
}

/**
 * Start every channel. Resolves with the channels that are up or retrying;
 * the ones that failed with a setup problem have been torn down. Rejects
 * (with the channel's own error) when one failed for any other reason, and
 * with {@link NoChannelStartedError} when every one failed on a setup problem.
 */
export async function startChannels(channels: readonly Channel[], opts: StartChannelsOptions = {}): Promise<Channel[]> {
  const explain = opts.explain ?? ((name: string, err: unknown) => explainChannelStartError(name, err));
  const now = opts.now ?? Date.now;
  const report = (name: string, health: ChannelHealth): void => {
    try { opts.onHealth?.(name, health); } catch (err) { log.warn({ err }, "Channel health listener threw"); }
  };

  for (const ch of channels) report(ch.name, { state: "starting" });
  // An unexpected failure fails the start at once: no waiting on a slow
  // channel for a process that is about to exit anyway.
  let failFast!: (err: unknown) => void;
  const fatal = new Promise<never>((_, reject) => { failFast = reject; });
  fatal.catch(() => {});
  const attempts = Promise.all(channels.map(async (ch) => {
    try {
      await Promise.resolve().then(() => ch.start());
      report(ch.name, { state: "up", since: now() });
      return { ch, ok: true as const };
    } catch (err) {
      const problem = explain(ch.name, err);
      if (err instanceof ChannelStartRetrying) {
        log.warn({ channel: ch.name }, `${ch.name} could not start yet: ${problem.reason}`);
        report(ch.name, { state: "down", since: now(), problem });
        err.recovered.then(() => {
          log.info({ channel: ch.name }, `${ch.name} is up`);
          report(ch.name, { state: "up", since: now() });
        }, () => {});
        return { ch, ok: true as const };
      }
      log.error({ err, channel: ch.name, fix: problem.fix }, `${ch.name} could not start: ${problem.reason}`);
      report(ch.name, { state: "down", since: now(), problem });
      // Not a setup mistake we can name: let a fresh process try.
      if (!problem.setup) failFast(err);
      // Shut its door now, before the others finish: nothing of it (a
      // restart timer of its own) may come alive in the meantime.
      else try { ch.closeIngestion(); } catch { /* torn down below */ }
      return { ch, ok: false as const, err, problem };
    }
  }));
  const results = await Promise.race([attempts, fatal]);

  const failed = results.filter((r) => !r.ok);
  if (channels.length > 0 && failed.length === channels.length) {
    throw new NoChannelStartedError(failed.map((r) => ({ channel: r.ch.name, problem: r.problem })));
  }
  await Promise.all(failed.map((r) => tearDownFailed(r.ch)));
  return results.filter((r) => r.ok).map((r) => r.ch);
}

/** Best effort and bounded: a channel that never started has little to tear down. */
async function tearDownFailed(ch: Channel): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      ch.teardown(),
      new Promise<void>((resolve) => { timer = setTimeout(resolve, FAILED_CHANNEL_TEARDOWN_MS); }),
    ]);
  } catch (err) {
    log.warn({ err, channel: ch.name }, "Tearing down a channel that failed to start failed");
  } finally {
    if (timer) clearTimeout(timer);
  }
}
