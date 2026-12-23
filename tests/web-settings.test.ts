import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TomoConfig } from "../src/config.js";
import { createWebSettings } from "../src/settings/web-settings.js";
import type { WebSetting } from "../src/web/protocol.js";

/** The Study's Settings, daemon side (src/settings/web-settings.ts): what it shows, what a save writes, and every refusal. */
let dir: string;
let configPath: string;
let running: TomoConfig;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tomo-web-settings-"));
  configPath = join(dir, "config.json");
  running = { proactiveDelivery: "chat", model: "claude-opus-5-6", effort: null, locale: null, showThinking: false, steering: true,
    notifyOwnerOnSuppressedErrors: true, continuity: false, city: null } as unknown as TomoConfig;
});
afterEach(() => { chmodSync(dir, 0o755); rmSync(dir, { recursive: true, force: true }); });

const saved = () => JSON.parse(readFileSync(configPath, "utf-8")) as Record<string, unknown>;
const make = (env: NodeJS.ProcessEnv = {}, backup = vi.fn()) => createWebSettings({ config: running, configPath, env, backup });
const setting = (view: ReturnType<ReturnType<typeof make>["view"]>, key: string): WebSetting => {
  if (!view.ok) throw new Error("unreadable");
  return view.settings.find((s) => s.key === key)!;
};

describe("view", () => {
  it("shows each key from the file, its default when the file does not say, and what the daemon runs with", () => {
    writeFileSync(configPath, JSON.stringify({ proactiveDelivery: "app", showThinking: true, telegramToken: "secret" }));
    const view = make().view();
    expect(setting(view, "proactiveDelivery")).toMatchObject({ value: "app", running: "chat", apply: "live", pending: false });
    expect(setting(view, "showThinking")).toMatchObject({ value: true, running: false, apply: "restart", pending: true });
    expect(setting(view, "steering")).toMatchObject({ value: true, running: true, pending: false });
    expect(setting(view, "model")).toMatchObject({ value: "claude-opus-5-6", pending: false });
    expect(JSON.stringify(view)).not.toContain("secret");
  });

  it("shows what an environment variable puts in force, not the file it overrides, and names the variable", () => {
    writeFileSync(configPath, JSON.stringify({ proactiveDelivery: "app-only" }));
    running.proactiveDelivery = "app";
    expect(setting(make({ TOMO_PROACTIVE_DELIVERY: "app" }).view(), "proactiveDelivery")).toMatchObject({ value: "app", running: "app", env: "TOMO_PROACTIVE_DELIVERY", pending: false });
  });

  it("reads a switch as config.ts does: yes/no, on/off and 1/0 are not mistaken for the default", () => {
    writeFileSync(configPath, JSON.stringify({ showThinking: "yes", steering: "off", continuity: "1", notifyOwnerOnSuppressedErrors: "no" }));
    Object.assign(running, { showThinking: true, steering: false, continuity: true, notifyOwnerOnSuppressedErrors: false });
    const view = make().view();
    for (const [key, value] of [["showThinking", true], ["steering", false], ["continuity", true], ["notifyOwnerOnSuppressedErrors", false]] as const) {
      expect(setting(view, key)).toMatchObject({ value, pending: false });
    }
    // And a save from what the page showed is not refused as changed.
    expect(make().save("steering", true, false)).toMatchObject({ ok: true });
  });

  it("says a file it cannot read is unreadable, not empty", () => {
    writeFileSync(configPath, "{ not json");
    expect(make().view()).toEqual({ ok: false, error: "config_unreadable" });
  });
});

