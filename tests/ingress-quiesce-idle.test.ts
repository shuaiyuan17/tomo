import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { appendFile, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

vi.mock("../src/config.js", async () => (await import("./helpers/agent-mocks.js")).configModuleMock());
vi.mock("../src/workspace/index.js", async () => (await import("./helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("./helpers/scripted-sdk.js")).scriptedSdkModuleMock());

const { INGRESS_FAKE_TIMERS } = await import("./helpers/ingress-runner.js");
const { IngressHarness, OWNER_KEY } = await import("./helpers/ingress-harness.js");
const { IDLE_ROUNDS, POOL_THREADS, afterTurns, holdFifos } = await import("./helpers/settle-idle.js");

/**
 * What the ingress harness's `quiesce()` makes of a file request that is slow
 * or never ends: it waits for one however long the OS takes, within the
 * test's own timeout, and throws, naming the request, when the request
 * outlasts that. A request is held with FIFOs (`holdFifos`), released by a
 * count of event-loop turns, not a time.
 */

beforeEach(() => { vi.useFakeTimers(INGRESS_FAKE_TIMERS); });
afterEach(() => { vi.useRealTimers(); });

describe("ingress harness: quiesce and file requests", () => {
  it("names a file request that never ends, before the test's own timeout", async () => {
    const h = new IngressHarness();
    try {
      await h.boot();
      // Opened after the baseline: the process's request, as far as quiesce can tell.
      const held = holdFifos(1);
      try {
        await expect(h.quiesce()).rejects.toThrow(/^never went idle \(\d+ rounds, \d+ ms of real time, the test's time nearly up\): .*; I\/O still out: FSReqPromise×1$/);
      } finally {
        await held.close();
      }
    } finally {
      h.dispose();
    }
  }, 3_000);

  // Each one request for the whole file, which Node 26 does not list in `getActiveResourcesInfo` while it waits for a pool thread.
  it.each<[string, (home: string) => Promise<unknown>]>([
    ["readFile", () => readFile(import.meta.filename)],
    ["writeFile", (home) => writeFile(join(home, "held-write"), "x")],
    ["appendFile", (home) => appendFile(join(home, "held-append"), "x")],
  ])("waits for a %s that outlasts every round quiesce allows the process to move", async (_call, request) => {
    // Held before the harness takes its baseline: only the request is the process's.
    const pool = holdFifos(POOL_THREADS);
    const h = new IngressHarness();
    try {
      await h.boot();
      // The request waits behind the held pool for more turns than IDLE_ROUNDS rounds (three turns each) take; once done it starts a turn.
      void request(h.home).then(() => { h.cron(OWNER_KEY, "CRON after the request"); });
      afterTurns(3 * IDLE_ROUNDS + 300, pool.release);
      await h.quiesce();
      expect(pool.released(), "quiesce returned only once the held request could finish").toBe(true);
      expect(h.turns().flatMap((t) => t.prompts).join("\n")).toContain("CRON after the request");
      await h.stop();
    } finally {
      await pool.close();
      h.dispose();
    }
  }, 30_000);
});
