import { afterEach, describe, expect, it } from "vitest";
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
    const servers = { docs: { state: "failed" as const, since: 5, error: "Bearer sk-secret" } } as never;
    expect(writeMcpConnectionStatus(path, { pid: 42, updatedAt: 9, servers })).toBe(true);
    expect(readMcpConnectionStatus(path)).toEqual({ pid: 42, updatedAt: 9, servers: { docs: { state: "failed", since: 5 } } });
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
    const many = Object.fromEntries(Array.from({ length: MCP_STATUS_MAX_SERVERS + 10 }, (_, i) => [`s${i}`, { state: "connected" as const, since: i }]));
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
    expect(Object.keys(read?.servers ?? {})).toEqual(["ok"]);
    writeFileSync(path, `{"pid":1,"updatedAt":1,"servers":{"__proto__":{"state":"failed","since":1}}}`);
    const proto = readMcpConnectionStatus(path);
    expect(Object.getPrototypeOf(proto?.servers)).toBe(Object.prototype);
    expect(Object.hasOwn(proto?.servers ?? {}, "__proto__")).toBe(true);
    writeFileSync(path, JSON.stringify({ pid: 1, updatedAt: 1, servers: {}, pad: "x".repeat(70 * 1024) }));
    expect(readMcpConnectionStatus(path)).toBeNull();
  });
});
