/**
 * Keeps the state of the pull requests the owner's tasks opened, for the web
 * UI. In memory only, and read from here only: what a title says is other
 * people's words, so it never goes on the record, in a prompt or in
 * task_status.
 *
 * - Asked only while somebody looks (a browser read the tasks a moment ago)
 *   or the task itself is still at work; never once it is merged or closed.
 * - Never in a request: a view answers with what is known now, and a change
 *   is told to the page like any other change of a task.
 * - At most MAX_ASKING at a time; one that fails is asked again ever more
 *   rarely, and keeps showing what was last known.
 */
import { log } from "../../logger.js";
import type { WebPullRequest } from "../../web/protocol.js";
import type { PullRequestAnswer, PullRequestStatus } from "./pull-request-client.js";
import { pullRequestKey, pullRequestsOf, type OpenedPullRequest, type PullRequestRef } from "./pull-request-refs.js";
import type { SubsessionRecord } from "./types.js";

export interface PullRequestWatchHost {
  /** The tasks whose pull requests may be asked about: those the owner's browser lists. */
  tasks(): readonly SubsessionRecord[];
  client: { status(ref: PullRequestRef): Promise<PullRequestAnswer> };
  /** What a view shows has changed. */
  changed(): void;
  /** The pull request is older than the call it was read from: take it off the task. */
  notTheTasks(id: string, url: string): void;
  now?: () => number;
}

/** Somebody is looking for this long after a browser read the tasks. An open page with an open pull request reads them every minute. */
export const VIEWED_MS = 150_000;
/** Between two looks at one pull request: while its checks run, otherwise, and while nobody is looking. */
export const CI_RUNNING_MS = 30_000;
export const OPEN_MS = 90_000;
export const UNWATCHED_MS = 5 * 60_000;
/** After a failure: doubled with each one in a row. */
export const RETRY_MS = 60_000;
export const RETRY_MAX_MS = 30 * 60_000;
export const MAX_ASKING = 3;
/** A task's own pull request is created after its command started; the two clocks may differ by this much. */
export const CLOCK_SKEW_MS = 2 * 60_000;
/** For an `unsure` one, whose link another command of the call may have printed: enough for two synced clocks, too short for somebody else's. */
export const UNSURE_SKEW_MS = 10_000;
/** How soon a change of the table is looked into when nothing is due sooner. */
const TABLE_CHANGED_MS = 30_000;

interface Known { status?: PullRequestStatus; askedAt?: number; failures: number; asking: boolean }

const settled = (known: Known | undefined): boolean => known?.status?.state === "merged" || known?.status?.state === "closed";
/**
 * Whether what the host says leaves it the call's own: not created before the call, and for an unsure
 * one by this machine's own account. Undefined while the host has not said.
 */
function isTheCalls(ref: OpenedPullRequest & { at?: number }, status: PullRequestStatus | undefined): boolean | undefined {
  if (status?.createdAt === undefined) return undefined;
  if (ref.at !== undefined && status.createdAt < ref.at - (ref.unsure ? UNSURE_SKEW_MS : CLOCK_SKEW_MS)) return false;
  return !ref.unsure || status.mine === true;
}
/** Its own turns may still move the pull request: it runs, or waits for something other than the owner (CI, a check-back). */
const atWork = (task: SubsessionRecord): boolean => task.status === "active" || (task.status === "waiting" && task.waitingOn === "external");

export class PullRequestWatch {
  private readonly known = new Map<string, Known>();
  private viewedAt = -Infinity;
  private timer: { at: number; handle: NodeJS.Timeout } | undefined;
  private asking = 0;
  private stopped = false;
  /** Hosts whose tool once gave no answer: the log says it once, not at every try. */
  private readonly silent = new Set<string>();
  private readonly now: () => number;

  constructor(private readonly host: PullRequestWatchHost) {
    this.now = host.now ?? Date.now;
  }

