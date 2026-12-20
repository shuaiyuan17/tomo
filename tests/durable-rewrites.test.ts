import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

// What reached the disk, in order: "sync <path>" for an fsync, "rename <path>" for a rename onto it.
const disk = vi.hoisted(() => ({
  opened: new Map<number, string>(),
  ops: [] as string[],
  /** Runs once a staged temp file is synced, just before its rename: where another writer can still publish. */
  onTempSynced: null as null | (() => void),
}));
vi.mock("node:fs", async (importOriginal) => {
  const orig = await importOriginal<typeof import("node:fs")>();
  const patched = {
    openSync: ((path: string, ...rest: unknown[]) => {
      const fd = (orig.openSync as (...a: unknown[]) => number)(path, ...rest);
      disk.opened.set(fd, String(path));
      return fd;
    }) as typeof orig.openSync,
    fsyncSync: ((fd: number) => {
      const path = disk.opened.get(fd);
      disk.ops.push(`sync ${path}`);
      orig.fsyncSync(fd);
      if (path?.endsWith(".tmp")) { const hook = disk.onTempSynced; disk.onTempSynced = null; hook?.(); }
    }) as typeof orig.fsyncSync,
    renameSync: ((from: string, to: string) => { disk.ops.push(`rename ${to}`); return orig.renameSync(from, to); }) as typeof orig.renameSync,
  };
  return { ...orig, ...patched, default: { ...orig, ...patched } };
});

import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { compactSession } from "../src/lcm/compact.js";
import { pruneTools } from "../src/lcm/prune-tools.js";
import { capStaleUsageInFile } from "../src/lcm/stale-usage.js";
import { getSdkSessionPath } from "../src/sessions/store.js";
import { McpOAuthManager } from "../src/mcp/oauth.js";
import { MemoryStore } from "../src/memory/store.js";
import { parsePersonFile, savePersonRecord } from "../src/people.js";
import { repairSdkSessionFile } from "../src/sessions/repair.js";
import { makeSessionStore, transcriptPath, writeTranscript } from "./helpers/session-store-fixtures.js";

const ROOT = mkdtempSync(join(tmpdir(), "tomo-durable-rewrites-"));
afterAll(() => rmSync(ROOT, { recursive: true, force: true }));

const sdkSessionId = "11111111-1111-4111-8111-111111111111";
let dir: string;
let session: string;
beforeEach(() => {
  dir = mkdtempSync(join(ROOT, "t-"));
  session = getSdkSessionPath(sdkSessionId, dir);
  mkdirSync(dirname(session), { recursive: true });
});

function seed(events: Array<Record<string, unknown>>): void {
  writeFileSync(session, events.map((e, i) => JSON.stringify({
    uuid: `u${i}`, parentUuid: i === 0 ? null : `u${i - 1}`, sessionId: sdkSessionId, timestamp: `2026-04-30T0${i}:00:00.000Z`, ...e,
  })).join("\n") + "\n");
  disk.ops.length = 0;
}
const user = (content: unknown) => ({ type: "user", message: { role: "user", content } });
const assistant = (content: unknown, usage?: unknown) => ({ type: "assistant", message: { role: "assistant", content, ...(usage ? { usage } : {}) } });

/** `path` was replaced by a file already on disk; `first`, when given, was on disk before that. */
function expectDurable(path: string, first?: string): void {
  const renamed = disk.ops.indexOf(`rename ${path}`);
  const synced = disk.ops.findIndex((op) => op.startsWith(`sync ${path}.`) && op.endsWith(".tmp"));
  expect(renamed).toBeGreaterThan(-1);
  expect(synced).toBeGreaterThan(-1);
  expect(synced).toBeLessThan(renamed);
  if (first) {
    expect(disk.ops).toContain(`sync ${first}`);
    expect(disk.ops.indexOf(`sync ${first}`)).toBeLessThan(renamed);
  }
}

