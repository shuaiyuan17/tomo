import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

// drainOldInodeAfterRename is synchronous and waits between passes with
// sleepSync. Replacing that wait gives the tests the moment between two passes,
// which is where a late SDK append lands in production.
const duringSleep = vi.hoisted(() => ({ calls: 0, fn: null as null | ((call: number) => void) }));
vi.mock("../src/sleep.js", async (original) => ({
  ...(await original<typeof import("../src/sleep.js")>()),
  sleepSync: () => {
    duringSleep.calls++;
    duringSleep.fn?.(duringSleep.calls);
  },
}));

import {
  drainOldInodeAfterRename, sweepStaleStagingFiles,
} from "../src/lcm/transcript-io.js";
import { readSinceOffset } from "./helpers/transcript-files.js";
import { isRawJsonlLine } from "../src/jsonl.js";
import {
  appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, statSync,
  utimesSync, writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";

let dir: string;

beforeEach(() => {
  dir = join(tmpdir(), `tomo-transcript-io-${randomUUID()}`);
  mkdirSync(dir, { recursive: true });
  duringSleep.calls = 0;
  duringSleep.fn = null;
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("drainOldInodeAfterRename", () => {
  let oldPath: string;
  let newPath: string;
  let fd: number;
  const seed = JSON.stringify({ type: "user", uuid: "seed", parentUuid: null }) + "\n";

  const drain = (seenLateUuids = new Set<string>()) =>
    drainOldInodeAfterRename({
      sourceFd: fd,
      startOffset: statSync(oldPath).size,
      path: newPath,
      removedUuids: new Set(["removed"]),
      summaryUuid: "summary",
      seenLateUuids,
    });

  beforeEach(() => {
    oldPath = join(dir, "old.jsonl");
    newPath = join(dir, "new.jsonl");
    writeFileSync(oldPath, seed);
    fd = openSync(oldPath, "r");
  });

  afterEach(() => {
    closeSync(fd);
  });

  it("picks up a line that lands on the old inode after the first pass read nothing", () => {
    duringSleep.fn = (call) => {
      if (call !== 1) return;
      appendFileSync(oldPath, JSON.stringify({ type: "assistant", uuid: "late", parentUuid: "removed" }) + "\n");
    };

    const result = drain();

    expect(result).toEqual({ appended: 1, partialStillPending: false, drainIncomplete: false });
    const lines = readFileSync(newPath, "utf-8").trim().split("\n").map((l) => JSON.parse(l));
    expect(lines).toEqual([{ type: "assistant", uuid: "late", parentUuid: "summary" }]);
  });

  it("does not append a uuid the pre-rename splice already carried over", () => {
    const startOffset = statSync(oldPath).size;
    appendFileSync(oldPath, JSON.stringify({ type: "assistant", uuid: "dup", parentUuid: "seed" }) + "\n");

    const result = drainOldInodeAfterRename({
      sourceFd: fd,
      startOffset,
      path: newPath,
      removedUuids: new Set(),
      summaryUuid: "summary",
      seenLateUuids: new Set(["dup"]),
    });

    expect(result).toEqual({ appended: 0, partialStillPending: false, drainIncomplete: false });
    expect(existsSync(newPath)).toBe(false);
  });

  it("stops after ten passes when a partial write never completes", () => {
    const startOffset = statSync(oldPath).size;
    appendFileSync(oldPath, '{"type":"assistant","uuid":"half');

    const result = drainOldInodeAfterRename({
      sourceFd: fd,
      startOffset,
      path: newPath,
      removedUuids: new Set(),
      summaryUuid: "summary",
      seenLateUuids: new Set(),
    });

    expect(result).toEqual({ appended: 0, partialStillPending: true, drainIncomplete: false });
    // Ten reads, with a wait between each pair of them.
    expect(duringSleep.calls).toBe(9);
    expect(existsSync(newPath)).toBe(false);
  });
});

describe("readSinceOffset", () => {
  it("carries a line it cannot parse instead of dropping it", () => {
    const path = join(dir, "s.jsonl");
    const good = JSON.stringify({ type: "user", uuid: "u1", parentUuid: null });
    writeFileSync(path, `{not json\n${good}\n`);

    const { events, hasPartialTail } = readSinceOffset(path, 0);

    expect(hasPartialTail).toBe(false);
    expect(events).toHaveLength(2);
    expect(isRawJsonlLine(events[0])).toBe(true);
    expect(isRawJsonlLine(events[1])).toBe(false);
  });
});

describe("sweepStaleStagingFiles", () => {
  it("removes only old session staging files, and counts them", () => {
    const staging = join(dir, `s.jsonl.123.${randomUUID()}.tmp`);
    const freshStaging = join(dir, `s.jsonl.124.${randomUUID()}.tmp`);
    const session = join(dir, "s.jsonl");
    const otherTmp = join(dir, "scratch.tmp");
    for (const f of [staging, freshStaging, session, otherTmp]) writeFileSync(f, "x\n");
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
    for (const f of [staging, session, otherTmp]) utimesSync(f, twoHoursAgo, twoHoursAgo);

    expect(sweepStaleStagingFiles(dir)).toBe(1);

    expect(existsSync(staging)).toBe(false);
    expect(existsSync(freshStaging)).toBe(true);
    // Old, but not a `<session>.jsonl.<suffix>.tmp`: not ours to delete.
    expect(existsSync(session)).toBe(true);
    expect(existsSync(otherTmp)).toBe(true);
  });

  it("returns 0 for a directory that does not exist", () => {
    expect(sweepStaleStagingFiles(join(dir, "missing"))).toBe(0);
  });
});
