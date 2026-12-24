import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, openSync, closeSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import {
  archiveSessionId,
  isOpenByAnyProcess,
  protectedSessionIds,
  RegistryUnreadableError,
  runArchiveImageStrip,
  stripArchiveFile,
  stripImagesInLine,
  stripOldArchiveImages,
  type RegistryEntryLike,
  type StripArchivesOptions,
} from "../src/sessions/archive-image-strip.js";
import { startArchiveImageStripSweep } from "../src/sessions/archive-image-strip-sweep.js";
import { searchArchive } from "../src/sessions/transcript-search.js";
import { archiveLockPath } from "../src/sessions/archive-lock.js";
import { compactionArchivePath } from "../src/sessions/transcript-names.js";
import { FileLockTimeoutError, isFileLockHeldSync } from "../src/file-lock.js";
import { pruneTools } from "../src/lcm/prune-tools.js";
import { getSdkSessionPath } from "../src/sessions/index.js";
import { makeSessionStore } from "./helpers/session-store-fixtures.js";
import { SessionStore } from "../src/sessions/store.js";
import { holdFileLockAsLiveOwner } from "./helpers/lock-fixtures.js";
import { log } from "../src/logger.js";

const ROOT = mkdtempSync(join(tmpdir(), "tomo-test-archive-strip-"));
afterAll(() => rmSync(ROOT, { recursive: true, force: true }));

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 11, 2, 12);
const OLD_ID = "aaaaaaaa-1111-2222-3333-444444444444";
const OLD_ID_2 = "bbbbbbbb-1111-2222-3333-444444444444";
const LIVE_ID = "cccccccc-1111-2222-3333-444444444444";
const RECENT_ID = "dddddddd-1111-2222-3333-444444444444";

/** A fake but well-formed base64 payload of `n` characters. */
const b64 = (n: number, seed = "Q") => (seed + "UFBQUFB").repeat(Math.ceil(n / 8)).slice(0, n);

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(ROOT, "case-")); });

const archivePath = (id: string) => join(dir, `_archive_${id}.jsonl`);

/**
 * Every shape real archives carry image bytes in (measured on a real 860 MB
 * archive), plus lines that must survive byte for byte.
 */
function archiveLines(): string[] {
  return [
    // prune's snapshot header: not JSON.
    "# pre-prune snapshot of x at 2026-10-01T00:00:00.000Z",
    // 1. an image the owner sent, beside its caption
    JSON.stringify({
      _archived: true, _archivedAt: "2026-10-01T00:00:00.000Z", _originalIdx: 3,
      type: "user", uuid: "u1", timestamp: "2026-10-01T00:00:00.000Z",
      message: { role: "user", content: [
        { type: "text", text: "看看这张图 📷 — what is it?" },
        { type: "image", source: { type: "base64", media_type: "image/jpeg", data: b64(40_000) } },
      ] },
    }),
    // 2. a picture-only message: no text, so never a search hit
    JSON.stringify({
      type: "user", uuid: "u2", timestamp: "2026-10-01T00:01:00.000Z",
      message: { role: "user", content: [
        { type: "image", source: { type: "base64", media_type: "image/png", data: b64(10_000, "R") } },
      ] },
    }),
    // 3. a Read of a screenshot: tool_result image AND the SDK's toolUseResult copy
    JSON.stringify({
      type: "user", uuid: "u3", timestamp: "2026-10-01T00:02:00.000Z",
      message: { role: "user", content: [
        { type: "tool_result", tool_use_id: "t1", content: [
          { type: "image", source: { type: "base64", media_type: "image/png", data: b64(20_000, "S") } },
        ] },
      ] },
      toolUseResult: { type: "image", file: { base64: b64(20_000, "S"), type: "image/png", originalSize: 15000 } },
    }),
    // 4. an attachment event and an array-shaped toolUseResult
    JSON.stringify({
      type: "attachment", uuid: "u4",
      attachment: { prompt: [{ type: "image", source: { type: "base64", media_type: "image/webp", data: b64(5_000) } }] },
      toolUseResult: [{ type: "image", source: { type: "base64", media_type: "image/png", data: b64(3_000) } }],
    }),
    // 5. assistant text with a thinking signature (base64, but not an image)
    JSON.stringify({
      type: "assistant", uuid: "u5", timestamp: "2026-10-01T00:03:00.000Z",
      message: { role: "assistant", content: [
        { type: "thinking", thinking: "hmm", signature: b64(4_000, "T") },
        { type: "text", text: "It is a cat. The word \"base64\" appears here on purpose." },
      ] },
    }),
    // 6. a text-only line that mentions base64 in its text: copied verbatim
    "{\"type\":\"user\",\"uuid\":\"u6\",\"message\":{\"role\":\"user\",\"content\":\"encode it as \\\"base64\\\" \\u4e2d please\"}}",
    // 7. a broken line that mentions base64
    "{\"type\":\"user\",\"data\":\"base64\" broken",
    // 8. an empty line in the middle
    "",
    // 9. a superseded record
    JSON.stringify({ _superseded: true, _archivedAt: "2026-10-02T00:00:00.000Z", supersededUuid: "s1", summary: "old summary" }),
  ];
}

