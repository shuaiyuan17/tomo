import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

// `tomo config`'s top menu: what it says before the menu, what it offers, which
// submenu each choice opens, and its closing line. Every submenu is a stand-in.
const TEST_HOME = mkdtempSync(join(tmpdir(), "tomo-config-menu-choices-"));
vi.stubEnv("HOME", TEST_HOME);
vi.stubEnv("TOMO_WORKSPACE", join(TEST_HOME, "workspace"));
afterAll(() => { vi.unstubAllEnvs(); rmSync(TEST_HOME, { recursive: true, force: true }); });

const h = vi.hoisted(() => ({
  choices: [] as unknown[],
  offered: [] as unknown[],
  opened: [] as string[],
  said: [] as string[],
  mac: false,
  autostart: false,
  daemon: { pid: null as number | null, uptimeMs: null as number | null },
  issues: [] as string[],
  /** A submenu that throws when opened, by name. */
  throws: new Map<string, () => Error>(),
  CANCEL: Symbol("cancel"),
}));
vi.mock("@clack/prompts", () => ({
  intro: vi.fn(),
  outro: (text: string) => { h.said.push(`outro: ${text}`); },
  select: vi.fn(async (opts: { options: unknown }) => { h.offered.push(opts.options); return h.choices.shift() ?? "exit"; }),
  isCancel: (value: unknown) => value === h.CANCEL,
  log: {
    info: (text: string) => { h.said.push(`info: ${text}`); },
    warn: (text: string) => { h.said.push(`warn: ${text}`); },
    error: (text: string) => { h.said.push(`error: ${text}`); },
    success: vi.fn(),
  },
}));
vi.mock("../src/cli/banner.js", () => ({ printBanner: () => {} }));
vi.mock("../src/cli/service.js", () => ({ isMacOS: () => h.mac, isAutostartEnabled: () => h.autostart }));
vi.mock("../src/cli/status-info.js", () => ({ getDaemonStatus: () => h.daemon }));
vi.mock("../src/config.js", () => ({ configIssues: h.issues }));
const submenu = (name: string) => async () => {
  h.opened.push(name);
  const error = h.throws.get(name);
  if (error) throw error();
};
vi.mock("../src/cli/config/model.js", () => ({ configModel: submenu("model") }));
vi.mock("../src/cli/config/auth.js", () => ({ configAnthropicAuth: submenu("auth") }));
vi.mock("../src/cli/config/channels.js", () => ({ configChannels: submenu("channels") }));
vi.mock("../src/cli/config/owner.js", () => ({ configOwner: submenu("owner") }));
vi.mock("../src/cli/config/groups.js", () => ({ configGroups: submenu("groups") }));
vi.mock("../src/cli/config/sessions.js", () => ({ configSessions: submenu("sessions") }));
vi.mock("../src/cli/config/language.js", () => ({ configLanguage: submenu("language") }));
vi.mock("../src/cli/config/proactive.js", () => ({ configProactiveDelivery: submenu("proactive") }));
vi.mock("../src/cli/config/push.js", () => ({ configPush: submenu("push") }));
vi.mock("../src/cli/config/cron.js", () => ({ configCron: submenu("cron") }));
vi.mock("../src/cli/config/costs.js", () => ({ configCostAnalysis: submenu("costs") }));
vi.mock("../src/cli/config/autostart.js", () => ({ configAutostart: submenu("autostart") }));
vi.resetModules();

const { CONFIG_PATH, CONFIG_BACKUP_PATH, ConfigReadError, saveConfig } = await import("../src/cli/config/shared.js");
if (!CONFIG_PATH.startsWith(TEST_HOME + "/")) throw new Error(`refusing to run: ${CONFIG_PATH} is outside the temp HOME ${TEST_HOME}`);
const { configCommand } = await import("../src/cli/config/index.js");

const run = () => configCommand.parseAsync([], { from: "user" });
const values = (options: unknown) => (options as Array<{ value: string; hint?: string }>).map((o) => o.hint === undefined ? o.value : `${o.value} (${o.hint})`);
const readError = () => new ConfigReadError(CONFIG_PATH, new Error("Unexpected token"));

beforeEach(() => {
  Object.assign(h, { choices: [], offered: [], opened: [], said: [], mac: false, autostart: false, daemon: { pid: null, uptimeMs: null } });
  h.issues.length = 0;
  h.throws.clear();
  rmSync(dirname(CONFIG_PATH), { recursive: true, force: true });
  mkdirSync(dirname(CONFIG_PATH), { recursive: true });
  process.exitCode = undefined;
});

