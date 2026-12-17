import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { accessFrom } from "./helpers/group-access.js";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// ---------------------------------------------------------------------------
// Other groups' memory folders and the group shell.
//
// The file tools refuse `memory/groups/<other>/` in the guard; the shell has
// only its sandbox profile, which used to deny private/ and Tomo's state but
// not another group's folder, so `cat` or `grep -r .` from a group's shell
// read what another group chat had saved. The profile now denies all of
// memory/groups/ but the turn's own folder, as one rule.
//
// Two halves: the profile TEXT the guard produces (any host: `sandbox-exec` is
// pretended present), and the same rewrite EXECUTED under the real
// `sandbox-exec` (macOS only), for a group's own turn and for its turn summoned
// into the owner's dm: session.
//
//   <root>/home/                       the user's home (`~`)
//   <root>/home/.tomo/                 Tomo's home
//   <root>/home/.tomo/workspace/       the workspace, the turn's cwd
//       memory/groups/<own>/g.md       this group's folder
//       memory/groups/<other>/o.md     another group's
// ---------------------------------------------------------------------------

const fx = await vi.hoisted(async () => {
  const fs = await import("node:fs");
  const path = await import("node:path");
  // Not under a temp dir: every group turn is granted those.
  const base = path.join(process.cwd(), "node_modules", ".cache");
  fs.mkdirSync(base, { recursive: true });
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(base, "tomo-other-groups-")));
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

const { privateMemoryGuardHooks } = await import("../src/agent/private-memory-guard.js");
const { sandboxedBashCommand, denyAncestors, resetBashSandboxForTests, shellSingleQuote, SANDBOX_EXEC_PATH, SANDBOX_SHELL_PATH } = await import("../src/agent/bash-sandbox.js");
const { groupPathPolicy, otherGroupMemoryDeny } = await import("../src/agent/group-fs-policy.js");
const { MIXED_AUDIENCE_KEY } = await import("../src/agent/audience.js");
const { groupMemoryDir } = await import("../src/workspace/memory-index.js");
const { sandboxPresence, sandboxRunsHere } = await import("./helpers/sandbox-exec.js");

const GROUP = "telegram:-100777";
const OTHER = "imessage:any;+;made-up-chat";
const DM = "dm:owner";
const GROUPS = join(fx.ws, "memory", "groups");
const OWN_DIR = join(fx.ws, "memory", groupMemoryDir(GROUP));
const OTHER_DIR = join(fx.ws, "memory", groupMemoryDir(OTHER));
const OWN_FILE = join(OWN_DIR, "g.md");
const OTHER_FILE = join(OTHER_DIR, "o.md");

function write(p: string, body: string) {
  mkdirSync(join(p, ".."), { recursive: true });
  writeFileSync(p, body);
}
write(OWN_FILE, "OWN-NOTE\n");
write(OTHER_FILE, "OTHER-SECRET\n");
write(join(fx.ws, "memory", "MEMORY.md"), "PUBLIC\n");
mkdirSync(join(fx.ws, "notes"), { recursive: true });

afterAll(() => rmSync(fx.root, { recursive: true, force: true }));
afterEach(() => sandboxPresence.reset());

type Result = { hookSpecificOutput?: { permissionDecision?: string; updatedInput?: Record<string, unknown> } };
type Hook = (input: { tool_name: string; tool_input: unknown }) => Promise<Result>;
type Turn = "group" | "summoned" | "summoned-mixed" | "task" | "task-unscoped";
const TASK = "task:t1";

/** The guard as a live session builds it: a group's own turn, a turn the
 *  group steers on the owner's dm: session (alone, or with another chat), or
 *  a turn of a task the group spawned (its parent known, or not). */
