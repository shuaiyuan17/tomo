import { afterEach, describe, expect, it, vi } from "vitest";

// Pass-through, so a test can see the reader asks for a bounded read.
vi.mock("../src/fs-utils.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/fs-utils.js")>();
  return { ...actual, readFileBoundedSync: vi.fn(actual.readFileBoundedSync) };
});
import { readFileBoundedSync } from "../src/fs-utils.js";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MCP_STATUS_MAX_SERVERS, mcpConnectionStatusPath, readMcpConnectionStatus, writeMcpConnectionStatus } from "../src/mcp/connection-status-file.js";

let home = "";
afterEach(() => { if (home) rmSync(home, { recursive: true, force: true }); });

describe("mcp-status.json", () => {
  it("round-trips names, states and times only, under data/, private to the owner", () => {
    home = mkdtempSync(join(tmpdir(), "tomo-mcp-status-"));
    const path = mcpConnectionStatusPath(home);
    expect(path).toBe(join(home, "data", "mcp-status.json"));
    const servers = { docs: { state: "failed" as const, since: 5, live: true, error: "Bearer sk-secret" } } as never;
    expect(writeMcpConnectionStatus(path, { pid: 42, updatedAt: 9, servers })).toBe(true);
    expect(readFileSync(path, "utf8")).not.toContain("sk-secret");
    expect(readMcpConnectionStatus(path)).toEqual({ pid: 42, updatedAt: 9, servers: { docs: { state: "failed", since: 5, live: true } } });
    writeMcpConnectionStatus(path, { pid: 42, updatedAt: 9, servers: { docs: { state: "connected", since: 5, live: false, until: 8 }, odd: { state: "connected", since: 5, live: true, until: 8 } } });
    expect(readMcpConnectionStatus(path)?.servers).toEqual({ docs: { state: "connected", since: 5, live: false, until: 8 }, odd: { state: "connected", since: 5, live: true } });
    expect(readFileSync(path, "utf8")).not.toContain("sk-secret");
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  it("never throws on a write that cannot happen", () => {
    home = mkdtempSync(join(tmpdir(), "tomo-mcp-status-"));
    writeFileSync(join(home, "data"), "a file where the folder should be");
    expect(writeMcpConnectionStatus(mcpConnectionStatusPath(home), { pid: 1, updatedAt: 1, servers: {} })).toBe(false);
  });

  it("is bounded, and reads anything malformed as no record or skips the bad rows", () => {
    home = mkdtempSync(join(tmpdir(), "tomo-mcp-status-"));
    const path = mcpConnectionStatusPath(home);
    const many = Object.fromEntries(Array.from({ length: MCP_STATUS_MAX_SERVERS + 10 }, (_, i) => [`s${i}`, { state: "connected" as const, since: i, live: true }]));
    writeMcpConnectionStatus(path, { pid: 1, updatedAt: 1, servers: many });
    expect(Object.keys(readMcpConnectionStatus(path)?.servers ?? {})).toHaveLength(MCP_STATUS_MAX_SERVERS);

    expect(readMcpConnectionStatus(join(home, "missing.json"))).toBeNull();
    mkdirSync(join(home, "data"), { recursive: true });
    for (const bad of ["not json", "null", "[]", JSON.stringify({ pid: "1", updatedAt: 1, servers: {} }), JSON.stringify({ pid: 1, updatedAt: 1, servers: [] })]) {
      writeFileSync(path, bad);
      expect(readMcpConnectionStatus(path)).toBeNull();
    }
    writeFileSync(path, JSON.stringify({ pid: 1, updatedAt: 1, servers: { "a b": { state: "connected", since: 1 }, odd: { state: "weird", since: 1 }, nosince: { state: "failed" }, __proto__: { state: "failed", since: 1 }, ok: { state: "needs-auth", since: 2 } } }));
    const read = readMcpConnectionStatus(path);
    expect(read?.servers).toEqual({ ok: { state: "needs-auth", since: 2, live: false } });
    writeFileSync(path, `{"pid":1,"updatedAt":1,"servers":{"__proto__":{"state":"failed","since":1}}}`);
    const proto = readMcpConnectionStatus(path);
    expect(Object.getPrototypeOf(proto?.servers)).toBe(Object.prototype);
    expect(Object.hasOwn(proto?.servers ?? {}, "__proto__")).toBe(true);
    writeFileSync(path, JSON.stringify({ pid: 1, updatedAt: 1, servers: {}, pad: "x".repeat(70 * 1024) }));
    vi.mocked(readFileBoundedSync).mockClear();
    expect(readMcpConnectionStatus(path)).toBeNull();
    expect(readFileBoundedSync).toHaveBeenCalledWith(path, 64 * 1024);
  });
});

describe("readFileBoundedSync", () => {
  it("reads no more than asked, even of a file too large to read whole", async () => {
    const { readFileBoundedSync } = await import("../src/fs-utils.js");
    const { truncateSync } = await import("node:fs");
    home = mkdtempSync(join(tmpdir(), "tomo-bounded-"));
    const path = join(home, "big");
    writeFileSync(path, "abcdef");
    expect(readFileBoundedSync(path, 6)).toEqual({ text: "abcdef", truncated: false });
    expect(readFileBoundedSync(path, 4)).toEqual({ text: "abcd", truncated: true });
    // Sparse, past readFileSync's limit: a whole-file read would throw.
    truncateSync(path, 3 * 1024 ** 3);
    expect(readFileBoundedSync(path, 4)).toEqual({ text: "abcd", truncated: true });
    expect(() => readFileBoundedSync(home, 4)).toThrow(expect.objectContaining({ code: "ENOTREG" }));
    expect(() => readFileBoundedSync(join(home, "missing"), 4)).toThrow(expect.objectContaining({ code: "ENOENT" }));
  });
});
