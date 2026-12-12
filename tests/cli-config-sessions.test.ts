import { afterAll, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

// Isolate by $HOME before the module graph is built: runtime-paths derives
// every path from it at load, and the menu reads them at module level.
const TEST_HOME = mkdtempSync(join(tmpdir(), "tomo-config-sessions-home-"));
vi.stubEnv("HOME", TEST_HOME);
vi.stubEnv("TOMO_WORKSPACE", join(TEST_HOME, "workspace"));
vi.stubEnv("SESSIONS_DIR", join(TEST_HOME, "sessions"));
afterAll(() => { vi.unstubAllEnvs(); rmSync(TEST_HOME, { recursive: true, force: true }); });

vi.mock("@clack/prompts", () => ({
  select: vi.fn(async () => "back"),
  isCancel: () => false,
  log: { info: vi.fn(), success: vi.fn(), error: vi.fn() },
}));
vi.resetModules();

const { SESSIONS_DIR, SDK_SESSIONS_DIR } = await import("../src/cli/config/shared.js");
const { configSessions } = await import("../src/cli/config/sessions.js");
for (const dir of [SESSIONS_DIR, SDK_SESSIONS_DIR]) {
  if (!dir.startsWith(TEST_HOME + "/")) throw new Error(`refusing to run: ${dir} is outside the temp HOME ${TEST_HOME}`);
}

describe("tomo config → Sessions", () => {
  it("only opening the menu deletes no expired session and leaves the registry as it was", async () => {
    const id = "11111111-1111-4111-8111-111111111111";
    const sdkFile = join(SDK_SESSIONS_DIR, `${id}.jsonl`);
    const registry = join(SESSIONS_DIR, "_sessions.json");
    mkdirSync(dirname(sdkFile), { recursive: true });
    mkdirSync(dirname(registry), { recursive: true });
    writeFileSync(sdkFile, "{}\n");
    const stats = { totalQueries: 0, totalCostUsd: 0, contextUsed: 0, contextMax: 0 };
    const text = JSON.stringify({ version: 1, sessions: [
      { sdkSessionId: id, channelKey: "telegram:1", createdAt: 1, lastActiveAt: 1, unlinkedAt: 1, expiresAt: 2, stats },
      { sdkSessionId: "live-session", channelKey: "telegram:2", createdAt: 1, lastActiveAt: 1, unlinkedAt: null, expiresAt: null, stats },
    ] });
    writeFileSync(registry, text);

    await configSessions();

    expect(existsSync(sdkFile)).toBe(true);
    expect(readFileSync(registry, "utf-8")).toBe(text);
  });
});