describe("tomo config: the top menu", () => {
  it("with no config, says to run tomo init and offers nothing", async () => {
    rmSync(CONFIG_PATH, { force: true });
    await run();
    expect(h.said).toEqual(["error: No config found. Run `tomo init` first.", "outro: "]);
    expect(h.offered).toEqual([]);
  });

  it("says the daemon is up and the config's issues, offers every submenu, and opens the one chosen", async () => {
    writeFileSync(CONFIG_PATH, "{}\n");
    h.mac = true;
    h.autostart = true;
    h.daemon = { pid: 42, uptimeMs: 90_000 };
    h.issues.push("owner.name: required", "model: unknown");
    const all = ["model", "auth", "channels", "owner", "groups", "sessions", "language", "proactive", "push", "cron", "costs", "autostart"];
    h.choices.push(...all, "nothing-like-this", "exit");
    await run();
    expect(h.opened).toEqual(all);
    expect(h.said[0]).toMatch(/^info: Daemon: running \(PID 42, up .+\)$/);
    expect(h.said[1]).toBe("warn: Config has 2 issues — the daemon will refuse to start:\n  ✗ owner.name: required\n  ✗ model: unknown");
    expect(h.said.at(-1)).toBe("outro: Restart tomo for changes to take effect.");
    expect(values(h.offered[0])).toEqual([
      "auth (Claude subscription or API key)", "model (set default model)", "owner (who Tomo works for: your Telegram ID and iMessage handles)",
      "channels (manage channel connections)", "groups (activation secret; groups are off until activated)", "sessions (view and configure sessions)",
      "language (English or 简体中文, for Tomo's own messages)", "proactive (your chat, or the app with a ping)", "push (notifications in Tomo for iOS, through a relay)",
      "cron (cron job status)", "costs (usage and spending breakdown)", "autostart (enabled)", "exit",
    ]);
    expect(process.exitCode).toBeUndefined();
  });

  it("says one issue in the singular, a daemon up with no uptime, and ends at a cancel", async () => {
    writeFileSync(CONFIG_PATH, "{}\n");
    h.mac = true;
    h.daemon = { pid: 7, uptimeMs: null };
    h.issues.push("model: unknown");
    h.choices.push(h.CANCEL);
    await run();
    expect(h.said.slice(0, 2)).toEqual(["info: Daemon: running (PID 7)", "warn: Config has 1 issue — the daemon will refuse to start:\n  ✗ model: unknown"]);
    expect(values(h.offered[0]).at(-2)).toBe("autostart (disabled)");
  });

  it("with a config it cannot read, offers only what reads none and says nothing was modified", async () => {
    writeFileSync(CONFIG_PATH, "{ not json");
    h.choices.push("cron", "exit");
    await run();
    expect(values(h.offered[0])).toEqual(["cron (cron job status)", "costs (usage and spending breakdown)", "exit"]);
    expect(h.opened).toEqual(["cron"]);
    expect(h.said[0]).toMatch(/^error: Config at .+ could not be read:\n {2}.+\nNothing has been written\. Editing is disabled until this is fixed; only the views that do not read config\.json are available\.\nFix it by hand\. \(There is no backup to restore/);
    expect(h.said[1]).toBe("warn: Daemon: not running — start it with `tomo start`.");
    expect(h.said.at(-1)).toBe("outro: Config was not modified. Fix the parse error, then run `tomo config` again.");
    expect(process.exitCode).toBe(1);
  });

  it("a submenu that cannot read the config is reported and takes the editing submenus away; after a save, the closing line says so", async () => {
    writeFileSync(CONFIG_PATH, "{}\n");
    writeFileSync(CONFIG_BACKUP_PATH, "{}\n");
    h.throws.set("groups", () => { saveConfig({ model: "sonnet" }); return readError(); });
    h.choices.push("groups", "exit");
    await run();
    expect(h.said.find((line) => line.startsWith("error: "))).toBe([
      `error: Config at ${CONFIG_PATH} could not be read:`, "  Unexpected token",
      "This action wrote nothing. Any earlier changes in this session were already saved.",
      `Fix it by hand, or restore the backup at ${CONFIG_BACKUP_PATH}.`,
    ].join("\n"));
    expect(values(h.offered[1])).toEqual(["cron (cron job status)", "costs (usage and spending breakdown)", "exit"]);
    expect(h.said.at(-1)).toBe("outro: Earlier changes in this session were saved. Fix the error above, then restart tomo for them to take effect.");
    expect(process.exitCode).toBe(1);
  });

  it("lets any other error from a submenu end the command", async () => {
    writeFileSync(CONFIG_PATH, "{}\n");
    h.throws.set("costs", () => new Error("boom"));
    h.choices.push("costs");
    await expect(run()).rejects.toThrow("boom");
  });
});