/** Write an archive; `trailingNewline` false leaves the last line unterminated. */
function writeArchive(id: string, opts: { ageDays?: number; trailingNewline?: boolean; lines?: string[] } = {}): string {
  const p = archivePath(id);
  const lines = opts.lines ?? archiveLines();
  writeFileSync(p, lines.join("\n") + (opts.trailingNewline === false ? "" : "\n"));
  const t = new Date(NOW - (opts.ageDays ?? 30) * DAY);
  utimesSync(p, t, t);
  return p;
}

/** The parsed value with every image payload (and strip marker) removed. */
function withoutImagePayloads(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(withoutImagePayloads);
  if (v === null || typeof v !== "object") return v;
  const out: Record<string, unknown> = {};
  const obj = v as Record<string, unknown>;
  for (const [k, x] of Object.entries(obj)) {
    if (k === "tomo_stripped" || k === "tomo_original_length") continue;
    out[k] = withoutImagePayloads(x);
  }
  if (obj.type === "image") {
    if (out.source && typeof out.source === "object") delete (out.source as Record<string, unknown>).data;
    if (out.file && typeof out.file === "object") delete (out.file as Record<string, unknown>).base64;
  }
  return out;
}

const run = (over: Partial<StripArchivesOptions> = {}) => stripOldArchiveImages({
  sessionsDir: dir,
  olderThanDays: 14,
  protectedSessionIds: new Set([LIVE_ID]),
  statePath: join(dir, "state", "strip.json"),
  now: NOW,
  isOpen: async () => false,
  ...over,
});

describe("compactionArchivePath", () => {
  it("names the archive `_archive_<sdkSessionId>.jsonl` in the sessions dir, the name the sweep lists", () => {
    const id = "0b8e6c2a-1f3d-4a5b-9c7d-2e4f6a8b0c1d";
    const path = compactionArchivePath("/sessions", id);
    expect(path).toBe(join("/sessions", `_archive_${id}.jsonl`));
    expect(archiveSessionId(basename(path))).toBe(id);
  });
});

describe("stripImagesInLine", () => {
  it("blanks the image payload, keeps the block and marks it", () => {
    const line = archiveLines()[1];
    const res = stripImagesInLine(line);
    expect(res.images).toBe(1);
    expect(res.removedChars).toBe(40_000);
    const parsed = JSON.parse(res.line);
    expect(parsed.message.content[1]).toEqual({
      type: "image",
      source: { type: "base64", media_type: "image/jpeg", data: "", tomo_stripped: true, tomo_original_length: 40_000 },
    });
    expect(parsed.message.content[0]).toEqual({ type: "text", text: "看看这张图 📷 — what is it?" });
  });

  it("strips every shape: tool_result images, toolUseResult.file, attachments", () => {
    const lines = archiveLines();
    expect(stripImagesInLine(lines[3]).images).toBe(2);
    expect(JSON.parse(stripImagesInLine(lines[3]).line).toolUseResult.file).toEqual({
      base64: "", type: "image/png", originalSize: 15000, tomo_stripped: true, tomo_original_length: 20_000,
    });
    expect(stripImagesInLine(lines[4]).images).toBe(2);
  });

  it("returns lines with nothing to strip as the very same string", () => {
    const lines = archiveLines();
    for (const i of [0, 5, 6, 7, 8, 9]) {
      const res = stripImagesInLine(lines[i]);
      expect(res.images).toBe(0);
      expect(res.line).toBe(lines[i]);
    }
  });

  it("is idempotent", () => {
    const once = stripImagesInLine(archiveLines()[3]).line;
    const twice = stripImagesInLine(once);
    expect(twice.images).toBe(0);
    expect(twice.line).toBe(once);
  });
});

