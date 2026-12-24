import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, symlinkSync, statSync, truncateSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { SessionStore } from "../src/sessions/store.js";
import { transcriptFileStem } from "../src/sessions/transcript-names.js";
import { readHistoryPage } from "../src/sessions/history-reader.js";
import { WebData } from "../src/web/data.js";
import { webSessionId } from "../src/web/owner.js";

let root: string;
let dirs: { sessionsDir: string; sdkSessionsDir: string };
let store: SessionStore;
const key = "dm:owner";
const timestamp = Date.UTC(2026, 8, 1);
const owner = { name: "owner", telegram: ["test-owner"], imessage: [] as string[] };
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "tomo-web-history-"));
  dirs = { sessionsDir: join(root, "sessions"), sdkSessionsDir: join(root, "sdk") };
  store = new SessionStore(dirs.sessionsDir, 20, dirs.sdkSessionsDir);
  store.setSdkSessionId(key, "test-sdk-session");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));
function state() {
  return Object.fromEntries(readdirSync(dirs.sessionsDir).map((name) => [name, {
    bytes: readFileSync(join(dirs.sessionsDir, name), "utf8"), mtime: statSync(join(dirs.sessionsDir, name)).mtimeMs,
  }]));
}
function row(content: string, time = timestamp, seq = 1) {
  return JSON.stringify({ role: "user", channel: "telegram", content, timestamp: time, seq }) + "\n";
}

