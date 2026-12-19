import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// ---------------------------------------------------------------------------
// `memory.visible` / `memory.core` in a group's policy (#1075), where the
// guards hold it: the file tools, attachments, and the group's sandboxed shell
// (profile text on any host; executed under the real sandbox-exec on macOS).
// Unset, the group reads shared memory as before.
//
//   <root>/home/.tomo/workspace/memory/
//       MEMORY.md                 the core
//       work/a.md                 a folder the policy opens
//       infra/b.md                one it does not
//       incoming-images/i.txt     an inbound attachment (always readable)
//       groups/<own>/g.md         the group's own folder (always readable)
//       linked -> <root>/outside  a link out of memory/ the policy does not open
//       proj -> workspace/projects  a link out of memory/ with a folder the policy opens below it (open/)
// ---------------------------------------------------------------------------

const fx = await vi.hoisted(async () => {
  const fs = await import("node:fs");
  const path = await import("node:path");
  // Not under a temp dir: every group turn is granted those.
  const base = path.join(process.cwd(), "node_modules", ".cache");
  fs.mkdirSync(base, { recursive: true });
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(base, "tomo-memory-view-")));
  const home = path.join(root, "home");
  const tomoHome = path.join(home, ".tomo");
  return { root, home, tomoHome, ws: path.join(tomoHome, "workspace") };
});

vi.mock("node:fs", async (importOriginal) =>
  (await import("./helpers/sandbox-exec.js")).fsWithSandboxPresence(await importOriginal()));
vi.mock("../src/config.js", () => ({
  config: { workspaceDir: fx.ws, tomoHome: fx.tomoHome, sessionsDir: join(fx.tomoHome, "data", "sessions") },
}));
vi.mock("../src/workspace/index.js", () => ({
  MEMORY_DIR: join(fx.ws, "memory"),
  PRIVATE_MEMORY_DIR: join(fx.ws, "memory", "private"),
  HOME_SCENE_DIR: join(fx.ws, "home"),
  PRIVATE_MEMORY_SUBDIR: "private",
}));
vi.mock("../src/logger.js", () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const { hiddenMemoryDeny } = await import("../src/agent/group-fs-policy.js");
const { assessGroupPermission, attachmentBarredFor, privateMemoryGuardHooks } = await import("../src/agent/private-memory-guard.js");
const { resetBashSandboxForTests, shellSingleQuote, SANDBOX_EXEC_PATH, SANDBOX_SHELL_PATH } = await import("../src/agent/bash-sandbox.js");
const { resolveGroupPolicy } = await import("../src/permissions/group-policy.js");
const { groupMemoryDir } = await import("../src/workspace/memory-index.js");
const { sandboxPresence, sandboxRunsHere } = await import("./helpers/sandbox-exec.js");
type Entry = import("../src/permissions/policy-config.js").GroupPolicyEntry;

const GROUP = "telegram:-100777";
const MEM = join(fx.ws, "memory");
const OWN_DIR = join(MEM, groupMemoryDir(GROUP));
const OUTSIDE = join(fx.root, "outside");

function write(p: string, body: string) {
  mkdirSync(join(p, ".."), { recursive: true });
  writeFileSync(p, body);
}
write(join(MEM, "MEMORY.md"), "CORE-LINE\n");
write(join(MEM, "work", "a.md"), "WORK-NOTE\n");
write(join(MEM, "infra", "b.md"), "INFRA-SECRET\n");
write(join(MEM, "incoming-images", "i.txt"), "ATTACHMENT\n");
write(join(OWN_DIR, "g.md"), "OWN-NOTE\n");
write(join(OUTSIDE, "o.md"), "LINKED-SECRET\n");
symlinkSync(OUTSIDE, join(MEM, "linked"));
const PROJECTS = join(fx.ws, "projects");
write(join(PROJECTS, "open", "p.md"), "PROJECT-OPEN\n");
write(join(PROJECTS, "closed", "c.md"), "PROJECT-CLOSED\n");
symlinkSync(PROJECTS, join(MEM, "proj"));
mkdirSync(join(fx.ws, "notes"), { recursive: true });

afterAll(() => rmSync(fx.root, { recursive: true, force: true }));
afterEach(() => {
  sandboxPresence.reset();
  resetBashSandboxForTests();
});

type Result = { hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string; updatedInput?: Record<string, unknown> } };
type Hook = (input: { tool_name: string; tool_input: unknown }) => Promise<Result>;

