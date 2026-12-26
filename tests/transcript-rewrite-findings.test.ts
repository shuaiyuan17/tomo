import { beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("node:fs", async (importOriginal) => (await import("./helpers/rewrite-fs-seam.js")).seamFs(await importOriginal()));
vi.mock("../src/sleep.js", async (importOriginal) => (await import("./helpers/rewrite-fs-seam.js")).seamSleep(await importOriginal()));

import { existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { compactSession } from "../src/lcm/compact.js";
import {
  COMPACT, PRUNE, REPAIR, SUMMARY, appendRecord, disposeWorld, heldAppend, makeWorld, partialAppend, pathAppend, pinnedRewrite, runOnce,
  runOp, sessionFixture, syncRollup, type Scenario, type World,
} from "./helpers/rewrite-harness.js";
import { ROTATION, runRotation } from "./helpers/rewrite-rotation.js";
import { fsSeam, type Plan } from "./helpers/rewrite-fs-seam.js";

/**
 * One run per finding of docs/transcript-rewrite-invariants.md, showing what
 * the owner's files hold afterwards. An open finding's assertion pins today's
 * behaviour, labelled `pinnedRewrite(<id>)`: a fix flips it, and the doc's
 * entry goes with it. A fixed finding's run asserts the invariant that holds.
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

describe("F1, Q3 (fixed): repair before resume splices late appends, drains the old inode, and carries unparseable lines", () => {
  it("a record the SDK appends between its read and its rename is kept", async () => {
    const at = await pointOf(REPAIR, "copyFile:session.bak");
    let appended = "";
    const r = await runOnce(REPAIR, {
      setup: (w, app) => fsSeam().at("cli", at, () => { const line = appendRecord(w); appended = (JSON.parse(line) as { uuid: string }).uuid; pathAppend(w.sessionPath, line, app); }),
    });
    expect(r.outcome).toBe("ok");
    expect(uuidsIn(r.facts.final.session)).toContain(appended);
    expect(r.violations).toEqual([]);
  });

  it("a record appended before the late read, itself with an empty block, is spliced in repaired", async () => {
    const lateRead = await pointOf(REPAIR, "fstat:session", 1);
    const uuid = "late-empty-0000-0000-000000000000";
    const r = await runOnce(REPAIR, {
      setup: (w, app) => fsSeam().at("cli", lateRead, () => pathAppend(w.sessionPath, JSON.stringify({
        parentUuid: null, isSidechain: false, uuid, type: "assistant", sessionId: w.sid, cwd: w.workspace,
        timestamp: new Date(Date.now()).toISOString(), message: { role: "assistant", content: [{ type: "text", text: "" }] },
      }), app)),
    });
    expect(r.outcome).toBe("ok");
    expect(uuidsIn(r.facts.afterOp.session)).toContain(uuid);
    expect(r.facts.afterOp.session).not.toContain("\"text\":\"\"");
    expect(r.violations).toEqual([]);
  });

  it("a whole record whose newline has not landed by the late read is kept once, and its newline drains as a blank line", async () => {
    const lateRead = await pointOf(REPAIR, "fstat:session", 1);
    let newline: (() => void) | undefined;
    let renamed = false;
    let appended = "";
    const r = await runOnce(REPAIR, {
      setup: (w, app) => {
        fsSeam().at("cli", lateRead, () => {
          const fs = fsSeam().real;
          const line = appendRecord(w);
          appended = (JSON.parse(line) as { uuid: string }).uuid;
          const fd = fs.openSync(w.sessionPath, "a");
          app.fds.push(fd);
          fs.writeSync(fd, line);
          newline = () => { fs.writeSync(fd, "\n"); app.lines.push(line); };
        });
        // By label: the late read's waits add points, so an index from a clean run would land before the rename.
        fsSeam().onPoint = (p) => {
          if (renamed) { newline?.(); newline = undefined; }
          if (p.label === "rename:session") renamed = true;
        };
      },
    });
    expect(r.outcome).toBe("ok");
    expect(uuidsIn(r.facts.afterOp.session).filter((u) => u === appended)).toHaveLength(1);
    expect(r.facts.afterOp.session?.endsWith("\n")).toBe(true);
    expect(r.violations).toEqual([]);
  });

  it("a write through an fd opened before its rename is drained into the new file", async () => {
    const rename = await pointOf(REPAIR, "rename:session");
    let held: { write: () => void } | undefined;
    const r = await runOnce(REPAIR, {
      setup: (w, app) => {
        fsSeam().at("cli", rename, () => { held = heldAppend(w.sessionPath, appendRecord(w), app); });
        fsSeam().at("cli", rename + 1, () => held?.write());
      },
    });
    expect(r.outcome).toBe("ok");
    expect(r.facts.appended).toHaveLength(1);
    expect(r.violations).toEqual([]);
  });

  it("fills the empty block in a file with unparseable lines, and keeps those lines byte for byte where they were", async () => {
    const r = await runOnce(REPAIR);
    expect(r.outcome).toBe("ok");
    expect(r.facts.afterOp.session).not.toContain("\"text\":\"\"");
    expect(r.facts.afterOp.session).toContain("\n{\"type\":\"assistant\",\"uuid\":\"half-writ\n");
    expect(r.facts.afterOp.session).toContain("\nnot json at all\n");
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

describe("F3 (fixed): nothing after the rename throws, so a published rewrite is reported as published", () => {
  it("chmod fails: it is on the temp before the rename, so the session is untouched and the failure is a plain refusal", async () => {
    const chmod = await pointOf(COMPACT, "chmod:session.tmp");
    const rename = await pointOf(COMPACT, "rename:session");
    expect(chmod).toBeLessThan(rename);
    const r = await runOnce(COMPACT, { plan: { kind: "fault", actor: "cli", index: chmod, code: "EACCES" } });
    expect(r.outcome).toBe("threw");
    expect(r.facts.afterOp.session).toBe(r.facts.original);
    expect(r.violations).toEqual([]);
  });

  it("the drain's fstat fails: the run reports success and writes the trigger; only what the drain could not read is lost", async () => {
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
    expect(r.outcome).toBe("ok");
    expect(hasBlock(r.facts.afterOp.session)).toBe(true);
    expect(r.facts.afterOp.triggered).toBe(true);
    // A drain that cannot read its fd carries nothing: the residual loss of Q1, on a failing disk.
    expect(r.violations, pinnedRewrite("Q1")).toEqual([expect.stringMatching(/^lost:ap-/)]);
  });
});

describe("F8: a drain append torn by a full disk leaves the new file ending in a half line", () => {
  it("ENOSPC part way through the drain's append: the run reports success, and the session ends in bytes the next SDK append glues onto", async () => {
    const rename = await pointOf(COMPACT, "rename:session");
    let held: { write: () => void } | undefined;
    const setup: Parameters<typeof runOnce>[1] = {
      setup: (w, app) => {
        fsSeam().at("cli", rename, () => { held = heldAppend(w.sessionPath, appendRecord(w), app); });
        fsSeam().at("cli", rename + 1, () => held?.write());
      },
    };
    const append = (await runOnce(COMPACT, setup)).points.find((p) => p.index > rename && p.label === "appendFile:session")!.index;
    const r = await runOnce(COMPACT, { ...setup, plan: { kind: "fault", actor: "cli", index: append, code: "ENOSPC", torn: true } });
    expect(r.outcome).toBe("ok");
    expect(r.facts.afterOp.triggered).toBe(true);
    expect(r.facts.afterOp.session?.endsWith("\n"), pinnedRewrite("F8")).toBe(false);
    expect(r.violations, pinnedRewrite("F8")).toEqual(expect.arrayContaining(["torn-session"]));
  });
});

describe("F4 (fixed): two ungated compacts of one range archive it once", () => {
  it("a second compact just before the first takes the archive lock: the first reads the tail under the lock, archives nothing again, and refuses", async () => {
    const lock = await pointOf(COMPACT, "mkdir:archive.lock");
    const r = await runOnce(COMPACT, {
      others: ["compact"],
      setup: (w) => fsSeam().at("cli", lock, () => fsSeam().as("cli2", () => syncRollup(w))),
    });
    expect(r.outcome).toBe("refused");
    const archived = uuidsIn(r.facts.final.archive);
    expect(archived.length).toBeGreaterThan(0);
    expect(new Set(archived).size).toBe(archived.length);
    expect(r.violations).toEqual([]);
  });
});

describe("F5 (fixed): rotation never renames over an unfinished last line", () => {
  it("a torn last line already there when it reads: the pass is skipped, nothing written, and the line stays in the active file", async () => {
    let fragment = "";
    let before = "";
    let afterOp = "";
    const r = await runRotation({
      setup: (w, app) => { partialAppend(ROTATION.target(w), ROTATION.line(w), app); fragment = app.partial!; before = readFileSync(ROTATION.target(w), "utf8"); },
      after: (w) => { afterOp = readFileSync(ROTATION.target(w), "utf8"); },
    });
    expect(r.points.some((p) => p.label === "rename:transcript" || p.write && p.role === "transcript.archive")).toBe(false);
    expect(afterOp).toBe(before);
    // The next message ends the half line (the recovery's append), and that pass rotates.
    expect(r.facts.final.active).toContain(`${fragment}\n`);
    expect(Object.keys(r.facts.final.archives).length).toBeGreaterThan(0);
    expect(r.violations).toEqual([]);
  });

  it("a half line written between its read and its splice: the pass is abandoned before the rename", async () => {
    const dry = await runRotation();
    const staged = dry.points.find((p) => p.label === "writeFile:transcript.tmp")!.index;
    let afterOp = "";
    const r = await runRotation({
      setup: (w, app) => fsSeam().at("cli", staged, () => { partialAppend(ROTATION.target(w), ROTATION.line(w), app); }),
      after: (w) => { afterOp = readFileSync(ROTATION.target(w), "utf8"); },
    });
    expect(r.points.some((p) => p.label === "rename:transcript")).toBe(false);
    expect(afterOp.endsWith(r.facts.partialLeft!)).toBe(true);
    expect(r.violations).toEqual([]);
  });

  it("the compact keeps the same torn line (the invariant F5 breaks)", async () => {
    const r = await runOnce(COMPACT, { setup: (w, app) => { partialAppend(w.sessionPath, appendRecord(w), app); } });
    expect(r.violations).toEqual([]);
    expect(r.facts.final.session).toContain(r.facts.partialLeft!);
  });
});

describe("F6 (fixed): a verify dir a kill left empty is swept", () => {
  it("killed between its mkdir and its marker: the next compact's sweep removes the empty dir", async () => {
    const mkdir = await pointOf(COMPACT, "mkdir:verify");
    const plan: Plan = { kind: "kill", actor: "cli", index: mkdir, when: "after" };
    const r = await runOnce(COMPACT, { plan });
    expect(r.facts.final.files.projects.filter((n) => n.includes("-lcm-verify-"))).toEqual([]);
    expect(r.violations).toEqual([]);
  });

  it("a dir of that name with something else in it and no marker is left alone", async () => {
    const w = makeWorld();
    try {
      sessionFixture(w);
      const stranger = `${w.sdkDir}-lcm-verify-${"a".repeat(32)}`;
      mkdirSync(stranger);
      writeFileSync(join(stranger, "not-ours.txt"), "x");
      vi.setSystemTime(Date.now() + 2 * 60 * 60 * 1000);
      await COMPACT.rerun(w);
      expect(readFileSync(join(stranger, "not-ours.txt"), "utf8")).toBe("x");
    } finally {
      disposeWorld(w);
    }
  });

  it("an empty one under an hour old is left (a check may be about to write its marker), an older one is removed", async () => {
    const w = makeWorld();
    try {
      sessionFixture(w);
      const fresh = `${w.sdkDir}-lcm-verify-${"b".repeat(32)}`;
      const old = `${w.sdkDir}-lcm-verify-${"c".repeat(32)}`;
      mkdirSync(fresh);
      mkdirSync(old);
      const nowS = Date.now() / 1000;
      utimesSync(fresh, nowS - 50 * 60, nowS - 50 * 60);
      utimesSync(old, nowS - 70 * 60, nowS - 70 * 60);
      await COMPACT.rerun(w);
      expect(existsSync(fresh)).toBe(true);
      expect(existsSync(old)).toBe(false);
    } finally {
      disposeWorld(w);
    }
  });
});

describe("F7 (fixed): the repair before resume refuses on a failed backup copy or read, and never throws", () => {
  for (const [label, code] of [["copyFile:session.bak", "ENOSPC"], ["read:session", "EIO"]] as const) {
    it(`${code} at ${label}: it reports the failure, the file is as it was`, async () => {
      const at = await pointOf(REPAIR, label);
      const r = await runOnce(REPAIR, { plan: { kind: "fault", actor: "cli", index: at, code } });
      expect(r.outcome).toBe("refused");
      expect(r.facts.afterOp.session).toBe(r.facts.original);
      expect(r.violations).toEqual([]);
    });
  }
});

describe("Q2 (fixed): a prune archives the records it stubs, as they were, before its rename", () => {
  /** The archive's records without their marks, as JSON text. */
  const archivedRecords = (archive: string) => archive.split("\n").filter(Boolean).map((l) => {
    const { _archived, _archivedAt, _originalIdx, ...event } = JSON.parse(l) as Record<string, unknown>;
    expect([_archived, typeof _archivedAt, typeof _originalIdx]).toEqual([true, "string", "number"]);
    return JSON.stringify(event);
  });
  const stubbedIn = (session: string | null) => (session ?? "").split("\n").filter((l) => l.includes("[pruned"));

  it("only those records, each exactly as it was, once: not the rest of the file", async () => {
    const r = await runOnce(PRUNE);
    expect(r.outcome).toBe("ok");
    const stubbed = stubbedIn(r.facts.final.session).map((l) => (JSON.parse(l) as { uuid: string }).uuid);
    expect(stubbed).toHaveLength(2);
    const originals = r.facts.original.split("\n").filter((l) => stubbed.some((u) => l.includes(`"uuid":"${u}"`)));
    expect(archivedRecords(r.facts.final.archive)).toEqual(originals);
    expect(r.facts.final.archive.length).toBeLessThan(r.facts.original.length);
    expect(r.violations).toEqual([]);
  });

  it("killed between its archive append and its rename: the session untouched, the originals archived, and the retry archives none again", async () => {
    const rename = await pointOf(PRUNE, "rename:session");
    const r = await runOnce(PRUNE, { plan: { kind: "kill", actor: "cli", index: rename, when: "before" } });
    expect(r.outcome).toBe("killed");
    expect(r.facts.afterOp.session).toBe(r.facts.original);
    expect(archivedRecords(r.facts.final.archive)).toHaveLength(2);
    expect(stubbedIn(r.facts.final.session)).toHaveLength(2);
    expect(r.violations).toEqual([]);
  });

  it("the archive cannot be written: it refuses and publishes no stub", async () => {
    const write = await pointOf(PRUNE, "write:archive");
    const r = await runOnce(PRUNE, { plan: { kind: "fault", actor: "cli", index: write, code: "ENOSPC" } });
    expect(r.outcome).toBe("refused");
    expect(r.facts.afterOp.session).toBe(r.facts.original);
    expect(r.facts.afterOp.published).toBe(false);
    expect(r.violations).toEqual([]);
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

describe("TR5: a record appended during a compact, parented on a record the compact removes", () => {
  /** A compact of everything from the first record to the newest: the SDK's next record is parented on a removed one. */
  const compactAll = (w: World) => {
    const uuids = uuidsIn(readFileSync(w.sessionPath, "utf8"));
    return compactSession({
      sdkSessionId: w.sid, sdkSessionsDir: w.sdkDir, fromIdx: -1, toIdx: -1, fromUuid: uuids[0]!, toUuid: uuids.at(-1)!,
      summary: SUMMARY, transcriptPath: w.archivePath,
    }).success;
  };
  const parentOf = (text: string, uuid: string) => text.split("\n").map((l) => { try { return JSON.parse(l) as { uuid?: string; parentUuid?: string }; } catch { return {}; } })
    .find((r) => r.uuid === uuid)?.parentUuid;
  const summaryOf = (text: string) => text.split("\n").map((l) => { try { return JSON.parse(l) as { uuid?: string; isCompactSummary?: boolean }; } catch { return {}; } })
    .find((r) => r.isCompactSummary)?.uuid;

  async function runWith(place: (w: World, points: { label: string; index: number }[], app: Parameters<typeof pathAppend>[2]) => void): Promise<string> {
    const w = makeWorld();
    try {
      sessionFixture(w);
      const dry = await runOp(w, "session", () => compactAll(w), {});
      disposeWorld(w);
      sessionFixture(w);
      let appended = "";
      const r = await runOp(w, "session", () => compactAll(w), { setup: (ww, app) => place(ww, dry.points, app) });
      expect(r.outcome).toBe("ok");
      appended = (JSON.parse(r.app.lines[0]!) as { uuid: string }).uuid;
      // Read before any resume: the relink there would hide a record the rewrite left dangling.
      const text = readFileSync(w.sessionPath, "utf8");
      expect(parentOf(text, appended)).toBe(summaryOf(text));
      return appended;
    } finally {
      disposeWorld(w);
    }
  }

  it("spliced before the rename: re-pointed at the block", async () => {
    await runWith((w, points, app) => {
      const read = points.find((p) => p.label === "read:session")!.index;
      const splice = points.find((p) => p.index > read && p.label === "fstat:session")!.index;
      fsSeam().at("cli", splice, () => pathAppend(w.sessionPath, appendRecord(w), app));
    });
  });

  it("drained after the rename: re-pointed at the block", async () => {
    await runWith((w, points, app) => {
      const rename = points.find((p) => p.label === "rename:session")!.index;
      let held: { write: () => void } | undefined;
      fsSeam().at("cli", rename, () => { held = heldAppend(w.sessionPath, appendRecord(w), app); });
      fsSeam().at("cli", rename + 1, () => held?.write());
    });
  });
});

describe("TR1, TR2: what the late read picks up between the snapshot and the rename", () => {
  /** The late read's first point: the first fstat of the session after the snapshot was read (and, for a compact, the chain check done). */
  async function lateReadPoint(s: Scenario): Promise<number> {
    const dry = await runOnce(s);
    const after = s === COMPACT ? dry.points.find((p) => p.label === "rm:verify")!.index : dry.points.find((p) => p.label === "read:session")!.index;
    return dry.points.find((p) => p.index > after && p.label === "fstat:session")!.index;
  }

  for (const s of [COMPACT, PRUNE]) {
    it(`${s.name}: a whole line and half of the next, read together, then finished during the wait: both kept`, async () => {
      const at = await lateReadPoint(s);
      let half: { finish: () => void } | undefined;
      const r = await runOnce(s, {
        setup: (w, app) => {
          const seam = fsSeam();
          seam.at("cli", at, () => {
            pathAppend(w.sessionPath, appendRecord(w), app);
            half = partialAppend(w.sessionPath, appendRecord(w), app);
          });
          seam.onPoint = (p) => { if (p.op === "sleep" && half) { half.finish(); half = undefined; } };
        },
      });
      expect(r.outcome).toBe("ok");
      expect(r.facts.appended).toHaveLength(2);
      expect(r.violations).toEqual([]);
    });

    it(`${s.name}: an unparseable line appended meanwhile is carried over as it is`, async () => {
      const at = await lateReadPoint(s);
      const r = await runOnce(s, { setup: (w, app) => fsSeam().at("cli", at, () => pathAppend(w.sessionPath, "{\"type\":\"progress\",broken", app)) });
      expect(r.outcome).toBe("ok");
      expect(r.violations).toEqual([]);
      expect(r.facts.final.session).toContain("{\"type\":\"progress\",broken\n");
    });
  }
});
