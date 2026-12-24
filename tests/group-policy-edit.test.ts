import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The two writes behind the web's group permissions page, on the file and
// through the Agent. The gate in front of them: tests/web-http.test.ts and
// tests/web-supervisor.test.ts. The check itself: tests/group-policy-config.test.ts.

vi.mock("../src/config.js", async () => (await import("./helpers/agent-mocks.js")).configModuleMock());
vi.mock("../src/workspace/index.js", async () => (await import("./helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("./helpers/agent-mocks.js")).sdkModuleMock());
vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());

/** Another writer's turn just before this process gets the lock; used once. */
const lock = vi.hoisted((): { beforeHeld?: () => void } => ({}));
vi.mock("../src/config-file.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/config-file.js")>();
  return { ...real, withConfigLockSync: <T>(path: string, fn: () => T): T => { const before = lock.beforeHeld; lock.beforeHeld = undefined; before?.(); return real.withConfigLockSync(path, fn); } };
});

import { Agent, MockChannel, drainQueue, installAgentTestHooks, makeMsg, mockConfig, mockSdk, ownerIdentity, resetConfig } from "./helpers/agent-harness.js";
import { agentEnv } from "./helpers/agent-mocks.js";
import { createTomoInternalMcpServer } from "../src/mcp/internal-server.js";
import { groupPolicyState, moveGroupPolicy, placesForFile, readConfigFile, saveGroupPolicy, type PolicyEditTarget } from "../src/permissions/policy-edit.js";
import { canonicalPolicy, policyOpenings } from "../src/permissions/policy-levels.js";
import { groupPolicyProblems, policySettings, type GroupPolicyEntry } from "../src/permissions/policy-config.js";
import { webSessionId } from "../src/web/owner.js";

installAgentTestHooks();

const GROUP = "telegram:-100271";
const OTHER = "telegram:-100272";
let root: string;
let home: string;
let realHome: string | undefined;
let target: PolicyEditTarget;
const at = (...parts: string[]) => { const path = join(home, ...parts); mkdirSync(path, { recursive: true }); return path; };
const put = (value: unknown) => writeFileSync(target.configPath, typeof value === "string" ? value : JSON.stringify(value));
const read = () => JSON.parse(readFileSync(target.configPath, "utf8")) as Record<string, unknown> & { groupPolicies: Record<string, GroupPolicyEntry> };
const state = (key = GROUP, several = false) => { const file = readConfigFile(target.configPath)!; return groupPolicyState(file, key, target.config, placesForFile(target.config, file), several); };
const save = (entry: GroupPolicyEntry, more: Partial<Parameters<typeof saveGroupPolicy>[2]> = {}) => saveGroupPolicy(target, GROUP, { rev: state().rev, entry, accepted: [], ...more });

beforeEach(() => {
  realHome = process.env.HOME;
  root = realpathSync.native(mkdtempSync(join(realpathSync.native(tmpdir()), "tomo-policy-edit-")));
  home = join(root, "home");
  process.env.HOME = home;
  mkdirSync(join(home, ".tomo", "workspace", "memory", "private"), { recursive: true });
  target = { configPath: join(home, ".tomo", "config.json"), backupPath: join(home, ".tomo", "config.json.bak"), config: { tomoHome: join(home, ".tomo"), workspaceDir: join(home, ".tomo", "workspace") } };
});
afterEach(() => { if (realHome === undefined) delete process.env.HOME; else process.env.HOME = realHome; rmSync(root, { recursive: true, force: true }); });

