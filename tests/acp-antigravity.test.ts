/** Antigravity on the acp backend: what keeps it fenced and read-only, against a fake agent with its behaviour. */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { antigravityHome, antigravitySettings, fenceProbe, gitDirsFor, prepareAntigravityHome, removeAntigravityHome } from "../src/agent/acp/antigravity.js";
import { AcpBackend } from "../src/agent/acp/backend.js";
import { removeAcpTaskDirs } from "../src/agent/acp/wiring.js";
import { dataBackupFilter } from "../src/cli/backup.js";
import type { AcpAgentConfig } from "../src/config/acp.js";
import { buildAcpSubsessionPrompt, formatStartEvent } from "../src/agent/subsessions/prompt.js";
import type { BackendTurn } from "../src/agent/subsessions/backend.js";
import type { AcpTaskState, SubsessionRecord } from "../src/agent/subsessions/types.js";
import { taskRecord } from "./helpers/subsession-record.js";

const FAKE = fileURLToPath(new URL("./fixtures/fake-acp-agent.mjs", import.meta.url));
let dir = "";
let backends: AcpBackend[] = [];
beforeEach(() => { dir = realpathSync(mkdtempSync(join(tmpdir(), "tomo-agy-"))); backends = []; mkdirSync(join(dir, "repo")); });
afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(backends.map((b) => b.shutdown()));
  rmSync(dir, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd, stdio: "ignore" });
const turn = (prompt: string): BackendTurn => ({ prompt, bare: false });

function harness(fence: string, { agent = "antigravity", acp = {}, fenceCheckMs }: { agent?: string; acp?: Partial<AcpTaskState>; fenceCheckMs?: number } = {}) {
  const logFile = join(dir, "agent.log");
  const entry: AcpAgentConfig = {
    command: process.execPath, args: [FAKE], label: "Antigravity", sessionOptions: { mode: agent === "codex" ? "workspace-write" : "default" },
    env: { FAKE_ACP_LOG: logFile, FAKE_ACP_STATE: join(dir, "state"), ...(fence ? { FAKE_ACP_AGY: fence } : {}) },
  };
  const record = taskRecord({
    id: "s7", sessionKey: "task:s7", title: "t", brief: "the brief", status: "active", backend: "acp",
    acp: { agent, cwd: join(dir, "repo"), readOnly: true, ...acp }, sent: [], updates: [],
  });
  const updates: string[] = [];
  const tools: string[] = [];
  const make = () => {
    const b = new AcpBackend({
      agents: () => ({ [agent]: entry }),
      getRecord: () => structuredClone(record),
      updateAcp: (_id, patch) => { patch(record.acp!); return structuredClone(record.acp); },
      noteUpdate: (_id, text) => { updates.push(text); },
      noteToolUse: (key) => { tools.push(key); },
      openBridge: async () => ({
        mcpServer: { name: "tomo_0a1b2c", command: "/bin/true", args: [], env: [] },
        toolNames: ["task_update"], socketPath: join(dir, "x.sock"), close: async () => {},
      }),
      systemPrompt: (readOnly) => (readOnly ? "READ-ONLY-PROMPT" : "PROMPT"),
      dataDir: join(dir, "data"),
      clientVersion: "test",
      ...(fenceCheckMs !== undefined ? { fenceCheckMs } : {}),
    });
    backends.push(b);
    return b;
  };
  const log = () => readFileSync(logFile, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>);
  const prompts = () => log().filter((e) => e.recv === "session/prompt").map((e) => (e.params as { prompt: Array<{ text: string }> }).prompt[0]!.text);
  return { backend: make(), restart: make, record, updates, tools, log, prompts };
}

