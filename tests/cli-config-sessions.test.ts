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

const CANCEL = Symbol("cancel");
vi.mock("@clack/prompts", () => ({
  select: vi.fn(async () => "back"),
  confirm: vi.fn(async () => false),
  isCancel: (value: unknown) => value === CANCEL,
  log: { info: vi.fn(), success: vi.fn(), error: vi.fn() },
}));
vi.mock("../src/cli/config/model-picker.js", () => ({ promptForModel: vi.fn(async () => null) }));
vi.resetModules();

const p = await import("@clack/prompts");
const { promptForModel } = await import("../src/cli/config/model-picker.js");
const { SESSIONS_DIR, SDK_SESSIONS_DIR, CONFIG_PATH } = await import("../src/cli/config/shared.js");
const { configSessions } = await import("../src/cli/config/sessions.js");
const { modelLabel } = await import("../src/models.js");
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

  it("shows a session, sets and clears its model override, and clears the session only once confirmed", async () => {
    const registry = join(SESSIONS_DIR, "_sessions.json");
    mkdirSync(dirname(registry), { recursive: true });
    writeFileSync(registry, JSON.stringify({ version: 1, sessions: [
      { sdkSessionId: "s-2", channelKey: "telegram:2", createdAt: 1, lastActiveAt: 1, unlinkedAt: null, expiresAt: null,
        stats: { totalQueries: 3, totalCostUsd: 0.12345, contextUsed: 500, contextMax: 2000 } },
      { sdkSessionId: "s-3", channelKey: "telegram:3", createdAt: 1, lastActiveAt: 1, unlinkedAt: null, expiresAt: null },
    ] }));
    mkdirSync(dirname(CONFIG_PATH), { recursive: true });
    writeFileSync(CONFIG_PATH, JSON.stringify({ sessionModelOverrides: { "telegram:3": "claude-opus-4-6" } }));
    const choices = [
      "telegram:2", "model", "telegram:2", "clear-model", "telegram:2", "model", "telegram:3", "back", "telegram:9",
      "telegram:3", "clear-session", "telegram:3", "clear-session", CANCEL,
    ];
    const optionsSeen: unknown[] = [];
    vi.mocked(p.select).mockImplementation(async (opts) => { optionsSeen.push(opts.options); return choices.shift() as never; });
    vi.mocked(p.confirm).mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    vi.mocked(promptForModel).mockResolvedValueOnce("sonnet").mockResolvedValueOnce(null);
    for (const log of [p.log.info, p.log.success, p.log.error]) vi.mocked(log).mockClear();

    await configSessions();

    expect(choices).toEqual([]);
    expect(optionsSeen[0]).toEqual([
      { value: "telegram:2", label: "telegram:2", hint: "queries: 3" },
      { value: "telegram:3", label: "telegram:3", hint: `model: ${modelLabel("claude-opus-4-6")}` },
      { value: "back", label: "Back" },
    ]);
    expect(vi.mocked(p.log.info).mock.calls.map((c) => c[0])[0]).toBe([
      "Session: telegram:2", "  SDK ID:   s-2", "  Queries:  3", "  Cost:     $0.1235", "  Context:  500/2000 (25%)", "  Model:    (default)",
    ].join("\n"));
    expect(vi.mocked(p.log.info).mock.calls.map((c) => c[0])[3]).toBe([
      "Session: telegram:3", "  SDK ID:   s-3", "  Queries:  0", "  Cost:     $0.0000", "  Context:  0/0 (0%)", `  Model:    ${modelLabel("claude-opus-4-6")}`,
    ].join("\n"));
    expect(vi.mocked(p.log.success).mock.calls.map((c) => c[0])).toEqual([
      `Model for telegram:2 set to ${modelLabel("sonnet")}`, "Model override cleared for telegram:2", 'Session "telegram:3" cleared',
    ]);
    expect(JSON.parse(readFileSync(CONFIG_PATH, "utf-8"))).toEqual({ sessionModelOverrides: {} });
    expect((JSON.parse(readFileSync(registry, "utf-8")) as { sessions: Array<{ channelKey: string; unlinkedAt: number | null }> }).sessions
      .filter((e) => e.unlinkedAt === null).map((e) => e.channelKey)).toEqual(["telegram:2"]);
  });

  it("says there are no active sessions, and that the override went when the session could not be cleared", async () => {
    const registry = join(SESSIONS_DIR, "_sessions.json");
    mkdirSync(dirname(registry), { recursive: true });
    writeFileSync(registry, JSON.stringify({ version: 1, sessions: [] }));
    vi.mocked(p.log.info).mockClear();
    await configSessions();
    expect(vi.mocked(p.log.info).mock.calls).toEqual([["No active sessions."]]);

    writeFileSync(registry, JSON.stringify({ version: 1, sessions: [
      { sdkSessionId: "s-4", channelKey: "telegram:4", createdAt: 1, lastActiveAt: 1, unlinkedAt: null, expiresAt: null },
    ] }));
    writeFileSync(CONFIG_PATH, JSON.stringify({ sessionModelOverrides: { "telegram:4": "sonnet" } }));
    const choices: unknown[] = ["telegram:4", "clear-session", "back"];
    vi.mocked(p.select).mockImplementation(async () => choices.shift() as never);
    vi.mocked(p.confirm).mockImplementationOnce(async () => { writeFileSync(registry, "{ not json"); return true; });
    vi.mocked(p.log.error).mockClear();
    try {
      await configSessions();
      expect(vi.mocked(p.log.error).mock.calls.map((c) => String(c[0]))[0]).toMatch(/^Model override removed, but the session could not be cleared: /);
      expect(process.exitCode).toBe(1);
      expect(JSON.parse(readFileSync(CONFIG_PATH, "utf-8"))).toEqual({ sessionModelOverrides: {} });
    } finally { process.exitCode = undefined; }
  });
});
