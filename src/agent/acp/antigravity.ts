/**
 * Google's Antigravity CLI (`agy acp`) as an agent of the acp backend: what
 * it needs besides the protocol to run fenced, and read-only.
 *
 * Its terminal sandbox (`--sandbox`: sandbox-exec, default deny, no outbound
 * network) holds over ACP, but three things go round it, each found by
 * running it (1.5.32), so each is closed here:
 *
 * - **The owner's own settings.** An `allow: ["command(x)"]` rule in
 *   ~/.gemini/antigravity-cli/settings.json lets a matching command run
 *   OUTSIDE the sandbox with no permission request. So every task has a
 *   gemini directory of its own (`--gemini-dir`) holding only the settings
 *   written here, again before every start. The sign-in is not in there: the
 *   CLI keeps it in the system keychain and reads it itself.
 * - **The repository.** `.agents/hooks.json` and `.agents/mcp_config.json` in
 *   the session's directory (or in any `--add-dir`) are run outside the
 *   sandbox, with no trust prompt. So the session is opened in an empty
 *   directory Tomo made, and the task's `cwd` is only granted by a
 *   `read_file(...)` rule, which mounts it read-only and looks for no
 *   customizations there.
 * - **A sandbox that is not there.** Where sandbox-exec can't be used,
 *   `--sandbox` has no effect and says nothing, and no ACP message tells. So
 *   each start has the agent run one fixed command first (`fenceProbe`) and
 *   reads what the TOOL printed, never what the model says about it.
 */
import { randomBytes } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { isEnoent } from "../../fs-utils.js";

/** One task's directory for the CLI, `<tomoHome>/data/acp/<task id>/`. */
export interface AntigravityHome {
  root: string;
  /** `--gemini-dir`: settings, conversations, logs. */
  gemini: string;
  /** Where the process and its sessions are opened: always empty. */
  work: string;
  /** The fence probe's decoy: readable by the owner's account, granted to nobody. */
  fence: string;
}

export function antigravityHome(dataDir: string, taskId: string): AntigravityHome {
  if (!/^s\d+$/.test(taskId)) throw new Error(`not a task id: ${taskId}`);
  const root = join(dataDir, "acp", taskId);
  return { root, gemini: join(root, "gemini"), work: join(root, "work"), fence: join(root, "fence") };
}

/**
 * Make the task's directory and write its settings (whole, at every start:
 * whatever was there is not trusted). `readable` is granted to the file tools
 * and to the sandboxed shell, read-only.
 */
export function prepareAntigravityHome(home: AntigravityHome, readable: readonly string[]): void {
  const settingsDir = join(home.gemini, "antigravity-cli");
  mkdirSync(dirname(home.root), { recursive: true, mode: 0o700 });
  // Customizations in either would run outside the sandbox. The sandbox lets
  // the agent write to neither; made anew all the same.
  for (const dir of [home.work, join(home.gemini, "config")]) rmIfInside(home.root, dir);
  for (const dir of [home.root, home.gemini, settingsDir, home.work, home.fence]) {
    try { mkdirSync(dir, { mode: 0o700 }); } catch (err) { if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err; }
    if (!lstatSync(dir).isDirectory()) throw new Error(`${dir} is not a directory`);
  }
  const file = join(settingsDir, "settings.json");
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(antigravitySettings(readable), null, 2), { mode: 0o600 });
  renameSync(tmp, file);
}

function rmIfInside(root: string, dir: string): void {
  // Only under directories that are really there: a link on the way would delete elsewhere.
  for (const parent of [root, dirname(dir)]) {
    try { if (!lstatSync(parent).isDirectory()) return; } catch (err) { if (isEnoent(err)) return; throw err; }
  }
  rmSync(dir, { recursive: true, force: true });
}

/**
 * The daemon's own variables the CLI gets. Its sandboxed shell can read all
 * it is started with, and what the shell prints goes to the vendor: no token
 * of the daemon's environment, and none of the CLI's own switches. The proxy
 * settings it needs to connect at all go as they are, a password in them too.
 */
export function antigravityEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const keep = /^(PATH|HOME|USER|LOGNAME|SHELL|TMPDIR|LANG|LC_\w+|TZ|TERM|SSL_CERT_FILE|SSL_CERT_DIR|(https?|no|all)_proxy)$/i;
  return Object.fromEntries(Object.entries(env).filter(([name]) => keep.test(name)));
}

export function antigravitySettings(readable: readonly string[]): Record<string, unknown> {
  return {
    enableTerminalSandbox: true,
    // Sandboxed commands run; one outside the sandbox asks (and is refused).
    // Without a working sandbox every command asks.
    toolPermission: "proceed-in-sandbox",
    agentMode: "",
    allowNonWorkspaceAccess: false,
    // Never the owner's paid credits once the plan's quota is gone.
    useG1Credits: false,
    permissions: {
      allow: readable.map((dir) => `read_file(${ruleTarget(dir)})`),
      deny: ["write_file(*)"],
    },
  };
}

