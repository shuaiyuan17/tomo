import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const env = vi.hoisted(() => ({ root: "", running: false }));
vi.mock("../src/config.js", () => ({
  config: {
    get sessionsDir() { return join(env.root, "sessions"); },
    get sdkSessionsDir() { return join(env.root, "sdk-sessions"); },
  },
}));
vi.mock("../src/runtime-paths.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/runtime-paths.js")>();
  return { ...actual, defaultRuntimePaths: { ...actual.defaultRuntimePaths, get dbPath() { return join(env.root, "tomo.db"); } } };
});
vi.mock("../src/cli/pidfile.js", () => ({ daemonMayBeRunning: () => env.running }));
vi.mock("../src/logger.js", () => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const { sessionsCommand } = await import("../src/cli/sessions.js");
const { runCommand } = await import("./helpers/commander-run.js");
const { makeSessionStore } = await import("./helpers/session-store-fixtures.js");

env.root = mkdtempSync(join(tmpdir(), "tomo-sessions-clear-"));
afterAll(() => rmSync(env.root, { recursive: true, force: true }));

const store = () => makeSessionStore(join(env.root, "sessions"), { sdkSessionsDir: join(env.root, "sdk-sessions"), dbPath: join(env.root, "tomo.db") });
const linked = "11111111-1111-4111-8111-111111111111";

describe("tomo sessions clear", () => {
  beforeEach(() => {
    rmSync(join(env.root, "sessions"), { recursive: true, force: true });
    store().setSdkSessionId("dm:example", linked);
  });

  it("is refused while Tomo may be running: its live session would store the link again", async () => {
    env.running = true;
    const run = await runCommand(sessionsCommand, ["clear", "dm:example"]);
    expect(run.code).toBe(1);
    expect(run.err).toMatch(/\/new/);
    expect(store().getSdkSessionId("dm:example")).toBe(linked);
  });

  it("unlinks the session with Tomo stopped", async () => {
    env.running = false;
    const run = await runCommand(sessionsCommand, ["clear", "dm:example"]);
    expect(run.code).toBe(0);
    expect(store().getSdkSessionId("dm:example")).toBeUndefined();
  });
});
