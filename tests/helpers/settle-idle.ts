import { createHook } from "node:async_hooks";
import { execFileSync } from "node:child_process";
import { closeSync, mkdtempSync, openSync, rmSync } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TestRunner } from "vitest";

/**
 * Settling a harness's world until nothing more happens, shared by the
 * harnesses that run the real Agent on a real home (`ingress-harness.ts`'s
 * `quiesce`, `channel-journey-harness.ts`'s `idle`): rounds of real
 * event-loop turns, each compared with the last by what the harness can see
 * move, and the file system requests the world still has out.
 *
 * A wait that ends without the world settling throws, naming what still moved
 * and the I/O still out. Returning instead would let the test go on against a
 * world still writing, and fail (or pass) on some later assertion depending
 * on how long the OS took.
 */

/**
 * Rounds in which something still moved before the run is called a runaway:
 * far more than any run needs to settle. A round spent only waiting on a file
 * request is not one of them: rounds spin at the event loop's speed (4000
 * pass in about 150 ms with nothing to do), so counting them would give a
 * request a fraction of a second, which a loaded runner's disk overshoots.
 */
export const IDLE_ROUNDS = 4000;
/** Real time a wait may take outside a running test (no test timeout to stay inside). */
const IDLE_BUDGET_MS = 4_000;

/**
 * When a wait gives up, in `performance.now()` time: shortly before the
 * running test's own timeout, so the harness's message (what still moved,
 * what I/O was out) is reported instead of vitest's bare timeout. How long the
 * OS takes over a request is the machine's load, so no tighter bound is the
 * harness's to set.
 */
export function giveUpAt(): number {
  const test = TestRunner.getCurrentTest();
  const started = test?.result?.startTime;
  if (!test?.timeout || started === undefined) return performance.now() + IDLE_BUDGET_MS;
  // `startTime` is wall-clock ms read with vitest's own `Date.now` (harnesses fake `Date`, not `performance`).
  return started - performance.timeOrigin + test.timeout - Math.min(1_000, test.timeout / 4);
}

/** libuv requests and handles open now, by kind (`process.getActiveResourcesInfo()`). */
function countResources(): Map<string, number> {
  const out = new Map<string, number>();
  for (const r of process.getActiveResourcesInfo()) out.set(r, (out.get(r) ?? 0) + 1);
  return out;
}

/**
 * File system requests, by async id, from creation to destruction, named as
 * `getActiveResourcesInfo` names them. Seen through async_hooks because that
 * list misses requests still queued for libuv's pool: on Node 26 a
 * `readFile`, `writeFile` or `appendFile` (one FSREQCALLBACK for the whole
 * file) is not in it until a pool thread takes it, so a busy pool looked
 * idle. A FileHandle is not a request (its destroy waits for the collector).
 */
const FS_REQUESTS: Record<string, string> = { FSREQCALLBACK: "FSReqCallback", FSREQPROMISE: "FSReqPromise", FILEHANDLECLOSEREQ: "FileHandleCloseReq" };
const fsRequests = new Map<number, string>();
createHook({
  trackPromises: false,
  init(id, type) { const name = FS_REQUESTS[type]; if (name) fsRequests.set(id, name); },
  destroy(id) { fsRequests.delete(id); },
}).enable();

/**
 * The I/O out when a harness was made: a file request out now and not then,
 * or more of another kind of request or handle than then, is the world's.
 */
export class IoBaseline {
  private readonly base = countResources();
  private readonly baseRequests = new Set(fsRequests.keys());

  /** Requests and handles out beyond the baseline (timers and immediates aside), by kind, as counts over it. */
  over(): Array<[string, number]> {
    const out = new Map<string, number>();
    for (const [id, name] of fsRequests) if (!this.baseRequests.has(id)) out.set(name, (out.get(name) ?? 0) + 1);
    for (const [kind, n] of countResources()) {
      // The file requests are counted above, by identity.
      if (kind === "Immediate" || kind === "Timeout" || kind === "FSReqCallback" || kind === "FSReqPromise" || kind === "FileHandleCloseReq") continue;
      const over = n - (this.base.get(kind) ?? 0);
      if (over > 0) out.set(kind, over);
    }
    return [...out];
  }
}

interface IdleWait {
  /** One round: real event-loop turns, no time passes. */
  settle(): Promise<void>;
  /** Everything the harness sees move, as one string: the same in two rounds means nothing moved. */
  activity(): string;
  io: IoBaseline;
  /** Called after each round; throws to end the wait at once (a disposed harness, a runaway transport). */
  check?(): void;
}

/**
 * Settle until nothing moved in two rounds and no request of the world's is
 * out. Throws, naming what still moved and the I/O still out:
 * - after `IDLE_ROUNDS` rounds in which something moved (the world answering
 *   itself, a retry loop);
 * - shortly before the test's own timeout (`giveUpAt`), with only a request
 *   out and nothing else moving: a request the OS never finishes, or one
 *   slower than the test allows. Such a round costs nothing against
 *   `IDLE_ROUNDS`.
 */
export async function settleUntilIdle(w: IdleWait): Promise<void> {
  let last = "";
  let still = 0;
  let moved = 0;
  let rounds = 0;
  const began = performance.now();
  const end = giveUpAt();
  for (;;) {
    await w.settle();
    rounds++;
    w.check?.();
    const sig = w.activity();
    if (sig !== last) { moved++; still = 0; }
    else if (w.io.over().length > 0) still = 0;
    else if (++still >= 2) return;
    last = sig;
    if (moved >= IDLE_ROUNDS) throw notIdle(`${IDLE_ROUNDS} rounds in which something moved`, last, w.io);
    if (performance.now() >= end) throw notIdle(`${rounds} rounds, ${Math.round(performance.now() - began)} ms of real time, the test's time nearly up`, last, w.io);
  }
}

function notIdle(why: string, activity: string, io: IoBaseline): Error {
  const out = io.over();
  return new Error(`never went idle (${why}): ${activity}${out.length > 0 ? `; I/O still out: ${out.map(([k, n]) => `${k}×${n}`).join(", ")}` : ""}`);
}

/* ---------------- For the tests of a harness's wait ---------------- */

/** Threads in libuv's pool: holding that many holds every file request queued behind them. */
export const POOL_THREADS = Number(process.env.UV_THREADPOOL_SIZE) || 4;

/**
 * FIFOs whose readers are opened now and released when a writer opens each.
 * Opening a FIFO for reading blocks a pool thread until a writer opens it, so
 * each reader is a file request out for as long as the test likes, and
 * `POOL_THREADS` of them hold every request queued behind them.
 */
export function holdFifos(count: number): { readers: Array<Promise<FileHandle>>; release: () => void; released: () => boolean; close: () => Promise<void> } {
  const dir = mkdtempSync(join(tmpdir(), "tomo-idle-fifo-"));
  const paths = Array.from({ length: count }, (_, i) => join(dir, `held-${i}`));
  for (const p of paths) execFileSync("mkfifo", [p]);
  const readers = paths.map((p) => open(p, "r"));
  let done = false;
  const release = () => {
    if (done) return;
    done = true;
    for (const p of paths) closeSync(openSync(p, "w"));
  };
  return {
    readers,
    release,
    released: () => done,
    close: async () => {
      release();
      for (const r of readers) await (await r).close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** After `turns` turns of the event loop, run `fn`: a release by a count of turns, not a time. */
export function afterTurns(turns: number, fn: () => void): void {
  let n = 0;
  const hop = () => { if (++n >= turns) fn(); else setImmediate(hop); };
  setImmediate(hop);
}