  /** A task's pull requests as the browser shows them, with what is known now. */
  view(record: SubsessionRecord): WebPullRequest[] {
    return pullRequestsOf(record).flatMap((ref) => {
      const status = this.known.get(pullRequestKey(ref.url))?.status;
      if (!(isTheCalls(ref, status) ?? !ref.unsure)) return [];
      return [{
        url: ref.url, provider: ref.provider, number: ref.number,
        ...(status ? {
          state: status.state,
          ...(status.ci ? { ci: status.ci } : {}),
          ...(status.title ? { title: status.title } : {}),
          ...(status.additions !== undefined ? { additions: status.additions } : {}),
          ...(status.deletions !== undefined ? { deletions: status.deletions } : {}),
        } : {}),
      }];
    });
  }

  /** A browser read the tasks. */
  viewed(): void {
    const looking = this.looking();
    this.viewedAt = this.now();
    // While somebody looks, the timer already stands for whatever is due next.
    if (!looking) this.wake(0);
  }

  /** A task's call opened one. */
  noted(): void { this.wake(0); }

  /** The table changed: a task may have started work again, or a cloud task opened one. */
  tableChanged(): void { this.wake(TABLE_CHANGED_MS); }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer.handle);
    this.timer = undefined;
  }

  private looking(): boolean { return this.now() - this.viewedAt < VIEWED_MS; }

  private wake(inMs: number): void {
    if (this.stopped) return;
    const at = this.now() + inMs;
    if (this.timer && this.timer.at <= at) return;
    if (this.timer) clearTimeout(this.timer.handle);
    const handle = setTimeout(() => { this.timer = undefined; this.look(); }, inMs);
    handle.unref?.();
    this.timer = { at, handle };
  }

  /** Ask about what is due, and set the timer for what is due next (none: nobody looks and no task is at work). */
  private look(): void {
    if (this.stopped) return;
    let tasks: readonly SubsessionRecord[];
    try { tasks = this.host.tasks(); }
    catch (err) { log.debug({ err }, "Pull requests: the tasks cannot be read right now"); this.wake(RETRY_MS); return; }
    const now = this.now();
    const looking = this.looking();
    const listed = new Set<string>();
    let next = Infinity;
    for (const task of tasks) {
      for (const ref of pullRequestsOf(task)) {
        const key = pullRequestKey(ref.url);
        const known = this.known.get(key) ?? { failures: 0, asking: false };
        if (isTheCalls(ref, known.status) === false) {
          log.info({ id: task.id, url: ref.url }, "Pull request was there before the task's command, or is another account's; not the task's");
          this.host.notTheTasks(task.id, ref.url);
          continue;
        }
        listed.add(key);
        this.known.set(key, known);
        if (settled(known) || known.asking || !(looking || atWork(task))) continue;
        const due = known.askedAt === undefined ? now : known.askedAt + wait(known, looking);
        if (due > now) next = Math.min(next, due);
        else if (this.asking < MAX_ASKING) void this.ask(ref, known);
        // Otherwise the next answer looks again.
      }
    }
    for (const [key, known] of this.known) if (!listed.has(key) && !known.asking) this.known.delete(key);
    if (next !== Infinity) this.wake(next - now);
  }

  private async ask(ref: PullRequestRef, known: Known): Promise<void> {
    known.asking = true;
    this.asking++;
    const before = JSON.stringify(known.status);
    let answer: PullRequestAnswer;
    try { answer = await this.host.client.status(ref); }
    catch (err) { log.debug({ err, url: ref.url }, "Pull request could not be read"); answer = { ok: false, reason: "failed" }; }
    this.asking--;
    known.asking = false;
    known.askedAt = this.now();
    if (answer.ok) {
      known.failures = 0;
      known.status = answer.status;
    } else {
      known.failures++;
      if (!this.silent.has(ref.host)) {
        this.silent.add(ref.host);
        log.info({ host: ref.host, reason: answer.reason }, "Pull request state not known (unavailable: gh / glab is missing or not signed in to this host)");
      }
    }
    if (this.stopped) return;
    // First, so one that is not the task's is gone before the page reads again.
    this.look();
    if (JSON.stringify(known.status) !== before) this.host.changed();
  }
}

function wait(known: Known, looking: boolean): number {
  if (known.failures > 0) return Math.min(RETRY_MAX_MS, RETRY_MS * 2 ** (known.failures - 1));
  return !looking ? UNWATCHED_MS : known.status?.ci === "running" ? CI_RUNNING_MS : OPEN_MS;
}