describe("stripOldArchiveImages", () => {
  it("shrinks an old archive and changes nothing but image payloads", async () => {
    const p = writeArchive(OLD_ID, { trailingNewline: false });
    const beforeText = readFileSync(p, "utf-8");
    const beforeSize = statSync(p).size;
    const beforeMtime = statSync(p).mtimeMs;

    const report = await run();
    expect(report.errors).toEqual([]);
    expect(report.files).toBe(1);
    expect(report.images).toBe(6);
    expect(report.bytesBefore).toBe(beforeSize);
    const afterText = readFileSync(p, "utf-8");
    expect(report.bytesAfter).toBe(Buffer.byteLength(afterText));
    expect(report.savedBytes).toBeGreaterThan(95_000);
    expect(statSync(p).size).toBeLessThan(beforeSize - 95_000);

    const before = beforeText.split("\n");
    const after = afterText.split("\n");
    // Same number of lines, the unterminated last line still unterminated.
    expect(after.length).toBe(before.length);
    expect(afterText.endsWith("\n")).toBe(false);
    for (let i = 0; i < before.length; i++) {
      let b: unknown;
      try { b = JSON.parse(before[i]); } catch {
        // Not JSON before: copied byte for byte.
        expect(after[i]).toBe(before[i]);
        continue;
      }
      const a = JSON.parse(after[i]);
      expect(withoutImagePayloads(a)).toEqual(withoutImagePayloads(b));
      if (!before[i].includes('"type":"image"')) expect(after[i]).toBe(before[i]);
    }
    // No image bytes left, nothing else lost.
    expect(afterText).not.toMatch(/"data":"[A-Za-z0-9+/=]{100,}"/);
    expect(afterText).not.toMatch(/"base64":"[A-Za-z0-9+/=]{100,}"/);
    expect(afterText).toContain(b64(4_000, "T")); // the thinking signature
    // mtime kept, no tmp file left behind.
    expect(statSync(p).mtimeMs).toBe(beforeMtime);
    expect(readdirSync(dir).filter((n) => n.startsWith(".strip-tmp-"))).toEqual([]);
  });

  it("leaves searchArchive results exactly as they were", async () => {
    writeArchive(OLD_ID);
    const queries = [undefined, "cat", "base64", "看看", "image", "png", "please"];
    const before = queries.map((query) => searchArchive(dir, OLD_ID, { query, limit: 100 }));
    expect(before[0].length).toBeGreaterThan(1);
    const report = await run();
    expect(report.files).toBe(1);
    const after = queries.map((query) => searchArchive(dir, OLD_ID, { query, limit: 100 }));
    expect(after).toEqual(before);
  });

  it("never touches a protected (linked) archive or one written in the last N days", async () => {
    const live = writeArchive(LIVE_ID, { ageDays: 60 });
    const recent = writeArchive(RECENT_ID, { ageDays: 13 });
    const liveBytes = readFileSync(live);
    const recentBytes = readFileSync(recent);
    const liveMtime = statSync(live).mtimeMs;
    const report = await run();
    expect(report.files).toBe(0);
    expect(report.skipped).toEqual(expect.arrayContaining([
      { file: `_archive_${LIVE_ID}.jsonl`, reason: "protected" },
      { file: `_archive_${RECENT_ID}.jsonl`, reason: "recent" },
    ]));
    expect(readFileSync(live).equals(liveBytes)).toBe(true);
    expect(readFileSync(recent).equals(recentBytes)).toBe(true);
    expect(statSync(live).mtimeMs).toBe(liveMtime);
  });

  it("skips a file another process has open", async () => {
    const p = writeArchive(OLD_ID);
    const bytes = readFileSync(p);
    const report = await run({ isOpen: async (path) => path === p });
    expect(report.skipped).toContainEqual({ file: `_archive_${OLD_ID}.jsonl`, reason: "open" });
    expect(readFileSync(p).equals(bytes)).toBe(true);
  });

  it("ignores files that are not `_archive_<uuid>.jsonl`", async () => {
    const rotation = join(dir, "_archive_dm_shuai_2026-08.jsonl");
    writeFileSync(rotation, archiveLines()[1] + "\n");
    const t = new Date(NOW - 60 * DAY);
    utimesSync(rotation, t, t);
    const report = await run();
    expect(report.candidates).toBe(0);
    expect(readFileSync(rotation, "utf-8")).toBe(archiveLines()[1] + "\n");
    expect(archiveSessionId("_archive_dm_shuai_2026-08.jsonl")).toBeNull();
    expect(archiveSessionId(`_archive_${OLD_ID}.jsonl`)).toBe(OLD_ID);
  });

  it("keeps the original intact when it fails before the rename", async () => {
    const p = writeArchive(OLD_ID);
    const bytes = readFileSync(p);
    const report = await run({ beforeRename: () => { throw new Error("simulated crash"); } });
    expect(report.errors).toEqual([{ file: `_archive_${OLD_ID}.jsonl`, error: "simulated crash" }]);
    expect(report.files).toBe(0); // not counted as stripped…
    expect(readFileSync(p).equals(bytes)).toBe(true); // …the original is untouched
    expect(readdirSync(dir).filter((n) => n.startsWith(".strip-tmp-"))).toEqual([]);
    // And the next run does it.
    const again = await run();
    expect(again.errors).toEqual([]);
    expect(statSync(p).size).toBeLessThan(bytes.length);
  });

  it("does not swap in a copy when the original was appended to meanwhile", async () => {
    const p = writeArchive(OLD_ID);
    const extra = JSON.stringify({ type: "user", uuid: "late", message: { role: "user", content: "late append" } }) + "\n";
    const report = await run({ beforeRename: (_tmp, target) => { appendFileSync(target, extra); } });
    expect(report.errors).toHaveLength(1);
    expect(report.errors[0].error).toMatch(/changed while it was being stripped/);
    const text = readFileSync(p, "utf-8");
    expect(text.endsWith(extra)).toBe(true);
    expect(text).toContain(b64(40_000)); // still unstripped, nothing lost
    expect(readdirSync(dir).filter((n) => n.startsWith(".strip-tmp-"))).toEqual([]);
  });

  it("a second run changes nothing", async () => {
    const p = writeArchive(OLD_ID);
    await run();
    const bytes = readFileSync(p);
    const st = statSync(p);
    const second = await run();
    expect(second.files).toBe(0);
    expect(second.images).toBe(0);
    expect(second.skipped).toContainEqual({ file: `_archive_${OLD_ID}.jsonl`, reason: "known-clean" });
    // Without the state file it re-reads and still finds nothing.
    const third = await run({ statePath: undefined });
    expect(third.files).toBe(0);
    expect(readFileSync(p).equals(bytes)).toBe(true);
    expect(statSync(p).ino).toBe(st.ino);
    expect(statSync(p).mtimeMs).toBe(st.mtimeMs);
  });

  it.each([["null", null], ["a number", 5], ["a string", "clean"]])("strips a file whose known-clean entry is %s, and saves the state", async (_, entry) => {
    const p = writeArchive(OLD_ID);
    const name = `_archive_${OLD_ID}.jsonl`;
    mkdirSync(join(dir, "state"), { recursive: true });
    writeFileSync(join(dir, "state", "strip.json"), JSON.stringify({ version: 1, clean: { [name]: entry } }));
    const report = await run();
    expect(report.errors).toEqual([]);
    expect(report.files).toBe(1);
    expect(readFileSync(p, "utf-8")).not.toContain(b64(40_000));
    const saved = JSON.parse(readFileSync(join(dir, "state", "strip.json"), "utf-8")) as { clean: Record<string, unknown> };
    expect(saved.clean[name]).toEqual({ size: statSync(p).size, mtimeMs: statSync(p).mtimeMs });
  });

  it("dry run reports the same savings and writes nothing", async () => {
    const p = writeArchive(OLD_ID);
    writeArchive(OLD_ID_2);
    const bytes = readFileSync(p);
    const dry = await run({ dryRun: true });
    expect(dry.dryRun).toBe(true);
    expect(dry.files).toBe(2);
    expect(readFileSync(p).equals(bytes)).toBe(true);
    expect(existsSync(join(dir, "state"))).toBe(false);
    expect(readdirSync(dir).filter((n) => n.startsWith(".strip-tmp-"))).toEqual([]);
    const real = await run();
    expect(real.savedBytes).toBe(dry.savedBytes);
    expect(real.images).toBe(dry.images);
  });

  it("removes a tmp file a killed run left behind, once it is stale", async () => {
    const stale = join(dir, ".strip-tmp-1-dead-_archive_x.jsonl");
    const fresh = join(dir, ".strip-tmp-2-live-_archive_y.jsonl");
    writeFileSync(stale, "x");
    writeFileSync(fresh, "y");
    const old = new Date(NOW - 2 * DAY);
    utimesSync(stale, old, old);
    utimesSync(fresh, new Date(NOW), new Date(NOW));
    await run();
    expect(existsSync(stale)).toBe(false);
    expect(existsSync(fresh)).toBe(true);
  });

  it("reports nothing for a sessions folder not there, and fails for one that cannot be listed", async () => {
    const report = await run({ sessionsDir: join(dir, "none") });
    expect(report).toEqual({ dryRun: false, candidates: 0, files: 0, images: 0, bytesBefore: 0, bytesAfter: 0, savedBytes: 0, notCanonicalLines: 0, skipped: [], errors: [] });
    writeFileSync(join(dir, "a-file"), "");
    await expect(run({ sessionsDir: join(dir, "a-file") })).rejects.toMatchObject({ code: "ENOTDIR" });
  });

  it("passes over an archive name that names nothing or a folder, and stops (saving no state) once aborted", async () => {
    symlinkSync(join(dir, "nowhere"), archivePath(OLD_ID_2));
    mkdirSync(archivePath(RECENT_ID));
    const p = writeArchive(OLD_ID);
    const bytes = readFileSync(p);
    const stopped = new AbortController();
    stopped.abort();
    const report = await run({ signal: stopped.signal });
    expect([report.candidates, report.skipped, report.errors]).toEqual([0, [], []]);
    expect(readFileSync(p).equals(bytes)).toBe(true);
    expect(existsSync(join(dir, "state"))).toBe(false);
    const ran = await run();
    expect([ran.candidates, ran.files, ran.skipped, ran.errors]).toEqual([1, 1, [], []]);
  });

  it("a state file that cannot be saved is logged, and the run's report stands", async () => {
    writeArchive(OLD_ID);
    writeFileSync(join(dir, "state"), "a file where the state folder goes");
    const warn = vi.spyOn(log, "warn").mockImplementation(() => {});
    try {
      const report = await run();
      expect([report.files, report.errors]).toEqual([1, []]);
      expect(warn.mock.calls.map((c) => c[1])).toEqual(["Could not save the archive image-strip state"]);
    } finally { warn.mockRestore(); }
  });

  it("keeps the file's permissions", async () => {
    const p = writeArchive(OLD_ID);
    execFileSync("chmod", ["600", p]);
    await run();
    expect(statSync(p).mode & 0o777).toBe(0o600);
  });
});