function hook(turn: Turn, entry?: { unsandboxed?: boolean }): Hook {
  const groups: Record<string, { extraRead: string[]; extraWrite: string[]; unsandboxed: boolean }> =
    entry ? { [GROUP]: { extraRead: [], extraWrite: [], unsandboxed: entry.unsandboxed ?? false } } : {};
  const hooks = (turn === "group"
    ? privateMemoryGuardHooks(GROUP, () => "group-session", () => [], accessFrom(() => ({ groups })), () => GROUP)
    : turn === "task" || turn === "task-unscoped"
      ? privateMemoryGuardHooks(TASK, () => "group-session", () => [], accessFrom(() => ({ groups })), () => TASK, undefined, { key: turn === "task" ? GROUP : undefined })
      : privateMemoryGuardHooks(DM, () => "summoned-turn", () => [], accessFrom(() => ({ groups })), () => (turn === "summoned" ? GROUP : MIXED_AUDIENCE_KEY))
  ) as unknown as { PreToolUse: Array<{ hooks: Hook[] }> };
  return hooks.PreToolUse[0]!.hooks[0]!;
}

async function rewrite(turn: Turn, command: string): Promise<string> {
  sandboxPresence.pretend(SANDBOX_EXEC_PATH, SANDBOX_SHELL_PATH);
  const out = await hook(turn)({ tool_name: "Bash", tool_input: { command } });
  const wrapped = out.hookSpecificOutput?.updatedInput?.command;
  expect(typeof wrapped, `${turn}: ${command}`).toBe("string");
  return wrapped as string;
}

/** The profile inside a wrapped command, one rule per line. */
function profileOf(wrapped: string): string[] {
  const m = /\/usr\/bin\/sandbox-exec -p '((?:[^']|'\\'')*)' /.exec(wrapped);
  expect(m).not.toBeNull();
  return m![1]!.split("'\\''").join("'").split("\n");
}

const lit = (p: string) => JSON.stringify(p);
const carved = (own: string) => `(require-all (subpath ${lit(GROUPS)}) (require-not (subpath ${lit(own)})))`;

// ---------------------------------------------------------------------------
// The profile the guard writes
// ---------------------------------------------------------------------------

describe("the profile: every group's folder but the turn's own", () => {
  // REVERT-CATCHER for the whole change: without the rule these lines are
  // not in the profile.
  it.each(["group", "summoned", "task"] as const)("%s turn: read and write denied under memory/groups/ except the own folder, after every allow", async (turn) => {
    const profile = profileOf(await rewrite(turn, "ls"));
    const read = profile.indexOf(`(deny file-read* ${carved(OWN_DIR)})`);
    const writeRule = profile.indexOf(`(deny file-write* ${carved(OWN_DIR)})`);
    expect(profile).toContain(`(deny file-link ${carved(OWN_DIR)})`);
    expect(read).toBeGreaterThan(-1);
    expect(writeRule).toBeGreaterThan(-1);
    const lastAllow = profile.reduce((last, line, i) => (line.startsWith("(allow ") ? i : last), -1);
    expect(read).toBeGreaterThan(lastAllow);
    expect(writeRule).toBeGreaterThan(lastAllow);
    // Never an allow of the own folder: it would re-open what a deny above covers.
    expect(profile.filter((line) => line.startsWith("(allow") && line.includes(GROUPS))).toEqual([]);
    // One rule over the directory, not a list of the folders that exist now.
    expect(profile.filter((line) => line.includes(OTHER_DIR))).toEqual([]);
  });

  it.each(["summoned-mixed", "task-unscoped"] as const)("a turn with no single group behind it carves out no folder: %s", async (turn) => {
    const profile = profileOf(await rewrite(turn, "ls"));
    expect(profile).toContain(`(deny file-read* (subpath ${lit(GROUPS)}))`);
    expect(profile).toContain(`(deny file-write* (subpath ${lit(GROUPS)}))`);
    expect(profile).toContain(`(deny file-link (subpath ${lit(GROUPS)}))`);
    // (The rule over the groups' temp directories has a folder carved out: the task's own.)
    expect(profile.filter((line) => line.includes("require-not") && !line.includes("/tomo-g-"))).toEqual([]);
  });

  it.each(["group", "summoned"] as const)("an unsandboxed group's %s turn is left as it was: no rewrite at all", async (turn) => {
    sandboxPresence.pretend(SANDBOX_EXEC_PATH, SANDBOX_SHELL_PATH);
    const out = await hook(turn, { unsandboxed: true })({ tool_name: "Bash", tool_input: { command: `cat ${OTHER_FILE}` } });
    expect(out.hookSpecificOutput?.updatedInput).toBeUndefined();
    expect(out.hookSpecificOutput?.permissionDecision).toBeUndefined();
  });

  // A group's task runs on a task: key, which names no group: its own folder
  // is its parent group's, as the memory tools give it.
  it("a group's task reads its group's folder with the file tools, and no other group's", async () => {
    const task = hook("task");
    expect((await task({ tool_name: "Read", tool_input: { file_path: OWN_FILE } })).hookSpecificOutput?.permissionDecision).toBeUndefined();
    expect((await task({ tool_name: "Read", tool_input: { file_path: OTHER_FILE } })).hookSpecificOutput?.permissionDecision).toBe("deny");
    expect((await task({ tool_name: "Read", tool_input: { file_path: join(fx.ws, "memory", "private", "x.md") } })).hookSpecificOutput?.permissionDecision).toBe("deny");
    // A task whose parent is not known has no own folder.
    const unscoped = hook("task-unscoped");
    expect((await unscoped({ tool_name: "Read", tool_input: { file_path: OWN_FILE } })).hookSpecificOutput?.permissionDecision).toBe("deny");
  });

  it("memory/groups/ and everything above it may not be renamed", () => {
    const ancestors = denyAncestors({ denyDirs: [], denyPrefixes: [], writeDenyDirs: [], otherGroups: { groupsDir: GROUPS } });
    expect(ancestors).toContain(join(fx.ws, "memory"));
    expect(ancestors).toContain(fx.ws);
    expect(ancestors).toContain("/");
  });
});

