import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { networkInterfaces } from "node:os";
import { join } from "node:path";

// `groupPolicies` through the Agent: when an edit counts and what the owner is
// told, "Always allow" and its revoke, refusing instead of asking, and turns
// and tasks that are not one group's alone. The settings themselves:
// tests/group-policies-sandbox.test.ts; the check: tests/group-policy-config.test.ts.

vi.mock("node:fs", async (importOriginal) =>
  (await import("./helpers/sandbox-exec.js")).fsWithSandboxPresence(await importOriginal()));
vi.mock("../src/config.js", async () => (await import("./helpers/agent-mocks.js")).configModuleMock());
vi.mock("../src/workspace/index.js", async () => (await import("./helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("./helpers/agent-mocks.js")).sdkModuleMock());
vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());

import { Agent, agentInternals, MockChannel, drainQueue, installAgentTestHooks, makeMsg, mockConfig, mockSdk, ownerIdentity, resetConfig, waitFor } from "./helpers/agent-harness.js";
import { agentEnv } from "./helpers/agent-mocks.js";
import { sandboxPresence } from "./helpers/sandbox-exec.js";
import { OUTER_TMPDIR_ENV } from "./setup/run-temp-root.js";
import { createTomoInternalMcpServer } from "../src/mcp/internal-server.js";
import { PERMISSION_NOT_ASKED } from "../src/mcp/permission-tools.js";
import { SANDBOX_EXEC_PATH, SANDBOX_SHELL_PATH } from "../src/agent/bash-sandbox.js";
import { MIXED_AUDIENCE_KEY } from "../src/agent/audience.js";
import { startGroupPolicies } from "../src/config-group-policies.js";
import { placesFor } from "../src/permissions/policy-places.js";
import { leadsToThisMachine } from "../src/agent/local-address.js";
import type { GroupPolicyEntry } from "../src/permissions/policy-config.js";

installAgentTestHooks();

const DM = "dm:alex";
const OWNER_CHAT = "12345";
const GROUP_CHAT = "-100271";
const GROUP = `telegram:${GROUP_CHAT}`;
const OTHER = "telegram:-100272";

type AgentInstance = InstanceType<typeof Agent>;
type SdkTool = { name: string; handler: (args: Record<string, unknown>, extra: unknown) => Promise<{ content: Array<{ text: string }>; isError?: boolean }> };
type Hook = (input: unknown, id: string | undefined, ctx: { signal: AbortSignal }) => Promise<{ hookSpecificOutput?: { permissionDecision?: string; updatedInput?: { command?: string } } } | undefined>;

// Not in the checkout (Tomo's own program directory) nor in the temp dir, which is every group's.
// The machine's temp dir (see OUTER_TMPDIR_ENV), not `tmpdir()`: a run started with no TMPDIR
// has that under /tmp, which stays every group's whatever TMPDIR says below.
let root: string;
let A: string;
let B: string;
let realTmp: string | undefined;
const started = new Set<AgentInstance>();
beforeEach(() => {
  realTmp = process.env.TMPDIR;
  root = realpathSync.native(mkdtempSync(join(process.env[OUTER_TMPDIR_ENV]!, "tomo-policies-agent-")));
  process.env.TMPDIR = join(root, "tmp");
  [A, B] = [join(root, "a"), join(root, "b")];
  for (const dir of [A, B, join(A, "keys"), join(root, "tmp")]) mkdirSync(dir, { recursive: true });
  for (const file of [join(A, "f.txt"), join(A, "keys", "k.txt"), join(B, "f.txt")]) writeFileSync(file, "x");
  sandboxPresence.reset();
  sandboxPresence.pretend(SANDBOX_EXEC_PATH, SANDBOX_SHELL_PATH);
});
afterEach(async () => {
  for (const agent of started) await agent.stop();
  started.clear();
  if (realTmp === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = realTmp;
  rmSync(root, { recursive: true, force: true });
});

const registry = (agent: AgentInstance) => agentInternals(agent).turnScope.turnAudiences;
const toolsOf = (agent: AgentInstance, key: string) => (createTomoInternalMcpServer(agent.toolPorts, key) as unknown as { tools: SdkTool[] }).tools;
const call = async (agent: AgentInstance, key: string, name: string, args: Record<string, unknown>) => toolsOf(agent, key).find((t) => t.name === name)!.handler(args, {});

/** The file, as the owner saves it. */
const save = (value: unknown) => writeFileSync(agentEnv.configFilePath, typeof value === "string" ? value : JSON.stringify(value));
const file = () => JSON.parse(readFileSync(agentEnv.configFilePath, "utf8")) as { groupPolicies: Record<string, GroupPolicyEntry>; groupSandbox?: { groups: Record<string, unknown> } };

async function boot(policies: Record<string, GroupPolicyEntry> = {}, groupFullAccess: string[] = []) {
  resetConfig({ identities: [ownerIdentity("alex", { telegram: OWNER_CHAT })], groupPolicies: structuredClone(policies), groupSandbox: { groups: {} }, groupShellAllowlist: [], groupFullAccess });
  save({ groupPolicies: policies });
  const agent = new Agent();
  started.add(agent);
  const tg = new MockChannel("telegram");
  tg.sendIds = true;
  agent.addChannel(tg);
  mockSdk.responseFn = () => "ok";
  await tg.simulateMessage(makeMsg({ chatId: OWNER_CHAT, text: "hello" }));
  await tg.simulateMessage(makeMsg({ chatId: GROUP_CHAT, isGroup: true, isMentioned: true, senderName: "Member", text: "hello" }));
  await drainQueue(agent);
  tg.sent.length = 0;
  return { agent, tg };
}

it("web fetches: with localhost off none of this machine's addresses, whatever the name; with it on, or with no policy, as ever", async () => {
  await boot({ [GROUP]: {} });
  const fetches = async (url: unknown, tool = "WebFetch") => await judge(GROUP, tool, { url, prompt: "x" }) !== "deny";
  for (const url of ["http://127.0.0.1:1/", "https://localhost/", "localhost:3000", "http://[::1]/", "http://[::ffff:127.0.0.1]/", "http://0.0.0.0/", "http://2130706433/", "http://127.1/", "http://x.localhost./", "", 5, "http://no-such-host.invalid/"]) {
    expect(await fetches(url), String(url)).toBe(false);
  }
  expect(await fetches("https://93.184.216.34/")).toBe(true);
  expect(await fetches("https://93.184.216.34/", "webfetch")).toBe(false);
  save({ groupPolicies: { [GROUP]: { localhost: true, privateMemory: "not-loaded" } } });
  expect([await fetches("http://127.0.0.1:1/"), await fetches("http://127.0.0.1:1/", "webfetch")]).toEqual([true, true]);
  save({});
  expect([await fetches("http://127.0.0.1:1/"), await fetches("http://127.0.0.1:1/", "webfetch")]).toEqual([true, true]);
});

it("a name is looked up, and every address it has is judged", async () => {
  expect(await leadsToThisMachine("https://a.example/", async () => ["93.184.216.34", "127.0.0.1"])).toBe(true);
  expect(await leadsToThisMachine("https://a.example/", async () => ["93.184.216.34"])).toBe(false);
  expect(await leadsToThisMachine("https://a.example/", async () => [])).toBe(true);
  for (const own of Object.values(networkInterfaces()).flat()) {
    expect(await leadsToThisMachine("https://a.example/", async () => [own!.address]), own!.address).toBe(true);
  }
});

async function judge(key: string, tool_name: string, tool_input: Record<string, unknown>): Promise<"deny" | { command?: string }> {
  const options = mockSdk.optionsBySession.filter((o) => o.sessionKey === key).at(-1)!.options as unknown as { hooks: { PreToolUse: Array<{ hooks: Hook[] }> } };
  let command: string | undefined;
  for (const entry of options.hooks.PreToolUse) for (const hook of entry.hooks) {
    const out = (await hook({ hook_event_name: "PreToolUse", tool_name, tool_input }, "t1", { signal: new AbortController().signal }))?.hookSpecificOutput;
    if (out?.permissionDecision === "deny") return "deny";
    command = out?.updatedInput?.command ?? command;
  }
  return { command };
}
const shell = async (key = GROUP) => {
  const r = await judge(key, "Bash", { command: "true" });
  return r === "deny" ? "none" : r.command === undefined ? "unsandboxed" : "sandboxed";
};
const reads = async (path: string, key = GROUP) => await judge(key, "Read", { file_path: path }) !== "deny";
const toOwner = (tg: MockChannel) => tg.sent.filter((m) => m.chatId === OWNER_CHAT).map((m) => String(m.text));

describe("an edit of the file", () => {
  it("counts from the next tool call of a running session, each way", async () => {
    await boot();
    expect([await shell(), await reads(join(A, "f.txt"))]).toEqual(["sandboxed", false]);
    save({ groupPolicies: { [GROUP]: { files: { write: [A], deny: [join(A, "keys")] } } } });
    expect([await shell(), await reads(join(A, "f.txt")), await reads(join(A, "keys", "k.txt"))]).toEqual(["sandboxed", true, false]);
    save({ groupPolicies: { [GROUP]: { shell: "off" } } });
    expect([await shell(), await reads(join(A, "f.txt"))]).toEqual(["none", false]);
    save({ groupPolicies: { [GROUP]: { preset: "unsandboxed" } } });
    expect([await shell(), await reads(join(A, "f.txt"))]).toEqual(["unsandboxed", true]);
    save({});
    expect([await shell(), await reads(join(A, "f.txt"))]).toEqual(["sandboxed", false]);
  });

  it("that cannot be used keeps what was in force for every group, and the owner is told why, once", async () => {
    const { tg } = await boot({ [GROUP]: { shell: "off" } });
    const bad: unknown[] = [
      { groupPolicies: { [GROUP]: { apps: true } } },
      { groupPolicies: { [GROUP]: { files: { write: ["~/Library/LaunchAgents"] } } } },
      { groupPolicies: { [GROUP]: { files: { denny: [] } } } },
      { groupPolicies: null },
      { groupPolicies: { [GROUP]: { preset: "unsandboxed" } }, groupSandbox: { groups: { [GROUP]: { extraRead: [] } } } },
      // The older settings wait for it too: the file counts as a whole.
      { groupPolicies: { [OTHER]: { localhost: true } }, groupShellAllowlist: [GROUP] },
    ];
    for (const [i, value] of bad.entries()) {
      save(value);
      expect(await shell(), JSON.stringify(value)).toBe("none");
      expect(await shell()).toBe("none");
      await waitFor(() => expect(toOwner(tg)).toHaveLength(i + 1));
      expect(toOwner(tg).at(-1)).toContain("groupPolicies");
      save(`${JSON.stringify(value)}\n`); // saved again with the same mistake
      expect(await shell()).toBe("none");
    }
    expect(toOwner(tg)[0]).toMatch(/privateMemory "blocked".*apps true/);
    expect(tg.sent.every((m) => m.chatId === OWNER_CHAT)).toBe(true);
    expect(toOwner(tg)).toHaveLength(bad.length);
  });

  it("a limit that did not take because of another mistake in the file is told too", async () => {
    const { tg } = await boot();
    const off = { groupPolicies: { [GROUP]: { shell: "off" } } };
    for (const [i, value] of [{ ...off, groupSandbox: { groups: { [OTHER]: { extraRead: ["/"] } } } }, { ...off, groupShellAllowlist: null }, `${JSON.stringify(off)},`].entries()) {
      save(value);
      expect(await shell()).toBe("sandboxed");
      await waitFor(() => expect(toOwner(tg)).toHaveLength(i + 1));
    }
    // Nobody who does not use the setting hears about it.
    save({});
    expect(await shell()).toBe("sandboxed");
    save({ groupShellAllowlist: null });
    expect(await shell()).toBe("sandboxed");
    save("{");
    expect(await shell()).toBe("sandboxed");
    expect(toOwner(tg)).toHaveLength(3);
  });

  it("is judged with the programs the same file names", async () => {
    const { agent, tg } = await boot({ [GROUP]: {} });
    const withServer = { mcpServers: { x: { command: "node", args: [join(A, "server.js")] } } };
    save({ groupPolicies: { [GROUP]: { files: { write: [A] } } }, ...withServer });
    expect(await reads(join(A, "f.txt"))).toBe(false);
    await waitFor(() => expect(toOwner(tg)).toHaveLength(1));
    save({ groupPolicies: { [GROUP]: {} } });
    const asked = JSON.parse((await call(agent, GROUP, "request_permission", { path: A, access: "write", reason: "x" })).content[0].text) as { id: string };
    save({ groupPolicies: { [GROUP]: {} }, ...withServer });
    expect(agent.permissionBroker.decide(asked.id, "always", "web")).toMatchObject({ ok: false });
  });

  it("making a group the owner's equal, or no longer, waits for a restart, and the owner is told", async () => {
    const { agent, tg } = await boot({ [GROUP]: { files: { read: [A] } } });
    save({ groupPolicies: { [GROUP]: { preset: "owner" } } });
    // Until then: a group with no setting, not the old directories and not the owner's reach.
    expect([await shell(), await reads(join(A, "f.txt")), agent.toolPorts.access.isPrivateMemoryBarred(GROUP)]).toEqual(["sandboxed", false, true]);
    await waitFor(() => expect(toOwner(tg)).toHaveLength(1));
    expect(toOwner(tg)[0]).toMatch(/restart/);
  });

  it("moving a group from groupFullAccess to the preset changes nothing, and says nothing", async () => {
    const { agent, tg } = await boot({ [OTHER]: {} });
    mockConfig.groupFullAccess = [GROUP];
    save({ groupPolicies: { [OTHER]: {}, [GROUP]: { preset: "owner" } } });
    const turns = [registry(agent).begin(GROUP, [GROUP]), registry(agent).begin(GROUP, ["telegram:-100273"])];
    expect(await shell()).toBe("sandboxed");
    for (const id of turns) registry(agent).end(GROUP, id);
    expect((mockConfig.groupPolicies as Record<string, unknown>)[GROUP]).toEqual({ preset: "owner" });
    expect(toOwner(tg)).toEqual([]);
    // Then limited: it keeps the owner's access until a restart, which is told.
    save({ groupPolicies: { [OTHER]: {}, [GROUP]: { shell: "off" } } });
    const again = [registry(agent).begin(GROUP, [GROUP]), registry(agent).begin(GROUP, ["telegram:-100273"])];
    expect(await shell()).toBe("none");
    for (const id of again) registry(agent).end(GROUP, id);
    await waitFor(() => expect(toOwner(tg)).toHaveLength(1));
    expect(toOwner(tg)[0]).toMatch(/restart/);
    // The policy gone altogether: told as well (after a file that was fine).
    save({ groupPolicies: { [OTHER]: {}, [GROUP]: { preset: "owner" } } });
    const look = async () => {
      const ids = [registry(agent).begin(GROUP, [GROUP]), registry(agent).begin(GROUP, ["telegram:-100273"])];
      await shell();
      for (const id of ids) registry(agent).end(GROUP, id);
    };
    await look();
    save({ groupPolicies: { [OTHER]: {} } });
    await look();
    await waitFor(() => expect(toOwner(tg)).toHaveLength(2));
  });

  it("the same the other way: a group in force as the owner's equal stays so, but not on a turn another group steers", async () => {
    const { agent, tg } = await boot({ [GROUP]: { preset: "owner" } });
    mockConfig.groupFullAccess = [GROUP]; // config.ts adds it at a start
    expect([await shell(), agent.toolPorts.access.isPrivateMemoryBarred(GROUP)]).toEqual(["unsandboxed", false]);
    // Over to the older list: the same access, nothing to tell.
    save({ groupFullAccess: [GROUP] });
    const before = [registry(agent).begin(GROUP, [GROUP]), registry(agent).begin(GROUP, [OTHER])];
    expect(await shell()).toBe("sandboxed");
    for (const id of before) registry(agent).end(GROUP, id);
    expect(toOwner(tg)).toEqual([]);
    save({ groupPolicies: { [GROUP]: { shell: "off" } } });
    // The group's own turn, which no guard holds, is enough for the owner to be told.
    expect(await shell()).toBe("unsandboxed");
    await waitFor(() => expect(toOwner(tg)).toHaveLength(1));
    const turns = [registry(agent).begin(GROUP, [GROUP]), registry(agent).begin(GROUP, [OTHER])];
    expect(await shell()).toBe("none");
    for (const id of turns) registry(agent).end(GROUP, id);
    expect(agent.toolPorts.access.isPrivateMemoryBarred(GROUP)).toBe(false);
    await waitFor(() => expect(toOwner(tg)).toHaveLength(1));
    expect(toOwner(tg)[0]).toMatch(/restart/);
  });
});

describe("a start on a disk that changed", () => {
  const policies = () => ({ [GROUP]: { files: { read: [B], write: [A], deny: [join(A, "link")] } }, [OTHER]: { files: { read: [B] } } });
  /** As config.ts hands it on when `A/link` has become a link. */
  async function start() {
    symlinkSync(B, join(A, "link"));
    const raw = policies();
    const made = startGroupPolicies(raw, {}, placesFor(mockConfig as never, { deep: true, file: { groupPolicies: raw } }));
    if (!made.ok) throw new Error(made.problems.join("; "));
    const env = await boot(made.policies);
    mockConfig.groupPolicyStart = { withheld: made.withheld, raw: JSON.stringify(raw) };
    save({ groupPolicies: raw });
    return env;
  }

  it("closes the group whose deny cannot be held: no shell, no file, no attachment, nothing to ask; the others go on", async () => {
    const { agent } = await start();
    expect(await shell()).toBe("none");
    for (const path of [join(A, "f.txt"), join(B, "f.txt"), join(mockConfig.workspaceDir, "notes", "n.md"), "/etc/hosts"]) {
      expect(await reads(path), path).toBe(false);
      expect(await judge(GROUP, "Write", { file_path: path, content: "x" }), path).toBe("deny");
      expect(agentInternals(agent).sessionAccess.isAttachmentBarred(GROUP, path), path).toBe(true);
    }
    for (const tool of ["Grep", "Glob", "LS"]) expect(await judge(GROUP, tool, { path: A, pattern: "x" }), tool).toBe("deny");
    expect(agent.toolPorts.access.mayAskOwner(GROUP, GROUP)).toBe(false);
    expect(agent.toolPorts.access.barredGroupAccess("task:s99", "task:s99")).toMatchObject({ shell: "off", files: { deny: ["/"] } });
    // A turn it shares is as closed.
    const ids = [GROUP, OTHER].map((a) => registry(agent).begin(DM, [a]));
    expect([await shell(DM), await reads(join(B, "f.txt"), DM)]).toEqual(["none", false]);
    for (const id of ids) registry(agent).end(DM, id);
    // Nobody started this one; its own turn has to be looked at after the shared one.
    const own = registry(agent).begin(GROUP, [GROUP]);
    expect(await shell()).toBe("none");
    registry(agent).end(GROUP, own);
  });

  it("the owner is told which group, which directory and why, once, and not again by the reload of the same file", async () => {
    const { agent, tg } = await start();
    await agent.start();
    await waitFor(() => expect(toOwner(tg)).toHaveLength(1));
    expect(toOwner(tg)[0]).toContain(GROUP);
    expect(toOwner(tg)[0]).toContain(join(A, "link"));
    expect(toOwner(tg)[0]).toMatch(/goes through a link/);
    expect(await shell()).toBe("none");
    save({ groupPolicies: policies(), model: "x" }); // an edit of something else
    expect([await shell(), await reads(join(A, "f.txt"))]).toEqual(["none", false]);
    expect(toOwner(tg)).toHaveLength(1);
  });

  it("put back after an edit that opened it, the start's setting closes it again; the same setting with a new problem is refused", async () => {
    const { tg } = await start();
    save({ groupPolicies: { [GROUP]: { preset: "unsandboxed" } } });
    expect([await shell(), await reads(join(A, "f.txt"))]).toEqual(["unsandboxed", true]);
    save({ groupPolicies: policies() });
    expect([await shell(), await reads(join(A, "f.txt"))]).toEqual(["none", false]);
    expect(mockConfig.groupPolicies).toMatchObject({ [GROUP]: { closed: true }, [OTHER]: { files: { read: [B] } } });
    expect(toOwner(tg)).toEqual([]);
    // Another directory of it goes wrong: not what was told at the start.
    renameSync(B, join(root, "b2"));
    symlinkSync(join(root, "nowhere"), B);
    save({ groupPolicies: policies(), model: "x" });
    expect(await shell()).toBe("none");
    await waitFor(() => expect(toOwner(tg)).toHaveLength(1));
  });

  it("an edit not looked at yet counts before a revoke or an Always allow writes on top of it", async () => {
    const { agent, tg } = await start();
    const grants = { "G-AAAAAA": { path: B, access: "read" as const } };
    const withGrant = { ...policies(), [OTHER]: { files: { read: [B] }, grants } };
    mockConfig.groupPolicyStart.raw = JSON.stringify(withGrant);
    for (const act of ["revoke", "always"] as const) {
      save({ groupPolicies: { ...withGrant, [GROUP]: { preset: "unsandboxed" } } });
      expect(await shell()).toBe("unsandboxed");
      const asked = JSON.parse((await call(agent, OTHER, "request_permission", { path: A, access: "read", reason: "x" })).content[0].text) as { id: string };
      save({ groupPolicies: withGrant }); // undone, and no tool call since
      if (act === "revoke") agent.permissionBroker.revokeGrant("G-AAAAAA", "web");
      else agent.permissionBroker.decide(asked.id, "always", "web");
      expect(await shell(), act).toBe("none");
      agent.permissionBroker.decide(asked.id, "deny", "web");
      await drainQueue(agent);
    }
    expect(tg.sent.length).toBeGreaterThan(0);
  });

  it("with many, the closed ones are told first, and how many more there are", async () => {
    const { agent, tg } = await boot();
    mockConfig.groupPolicyStart = { raw: "x", withheld: [...Array.from({ length: 12 }, (_, i) => ({ groupKey: `telegram:-9${i}`, message: `m${i}`, closed: false })), { groupKey: OTHER, message: "last", closed: true }] };
    await agent.start();
    await waitFor(() => expect(toOwner(tg)).toHaveLength(1));
    expect(toOwner(tg)[0]).toMatch(new RegExp(`:\\n${OTHER}: last\\..*no shell`));
    expect(toOwner(tg)[0]).toMatch(/and 3 more/);
  });

  it("a running Tomo still refuses such an edit whole, and an Always allow with it", async () => {
    const { agent, tg } = await start();
    save({ groupPolicies: { ...policies(), [OTHER]: { files: { read: [A] } } } });
    expect(await shell()).toBe("none");
    await waitFor(() => expect(toOwner(tg)).toHaveLength(1));
    expect(mockConfig.groupPolicies).toMatchObject({ [OTHER]: { files: { read: [B] } } });
    const asked = JSON.parse((await call(agent, OTHER, "request_permission", { path: A, access: "read", reason: "x" })).content[0].text) as { id: string };
    expect(agent.permissionBroker.decide(asked.id, "always", "web")).toMatchObject({ ok: false });
    // Put right and saved: in force at once.
    rmSync(join(A, "link"));
    save({ groupPolicies: policies() });
    expect([await shell(), await reads(join(A, "f.txt"))]).toEqual(["sandboxed", true]);
  });
});

describe("Always allow and its revoke", () => {
  const ask = async (agent: AgentInstance, path: string, access = "read") => JSON.parse((await call(agent, GROUP, "request_permission", { path, access, reason: "x" })).content[0].text) as { status: string; id: string; reason?: string };

  it("are written to the group's policy, used at once, and leave the older setting alone", async () => {
    const { agent } = await boot({ [GROUP]: { preset: "work", files: { write: [A] } } });
    expect(await reads(join(B, "f.txt"))).toBe(false);
    const { id } = await ask(agent, B);
    const done = agent.permissionBroker.decide(id, "always", "web");
    expect(done).toMatchObject({ ok: true, outcome: "allowed_always" });
    const grantId = (done as { grantId: string }).grantId;
    expect(file().groupPolicies[GROUP]).toMatchObject({ preset: "work", files: { read: [B], write: [A] }, grants: { [grantId]: { path: B, access: "read", requestId: id } } });
    expect(file().groupSandbox).toBeUndefined();
    expect(await reads(join(B, "f.txt"))).toBe(true);
    await drainQueue(agent);

    expect(agent.permissionBroker.revokeGrant(grantId, "web")).toMatchObject({ groupKey: GROUP, path: B, ok: true });
    expect(file().groupPolicies[GROUP]).toMatchObject({ preset: "work", files: { read: [], write: [A] }, grants: {} });
    expect(await reads(join(B, "f.txt"))).toBe(false);
  });

  it("a usable file first read by an Always allow ends the mistake before it: the same one again is told again", async () => {
    const { agent, tg } = await boot({ [GROUP]: {} });
    const { id } = await ask(agent, B);
    tg.sent.length = 0;
    const told = () => toOwner(tg).filter((text) => text.includes("apps"));
    save({ groupPolicies: { [GROUP]: { apps: true } } });
    await shell();
    await waitFor(() => expect(told()).toHaveLength(1));
    save({ groupPolicies: { [GROUP]: {} } });
    expect(agent.permissionBroker.decide(id, "always", "web")).toMatchObject({ ok: true });
    save({ groupPolicies: { [GROUP]: { apps: true } } });
    await shell();
    await waitFor(() => expect(told()).toHaveLength(2));
  });

  it("a revoke goes through when the file has something else wrong with it", async () => {
    const { agent } = await boot({ [GROUP]: {} });
    const { id } = await ask(agent, B);
    const { grantId } = agent.permissionBroker.decide(id, "always", "web") as { grantId: string };
    await drainQueue(agent);
    save({ groupPolicies: { ...file().groupPolicies, [OTHER]: { apps: true } } });
    expect(agent.permissionBroker.revokeGrant(grantId, "web")).toMatchObject({ ok: true });
    expect(file().groupPolicies[GROUP]!.files!.read).toEqual([]);
    expect(file().groupPolicies[OTHER]).toEqual({ apps: true });
    expect(await reads(join(B, "f.txt"))).toBe(false);
  });

  it("revoking the last directory of a work group leaves a file that can still be used", async () => {
    const { agent } = await boot({ [GROUP]: {} });
    const { id } = await ask(agent, B, "write");
    const { grantId } = agent.permissionBroker.decide(id, "always", "web") as { grantId: string };
    await drainQueue(agent);
    save({ groupPolicies: { [GROUP]: { ...file().groupPolicies[GROUP], preset: "work" } } });
    expect(await reads(join(B, "f.txt"))).toBe(true);
    expect(agent.permissionBroker.revokeGrant(grantId, "web")).toMatchObject({ ok: true });
    expect(file().groupPolicies[GROUP]!.preset).toBe("sandboxed");
    expect(await reads(join(B, "f.txt"))).toBe(false);
  });

  it("a revoke closes what is in force also when the file no longer has the group, or cannot be read", async () => {
    const { agent } = await boot({ [GROUP]: {} });
    const grant = async (path: string) => {
      const { id } = await ask(agent, path);
      const { grantId } = agent.permissionBroker.decide(id, "always", "web") as { grantId: string };
      await drainQueue(agent);
      return grantId;
    };
    const first = await grant(B);
    save({ groupPolicies: { [OTHER]: { apps: true } } }); // cannot be used: the old policy stays in force
    expect(await reads(join(B, "f.txt"))).toBe(true);
    expect(agent.permissionBroker.revokeGrant(first, "web")).toMatchObject({ ok: true });
    expect(await reads(join(B, "f.txt"))).toBe(false);

    save({ groupPolicies: { [GROUP]: {} } });
    const second = await grant(B);
    save("{");
    // The file still holds it, so it is not called revoked; it is closed meanwhile.
    expect(agent.permissionBroker.revokeGrant(second, "web")).toMatchObject({ ok: false });
    expect(await reads(join(B, "f.txt"))).toBe(false);
  });

  it("one for another group does not swallow the restart notice", async () => {
    const { agent, tg } = await boot({ [GROUP]: {}, [OTHER]: { preset: "owner" } }, [OTHER]); // config.ts adds it at a start
    const { id } = await ask(agent, B);
    tg.sent.length = 0;
    save({ groupPolicies: { [GROUP]: {}, [OTHER]: { shell: "off" } } });
    expect(agent.permissionBroker.decide(id, "always", "web")).toMatchObject({ ok: true });
    expect(await reads(join(B, "f.txt"))).toBe(true);
    await waitFor(() => expect(toOwner(tg).some((t) => /restart/.test(t))).toBe(true));
  });

  it("a grant that would make the file unusable is not written, and the request stays open", async () => {
    const { agent } = await boot({ [GROUP]: {} });
    const { id } = await ask(agent, B);
    save({ groupPolicies: { [GROUP]: {}, [OTHER]: { apps: true } } });
    const before = readFileSync(agentEnv.configFilePath, "utf8");
    expect(agent.permissionBroker.decide(id, "always", "web")).toMatchObject({ ok: false, code: "permission_config_unwritable" });
    expect(readFileSync(agentEnv.configFilePath, "utf8")).toBe(before);
    expect(agent.permissionBroker.views().map((v) => v.id)).toEqual([id]);
  });

  it("the shared temp directory is asked for on the group's own session, which does not have it", async () => {
    const { agent } = await boot({ [GROUP]: {} });
    expect(await ask(agent, join(root, "tmp", "x"))).toMatchObject({ status: "pending" });
  });

  it("what the check would refuse, or the policy denies, is not put to the owner", async () => {
    const { agent, tg } = await boot({ [GROUP]: { files: { write: [A], deny: [join(A, "keys")] } } });
    for (const [path, access] of [[join(A, "keys"), "read"], ["~/.zshrc", "write"], ["~/Library/LaunchAgents", "write"], ["~/.config/gh", "read"], ["/opt/homebrew/bin", "write"]] as const) {
      expect(await ask(agent, path, access), path).toMatchObject({ status: "denied" });
    }
    expect(tg.sent).toEqual([]);
  });

  it("a group with no policy still has its grant written where it always was", async () => {
    const { agent } = await boot({ [OTHER]: {} });
    const { id } = await ask(agent, B);
    expect(agent.permissionBroker.decide(id, "always", "web")).toMatchObject({ ok: true });
    expect(file().groupSandbox!.groups[GROUP]).toMatchObject({ extraRead: [B] });
    expect(file().groupPolicies).toEqual({ [OTHER]: {} });
    expect(await reads(join(B, "f.txt"))).toBe(true);
  });
});

it("outside: refuse. Neither a path nor a held call reaches the owner", async () => {
  const { agent, tg } = await boot({ [GROUP]: { outside: "refuse" } });
  const turn = registry(agent).begin(GROUP, [GROUP]);
  const path = await call(agent, GROUP, "request_permission", { path: B, access: "read", reason: "x" });
  expect(path).toMatchObject({ isError: true, content: [{ text: PERMISSION_NOT_ASKED }] });
  const write = { path: "projects/x.md", content: "---\ndescription: d\n---\n- a\n", if_version: "new" };
  expect((await call(agent, GROUP, "memory_write", write)).isError).toBe(true);
  expect(agent.permissionBroker.views()).toEqual([]);
  expect(tg.sent).toEqual([]);
  // The same call of a group that asks is held.
  save({ groupPolicies: { [GROUP]: { outside: "ask" } } });
  expect((await call(agent, GROUP, "memory_write", write)).content[0].text).toMatch(/pending_owner/);
  registry(agent).end(GROUP, turn);
});

describe("a turn or a task that is not the group's alone", () => {
  it("summoned, it has its own policy; beside another group, every group's limits and no one's directories", async () => {
    const { agent } = await boot({ [GROUP]: { files: { read: [A], deny: [join(A, "keys"), join(mockConfig.workspaceDir, "drafts")] }, shell: "off" }, [OTHER]: { files: { read: [B] } } });
    const during = async (...audiences: string[]) => {
      const ids = audiences.map((a) => registry(agent).begin(DM, [a]));
      const seen = { shell: await shell(DM), a: await reads(join(A, "f.txt"), DM), b: await reads(join(B, "f.txt"), DM), drafts: await reads(join(mockConfig.workspaceDir, "drafts", "d.md"), DM) };
      for (const id of ids) registry(agent).end(DM, id);
      return seen;
    };
    expect(await during(GROUP)).toEqual({ shell: "none", a: true, b: false, drafts: false });
    expect(await during(OTHER)).toEqual({ shell: "sandboxed", a: false, b: true, drafts: true });
    expect(await during(GROUP, OTHER)).toEqual({ shell: "none", a: false, b: false, drafts: false });
    expect(await during(GROUP, "dm")).toEqual({ shell: "none", a: false, b: false, drafts: false });
  });

  it("a group cannot use another's shell or directories by handing it the work", async () => {
    const { agent } = await boot({ [GROUP]: { preset: "unsandboxed" }, [OTHER]: { shell: "off", outside: "refuse", files: { deny: [join(mockConfig.workspaceDir, "drafts")] } } });
    const during = async (...audiences: string[]) => {
      const ids = audiences.map((a) => registry(agent).begin(GROUP, [a]));
      const seen = [await shell(), await reads(join(A, "f.txt")), await reads(join(mockConfig.workspaceDir, "drafts", "d.md")), agent.toolPorts.access.mayAskOwner(GROUP, GROUP)];
      for (const id of ids) registry(agent).end(GROUP, id);
      return seen;
    };
    expect(await during(GROUP)).toEqual(["unsandboxed", true, true, true]);
    expect(await during("dm")).toEqual(["unsandboxed", true, true, true]);
    expect(await during(OTHER)).toEqual(["none", false, false, false]);
    expect(await during(GROUP, OTHER)).toEqual(["none", false, false, false]);
    // One with no policy has the limits of no setting, not this group's trust.
    expect(await during("telegram:-100273")).toEqual(["sandboxed", false, true, true]);
  });

  it("and may not hand it over at all: what such a turn leaves behind would be the other's own", async () => {
    const { agent } = await boot({ [GROUP]: { preset: "unsandboxed" } });
    const delegate = async (key: string, target: string, audience: string) => {
      const id = registry(agent).begin(key, [audience]);
      const r = await call(agent, key, "send_message", { target, mode: "delegate", message: "do it" });
      registry(agent).end(key, id);
      return r.isError !== true;
    };
    mockConfig.channelAllowlists = { ...mockConfig.channelAllowlists, telegram: [OWNER_CHAT, GROUP_CHAT, "-100272", "-100273"] };
    expect(await delegate(OTHER, GROUP, OTHER)).toBe(false);
    expect(await delegate(GROUP, OTHER, GROUP)).toBe(false);
    expect(await delegate(DM, GROUP, OTHER)).toBe(false); // the other group, summoned
    expect(await delegate(OTHER, "telegram:-100273", OTHER)).toBe(true); // neither has a policy
    expect(await delegate(DM, GROUP, "dm")).toBe(true);
    expect(await delegate(GROUP, GROUP, GROUP)).toBe(true);
    await drainQueue(agent);
  });

  it("shared limits leave localhost off and the sign-ins closed, and a task whose group cannot be told has every group's", async () => {
    const { agent } = await boot({ [GROUP]: { localhost: true, privateMemory: "not-loaded" }, [OTHER]: { shell: "off" } });
    const ids = [registry(agent).begin(DM, [GROUP]), registry(agent).begin(DM, ["telegram:-100273"])];
    expect(agent.toolPorts.access.barredGroupAccess(DM, MIXED_AUDIENCE_KEY)).toMatchObject({ localhost: false, shell: "sandboxed", files: { checked: true } });
    expect(await judge(DM, "WebFetch", { url: "http://127.0.0.1:1/", prompt: "x" })).toBe("deny");
    for (const id of ids) registry(agent).end(DM, id);
    expect(agent.toolPorts.access.barredGroupAccess(GROUP, GROUP).localhost).toBe(true);
    expect(agent.toolPorts.access.barredGroupAccess("task:s99", "task:s99")).toMatchObject({ shell: "off", files: { read: [], write: [] } });
  });

  it("a group's task gets none of what the group was given, and all it was denied", async () => {
    const drafts = join(mockConfig.workspaceDir, "drafts");
    const { agent } = await boot({ [GROUP]: { files: { read: [A], deny: [drafts] }, shell: "off" } });
    await agent.start();
    mockSdk.responseFn = () => new Promise(() => {});
    for (const [id, parent] of [["s1", GROUP], ["s2", OTHER]] as const) {
      expect(agent.subsessions!.spawn(parent, { title: "Look", brief: "Look it up." }).ok).toBe(true);
      await waitFor(() => expect(mockSdk.optionsBySession.some((o) => o.sessionKey === `task:${id}`)).toBe(true));
    }
    expect([await shell("task:s1"), await reads(join(A, "f.txt"), "task:s1"), await reads(join(drafts, "d.md"), "task:s1")]).toEqual(["none", false, false]);
    expect([await shell("task:s2"), await reads(join(drafts, "d.md"), "task:s2")]).toEqual(["sandboxed", true]);
  });
});