describe("the archive lock", () => {
  it("is held across the final check and the rename", async () => {
    const p = writeArchive(OLD_ID);
    let held = false;
    const res = await stripArchiveFile(p, { underLock: () => { held = isFileLockHeldSync(archiveLockPath(p)); } });
    expect(res.replaced).toBe(true);
    expect(held).toBe(true);
    expect(existsSync(archiveLockPath(p))).toBe(false);
  });

  it("a held lock (an append in progress elsewhere) stops the swap; the original stays", async () => {
    const p = writeArchive(OLD_ID);
    const bytes = readFileSync(p);
    holdFileLockAsLiveOwner(archiveLockPath(p));
    try {
      await expect(stripArchiveFile(p, { lockOptions: { timeoutMs: 50 } })).rejects.toBeInstanceOf(FileLockTimeoutError);
    } finally {
      rmSync(archiveLockPath(p), { recursive: true, force: true });
    }
    expect(readFileSync(p).equals(bytes)).toBe(true);
    expect(readdirSync(dir).filter((n) => n.startsWith(".strip-tmp-"))).toEqual([]);
  });

  it("prune's archive append waits for the same lock", () => {
    const sdkDir = join(dir, "sdk");
    mkdirSync(sdkDir, { recursive: true });
    const id = "eeeeeeee-1111-2222-3333-444444444444";
    const use = { type: "assistant", uuid: "a1", parentUuid: null, timestamp: "2026-06-09T00:00:00.000Z",
      message: { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Read", input: {} }] } };
    const result = { type: "user", uuid: "a2", parentUuid: "a1", timestamp: "2026-06-09T00:00:01.000Z",
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "x".repeat(1000) }] } };
    writeFileSync(getSdkSessionPath(id, sdkDir), [use, result].map((e) => JSON.stringify(e)).join("\n") + "\n");
    const archive = archivePath(id);
    holdFileLockAsLiveOwner(archiveLockPath(archive));
    try {
      const res = pruneTools({ sdkSessionId: id, sdkSessionsDir: sdkDir, minSize: 500, archivePath: archive });
      expect(res.success).toBe(false);
      expect(res.error).toMatch(/Could not archive/);
    } finally {
      rmSync(archiveLockPath(archive), { recursive: true, force: true });
    }
    expect(existsSync(archive)).toBe(false);
  }, 20_000);
});

