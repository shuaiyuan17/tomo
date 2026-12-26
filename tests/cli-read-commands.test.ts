import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { wholeNumber } from "../src/cli/whole-number.js";
import { sdkSessionsDirForWorkspace } from "../src/runtime-paths.js";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

let home = "";
beforeEach(() => { home = mkdtempSync(join(tmpdir(), "tomo-cli-read-")); });
afterEach(() => rmSync(home, { recursive: true, force: true }));

/** The real CLI against a throwaway $HOME, with no npx on the PATH. */
function cli(...args: string[]): Promise<{ status: number; output: string }> {
  return new Promise((resolve) => {
    const child = execFile(process.execPath, ["--import", "tsx", join(REPO_ROOT, "src", "cli.ts"), ...args], {
      cwd: REPO_ROOT,
      env: { HOME: home, PATH: "/usr/bin:/bin", TOMO_WORKSPACE: join(home, "workspace"), SESSIONS_DIR: join(home, "sessions") },
      timeout: 60_000,
    }, (_err, stdout, stderr) => resolve({ status: child.exitCode ?? -1, output: stdout + stderr }));
  });
}

describe("commands that only read", () => {
  it("tomo logs prints the log with Tomo's own pino-pretty", async () => {
    mkdirSync(join(home, ".tomo", "logs"), { recursive: true });
    writeFileSync(join(home, ".tomo", "logs", "tomo.log"), `${JSON.stringify({ level: 30, time: 0, msg: "hello from the log" })}\n`);
    const { status, output } = await cli("logs");
    expect(output).toMatch(/INFO.*hello from the log/);
    expect(status).toBe(0);
  }, 90_000);

  it("sessions list, status and lcm session-id / search delete no expired session", async () => {
    const id = "11111111-1111-4111-8111-111111111111";
    const sdkFile = join(sdkSessionsDirForWorkspace(join(home, "workspace"), home), `${id}.jsonl`);
    const registry = join(home, "sessions", "_sessions.json");
    mkdirSync(dirname(sdkFile), { recursive: true });
    mkdirSync(dirname(registry), { recursive: true });
    writeFileSync(sdkFile, "{}\n");
    const stats = { totalQueries: 0, totalCostUsd: 0, contextUsed: 0, contextMax: 0 };
    const text = JSON.stringify({ version: 1, sessions: [
      { sdkSessionId: id, channelKey: "telegram:1", createdAt: 1, lastActiveAt: 1, unlinkedAt: 1, expiresAt: 2, stats },
      { sdkSessionId: "live-session", channelKey: "telegram:2", createdAt: 1, lastActiveAt: 1, unlinkedAt: null, expiresAt: null, stats },
    ] });
    writeFileSync(registry, text);
    const runs = [await cli("sessions", "list"), await cli("status"), await cli("lcm", "session-id", "--channel-key", "telegram:2"),
      await cli("lcm", "search", "--channel-key", "telegram:2", "--query", "x")];
    expect(runs.map((r) => r.status)).toEqual([0, 0, 0, 0]);
    expect(runs[0].output).toContain("telegram:2");
    expect(runs[2].output).toContain("live-session");
    expect(existsSync(sdkFile)).toBe(true);
    expect(readFileSync(registry, "utf-8")).toBe(text);
  }, 180_000);

  it("lcm prune-tools refuses a size that is not a whole number", async () => {
    const { status, output } = await cli("lcm", "prune-tools", "--session-id", "x", "--min-size", "2k", "--dry-run");
    expect(status).toBe(1);
    expect(output).toContain("Give a whole number");
  }, 90_000);

  it("lcm blocks --preview and sessions strip-images --days refuse a value that is not a whole number", async () => {
    const runs = [await cli("lcm", "blocks", "--session-id", "x", "--preview", "2k"),
      await cli("sessions", "strip-images", "--dry-run", "--days", "1e1")];
    for (const { status, output } of runs) {
      expect(status).toBe(1);
      expect(output).toContain("Give a whole number");
    }
  }, 180_000);
});

describe("lcm prune-tools", () => {
  it("archives what it stubs, as it was, to the session's archive, with no flag asking for it", async () => {
    const id = "22222222-2222-4222-8222-222222222222";
    const sdkFile = join(sdkSessionsDirForWorkspace(join(home, "workspace"), home), `${id}.jsonl`);
    mkdirSync(dirname(sdkFile), { recursive: true });
    const bulky = "y".repeat(2_000);
    const use = { type: "assistant", uuid: "u-1", parentUuid: null, timestamp: "2026-12-01T00:00:00.000Z", message: { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Read", input: {} }] } };
    const result = { type: "user", uuid: "u-2", parentUuid: "u-1", timestamp: "2026-12-01T00:00:01.000Z", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: bulky }] } };
    writeFileSync(sdkFile, `${JSON.stringify(use)}\n${JSON.stringify(result)}\n`);
    // `--channel-key` is still taken (hidden from help), so a script that passes it works.
    const { status, output } = await cli("lcm", "prune-tools", "--session-id", id, "--channel-key", "dm:owner", "--no-daemon-check");
    expect(output).not.toContain("Error");
    expect(status).toBe(0);
    expect(readFileSync(sdkFile, "utf-8")).not.toContain(bulky);
    const archived = readFileSync(join(home, "sessions", `_archive_${id}.jsonl`), "utf-8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(archived).toEqual([{ _archived: true, _archivedAt: expect.any(String), _originalIdx: 1, ...result }]);
  }, 90_000);

  it("keeps --channel-key out of its help", async () => {
    const { lcmCommand } = await import("../src/cli/lcm.js");
    const prune = lcmCommand.commands.find((c) => c.name() === "prune-tools")!;
    expect(prune.options.find((o) => o.long === "--channel-key")?.hidden).toBe(true);
    expect(prune.helpInformation()).not.toContain("--channel-key");
  });
});

it("wholeNumber takes digits only, whatever an earlier value of the option was", () => {
  expect(wholeNumber("0")).toBe(0);
  expect(wholeNumber("1500")).toBe(1500);
  for (const bad of ["2k", "big", "", "-5", "1.5", "1,000"]) expect(() => wholeNumber(bad), bad).toThrow("whole number");
});
