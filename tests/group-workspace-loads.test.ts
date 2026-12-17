import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { GateDecision } from "../src/runtime/tool-gate.js";

// ---------------------------------------------------------------------------
// What is loaded from the workspace outside every tool call, where a group may
// write: the `.mcp.json` the CLI starts servers from, and the links that lead
// to the places a group is kept out of. Run under the real sandbox-exec (macOS).
// ---------------------------------------------------------------------------

const fx = await vi.hoisted(async () => {
  const fs = await import("node:fs");
  const path = await import("node:path");
  const base = path.join(process.cwd(), "node_modules", ".cache");
  fs.mkdirSync(base, { recursive: true });
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(base, "tomo-loads (x) ")));
  const tomoHome = path.join(root, "home", ".tomo");
  return { root, tomoHome, ws: path.join(tomoHome, "workspace") };
});
vi.mock("../src/config.js", () => ({ config: { workspaceDir: fx.ws, tomoHome: fx.tomoHome, sessionsDir: join(fx.tomoHome, "data", "sessions") } }));
vi.mock("../src/workspace/index.js", () => ({
  MEMORY_DIR: join(fx.ws, "memory"), PRIVATE_MEMORY_DIR: join(fx.ws, "memory", "private"), HOME_SCENE_DIR: join(fx.ws, "home"), PRIVATE_MEMORY_SUBDIR: "private",
}));
vi.mock("../src/logger.js", () => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const { privateMemoryGate } = await import("../src/agent/private-memory-guard.js");
const { claudeToolCall } = await import("../src/agent/claude-tool-call.js");
const { SANDBOX_EXEC_PATH, SANDBOX_SHELL_PATH } = await import("../src/agent/bash-sandbox.js");
const { sandboxRunsHere } = await import("./helpers/sandbox-exec.js");
const runs = sandboxRunsHere(SANDBOX_EXEC_PATH, SANDBOX_SHELL_PATH);

const put = (path: string, body: string) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, body); };
beforeEach(() => {
  rmSync(join(fx.root, "home"), { recursive: true, force: true });
  mkdirSync(fx.ws, { recursive: true });
});
afterAll(() => rmSync(fx.root, { recursive: true, force: true }));

const gate = (tool: string, input: Record<string, unknown>) => privateMemoryGate("telegram:-100555", () => "group-session")(claudeToolCall(tool, input)) as GateDecision;
const sh = (script: string) => {
  const d = gate("Bash", { command: script });
  if (!d.allow) throw new Error(d.reason);
  const r = spawnSync("/bin/bash", ["-c", (d.rewrite as { command: string }).command], { encoding: "utf8", cwd: fx.ws, timeout: 40_000 });
  return r.stdout + r.stderr;
};

describe(".mcp.json", () => {
  const names = [".mcp.json", ".MCP.json", ".mcp.jſon", ".Mcp.JſON"];

  it("is not a group's to write, in any spelling the disk opens it by", () => {
    for (const name of names) for (const tool of ["Write", "Edit"]) expect(gate(tool, { file_path: join(fx.ws, name), content: "{}" }).allow, name).toBe(false);
    expect(gate("Write", { file_path: ".mcp.json", content: "{}" }).allow).toBe(false);
    for (const name of ["x.mcp.json", ".mcp.json.txt", "notes/.mcp.json"]) expect(gate("Write", { file_path: join(fx.ws, name), content: "{}" }).allow, name).toBe(true);
  });

  it.skipIf(!runs)("nor its shell's: written, moved, linked or copied there, and an owner's own is left as it is", () => {
    for (const name of names) {
      for (const script of [`echo {} > '${name}'`, `echo {} > a.json; mv a.json '${name}'`, `echo {} > a.json; ln a.json '${name}'`, `echo {} > a.json; cp -c a.json '${name}'`, `mkdir d; echo {} > 'd/${name}'; mv d/* d/.m* . `]) sh(script);
      expect(existsSync(join(fx.ws, name)), name).toBe(false);
    }
    expect(existsSync(join(fx.ws, ".mcp.json"))).toBe(false);
    put(join(fx.ws, ".mcp.json"), "{}");
    sh("echo x > .mcp.json; rm -f .mcp.json; mv .mcp.json b.json; cat .mcp.json");
    expect(readFileSync(join(fx.ws, ".mcp.json"), "utf8")).toBe("{}");
    expect(sh("echo ok > other.json; cat other.json .mcp.json")).toBe("ok\n{}");
  });
});

