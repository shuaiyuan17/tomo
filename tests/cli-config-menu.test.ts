import { afterAll, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

// Isolate by $HOME before the module graph is built: runtime-paths derives
// every path from it at load (see tests/cli-config-write-guard.test.ts).
const TEST_HOME = mkdtempSync(join(tmpdir(), "tomo-config-menu-home-"));
vi.stubEnv("HOME", TEST_HOME);
vi.stubEnv("TOMO_WORKSPACE", join(TEST_HOME, "workspace"));
afterAll(() => { vi.unstubAllEnvs(); rmSync(TEST_HOME, { recursive: true, force: true }); });

const prompts = vi.hoisted(() => ({
  choices: [] as string[],
  outro: vi.fn(),
}));
vi.mock("@clack/prompts", () => ({
  intro: vi.fn(),
  outro: prompts.outro,
  select: vi.fn(async () => prompts.choices.shift() ?? "exit"),
  isCancel: () => false,
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), success: vi.fn() },
}));
vi.mock("../src/cli/banner.js", () => ({ printBanner: () => {} }));
vi.mock("../src/cli/service.js", () => ({ isMacOS: () => false, isAutostartEnabled: () => false }));
vi.mock("../src/cli/status-info.js", () => ({ getDaemonStatus: () => ({ pid: null, uptimeMs: null }) }));
vi.mock("../src/config.js", () => ({ configIssues: [] }));
// "Model" saves, then the file goes bad underneath the running menu.
vi.mock("../src/cli/config/model.js", () => ({
  configModel: async () => {
    const { loadConfig, saveConfig, CONFIG_PATH } = await import("../src/cli/config/shared.js");
    const cfg = loadConfig();
    cfg.model = "sonnet";
    saveConfig(cfg);
    writeFileSync(CONFIG_PATH, "{ not json");
  },
}));
vi.resetModules();

const { CONFIG_PATH } = await import("../src/cli/config/shared.js");
if (!CONFIG_PATH.startsWith(TEST_HOME + "/")) throw new Error(`refusing to run: ${CONFIG_PATH} is outside the temp HOME ${TEST_HOME}`);
const { configCommand } = await import("../src/cli/config/index.js");

describe("tomo config: the closing line", () => {
  it("does not say the config was not modified when an earlier submenu saved", async () => {
    mkdirSync(dirname(CONFIG_PATH), { recursive: true });
    writeFileSync(CONFIG_PATH, "{}\n");
    // Model saves; Language then fails to read the now-broken file.
    prompts.choices.push("model", "language", "exit");
    await configCommand.parseAsync([], { from: "user" });
    process.exitCode = undefined;
    const last = String(prompts.outro.mock.calls.at(-1)?.[0]);
    expect(last).not.toContain("Config was not modified");
    expect(last).toContain("Earlier changes in this session were saved");
  });
});
