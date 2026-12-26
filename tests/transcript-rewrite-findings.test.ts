import { beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("node:fs", async (importOriginal) => (await import("./helpers/rewrite-fs-seam.js")).seamFs(await importOriginal()));
vi.mock("../src/sleep.js", async (importOriginal) => (await import("./helpers/rewrite-fs-seam.js")).seamSleep(await importOriginal()));

import {
  COMPACT, PRUNE, REPAIR, appendRecord, heldAppend, partialAppend, pathAppend, pinnedRewrite, runOnce, syncRollup, type Scenario,
} from "./helpers/rewrite-harness.js";
import { ROTATION, runRotation } from "./helpers/rewrite-rotation.js";
import { fsSeam, type Plan } from "./helpers/rewrite-fs-seam.js";

/**
 * One run per finding of docs/transcript-rewrite-invariants.md, showing what
 * the owner's files hold afterwards. Each pins today's behaviour: a fix
 * flips the assertion labelled `pinnedRewrite(<id>)`, and the doc's entry
 * goes with it.
 */

beforeAll(() => { vi.useFakeTimers({ toFake: ["Date"] }); });

/** The index of the `nth` point labelled `label` in a clean run of `s`. */
async function pointOf(s: Scenario, label: string, nth = 0): Promise<number> {
  const dry = await runOnce(s);
  const found = dry.points.filter((p) => p.label === label)[nth];
  if (!found) throw new Error(`${s.name} has no point ${label} #${nth}: ${dry.points.map((p) => p.label).join(" ")}`);
  return found.index;
}

const uuidsIn = (text: string | null) => (text ?? "").split("\n").flatMap((l) => {
  try { const u = (JSON.parse(l) as { uuid?: string }).uuid; return u ? [u] : []; } catch { return []; }
});
const hasBlock = (text: string | null) => (text ?? "").includes("\"isCompactSummary\":true");

describe("F1: repair before resume has no late splice and no drain", () => {
  it("a record the SDK appends between its read and its rename is gone from the session and from the archive", async () => {
    const at = await pointOf(REPAIR, "stat:session");
    let appended = "";
    const r = await runOnce(REPAIR, {
      setup: (w, app) => fsSeam().at("cli", at, () => { const line = appendRecord(w); appended = (JSON.parse(line) as { uuid: string }).uuid; pathAppend(w.sessionPath, line, app); }),
    });
    expect(r.outcome).toBe("ok");
    expect(uuidsIn(r.facts.final.session), pinnedRewrite("F1")).not.toContain(appended);
    expect(r.facts.final.archive).not.toContain(appended);
    expect(r.violations, pinnedRewrite("F1")).toEqual([`lost:${appended}`]);
  });

  it("a write through an fd opened before its rename lands on the replaced inode", async () => {
    const rename = await pointOf(REPAIR, "rename:session");
    let held: { write: () => void } | undefined;
    const r = await runOnce(REPAIR, {
      setup: (w, app) => fsSeam().at("cli", rename, () => { held = heldAppend(w.sessionPath, appendRecord(w), app); }),
      after: () => held?.write(),
    });
    expect(r.violations, pinnedRewrite("F1")).toEqual([expect.stringMatching(/^lost:ap-/)]);
  });

  it("refuses a file with any unparseable line, so the empty block stays (the trade-off Q3)", async () => {
    const r = await runOnce({ ...REPAIR, fixture: { emptyText: true } });
    expect(r.facts.final.session).toContain("\"text\":\"\"");
    expect(r.violations).toEqual([]);
  });
});

describe("F2: a published rewrite can leave no reload trigger", () => {
  it("killed just after the rename: the block is on disk, the trigger never is, and the rerun has nothing left to do", async () => {
    const rename = await pointOf(COMPACT, "rename:session");
    const r = await runOnce(COMPACT, { plan: { kind: "kill", actor: "cli", index: rename, when: "after" } });
    expect(r.outcome).toBe("killed");
    expect(hasBlock(r.facts.afterOp.session)).toBe(true);
    expect(r.facts.afterOp.triggered, pinnedRewrite("F2")).toBe(false);
    expect(r.violations, pinnedRewrite("F2")).toEqual(["no-trigger"]);
  });

  it("the trigger append fails: the run reports success, with only a warning in the log", async () => {
    for (const s of [COMPACT, PRUNE]) {
      const trigger = await pointOf(s, "appendFile:trigger");
      const r = await runOnce(s, { plan: { kind: "fault", actor: "cli", index: trigger, code: "ENOSPC" } });
      expect(r.outcome).toBe("ok");
      expect(r.facts.afterOp.triggered, pinnedRewrite("F2")).toBe(false);
      expect(r.violations, pinnedRewrite("F2")).toEqual(["no-trigger"]);
    }
  });
});

describe("F3: a failure after the rename throws as if nothing was published", () => {
  it("chmod after the rename fails: the caller sees an error, the block is on disk, no drain, no trigger", async () => {
    const chmod = await pointOf(COMPACT, "chmod:session");
    const r = await runOnce(COMPACT, { plan: { kind: "fault", actor: "cli", index: chmod, code: "EACCES" } });
    expect(r.outcome, pinnedRewrite("F3")).toBe("threw");
    expect(hasBlock(r.facts.afterOp.session)).toBe(true);
    expect(r.violations, pinnedRewrite("F3")).toEqual(["false-fail", "no-trigger"]);
  });

  it("the drain's fstat fails: the same, and a write it would have carried over is lost", async () => {
    const rename = await pointOf(COMPACT, "rename:session");
    const fstat = (await runOnce(COMPACT)).points.find((p) => p.index > rename && p.label === "fstat:session")!.index;
    let held: { write: () => void } | undefined;
    const r = await runOnce(COMPACT, {
      plan: { kind: "fault", actor: "cli", index: fstat, code: "EIO" },
      setup: (w, app) => {
        fsSeam().at("cli", rename, () => { held = heldAppend(w.sessionPath, appendRecord(w), app); });
        fsSeam().at("cli", rename + 1, () => held?.write());
      },
    });
    expect(r.outcome, pinnedRewrite("F3")).toBe("threw");
    expect(r.violations, pinnedRewrite("F3")).toEqual(["false-fail", expect.stringMatching(/^lost:ap-/), "no-trigger"]);
  });
});

describe("F4: two ungated compacts of one range archive it twice", () => {
  it("a second compact between the first one's dedupe read and its locked append: the range is in the archive twice, the first refuses", async () => {
    const lock = await pointOf(COMPACT, "mkdir:archive.lock");
    const r = await runOnce(COMPACT, {
      others: ["compact"],
      setup: (w) => fsSeam().at("cli", lock, () => fsSeam().as("cli2", () => syncRollup(w))),
    });
    expect(r.outcome).toBe("refused");
    const archived = uuidsIn(r.facts.final.archive);
    const first = archived[0]!;
    expect(archived.filter((u) => u === first).length, pinnedRewrite("F4")).toBe(2);
    expect(r.violations.every((v) => v.startsWith("archived-twice:d1-")), pinnedRewrite("F4")).toBe(true);
    expect(r.violations.length).toBeGreaterThan(0);
  });
});

describe("F5: rotation drops an unfinished last line", () => {
  it("a torn last line already there when it reads is gone from every file", async () => {
    let fragment = "";
    const r = await runRotation({
      setup: (w, app) => { partialAppend(ROTATION.target(w), ROTATION.line(w), app); fragment = app.partial!; },
    });
    const everything = [r.facts.final.active ?? "", ...Object.values(r.facts.final.archives)].join("");
    expect(everything.includes(fragment), pinnedRewrite("F5")).toBe(false);
    expect(r.violations, pinnedRewrite("F5")).toEqual(["lost-partial"]);
  });

  it("the compact keeps the same torn line (the invariant F5 breaks)", async () => {
    const r = await runOnce(COMPACT, { setup: (w, app) => { partialAppend(w.sessionPath, appendRecord(w), app); } });
    expect(r.violations).toEqual([]);
    expect(r.facts.final.session).toContain(r.facts.partialLeft!);
  });
});

describe("F6: a kill between the verify dir's mkdir and its marker leaves the dir for good", () => {
  it("the next compact's sweep skips a dir with no marker", async () => {
    const mkdir = await pointOf(COMPACT, "mkdir:verify");
    const plan: Plan = { kind: "kill", actor: "cli", index: mkdir, when: "after" };
    const r = await runOnce(COMPACT, { plan });
    expect(r.facts.final.files.projects.filter((n) => n.includes("-lcm-verify-")).length, pinnedRewrite("F6")).toBe(1);
    expect(r.violations, pinnedRewrite("F6")).toEqual(["orphan-verify"]);
  });
});

describe("Q1: a write that reaches the old inode after the drain", () => {
  it("is lost: the drain stops after two quiet passes", async () => {
    const rename = await pointOf(PRUNE, "rename:session");
    let held: { write: () => void } | undefined;
    const r = await runOnce(PRUNE, {
      setup: (w, app) => fsSeam().at("cli", rename, () => { held = heldAppend(w.sessionPath, appendRecord(w), app); }),
      after: () => held?.write(),
    });
    expect(r.outcome).toBe("ok");
    expect(r.violations, pinnedRewrite("Q1")).toEqual([expect.stringMatching(/^lost:ap-/)]);
  });

  it("is carried over when it lands before the drain's last read", async () => {
    const rename = await pointOf(PRUNE, "rename:session");
    let held: { write: () => void } | undefined;
    const r = await runOnce(PRUNE, {
      setup: (w, app) => {
        fsSeam().at("cli", rename, () => { held = heldAppend(w.sessionPath, appendRecord(w), app); });
        fsSeam().at("cli", rename + 1, () => held?.write());
      },
    });
    expect(r.violations).toEqual([]);
  });
});