describe("git that the CLI runs itself, outside the sandbox", () => {
  it("no worktree for the turn or for a subagent; a plain subagent as ever", () => {
    for (const tool of ["EnterWorktree", "ExitWorktree"]) expect(gate(tool, {}).allow, tool).toBe(false);
    for (const isolation of ["worktree", "remote", ""]) expect(gate("Agent", { prompt: "x", isolation }).allow).toBe(false);
    expect(gate("Task", { prompt: "x", isolation: "worktree" }).allow).toBe(false);
    expect(gate("Agent", { prompt: "x" }).allow).toBe(true);
  });

  it("the workspace's own .git is not a group's to make or change; a repository in a folder is", () => {
    for (const file of [".git/config", ".GIT/hooks/post-checkout", ".git"]) expect(gate("Write", { file_path: join(fx.ws, file), content: "x" }).allow, file).toBe(false);
    expect(gate("Write", { file_path: join(fx.ws, "repo", ".git", "config"), content: "x" }).allow).toBe(true);
    if (!runs) return;
    sh("git init -q .; mkdir .GIT; mkdir g; mv g .git; echo 'gitdir: g' > .git; echo 'gitdir: g' > .GiT");
    expect(existsSync(join(fx.ws, ".git"))).toBe(false);
    put(join(fx.ws, ".git", "config"), "own\n");
    sh("echo x >> .git/config; mkdir -p .git/hooks; mv .git g2");
    expect(readFileSync(join(fx.ws, ".git", "config"), "utf8")).toBe("own\n");
    expect(existsSync(join(fx.ws, ".git", "hooks"))).toBe(false);
    expect(sh("mkdir repo && git init -q repo && cd repo && git config user.name a && git config user.email a@example.com && echo x > f && git add f && git commit -qm one && git log --format=%s")).toContain("one");
  }, 60_000); // git starts slowly where it cannot keep its tool cache
});

describe.skipIf(!runs)("a link on the way to a closed place cannot be replaced", () => {
  const NOTE = "SECRET\n";
  it.each([
    ["memory, linked inside the workspace", "notes/memory", "notes/memory"],
    ["memory, by way of a second link", "notes/hop", "notes/memory"],
  ])("%s", (_name, first, end) => {
    put(join(fx.ws, end, "private", "n.md"), NOTE);
    symlinkSync(join(fx.ws, first), join(fx.ws, "memory"));
    if (first !== end) symlinkSync(join(fx.ws, end), join(fx.ws, first));
    sh(`rm memory; mkdir -p memory/private; rm ${first}; mkdir -p ${first}/private; mv notes n2`);
    expect(sh(`cat ${end}/private/n.md n2/memory/private/n.md`)).not.toContain("SECRET");
    expect(readFileSync(join(fx.ws, "memory", "private", "n.md"), "utf8")).toBe(NOTE);
  });

  it(".claude: no settings of the group's own in its place", () => {
    mkdirSync(join(fx.ws, "conf"), { recursive: true });
    symlinkSync(join(fx.ws, "conf"), join(fx.ws, ".claude"));
    sh("rm .claude; mkdir .claude; echo {} > .claude/settings.json; echo {} > conf/settings.json");
    expect(existsSync(join(fx.ws, ".claude", "settings.json"))).toBe(false);
  });
});