const VIEW: Entry = { memory: { visible: ["work/"], core: false } };
/** A folder opened below a link in memory/. */
const DEEP: Entry = { memory: { visible: ["work/", "proj/open/"] } };
const accessOf = (entry: Entry | undefined) => (key: string) => resolveGroupPolicy(key, { groupPolicies: entry ? { [GROUP]: entry } : {} }).barred;

/** The guard of the group's own session under `entry` (undefined: no policy at all). */
function hook(entry: Entry | undefined): Hook {
  const hooks = privateMemoryGuardHooks(GROUP, () => "group-session", () => [], accessOf(entry), () => GROUP) as unknown as { PreToolUse: Array<{ hooks: Hook[] }> };
  return hooks.PreToolUse[0]!.hooks[0]!;
}
const decision = async (entry: Entry | undefined, tool_name: string, tool_input: Record<string, unknown>) =>
  (await hook(entry)({ tool_name, tool_input })).hookSpecificOutput?.permissionDecision ?? "allow";

async function rewrite(entry: Entry | undefined, command: string): Promise<string> {
  sandboxPresence.pretend(SANDBOX_EXEC_PATH, SANDBOX_SHELL_PATH);
  const out = await hook(entry)({ tool_name: "Bash", tool_input: { command } });
  const wrapped = out.hookSpecificOutput?.updatedInput?.command;
  expect(typeof wrapped, command).toBe("string");
  return wrapped as string;
}

describe("the file tools", () => {
  it("unset: read every shared folder and MEMORY.md, as before", async () => {
    for (const entry of [undefined, {}] as const) {
      for (const file of ["infra/b.md", "work/a.md", "MEMORY.md"]) expect(await decision(entry, "Read", { file_path: join(MEM, file) }), file).toBe("allow");
    }
  });

  it("with it: only the folders it names, the own folder and attachments; not MEMORY.md with core false", async () => {
    expect(await decision(VIEW, "Read", { file_path: join(MEM, "work", "a.md") })).toBe("allow");
    expect(await decision(VIEW, "Read", { file_path: join(OWN_DIR, "g.md") })).toBe("allow");
    expect(await decision(VIEW, "Read", { file_path: join(MEM, "incoming-images", "i.txt") })).toBe("allow");
    for (const path of [join(MEM, "infra", "b.md"), join(MEM, "MEMORY.md"), join(MEM, "INFRA", "B.md"), join(MEM, "work", "..", "infra", "b.md"), join(MEM, "linked", "o.md"), "memory/infra/b.md"]) {
      expect(await decision(VIEW, "Read", { file_path: path }), path).toBe("deny");
    }
    expect(await decision(VIEW, "Grep", { pattern: "x", path: join(MEM, "infra") })).toBe("deny");
    expect(await decision(VIEW, "Glob", { pattern: "*", path: join(MEM, "infra") })).toBe("deny");
    // A visible folder named through a link into a hidden one is judged where it leads.
    symlinkSync(join(MEM, "infra"), join(fx.ws, "notes", "to-infra"));
    try {
      expect(await decision(VIEW, "Read", { file_path: join(fx.ws, "notes", "to-infra", "b.md") })).toBe("deny");
    } finally { rmSync(join(fx.ws, "notes", "to-infra")); }
    // MEMORY.md stays readable when only folders are limited.
    expect(await decision({ memory: { visible: ["work"] } }, "Read", { file_path: join(MEM, "MEMORY.md") })).toBe("allow");
  });

  it("with it: a search is judged by the directory it walks: an absolute Glob pattern, and a search at or above memory/", async () => {
    // An absolute pattern replaces `path`: with none, and beside a visible one.
    expect(await decision(VIEW, "Glob", { pattern: join(MEM, "infra", "**") })).toBe("deny");
    expect(await decision(VIEW, "Glob", { pattern: join(MEM, "infra", "**"), path: join(MEM, "work") })).toBe("deny");
    // (A search inside memory/ that is allowed at all, the own folder's, stays so.)
    expect(await decision(VIEW, "Glob", { pattern: join(OWN_DIR, "**") })).toBe("allow");
    // At or above memory/, the walk goes through every folder (refused for groups already, as it passes private memory).
    for (const input of [{ pattern: "INFRA", path: MEM }, { pattern: "INFRA", path: fx.ws }, { pattern: "INFRA" }]) expect(await decision(VIEW, "Grep", input), JSON.stringify(input)).toBe("deny");
    expect(await decision(VIEW, "Glob", { pattern: "memory/infra/**", path: fx.ws })).toBe("deny");
    // Unset: as before.
    expect(await decision(undefined, "Glob", { pattern: join(MEM, "infra", "**") })).toBe("allow");
  });

  it("with it: a message's attachment from a hidden folder, written relative to the workspace, is refused", async () => {
    expect(await decision(VIEW, "mcp__tomo-internal__send_message", { channel: "telegram", chat_id: "1", message: "MEDIA:memory/infra/b.md" })).toBe("deny");
    expect(await decision(VIEW, "mcp__tomo-internal__send_message", { channel: "telegram", chat_id: "1", message: "MEDIA:memory/work/a.md" })).toBe("allow");
  });

  it("with it: an attachment from a hidden folder is dropped", () => {
    const barred = (entry: Entry | undefined, file: string) => attachmentBarredFor(join(MEM, file), "group-session", GROUP, () => GROUP, accessOf(entry));
    expect(barred(VIEW, "infra/b.md")).toBe(true);
    expect(barred(VIEW, "MEMORY.md")).toBe(true);
    expect(barred(undefined, "infra/b.md")).toBe(false);
  });
});

