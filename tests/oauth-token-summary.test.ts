import { afterEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readOAuthTokenSummaries } from "../src/mcp/oauth-token-summary.js";
import { mcpOAuthTokenStorePath } from "../src/mcp/oauth.js";

let dir = "";
afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });

describe("readOAuthTokenSummaries", () => {
  it("says per key whether a token is there, when it expires and whether it renews, and nothing else", () => {
    dir = mkdtempSync(join(tmpdir(), "tomo-oauth-summary-"));
    const path = join(dir, "mcp-oauth.json");
    writeFileSync(path, JSON.stringify({ mcpOAuth: {
      a: { accessToken: "ACCESS-SECRET", refreshToken: "REFRESH-SECRET", clientSecret: "CLIENT-SECRET", tokenType: "Bearer", expiresAt: 5, updatedAt: 1 },
      b: { accessToken: "x", tokenType: "Bearer", clientRejectedAt: 3, updatedAt: 1 },
      empty: { accessToken: "", tokenType: "Bearer", updatedAt: 1 },
      junk: "nope",
    } }));
    const summary = readOAuthTokenSummaries(path);
    expect(summary).toEqual({ kind: "ok", tokens: {
      a: { expiresAt: 5, hasRefreshToken: true, clientRejected: false },
      b: { hasRefreshToken: false, clientRejected: true },
    } });
    expect(JSON.stringify(summary)).not.toMatch(/SECRET/);
  });

  it("reads a missing store as empty, and an unreadable or damaged one as unreadable without its content", () => {
    dir = mkdtempSync(join(tmpdir(), "tomo-oauth-summary-"));
    const path = join(dir, "mcp-oauth.json");
    expect(readOAuthTokenSummaries(path)).toEqual({ kind: "ok", tokens: {} });
    writeFileSync(path, "{ ACCESS-SECRET");
    expect(readOAuthTokenSummaries(path)).toEqual({ kind: "unreadable", detail: "not valid JSON" });
    writeFileSync(path, JSON.stringify({ mcpOAuth: [] }));
    expect(readOAuthTokenSummaries(path).kind).toBe("unreadable");
    writeFileSync(path, JSON.stringify({}));
    expect(readOAuthTokenSummaries(path)).toEqual({ kind: "ok", tokens: {} });
    if (process.getuid?.() !== 0) {
      chmodSync(path, 0o000);
      expect(readOAuthTokenSummaries(path)).toEqual({ kind: "unreadable", detail: "EACCES" });
    }
  });

  it("reads a bounded amount, and refuses what is not a regular file", () => {
    dir = mkdtempSync(join(tmpdir(), "tomo-oauth-summary-"));
    const path = join(dir, "mcp-oauth.json");
    // Sparse, past what readFileSync will read whole: only a bounded read says "too large".
    writeFileSync(path, "");
    truncateSync(path, 3 * 1024 ** 3);
    expect(readOAuthTokenSummaries(path)).toEqual({ kind: "unreadable", detail: "too large" });
    rmSync(path);
    execFileSync("mkfifo", [path]);
    expect(readOAuthTokenSummaries(path)).toEqual({ kind: "unreadable", detail: "ENOTREG" });
  });

  it("reads the same file the OAuth manager writes", () => {
    expect(mcpOAuthTokenStorePath("/w")).toBe(join("/w", "secrets", "mcp-oauth.json"));
  });
});