describe("lines that are not canonical JSON", () => {
  it("are left byte for byte, and counted", async () => {
    const odd = "{\"type\": \"user\", \"n\": 12345678901234567890, \"message\": {\"content\": [{\"type\":\"image\",\"source\":{\"type\":\"base64\",\"media_type\":\"image/png\",\"data\":\"" + b64(2000) + "\"}}]}}";
    expect(stripImagesInLine(odd)).toMatchObject({ line: odd, images: 0, notCanonical: true });
    const p = writeArchive(OLD_ID, { lines: [odd, archiveLines()[1]] });
    const report = await run();
    expect(report.notCanonicalLines).toBe(1);
    expect(report.images).toBe(1);
    expect(readFileSync(p, "utf-8").split("\n")[0]).toBe(odd);
  });
});

describe("a line with invalid UTF-8", () => {
  it("is left byte for byte, and counted", async () => {
    const good = archiveLines()[1];
    // A raw 0xff inside the caption text of an image-bearing line.
    const i = good.indexOf("what is it");
    const bad = Buffer.concat([Buffer.from(good.slice(0, i)), Buffer.from([0xff]), Buffer.from(good.slice(i))]);
    const p = archivePath(OLD_ID);
    writeFileSync(p, Buffer.concat([bad, Buffer.from("\n" + good + "\n")]));
    const t = new Date(NOW - 30 * DAY);
    utimesSync(p, t, t);
    const report = await run();
    expect(report.images).toBe(1);
    expect(report.notCanonicalLines).toBe(1);
    const after = readFileSync(p);
    expect(after.subarray(0, bad.length).equals(bad)).toBe(true);
  });
});

