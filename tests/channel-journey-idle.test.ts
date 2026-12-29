import { afterEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { closeSync, mkdtempSync, openSync, rmSync } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

vi.mock("../src/config.js", async () => (await import("./helpers/agent-mocks.js")).configModuleMock());
vi.mock("../src/workspace/index.js", async () => (await import("./helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("./helpers/scripted-sdk.js")).scriptedSdkModuleMock());

const { IDLE_ROUNDS, JourneyHarness, OWNER, OWNER_KEY, TG, disposeJourneys } = await import("./helpers/channel-journey-harness.js");
const { PNG_BYTES } = await import("./helpers/fake-imsg.js");

/**
 * What the journey harness's `idle()` makes of a file request that is slow or
 * never ends (docs/channel-journeys.md, "What no journey models"). A request
 * is held with FIFOs: opening one for reading blocks a libuv pool thread until
 * a writer opens it, so holding every pool thread holds every fs request
 * queued behind them. Released by a count of event-loop turns, not a time.
 */

afterEach(() => {
  disposeJourneys();
  vi.useRealTimers();
});

const POOL_THREADS = Number(process.env.UV_THREADPOOL_SIZE) || 4;

/** FIFOs whose readers are opened now (each holds a pool thread) and released when a writer opens each. */
function holdFifos(count: number): { readers: Array<Promise<FileHandle>>; release: () => void; released: () => boolean; close: () => Promise<void> } {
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

/** After `turns` turns of the event loop, run `fn`. */
function afterTurns(turns: number, fn: () => void): void {
  let n = 0;
  const hop = () => { if (++n >= turns) fn(); else setImmediate(hop); };
  setImmediate(hop);
}

describe("journey harness: idle and file requests", () => {
  it("names a file request that never ends, before the test's own timeout", async () => {
    const h = new JourneyHarness();
    await h.boot();
    // Opened after the baseline: the world's request, as far as idle can tell.
    const held = holdFifos(1);
    try {
      await expect(h.idle()).rejects.toThrow(/^never went idle \(\d+ rounds, \d+ ms of real time, the test's time nearly up\): .*; I\/O still out: FSReqPromise×1$/);
    } finally {
      await held.close();
      h.dispose();
    }
  }, 3_000);

  it("waits for a photo's save that outlasts every round idle allows the world to move", async () => {
    // Held before the harness takes its baseline: only the save is the world's request.
    const pool = holdFifos(POOL_THREADS);
    const h = new JourneyHarness();
    try {
      await h.boot();
      h.telegram.addFile("file-photo", "photos/route.png", PNG_BYTES);
      const onCall = h.telegram.onCall;
      h.telegram.onCall = (call) => {
        // From getFile on, the save waits behind the held pool for more turns than IDLE_ROUNDS rounds (three turns each) take.
        if (call.method === "getFile") afterTurns(3 * IDLE_ROUNDS + 300, pool.release);
        return onCall?.(call);
      };
      h.tg.photo(TG.ownerChat, OWNER.telegram, "file-photo", "papa caption");
      await h.idle();
      expect(pool.released(), "idle returned only once the held save could finish").toBe(true);
      await h.until("the photo's turn", () => h.prompts(OWNER_KEY).some((p) => p.includes("papa caption")));
    } finally {
      await pool.close();
      h.dispose();
    }
  }, 30_000);
});