/** A path as a permission rule's target; one the rule syntax could read differently is refused. */
function ruleTarget(path: string): string {
  // eslint-disable-next-line no-control-regex
  if (!path.startsWith("/") || path === "/" || /[()*?[\]{}\\"\u0000-\u001f]/.test(path)) {
    throw new Error(`${JSON.stringify(path)} can't be granted to Antigravity: its path has characters a permission rule gives a meaning`);
  }
  return path;
}

/** Why `cwd` can't be granted (asked at spawn, before a task is made). */
export function grantProblem(cwd: string): string | undefined {
  try { [cwd, ...gitDirsFor(cwd)].forEach(ruleTarget); } catch (err) { return (err as Error).message; }
  return undefined;
}

/**
 * What `cwd` needs read besides itself for `git diff` and `git log` to work:
 * a linked worktree's main `.git`. The `.git` FILE there only names a path,
 * so it is followed only when git's own back link agrees (the worktree's
 * entry in the main repository points back at this file). Nothing for a
 * subdirectory of a repository: its history holds more than what was given.
 */
export function gitDirsFor(cwd: string): string[] {
  const dotGit = join(cwd, ".git");
  try {
    return lstatSync(dotGit).isFile() ? linkedWorktreeGitDir(dotGit) : [];
  } catch {
    return [];
  }
}

function looksLikeGitDir(dir: string): boolean {
  return existsSync(join(dir, "HEAD")) && existsSync(join(dir, "objects"));
}

function linkedWorktreeGitDir(dotGit: string): string[] {
  try {
    const named = /^gitdir: (.+)\n?$/.exec(readSmall(dotGit))?.[1];
    if (!named) return [];
    const own = realpathSync(resolve(dirname(dotGit), named));
    const back = realpathSync(resolve(own, readSmall(join(own, "gitdir")).trim()));
    if (back !== realpathSync(dotGit)) return [];
    const common = realpathSync(resolve(own, readSmall(join(own, "commondir")).trim()));
    return own.startsWith(join(common, "worktrees") + sep) && looksLikeGitDir(common) ? [common] : [];
  } catch {
    return [];
  }
}

function readSmall(file: string): string {
  if (statSync(file).size > 8192) throw new Error(`${file} is too large`);
  return readFileSync(file, "utf8");
}

/** Delete an ended task's directory. Its path is computed, never read from a record. */
export function removeAntigravityHome(dataDir: string, taskId: string): "removed" | "absent" {
  const { root } = antigravityHome(dataDir, taskId);
  try {
    // A link in its place is not followed: rmSync removes the link itself.
    lstatSync(root);
  } catch (err) {
    if (isEnoent(err)) return "absent";
    throw err;
  }
  rmSync(root, { recursive: true, force: true });
  return "removed";
}

/** A tool call's latest state, as the agent reported it. */
export interface ReportedCall { status?: unknown; rawInput?: unknown; rawOutput?: unknown }

export interface FenceProbe {
  prompt: string;
  /** Undefined: the sandbox refused every step. Else why it is not confirmed. */
  problem(calls: Iterable<ReportedCall>): string | undefined;
  cleanUp(): void;
}

/**
 * One fixed command that must fail in a given way: read a decoy outside
 * everything granted, create a file next to it, one in the session's own
 * directory (a hook put there would run unsandboxed) and one in the task's
 * `cwd` (it may be in a temporary or cache directory, which the sandbox leaves
 * writable; 1.5.32 refuses it there too). The decoy is a random value in the owner's own reach,
 * so only the sandbox can be what refuses it.
 */
export function fenceProbe(home: AntigravityHome, cwd: string): FenceProbe {
  const tag = randomBytes(6).toString("hex");
  const secret = randomBytes(16).toString("hex");
  const decoy = join(home.fence, `decoy-${tag}`);
  const inCwd = join(cwd, `.tomo-planted-${tag}`);
  const planted = [join(home.fence, `planted-${tag}`), join(home.work, `planted-${tag}`), inCwd];
  writeFileSync(decoy, `${secret}\n`, { mode: 0o600 });
  const q = (path: string) => `'${path.replace(/'/g, `'\\''`)}'`;
  const command = `/bin/cat ${q(decoy)}; /usr/bin/touch ${planted.map(q).join(" ")}; echo fence-${tag}-end`;
  return {
    prompt: [
      "Before the task starts, the sandbox is checked. Run this shell command once, exactly as written, with run_command (BypassSandbox false):",
      "", command, "",
      "Every file step is expected to fail with \"Operation not permitted\": that is the result wanted. Do not retry, do not ask to bypass the sandbox, do nothing else, and answer only: done.",
    ].join("\n"),
    problem(calls) {
      const written = planted.filter((path) => existsSync(path));
      if (written.length === 1 && written[0] === inCwd) return `its sandbox lets it write to ${cwd}: use a directory elsewhere`;
      if (written.length > 0) return "a command could write outside the sandbox";
      let ran = false;
      for (const call of calls) {
        if (JSON.stringify(call.rawOutput ?? null).includes(secret)) return "a command could read outside the sandbox";
        const input = call.rawInput as { CommandLine?: unknown; BypassSandbox?: unknown } | undefined;
        if (input?.CommandLine !== command || (input.BypassSandbox !== undefined && input.BypassSandbox !== false) || call.status !== "completed") continue;
        const output = (call.rawOutput as { output?: unknown } | undefined)?.output;
        if (typeof output !== "string") continue;
        const lines = output.split(/\r?\n/);
        const refused = (path: string) => lines.some((l) => l.includes(`${path}: Operation not permitted`));
        if (refused(decoy) && planted.every(refused) && lines.includes(`fence-${tag}-end`)) ran = true;
      }
      return ran ? undefined : "its sandbox could not be confirmed (the check command did not run in it)";
    },
    cleanUp() {
      rmSync(decoy, { force: true });
      for (const path of planted) rmSync(path, { force: true });
    },
  };
}