describe("a session the daemon holds live but the registry does not link", () => {
  it("is skipped from the start", async () => {
    const p = writeArchive(OLD_ID);
    const bytes = readFileSync(p);
    const report = await run({ protectedSessionIds: new Set(), isLive: (id) => id === OLD_ID });
    expect(report.skipped).toContainEqual({ file: `_archive_${OLD_ID}.jsonl`, reason: "protected" });
    expect(readFileSync(p).equals(bytes)).toBe(true);
  });

  it("going live mid-run stops the swap", async () => {
    const p = writeArchive(OLD_ID);
    const bytes = readFileSync(p);
    let live = false;
    const report = await run({ protectedSessionIds: new Set(), isLive: () => live, beforeRename: () => { live = true; } });
    expect(report.errors[0]?.error).toMatch(/became protected/);
    expect(readFileSync(p).equals(bytes)).toBe(true);
  });
});

describe("a session linked while the run is under way", () => {
  it("is not swapped", async () => {
    const p = writeArchive(OLD_ID);
    const bytes = readFileSync(p);
    let linked = false;
    const report = await runArchiveImageStrip({
      registryReadable: () => true,
      listAllSessions: () => linked ? [{ sdkSessionId: OLD_ID, unlinkedAt: null, expiresAt: null }] : [],
    }, {
      sessionsDir: dir, olderThanDays: 14, now: NOW, isOpen: async () => false,
      beforeRename: () => { linked = true; },
    });
    expect(report.errors).toHaveLength(1);
    expect(report.errors[0].error).toMatch(/became protected/);
    expect(readFileSync(p).equals(bytes)).toBe(true);
  });
});