describe("files that are rewritten in place are on disk before they replace the old one", () => {
  it("a compact: the archive first, then the session", () => {
    seed([user("a"), assistant([{ type: "text", text: "b" }]), user("c"), assistant([{ type: "text", text: "d" }]), user("e")]);
    const transcriptPath = join(dir, "archive.jsonl");
    const r = compactSession({ sdkSessionId, sdkSessionsDir: dir, fromIdx: 1, toIdx: 3, expectedFirstUuid: "u1", expectedLastUuid: "u3", summary: "middle", transcriptPath });
    expect(r).toMatchObject({ success: true });
    expectDurable(session, transcriptPath);
  });

  it("a compact run again after its archive was written: synced all the same", () => {
    const events = [user("a"), assistant([{ type: "text", text: "b" }]), user("c"), assistant([{ type: "text", text: "d" }]), user("e")];
    const transcriptPath = join(dir, "archive.jsonl");
    const run = () => compactSession({ sdkSessionId, sdkSessionsDir: dir, fromIdx: 1, toIdx: 3, expectedFirstUuid: "u1", expectedLastUuid: "u3", summary: "middle", transcriptPath });
    seed(events); run();
    seed(events);
    expect(run()).toMatchObject({ success: true });
    expectDurable(session, transcriptPath);
  });

  it("a prune: the snapshot first, then the session", () => {
    seed([assistant([{ type: "tool_use", id: "t1", name: "Read", input: {} }]), user([{ type: "tool_result", tool_use_id: "t1", content: "x".repeat(1000) }]), user("thanks")]);
    const archivePath = join(dir, "snapshots.jsonl");
    expect(pruneTools({ sdkSessionId, sdkSessionsDir: dir, minSize: 500, archivePath })).toMatchObject({ success: true });
    expectDurable(session, archivePath);
  });

  it("a usage cap after a forced compaction", () => {
    seed([user("a"), assistant([{ type: "text", text: "b" }], { input_tokens: 900_000, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 })]);
    expect(capStaleUsageInFile({ sdkSessionId, sdkSessionsDir: dir, overhead: 1_000 })).toEqual({ success: true, capped: 1 });
    expectDurable(session);
  });

  it("a session repair", () => {
    seed([assistant([{ type: "text", text: "" }, { type: "text", text: "pong" }])]);
    expect(repairSdkSessionFile(session).repaired).toBe(true);
    expectDurable(session);
  });

  it("a transcript rotation: the month archive and the replacement, then the rename, then the directory", () => {
    const key = "dm:example";
    const jan = Date.UTC(2020, 0, 15);
    writeTranscript(dir, key, [
      { role: "user", content: "jan", seq: 1, timestamp: jan, channel: "web" },
      { role: "user", content: "now", seq: 2, timestamp: Date.now(), channel: "web" },
    ]);
    disk.ops.length = 0;
    makeSessionStore(dir, { rotateBytes: 1 }).get(key);
    const active = transcriptPath(dir, key);
    const renamed = disk.ops.indexOf(`rename ${active}`);
    expect(renamed).toBeGreaterThan(-1);
    const archiveSynced = disk.ops.findIndex((op) => op.startsWith("sync ") && op.includes("_archive_") && op.endsWith("_2020-01.jsonl"));
    const tmpSynced = disk.ops.findIndex((op) => op.startsWith(`sync ${active}.rotate-tmp.`));
    expect(archiveSynced).toBeGreaterThan(-1);
    expect(tmpSynced).toBeGreaterThan(archiveSynced);
    expect(tmpSynced).toBeLessThan(renamed);
    expect(disk.ops.slice(renamed)).toContain(`sync ${dir}`);
  });

  it("a person record", () => {
    const path = join(dir, "example.md");
    savePersonRecord(parsePersonFile("---\nname: Example\n---\nnotes\n", path, false)!);
    expectDurable(path);
  });

  it("a memory file", () => {
    const store = new MemoryStore({ memoryDir: dir, historyDir: join(dir, "..", "history") });
    const write = (store as unknown as { write(r: unknown, access: unknown, cur: null, text: string): string });
    Object.assign(write, { placeOk: () => {}, unchanged: () => {} });
    write.write({ abs: join(dir, "topic.md") }, {}, null, "text\n");
    expectDurable(join(dir, "topic.md"));
  });

  it("the MCP token store", () => {
    const tokenStorePath = join(dir, "tokens.json");
    const manager = new McpOAuthManager({ workspaceDir: dir, tokenStorePath } as never);
    (manager as unknown as { writeToken(key: string, token: unknown): void }).writeToken("example", { accessToken: "t" });
    expectDurable(tokenStorePath);
  });
});

describe("a rewrite whose file another writer replaced meanwhile is not published over it", () => {
  const other = `${JSON.stringify({ uuid: "x", parentUuid: null, type: "user", message: { role: "user", content: "published elsewhere" } })}\n`;
  /** Another rewriter publishes `other` over the session file once the temp file is on disk. */
  function replaceBeforeRename(): void {
    disk.onTempSynced = () => {
      writeFileSync(`${session}.elsewhere`, other);
      renameSync(`${session}.elsewhere`, session);
    };
  }
  beforeEach(() => { disk.onTempSynced = null; });

  it("a compact", () => {
    seed([user("a"), assistant([{ type: "text", text: "b" }]), user("c"), assistant([{ type: "text", text: "d" }]), user("e")]);
    replaceBeforeRename();
    const r = compactSession({ sdkSessionId, sdkSessionsDir: dir, fromIdx: 1, toIdx: 3, expectedFirstUuid: "u1", expectedLastUuid: "u3", summary: "middle", transcriptPath: join(dir, "archive.jsonl") });
    expect(r).toMatchObject({ success: false, error: expect.stringMatching(/replaced/) });
    expect(readFileSync(session, "utf8")).toBe(other);
  });

  it("a prune", () => {
    seed([assistant([{ type: "tool_use", id: "t1", name: "Read", input: {} }]), user([{ type: "tool_result", tool_use_id: "t1", content: "x".repeat(1000) }]), user("thanks")]);
    replaceBeforeRename();
    expect(pruneTools({ sdkSessionId, sdkSessionsDir: dir, minSize: 500 })).toMatchObject({ success: false, error: expect.stringMatching(/replaced/) });
    expect(readFileSync(session, "utf8")).toBe(other);
  });

  it("a usage cap", () => {
    seed([user("a"), assistant([{ type: "text", text: "b" }], { input_tokens: 900_000, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 })]);
    replaceBeforeRename();
    expect(capStaleUsageInFile({ sdkSessionId, sdkSessionsDir: dir, overhead: 1_000 })).toMatchObject({ success: false, error: expect.stringMatching(/replaced/) });
    expect(readFileSync(session, "utf8")).toBe(other);
  });

  it("a session repair", () => {
    seed([assistant([{ type: "text", text: "" }, { type: "text", text: "pong" }])]);
    replaceBeforeRename();
    expect(repairSdkSessionFile(session)).toMatchObject({ repaired: false, error: expect.stringMatching(/replaced/) });
    expect(readFileSync(session, "utf8")).toBe(other);
  });
});