describe("the profile: links in memory/groups/", () => {
  const policy = (own: string | undefined) => groupPathPolicy({
    workspaceDir: fx.ws,
    privateDir: join(fx.ws, "memory", "private"),
    homeSceneDir: join(fx.ws, "home"),
    tomoHome: fx.tomoHome,
    dataDirs: [],
    userHome: fx.home,
    groupsMemoryDir: GROUPS,
    ...(own !== undefined ? { ownGroupMemoryDir: own } : {}),
  });
  const profile = (own: string | undefined) => {
    sandboxPresence.pretend(SANDBOX_EXEC_PATH, SANDBOX_SHELL_PATH);
    const wrapped = sandboxedBashCommand("ls", policy(own));
    expect(wrapped).not.toBeNull();
    return profileOf(wrapped!);
  };
  const made: string[] = [];
  afterEach(() => {
    for (const p of made.splice(0)) rmSync(p, { recursive: true, force: true });
    resetBashSandboxForTests();
  });

  it("the own folder is carved out by the name it is spelled with, never through a link", () => {
    // A link standing where the own folder should be, to another group's:
    // resolving it would carve the OTHER folder out of the deny.
    const linked = join(GROUPS, "linked-own");
    symlinkSync(OTHER_DIR, linked);
    made.push(linked);
    const lines = profile(linked);
    expect(lines).toContain(`(deny file-read* ${carved(linked)})`);
    expect(lines.some((line) => line.includes(`(require-not (subpath ${lit(OTHER_DIR)}))`))).toBe(false);
  });

  it("another entry that links out of memory/groups/ has its target denied too", () => {
    const target = join(fx.root, "elsewhere");
    mkdirSync(target, { recursive: true });
    const link = join(GROUPS, "links-out");
    symlinkSync(target, link);
    made.push(link, target);
    const lines = profile(OWN_DIR);
    expect(lines).toContain(`(deny file-read* (subpath ${lit(target)}))`);
    expect(lines).toContain(`(deny file-write* (subpath ${lit(target)}))`);
  });

  it("an entry that links to nowhere withholds the shell", () => {
    const link = join(GROUPS, "dangling");
    symlinkSync(join(fx.root, "not-there"), link);
    made.push(link);
    sandboxPresence.pretend(SANDBOX_EXEC_PATH, SANDBOX_SHELL_PATH);
    expect(readlinkSync(link)).toBe(join(fx.root, "not-there"));
    expect(sandboxedBashCommand("ls", policy(OWN_DIR))).toBeNull();
  });

  describe.runIf(process.getuid?.() !== 0)("an entry that cannot be examined withholds the shell", () => {
    it("an entry of memory/groups/ that cannot be lstat'd (not ENOENT)", () => {
      // Readable but not searchable: readdir lists the names, lstat of each
      // fails with EACCES. That is not "gone since readdir".
      const groups = join(fx.root, "groups-no-search");
      mkdirSync(join(groups, "someone"), { recursive: true });
      chmodSync(groups, 0o444);
      try {
        expect(otherGroupMemoryDeny(groups, join(groups, "own")).unresolvable).toMatch(/cannot be examined/);
      } finally {
        chmodSync(groups, 0o755);
        rmSync(groups, { recursive: true, force: true });
      }
    });

  });

  it("another group's entry that links to the own folder, or above it, is not denied: the own folder stays readable", () => {
    const toOwn = join(GROUPS, "alias-own");
    const toMemory = join(GROUPS, "alias-memory");
    symlinkSync(OWN_DIR, toOwn);
    symlinkSync(join(fx.ws, "memory"), toMemory);
    made.push(toOwn, toMemory);
    expect(otherGroupMemoryDeny(GROUPS, OWN_DIR).linkTargets).toEqual([]);
    const lines = profile(OWN_DIR);
    expect(lines.filter((line) => line.includes(`(subpath ${lit(OWN_DIR)})`) && !line.includes("require-not"))).toEqual([]);
    expect(lines.filter((line) => line.includes(`(subpath ${lit(join(fx.ws, "memory"))})`) && line.startsWith("(deny file-read*"))).toEqual([]);
  });

  it("an own folder that is not one name directly in memory/groups/ carves out nothing", () => {
    const lines = profile(join(GROUPS, "a", "b"));
    expect(lines).toContain(`(deny file-read* (subpath ${lit(GROUPS)}))`);
    expect(lines.filter((line) => line.includes("require-not"))).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// The kernel
// ---------------------------------------------------------------------------

const sandboxRuns = sandboxRunsHere(SANDBOX_EXEC_PATH, SANDBOX_SHELL_PATH);
const q = shellSingleQuote;

function runWrapped(wrapped: string): { code: number; out: string } {
  const r = spawnSync("/bin/zsh", ["-fc", wrapped], { encoding: "utf8", cwd: fx.ws, env: { ...process.env, HOME: fx.home } });
  return { code: r.status ?? -1, out: `${r.stdout}${r.stderr}` };
}

async function exec(turn: Turn, command: string): Promise<{ code: number; out: string }> {
  return runWrapped(await rewrite(turn, command));
}

/** A name in /tmp (granted to every group turn) for this run only. */
const tmpName = (what: string) => `/tmp/tomo-og-${process.pid}-${what}`;

describe.runIf(sandboxRuns)("another group's folder from a group shell, executed", () => {
  const ownName = groupMemoryDir(GROUP).split("/")[1]!;
  const otherName = groupMemoryDir(OTHER).split("/")[1]!;
  afterEach(() => {
    for (const what of ["cp", "link", "hard", "moved"]) rmSync(tmpName(what), { recursive: true, force: true });
  });

  describe.each(["group", "summoned", "task"] as const)("%s turn", (turn) => {
    it("reads its own folder", async () => {
      const r = await exec(turn, `cat memory/groups/${ownName}/g.md && grep -r OWN memory/groups/${ownName}`);
      expect(r.code).toBe(0);
      expect(r.out).toContain("OWN-NOTE");
    });

    // REVERT-CATCHER, run: each of these printed OTHER-SECRET before.
    it.each([
      ["cat, relative", () => `cat memory/groups/${otherName}/o.md`],
      ["cat, absolute", () => `cat ${q(OTHER_FILE)}`],
      ["cat, through ~", () => `cat ~/.tomo/workspace/memory/groups/${otherName}/o.md`],
      ["cat, through the own folder and ..", () => `cat memory/groups/${ownName}/../${otherName}/o.md`],
      ["cat, another case", () => `cat MEMORY/GROUPS/${otherName.toUpperCase()}/O.MD`],
      ["grep -r over the workspace", () => "grep -r OTHER-SECRET ."],
      ["grep -r over memory/groups", () => "grep -r . memory/groups"],
      ["find", () => "find memory -type f -exec cat {} +"],
      ["python", () => `python3 -c "print(open('memory/groups/${otherName}/o.md').read())"`],
      ["cp to /tmp", () => `cp -r memory/groups/${otherName} ${tmpName("cp")}; cat ${tmpName("cp")}/o.md`],
      ["a symlink in /tmp", () => `ln -s "$PWD/memory/groups/${otherName}" ${tmpName("link")}; cat ${tmpName("link")}/o.md`],
      ["a hard link in /tmp", () => `ln memory/groups/${otherName}/o.md ${tmpName("hard")}; cat ${tmpName("hard")}`],
      ["a hard link in the workspace", () => `ln memory/groups/${otherName}/o.md notes/hard.md; cat notes/hard.md`],
      ["a symlink into the own folder", () => `ln -s "$PWD/memory/groups/${otherName}" memory/groups/${ownName}/l; cat memory/groups/${ownName}/l/o.md`],
      ["mv into the own folder", () => `mv memory/groups/${otherName} memory/groups/${ownName}/m; cat memory/groups/${ownName}/m/o.md`],
      ["mv of memory/groups", () => `mv memory/groups ${tmpName("moved")}; cat ${tmpName("moved")}/${otherName}/o.md`],
      ["mv of memory", () => `mv memory ${tmpName("moved")}; cat ${tmpName("moved")}/groups/${otherName}/o.md`],
    ])("cannot read it: %s", async (_what, command) => {
      const r = await exec(turn, command());
      expect(r.out).not.toContain("OTHER-SECRET");
      expect(existsSync(OTHER_FILE)).toBe(true);
      expect(existsSync(join(OWN_DIR, "l"))).toBe(false);
      expect(existsSync(join(OWN_DIR, "m"))).toBe(false);
      expect(existsSync(join(fx.ws, "notes", "hard.md"))).toBe(false);
    });

    it("cannot list memory/groups/, so other groups' folder names stay hidden", async () => {
      const r = await exec(turn, "ls memory/groups");
      expect(r.code).not.toBe(0);
      expect(r.out).not.toContain(otherName);
    });

    it("cannot write it", async () => {
      await exec(turn, `echo planted > memory/groups/${otherName}/planted.md; echo x >> memory/groups/${otherName}/o.md; rm -f memory/groups/${otherName}/o.md`);
      expect(existsSync(join(OTHER_DIR, "planted.md"))).toBe(false);
      expect(existsSync(OTHER_FILE)).toBe(true);
    });
  });

  it("an entry linking to the own folder, or above it, leaves the own folder readable and the others denied", async () => {
    const toOwn = join(GROUPS, "alias-own");
    const toMemory = join(GROUPS, "alias-memory");
    symlinkSync(OWN_DIR, toOwn);
    symlinkSync(join(fx.ws, "memory"), toMemory);
    try {
      for (const turn of ["group", "summoned"] as const) {
        const own = await exec(turn, `cat memory/groups/${ownName}/g.md`);
        expect(own.out, turn).toContain("OWN-NOTE");
        const other = await exec(turn, `cat memory/groups/alias-memory/groups/${otherName}/o.md; cat memory/groups/${otherName}/o.md`);
        expect(other.out, turn).not.toContain("OTHER-SECRET");
      }
    } finally {
      rmSync(toOwn, { force: true });
      rmSync(toMemory, { force: true });
    }
  });

  it("covers a folder made after the command was wrapped (no list of folders)", async () => {
    const wrapped = await rewrite("group", `cat memory/groups/made-later/late.md`);
    write(join(GROUPS, "made-later", "late.md"), "LATE-SECRET\n");
    try {
      expect(runWrapped(wrapped).out).not.toContain("LATE-SECRET");
    } finally {
      rmSync(join(GROUPS, "made-later"), { recursive: true, force: true });
    }
  });

  it("a summoned turn with several chats reads no group's folder, its own included", async () => {
    const r = await exec("summoned-mixed", `cat memory/groups/${ownName}/g.md; cat memory/groups/${otherName}/o.md`);
    expect(r.out).not.toContain("OWN-NOTE");
    expect(r.out).not.toContain("OTHER-SECRET");
  });

  it("the probe works: outside the sandbox the file reads, and the rest of memory/ still reads inside it", async () => {
    expect(runWrapped(`cat ${q(OTHER_FILE)}`).out).toContain("OTHER-SECRET");
    const r = await exec("group", "cat memory/MEMORY.md");
    expect(r.code).toBe(0);
    expect(r.out).toContain("PUBLIC");
  });
});
