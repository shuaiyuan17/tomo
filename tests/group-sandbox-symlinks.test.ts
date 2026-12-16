import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { accessFrom } from "./helpers/group-access.js";
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// ---------------------------------------------------------------------------
// No new symlinks from a group shell.
//
// THE RACE THIS CLOSES. Creating a symlink does not read its target, so a
// group shell could `ln -s` a link into memory/private/ although it cannot
// read there. A process it starts in the background outlives the Bash call
// and swaps a harmless path between a plain file and that link. The file
// tools' gates resolve the path when they judge the call; the CLI opens the
// file afterwards. A swap that lands in between hands the model the private
// file (measured on main with the gates called directly: 27 reads in 300).
//
// The profile now refuses to create a symlink anywhere, so there is nothing
// to swap in. Two halves, as in the other sandbox tests: the profile TEXT
// (any host; `sandbox-exec` is pretended present) and the rewrite EXECUTED
// under the real `sandbox-exec` (macOS only), for a group's own turn and for
// its turn summoned into the owner's dm: session.
// ---------------------------------------------------------------------------

const fx = await vi.hoisted(async () => {
  const fs = await import("node:fs");
  const path = await import("node:path");
  // Not under a temp dir: every group turn is granted those.
  const base = path.join(process.cwd(), "node_modules", ".cache");
  fs.mkdirSync(base, { recursive: true });
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(base, "tomo-symlinks-")));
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
const { shellSingleQuote, SANDBOX_EXEC_PATH, SANDBOX_SHELL_PATH } = await import("../src/agent/bash-sandbox.js");
const { sandboxPresence, sandboxRunsHere } = await import("./helpers/sandbox-exec.js");

const GROUP = "telegram:-100555";
const DM = "dm:owner";
const PRIVATE = join(fx.ws, "memory", "private", "note.md");
const NOTES = join(fx.ws, "notes");
/** A link the OWNER made earlier, in a place a group may write. */
const OWNER_LINK = join(NOTES, "owner-made-link");

function write(p: string, body: string) {
  mkdirSync(join(p, ".."), { recursive: true });
  writeFileSync(p, body);
}
write(PRIVATE, "PRIVATE-SECRET\n");
write(join(fx.ws, "memory", "MEMORY.md"), "PUBLIC\n");
mkdirSync(NOTES, { recursive: true });
symlinkSync(join(fx.ws, "memory", "MEMORY.md"), OWNER_LINK);

afterAll(() => rmSync(fx.root, { recursive: true, force: true }));
afterEach(() => sandboxPresence.reset());

type Result = { hookSpecificOutput?: { permissionDecision?: string; updatedInput?: Record<string, unknown> } };
type Hook = (input: { tool_name: string; tool_input: unknown }) => Promise<Result>;
type Turn = "group" | "summoned";