describe("a save", () => {
  it("changes the one entry, keeps every other field as it was, and leaves a backup", () => {
    at("garden");
    const before = { telegram: { token: "synthetic" }, unknownKey: [1, { a: null }], groupPolicies: { [OTHER]: { shell: "off" } }, groupSandbox: { groups: { "telegram:-3": { extraRead: ["~/x"] } } } };
    put(before);
    expect(save({ files: { write: ["~/garden"] } })).toEqual({ ok: true, entry: { files: { write: ["~/garden"] } } });
    expect(read()).toEqual({ ...before, groupPolicies: { ...before.groupPolicies, [GROUP]: { files: { write: ["~/garden"] } } } });
    expect(JSON.parse(readFileSync(target.backupPath, "utf8"))).toEqual(before);
  });

  it("is refused when the group's settings changed since the page read them, whoever changed them, and not when another group's did", () => {
    at("a"); at("b");
    put({ groupPolicies: { [GROUP]: { files: { read: ["~/a"] } } } });
    const { rev } = state();
    put({ groupPolicies: { [GROUP]: { files: { read: ["~/a"] } }, [OTHER]: { shell: "off" } } });
    expect(save({ files: { read: ["~/b"] } }, { rev })).toMatchObject({ ok: true });
    // The same page again, and one that did not see a grant, or an older setting.
    const text = readFileSync(target.configPath, "utf8");
    expect(save({ outside: "refuse" }, { rev })).toEqual({ ok: false, error: "changed" });
    expect(readFileSync(target.configPath, "utf8")).toBe(text);
    for (const change of [
      { groupPolicies: { [GROUP]: { files: { read: ["~/b"] }, grants: { "G-ABCDEF": { path: "~/b", access: "read" } } } } },
      { groupPolicies: { [GROUP]: { files: { read: ["~/b"] } } }, groupShellAllowlist: [GROUP] },
      { groupPolicies: { [GROUP]: { files: { read: ["~/b"] } } }, groupFullAccess: [GROUP] },
    ]) {
      put({ groupPolicies: { [GROUP]: { files: { read: ["~/b"] } } } });
      const seen = state().rev;
      put(change);
      expect(save({}, { rev: seen })).toEqual({ ok: false, error: "changed" });
    }
  });

  it("is judged by the real disk, and each problem names its setting and directory", () => {
    at("garden"); at("dotfiles");
    symlinkSync(join(home, ".tomo", "workspace", "memory", "private"), join(home, "innocent"));
    symlinkSync(join(home, "garden"), join(home, "linked"));
    writeFileSync(join(home, "dotfiles", "zshrc"), "");
    symlinkSync(join(home, "dotfiles", "zshrc"), join(home, ".zshrc"));
    const before = { groupPolicies: { [GROUP]: {} } };
    put(before);
    // Nothing is wrong with any of it as typed, which is all the page can see.
    const entry: GroupPolicyEntry = { files: { read: ["~/innocent"], write: ["~/dotfiles"], deny: ["~/linked"] } };
    expect(groupPolicyProblems(entry)).toEqual([]);
    const result = save(entry);
    expect(result).toMatchObject({ ok: false, error: "invalid" });
    expect((result as { problems: Array<{ code: string; settings: string[]; path?: string }> }).problems.map((p) => [p.code, p.settings[0], p.path])).toEqual([
      ["path_closed", "files.read", "~/innocent"], ["write_runs_later", "files.write", "~/dotfiles"], ["deny_through_link", "files.deny", "~/linked"]]);
    expect(read()).toEqual(before);
    expect(existsSync(target.backupPath)).toBe(false);
  });

  it("that opens something big is refused until the owner said yes to exactly that; a folder is not such a thing", () => {
    at("garden");
    put({ mcpServers: { mail: { command: "x" } } });
    expect(save({ files: { write: ["~/garden"], read: ["~/Documents"] } })).toMatchObject({ ok: true });
    const wider: Array<[GroupPolicyEntry, unknown[]]> = [
      [{ mcpServers: ["mail", "weather"] }, [{ kind: "server", name: "mail" }, { kind: "server", name: "weather" }]],
      [{ privateMemory: "not-loaded", localhost: true }, [{ kind: "memory" }, { kind: "localhost" }]],
      [{ preset: "unsandboxed" }, [{ kind: "mac" }]],
      [{ preset: "owner" }, [{ kind: "me" }]],
      [{ shell: "unsandboxed", apps: true, localhost: true, privateMemory: "not-loaded" }, [{ kind: "mac" }]],
      [{ subsessions: true }, [{ kind: "subsessions" }]],
      [{ preset: "unsandboxed", subsessions: true }, [{ kind: "mac" }, { kind: "subsessions" }]],
    ];
    for (const [entry, openings] of wider) {
      expect(save(entry), JSON.stringify(entry)).toEqual({ ok: false, error: "confirm", openings });
      expect(save(entry, { accepted: [{ kind: "server", name: "other" }, { kind: "server", name: "mail" }] }), JSON.stringify(entry)).toEqual({ ok: false, error: "confirm", openings });
    }
    expect(save(wider[0]![0], { accepted: wider[0]![1] as never })).toMatchObject({ ok: true });
    // What it has already is not asked again, nor is taking away.
    expect(save({ mcpServers: ["mail"], shell: "off" })).toMatchObject({ ok: true });
    expect(save({})).toMatchObject({ ok: true });
  });

  it("asks for the sub-session tools on any level but the owner's, which has them, and keeps them across a level change", () => {
    put({ groupPolicies: { [GROUP]: { preset: "unsandboxed" } } });
    expect(save({ preset: "unsandboxed", subsessions: true })).toEqual({ ok: false, error: "confirm", openings: [{ kind: "subsessions" }] });
    expect(save({ preset: "unsandboxed", subsessions: true }, { accepted: [{ kind: "subsessions" }] })).toMatchObject({ ok: true });
    expect(read().groupPolicies[GROUP]).toEqual({ preset: "unsandboxed", subsessions: true });
    expect(state().entry).toEqual({ preset: "unsandboxed", subsessions: true });
    // Back to the first level with them on: nothing new is opened.
    expect(save({ subsessions: true })).toMatchObject({ ok: true });
    expect(save({ preset: "owner" })).toEqual({ ok: false, error: "confirm", openings: [{ kind: "me" }] });
    // Off is never asked, and is written as nothing.
    expect(save({ subsessions: false })).toMatchObject({ ok: true });
    expect(read().groupPolicies[GROUP]).toEqual({});
  });

  it("keeps the record of every Always allow whose folder stays, with its access now, and drops the others", () => {
    at("a"); at("b");
    const grants = { "G-AAAAAA": { path: "~/a", access: "read" as const, requestId: "r1", at: "t" }, "G-BBBBBB": { path: "~/b", access: "read" as const } };
    put({ groupPolicies: { [GROUP]: { files: { read: ["~/a", "~/b"] }, grants } } });
    expect(state().entry).toEqual({ files: { read: ["~/a", "~/b"] } });
    expect(save({ files: { write: ["~/a"] } })).toMatchObject({ ok: true });
    expect(read().groupPolicies[GROUP]).toEqual({ files: { write: ["~/a"] }, grants: { "G-AAAAAA": { path: "~/a", access: "write", requestId: "r1", at: "t" } } });
  });

  it("a group on work keeps it and is never wider for an edit; a group's reset entry stays, with its limits", () => {
    at("a");
    put({ groupPolicies: { [GROUP]: { preset: "work", files: { write: ["~/a"] } } } });
    const { entry } = state();
    expect(entry).toEqual({ preset: "work", files: { write: ["~/a"] } });
    expect(save({ ...entry, outside: "refuse" })).toMatchObject({ ok: true });
    expect(policySettings(read().groupPolicies[GROUP]!)).toEqual({ ...policySettings({ files: { write: ["~/a"] } }), outside: "refuse" });
    expect(save({ preset: "work" })).toMatchObject({ ok: false, error: "invalid", problems: [{ code: "work_needs_directory" }] });
    expect(save({})).toMatchObject({ ok: true });
    expect(read().groupPolicies).toEqual({ [GROUP]: {} });
  });

  it("is written as its level and what differs from it, so that no later edit falls back to an open value", () => {
    put({ groupPolicies: { [GROUP]: { privateMemory: "not-loaded" } } });
    expect(save({ preset: "unsandboxed", shell: "sandboxed", apps: false, localhost: false })).toMatchObject({ ok: true });
    expect(read().groupPolicies[GROUP]).toEqual({ privateMemory: "not-loaded" });
  });

  it("is refused on a file that cannot be read, which is left as it is", () => {
    put("{ not json");
    expect(saveGroupPolicy(target, GROUP, { rev: "0".repeat(32), entry: {}, accepted: [] })).toEqual({ ok: false, error: "config_unreadable" });
    expect(readFileSync(target.configPath, "utf8")).toBe("{ not json");
    put({ groupPolicies: [] });
    expect(saveGroupPolicy(target, GROUP, { rev: state().rev, entry: {}, accepted: [] })).toEqual({ ok: false, error: "config_unreadable" });
  });

  it("never replaces an entry it cannot read, whose limits the page could not show, nor makes a file out of nothing", () => {
    for (const older of [{}, { groupFullAccess: [GROUP] }]) {
      const before = { ...older, groupPolicies: { [GROUP]: { shell: "off", files: { denied: ["~/x"] } } } };
      put(before);
      expect(state()).toMatchObject({ unreadable: true, problems: [{ code: "shape", settings: ["files.read"] }] });
      expect(save({})).toEqual({ ok: false, error: "unreadable" });
      expect(read()).toEqual(before);
    }
    put({});
    const { rev } = state();
    rmSync(target.configPath);
    expect(save({}, { rev })).toEqual({ ok: false, error: "config_unreadable" });
    expect(existsSync(target.configPath)).toBe(false);
  });

  it("reads the file under the config lock: what another writer left while it waited is seen", () => {
    at("a");
    const granted = { groupPolicies: { [GROUP]: { files: { read: ["~/a"] } } } };
    put({ groupPolicies: { [GROUP]: {} } });
    lock.beforeHeld = () => put(granted);
    expect(save({ shell: "off" })).toEqual({ ok: false, error: "changed" });
    expect(read()).toEqual(granted);
    put({ groupShellAllowlist: [GROUP] });
    const shown = state();
    lock.beforeHeld = () => put({});
    expect(moveGroupPolicy(target, GROUP, { rev: shown.rev, move: shown.move!.id }, false)).toEqual({ ok: false, error: "changed" });
    expect(read()).toEqual({});
  });

  it("goes through beside another group's broken entry, so two broken ones can be mended one by one", () => {
    put({ groupPolicies: { [GROUP]: { apps: true }, [OTHER]: { apps: true } } });
    expect(state().problems.length).toBeGreaterThan(0);
    expect(save({})).toMatchObject({ ok: true });
    expect(read().groupPolicies).toEqual({ [GROUP]: {}, [OTHER]: { apps: true } });
  });
});