describe("store-owned web history reads", () => {
  it("paginates archives and sidecars with overlapping seqs, preserving tied record order without writes", async () => {
    const stem = transcriptFileStem(key);
    writeFileSync(join(dirs.sessionsDir, `${stem}.jsonl`), Array.from({ length: 120 }, (_, i) => row(`active ${i}`, timestamp + i, i + 1)).join(""));
    writeFileSync(join(dirs.sessionsDir, `${stem}.legacy-20260901-000000.jsonl`), row("sidecar", timestamp + 50, 1));
    writeFileSync(join(dirs.sessionsDir, `_archive_${stem}_2026-08.legacy-20260901-000000.jsonl`), row("archive sidecar", timestamp - 1, 1));
    const before = state();
    const newest = await readHistoryPage(dirs, key);
    expect(newest.messages).toHaveLength(100);
    expect(newest.messages.at(-1)?.content).toBe("active 119");
    expect(newest.messages.filter((m) => m.timestamp === timestamp + 50).map((m) => m.content)).toEqual(["sidecar", "active 50"]);
    const older = await readHistoryPage(dirs, key, newest.nextCursor!);
    expect(older.messages).toHaveLength(22); expect(older.messages[0].content).toBe("archive sidecar");
    expect(older.nextCursor).toBeNull();
    // The message before the page, without its words; nothing is before the first page of all.
    const last = older.messages.at(-1)!;
    expect(newest.previous).toEqual({ id: last.id, role: "user", at: last.timestamp });
    expect(older).not.toHaveProperty("previous");
    expect(new Set([...older.messages, ...newest.messages].map((m) => m.id)).size).toBe(122);
    expect(state()).toEqual(before);
  });
  it("reads the latest page however large the archives behind it have grown", async () => {
    const stem = transcriptFileStem(key);
    const now = Date.now();
    writeFileSync(join(dirs.sessionsDir, `${stem}.jsonl`), Array.from({ length: 120 }, (_, i) => row(`active ${i}`, now - 120_000 + i * 1000, i + 1)).join(""));
    // Months of archives, past the 64 MiB a single read may scan (sparse: no real disk use).
    const archive = join(dirs.sessionsDir, `_archive_${stem}_2026-08.jsonl`);
    writeFileSync(archive, row("archived", now - 40 * 86_400_000, 1));
    truncateSync(archive, 65 * 1024 * 1024);
    const old = new Date(now - 30 * 86_400_000);
    utimesSync(archive, old, old);
    expect(SessionStore.readHistoryFiles(dirs.sessionsDir, dirs.sdkSessionsDir, key)).toContain(archive);

    const newest = await readHistoryPage(dirs, key);
    expect(newest.messages.map((m) => m.content)).toEqual(Array.from({ length: 100 }, (_, i) => `active ${i + 20}`));
    expect(newest.nextCursor).not.toBeNull();
    const data = new WebData({ ...dirs, owner });
    expect((await data.history(webSessionId(key))).messages).toHaveLength(100);
    // A page that has to reach into them is still held to the bound.
    await expect(readHistoryPage(dirs, key, newest.nextCursor!)).rejects.toMatchObject({ code: "history_too_large" });
  });
  it("still reads an older file when it may hold something newer than the page", async () => {
    const stem = transcriptFileStem(key);
    const now = Date.now();
    writeFileSync(join(dirs.sessionsDir, `${stem}.jsonl`), Array.from({ length: 120 }, (_, i) => row(`active ${i}`, now - 3_600_000 + i * 1000, i + 1)).join(""));
    // An archive whose last write is within the margin of the page: its record is the newest of all.
    const archive = join(dirs.sessionsDir, `_archive_${stem}_2026-08.jsonl`);
    writeFileSync(archive, row("late arrival", now, 1));
    const recent = new Date(now - 30 * 60_000);
    utimesSync(archive, recent, recent);
    const newest = await readHistoryPage(dirs, key);
    expect(newest.messages.at(-1)?.content).toBe("late arrival");
  });
  it("pages without gaps or repeats between a read that skipped an old archive and one that read it", async () => {
    const stem = transcriptFileStem(key);
    const now = Date.now();
    // The oldest file in the read set, last written a month ago.
    const archive = join(dirs.sessionsDir, `_archive_${stem}_2026-07.jsonl`);
    writeFileSync(archive, Array.from({ length: 10 }, (_, i) => row(`archived ${i}`, now - 40 * 86_400_000 + i, i + 1)).join(""));
    const old = new Date(now - 30 * 86_400_000);
    utimesSync(archive, old, old);
    // Equal timestamps in the newer files: only the order tie-break separates them.
    writeFileSync(join(dirs.sessionsDir, `${stem}.legacy-20260901-000000.jsonl`), Array.from({ length: 100 }, (_, i) => row(`sidecar ${i}`, now, i + 1)).join(""));
    writeFileSync(join(dirs.sessionsDir, `${stem}.jsonl`), Array.from({ length: 50 }, (_, i) => row(`active ${i}`, now, i + 1)).join(""));
    const newest = await readHistoryPage(dirs, key); // full without the archive: it is skipped
    const older = await readHistoryPage(dirs, key, newest.nextCursor!); // not full: the archive is read
    const seen = [...older.messages, ...newest.messages].map((m) => m.content);
    expect(seen).toHaveLength(160);
    expect(new Set(seen).size).toBe(160);
    expect(seen.slice(0, 10)).toEqual(Array.from({ length: 10 }, (_, i) => `archived ${i}`));
    expect(older.nextCursor).toBeNull();
  });
  it("a cursor from before the order change reads as a changed history, not a wrong page", async () => {
    writeFileSync(join(dirs.sessionsDir, `${transcriptFileStem(key)}.jsonl`), Array.from({ length: 120 }, (_, i) => row(`active ${i}`, timestamp, i + 1)).join(""));
    const { revision } = await readHistoryPage(dirs, key);
    const legacy = Buffer.from(JSON.stringify({ time: timestamp, order: 30, revision })).toString("base64url");
    await expect(readHistoryPage(dirs, key, legacy)).rejects.toMatchObject({ code: "history_changed" });
  });
  it("reads full messages beyond watch clipping and fresh context metadata", async () => {
    const content = "detail ".repeat(1000);
    store.append(key, { role: "assistant", content, timestamp, channel: "web" });
    const data = new WebData({ ...dirs, owner });
    expect((await data.history(webSessionId(key))).messages[0].content).toBe(content);
    store.updateStats(key, { costUsd: 0, inputTokens: 1, outputTokens: 2, cacheReadTokens: 0, cacheCreationTokens: 0, contextUsed: 12, contextMax: 100, contextEstimated: true });
    expect(data.catalog().sessions[0].stats).toEqual({ contextUsed: 12, contextMax: 100, contextEstimated: true });
    store.updateStats(key, { costUsd: 0, inputTokens: 1, outputTokens: 2, cacheReadTokens: 0, cacheCreationTokens: 0, contextUsed: 20, contextMax: 100 });
    expect(data.catalog().sessions[0].stats).toEqual({ contextUsed: 20, contextMax: 100, contextEstimated: false });
  });
  it("names the owner's conversation after the owner: displayName, else name", () => {
    store.append(key, { role: "user", content: "hi", timestamp, channel: "web" });
    expect(new WebData({ ...dirs, owner }).catalog().sessions[0].title).toBe("owner");
    expect(new WebData({ ...dirs, owner: { ...owner, displayName: "Alex" } }).catalog().sessions[0].title).toBe("Alex");
  });
  it("fails closed for unreadable registries, unknown sessions, invalid cursors and symlinks", async () => {
    const data = new WebData({ ...dirs, owner });
    await expect(data.history(webSessionId("dm:peer"))).rejects.toMatchObject({ status: 404 });
    await expect(readHistoryPage(dirs, key, "not-a-cursor")).rejects.toThrow();
    writeFileSync(join(root, "outside.jsonl"), row("outside"));
    symlinkSync(join(root, "outside.jsonl"), join(dirs.sessionsDir, `${transcriptFileStem(key)}.jsonl`));
    await expect(readHistoryPage(dirs, key)).rejects.toThrow();
    writeFileSync(join(dirs.sessionsDir, "_sessions.json"), "broken");
    expect(() => data.catalog()).toThrow();
    await expect(data.history(webSessionId(key))).rejects.toThrow();
  });
  it("skips lines that are not messages, keeps only the fields a record may carry, and refuses a malformed cursor or page", async () => {
    const stem = transcriptFileStem(key);
    const lines = [
      "not json", "null", "42", JSON.stringify("a string"),
      JSON.stringify({ role: "system", content: "x", timestamp, channel: "web" }),
      JSON.stringify({ role: "user", content: 1, timestamp, channel: "web" }),
      JSON.stringify({ role: "user", content: "x", timestamp: "now", channel: "web" }),
      JSON.stringify({ role: "user", content: "x", timestamp, channel: 3 }),
      JSON.stringify({ role: "user", content: "kept", timestamp, channel: "web", requestId: "r1", turnId: "t1", mediaRef: "m".repeat(64), seq: 9, extra: "dropped" }),
      JSON.stringify({ role: "tool_summary", content: "tool", timestamp: timestamp + 1, channel: "web", requestId: "", mediaRef: "m".repeat(65) }),
      JSON.stringify({ role: "assistant", content: "said", timestamp: timestamp + 2, channel: "web", said: [{ start: 0, at: timestamp + 1 }, { start: 2, at: timestamp + 2 }] }),
      JSON.stringify({ role: "assistant", content: "plain", timestamp: timestamp + 3, channel: "web", mediaRef: 7 }),
    ];
    writeFileSync(join(dirs.sessionsDir, `${stem}.jsonl`), lines.join("\n") + "\n");
    const page = await readHistoryPage(dirs, key);
    expect(page.messages.map(({ id: _id, ...rest }) => rest)).toMatchSnapshot();
    expect(page.nextCursor).toBeNull();

    // An empty file adds nothing; a cursor that is too long or not base64url is refused before it is read.
    writeFileSync(join(dirs.sessionsDir, `${stem}.legacy-20260901-000000.jsonl`), "");
    expect((await readHistoryPage(dirs, key)).messages).toHaveLength(4);
    for (const cursor of ["a".repeat(513), "has space", "plus+slash/"]) {
      await expect(readHistoryPage(dirs, key, cursor)).rejects.toMatchObject({ code: "invalid_cursor" });
    }
    // Once a page and one more are held, an older line is not a candidate; an equally old one later in the file is newer by order.
    writeFileSync(join(dirs.sessionsDir, `${stem}.jsonl`), [...Array.from({ length: 101 }, (_, i) => row(`held ${i}`, timestamp + 10 + i, i + 1)),
      row("older", timestamp, 102), row("tied", timestamp + 10, 103)].join(""));
    const held = await readHistoryPage(dirs, key);
    expect(held.messages.map((m) => m.content)).toEqual(Array.from({ length: 100 }, (_, i) => `held ${i + 1}`));
    expect((await readHistoryPage(dirs, key, held.nextCursor!)).messages.map((m) => m.content)).toEqual(["older", "held 0", "tied"]);
    // A page over 2 MiB is refused.
    writeFileSync(join(dirs.sessionsDir, `${stem}.jsonl`), Array.from({ length: 3 }, (_, i) => row("x".repeat(800_000), timestamp + i, i + 1)).join(""));
    await expect(readHistoryPage(dirs, key)).rejects.toMatchObject({ code: "history_too_large" });
  });
  it("does not create or migrate files during a read-only catalog/history request", async () => {
    const empty = { sessionsDir: join(root, "new"), sdkSessionsDir: dirs.sdkSessionsDir };
    expect(new WebData({ ...empty, owner }).catalog().ownerId).toBe(webSessionId(key));
    expect(readdirSync(root)).not.toContain("new");
    const before = state();
    SessionStore.readSnapshot(dirs.sessionsDir, dirs.sdkSessionsDir);
    await readHistoryPage(dirs, key);
    expect(state()).toEqual(before);
  });
  it("says why the owner's chat is unavailable: no owner, or several older conversations", () => {
    const empty = { sessionsDir: join(root, "none"), sdkSessionsDir: dirs.sdkSessionsDir };
    expect(new WebData({ ...empty, owner: undefined }).catalog().setupRequired).toBe("owner");
    expect(new WebData({ ...empty, owner }).catalog().setupRequired).toBe(false);
    const two = { sessionsDir: join(root, "two"), sdkSessionsDir: dirs.sdkSessionsDir };
    const store = new SessionStore(two.sessionsDir, 20, two.sdkSessionsDir);
    const both = { ...owner, imessage: ["owner@example.com"] };
    store.setSdkSessionId("telegram:test-owner", "test-sdk-a");
    store.setSdkSessionId("imessage:any;-;owner@example.com", "test-sdk-b");
    expect(new WebData({ ...two, owner: both }).catalog().setupRequired).toBe("ambiguous");
  });
  it("retains a stable owner selection across legacy-to-DM migration", async () => {
    const legacy = "telegram:test-owner";
    const other = { sessionsDir: join(root, "legacy"), sdkSessionsDir: dirs.sdkSessionsDir };
    const legacyStore = new SessionStore(other.sessionsDir, 20, other.sdkSessionsDir);
    legacyStore.setSdkSessionId(legacy, "test-legacy-sdk-session"); legacyStore.append(legacy, { role: "user", content: "Legacy text", timestamp, channel: "telegram" });
    const data = new WebData({ ...other, owner });
    expect(data.catalog().ownerId).toBe(webSessionId(key));
    expect((await data.history(webSessionId(key))).messages[0].content).toBe("Legacy text");
    legacyStore.migrateSessionKey(legacy, key);
    expect(data.catalog().ownerId).toBe(webSessionId(key));
    expect((await data.history(webSessionId(key))).messages[0].content).toBe("Legacy text");
  });
});
