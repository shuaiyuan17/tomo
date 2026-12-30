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
    notifyOwnerOnSuppressedErrors: true, continuity: false, city: null,
    subsessions: { maxRunning: 2, maxRunningPerProject: 2, maxOpen: 5, maxOpenPerProject: 5 } } as unknown as TomoConfig;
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

describe("the limits on background tasks", () => {
  const limits = () => (running as unknown as { subsessions: Record<string, number> }).subsessions;

  it("are shown from their section of the file, with the daemon's defaults where it says nothing", () => {
    writeFileSync(configPath, JSON.stringify({ subsessions: { maxRunning: 4, enabled: true } }));
    limits().maxRunning = 4;
    const view = make().view();
    expect(setting(view, "tasksRunning")).toMatchObject({ value: 4, running: 4, apply: "live", pending: false });
    expect(setting(view, "tasksOpen")).toMatchObject({ value: 5 });
    expect(setting(view, "tasksRunningPerProject")).toMatchObject({ value: 2 });
    expect(setting(view, "tasksOpenPerProject")).toMatchObject({ value: 5 });
  });

  it("a save writes the one key in its section, keeps the section's other keys, takes effect at once and says so to whoever schedules", () => {
    writeFileSync(configPath, JSON.stringify({ model: "sonnet", subsessions: { defaultModel: "sonnet" } }));
    const applied = vi.fn();
    const settings = createWebSettings({ config: running, configPath, env: {}, backup: vi.fn(), applied });
    expect(settings.save("tasksOpen", 12, 5)).toMatchObject({ ok: true, setting: { value: 12, running: 12, pending: false } });
    expect(saved()).toEqual({ model: "sonnet", subsessions: { defaultModel: "sonnet", maxOpen: 12 } });
    expect(limits().maxOpen).toBe(12);
    expect(applied).toHaveBeenCalledExactlyOnceWith("tasksOpen");
  });

  it("makes the section when the file has none", () => {
    writeFileSync(configPath, "{}");
    expect(make().save("tasksRunning", 3, 2).ok).toBe(true);
    expect(saved()).toEqual({ subsessions: { maxRunning: 3 } });
  });

  it.each([["zero", 0], ["a negative number", -2], ["a fraction under one", 0.5], ["a fraction over one, which is not cut to a whole number for the sender", 1.5],
    ["a number in words", "3"], ["words", "many"], ["nothing", null], ["a hundred", 100]] as const)("refuses %s, writing nothing", (_name, value) => {
    writeFileSync(configPath, "{}");
    expect(make().save("tasksRunning", value, 2)).toEqual({ ok: false, error: "invalid" });
    expect(saved()).toEqual({});
    expect(limits().maxRunning).toBe(2);
  });

  it("reads the file as the start does: a number over what the page takes, or a fraction, is shown as the daemon uses it", () => {
    writeFileSync(configPath, JSON.stringify({ subsessions: { maxOpen: 150, maxRunning: "3.7" } }));
    Object.assign(limits(), { maxOpen: 150, maxRunning: 3 });
    const settings = make();
    expect(setting(settings.view(), "tasksOpen")).toMatchObject({ value: 150, running: 150, pending: false });
    expect(setting(settings.view(), "tasksRunning")).toMatchObject({ value: 3, pending: false });
    // And the other limits are judged beside it, not beside a default it was mistaken for.
    expect(settings.save("tasksOpenPerProject", 40, 5).ok).toBe(true);
    // Changing it from here is held to what the page takes.
    expect(settings.save("tasksOpen", 99, 150).ok).toBe(true);
  });

  it("refuses a project's limit over the limit for all tasks, and says which way it is wrong", () => {
    writeFileSync(configPath, "{}");
    limits().maxRunning = 3;
    const settings = make();
    expect(settings.save("tasksRunningPerProject", 4, 2)).toEqual({ ok: false, error: "above_total" });
    expect(settings.save("tasksRunningPerProject", 3, 2).ok).toBe(true);
    expect(settings.save("tasksOpenPerProject", 6, 5)).toEqual({ ok: false, error: "above_total" });
    expect(saved()).toEqual({ subsessions: { maxRunningPerProject: 3 } });
    expect(limits().maxOpenPerProject).toBe(5);
  });

  it("refuses a limit for all tasks under a project's, until that one is lowered", () => {
    writeFileSync(configPath, "{}");
    const settings = make();
    expect(settings.save("tasksOpen", 4, 5)).toEqual({ ok: false, error: "below_project" });
    expect(settings.save("tasksOpenPerProject", 3, 5).ok).toBe(true);
    expect(settings.save("tasksOpen", 4, 5).ok).toBe(true);
    expect(settings.save("tasksRunning", 1, 2)).toEqual({ ok: false, error: "below_project" });
    expect(saved()).toEqual({ subsessions: { maxOpenPerProject: 3, maxOpen: 4 } });
  });

  it("a file edited by hand since the start: its number is marked as waiting, and a save is judged beside what the daemon runs with", () => {
    // The file says 10 for all; the daemon still schedules by 2.
    writeFileSync(configPath, JSON.stringify({ subsessions: { maxRunning: 10 } }));
    const settings = make();
    expect(setting(settings.view(), "tasksRunning")).toMatchObject({ value: 10, running: 2, apply: "live", pending: true });
    expect(setting(settings.view(), "tasksRunningPerProject")).toMatchObject({ value: 2, pending: false });
    expect(settings.save("tasksRunningPerProject", 8, 2)).toEqual({ ok: false, error: "above_total" });
    expect(limits().maxRunningPerProject).toBe(2);
    // Saved from here it is in force, and waits for nothing.
    expect(settings.save("tasksRunning", 9, 10)).toMatchObject({ ok: true, setting: { value: 9, running: 9, pending: false } });
    expect(settings.save("tasksRunningPerProject", 8, 2).ok).toBe(true);
  });

  it("a restart key or a refused save tells nobody", () => {
    writeFileSync(configPath, "{}");
    const applied = vi.fn();
    const settings = createWebSettings({ config: running, configPath, env: {}, backup: vi.fn(), applied });
    expect(settings.save("steering", false, true).ok).toBe(true);
    expect(settings.save("tasksRunning", 0, 2).ok).toBe(false);
    expect(applied).not.toHaveBeenCalled();
  });
});