describe("the entry a page edits", () => {
  const values = { preset: [undefined, "sandboxed", "work", "unsandboxed", "owner"], shell: [undefined, "off", "sandboxed", "unsandboxed"], localhost: [undefined, true, false], apps: [undefined, true, false],
    privateMemory: [undefined, "blocked", "not-loaded"], outside: [undefined, "ask", "refuse"], files: [undefined, { write: ["/data/a"] }], subsessions: [undefined, true, false] } as const;
  it("means the same as the one written, and a setting left out of it is never an open one", () => {
    let usable = 0;
    const walk = (names: Array<keyof typeof values>, entry: GroupPolicyEntry): void => {
      const [name, ...rest] = names;
      if (name) { for (const value of values[name]) walk(rest, value === undefined ? entry : { ...entry, [name]: value }); return; }
      if (groupPolicyProblems(entry).length) return;
      usable++;
      const plain = canonicalPolicy(entry);
      expect(policySettings(plain), JSON.stringify(entry)).toEqual(policySettings(entry));
      expect(groupPolicyProblems(plain), JSON.stringify(entry)).toEqual([]);
      if (policySettings(entry).shell === "unsandboxed") return;
      for (const key of ["localhost", "apps", "privateMemory", "subsessions"] as const) {
        const without = { ...plain }; delete without[key];
        expect(policyOpenings(plain, without), `${JSON.stringify(entry)} without ${key}`).toEqual([]);
      }
    };
    walk(Object.keys(values) as Array<keyof typeof values>, {});
    expect(usable).toBeGreaterThan(50);
  });
});