describe("stripArchiveFile", () => {
  it("streams lines bigger than the read chunk", async () => {
    const big = JSON.stringify({ type: "user", message: { role: "user", content: [
      { type: "text", text: "big one" },
      { type: "image", source: { type: "base64", media_type: "image/png", data: b64(3 * 1024 * 1024) } },
    ] } });
    const p = writeArchive(OLD_ID, { lines: ["{\"a\":1}", big, "{\"b\":\"base64\"}"] });
    const res = await stripArchiveFile(p);
    expect(res.replaced).toBe(true);
    expect(res.images).toBe(1);
    const lines = readFileSync(p, "utf-8").split("\n");
    expect(lines).toHaveLength(4);
    expect(lines[0]).toBe("{\"a\":1}");
    expect(JSON.parse(lines[1]).message.content[0].text).toBe("big one");
    expect(lines[2]).toBe("{\"b\":\"base64\"}");
  });

  it("leaves an empty file alone", async () => {
    const p = archivePath(OLD_ID);
    writeFileSync(p, "");
    expect(await stripArchiveFile(p)).toEqual({ images: 0, bytesBefore: 0, bytesAfter: 0, notCanonicalLines: 0, replaced: false });
  });
});

describe("which archives are protected", () => {
  const entry = (id: string, unlinkedAt: number | null, expiresAt: number | null): RegistryEntryLike =>
    ({ sdkSessionId: id, unlinkedAt, expiresAt });

  it("linked sessions and unlinked ones not yet expired", () => {
    const ids = protectedSessionIds([
      entry("linked", null, null),
      entry("unlinked-pending", NOW - DAY, NOW + DAY),
      entry("unlinked-expired", NOW - 40 * DAY, NOW - DAY),
      entry("", null, null),
    ], NOW);
    expect([...ids].sort()).toEqual(["linked", "unlinked-pending"]);
  });

  it("reads the real registry: a linked task sub-session is never stripped", async () => {
    mkdirSync(join(dir, "sdk-sessions"), { recursive: true });
    const store = makeSessionStore(dir);
    store.setSdkSessionId("task:s1", LIVE_ID);
    const live = writeArchive(LIVE_ID, { ageDays: 90 });
    const old = writeArchive(OLD_ID, { ageDays: 90 });
    const liveBytes = readFileSync(live);
    // As the CLI opens it: read-only, so constructing it cleans nothing up.
    const readOnly = new SessionStore(dir, 0, join(dir, "sdk-sessions"), { readOnly: true, dbPath: join(dir, "tomo.db") });
    expect(store.listAllSessions()).toHaveLength(1);
    const report = await runArchiveImageStrip(readOnly, {
      sessionsDir: dir, olderThanDays: 14, now: NOW, isOpen: async () => false,
    });
    expect(report.files).toBe(1);
    expect(readFileSync(live).equals(liveBytes)).toBe(true);
    expect(statSync(old).size).toBeLessThan(liveBytes.length);
  });

  it("refuses to run while a legacy registry is waiting to be migrated", async () => {
    const p = writeArchive(OLD_ID);
    const bytes = readFileSync(p);
    writeFileSync(join(dir, "_sdk_sessions.json"), JSON.stringify({ "dm:x": OLD_ID }));
    await expect(runArchiveImageStrip(
      { registryReadable: () => true, listAllSessions: () => [] },
      { sessionsDir: dir, olderThanDays: 14, now: NOW, isOpen: async () => false },
    )).rejects.toThrow(/not been migrated/);
    expect(readFileSync(p).equals(bytes)).toBe(true);
  });

  it("refuses to run when the registry cannot be read", async () => {
    const p = writeArchive(OLD_ID);
    const bytes = readFileSync(p);
    await expect(runArchiveImageStrip(
      { registryReadable: () => false, listAllSessions: () => [] },
      { sessionsDir: dir, olderThanDays: 14, now: NOW, isOpen: async () => false },
    )).rejects.toBeInstanceOf(RegistryUnreadableError);
    expect(readFileSync(p).equals(bytes)).toBe(true);
  });
});

