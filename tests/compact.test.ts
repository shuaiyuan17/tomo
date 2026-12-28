import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { log } from "../src/logger.js";
import {
  compactSession, compactSessionGated,
  checkAndClearCompactTrigger, getCompactTriggerPath, pendingTriggerIsCompact,
} from "../src/lcm/compact.js";
import { readSinceOffset, readWholeFile } from "./helpers/transcript-files.js";
import { getSdkSessionPath } from "../src/sessions/index.js";
import { summaryBlocksFromEvents, withoutHeaderForMerge, withoutHeaderForPreview } from "../src/lcm/summary-reader.js";
import {
  writeFileSync, mkdirSync, unlinkSync, existsSync, appendFileSync, readFileSync, statSync,
  openSync, writeSync, closeSync, rmSync, readdirSync, utimesSync, renameSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";

function mkUserEvent(parentUuid: string | null, ts: string, text: string) {
  return {
    type: "user",
    uuid: randomUUID(),
    parentUuid,
    timestamp: ts,
    isSidechain: false,
    message: { role: "user", content: [{ type: "text", text }] },
  };
}

function mkAssistantEvent(parentUuid: string | null, ts: string, text: string) {
  return {
    type: "assistant",
    uuid: randomUUID(),
    parentUuid,
    timestamp: ts,
    isSidechain: false,
    message: { role: "assistant", content: [{ type: "text", text }] },
  };
}

type TestEvent = ReturnType<typeof mkUserEvent>;

function mkSummaryEvent(parentUuid: string | null, ts: string, text: string, blockTag?: string) {
  return {
    ...mkUserEvent(parentUuid, ts, text),
    isCompactSummary: true,
    ...(blockTag ? { blockTag } : {}),
  };
}

describe("checkAndClearCompactTrigger", () => {
  let sdkSessionsDir: string;
  let sessionId: string;

  beforeEach(() => {
    sessionId = `test-trigger-${randomUUID()}`;
    sdkSessionsDir = join(tmpdir(), `tomo-test-trigger-${randomUUID()}`);
    mkdirSync(sdkSessionsDir, { recursive: true });
  });

  afterEach(() => {
    rmSync(sdkSessionsDir, { recursive: true, force: true });
  });

  it("clears an existing trigger and returns true", () => {
    const triggerPath = getCompactTriggerPath(sessionId, sdkSessionsDir);
    writeFileSync(triggerPath, new Date().toISOString());

    expect(checkAndClearCompactTrigger(sessionId, sdkSessionsDir)).toBe(true);
    expect(existsSync(triggerPath)).toBe(false);
  });

  it("tells a compact's trigger from a prune's", () => {
    const triggerPath = getCompactTriggerPath(sessionId, sdkSessionsDir);
    expect(pendingTriggerIsCompact(sessionId, sdkSessionsDir)).toBe(false);
    writeFileSync(triggerPath, "prune 2026-12-06T00:00:00.000Z\n");
    expect(pendingTriggerIsCompact(sessionId, sdkSessionsDir)).toBe(false);
    writeFileSync(triggerPath, "compact 2026-12-06T00:00:00.000Z\nprune 2026-12-06T00:00:01.000Z\n");
    expect(pendingTriggerIsCompact(sessionId, sdkSessionsDir)).toBe(true);
  });

  it("returns false without throwing when no trigger exists", () => {
    // Also covers the TOCTOU race: a concurrent caller clearing the trigger
    // between check and unlink must look like "no trigger", not an error.
    expect(checkAndClearCompactTrigger(sessionId, sdkSessionsDir)).toBe(false);
    expect(checkAndClearCompactTrigger(sessionId, sdkSessionsDir)).toBe(false);
  });
});

describe("readWholeFile", () => {
  let path: string;

  beforeEach(() => {
    path = join(tmpdir(), `compact-whole-${randomUUID()}.jsonl`);
  });

  afterEach(() => {
    if (existsSync(path)) unlinkSync(path);
  });

  it("returns text + exact byte count when the file ends with a newline", () => {
    const e1 = mkUserEvent(null, "2026-04-30T00:00:00.000Z", "hello");
    writeFileSync(path, JSON.stringify(e1) + "\n");
    const expected = statSync(path).size;
    const { text, size, hasPartialTail } = readWholeFile(path);
    expect(size).toBe(expected);
    expect(text).toContain(e1.uuid);
    expect(hasPartialTail).toBe(false);
  });

  it("returns size that exactly bounds what readSinceOffset will skip", () => {
    // The whole point of readWholeFile is to give a cursor that prevents
    // duplication. Writing more bytes after, then calling readSinceOffset
    // with the captured size, must return ONLY the new bytes.
    const e1 = mkUserEvent(null, "2026-04-30T00:00:00.000Z", "first");
    writeFileSync(path, JSON.stringify(e1) + "\n");
    const { size } = readWholeFile(path);

    const e2 = mkAssistantEvent(e1.uuid, "2026-04-30T00:01:00.000Z", "second");
    appendFileSync(path, JSON.stringify(e2) + "\n");

    const late = readSinceOffset(path, size);
    expect(late.events).toHaveLength(1);
    expect(late.events[0]).toMatchObject({ uuid: e2.uuid });
  });

  it("stops at last-newline boundary and flags partial tail", () => {
    // If the file ends with a partial in-flight write, size must point at
    // the last-newline+1 (NOT current EOF) so the partial sits outside the
    // snapshot and the late-splice loop can re-detect it.
    const e1 = mkUserEvent(null, "2026-04-30T00:00:00.000Z", "first");
    writeFileSync(path, JSON.stringify(e1) + "\n");
    const offsetAfterE1 = statSync(path).size;
    appendFileSync(path, '{"type":"user","uuid":"in-flight","par');

    const { text, size, hasPartialTail } = readWholeFile(path);
    expect(size).toBe(offsetAfterE1);
    expect(size).toBeLessThan(statSync(path).size);
    expect(text).toContain(e1.uuid);
    expect(text).not.toContain("in-flight");
    expect(hasPartialTail).toBe(true);
  });
});

describe("readSinceOffset", () => {
  let path: string;

  beforeEach(() => {
    path = join(tmpdir(), `compact-since-${randomUUID()}.jsonl`);
  });

  afterEach(() => {
    if (existsSync(path)) unlinkSync(path);
  });

  it("returns no events and unchanged readUpTo when nothing was appended", () => {
    const e = mkUserEvent(null, "2026-04-30T00:00:00.000Z", "hello");
    writeFileSync(path, JSON.stringify(e) + "\n");
    const offset = statSync(path).size;
    const r = readSinceOffset(path, offset);
    expect(r.events).toEqual([]);
    expect(r.readUpTo).toBe(offset);
    expect(r.hasPartialTail).toBe(false);
  });

  it("returns events and an exact read-up-to offset for complete bytes", () => {
    const e1 = mkUserEvent(null, "2026-04-30T00:00:00.000Z", "first");
    writeFileSync(path, JSON.stringify(e1) + "\n");
    const offset = statSync(path).size;

    const e2 = mkAssistantEvent(e1.uuid, "2026-04-30T00:01:00.000Z", "reply");
    const e3 = mkUserEvent(e2.uuid, "2026-04-30T00:02:00.000Z", "second");
    appendFileSync(path, JSON.stringify(e2) + "\n" + JSON.stringify(e3) + "\n");

    const r = readSinceOffset(path, offset);
    expect(r.events).toHaveLength(2);
    expect(r.events[0]).toMatchObject({ uuid: e2.uuid });
    expect(r.events[1]).toMatchObject({ uuid: e3.uuid });
    expect(r.readUpTo).toBe(statSync(path).size);
    expect(r.hasPartialTail).toBe(false);
  });

  it("does NOT advance readUpTo past a trailing partial line", () => {
    // Critical: if a mid-write partial sits at the tail, the cursor must
    // stay before it so a subsequent pass can re-read once the SDK flushes
    // the rest. Advancing to current EOF would lose the in-flight event.
    const e1 = mkUserEvent(null, "2026-04-30T00:00:00.000Z", "first");
    writeFileSync(path, JSON.stringify(e1) + "\n");
    const offset = statSync(path).size;

    const e2 = mkAssistantEvent(e1.uuid, "2026-04-30T00:01:00.000Z", "ok");
    const completeAppend = JSON.stringify(e2) + "\n";
    appendFileSync(path, completeAppend);
    const offsetAfterE2 = offset + Buffer.byteLength(completeAppend, "utf-8");
    const partial = '{"type":"user","uuid":"abc","par';
    appendFileSync(path, partial);

    const r = readSinceOffset(path, offset);
    expect(r.events).toHaveLength(1);
    expect(r.events[0]).toMatchObject({ uuid: e2.uuid });
    expect(r.readUpTo).toBe(offsetAfterE2);
    // Specifically: readUpTo must NOT equal the current file size (which
    // includes the partial bytes). Otherwise the partial gets clobbered.
    expect(r.readUpTo).toBeLessThan(statSync(path).size);
    // Caller must see the partial flag so it can wait/abort instead of
    // proceeding to a destructive rewrite.
    expect(r.hasPartialTail).toBe(true);
  });

  it("returns readUpTo === offset when the entire tail is one partial line", () => {
    // No complete line at all in the tail → caller must not advance cursor.
    const e1 = mkUserEvent(null, "2026-04-30T00:00:00.000Z", "first");
    writeFileSync(path, JSON.stringify(e1) + "\n");
    const offset = statSync(path).size;

    appendFileSync(path, '{"type":"user","uuid":"abc","par');

    const r = readSinceOffset(path, offset);
    expect(r.events).toEqual([]);
    expect(r.readUpTo).toBe(offset);
    expect(r.hasPartialTail).toBe(true);
  });
});

describe("compactSession", () => {
  let sessionId: string;
  let path: string;
  let archivePath: string;
  let sdkSessionsDir: string;

  beforeEach(() => {
    sessionId = `test-compact-${randomUUID()}`;
    sdkSessionsDir = join(tmpdir(), `tomo-test-compact-sdk-${randomUUID()}`);
    path = getSdkSessionPath(sessionId, sdkSessionsDir);
    archivePath = join(tmpdir(), `archive-${sessionId}.jsonl`);
  });

  afterEach(() => {
    rmSync(sdkSessionsDir, { recursive: true, force: true });
    if (existsSync(archivePath)) unlinkSync(archivePath);
  });

  /** Any staging file left beside the session file — the name is per-call. */
  const stagingLeftovers = () =>
    (existsSync(dirname(path)) ? readdirSync(dirname(path)) : [])
      .filter((f) => f.endsWith(".tmp"));

  /** Five linked events written to `path`; events 1..3 are the compact range. */
  const seedFiveEvents = (): TestEvent[] => {
    const events: TestEvent[] = [];
    let parent: string | null = null;
    for (let i = 0; i < 5; i++) {
      const ts = `2026-04-30T0${i}:00:00.000Z`;
      const e: TestEvent = i % 2 === 0
        ? mkUserEvent(parent, ts, `msg ${i}`)
        : mkAssistantEvent(parent, ts, `reply ${i}`);
      events.push(e);
      parent = e.uuid;
    }
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, events.map((e) => JSON.stringify(e)).join("\n") + "\n");
    return events;
  };

  it("writes atomically via rename — no .compacting.tmp leftover on success", () => {
    const events = seedFiveEvents();

    const result = compactSession({
      sdkSessionId: sessionId,
      sdkSessionsDir,
      fromIdx: 1,
      toIdx: 3,
      expectedFirstUuid: events[1].uuid,
      expectedLastUuid: events[3].uuid,
      summary: "compacted middle",
      transcriptPath: archivePath,
    });

    expect(result.success).toBe(true);
    expect(result.eventsAfter).toBe(3);
    expect(stagingLeftovers()).toEqual([]);

    const out = readFileSync(path, "utf-8").trim().split("\n").map((l) => JSON.parse(l));
    expect(out).toHaveLength(3);
    expect(out[1].isCompactSummary).toBe(true);
    // Chain still walks: event 4's parent should now be the summary
    expect(out[2].parentUuid).toBe(out[1].uuid);
  });

  it("reports a published rewrite as done when the reload trigger cannot be written, and warns", () => {
    const events = seedFiveEvents();
    // A directory where the trigger file goes: the append fails for every uid.
    mkdirSync(getCompactTriggerPath(sessionId, sdkSessionsDir));
    const warn = vi.spyOn(log, "warn");

    try {
      const result = compactSession({
        sdkSessionId: sessionId, sdkSessionsDir, fromIdx: 1, toIdx: 3,
        expectedFirstUuid: events[1].uuid, expectedLastUuid: events[3].uuid,
        summary: "compacted middle", transcriptPath: archivePath,
      });

      expect(result).toMatchObject({ success: true, eventsRemoved: 3, eventsAfter: 3, triggerMissing: true });
      expect(readFileSync(path, "utf-8").trim().split("\n")).toHaveLength(3);
      expect(warn).toHaveBeenCalledWith(expect.objectContaining({ sessionId, err: expect.anything() }), expect.stringContaining("reload trigger"));
    } finally {
      warn.mockRestore();
    }
  });

  it("reports a published rewrite whose drain failed as done with drainIncomplete, and logs an error", () => {
    const events = seedFiveEvents();
    const error = vi.spyOn(log, "error");
    let sdkFd: number | undefined;
    try {
      const result = compactSession({
        sdkSessionId: sessionId, sdkSessionsDir, fromIdx: 1, toIdx: 3,
        expectedFirstUuid: events[1].uuid, expectedLastUuid: events[3].uuid,
        summary: "compacted middle", transcriptPath: archivePath,
        beforeRenameForTest: () => { sdkFd = openSync(path, "a"); },
        afterRenameForTest: () => {
          // A line reaches the old inode, and the drain's append to the path fails.
          writeSync(sdkFd!, JSON.stringify({ type: "user", uuid: "late-1", parentUuid: events[4].uuid, message: { role: "user", content: "late" } }) + "\n");
          renameSync(path, `${path}.published`);
          mkdirSync(path);
        },
      });

      expect(result).toMatchObject({ success: true, drainIncomplete: true });
      expect(readFileSync(`${path}.published`, "utf-8")).toContain("\"isCompactSummary\":true");
      expect(error).toHaveBeenCalledWith(expect.objectContaining({ path }), expect.stringContaining("drain"));
    } finally {
      if (sdkFd !== undefined) closeSync(sdkFd);
      error.mockRestore();
    }
  });

  it("writes a summary header every reader of it takes apart (block count, CLI preview, forced-compaction merge)", () => {
    const summary = "Morning: decided X.\nAfternoon: shipped Y.";
    for (const blockTag of ["daily 2026-04-30", undefined]) {
      rmSync(sdkSessionsDir, { recursive: true, force: true });
      const events = seedFiveEvents();
      const result = compactSession({
        sdkSessionId: sessionId, sdkSessionsDir, fromIdx: 1, toIdx: 3,
        expectedFirstUuid: events[1].uuid, expectedLastUuid: events[3].uuid,
        summary, transcriptPath: archivePath, ...(blockTag ? { blockTag } : {}),
      });
      expect(result.success).toBe(true);
      const out = readFileSync(path, "utf-8").trim().split("\n").map((l) => JSON.parse(l));
      const content: string = out[1].message.content;
      expect(content).toBe(`[${blockTag ?? "Compacted section"} — 3 events summarized]\n\n${summary}`);
      expect(summaryBlocksFromEvents(out)).toMatchObject([{ tag: blockTag ?? "legacy", eventsSummarized: 3, content }]);
      expect(withoutHeaderForPreview(content)).toBe(summary);
      expect(withoutHeaderForMerge(content).trim()).toBe(summary);
    }
  });

  it("takes the range by uuid (fromUuid/toUuid), ignoring indices, and refuses when an anchor is gone", () => {
    const events = seedFiveEvents();
    const original = readFileSync(path, "utf-8");
    const base = { sdkSessionId: sessionId, sdkSessionsDir, fromIdx: -1, toIdx: -1, summary: "by uuid", transcriptPath: archivePath };

    const missing = compactSession({ ...base, fromUuid: events[1].uuid, toUuid: "gone" });
    expect(missing.success).toBe(false);
    expect(missing.error).toMatch(/anchors moved/);
    const reversed = compactSession({ ...base, fromUuid: events[3].uuid, toUuid: events[1].uuid });
    expect(reversed.success).toBe(false);
    expect(readFileSync(path, "utf-8")).toBe(original);

    const ok = compactSession({ ...base, fromUuid: events[1].uuid, toUuid: events[3].uuid });
    expect(ok.success).toBe(true);
    const out = readFileSync(path, "utf-8").trim().split("\n").map((l) => JSON.parse(l));
    expect(out.map((e) => e.uuid)).toEqual([events[0].uuid, out[1].uuid, events[4].uuid]);
    expect(out[1].isCompactSummary).toBe(true);
    expect(out[2].parentUuid).toBe(out[1].uuid);
  });

  it.each(["", "   \n\t "])("refuses a blank summary and leaves the session untouched (%j)", (blank) => {
    // `--summary "$(cat /tmp/x)"` after a reboot cleared /tmp passes "": the
    // period must not be replaced by an empty block with status ok.
    const events = seedFiveEvents();
    const original = readFileSync(path, "utf-8");

    const result = compactSession({
      sdkSessionId: sessionId,
      sdkSessionsDir,
      fromIdx: 1,
      toIdx: 3,
      expectedFirstUuid: events[1].uuid,
      expectedLastUuid: events[3].uuid,
      summary: blank,
      transcriptPath: archivePath,
    });

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/empty/i);
    expect(readFileSync(path, "utf-8")).toBe(original);
    expect(existsSync(archivePath)).toBe(false);
    expect(stagingLeftovers()).toEqual([]);
  });

  // Either anchor going stale aborts with the file and the archive untouched,
  // and so does the last one when it is the only anchor given (the first is
  // optional; the last is checked on its own).
  it.each<[string, (events: Array<{ uuid: string }>) => { expectedFirstUuid?: string; expectedLastUuid: string }]>([
    ["the first range anchor is stale", (events) => ({ expectedFirstUuid: randomUUID(), expectedLastUuid: events[3].uuid })],
    ["the last range anchor is stale, and is the only anchor provided", () => ({ expectedLastUuid: randomUUID() })],
  ])("aborts cleanly when %s", (_label, anchors) => {
    const events = seedFiveEvents();
    const initialContent = readFileSync(path, "utf-8");

    const result = compactSession({
      sdkSessionId: sessionId,
      sdkSessionsDir,
      fromIdx: 1,
      toIdx: 3,
      ...anchors(events),
      summary: "should not be applied",
      transcriptPath: archivePath,
    });

    expect(result.success).toBe(false);
    expect(result.error).toBe("Range anchors moved (file rewritten since range resolution); re-resolve the range and retry");
    expect(readFileSync(path, "utf-8")).toBe(initialContent);
    expect(existsSync(archivePath)).toBe(false);
  });

  it("aborts cleanly when blockTag expansion would swallow another summary block", () => {
    const oldMonthly = mkSummaryEvent(null, "2026-04-30T00:00:00.000Z", "old April", "monthly 2026-04");
    const dailyMay = mkSummaryEvent(oldMonthly.uuid, "2026-05-01T00:00:00.000Z", "May day", "daily 2026-05-01");
    const raw1 = mkUserEvent(dailyMay.uuid, "2026-05-02T00:00:00.000Z", "raw 1");
    const raw2 = mkAssistantEvent(raw1.uuid, "2026-05-02T00:01:00.000Z", "raw 2");
    const events = [oldMonthly, dailyMay, raw1, raw2];
    mkdirSync(dirname(path), { recursive: true });
    const initialContent = events.map((e) => JSON.stringify(e)).join("\n") + "\n";
    writeFileSync(path, initialContent);

    const result = compactSession({
      sdkSessionId: sessionId,
      sdkSessionsDir,
      fromIdx: 2,
      toIdx: 3,
      summary: "should not be applied",
      transcriptPath: archivePath,
      blockTag: "monthly 2026-04",
    });

    expect(result.success).toBe(false);
    expect(result.error).toContain('unrelated summary block "daily 2026-05-01"');
    expect(readFileSync(path, "utf-8")).toBe(initialContent);
    expect(existsSync(archivePath)).toBe(false);
  });

  it("still expands across a blockTag gap that contains only raw events", () => {
    const oldMonthly = mkSummaryEvent(null, "2026-04-30T00:00:00.000Z", "old April", "monthly 2026-04");
    const gap1 = mkUserEvent(oldMonthly.uuid, "2026-05-01T00:00:00.000Z", "raw gap 1");
    const gap2 = mkAssistantEvent(gap1.uuid, "2026-05-01T00:01:00.000Z", "raw gap 2");
    const raw1 = mkUserEvent(gap2.uuid, "2026-05-02T00:00:00.000Z", "raw 1");
    const raw2 = mkAssistantEvent(raw1.uuid, "2026-05-02T00:01:00.000Z", "raw 2");
    const events = [oldMonthly, gap1, gap2, raw1, raw2];
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, events.map((e) => JSON.stringify(e)).join("\n") + "\n");

    const result = compactSession({
      sdkSessionId: sessionId,
      sdkSessionsDir,
      fromIdx: 3,
      toIdx: 4,
      summary: "rebuilt April",
      transcriptPath: archivePath,
      blockTag: "monthly 2026-04",
    });

    expect(result.success).toBe(true);
    const out = readFileSync(path, "utf-8").trim().split("\n").map((l) => JSON.parse(l));
    expect(out).toHaveLength(1);
    expect(out[0].isCompactSummary).toBe(true);
    expect(out[0].blockTag).toBe("monthly 2026-04");
    expect(out[0].message.content).toContain("[monthly 2026-04");
  });

  it("refuses a range by index that is reversed or runs past the conversation", () => {
    seedFiveEvents();
    const original = readFileSync(path, "utf-8");
    const base = { sdkSessionId: sessionId, sdkSessionsDir, summary: "s", transcriptPath: archivePath };
    expect(compactSession({ ...base, fromIdx: 3, toIdx: 1 }).error).toBe("Invalid range: 3-1 (5 conversation events)");
    expect(compactSession({ ...base, fromIdx: 1, toIdx: 9 }).error).toBe("Invalid range: 1-9 (5 conversation events)");
    expect(readFileSync(path, "utf-8")).toBe(original);
  });

  it("counts only conversation records by index, and widens over a block of the tag after the range", () => {
    const u0 = mkUserEvent(null, "2026-04-30T00:00:00.000Z", "msg 0");
    const system = { type: "system", uuid: randomUUID(), parentUuid: u0.uuid, timestamp: "2026-04-30T00:30:00.000Z", content: "note" };
    const a1 = mkAssistantEvent(system.uuid, "2026-04-30T01:00:00.000Z", "reply 1");
    const u2 = mkUserEvent(a1.uuid, "2026-04-30T02:00:00.000Z", "msg 2");
    const block = mkSummaryEvent(u2.uuid, "2026-04-30T03:00:00.000Z", "old day", "daily 2026-04-30");
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, [u0, system, a1, u2].map((e) => JSON.stringify(e)).join("\n") + "\nnot json\n" + JSON.stringify(block) + "\n");

    const result = compactSession({
      sdkSessionId: sessionId, sdkSessionsDir, fromIdx: 1, toIdx: 2, expectedFirstUuid: a1.uuid, expectedLastUuid: u2.uuid,
      summary: "rebuilt day", transcriptPath: archivePath, blockTag: "daily 2026-04-30",
    });

    expect(result.success).toBe(true);
    const lines = readFileSync(path, "utf-8").trim().split("\n");
    expect(lines).toHaveLength(4);
    expect(lines.slice(0, 2).map((l) => JSON.parse(l).uuid)).toEqual([u0.uuid, system.uuid]);
    expect(JSON.parse(lines[2])).toMatchObject({ isCompactSummary: true, blockTag: "daily 2026-04-30" });
    expect(lines[3]).toBe("not json");
  });

  it("allows differently tagged summary blocks inside the requested range", () => {
    const daily1 = mkSummaryEvent(null, "2026-05-04T00:00:00.000Z", "Mon", "daily 2026-05-04");
    const daily2 = mkSummaryEvent(daily1.uuid, "2026-05-05T00:00:00.000Z", "Tue", "daily 2026-05-05");
    const rawAfter = mkUserEvent(daily2.uuid, "2026-05-06T00:00:00.000Z", "after");
    const events = [daily1, daily2, rawAfter];
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, events.map((e) => JSON.stringify(e)).join("\n") + "\n");

    const result = compactSession({
      sdkSessionId: sessionId,
      sdkSessionsDir,
      fromIdx: 0,
      toIdx: 1,
      summary: "weekly rollup",
      transcriptPath: archivePath,
      blockTag: "weekly 2026-W19",
    });

    expect(result.success).toBe(true);
    const out = readFileSync(path, "utf-8").trim().split("\n").map((l) => JSON.parse(l));
    expect(out).toHaveLength(2);
    expect(out[0].isCompactSummary).toBe(true);
    expect(out[0].blockTag).toBe("weekly 2026-W19");
    expect(out[1].uuid).toBe(rawAfter.uuid);
  });

  describe("superseded blocks", () => {
    const archived = () => existsSync(archivePath)
      ? readFileSync(archivePath, "utf-8").trim().split("\n").map((l) => JSON.parse(l))
      : [];
    function seedRerun() {
      const oldDaily = {
        ...mkSummaryEvent(null, "2026-05-04T08:00:00.000Z", "[daily 2026-05-04 — 2 events summarized]\n\nold take"),
        blockTag: "daily 2026-05-04",
        message: { role: "user", content: "[daily 2026-05-04 — 2 events summarized]\n\nold take" },
      };
      const late = mkUserEvent(oldDaily.uuid, "2026-05-04T20:00:00.000Z", "late on the 4th");
      const next = mkUserEvent(late.uuid, "2026-05-05T09:00:00.000Z", "the 5th");
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, [oldDaily, late, next].map((e) => JSON.stringify(e)).join("\n") + "\n");
      return { oldDaily, late };
    }

    it("a gate refusal on a rerun writes nothing to the archive", async () => {
      const { late } = seedRerun();
      const before = readFileSync(path, "utf-8");
      const result = await compactSessionGated({
        sdkSessionId: sessionId, sdkSessionsDir, fromIdx: 1, toIdx: 1,
        expectedFirstUuid: late.uuid, expectedLastUuid: late.uuid,
        summary: "new take", transcriptPath: archivePath, blockTag: "daily 2026-05-04",
      }, async () => "refused for test");
      expect(result.success).toBe(false);
      expect(result.replaced).toBeUndefined();
      expect(existsSync(archivePath)).toBe(false);
      expect(readFileSync(path, "utf-8")).toBe(before);
    });

    it("records the replaced block once even when the same rerun is retried", async () => {
      const { oldDaily, late } = seedRerun();
      const req = {
        sdkSessionId: sessionId, sdkSessionsDir, fromIdx: 1, toIdx: 1,
        expectedFirstUuid: late.uuid, expectedLastUuid: late.uuid,
        summary: "new take", transcriptPath: archivePath, blockTag: "daily 2026-05-04",
      };
      // First attempt archives, then fails before the rename publishes it.
      expect(() => compactSession({ ...req, beforeRenameForTest: () => { throw new Error("rename blew up"); } })).toThrow();
      const result = compactSession(req);
      expect(result.success).toBe(true);
      expect(result.replaced).toEqual([{ blockTag: "daily 2026-05-04", length: oldDaily.message.content.length }]);
      const records = archived().filter((l) => l._superseded);
      expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({ blockTag: "daily 2026-05-04", supersededUuid: oldDaily.uuid, summary: oldDaily.message.content });
      // The first attempt's summary uuid was never published; no record may name it.
      const published = new Set(readFileSync(path, "utf-8").trim().split("\n").map((l) => JSON.parse(l).uuid));
      for (const value of Object.values(records[0])) {
        if (typeof value === "string" && /^[0-9a-f-]{36}$/.test(value)) expect(value === oldDaily.uuid || published.has(value)).toBe(true);
      }
    });

    it("blocks consumed under a different tag are not superseded", () => {
      const daily1 = mkSummaryEvent(null, "2026-05-04T00:00:00.000Z", "Mon", "daily 2026-05-04");
      const daily2 = mkSummaryEvent(daily1.uuid, "2026-05-05T00:00:00.000Z", "Tue", "daily 2026-05-05");
      const rawAfter = mkUserEvent(daily2.uuid, "2026-05-06T00:00:00.000Z", "after");
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, [daily1, daily2, rawAfter].map((e) => JSON.stringify(e)).join("\n") + "\n");
      const result = compactSession({
        sdkSessionId: sessionId, sdkSessionsDir, fromIdx: 0, toIdx: 1,
        summary: "weekly rollup", transcriptPath: archivePath, blockTag: "weekly 2026-W19",
      });
      expect(result.success).toBe(true);
      expect(result.replaced).toBeUndefined();
      expect(archived().some((l) => l._superseded)).toBe(false);
    });
  });

  it("aborts (does not rename) when the file ends in a partial SDK write", () => {
    // The race we're guarding against: SDK is mid-append in a separate
    // process when compactSession runs. If we rename the temp over the
    // original while the file ends in partial bytes, those bytes are gone
    // (the SDK re-opens the path on next append, finds the new inode, and
    // never gets to flush the rest of its in-flight write to the old one).
    //
    // The simulation: we never complete the partial. After 8 retry passes
    // (~35ms wall), compactSession should abort cleanly: original file
    // intact, no .compacting.tmp leftover, success === false.
    seedFiveEvents();
    // Append a partial line that never completes — simulates SDK mid-write.
    const partial = '{"type":"assistant","uuid":"in-flight","par';
    appendFileSync(path, partial);
    const sizeBefore = statSync(path).size;

    const result = compactSession({
      sdkSessionId: sessionId,
      sdkSessionsDir,
      fromIdx: 1,
      toIdx: 3,
      summary: "should not be applied",
      transcriptPath: archivePath,
    });

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/partial/i);
    // Original file untouched — partial bytes still there for SDK to finish.
    expect(statSync(path).size).toBe(sizeBefore);
    expect(readFileSync(path, "utf-8").endsWith(partial)).toBe(true);
    // No leftover tmp file from a failed rename attempt.
    expect(stagingLeftovers()).toEqual([]);
    // No archive side effect — caller can retry without duplicate transcript.
    expect(existsSync(archivePath)).toBe(false);
  });

  it("stages under a per-call temp name, so a parallel compact cannot clobber the rename", () => {
    seedFiveEvents();

    const sharedName = path + ".compacting.tmp";
    const result = compactSession({
      sdkSessionId: sessionId,
      sdkSessionsDir,
      fromIdx: 1,
      toIdx: 3,
      summary: "compacted middle",
      transcriptPath: archivePath,
      // A second `tomo lcm` staging its own output at the same instant. With
      // one fixed staging name it writes into the very file this call is about
      // to rename into place, and the rename publishes the OTHER process's
      // bytes over the session — losing the whole conversation.
      beforeRenameForTest: () => {
        writeFileSync(sharedName, JSON.stringify({ clobbered: true }) + "\n");
      },
    });

    expect(result.success).toBe(true);
    const out = readFileSync(path, "utf-8").trim().split("\n").map((l) => JSON.parse(l));
    expect(out).toHaveLength(3);
    expect(out.some((e) => e.clobbered)).toBe(false);
    expect(out[1].isCompactSummary).toBe(true);
    if (existsSync(sharedName)) unlinkSync(sharedName);
  });

  const archiveLines = () =>
    (existsSync(archivePath) ? readFileSync(archivePath, "utf-8") : "")
      .split("\n").filter(Boolean).map((l) => JSON.parse(l));

  it("reports an archive failure instead of throwing, and leaves the session untouched", () => {
    seedFiveEvents();
    const before = readFileSync(path, "utf-8");

    // The transcript's parent is a regular file, so appending to it raises
    // ENOTDIR — standing in for the real shapes (ENOSPC, EACCES, a transcript
    // directory that got replaced). Archiving AFTER the rename would have
    // committed the rewrite first: the events would be in neither the session
    // nor the archive, the post-rename drain and the compact trigger would be
    // skipped, and the caller would get a raw stack instead of a result it
    // could print as {"status":"error"}.
    const notADir = join(tmpdir(), `not-a-dir-${randomUUID()}`);
    writeFileSync(notADir, "i am a file\n");
    try {
      const result = compactSession({
        sdkSessionId: sessionId,
        sdkSessionsDir,
        fromIdx: 1,
        toIdx: 3,
        summary: "never committed",
        transcriptPath: join(notADir, "archive.jsonl"),
      });

      expect(result.success).toBe(false);            // → CLI prints {"status":"error"}
      expect(result.error).toMatch(/could not archive/i);
      // The session file is byte-identical: nothing was removed, so nothing
      // needed archiving in the first place.
      expect(readFileSync(path, "utf-8")).toBe(before);
      expect(stagingLeftovers()).toEqual([]);
      // No trigger either — there is nothing for the harness to reload.
      expect(existsSync(getCompactTriggerPath(sessionId, sdkSessionsDir))).toBe(false);
    } finally {
      rmSync(notADir, { force: true });
    }
  });

  it("re-running a compact over an already-archived range does not duplicate transcript lines", () => {
    const events = seedFiveEvents();
    const before = readFileSync(path, "utf-8");

    // First attempt: the archive lands, then publishing the rewrite fails
    // (ENOSPC/EACCES/a cleanup racing the write). The session file still holds
    // events 1..3, so the retry below asks for exactly the same range again.
    expect(() => compactSession({
      sdkSessionId: sessionId,
      sdkSessionsDir,
      fromIdx: 1,
      toIdx: 3,
      summary: "never published",
      transcriptPath: archivePath,
      beforeRenameForTest: () => { throw new Error("ENOSPC: no space left on device"); },
    })).toThrow(/ENOSPC/);

    expect(readFileSync(path, "utf-8")).toBe(before);
    expect(stagingLeftovers()).toEqual([]);
    const afterFirst = archiveLines();
    expect(afterFirst.map((e) => e.uuid)).toEqual([events[1].uuid, events[2].uuid, events[3].uuid]);

    // The retry. Every one of these uuids is already in the archive tail, so
    // the transcript must be unchanged — without the dedupe the same three
    // events land a second time and the archive says the conversation
    // happened twice.
    const result = compactSession({
      sdkSessionId: sessionId,
      sdkSessionsDir,
      fromIdx: 1,
      toIdx: 3,
      summary: "published this time",
      transcriptPath: archivePath,
    });

    expect(result.success).toBe(true);
    const afterRetry = archiveLines();
    expect(afterRetry.map((e) => e.uuid)).toEqual([events[1].uuid, events[2].uuid, events[3].uuid]);
    // And the session itself did get compacted.
    const out = readFileSync(path, "utf-8").trim().split("\n").map((l) => JSON.parse(l));
    expect(out).toHaveLength(3);
    expect(out[1].isCompactSummary).toBe(true);
  });

  it("sweeps staging corpses older than an hour, and leaves fresh ones alone", () => {
    seedFiveEvents();

    // A full copy of the session left behind by a compact that was SIGKILLed
    // between the write and the rename. Nothing will ever read it again.
    const corpse = `${path}.99999.${randomUUID()}.compacting.tmp`;
    const oldAtomic = `${path}.99998.${randomUUID()}.tmp`;
    const fresh = `${path}.99997.${randomUUID()}.tmp`;
    for (const f of [corpse, oldAtomic, fresh]) writeFileSync(f, "stale copy\n");
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
    utimesSync(corpse, twoHoursAgo, twoHoursAgo);
    utimesSync(oldAtomic, twoHoursAgo, twoHoursAgo);

    const result = compactSession({
      sdkSessionId: sessionId,
      sdkSessionsDir,
      fromIdx: 1,
      toIdx: 3,
      summary: "compacted middle",
      transcriptPath: archivePath,
    });

    expect(result.success).toBe(true);
    expect(existsSync(corpse)).toBe(false);
    expect(existsSync(oldAtomic)).toBe(false);
    // A concurrent compact's staging file is seconds old — never sweep that.
    expect(existsSync(fresh)).toBe(true);
    // The session file is not a `.jsonl.<something>.tmp`, so it is untouched.
    expect(existsSync(path)).toBe(true);
    unlinkSync(fresh);
  });

  it("re-stitches parentUuid on post-range events whose parent was removed", () => {
    // Build a chain where events 1..3 form a tool-use sub-chain and event 4
    // points back into the middle (a tool_result whose parent is in the range).
    const e0 = mkUserEvent(null, "2026-04-30T00:00:00.000Z", "user 0");
    const e1 = mkAssistantEvent(e0.uuid, "2026-04-30T00:01:00.000Z", "thinking");
    const e2 = mkAssistantEvent(e1.uuid, "2026-04-30T00:02:00.000Z", "tool_use");
    const e3 = mkUserEvent(e2.uuid, "2026-04-30T00:03:00.000Z", "tool_result");
    // e4's parent is e2 (which will be removed) — must get rewritten to summary
    const e4 = mkAssistantEvent(e2.uuid, "2026-04-30T00:04:00.000Z", "post-range");
    const events = [e0, e1, e2, e3, e4];
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, events.map((e) => JSON.stringify(e)).join("\n") + "\n");

    const result = compactSession({
      sdkSessionId: sessionId,
      sdkSessionsDir,
      fromIdx: 1,
      toIdx: 3,
      summary: "removed tool chain",
      transcriptPath: archivePath,
    });

    expect(result.success).toBe(true);
    const out = readFileSync(path, "utf-8").trim().split("\n").map((l) => JSON.parse(l));
    expect(out).toHaveLength(3);
    const summary = out[1];
    const post = out[2];
    expect(summary.isCompactSummary).toBe(true);
    // e4's parent was e2 (removed) → should now point at the summary
    expect(post.parentUuid).toBe(summary.uuid);
  });

  // An SDK append that lands on the OLD inode is drained into the new file,
  // whether it was written before the rename (a fresh fd, after the final tail
  // read) or after it (an fd the SDK opened before the rename and kept).
  type DrainHooks = { beforeRenameForTest: () => void; afterRenameForTest?: () => void; cleanup?: () => void };
  it.each<[string, string, (late: object) => DrainHooks]>([
    ["appends that land on the old inode after the final tail read", "late tool_use", (late) => ({
      beforeRenameForTest: () => {
        const sdkFd = openSync(path, "a");
        try {
          writeSync(sdkFd, JSON.stringify(late) + "\n");
        } finally {
          closeSync(sdkFd);
        }
      },
    })],
    ["writes from an SDK fd that survives the compact rename", "late through old fd", (late) => {
      let sdkFd: number | null = null;
      return {
        beforeRenameForTest: () => {
          sdkFd = openSync(path, "a");
        },
        afterRenameForTest: () => {
          expect(sdkFd).not.toBeNull();
          writeSync(sdkFd as number, JSON.stringify(late) + "\n");
          closeSync(sdkFd as number);
          sdkFd = null;
        },
        cleanup: () => { if (sdkFd !== null) closeSync(sdkFd); },
      };
    }],
  ])("drains %s", (_label, lateText, hooks) => {
    const e0 = mkUserEvent(null, "2026-04-30T00:00:00.000Z", "user 0");
    const e1 = mkAssistantEvent(e0.uuid, "2026-04-30T00:01:00.000Z", "thinking");
    const e2 = mkAssistantEvent(e1.uuid, "2026-04-30T00:02:00.000Z", "tool_use");
    const e3 = mkUserEvent(e2.uuid, "2026-04-30T00:03:00.000Z", "tool_result");
    const e4 = mkAssistantEvent(e3.uuid, "2026-04-30T00:04:00.000Z", "post-range");
    const late = mkAssistantEvent(e2.uuid, "2026-04-30T00:05:00.000Z", lateText);
    const events = [e0, e1, e2, e3, e4];
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, events.map((e) => JSON.stringify(e)).join("\n") + "\n");

    const { cleanup, ...renameHooks } = hooks(late);
    const result = compactSession({
      sdkSessionId: sessionId,
      sdkSessionsDir,
      fromIdx: 1,
      toIdx: 3,
      summary: "removed tool chain",
      transcriptPath: archivePath,
      ...renameHooks,
    });

    cleanup?.();
    expect(result.success).toBe(true);
    expect(result.eventsAfter).toBe(4);
    const out = readFileSync(path, "utf-8").trim().split("\n").map((l) => JSON.parse(l));
    expect(out).toHaveLength(4);
    const summary = out[1];
    const drainedLate = out[3];
    expect(drainedLate.uuid).toBe(late.uuid);
    // The late event pointed at a removed UUID, so the old-inode drain must
    // re-parent it exactly like the pre-rename late-splice loop does.
    expect(drainedLate.parentUuid).toBe(summary.uuid);
  });
});