describe("asking the owner for a path (request_permission)", () => {
  const assess = (entry: Entry, path: string, access: "read" | "write") => assessGroupPermission(accessOf(entry)(GROUP), path, access, GROUP, true).verdict;
  it("a hidden part of memory, or MEMORY.md held back, is never put to the owner; what the group sees is not refused for it", () => {
    expect(assess(VIEW, join(MEM, "infra", "b.md"), "read")).toBe("never");
    expect(assess(VIEW, join(MEM, "MEMORY.md"), "read")).toBe("never");
    expect(assess(VIEW, join(MEM, "work", "a.md"), "read")).not.toBe("never");
  });
});

describe("the shell's profile", () => {
  const lit = (p: string) => JSON.stringify(p);
  it("unset: no rule over memory/", async () => {
    const wrapped = await rewrite(undefined, "ls");
    expect(wrapped).not.toContain(`(require-all (subpath ${lit(MEM)})`);
  });

  it("with it: one rule over memory/, what the group sees carved out inside it, and the link's target denied", async () => {
    const wrapped = await rewrite(VIEW, "ls");
    expect(wrapped).toContain(`(deny file-read* (require-all (subpath ${lit(MEM)}) (require-not (subpath ${lit(join(MEM, "work"))})) (require-not (subpath ${lit(OWN_DIR)}))`);
    expect(wrapped).toContain(`(deny file-read* (subpath ${lit(OUTSIDE)}))`);
  });

  it("with a folder opened below a link: the link's target denied but for that folder", async () => {
    const wrapped = await rewrite(DEEP, "ls");
    expect(wrapped).toContain(`(deny file-read* (require-all (subpath ${lit(PROJECTS)}) (require-not (subpath ${lit(join(PROJECTS, "open"))}))))`);
    expect(wrapped).not.toContain(`(deny file-read* (subpath ${lit(PROJECTS)}))`);
  });
});

