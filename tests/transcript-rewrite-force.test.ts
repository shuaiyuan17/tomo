import { readFileSync } from "node:fs";
import { beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("node:fs", async (importOriginal) => (await import("./helpers/rewrite-fs-seam.js")).seamFs(await importOriginal()));
vi.mock("../src/sleep.js", async (importOriginal) => (await import("./helpers/rewrite-fs-seam.js")).seamSleep(await importOriginal()));

import { getSessionMessages } from "@anthropic-ai/claude-agent-sdk";
import { forceCompactSession } from "../src/lcm/force-compact.js";
import { FORCE, SUMMARY, disposeWorld, enumerate, expectCodes, interleave, makeWorld, sdk, sessionFixture, type Allowed, type Injection } from "./helpers/rewrite-harness.js";
import { fsSeam } from "./helpers/rewrite-fs-seam.js";

/**
 * Forced compaction's disk half (prune, summary rewrites, the fallback
 * placeholder, the usage cap) under a kill or a fault at every write point,
 * and with the SDK appending before every point. Its trigger and outcome are
 * not checked: it clears the trigger itself and reports through its own
 * report (the daemon's force compactor, tested in force-compactor.test.ts).
 */

// Hundreds of runs a test, each a few milliseconds: on a loaded machine the default 5 s is too tight.
vi.setConfig({ testTimeout: 60_000 });
beforeAll(() => { vi.useFakeTimers({ toFake: ["Date"] }); });

const r = sdk(FORCE);

async function expectRun(inj: Injection, allowed: Record<string, Allowed>): Promise<void> {
  const { tally, runs } = await enumerate(r, inj);
  expectCodes(tally, allowed);
  expect(runs).toBeGreaterThanOrEqual(50);
}

/**
 * N3: the compact's archive dedupe read is best effort. Failed, it skips
 * nothing, so the compact after the prune archives again the stubbed records
 * the prune archived as they were: their stubs beside their originals, a
 * duplicate and never a loss.
 */
const DEDUPE_READ_FAILED: Record<string, Allowed> = {
  "archived-twice:d1*": { id: "N3", at: ["exists:archive", "fstat:archive", "open-r:archive", "read:archive"] },
};

describe("forced compaction", () => {
  it("killed before each write point", () => expectRun({ kind: "kill", when: "before" }, {}));
  it("killed after each write point", () => expectRun({ kind: "kill", when: "after" }, {}));
  for (const inj of [
    { kind: "fault", code: "ENOSPC" }, { kind: "fault", code: "ENOSPC", torn: true }, { kind: "fault", code: "EIO" },
    { kind: "fault", code: "EACCES" }, { kind: "fault", code: "EIO", reads: true },
  ] satisfies Injection[]) {
    it(`breaks nothing: ${JSON.stringify(inj)}`, () => expectRun(inj, "reads" in inj ? DEDUPE_READ_FAILED : {}));
  }
  it("keeps a line the SDK appends before any of its points", async () => {
    const { tally, runs } = await interleave(r, "append");
    expectCodes(tally, {});
    expect(runs).toBeGreaterThanOrEqual(100);
  });

  it("stops after one summary call when the archive cannot be written, and changes nothing it could not archive", async () => {
    const w = makeWorld();
    try {
      const fixture = sessionFixture(w);
      const seam = fsSeam();
      seam.reset();
      seam.failing = { actor: "cli", role: "archive", code: "ENOSPC" };
      let summaries = 0;
      seam.current = "cli";
      const report = await forceCompactSession({
        sdkSessionId: w.sid, sdkSessionsDir: w.sdkDir, sessionsDir: w.sessionsDir, workspaceDir: w.workspace,
        contextUsed: 90, contextMax: 100, freshTail: 4,
        summarize: () => { summaries++; return Promise.resolve(SUMMARY); },
        loadChain: (sid, dir) => getSessionMessages(sid, { dir }),
      }).finally(() => { seam.current = null; });
      const failed = seam.failed;
      seam.reset();
      expect(report.ok).toBe(false);
      expect(summaries).toBe(1);
      // The prune's originals, the summary rewrite and the placeholder: one archive write each, none retried.
      expect(failed).toBe(3);
      expect(report.summarized).toEqual([]);
      expect(report.archived).toEqual([]);
      expect(report.errors.join("\n")).toMatch(/prune/);
      // Nothing was published, and a stopped run skips the usage cap: every record is where it was.
      const uuids = (text: string) => text.split("\n").flatMap((l) => { try { return [(JSON.parse(l) as { uuid?: string }).uuid ?? ""]; } catch { return [l]; } });
      expect(uuids(readFileSync(w.sessionPath, "utf8"))).toEqual(uuids(fixture.text));
    } finally {
      fsSeam().reset();
      disposeWorld(w);
    }
  });
});