describe("a move from the older settings", () => {
  const move = (several = false, more: Partial<{ rev: string; move: string }> = {}) => { const s = state(GROUP, several); return moveGroupPolicy(target, GROUP, { rev: s.rev, move: s.move!.id, ...more }, several); };

  it("says what changes, then takes the group out of the older settings and puts it here in one write", () => {
    at("reading"); at("bin"); at(".config", "gh"); at(".config", "fish");
    const grants = { "G-AAAAAA": { path: "~/reading", access: "write" }, "G-BBBBBB": { path: "~/gone", access: "read" } };
    put({ keep: 1, groupShellAllowlist: [OTHER, GROUP], groupSandbox: { other: true, groups: { [OTHER]: { extraRead: ["~/z"] },
      [GROUP]: { extraRead: ["~/.config", "~/.tomo"], extraWrite: ["~/reading", "~/bin"], unsandboxed: false, grants } } } });
    const shown = state(GROUP, true);
    expect(shown).toMatchObject({ source: "older", entry: { files: { read: ["~/.config", "~/.tomo"], write: ["~/reading", "~/bin"] } } });
    expect(shown.move!.entry).toEqual({ files: { read: ["~/bin", "~/.config"], write: ["~/reading"] } });
    expect(shown.move!.changes).toEqual([{ kind: "readOnly", path: "~/bin" }, { kind: "signIn", path: "~/.config/gh" }, { kind: "localPages" }, { kind: "handover" }]);
    expect(move(true)).toMatchObject({ ok: true });
    expect(read()).toEqual({ keep: 1, groupShellAllowlist: [OTHER], groupSandbox: { other: true, groups: { [OTHER]: { extraRead: ["~/z"] } } },
      groupPolicies: { [GROUP]: { files: { read: ["~/bin", "~/.config"], write: ["~/reading"] }, grants: { "G-AAAAAA": grants["G-AAAAAA"] } } } });
    expect(state()).toMatchObject({ source: "policy", problems: [] });
  });

  it("full trust and full access keep what they are; older folders beside full access are named", () => {
    put({ groupShellAllowlist: [GROUP] });
    expect(state().move).toMatchObject({ entry: { preset: "unsandboxed" }, changes: [{ kind: "localPagesShared" }] });
    put({ groupSandbox: { groups: { [GROUP]: { unsandboxed: true, extraWrite: ["~/x"] } } } });
    expect(state().move).toMatchObject({ entry: { preset: "unsandboxed" }, changes: [{ kind: "folderList" }, { kind: "localPagesShared" }] });
    put({ groupFullAccess: [GROUP], groupShellAllowlist: [GROUP] });
    expect(state().move).toMatchObject({ changes: [{ kind: "sharedTurns" }, { kind: "localPagesShared" }] });
    put({ groupFullAccess: [GROUP, OTHER], groupSandbox: { groups: { [GROUP]: { extraRead: ["~/x"] } } } });
    expect(state()).toMatchObject({ entry: { preset: "owner" }, move: { entry: { preset: "owner" }, changes: [{ kind: "sharedTurns" }, { kind: "localPagesShared" }] } });
    expect(move()).toMatchObject({ ok: true });
    expect(read()).toEqual({ groupFullAccess: [OTHER], groupSandbox: { groups: {} }, groupPolicies: { [GROUP]: { preset: "owner" } } });
  });

  it("full access with nothing beside it names only the local pages", () => {
    put({ groupFullAccess: [GROUP] });
    expect(state().move).toMatchObject({ entry: { preset: "owner" }, changes: [{ kind: "localPagesShared" }] });
  });

  it("leaves out silently what never gave anything, and drops a closed folder it could read", () => {
    at("kept");
    put({ groupSandbox: { groups: { [GROUP]: { extraWrite: ["~/.tomo/x"], extraRead: ["~/kept", "~/.ssh"] } } } });
    expect(state().move).toMatchObject({ entry: { files: { read: ["~/kept"] } }, changes: [{ kind: "dropped", path: "~/.ssh" }, { kind: "localPages" }] });
  });

  it("names a sign-in once, not again for a link inside it", () => {
    at(".config", "gh"); at(".config", "fish");
    symlinkSync(join(home, ".config", "fish"), join(home, ".config", "gh", "hosts"));
    put({ groupSandbox: { groups: { [GROUP]: { extraRead: ["~/.config"] } } } });
    expect(state().move!.changes).toEqual([{ kind: "signIn", path: "~/.config/gh" }, { kind: "localPages" }]);
  });

  it("names a program in the workspace, which the group could write before", () => {
    at(".tomo", "workspace", "tools");
    writeFileSync(join(home, ".tomo", "workspace", "tools", "run.sh"), "");
    put({ mcpServers: { x: { command: join(home, ".tomo", "workspace", "tools", "run.sh") } }, groupSandbox: { groups: { [GROUP]: {} } } });
    expect(state().move!.changes).toEqual([{ kind: "readOnly", path: "~/.tomo/workspace/tools" }, { kind: "localPages" }]);
  });

  it("is refused when the disk or the file makes it another move than the one shown; a plain save never moves a group", () => {
    at("reading");
    put({ groupSandbox: { groups: { [GROUP]: { extraWrite: ["~/reading"] } } } });
    const shown = state();
    rmSync(join(home, "reading"), { recursive: true });
    symlinkSync(join(home, ".tomo", "workspace", "memory", "private"), join(home, "reading"));
    expect(moveGroupPolicy(target, GROUP, { rev: shown.rev, move: shown.move!.id }, false)).toEqual({ ok: false, error: "changed" });
    expect(save({})).toEqual({ ok: false, error: "older" });
    put({ groupSandbox: { groups: { [GROUP]: { extraWrite: ["~/reading"], unsandboxed: true } } } });
    expect(moveGroupPolicy(target, GROUP, { rev: shown.rev, move: shown.move!.id }, false)).toEqual({ ok: false, error: "changed" });
    expect(read()).not.toHaveProperty("groupPolicies");
  });

  it("a group named in both, which no start accepts, is settled by a save, which asks for all it opens", () => {
    put({ groupSandbox: { groups: { [GROUP]: {} } }, groupFullAccess: [GROUP], groupPolicies: { [GROUP]: { preset: "owner" } } });
    expect(state()).toMatchObject({ source: "policy", entry: { preset: "owner" }, problems: [{ code: "named_twice" }] });
    expect(state()).not.toHaveProperty("move");
    expect(moveGroupPolicy(target, GROUP, { rev: state().rev, move: "0".repeat(32) }, false)).toEqual({ ok: false, error: "changed" });
    expect(save({ preset: "owner" })).toEqual({ ok: false, error: "confirm", openings: [{ kind: "me" }] });
    expect(save({ shell: "off" })).toMatchObject({ ok: true });
    expect(read()).toEqual({ groupSandbox: { groups: {} }, groupFullAccess: [], groupPolicies: { [GROUP]: { shell: "off" } } });
  });

  it("writes nothing the next start could not read", () => {
    put({ groupSandbox: { groups: { [GROUP]: { extraRead: Array.from({ length: 201 }, (_, i) => `~/d${i}`) } } } });
    const before = read();
    expect(move()).toMatchObject({ ok: false, error: "invalid", problems: [{ code: "shape", settings: ["files.read"] }] });
    expect(read()).toEqual(before);
  });

  it("names the setting a malformed new key is under, not the preset", () => {
    for (const [entry, setting] of [[{ tomoTools: { deny: "send_message" } }, "tomoTools"], [{ fileWrite: "no" }, "fileWrite"], [{ memory: { visible: "work" } }, "memory"], [{ budget: { dailyUsd: "5" } }, "budget"], [{ model: 5 }, "model"]] as const) {
      put({ groupPolicies: { [GROUP]: entry } });
      expect(state().problems, setting).toMatchObject([{ code: "shape", settings: [setting] }]);
    }
  });

  it("takes nothing out of older settings it cannot read", () => {
    const before = { groupSandbox: { groups: { [GROUP]: { extraRead: "~/books" } } } };
    put(before);
    expect(state()).toMatchObject({ source: "older", unreadable: true });
    expect(state()).not.toHaveProperty("move");
    expect(moveGroupPolicy(target, GROUP, { rev: state().rev, move: "0".repeat(32) }, false)).toEqual({ ok: false, error: "unreadable" });
    expect(read()).toEqual(before);
  });

  it("an odd Always allow record does not cost the others", () => {
    at("a");
    put({ groupSandbox: { groups: { [GROUP]: { extraRead: ["~/a"], grants: { "G-AAAAAA": { path: "~/a", access: "read", extra: 1 }, "G-BBBBBB": { path: "~/gone", access: "read" } } } } } });
    expect(move()).toMatchObject({ ok: true });
    expect(read().groupPolicies[GROUP]!.grants).toEqual({ "G-AAAAAA": { path: "~/a", access: "read" } });
  });
});