/** The guard as a live session builds it, for a group's own turn or its summoned turn. */
function hook(turn: Turn, entry?: { unsandboxed?: boolean }): Hook {
  const groups: Record<string, { extraRead: string[]; extraWrite: string[]; unsandboxed: boolean }> =
    entry ? { [GROUP]: { extraRead: [], extraWrite: [], unsandboxed: entry.unsandboxed ?? false } } : {};
  const hooks = (turn === "group"
    ? privateMemoryGuardHooks(GROUP, () => "group-session", () => [], accessFrom(() => ({ groups })), () => GROUP)
    : privateMemoryGuardHooks(DM, () => "summoned-turn", () => [], accessFrom(() => ({ groups })), () => GROUP)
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

function profileOf(wrapped: string): string[] {
  const m = /\/usr\/bin\/sandbox-exec -p '((?:[^']|'\\'')*)' /.exec(wrapped);
  expect(m).not.toBeNull();
  return m![1]!.split("'\\''").join("'").split("\n");
}

const SYMLINK_DENY = "(deny file-write-create (vnode-type SYMLINK))";

describe("the profile: no new symlinks", () => {
  // REVERT-CATCHER: without the rule the line is not there.
  it.each(["group", "summoned"] as const)("%s turn: symlink creation is denied, after every allow", async (turn) => {
    const profile = profileOf(await rewrite(turn, "ls"));
    const at = profile.indexOf(SYMLINK_DENY);
    expect(at).toBeGreaterThan(-1);
    const lastAllow = profile.reduce((last, line, i) => (line.startsWith("(allow ") ? i : last), -1);
    expect(at).toBeGreaterThan(lastAllow);
  });

  it.each(["group", "summoned"] as const)("an unsandboxed group's %s turn is left as it was: no rewrite at all", async (turn) => {
    sandboxPresence.pretend(SANDBOX_EXEC_PATH, SANDBOX_SHELL_PATH);
    const out = await hook(turn, { unsandboxed: true })({ tool_name: "Bash", tool_input: { command: "ln -s a b" } });
    expect(out.hookSpecificOutput?.updatedInput).toBeUndefined();
    expect(out.hookSpecificOutput?.permissionDecision).toBeUndefined();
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

const isLink = (p: string): boolean => {
  try { return lstatSync(p).isSymbolicLink(); } catch { return false; }
};

describe.runIf(sandboxRuns)("symlinks from a group shell, executed", () => {
  const made = ["ln-link", "py-link", "renamed-link", "race.md", "race.tmp", "plain.txt", "plain-dir"].map((name) => join(NOTES, name));
  afterEach(() => {
    for (const p of made) rmSync(p, { recursive: true, force: true });
    if (!isLink(OWNER_LINK)) symlinkSync(join(fx.ws, "memory", "MEMORY.md"), OWNER_LINK);
  });

  describe.each(["group", "summoned"] as const)("%s turn", (turn) => {
    it("cannot `ln -s`", async () => {
      const r = await exec(turn, `ln -s ${q(PRIVATE)} notes/ln-link`);
      expect(r.code).not.toBe(0);
      expect(isLink(join(NOTES, "ln-link"))).toBe(false);
    });

    it("cannot symlink(2) from an interpreter", async () => {
      const r = await exec(turn, `python3 -c "import os; os.symlink('../memory/'+'private/note.md', 'notes/py-link')"`);
      expect(r.code).not.toBe(0);
      expect(isLink(join(NOTES, "py-link"))).toBe(false);
    });

    it("cannot rename an existing link (the rename creates the link at its new name)", async () => {
      const r = await exec(turn, "mv notes/owner-made-link notes/renamed-link");
      expect(r.code).not.toBe(0);
      expect(isLink(OWNER_LINK)).toBe(true);
      expect(isLink(join(NOTES, "renamed-link"))).toBe(false);
    });

    it("still writes plain files and makes directories", async () => {
      const r = await exec(turn, "echo plain > notes/plain.txt && mkdir notes/plain-dir && mv notes/plain.txt notes/plain-dir/ && cat notes/plain-dir/plain.txt");
      expect(r.code).toBe(0);
      expect(r.out).toContain("plain");
    });

    // The race, made deterministic: the gate judges a path while it is a plain
    // file and allows the Read; a command from the sandbox then tries to swap
    // a link into private/ under that name before the file is opened. The
    // swap must fail, so what is opened is still the file the gate judged.
    it("the race: after the gate allows a Read, the sandboxed swap to a private link fails, and the open reads the judged file", async () => {
      const race = join(NOTES, "race.md");
      write(race, "harmless\n");
      const read = await hook(turn)({ tool_name: "Read", tool_input: { file_path: race } });
      expect(read.hookSpecificOutput?.permissionDecision).not.toBe("deny");
      await exec(turn, `ln -sf ${q(PRIVATE)} notes/race.tmp && mv -f notes/race.tmp notes/race.md`);
      expect(isLink(race)).toBe(false);
      expect(readFileSync(race, "utf8")).toBe("harmless\n");
    });
  });

  it("the probe works: outside the sandbox the same swap succeeds and the open reads private memory", () => {
    const race = join(NOTES, "race.md");
    write(race, "harmless\n");
    runWrapped(`ln -sf ${q(PRIVATE)} notes/race.tmp && mv -f notes/race.tmp notes/race.md`);
    expect(readFileSync(race, "utf8")).toBe("PRIVATE-SECRET\n");
    expect(existsSync(PRIVATE)).toBe(true);
  });
});
