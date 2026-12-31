/**
 * A task's processes run one scheduling class below the owner's: which
 * sessions get it, that the whole tree does, and that the process is otherwise
 * the one that would have run (pid, signals, exit code, stdio, errors).
 */
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { chmodSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/config.js", async () => (await import("./helpers/agent-mocks.js")).configModuleMock());
vi.mock("../src/workspace/index.js", async () => (await import("./helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("./helpers/agent-mocks.js")).sdkModuleMock());
vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());

import type { McpSdkServerConfigWithInstance } from "@anthropic-ai/claude-agent-sdk";
import { installAgentTestHooks, resetConfig } from "./helpers/agent-harness.js";
import { SANDBOX_EXEC_PATH, SANDBOX_SHELL_PATH } from "../src/agent/bash-sandbox.js";
import { AcpConnection } from "../src/agent/acp/client.js";
import { resolveClaudeExecutable } from "../src/agent/claude-login.js";
import { atLowerPriority, lowerPriorityCli, type Launcher } from "../src/agent/lower-priority.js";
import { sdkOptions, type SessionContext } from "../src/agent/sdk-options.js";
import { sandboxRunsHere } from "./helpers/sandbox-exec.js";

installAgentTestHooks();

const children: number[] = [];
beforeEach(() => { vi.stubEnv("TOMO_LOAD_AWARE", undefined); });
afterEach(() => {
  vi.unstubAllEnvs();
  resetConfig();
  for (const pid of children.splice(0)) try { process.kill(pid, "SIGKILL"); } catch { /* gone */ }
});

const { env } = process;
const node = process.execPath;
const cwd = process.cwd();
const lowered = (command: string, args: string[], childEnv: NodeJS.ProcessEnv = env) => {
  const run = atLowerPriority({ command, args, env: childEnv, cwd });
  const child = spawn(run.command, run.args, { env: childEnv, stdio: ["pipe", "pipe", "ignore"] });
  children.push(child.pid!);
  return child;
};
async function text(stream: AsyncIterable<unknown>): Promise<string> {
  let all = "";
  for await (const chunk of stream) all += String(chunk);
  return all;
}

/** Not by comparison with this process: a task that runs these tests is lowered itself. */
function isLowered(pid: number): boolean {
  const [pri, ni] = execFileSync("ps", ["-o", "pri=,ni=", "-p", String(pid)], { encoding: "utf8" }).trim().split(/\s+/).map(Number) as [number, number];
  // `nice` shows as it is; the macOS clamp as a priority no higher than 20 (31 without it).
  return process.platform === "darwin" ? pri <= 20 : ni >= 10;
}
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

/** Says its own pid and that of a child it started, then waits. */
const TREE = "const c=require('node:child_process').spawn('sleep',['60']);process.stdout.write(process.pid+' '+c.pid+'\\n');setInterval(()=>{},1000)";
const pids = async (stream: NodeJS.ReadableStream) => String((await once(stream, "data") as unknown[])[0]).trim().split(" ").map(Number) as [number, number];

describe("which sessions run at a lower priority", () => {
  const server = { type: "sdk", name: "tomo-internal", instance: {} } as McpSdkServerConfigWithInstance;
  const started = (context: Partial<SessionContext>) => {
    const { pathToClaudeCodeExecutable, executableArgs } = sdkOptions(server, undefined, undefined, context as SessionContext);
    return { pathToClaudeCodeExecutable, executableArgs };
  };
  const asEver = { pathToClaudeCodeExecutable: undefined, executableArgs: undefined };
  const subsession = (groupScope: boolean) => ({ staticPrompt: "task", groupScope, ...(groupScope ? { groupKey: "telegram:-100123" } : {}) }) as never;

  it("a task does, a project's and a group's too: the CLI the SDK would have taken, behind the launcher", () => {
    const { command, args } = atLowerPriority({ command: resolveClaudeExecutable({}), args: [], env, cwd });
    expect(args.length).toBeGreaterThan(1);
    const behindLauncher = { pathToClaudeCodeExecutable: command, executableArgs: args };
    expect(started({ sessionKey: "task:s1", subsession: subsession(false) })).toEqual(behindLauncher);
    expect(started({ sessionKey: "task:s2", subsession: subsession(true) })).toEqual(behindLauncher);
  });

  it("the owner's conversation, a group's, a space and a project's coordinator do not", () => {
    for (const context of [
      { sessionKey: "dm:shuai" },
      { sessionKey: "telegram:-100123", group: { isPassive: false } },
      { sessionKey: "space:c1" },
      { sessionKey: "space:c2", space: { project: true } as never },
    ]) expect(started(context), context.sessionKey).toEqual(asEver);
  });

  it("TOMO_LOAD_AWARE=0 turns it off, for a session and for an agent CLI", () => {
    vi.stubEnv("TOMO_LOAD_AWARE", "0");
    expect(started({ sessionKey: "task:s1", subsession: subsession(false) })).toEqual(asEver);
    expect(atLowerPriority({ command: node, args: ["x"], env, cwd })).toEqual({ command: node, args: ["x"] });
  });

  it("a CLI known only by name is left to the SDK", () => {
    expect(lowerPriorityCli(env, cwd, "sh")).toEqual({});
  });

  // OpenCode's sessions run in the daemon and a cloud task on another machine:
  // neither has a process here to lower.
  it("nothing else in src/ lowers anything", () => {
    const src = join(dirname(fileURLToPath(import.meta.url)), "..", "src");
    const users = readdirSync(src, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith(".ts"))
      .map((entry) => relative(src, join(entry.parentPath, entry.name)))
      .filter((file) => /import \{[^}]*(?:atLowerPriority|lowerPriorityCli)[^}]*\} from/.test(readFileSync(join(src, file), "utf8")));
    expect(users.sort()).toEqual([join("agent", "acp", "client.ts"), join("agent", "sdk-options.ts")]);
  });
});

describe("a process at a lower priority", () => {
  it("is lowered with everything it starts, under the pid its starter knows", async () => {
    const child = lowered(node, ["-e", TREE]);
    const [self, started] = await pids(child.stdout);
    children.push(started);
    expect(self).toBe(child.pid);
    expect([isLowered(self), isLowered(started)]).toEqual([true, true]);
  });

  it("keeps its stdin, stdout and exit code", async () => {
    const child = lowered(node, ["-e", "process.stdin.on('data',(d)=>{process.stdout.write('got '+d);process.exitCode=7;process.stdin.destroy()})"]);
    const exit = once(child, "exit");
    child.stdin.write("hello");
    expect(await text(child.stdout)).toBe("got hello");
    expect(await exit).toEqual([7, null]);
  });

  it.each(["SIGTERM", "SIGKILL"] as const)("ends on %s, as that signal", async (signal) => {
    const child = lowered("/bin/sleep", ["60"]);
    const exit = once(child, "exit");
    child.kill(signal);
    expect(await exit).toEqual([null, signal]);
  });

  it("needs no launcher on the PATH of the process itself", async () => {
    const child = lowered(node, ["-e", TREE.replace("'sleep'", "'/bin/sleep'")], { PATH: "/nowhere" });
    const [self, started] = await pids(child.stdout);
    children.push(started);
    expect([isLowered(self), isLowered(started)]).toEqual([true, true]);
  });

  it("still runs inside the group sandbox it is given", async () => {
    if (!sandboxRunsHere(SANDBOX_EXEC_PATH, SANDBOX_SHELL_PATH)) return;
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "tomo-lower-")));
    try {
      writeFileSync(join(dir, "secret"), "PRIVATE");
      const child = lowered(SANDBOX_EXEC_PATH, ["-p", `(version 1)(allow default)(deny file-read* (literal "${join(dir, "secret")}"))`, SANDBOX_SHELL_PATH, "-c", `cat "${join(dir, "secret")}"; echo ran`]);
      expect(await text(child.stdout)).toBe("ran\n");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("a CLI that ends with an error", () => {
  const user = { type: "user", message: { role: "user", content: "hi" }, parent_tool_use_id: null } as const;
  /** The error a session of the real SDK gives for a CLI that runs `script`. */
  async function failure(script: string, wrap: boolean): Promise<string> {
    const { query } = await vi.importActual<typeof import("@anthropic-ai/claude-agent-sdk")>("@anthropic-ai/claude-agent-sdk");
    const dir = mkdtempSync(join(tmpdir(), "tomo-lower-cli-"));
    const cli = join(dir, "claude");
    writeFileSync(cli, `#!${node}\n${script}`);
    chmodSync(cli, 0o755);
    try {
      const options = wrap ? lowerPriorityCli(env, dir, cli) : { pathToClaudeCodeExecutable: cli };
      expect(options.pathToClaudeCodeExecutable === cli).toBe(!wrap);
      // Input that stays open, as a session's does.
      const prompt = (async function* () { yield user; await new Promise(() => {}); })();
      await query({ prompt, options: { ...options, cwd: dir, env } }).next();
      return "no error";
    } catch (err) {
      return String(err);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it("still says why, word for word what it says at the usual priority", async () => {
    const script = "require('node:fs').writeSync(2,'API Error: prompt is too long');process.exit(3)";
    const why = await failure(script, true);
    expect(why).toContain("exited with code 3");
    expect(why).toContain("prompt is too long");
    expect(why).toBe(await failure(script, false));
  });

  it("is not held up by more stderr than a pipe holds", async () => {
    expect(await failure("require('node:fs').writeSync(2,'x'.repeat(1<<20)+'the reason');process.exit(3)", true)).toContain("the reason");
  });
});

describe("an agent CLI's process", () => {
  it("is lowered with everything it starts, and kill() ends the whole tree", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tomo-lower-acp-"));
    try {
      // On stderr: its stdout is the protocol's.
      writeFileSync(join(dir, "agent.cjs"), TREE.replace("process.stdout.write", "process.stderr.write"));
      const conn = AcpConnection.start({ command: node, args: [join(dir, "agent.cjs")], cwd: dir, env: {} }, { onUpdate: () => {}, onPermission: async () => ({ outcome: "cancelled" }) });
      children.push(conn.pid!);
      await vi.waitFor(() => expect(conn.stderr).toContain("\n"), { timeout: 5000 });
      const [self, started] = conn.stderr.trim().split(" ").map(Number) as [number, number];
      children.push(started);
      expect(self).toBe(conn.pid);
      expect([isLowered(self), isLowered(started)]).toEqual([true, true]);
      await conn.kill();
      await vi.waitFor(() => expect([alive(self), alive(started)]).toEqual([false, false]));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("that is not installed fails with the error it always had", async () => {
    let detail = "";
    AcpConnection.start({ command: "no-such-agent-cli", args: [], cwd: ".", env: {} }, { onUpdate: () => {}, onPermission: async () => ({ outcome: "cancelled" }), onExit: (why) => { detail = why; } });
    await vi.waitFor(() => expect(detail).toBe("could not start: spawn no-such-agent-cli ENOENT"));
  });
});

describe("where the priority cannot be lowered", () => {
  const asIs = { command: node, args: ["-e", "0"] };
  it.each<[string, Launcher | null]>([
    ["a launcher that is not there", ["/no/such/launcher", "-c", "utility"]],
    ["a launcher that starts nothing", [node, "-e", "process.exit(1)"]],
    ["a platform without one", null],
  ])("%s: the command runs as it is", (_name, launcher) => {
    expect(atLowerPriority({ ...asIs, env, cwd }, launcher)).toEqual(asIs);
  });

  it("finds a command by its path, by the child's PATH and from the child's folder", () => {
    const wrapped = (command: string, opts: { PATH?: string; cwd?: string } = {}) =>
      atLowerPriority({ command, args: [], env: { PATH: opts.PATH }, cwd: opts.cwd ?? cwd }).command !== command;
    expect(wrapped("/bin/sh")).toBe(true);
    expect(wrapped("sh", { PATH: "/nowhere:/bin" })).toBe(true);
    expect(wrapped("sh", { PATH: "/nowhere" })).toBe(false);
    expect(wrapped("./sh", { cwd: "/bin" })).toBe(true);
    expect(wrapped("./sh", { cwd: "/" })).toBe(false);
  });
  it("takes the launcher from the daemon's PATH, and starts the very file it tried", () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "tomo-launcher-")));
    try {
      const file = join(dir, "lower");
      const tried = join(dir, "tried");
      writeFileSync(file, `#!/bin/sh\necho "$0 $*" >> "${tried}"\n`);
      chmodSync(file, 0o755);
      const run = (PATH?: string) => atLowerPriority({ ...asIs, env: { PATH }, cwd }, ["lower", "-n"]);
      expect(run(dir)).toEqual(asIs);
      vi.stubEnv("PATH", `${dir}:${process.env.PATH}`);
      const { command, args } = run("/nowhere");
      expect([command, ...args]).toEqual([file, "-n", node, "-e", "0"]);
      expect(readFileSync(tried, "utf8")).toBe(`${file} -n true\n`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