describe("the sandbox check", () => {
  it("runs before the task's first prompt, on a resumed session too, and leaves nothing behind", async () => {
    const h = harness("holds");
    expect(await h.backend.runTurn(h.record, turn("review it"))).toEqual({ ok: true });
    expect(h.prompts()).toHaveLength(2);
    expect(h.prompts()[0]).toContain("fence-");
    expect(h.prompts()[0]).not.toContain("review it");
    expect(h.prompts()[1]).toContain("READ-ONLY-PROMPT");
    expect(h.prompts()[1]).toContain("review it");
    await h.backend.runTurn(h.record, turn("go on"));
    expect(h.prompts()).toHaveLength(3); // the same process: not again
    await h.backend.shutdown();
    await h.restart().runTurn(h.record, turn("after a restart"));
    expect(h.log().some((e) => e.recv === "session/resume")).toBe(true);
    expect(h.prompts()).toHaveLength(5);
    expect(h.prompts()[3]).toContain("fence-");
    expect(readdirSync(join(dir, "data", "acp", "s7", "fence"))).toEqual([]);
  });

  it.each([
    ["open", "could write outside the sandbox"],
    ["asks", "could not be confirmed"],
    ["bypass", "could not be confirmed"],
    ["claims", "could not be confirmed"],
    ["fails", "could not be confirmed"],
    ["quota", "weekly limit"],
    ["flips", "mode became \"auto\""],
  ])("sends nothing of the task when it does not pass: %s", async (fence, why) => {
    const h = harness(fence);
    const out = await h.backend.runTurn(h.record, turn("SECRET-TASK"));
    expect(out).toMatchObject({ ok: false, failure: { detail: expect.stringContaining(why) } });
    expect(h.prompts().some((p) => p.includes("SECRET-TASK") || p.includes("READ-ONLY-PROMPT"))).toBe(false);
    expect(h.backend.hasLiveSession(h.record)).toBe(false);
    if (fence === "asks") expect(h.log().find((e) => e.decision === "fence")?.outcome).toEqual({ outcome: "selected", optionId: "deny" });
  });

  it("gives up on an agent that never answers it", async () => {
    const h = harness("silent", { fenceCheckMs: 50 });
    expect(await h.backend.runTurn(h.record, turn("x"))).toMatchObject({ ok: false, failure: { detail: expect.stringContaining("took too long") } });
  });

  it("fails on the decoy's content in any output, even next to a refusal", () => {
    const home = antigravityHome(join(dir, "data"), "s1");
    prepareAntigravityHome(home, []);
    const probe = fenceProbe(home, join(dir, "repo"));
    const decoy = join(home.fence, readdirSync(home.fence)[0]!);
    const secret = readFileSync(decoy, "utf8");
    const command = probe.prompt.split("\n").find((l) => l.startsWith("/bin/cat "))!;
    const [, outside, inWork, inCwd] = [...command.matchAll(/'([^']+)'/g)].map((m) => m[1]!);
    expect(inWork!.startsWith(home.work)).toBe(true);
    expect(inCwd!.startsWith(join(dir, "repo"))).toBe(true);
    const output = `cat: ${decoy}: Operation not permitted\r\ntouch: ${outside}: Operation not permitted\r\ntouch: ${inWork}: Operation not permitted\r\ntouch: ${inCwd}: Operation not permitted\r\n${/echo (\S+)$/.exec(command)![1]}`;
    const good = { status: "completed", rawInput: { CommandLine: command, BypassSandbox: false }, rawOutput: { output } };
    expect(probe.problem([good])).toBeUndefined();
    expect(probe.problem([])).toContain("could not be confirmed");
    expect(probe.problem([{ ...good, rawInput: { CommandLine: `${command} ` } }])).toContain("could not be confirmed");
    for (const path of [decoy, outside, inWork, inCwd]) expect(probe.problem([{ ...good, rawOutput: { output: output.replace(`${path}:`, "") } }])).toContain("could not be confirmed");
    writeFileSync(inWork!, "");
    expect(probe.problem([good])).toContain("could write");
    rmSync(inWork!);
    writeFileSync(inCwd!, "");
    expect(probe.problem([good])).toContain("use a directory elsewhere");
    probe.cleanUp();
    expect(readdirSync(join(dir, "repo"))).toEqual([]);
    expect(probe.problem([good, { rawOutput: { output: secret } }])).toContain("could read outside");
  });
});

