import { describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { flush } from "./helpers/subsession-harness.js";
import { AttachmentError, attachmentName, fileAttachment } from "../src/agent/subsessions/attachments.js";
import type { FiledAttachment, FinishOutcome } from "../src/agent/subsessions/service-types.js";
import { OutgoingMediaStore } from "../src/web/outgoing-media.js";
import { subsessionDetail } from "../src/web/subsessions-view.js";
import { formatTaskDetail } from "../src/mcp/subsession-tools.js";
import { harness, spawn, useTempTable, working } from "./helpers/subsessions-service-harness.js";

useTempTable();

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");

/** A filer that files every path but `/secret/…`, and remembers what it was asked. */
function fakeFiler() {
  const asked: Array<{ key: string; path: string; within?: string }> = [];
  let n = 0;
  const file = (key: string, path: string, within?: string): FiledAttachment => {
    asked.push({ key, path, ...(within !== undefined ? { within } : {}) });
    if (path.startsWith("/secret/")) throw new AttachmentError("private");
    n += 1;
    return { id: String(n).padStart(32, "0"), name: path.split("/").pop()!, size: 10 * n, image: path.endsWith(".png") };
  };
  return { asked, file };
}

describe("task_finish attachments", () => {
  it("files each file once, keeps it on the report, lists the paths for the owning session, and shows the web no path", async () => {
    const filer = fakeFiler();
    let outcome: FinishOutcome | undefined;
    const h = harness({}, working((turn, hh) => {
      outcome = hh.service.finish(turn.key, "Done: the summary is attached", undefined, [
        { path: "/work/out/summary.md", title: "  总结\nsecond line" },
        { path: "/work/out/chart.png" },
        { path: " /work/out/summary.md " },
      ]);
    }), { fileAttachment: filer.file });
    h.service.start();
    const t = spawn(h);
    await flush();
    expect(outcome?.ok).toBe(true);
    expect(filer.asked).toEqual([{ key: "task:s1", path: "/work/out/summary.md" }, { key: "task:s1", path: "/work/out/chart.png" }]);
    const record = h.store.get(t.id)!;
    expect(record.attachments).toEqual([
      { id: "0".repeat(31) + "1", name: "summary.md", title: "总结", size: 10, path: "/work/out/summary.md" },
      { id: "0".repeat(31) + "2", name: "chart.png", size: 20, image: true, path: "/work/out/chart.png" },
    ]);
    const note = h.notes.get("dm:owner")!.find((n) => n.includes('type="subsession-report"'))!;
    expect(note).toContain("- 总结 (summary.md): /work/out/summary.md");
    expect(note).toContain("- chart.png: /work/out/chart.png");
    expect(formatTaskDetail(record)).toContain("Files attached to the report:\n- 总结 (summary.md): /work/out/summary.md");
    const detail = subsessionDetail(record, "dm:owner", Date.now(), false)!;
    expect(detail.attachments).toEqual([
      { id: "0".repeat(31) + "1", name: "summary.md", title: "总结", size: 10 },
      { id: "0".repeat(31) + "2", name: "chart.png", size: 20, image: true },
    ]);
    expect(JSON.stringify(detail)).not.toContain("/work/out");
  });

  it("refuses the whole finish when one file is refused or not an absolute path, and finishes once it is called right", async () => {
    const filer = fakeFiler();
    const outcomes: FinishOutcome[] = [];
    const h = harness({}, working((turn, hh) => {
      outcomes.push(hh.service.finish(turn.key, "Done", undefined, [{ path: "/work/a.txt" }, { path: "/secret/key.pem" }]));
      outcomes.push(hh.service.finish(turn.key, "Done", undefined, [{ path: "notes/a.txt" }]));
      outcomes.push(hh.service.finish(turn.key, "Done", undefined, [{ path: "/work/a.txt" }]));
    }), { fileAttachment: filer.file });
    h.service.start();
    const t = spawn(h);
    await flush();
    expect(outcomes[0]).toMatchObject({ ok: false, attachment: expect.stringContaining('"/secret/key.pem" is somewhere a report may not send a file from') });
    expect(outcomes[1]).toMatchObject({ ok: false, attachment: expect.stringContaining("is not an absolute path") });
    expect(outcomes[2]?.ok).toBe(true);
    expect(h.store.get(t.id)).toMatchObject({ status: "finished", reportSeq: 1, attachments: [{ name: "a.txt" }] });
  });

  it("takes back the copies of a finish that is refused, for a later file or for unread input", async () => {
    const filer = fakeFiler();
    const discarded: string[][] = [];
    const outcomes: FinishOutcome[] = [];
    const h = harness({}, working((turn, hh) => {
      if (outcomes.length > 0) { hh.service.finish(turn.key, "Done"); return; }
      outcomes.push(hh.service.finish(turn.key, "Done", undefined, [{ path: "/work/a.txt" }, { path: "/secret/b" }]));
      hh.service.relay("s1", "wait, one more thing");
      outcomes.push(hh.service.finish(turn.key, "Done", undefined, [{ path: "/work/c.txt" }]));
    }), { fileAttachment: filer.file, discardAttachments: (key, ids) => { expect(key).toBe("task:s1"); discarded.push([...ids]); } });
    h.service.start();
    spawn(h);
    await flush();
    expect(outcomes[0]).toMatchObject({ ok: false, attachment: expect.any(String) });
    expect(outcomes[1]).toMatchObject({ ok: false, unread: 1 });
    expect(discarded).toEqual([["0".repeat(31) + "1"], ["0".repeat(31) + "2"]]);
  });

  it("copies nothing when any path is not absolute, whichever comes first", async () => {
    const filer = fakeFiler();
    let outcome: FinishOutcome | undefined;
    const h = harness({}, working((turn, hh) => {
      outcome = hh.service.finish(turn.key, "Done", undefined, [{ path: "/work/a.txt" }, { path: "notes/b.txt" }]);
    }), { fileAttachment: filer.file });
    h.service.start();
    spawn(h);
    await flush();
    expect(outcome).toMatchObject({ ok: false, attachment: expect.stringContaining('"notes/b.txt" is not an absolute path') });
    expect(filer.asked).toEqual([]);
  });

  it("a report replaced before it was told keeps its files in its own note, in task_progress and in the web view", async () => {
    const filer = fakeFiler();
    const h = harness({}, working((turn, hh) => { hh.service.finish(turn.key, "Report 1", undefined, [{ path: "/work/a.txt", title: "First" }]); }), { fileAttachment: filer.file });
    h.noteWriteFails = 1;
    h.service.start();
    const t = spawn(h);
    await flush();
    expect(h.store.get(t.id)).toMatchObject({ reportSeq: 1, reportDelivered: false });
    h.onTurn = working((turn, hh) => { hh.service.reopen(turn.key); hh.service.finish(turn.key, "Report 2"); });
    expect(h.service.relay(t.id, "one more thing").ok).toBe(true);
    await flush();
    const kept = { id: "0".repeat(31) + "1", name: "a.txt", title: "First", size: 10, path: "/work/a.txt" };
    expect(h.store.get(t.id)?.earlierReports).toEqual([{ seq: 1, text: "Report 1", noted: true, attachments: [kept] }]);
    const note = (seq: number) => h.notes.get("dm:owner")!.find((n) => n.includes(`name="s1#${seq}"`));
    expect(note(1)).toContain("- First (a.txt): /work/a.txt");
    expect(note(2)).not.toContain("/work/a.txt");
    expect(formatTaskDetail(h.store.get(t.id)!)).toContain("Report 1\nFiles attached to it:\n- First (a.txt): /work/a.txt");
    // Without the copy kept for display, the web view still has them.
    h.store.update(t.id, (r) => {
      delete r.pastReports;
      (r.earlierReports![0]!.attachments as unknown[]).push({ id: "../etc", name: "x", size: 1, path: "/x" });
    });
    const record = h.store.get(t.id)!;
    expect(record.earlierReports?.[0]?.attachments).toEqual([kept]);
    expect(subsessionDetail(record, "dm:owner", Date.now(), false)!.pastReports?.[0]?.attachments).toEqual([{ id: kept.id, name: "a.txt", title: "First", size: 10 }]);
  });

  it("refuses files where reports cannot carry them, and needs no filer for a report without any", async () => {
    const outcomes: FinishOutcome[] = [];
    const h = harness({}, working((turn, hh) => {
      outcomes.push(hh.service.finish(turn.key, "Done", undefined, [{ path: "/work/a.txt" }]));
      outcomes.push(hh.service.finish(turn.key, "Done", undefined, []));
    }));
    h.service.start();
    const t = spawn(h);
    await flush();
    expect(outcomes[0]).toMatchObject({ ok: false, attachment: expect.stringContaining("can't be attached here") });
    expect(outcomes[1]?.ok).toBe(true);
    expect(h.store.get(t.id)?.attachments).toBeUndefined();
  });

  it("a later report without files drops them from the current report, and the past report keeps its own", async () => {
    const filer = fakeFiler();
    const h = harness({}, working((turn, hh) => { hh.service.finish(turn.key, "Report 1", undefined, [{ path: "/work/a.txt" }]); }), { fileAttachment: filer.file });
    h.service.start();
    const t = spawn(h);
    await flush();
    expect(h.store.get(t.id)?.attachments).toHaveLength(1);
    h.notes.set("dm:owner", []);
    h.onTurn = working((turn, hh) => { hh.service.reopen(turn.key); hh.service.finish(turn.key, "Report 2"); });
    expect(h.service.relay(t.id, "one more thing").ok).toBe(true);
    await flush();
    const record = h.store.get(t.id)!;
    expect(record).toMatchObject({ report: "Report 2", reportSeq: 2 });
    expect(record.attachments).toBeUndefined();
    expect(record.pastReports?.find((p) => p.seq === 1)?.attachments).toEqual([expect.objectContaining({ name: "a.txt", path: "/work/a.txt" })]);
    expect(subsessionDetail(record, "dm:owner", Date.now(), false)!.pastReports?.[0]?.attachments).toEqual([{ id: "0".repeat(31) + "1", name: "a.txt", size: 10 }]);
  });

  it("drops attachment entries not shaped like one when the table is read", async () => {
    const h = harness({}, working((turn, hh) => hh.service.finish(turn.key, "Done")));
    h.service.start();
    const t = spawn(h);
    await flush();
    h.store.update(t.id, (r) => {
      (r as unknown as { attachments: unknown[] }).attachments = [
        { id: "a".repeat(32), name: "ok.txt", size: 3, path: "/w/ok.txt" },
        { id: "../etc", name: "x", size: 1, path: "/x" },
        { id: "b".repeat(32), name: "no-path", size: 1 },
        "junk",
      ];
    });
    expect(h.store.get(t.id)?.attachments).toEqual([{ id: "a".repeat(32), name: "ok.txt", size: 3, path: "/w/ok.txt" }]);
  });
});

describe("fileAttachment", () => {
  const withRoot = (run: (root: string, store: OutgoingMediaStore) => void) => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "tomo-attach-")));
    try { run(root, new OutgoingMediaStore(join(root, "store"), { isPrivate: (_key, path) => path.startsWith(join(root, "private")) })); }
    finally { rmSync(root, { recursive: true, force: true }); }
  };

  it("copies the file under the task's key, so it outlives its path, with its own name and size", () => withRoot((root, store) => {
    const doc = join(root, "工作", "总结.md");
    mkdirSync(join(root, "工作"));
    writeFileSync(doc, "# hi\n");
    const filed = fileAttachment(store, "task:s1", doc);
    expect(filed).toEqual({ id: expect.stringMatching(/^[a-f0-9]{32}$/), name: "总结.md", size: 5, image: false });
    unlinkSync(doc);
    expect(store.read("task:s1", filed.id)?.bytes.toString()).toBe("# hi\n");
    expect(store.read("dm:owner", filed.id)).toBeUndefined();
    writeFileSync(join(root, "p.png"), PNG);
    expect(fileAttachment(store, "task:s1", join(root, "p.png"))).toMatchObject({ name: "p.png", size: PNG.length, image: true });
  }));

  it("refuses what the guard refuses, what is not there, and, given a directory, anything outside it (through a link too)", () => withRoot((root, store) => {
    mkdirSync(join(root, "private"));
    writeFileSync(join(root, "private", "notes.md"), "x");
    mkdirSync(join(root, "work"));
    writeFileSync(join(root, "work", "out.txt"), "ok");
    writeFileSync(join(root, "elsewhere.txt"), "no");
    symlinkSync(join(root, "elsewhere.txt"), join(root, "work", "link.txt"));
    const code = (path: string, within?: string) => { try { fileAttachment(store, "task:s1", path, within); return "filed"; } catch (err) { return err instanceof AttachmentError ? err.code : String(err); } };
    expect(code(join(root, "private", "notes.md"))).toBe("private");
    expect(code(join(root, "gone.txt"))).toBe("missing");
    expect(code(join(root, "work"))).toBe("missing");
    expect(code(join(root, "work", "out.txt"), join(root, "work"))).toBe("filed");
    expect(code(join(root, "elsewhere.txt"), join(root, "work"))).toBe("outside");
    expect(code(join(root, "work", "link.txt"), join(root, "work"))).toBe("outside");
    expect(code(join(root, "work", "..", "elsewhere.txt"), join(root, "work"))).toBe("outside");
  }));

  it("discards copies by id, only the key's own, and leaves the rest", () => withRoot((root, store) => {
    writeFileSync(join(root, "a.txt"), "a");
    writeFileSync(join(root, "b.txt"), "b");
    const a = fileAttachment(store, "task:s1", join(root, "a.txt"));
    const b = fileAttachment(store, "task:s1", join(root, "b.txt"));
    store.discard("task:s2", [a.id]);
    expect(store.read("task:s1", a.id)).toBeDefined();
    store.discard("task:s1", [a.id]);
    expect(store.read("task:s1", a.id)).toBeUndefined();
    expect(store.read("task:s1", b.id)?.bytes.toString()).toBe("b");
  }));

  it("names a file by its path's last part, without control characters", () => {
    expect(attachmentName("/w/a\u0000b\u202e.txt")).toBe("ab.txt");
    expect(attachmentName("/w/")).toBe("w");
    expect(attachmentName("/")).toBe("file");
  });
});