describe("isOpenByAnyProcess", () => {
  const hasLsof = (() => {
    try { execFileSync("lsof", ["-v"], { stdio: "ignore" }); return true; } catch (err) {
      return (err as NodeJS.ErrnoException).code !== "ENOENT";
    }
  })();
  it.runIf(hasLsof)("sees a file this process holds open, and not one it does not", async () => {
    const p = join(dir, "held.jsonl");
    writeFileSync(p, "x\n");
    expect(await isOpenByAnyProcess(p)).toBe(false);
    const fd = openSync(p, "r");
    try {
      expect(await isOpenByAnyProcess(p)).toBe(true);
    } finally {
      closeSync(fd);
    }
  });
});

describe("the daemon's daily sweep", () => {
  afterEach(() => { vi.useRealTimers(); });

  it("runs after its first delay and strips old archives", async () => {
    const p = writeArchive(OLD_ID, { ageDays: 400 });
    const size = statSync(p).size;
    const results: unknown[] = [];
    const sweep = startArchiveImageStripSweep({
      registry: { registryReadable: () => true, listAllSessions: () => [] },
      sessionsDir: dir,
      statePath: join(dir, "state.json"),
      olderThanDays: 14,
      firstDelayMs: 1,
      onRun: (r) => results.push(r),
    });
    try {
      await vi.waitFor(() => expect(results).toHaveLength(1), { timeout: 10_000 });
      expect(results[0]).toMatchObject({ files: 1, errors: [] });
      expect(statSync(p).size).toBeLessThan(size);
    } finally {
      sweep?.stop();
    }
  });

  it("defers a run while deferReason says so, and runs on the retry once it clears", async () => {
    const p = writeArchive(OLD_ID, { ageDays: 400 });
    const size = statSync(p).size;
    const results: unknown[] = [];
    let reason: string | null = "disk space critically low";
    let asked = 0;
    const sweep = startArchiveImageStripSweep({
      registry: { registryReadable: () => true, listAllSessions: () => [] },
      sessionsDir: dir,
      statePath: join(dir, "state.json"),
      olderThanDays: 14,
      firstDelayMs: 1,
      deferRetryMs: 20,
      deferReason: () => { asked++; return reason; },
      onRun: (r) => results.push(r),
    });
    try {
      await vi.waitFor(() => expect(asked).toBeGreaterThanOrEqual(1));
      // Deferred: nothing ran, the file is untouched.
      expect(results).toHaveLength(0);
      expect(statSync(p).size).toBe(size);
      reason = null;
      await vi.waitFor(() => expect(results).toHaveLength(1), { timeout: 10_000 });
      expect(statSync(p).size).toBeLessThan(size);
    } finally {
      sweep?.stop();
    }
  });

  it("schedules nothing when turned off (0 days)", () => {
    expect(startArchiveImageStripSweep({
      registry: { registryReadable: () => true, listAllSessions: () => [] },
      sessionsDir: dir, statePath: join(dir, "s.json"), olderThanDays: 0,
    })).toBeUndefined();
  });
});