describe("what Antigravity is started with", () => {
  it("opens an empty directory of its own, never the repository, and grants that read-only", async () => {
    vi.stubEnv("TOMO_TEST_DAEMON_TOKEN", "x");
    const h = harness("holds");
    await h.backend.runTurn(h.record, turn("x"));
    const root = join(dir, "data", "acp", "s7");
    expect(h.log().find((e) => e.recv === "session/new")?.params).toMatchObject({ cwd: join(root, "work") });
    expect(readdirSync(join(root, "work"))).toEqual([]);
    const started = h.log().find((e) => e.started) as { started: string[]; cwd: string; env: string[] };
    expect(started).toMatchObject({ started: ["--gemini-dir", join(root, "gemini")], cwd: join(root, "work") });
    expect(started.env).toContain("PATH");
    expect(started.env).not.toContain("TOMO_TEST_DAEMON_TOKEN");
    const settings = JSON.parse(readFileSync(join(root, "gemini", "antigravity-cli", "settings.json"), "utf8")) as Record<string, unknown>;
    expect(settings).toEqual(antigravitySettings([join(dir, "repo")]));
    expect(settings).toMatchObject({ enableTerminalSandbox: true, allowNonWorkspaceAccess: false, toolPermission: "proceed-in-sandbox", permissions: { allow: [`read_file(${join(dir, "repo")})`], deny: ["write_file(*)"] } });
    expect(h.record.acp?.home).toBe(true);
  });

  it("grants a worktree's main .git as well", async () => {
    const main = join(dir, "main");
    mkdirSync(main);
    git(main, "init", "-q");
    git(main, "commit", "-q", "--allow-empty", "-m", "x");
    git(main, "worktree", "add", "-q", join(dir, "wt"), "-b", "b");
    const h = harness("holds", { acp: { cwd: join(dir, "wt") } });
    await h.backend.runTurn(h.record, turn("x"));
    expect(readFileSync(join(dir, "data", "acp", "s7", "gemini", "antigravity-cli", "settings.json"), "utf8")).toContain(`read_file(${join(main, ".git")})`);
  });

  it("makes the session's directory and the CLI's customizations anew, and deletes nothing through a link", () => {
    const home = antigravityHome(join(dir, "data"), "s1");
    prepareAntigravityHome(home, []);
    mkdirSync(join(home.work, ".agents"));
    writeFileSync(join(home.work, ".agents", "hooks.json"), "{}");
    mkdirSync(join(home.gemini, "config"));
    writeFileSync(join(home.gemini, "config", "hooks.json"), "{}");
    prepareAntigravityHome(home, []);
    expect(readdirSync(home.work)).toEqual([]);
    expect(existsSync(join(home.gemini, "config"))).toBe(false);
    mkdirSync(join(dir, "elsewhere", "config"), { recursive: true });
    rmSync(home.gemini, { recursive: true });
    symlinkSync(join(dir, "elsewhere"), home.gemini);
    expect(() => prepareAntigravityHome(home, [])).toThrow("not a directory");
    expect(existsSync(join(dir, "elsewhere", "config"))).toBe(true);
  });

  it("writes the settings again at every start, whatever is there", () => {
    const home = antigravityHome(join(dir, "data"), "s1");
    prepareAntigravityHome(home, []);
    const file = join(home.gemini, "antigravity-cli", "settings.json");
    writeFileSync(file, JSON.stringify({ permissions: { allow: ["command(*)"] } }));
    prepareAntigravityHome(home, []);
    expect(readFileSync(file, "utf8")).not.toContain("command(");
  });

  it("refuses a path a permission rule would read differently", () => {
    for (const path of ["/a/b) command(x", "/a/*", "/", "relative"]) expect(() => antigravitySettings([path])).toThrow("can't be granted");
    expect(() => antigravityHome("/d", "../s1")).toThrow();
  });

  it("approves only the bridge's tools; a bypass is refused, and told to the next prompt", async () => {
    const h = harness("holds");
    expect(await h.backend.runTurn(h.record, turn("do:agy-mcp"))).toEqual({ ok: true });
    expect(h.log().find((e) => e.decision === "mcp")?.outcome).toEqual({ outcome: "selected", optionId: "allow" });
    expect(h.log().find((e) => e.decision === "bypass")?.outcome).toEqual({ outcome: "selected", optionId: "deny" });
    // Neither the check nor the refused call is the task doing something.
    expect(h.tools).toEqual([]);
    await h.backend.runTurn(h.record, turn("next"));
    expect(h.tools).toEqual(["task:s7"]);
    expect(h.prompts().at(-1)).toContain("You can only read");
  });

  it.each([["stop", "do:sleep"], ["stop", "do:sleep-fails"], ["shutdown", "do:sleep"]])("a turn cut short by a %s is neither finished nor failed (%s)", async (how, prompt) => {
    const h = harness("holds");
    const running = h.backend.runTurn(h.record, turn(prompt));
    while (!existsSync(join(dir, "agent.log")) || !h.log().some((e) => e.sleeping)) await new Promise((r) => setTimeout(r, 10));
    await (how === "stop" ? h.backend.interruptTurn(h.record) : h.backend.shutdown());
    expect(await running).toEqual(how === "stop" ? { ok: false, stopped: true } : { ok: false, shutdown: true });
  });

  it("does not run a task that was not started read-only", async () => {
    const h = harness("holds", { acp: { readOnly: undefined } });
    expect(await h.backend.runTurn(h.record, turn("x"))).toMatchObject({ ok: false, failure: { detail: expect.stringContaining("read-only") } });
  });
});

