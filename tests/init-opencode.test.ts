import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { ensureRuntime, withPrivateModel } from "../src/cli/init-opencode.js";
import { buildInitConfig } from "../src/cli/init-setup.js";
import { writeInitConfig, readExistingConfig } from "../src/cli/init.js";
import { ownerSessionKey } from "../src/owner.js";
import { chooseRuntime } from "../src/runtime/select.js";
import { parseModelSettings, keepListedOverrides } from "../src/config/models.js";
import { scriptedPrompts, CANCEL } from "./helpers/scripted-prompts.js";

it("asks before downloading, retries on the next setup and creates a private home", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tomo-onboard-"));
  try {
    const home = join(dir, ".tomo");
    const install = vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValue({});
    for (const answer of [false, CANCEL]) {
      expect(await ensureRuntime(scriptedPrompts({ confirm: [answer] }).port, home, install)).toBe(false);
    }
    expect(install).not.toHaveBeenCalled();
    expect(existsSync(home)).toBe(false);
    const { port } = scriptedPrompts({ confirm: [true, true] });
    await expect(ensureRuntime(port, home, install)).rejects.toThrow("offline");
    expect(existsSync(join(home, "config.json"))).toBe(false);
    expect(await ensureRuntime(port, home, install)).toBe(true);
    expect(statSync(home).mode & 0o777).toBe(0o700);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it("the saved private chat selects Gemini across restarts and can switch back without losing other settings", () => {
  const dir = mkdtempSync(join(tmpdir(), "tomo-provider-"));
  try {
    const file = join(dir, "config.json");
    const { config, owner } = buildInitConfig({ userName: "Alex", channels: [], model: "sonnet" });
    const key = ownerSessionKey(owner);
    const other = "openai/gpt-6.1-sol";
    const model = "google/gemini-flash-latest";
    const base = { ...config, runtimes: { opencode: { enabled: false, models: [other], groups: false } } };
    const next = withPrivateModel(base, owner, model);
    writeInitConfig(file, file + ".bak", undefined, next);
    const saved = readExistingConfig(file);
    if (typeof saved !== "object") throw new Error("missing config");
    const settings = parseModelSettings(saved);
    keepListedOverrides(settings, key);
    expect(chooseRuntime({ key, ownerKey: key, model: settings.sessionModelOverrides[key], opencode: settings.runtimes.opencode }))
      .toEqual({ runtime: "opencode", model: { providerID: "google", modelID: "gemini-flash-latest" } });
    expect(settings.runtimes.opencode).toEqual({ enabled: true, groups: false, models: [other, model] });
    expect(settings.model).toBe("sonnet");
    expect(withPrivateModel(saved, owner, model)).toEqual(next);
    expect(withPrivateModel(saved, owner, undefined)).toEqual({ ...next, sessionModelOverrides: {} });
    expect(() => withPrivateModel({ runtimes: { opencode: { models: "invalid" } } }, owner, model)).toThrow(/models/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