describe("save", () => {
  it("writes one key, keeps the rest of the file, backs it up first, and a live key takes effect at once", () => {
    writeFileSync(configPath, JSON.stringify({ model: "sonnet", groupPolicies: { "telegram:-1": { preset: "sandboxed" } } }));
    const backup = vi.fn();
    const result = make({}, backup).save("proactiveDelivery", "app-only", "chat");
    expect(result).toMatchObject({ ok: true, setting: { value: "app-only", running: "app-only", pending: false } });
    expect(saved()).toEqual({ model: "sonnet", groupPolicies: { "telegram:-1": { preset: "sandboxed" } }, proactiveDelivery: "app-only" });
    expect(backup).toHaveBeenCalledOnce();
    expect(running.proactiveDelivery).toBe("app-only");
  });

  it("leaves a restart key's running value alone and says it waits for a restart", () => {
    writeFileSync(configPath, "{}");
    expect(make().save("steering", false, true)).toMatchObject({ ok: true, setting: { value: false, running: true, pending: true } });
    expect(running.steering).toBe(true);
    expect(saved()).toEqual({ steering: false });
  });

  it("takes a model by its alias, as /model does, and stores its full id", () => {
    writeFileSync(configPath, "{}");
    const result = make().save("model", "sonnet", "claude-opus-5-6");
    expect(result.ok).toBe(true);
    expect(saved().model).toMatch(/^claude-sonnet-/);
  });

  it("removes a key set back to its default, so a later default reaches it", () => {
    writeFileSync(configPath, JSON.stringify({ proactiveDelivery: "app", effort: "high", locale: "zh-Hans" }));
    const settings = make();
    expect(settings.save("proactiveDelivery", "chat", "app").ok).toBe(true);
    expect(settings.save("effort", null, "high").ok).toBe(true);
    expect(settings.save("locale", null, "zh-Hans").ok).toBe(true);
    expect(saved()).toEqual({});
  });

  it("refuses a key changed on disk since the page showed it, and says what is there now", () => {
    writeFileSync(configPath, JSON.stringify({ proactiveDelivery: "app" }));
    expect(make().save("proactiveDelivery", "app-only", "chat")).toMatchObject({ ok: false, error: "changed", setting: { value: "app" } });
    expect(saved()).toEqual({ proactiveDelivery: "app" });
  });

  it.each([
    ["an unknown mode", "proactiveDelivery", "email"],
    ["a string for a switch", "steering", "yes please"],
    ["a name /model would not take", "model", "no such model!"],
    ["an effort level that is not one", "effort", "extreme"],
    ["a language Tomo does not have", "locale", "fr"],
    ["a city with a line break", "city", "Paris\nLyon"],
    ["an empty city", "city", "  "],
  ] as const)("refuses %s, writing nothing", (_name, key, value) => {
    writeFileSync(configPath, "{}");
    const backup = vi.fn();
    expect(make({}, backup).save(key, value, null)).toEqual({ ok: false, error: "invalid" });
    expect(saved()).toEqual({});
    expect(backup).not.toHaveBeenCalled();
  });

  it("refuses a key an environment variable sets", () => {
    writeFileSync(configPath, "{}");
    expect(make({ TOMO_STEERING: "false" }).save("steering", false, true)).toEqual({ ok: false, error: "env_override", env: "TOMO_STEERING" });
    expect(saved()).toEqual({});
  });

  it.skipIf(process.getuid?.() === 0)("reports a write that failed, and changes nothing it holds", () => {
    writeFileSync(configPath, JSON.stringify({ proactiveDelivery: "chat" }));
    chmodSync(dir, 0o555);
    expect(make().save("proactiveDelivery", "app", "chat")).toEqual({ ok: false, error: "persist_failed" });
    expect(running.proactiveDelivery).toBe("chat");
    chmodSync(dir, 0o755);
    expect(saved()).toEqual({ proactiveDelivery: "chat" });
  });

  it("never rewrites a file it cannot read", () => {
    writeFileSync(configPath, "{ not json");
    expect(make().save("steering", false, true)).toEqual({ ok: false, error: "persist_failed" });
    expect(readFileSync(configPath, "utf-8")).toBe("{ not json");
  });
});