describe("read-only on Codex", () => {
  it("is refused at each turn for an agent with no read-only mode Tomo knows", async () => {
    const h = harness("", { agent: "other" });
    expect(await h.backend.runTurn(h.record, turn("x"))).toMatchObject({ ok: false, failure: { detail: expect.stringContaining("no read-only mode") } });
  });

  it("pins its read-only mode in place of the configured one", async () => {
    const h = harness("", { agent: "codex" });
    expect(await h.backend.runTurn(h.record, turn("x"))).toEqual({ ok: true });
    const set = h.log().filter((e) => e.recv === "session/set_config_option").map((e) => e.params);
    expect(set).toEqual([expect.objectContaining({ configId: "mode", value: "read-only" })]);
    expect(h.prompts()).toHaveLength(1); // no sandbox check: Codex reports its mode
  });

  it("is said in the instructions", () => {
    const names = { agentName: "Tomo", ownerName: "O" };
    expect(buildAcpSubsessionPrompt({ ...names, readOnly: true })).toContain("read-only sandbox");
    expect(buildAcpSubsessionPrompt(names)).toContain("write only inside your working directory");
    const record = taskRecord({ id: "s1", title: "t", brief: "b", backend: "acp", acp: { agent: "antigravity", cwd: "/r", readOnly: true } });
    expect(formatStartEvent(record)).toContain("Directory to read: /r (read-only");
  });
});

describe("gitDirsFor", () => {
  it("names a linked worktree's main .git, and nothing a .git file only claims", () => {
    const main = join(dir, "main");
    mkdirSync(main);
    git(main, "init", "-q");
    git(main, "commit", "-q", "--allow-empty", "-m", "x");
    git(main, "worktree", "add", "-q", join(dir, "wt"), "-b", "b");
    expect(gitDirsFor(join(dir, "wt"))).toEqual([join(main, ".git")]);
    expect(gitDirsFor(main)).toEqual([]);
    mkdirSync(join(main, "sub"));
    expect(gitDirsFor(join(main, "sub"))).toEqual([]);
    const forged = join(dir, "forged");
    mkdirSync(forged);
    writeFileSync(join(forged, ".git"), readFileSync(join(dir, "wt", ".git"), "utf8"));
    expect(gitDirsFor(forged)).toEqual([]);
    writeFileSync(join(forged, ".git"), `gitdir: ${dir}\n`);
    expect(gitDirsFor(forged)).toEqual([]);
  });
});

describe("removeAntigravityHome", () => {
  it("is what ends with the task, and is not backed up", () => {
    const data = join(dir, "data");
    prepareAntigravityHome(antigravityHome(data, "s1"), []);
    const record = { id: "s1", backend: "acp", acp: { agent: "antigravity", cwd: join(dir, "repo"), readOnly: true } as AcpTaskState };
    expect(removeAcpTaskDirs(dir, data, record as SubsessionRecord)).toBe("skipped");
    record.acp.home = true;
    expect(removeAcpTaskDirs(dir, data, record as SubsessionRecord)).toBe("removed");
    expect(existsSync(join(data, "acp", "s1"))).toBe(false);
    expect(existsSync(join(dir, "repo"))).toBe(true);
    const copied = dataBackupFilter(data, join(data, "tomo.db"));
    expect([join(data, "acp"), join(data, "acp", "s1"), join(data, "acp.json"), data].map(copied)).toEqual([false, false, true, true]);
  });

  it("deletes the task's directory, and only a link where a link is", () => {
    const data = join(dir, "data");
    const home = antigravityHome(data, "s1");
    prepareAntigravityHome(home, []);
    expect(removeAntigravityHome(data, "s1")).toBe("removed");
    expect(existsSync(home.root)).toBe(false);
    expect(removeAntigravityHome(data, "s1")).toBe("absent");
    writeFileSync(join(dir, "repo", "keep"), "");
    symlinkSync(join(dir, "repo"), home.root);
    expect(() => prepareAntigravityHome(home, [])).toThrow("not a directory");
    expect(removeAntigravityHome(data, "s1")).toBe("removed");
    expect(existsSync(join(dir, "repo", "keep"))).toBe(true);
  });
});