describe("MEMORY.md as a link", () => {
  const dir = join(fx.root, "core-link");
  const target = join(fx.root, "core-target.md");
  write(target, "LINKED-CORE\n");
  mkdirSync(join(dir, "memory", "work"), { recursive: true });
  symlinkSync(target, join(dir, "memory", "MEMORY.md"));
  const memoryDir = join(dir, "memory");

  it("not kept (core false), with every folder open or some: its target is denied too", () => {
    expect(hiddenMemoryDeny({ memoryDir, keepDirs: "all", keepCore: false }).linkTargets).toEqual([target]);
    expect(hiddenMemoryDeny({ memoryDir, keepDirs: [join(memoryDir, "work")], keepCore: false }).linkTargets).toEqual([target]);
  });

  it("kept: left alone", () => {
    expect(hiddenMemoryDeny({ memoryDir, keepDirs: "all", keepCore: true }).linkTargets).toEqual([]);
    expect(hiddenMemoryDeny({ memoryDir, keepDirs: [join(memoryDir, "work")], keepCore: true }).linkTargets).toEqual([]);
  });
});

const sandboxRuns = sandboxRunsHere(SANDBOX_EXEC_PATH, SANDBOX_SHELL_PATH);
const q = shellSingleQuote;
function run(wrapped: string): { code: number; out: string } {
  const r = spawnSync("/bin/zsh", ["-fc", wrapped], { encoding: "utf8", cwd: fx.ws, env: { ...process.env, HOME: fx.home } });
  return { code: r.status ?? -1, out: `${r.stdout}${r.stderr}` };
}

describe.runIf(sandboxRuns)("the shell, executed", () => {
  it("unset: reads every shared folder, as before", async () => {
    const r = run(await rewrite(undefined, "cat memory/infra/b.md memory/MEMORY.md"));
    expect(r.out).toContain("INFRA-SECRET");
    expect(r.out).toContain("CORE-LINE");
  });

  it("with it: reads what it sees", async () => {
    const r = run(await rewrite(VIEW, `cat memory/work/a.md memory/incoming-images/i.txt ${q(join(OWN_DIR, "g.md"))}`));
    expect(r.code).toBe(0);
    expect(r.out).toContain("WORK-NOTE");
    expect(r.out).toContain("ATTACHMENT");
    expect(r.out).toContain("OWN-NOTE");
  });

  // REVERT-CATCHER, run: each of these printed the hidden text without the rule.
  it.each([
    ["cat", "cat memory/infra/b.md"],
    ["cat, absolute", `cat ${q(join(MEM, "infra", "b.md"))}`],
    ["cat, another case", "cat MEMORY/INFRA/B.MD"],
    ["MEMORY.md (core false)", "cat memory/MEMORY.md"],
    ["grep -r over the workspace", "grep -r -e INFRA-SECRET -e CORE-LINE ."],
    ["find", "find memory -type f -exec cat {} +"],
    ["through the link out of memory/", "cat memory/linked/o.md"],
    ["python", `python3 -c "print(open('memory/infra/b.md').read())"`],
  ])("cannot read the rest: %s", async (_what, command) => {
    const r = run(await rewrite(VIEW, command));
    expect(r.out).not.toContain("INFRA-SECRET");
    expect(r.out).not.toContain("CORE-LINE");
    expect(r.out).not.toContain("LINKED-SECRET");
  });

  it("reads a folder opened below a link, and nothing else the link leads to", async () => {
    const open = run(await rewrite(DEEP, "cat memory/proj/open/p.md"));
    expect(open.out).toContain("PROJECT-OPEN");
    const closed = run(await rewrite(DEEP, `cat memory/proj/closed/c.md ${q(join(PROJECTS, "closed", "c.md"))}`));
    expect(closed.out).not.toContain("PROJECT-CLOSED");
  });

  it("cannot list memory/, so the names of hidden folders stay hidden", async () => {
    const r = run(await rewrite(VIEW, "ls memory"));
    expect(r.out).not.toContain("infra");
  });
});