describe("through the Agent", () => {
  let agent: InstanceType<typeof Agent>;
  afterEach(async () => { await agent?.stop(); });
  const file = () => JSON.parse(readFileSync(agentEnv.configFilePath, "utf8")) as { groupPolicies: Record<string, GroupPolicyEntry> };
  const saveFile = (value: unknown) => writeFileSync(agentEnv.configFilePath, JSON.stringify(value));
  async function boot(policies: Record<string, GroupPolicyEntry>) {
    resetConfig({ identities: [ownerIdentity("alex", { telegram: "12345" })], groupPolicies: structuredClone(policies), groupSandbox: { groups: {} }, groupShellAllowlist: [], groupFullAccess: [] });
    saveFile({ groupPolicies: policies });
    agent = new Agent();
    const tg = new MockChannel("telegram"); tg.sendIds = true;
    agent.addChannel(tg);
    mockSdk.responseFn = () => "ok";
    await tg.simulateMessage(makeMsg({ chatId: "12345", text: "hello" }));
    await tg.simulateMessage(makeMsg({ chatId: "-100271", isGroup: true, isMentioned: true, senderName: "Member", text: "hello" }));
    await drainQueue(agent);
    return agent.groupPolicyPage;
  }
  const one = async (web: InstanceType<typeof Agent>["groupPolicyPage"]) => (await web.view()).groups.find((g) => g.id === webSessionId(GROUP))!;

  it("lists the groups with a conversation and those only the file names, never the owner's chat, and no key but in an id", async () => {
    const web = await boot({ [OTHER]: { preset: "owner" } });
    saveFile({ groupPolicies: { [OTHER]: { preset: "owner" } }, groupFullAccess: ["dm:alex"] });
    const view = await web.view();
    expect(view.groups.map((g) => [g.id, g.source, g.channel, g.tail])).toEqual([[webSessionId(GROUP), "none", "telegram", "0271"], [webSessionId(OTHER), "policy", "telegram", "0272"]]);
    expect(JSON.stringify(view)).not.toContain("-10027");
  });

  it("a save counts from the next look, without a restart; the owner's equal waits for one", async () => {
    const web = await boot({});
    const dir = join(home, "garden"); mkdirSync(dir);
    expect(web.save(webSessionId(GROUP), { rev: (await one(web)).rev, entry: { files: { write: [dir] } }, accepted: [] })).toEqual({ ok: true, inForce: true });
    expect(mockConfig.groupPolicies).toEqual({ [GROUP]: { files: { write: [dir] } } });
    expect((await one(web)).restart).toBe(null);
    expect(web.save(webSessionId(GROUP), { rev: (await one(web)).rev, entry: { preset: "owner" }, accepted: [{ kind: "me" }] })).toMatchObject({ ok: true });
    expect(await one(web)).toMatchObject({ entry: { preset: "owner" }, restart: "access" });
  });

  it("an Always allow and the page at once: the page's save is refused, and the grant stays", async () => {
    const web = await boot({ [GROUP]: {} });
    const dir = join(root, "asked"); mkdirSync(dir);
    const { rev } = await one(web);
    const tools = (createTomoInternalMcpServer(agent.toolPorts, GROUP) as unknown as { tools: Array<{ name: string; handler: (args: unknown, extra: unknown) => Promise<{ content: Array<{ text: string }> }> }> }).tools;
    const { id } = JSON.parse((await tools.find((t) => t.name === "request_permission")!.handler({ path: dir, access: "read", reason: "x" }, {})).content[0]!.text) as { id: string };
    expect(agent.permissionBroker.decide(id, "always", "web")).toMatchObject({ ok: true });
    const granted = file();
    expect(web.save(webSessionId(GROUP), { rev, entry: { shell: "off" }, accepted: [] })).toEqual({ ok: false, error: "changed" });
    expect(file()).toEqual(granted);
    // Read again, the save goes through, and the grant can still be revoked by its id.
    const now = await one(web);
    expect(web.save(webSessionId(GROUP), { rev: now.rev, entry: { ...now.entry, shell: "off" }, accepted: [] })).toMatchObject({ ok: true });
    const [grantId] = Object.keys(file().groupPolicies[GROUP]!.grants!);
    expect(agent.permissionBroker.revokeGrant(grantId!, "web")).toMatchObject({ ok: true, path: dir });
    expect(file().groupPolicies[GROUP]!.shell).toBe("off");
  });

  it("an unknown id, the owner's own conversation included, changes nothing", async () => {
    const web = await boot({ [GROUP]: {} });
    const before = file();
    for (const id of [webSessionId("dm:alex"), webSessionId("telegram:-9")]) expect(web.save(id, { rev: (await one(web)).rev, entry: {}, accepted: [] })).toEqual({ ok: false, error: "not_found" });
    expect(file()).toEqual(before);
  });

  it("saved beside another group's mistake, it says that nothing of the file is in force", async () => {
    const web = await boot({});
    saveFile({ groupPolicies: { [OTHER]: { apps: true } } });
    const shown = await web.view();
    expect(shown).toMatchObject({ readable: true, inForce: false });
    expect(shown.problems[0]).toContain("apps");
    expect(JSON.stringify(shown)).not.toContain(OTHER);
    expect(web.save(webSessionId(GROUP), { rev: (await one(web)).rev, entry: { shell: "off" }, accepted: [] })).toEqual({ ok: true, inForce: false });
    expect(mockConfig.groupPolicies).toEqual({});
    writeFileSync(agentEnv.configFilePath, "{");
    expect(await web.view()).toEqual({ readable: false, inForce: false, problems: [], groups: [], servers: [] });
  });

  it("the servers it offers: the file's, the workspace's and what sessions report; one the CLI finds waits for a restart", async () => {
    const web = await boot({ [GROUP]: {} });
    saveFile({ mcpServers: { mail: { command: "x" } }, groupPolicies: { [GROUP]: { mcpServers: ["mail", "maps"] } } });
    mkdirSync(mockConfig.workspaceDir, { recursive: true });
    writeFileSync(join(mockConfig.workspaceDir, ".mcp.json"), JSON.stringify({ mcpServers: { maps: { command: "x" } } }));
    try {
      expect((await web.view()).servers).toEqual([{ name: "mail", from: "config" }, { name: "maps", from: "project" }]);
      expect((await one(web)).restart).toBe("servers");
      saveFile({ mcpServers: { mail: { command: "x" } }, groupPolicies: { [GROUP]: { mcpServers: ["mail"] } } });
      expect((await one(web)).restart).toBe(null);
      // With full trust it has them all, so the same one waits.
      saveFile({ groupPolicies: { [GROUP]: { preset: "unsandboxed" } } });
      expect((await one(web)).restart).toBe("servers");
    } finally { rmSync(join(mockConfig.workspaceDir, ".mcp.json")); }
  });
});
