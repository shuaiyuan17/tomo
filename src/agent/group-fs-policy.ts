import { lstatSync, readdirSync, realpathSync, type Dirent } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative } from "node:path";
import { expandTilde } from "./bash-write-targets.js";
import { abs, FoldedPaths, FolderPlaces, foldPath, isInside, isInsideExact, placesOnTheWay, realResolve } from "./permission-paths.js";
import { attachmentPathsIn, callIsBarredSearch, effectiveSearchRoot, isSearchCall, isSendMessageCall, messageOf } from "./private-memory-access.js";
import type { ToolCall } from "../runtime/tool-gate.js";
import { claudeToolCall } from "./claude-tool-call.js";
import { isEnoent } from "../fs-utils.js";
import { log } from "../logger.js";
import { CLAUDE_FOLDER, CLI_INSTRUCTION_FILES, CLI_LOADED_FILES, CLI_SCHEDULED_TASKS_FILE, pathWithin, policyPathProblem, PROMPT_FILES, type PolicyPlaces } from "../permissions/policy-config.js";
import { signInPaths } from "../permissions/policy-places.js";
import { groupTempPrefix, sharedCliTempDirs } from "./group-temp.js";
import { SHELF_DIR } from "../shelf/files.js";
import { PROJECT_FILES_DIR } from "../spaces/files.js";
import { ownerInstructionsNow } from "./owner-instructions.js";

/**
 * The one path policy for a group turn, shared by the Bash sandbox profile and
 * the file-tool guard: with only one of them boxed in, a group could rewrite
 * the config through the other and unsandbox itself.
 *
 * Default deny: the system directories a shell needs (read), the workspace
 * (read-write, but memory/, home/ and .claude/ read-only) and its own temp dir,
 * plus its group's extras. Permanent denies win over every allow: private
 * memory, `secrets/`, `shelf/`, Tomo's config, logs and state, the keychains,
 * `~/.ssh`. The rest of Tomo's home is out because no allow covers it (an extra
 * that would is dropped, {@link reachesTomoHome}). Paths here are as spelled;
 * the profile builder and {@link groupPathDenial} resolve them.
 */

/** One group's entry in `groupSandbox.groups`, as stored; what it grants is read from the group's policy. */
export interface GroupSandboxEntry {
  /** Extra directories the group may read. */
  extraRead: string[];
  /** Extra directories the group may read and write. */
  extraWrite: string[];
  /** Full trust: Bash unsandboxed, the file tools keep only the private-memory guards. */
  unsandboxed: boolean;
  /** "Always allow" grants by id: provenance and revoke handle; the sandbox never reads this. */
  grants?: Record<string, GroupGrantRecord>;
}

export interface GroupGrantRecord {
  path: string;
  access: "read" | "write";
  /** The `request_permission` request that made it. */
  requestId?: string;
  at?: string;
}

export interface GroupSandboxConfig {
  groups: Record<string, GroupSandboxEntry>;
}

/** Is `p` acceptable as an extra directory? Absolute (or `~`-rooted), no `..`,
 *  not `/` or the home directory itself. */
export function isValidExtraPath(p: string, home: string = homedir()): boolean {
  if (typeof p !== "string" || p.length === 0) return false;
  if (/^~\/*$/.test(p)) return false;
  const expanded = expandTilde(p);
  if (!isAbsolute(expanded)) return false;
  if (expanded.split("/").includes("..")) return false;
  const trimmed = expanded.replace(/\/+$/, "") || "/";
  return trimmed !== "/" && trimmed !== home.replace(/\/+$/, "");
}

/** Read-only for every group turn: what python, node, git, curl and sqlite
 *  need to start. `/opt` covers Homebrew. */
export const SYSTEM_READ_DIRS: readonly string[] = [
  "/usr", "/bin", "/sbin", "/System", "/Library", "/opt",
  "/private/etc", "/private/var/db/timezone", "/private/var/select",
  "/Applications/Xcode.app",
];

/**
 * The folder the Node Tomo runs on is installed in, when no system folder
 * covers it: a version manager's (nvm, fnm, volta, asdf) or a CI tool cache,
 * in the home directory. Read-only for a group's shell and file tools, so its
 * `node` and `npm` start as the owner's do. Only a folder holding that one
 * version (its path names it, `v24.1.0` or `24.1.0`), never the home
 * directory or a folder above it; empty otherwise.
 */
export function nodeInstallDirs(execPath: string = process.execPath, home: string = homedir()): string[] {
  let real: string;
  try {
    real = realpathSync(execPath);
  } catch {
    return [];
  }
  if (basename(dirname(real)) !== "bin") return [];
  const prefix = dirname(dirname(real));
  if (SYSTEM_READ_DIRS.some((dir) => isInsideExact(prefix, dir))) return [];
  if (isInsideExact(home, prefix)) return [];
  return /(^|\/)v?\d+\.\d+\.\d+(\/|$)/.test(prefix) ? [prefix] : [];
}

/** {@link nodeInstallDirs} of this process, looked up once. */
let runningNodeDirs: string[] | undefined;

/**
 * Names directly in Tomo's home denied by prefix: each file Tomo writes there
 * with its writers' siblings (`.bak*`, `<name>.<pid>.<uuid>.tmp`, `<name>.lock`),
 * so a sibling made later is covered. A second lock normally; the only lock when
 * the workspace is or contains Tomo's home.
 */
const TOMO_HOME_DENY_PREFIXES: readonly string[] = [
  "config.json", "web-token", "web-access.log", "web-status.json", "tomo.pid", "watch.sock",
];

export interface GroupPathPolicy {
  /** Read-only allows. */
  readDirs: string[];
  /** Read-only allows of single files. */
  readFiles: string[];
  /** Read + write allows. */
  writeDirs: string[];
  /** Permanent read + write denies; emitted after every allow. */
  denyDirs: string[];
  /** Permanent read + write denies of every path starting with one of these. */
  denyPrefixes: string[];
  /** Permanent write denies; emitted after every allow. */
  writeDenyDirs: string[];
  /** Permanent write denies of single files, by name in any case. */
  writeDenyFiles?: string[];
  /** Links that lead to one of the denied places, where they lie: not to be replaced. For the shell; a file tool writes through a link. */
  writeDenyLinks?: string[];
  /** A folder of this name is not a group's to make or write, wherever it is;
   *  under a `within` directory (a worktree in `.claude/worktrees/`), only below it. */
  writeDenyFolder?: { name: string; within: string[] };
  /** A file of one of these names, in any case, is not a group's to make or write, wherever it is. */
  writeDenyAnywhere?: readonly string[];
  /** A protected entry is a symlink whose target cannot be established: no shell, no file tools. */
  unresolvable?: string;
  /**
   * The part of {@link unresolvable} that is about what may be read: a protected
   * entry of Tomo's home or a sign-in directory whose links cannot be followed.
   * Not what a group may not write (`.claude/`, the owner's instruction files).
   * For the owner's own turn, which this policy judges for credentials alone.
   */
  unresolvableRead?: string;
  /** The shell may connect to services on this machine, but for `closedPorts`. */
  localhost?: { closedPorts: readonly number[] };
  /** The group's own temp directory, which its shell is pointed at (group-temp.ts). Absent: the shared ones. */
  tempDir?: string;
  /** All groups' temp directories by prefix, the turn's own excepted (real paths). */
  otherTemps?: { prefix: string; own?: string };
  /** Every other group's memory, for the shell only; see {@link OtherGroupMemoryDeny}. */
  otherGroupMemory?: OtherGroupMemoryDeny;
  /** The shared memory a group's `memory` policy leaves out, for the shell only; see {@link HiddenMemoryDeny}. */
  hiddenMemory?: HiddenMemoryDeny;
}

/**
 * Read + write denies of the part of memory/ a group's `memory` policy does
 * not open: one rule over memory/ with what it sees carved out (so a folder
 * made later is denied): `keepDirs` (`"all"`: only MEMORY.md held back), its own
 * folder, `incoming-*`, and MEMORY.md when `keepCore`. A link directly in
 * memory/ that is not kept has its target denied too; an untellable one
 * withholds the shell.
 */
export interface HiddenMemoryDeny {
  memoryDir: string;
  keepDirs: "all" | string[];
  keepCore: boolean;
  linkTargets: string[];
  /** A link directly in memory/ with a kept folder below it: its target denied but for those folders, as they lie under it. */
  partLinks: Array<{ target: string; keep: string[] }>;
  unresolvable?: string;
}

/**
 * Read + write denies of every group's memory folder but the turn's own: all of
 * `memory/groups/` except `ownDir` (absent with no single group behind the
 * turn). The shell's own rule; the file tools judge this in the guard.
 *
 * One rule over the directory, never a list: a folder created later, while a
 * command of this turn still runs, must be inside it. It denies paths, so an
 * alias in an allowed place would read through; a group shell cannot make one
 * (memory/ is not writable, `link(2)` is denied, a symlink resolves into the
 * deny), and aliases the owner or an unsandboxed process makes are out of
 * scope. Links directly in groups/ have their targets denied too, unless the
 * target overlaps the turn's own folder.
 */
export interface OtherGroupMemoryDeny {
  /** `memory/groups/`, as spelled. */
  groupsDir: string;
  /** The turn's own folder in it, as spelled; absent: no folder is the turn's. */
  ownDir?: string;
  /** Real targets of the symlinks in `groupsDir` (not the own one, nor one
   *  overlapping it): a link opens at its target, outside the rule's subpath. */
  linkTargets: string[];
  /** A link with an unknown target, an unlistable groups/, or an entry that
   *  cannot be lstat'd: the shell is withheld. */
  unresolvable?: string;
}

export interface GroupPathPolicyInput {
  workspaceDir: string;
  privateDir: string;
  homeSceneDir: string;
  /** Tomo's home (`~/.tomo`): everything in it but the workspace is denied. */
  tomoHome?: string;
  /** Tomo's state dirs (data/, sessions), denied even when relocated. */
  dataDirs: readonly string[];
  /** The group's extra directories, as configured. */
  entry?: { extraRead: readonly string[]; extraWrite: readonly string[]; deny?: readonly string[] };
  /** For a group with a `groupPolicies` entry: its directories re-checked
   *  against the disk now, and the home directory's sign-ins closed. */
  checked?: PolicyPlaces;
  /** The group's session key, named when one of its extras is dropped. */
  groupKey?: string;
  /** Overridable for tests. */
  userHome?: string;
  tempDirs?: readonly string[];
  /** The group's own temp directory in place of the shared ones; null: it could not be made, and there is none. */
  ownTempDir?: string | null;
  /** `memory/groups/`: when given, the policy carries {@link OtherGroupMemoryDeny}. */
  groupsMemoryDir?: string;
  /** The turn's own folder under `groupsMemoryDir`; absent with no single group. */
  ownGroupMemoryDir?: string;
  /** `fileWrite: false`: the workspace read-only and no write directories; only temp is written. */
  readOnly?: boolean;
  /** memory/ and the folders the group's `memory` policy opens (absolute, as spelled); `"all"`: MEMORY.md held back. Absent: all of it. */
  memoryView?: { memoryDir: string; keepDirs: "all" | string[]; keepCore: boolean };
}

/** `/private/tmp` and the per-user temp dir, as the kernel sees them. */
export function defaultTempDirs(): string[] {
  const dirs = new Set<string>(["/private/tmp"]);
  try {
    dirs.add(realpathSync.native(tmpdir()));
  } catch {
    // No usable TMPDIR: /private/tmp alone.
  }
  return [...dirs];
}

/** `p` resolved as the kernel sees it, or its absolute spelling when it cannot be. */
function realOrSpelled(p: string): string {
  return realResolve(p, "/", true) ?? abs(p, "/");
}

/**
 * Would granting `extra` reach into Tomo's home outside the workspace (the home
 * itself, above it, or inside it but not in the workspace)? Dropped, not
 * narrowed: the default deny is what keeps that tree out, including what is
 * created there later.
 */
export function reachesTomoHome(extra: string, tomoHome: string | undefined, workspaceDir: string): boolean {
  if (!tomoHome) return false;
  const e = realOrSpelled(extra);
  const home = realOrSpelled(tomoHome);
  const ws = realOrSpelled(workspaceDir);
  if (isInside(home, e)) return true;
  return isInside(e, home) && !isInside(e, ws);
}

/**
 * The targets of protected entries in Tomo's home that are symlinks: a prefix
 * deny matches the opened path, and `config.json -> <workspace>/x` would leave
 * the config readable through the workspace allow. A dangling link, a loop or
 * an unlistable home gives `unresolvable` (no shell, no file tools).
 */
function protectedLinkTargets(tomoHome: string | undefined): { targets: string[]; unresolvable?: string } {
  if (!tomoHome) return { targets: [] };
  let names: string[];
  try {
    names = readdirSync(tomoHome);
  } catch (err) {
    if (isEnoent(err)) return { targets: [] };
    return { targets: [], unresolvable: `Tomo's home (${tomoHome}) cannot be listed` };
  }
  const targets: string[] = [];
  for (const name of names) {
    // Folded like every deny: a case-insensitive volume opens `Config.json` by
    // `config.json`, which the exact-case prefix would miss.
    const folded = foldPath(name);
    if (!TOMO_HOME_DENY_PREFIXES.some((prefix) => folded.startsWith(foldPath(prefix)))) continue;
    const entry = join(tomoHome, name);
    if (!TOMO_HOME_DENY_PREFIXES.some((prefix) => name.startsWith(prefix))) targets.push(entry);
    let link: boolean;
    try {
      link = lstatSync(entry).isSymbolicLink();
    } catch (err) {
      // Only ENOENT is "gone since readdir": otherwise a link may be there.
      if (isEnoent(err)) continue;
      return { targets, unresolvable: `${entry} cannot be examined` };
    }
    if (!link) continue;
    try {
      targets.push(realpathSync.native(entry));
    } catch {
      return { targets, unresolvable: `${entry} is a symlink whose target cannot be resolved` };
    }
  }
  return { targets };
}

/**
 * {@link OtherGroupMemoryDeny} for `groupsDir`. Listing groups/ only finds
 * links, as for Tomo's home; the scope is the one rule over the directory.
 */
export function otherGroupMemoryDeny(groupsDir: string, ownDir: string | undefined): OtherGroupMemoryDeny {
  // An own folder that is not one name directly in groups/ carves nothing out.
  const ownName = ownDir === undefined ? undefined : basename(ownDir);
  const ownOk = ownDir !== undefined && dirname(ownDir) === groupsDir && ownName !== "." && ownName !== ".." && ownName !== "";
  const deny: OtherGroupMemoryDeny = { groupsDir, ...(ownOk ? { ownDir } : {}), linkTargets: [] };
  let names: string[];
  try {
    names = readdirSync(groupsDir);
  } catch (err) {
    if (isEnoent(err)) return deny;
    return { ...deny, unresolvable: `${groupsDir} cannot be listed` };
  }
  const own = ownOk ? ownName : undefined;
  // The own folder as the kernel sees it, under the resolved groups/ as the profile names it.
  let ownReal: string | undefined;
  if (own !== undefined) {
    try {
      ownReal = join(realpathSync.native(groupsDir), own);
    } catch {
      return { ...deny, unresolvable: `${groupsDir} cannot be resolved` };
    }
  }
  for (const name of names) {
    // The own folder as a link is left alone: into another group's folder it is
    // denied there; elsewhere it opens only what the profile allows there.
    if (name === own) continue;
    const entry = join(groupsDir, name);
    let link: boolean;
    try {
      link = lstatSync(entry).isSymbolicLink();
    } catch (err) {
      // Anything but ENOENT: what it is cannot be told (fail closed).
      if (isEnoent(err)) continue;
      return { ...deny, unresolvable: `${entry} cannot be examined` };
    }
    if (!link) continue;
    let target: string;
    try {
      target = realpathSync.native(entry);
    } catch {
      return { ...deny, unresolvable: `${entry} is a symlink whose target cannot be resolved` };
    }
    // A target overlapping the own folder is not denied, or the turn would
    // lose it; the rest of groups/ stays inside the rule.
    if (ownReal !== undefined && (isInsideExact(target, ownReal) || isInsideExact(ownReal, target))) continue;
    deny.linkTargets.push(target);
  }
  return deny;
}

/** Warned once per process: the policy is rebuilt on every guarded call. */
const warnedInvalidExtras = new Set<string>();

/**
 * The config schema accepts some extras this module refuses (an absolute
 * spelling of the home directory); refusing them there would stop an existing
 * config from starting, so they are dropped here with a log line.
 */
function warnInvalidExtra(groupKey: string | undefined, extra: string): void {
  const id = `${groupKey ?? ""}\0${extra}`;
  if (warnedInvalidExtras.has(id)) return;
  warnedInvalidExtras.add(id);
  log.warn({ group: groupKey, extra }, "Ignoring a groupSandbox extra path: not a directory a group can be granted (/, the home directory, relative, or with ..)");
}


/**
 * Where the links in the workspace's `.claude/` lead, and the links there in
 * turn: what lies at the end is loaded and run as if it lay here. An unlistable
 * folder on the way: `unresolvable`.
 */
function linkedFromClaudeFolder(dir: string, workspaceDir: string): { ends: string[]; links: string[]; unresolvable?: string } {
  const out: { ends: string[]; links: string[]; unresolvable?: string } = { ends: [], links: [] };
  const seen = new Set<string>();
  const walk = (at: string, depth: number): void => {
    if (seen.size >= 500 || seen.has(at)) return;
    seen.add(at);
    let entries: Dirent[];
    try {
      entries = readdirSync(at, { withFileTypes: true });
    } catch (err) {
      // Nothing there, or a link that ends at a file: nothing below it.
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") out.unresolvable ??= `${at} cannot be listed`;
      return;
    }
    for (const e of entries) {
      const path = join(at, e.name);
      if (e.isSymbolicLink()) {
        const way = placesOnTheWay(path);
        const end = way.at(-1)!;
        out.links.push(...way.slice(0, -1));
        // Not the workspace itself or above it: that would close all of it.
        if (isInside(workspaceDir, end)) continue;
        out.ends.push(end);
        if (depth > 0) walk(end, depth - 1);
      } else if (e.isDirectory() && depth > 0) walk(path, depth - 1);
    }
  };
  walk(dir, 3);
  return out;
}

/** Files that may be links: where they lead, and the links on the way. */
function endsOf(files: readonly string[]): { ends: string[]; links: string[] } {
  const places = new FolderPlaces();
  const ways = files.filter((file) => !places.absent(file)).map(placesOnTheWay).filter((way) => way.length > 1);
  return { ends: ways.map((way) => way.at(-1)!), links: ways.flatMap((way) => way.slice(0, -1)) };
}

/** The group's extras of one kind that are kept: valid, outside Tomo's home, and passing the policy's check again. */
function keptExtras(input: GroupPathPolicyInput, home: string, extras: readonly string[] | undefined, access: "read" | "write"): string[] {
  const keep = (p: string) => {
    if (!isValidExtraPath(p, home)) {
      warnInvalidExtra(input.groupKey, p);
      return false;
    }
    return !reachesTomoHome(expandTilde(p), input.tomoHome, input.workspaceDir);
  };
  // Checked when the configuration was read, and again now: a link may have been moved since.
  const passes = (p: string) => {
    const problem = input.checked ? policyPathProblem(p, access, input.checked) : null;
    if (problem) warnInvalidExtra(input.groupKey, p);
    return problem === null;
  };
  return (extras ?? []).filter(keep).filter(passes).map(expandTilde);
}

/** The group's own temp directory (none when it could not be made), else the given or shared ones. */
function groupTempDirs(input: GroupPathPolicyInput): readonly string[] {
  if (input.ownTempDir !== undefined) return input.ownTempDir === null ? [] : [input.ownTempDir];
  return input.tempDirs ?? defaultTempDirs();
}

/**
 * The folders above the workspace inside a writable directory, from where it
 * is spelled and from where it really lies: the CLI loads these files from
 * above its real cwd.
 */
function writableDirsAbove(workspaceDir: string, writeDirs: readonly string[]): string[] {
  const above: string[] = [];
  for (const from of new Set([workspaceDir, realOrSpelled(workspaceDir)])) {
    for (let at = dirname(from); at !== dirname(at); at = dirname(at)) {
      if (writeDirs.some((dir) => isInside(realOrSpelled(at), realOrSpelled(dir)))) above.push(at);
    }
  }
  return above;
}

/** The directories a group never reads or writes. Fixed paths, never what `readdir` finds now (it would miss later files). */
function fixedDenyDirs(input: GroupPathPolicyInput, home: string, linkTargets: readonly string[], signIns: readonly string[]): string[] {
  return [
    input.privateDir,
    join(input.workspaceDir, "secrets"),
    // The Shelf: a group may neither read it nor put a page there for the owner.
    join(input.workspaceDir, SHELF_DIR),
    // The owner's projects' files: a group reaches no project.
    join(input.workspaceDir, PROJECT_FILES_DIR),
    // The CLI's durable cron jobs, whose prompts are the owner's words. Its
    // cron tools are off (sdk-options.ts), but a file from before stays.
    join(input.workspaceDir, CLAUDE_FOLDER, CLI_SCHEDULED_TASKS_FILE),
    ...input.dataDirs,
    ...(input.tomoHome ? [join(input.tomoHome, "logs"), join(input.tomoHome, "data")] : []),
    join(home, "Library", "Keychains"),
    join(home, ".ssh"),
    ...linkTargets,
    // Closed also inside a directory the owner listed: other conversations' command output.
    ...(input.ownTempDir === undefined ? [] : sharedCliTempDirs().filter((dir) => !(input.ownTempDir && isInside(input.ownTempDir, realOrSpelled(dir))))),
    ...signIns,
    ...(input.entry?.deny ?? []).map(expandTilde),
  ];
}

/** What Tomo runs later from inside the workspace (a server's script), the workspace itself aside. */
function runsLaterInWorkspace(checked: PolicyPlaces): string[] {
  return checked.runsLater.filter((dir) => pathWithin(dir, checked.workspaceDir) && !pathWithin(checked.workspaceDir, dir));
}

export function groupPathPolicy(input: GroupPathPolicyInput): GroupPathPolicy {
  const home = input.userHome ?? homedir();
  const links = protectedLinkTargets(input.tomoHome);
  const extraRead = keptExtras(input, home, input.entry?.extraRead, "read");
  const extraWrite = keptExtras(input, home, input.entry?.extraWrite, "write");
  const fromClaude = linkedFromClaudeFolder(join(input.workspaceDir, CLAUDE_FOLDER), realOrSpelled(input.workspaceDir));
  const tempDirs = groupTempDirs(input);
  const tempPrefix = input.ownTempDir === undefined ? null : groupTempPrefix(input.ownTempDir);
  const writeDirs = ["/dev", ...tempDirs, ...(input.readOnly ? [] : [input.workspaceDir, ...extraWrite])];
  const above = writableDirsAbove(input.workspaceDir, writeDirs);
  const loadedFiles = [
    ...[input.workspaceDir, ...above].flatMap((dir) => CLI_LOADED_FILES.map((name) => join(dir, name))),
    ...PROMPT_FILES.map((name) => join(input.workspaceDir, name)),
  ];
  // What the owner's instruction files import is loaded with them, there yet or not; the files found are
  // listed too, so the folders above one cannot be moved to change where a relative import leads.
  const owner = ownerInstructionsNow(input.workspaceDir, home);
  const instructionFiles = [...owner.files, ...owner.imports];
  const loadedEnds = endsOf([...loadedFiles, ...instructionFiles]);
  const underClaude = (dir: string) => foldPath(dir).split("/").includes(CLAUDE_FOLDER);
  const signIns = input.checked ? signInPaths(home) : { paths: [] };
  const unresolvable = links.unresolvable ?? fromClaude.unresolvable ?? signIns.unresolvable ?? owner.unresolvable;
  return {
    readDirs: [...SYSTEM_READ_DIRS, ...(runningNodeDirs ??= nodeInstallDirs()), ...extraRead, ...(input.readOnly ? [input.workspaceDir, ...extraWrite] : [])],
    // Nothing from the owner's home: the shell starts with `zsh -f` and git
    // with GIT_CONFIG_GLOBAL=/dev/null.
    readFiles: [],
    writeDirs,
    denyDirs: fixedDenyDirs(input, home, links.targets, signIns.paths),
    denyPrefixes: input.tomoHome ? TOMO_HOME_DENY_PREFIXES.map((name) => join(input.tomoHome!, name)) : [],
    // memory/: its words would reach the owner's prompt (the memory tools
    // write it, in the harness). .git: the CLI runs git here outside the
    // sandbox, and git runs what a repository's config names. With a policy,
    // also what Tomo runs from the workspace (a server's script).
    writeDenyDirs: [dirname(input.privateDir), input.homeSceneDir, join(input.workspaceDir, ".claude"), join(input.workspaceDir, ".git"),
      ...fromClaude.ends,
      ...(input.checked ? runsLaterInWorkspace(input.checked) : [])],
    // An imported folder too: removed and replaced by a file, that file would be loaded.
    writeDenyLinks: [...fromClaude.links, ...loadedEnds.links.filter((link) => !loadedFiles.includes(link) && !instructionFiles.includes(link)), ...owner.importedDirs.flatMap((dir) => [...new Set([dir, realOrSpelled(dir)])])],
    // Read into the owner's sessions with no tool call; `.mcp.json`'s servers run unsandboxed.
    writeDenyFiles: [...loadedFiles, ...instructionFiles, ...loadedEnds.ends],
    // The CLI loads and runs a skill in `<any folder>/.claude/skills/` outside
    // the sandbox and every gate. Anywhere: a folder made elsewhere can be moved in.
    writeDenyFolder: { name: CLAUDE_FOLDER, within: writeDirs.map(realOrSpelled).filter(underClaude) },
    // The CLI attaches one of these from a subfolder, as instructions, when an
    // owner's session reads a file beside or below it. Costs a group a clone or
    // an install of anything that ships one.
    writeDenyAnywhere: CLI_INSTRUCTION_FILES,
    ...(input.ownTempDir ? { tempDir: input.ownTempDir } : {}),
    ...(tempPrefix ? { otherTemps: { prefix: tempPrefix, ...(input.ownTempDir ? { own: input.ownTempDir } : {}) } } : {}),
    ...(unresolvable ? { unresolvable } : {}),
    ...(links.unresolvable ?? signIns.unresolvable ? { unresolvableRead: links.unresolvable ?? signIns.unresolvable } : {}),
    ...(input.groupsMemoryDir !== undefined ? { otherGroupMemory: otherGroupMemoryDeny(input.groupsMemoryDir, input.ownGroupMemoryDir) } : {}),
    ...(input.memoryView ? { hiddenMemory: hiddenMemoryDeny(input.memoryView) } : {}),
  };
}

/** {@link HiddenMemoryDeny} for a view, with the targets of the links directly in memory/ that it does not keep. A missing memory/ has none. */
export function hiddenMemoryDeny(view: NonNullable<GroupPathPolicyInput["memoryView"]>): HiddenMemoryDeny {
  const deny: HiddenMemoryDeny = { memoryDir: view.memoryDir, keepDirs: view.keepDirs, keepCore: view.keepCore, linkTargets: [], partLinks: [] };
  if (view.keepDirs === "all" && view.keepCore) return deny;
  let names: string[];
  try {
    names = readdirSync(view.memoryDir);
  } catch (err) {
    if (isEnoent(err)) return deny;
    return { ...deny, unresolvable: `${view.memoryDir} cannot be listed` };
  }
  const keepDirs = view.keepDirs;
  const kept = keepDirs === "all" ? [] : keepDirs.map((dir) => foldPath(dir));
  for (const name of names) {
    const entry = join(view.memoryDir, name);
    const core = foldPath(name) === foldPath("MEMORY.md");
    // With every folder kept, only MEMORY.md is held back.
    if (keepDirs === "all" ? !core : core ? view.keepCore : foldPath(name).startsWith("incoming-")) continue;
    if (kept.some((dir) => dir === foldPath(entry) || foldPath(entry).startsWith(`${dir}/`))) continue;
    let link: boolean;
    try {
      link = lstatSync(entry).isSymbolicLink();
    } catch (err) {
      if (isEnoent(err)) continue;
      return { ...deny, unresolvable: `${entry} cannot be examined` };
    }
    if (!link) continue;
    let target: string;
    try { target = realpathSync.native(entry); } catch {
      return { ...deny, unresolvable: `${entry} is a link whose target cannot be resolved` };
    }
    // A kept folder below this link (`work/` a link, `work/projects/` kept) is read through it.
    const below = keepDirs === "all" ? [] : keepDirs.filter((dir) => foldPath(dir).startsWith(`${foldPath(entry)}/`));
    if (below.length > 0) deny.partLinks.push({ target, keep: below.map((dir) => join(target, relative(entry, dir))) });
    else deny.linkTargets.push(target);
  }
  return deny;
}

/**
 * `p` as spelled (absolute) and as resolved, null when it cannot be (a loop),
 * which every caller reads as "no". The real path keeps the on-disk spelling.
 */
function spellingsOf(p: string, cwd: string): { spelled: string; real: string } | null {
  const expanded = expandTilde(p);
  const real = realResolve(expanded, cwd, true);
  if (real === null) return null;
  return { spelled: abs(expanded, cwd), real };
}

/** Deny dirs, each as spelled and as resolved. */
function resolvedDenyDirs(dirs: readonly string[], cwd: string): string[] {
  const places = new FolderPlaces();
  return dirs.flatMap((d) => {
    if (abs(d, "/") === d && places.absent(d)) return [d];
    const s = spellingsOf(d, cwd);
    return s ? [...new Set([s.spelled, s.real])] : [abs(d, cwd)];
  });
}

/** Allow dirs, resolved only: an allow that cannot be resolved grants nothing. */
function resolvedAllowDirs(dirs: readonly string[], cwd: string): string[] {
  return dirs.flatMap((d) => {
    const s = spellingsOf(d, cwd);
    return s ? [s.real] : [];
  });
}

/** Inside a permanent deny, as spelled or resolved? Folded: over-matching a deny only refuses more. */
function hitsDeny(p: { spelled: string; real: string }, denies: readonly string[]): boolean {
  return denies.some((d) => isInside(p.spelled, d) || isInside(p.real, d));
}

/**
 * Inside an allow? Resolved path only (a link out of the workspace opens its
 * target), compared exactly: on a case-sensitive volume `/work/Project` is not
 * `/work/project`. realpath(3) gives the on-disk spelling on case-insensitive ones.
 */
function inAllow(p: { real: string }, dirs: readonly string[], files: readonly string[] = []): boolean {
  return dirs.some((d) => isInsideExact(p.real, d)) || files.some((f) => p.real === f);
}

interface ResolvedGroupPathPolicy {
  read: string[];
  readFiles: string[];
  write: string[];
  deny: string[];
  denyPrefixes: string[];
  writeDeny: FoldedPaths;
  writeDenyFolder?: { name: string; within: string[] };
  /** Folded. */
  writeDenyAnywhere: string[];
  otherTemps?: { prefix: string; own?: string };
}

function resolveGroupPathPolicy(policy: GroupPathPolicy, cwd: string): ResolvedGroupPathPolicy {
  let writeDeny: FoldedPaths | undefined;
  return {
    read: resolvedAllowDirs([...policy.readDirs, ...policy.writeDirs], cwd),
    readFiles: resolvedAllowDirs(policy.readFiles, cwd),
    write: resolvedAllowDirs(policy.writeDirs, cwd),
    deny: resolvedDenyDirs(policy.denyDirs, cwd),
    denyPrefixes: policy.denyPrefixes.flatMap((p) => resolvedDenyDirs([dirname(p)], cwd).map((d) => foldPath(join(d, basename(p))))),
    // Resolved when first asked, which only a write does: one path for every file an owner's instruction file imports.
    get writeDeny() {
      return writeDeny ??= new FoldedPaths(resolvedDenyDirs([...policy.writeDenyDirs, ...(policy.writeDenyFiles ?? [])], cwd));
    },
    ...(policy.writeDenyFolder ? { writeDenyFolder: policy.writeDenyFolder } : {}),
    writeDenyAnywhere: (policy.writeDenyAnywhere ?? []).map(foldPath),
    ...(policy.otherTemps ? { otherTemps: policy.otherTemps } : {}),
  };
}

/** In another group's temp directory, as spelled or as resolved? */
function hitsOtherTemp(p: { spelled: string; real: string }, temps: ResolvedGroupPathPolicy["otherTemps"]): boolean {
  if (!temps) return false;
  const prefix = foldPath(temps.prefix);
  return [p.spelled, p.real].some((at) => foldPath(at).startsWith(prefix) && !(temps.own !== undefined && isInside(at, temps.own)));
}

/** Starts with a denied prefix, as spelled or resolved? Folded. */
function hitsDenyPrefix(p: { spelled: string; real: string }, prefixes: readonly string[]): boolean {
  const spelled = foldPath(p.spelled);
  const real = foldPath(p.real);
  return prefixes.some((pre) => spelled.startsWith(pre) || real.startsWith(pre));
}

/** Why `p` may not be read on this group turn, or null when it may. */
function readDenial(p: string, cwd: string, r: ResolvedGroupPathPolicy): string | null {
  const s = spellingsOf(p, cwd);
  if (s === null) return `${p} could not be resolved`;
  if (hitsDeny(s, r.deny) || hitsDenyPrefix(s, r.denyPrefixes) || hitsOtherTemp(s, r.otherTemps)) return `${p} is never readable from a group turn`;
  if (!inAllow(s, r.read, r.readFiles)) return `${p} is outside what this group may read`;
  return null;
}

/** Does `path` lie in a folder called `folder.name`, not counting the way to one of `folder.within`? */
function inNamedFolder(path: string, folder: { name: string; within: string[] }): boolean {
  const base = folder.within.filter((dir) => isInside(path, dir)).sort((a, b) => b.length - a.length)[0] ?? "";
  return foldPath(path.slice(base.length)).split("/").includes(folder.name);
}

function writeDenial(p: string, cwd: string, r: ResolvedGroupPathPolicy): string | null {
  const s = spellingsOf(p, cwd);
  if (s === null) return `${p} could not be resolved`;
  if (hitsDeny(s, r.deny) || hitsDenyPrefix(s, r.denyPrefixes) || hitsOtherTemp(s, r.otherTemps) || r.writeDeny.holds(s.spelled) || r.writeDeny.holds(s.real)) return `${p} is never writable from a group turn`;
  if (r.writeDenyFolder && [s.spelled, s.real].some((at) => inNamedFolder(at, r.writeDenyFolder!))) {
    return `${p} is in a ${r.writeDenyFolder.name} folder, which is never writable from a group turn`;
  }
  if ([s.spelled, s.real].some((at) => r.writeDenyAnywhere.includes(foldPath(basename(at))))) {
    return `${p} is a file loaded as instructions, which is never writable from a group turn`;
  }
  // Nor a directory above a denied path: replacing it moves the tree out from under its name.
  if ([...r.deny, ...(r.otherTemps ? [r.otherTemps.prefix] : [])].some((d) => isInside(d, s.spelled) || isInside(d, s.real)) || r.writeDeny.below(s.spelled) || r.writeDeny.below(s.real)) return `${p} contains a protected path and is not writable from a group turn`;
  if (!inAllow(s, r.write)) return `${p} is outside what this group may write`;
  return null;
}

/**
 * Why this file-tool call is refused on a sandboxed group turn, or null. Reads
 * and attachments need a readable path, writes a writable one; a search needs a
 * readable root with no permanent deny at, inside or above it. The shell is the
 * profile's job.
 */
export function callGroupPathDenial(call: ToolCall, cwd: string, policy: GroupPathPolicy): string | null {
  const pathTool = call.kind === "read" || call.kind === "write";
  const isSearch = isSearchCall(call);
  const isMessage = isSendMessageCall(call);
  if (!pathTool && !isSearch && !isMessage) return null;
  if (policy.unresolvable) return `the sandbox for this turn cannot be established (${policy.unresolvable})`;
  const r = resolveGroupPathPolicy(policy, cwd);
  if (call.kind === "read" || call.kind === "write") {
    if (typeof call.path !== "string") return null;
    return call.kind === "write" ? writeDenial(call.path, cwd, r) : readDenial(call.path, cwd, r);
  }
  if (isSearchCall(call)) {
    if (callIsBarredSearch(call, { cwd, barredDirs: [...policy.denyDirs, ...policy.denyPrefixes, ...(policy.otherTemps ? [policy.otherTemps.prefix] : [])] })) {
      return "the search would reach a directory that is never readable from a group turn";
    }
    return readDenial(effectiveSearchRoot(call, cwd), cwd, r);
  }
  const message = messageOf(call);
  if (message === undefined) return null;
  for (const p of attachmentPathsIn(message)) {
    const denial = readDenial(p, cwd, r);
    if (denial) return `an attachment is not readable: ${denial}`;
  }
  return null;
}

/** {@link callGroupPathDenial} for a Claude tool call (`"Read"`, `{ file_path }`). */
export function groupPathDenial(
  toolName: string,
  toolInput: unknown,
  cwd: string,
  policy: GroupPathPolicy,
): string | null {
  return callGroupPathDenial(claudeToolCall(toolName, toolInput), cwd, policy);
}

/** Denial text for a file-tool call the group policy refuses. `tempDir`: the policy's, when the group has its own. */
export function groupPathDenialReason(detail: string, tempDir?: string): string {
  return `Not available on this turn: ${detail}. A group turn can read the workspace (except memory/private/, secrets/, ${SHELF_DIR}/, ${PROJECT_FILES_DIR}/ and .claude/${CLI_SCHEDULED_TASKS_FILE}) and write it (except memory/, which the memory tools write, secrets/, ${SHELF_DIR}/, ${PROJECT_FILES_DIR}/, home/, .git/, any .claude/ folder, .mcp.json, and the files loaded into every conversation such as CLAUDE.md, AGENTS.md and SOUL.md), read system directories, and use ${tempDir === undefined ? "the temp dirs" : `its own temp dir (${tempDir}, $TMPDIR in the shell) but not /tmp`}; anything else needs the owner to add it to this group's sandbox config. Do not retry with a different spelling of the path.`;
}

/**
 * Why `path` can never be granted to a group, or null, so `request_permission`
 * refuses a grant that would do nothing before asking: not a valid extra,
 * inside Tomo's home outside the workspace (dropped by {@link groupPathPolicy}),
 * or a permanent deny for this access (judged with every allow opened).
 */
export function permanentGrantDenial(
  path: string,
  access: "read" | "write",
  policy: GroupPathPolicy,
  opts: { workspaceDir: string; tomoHome?: string; userHome?: string },
): string | null {
  if (!isValidExtraPath(path, opts.userHome ?? homedir())) return `${path} is not a path a group can be granted`;
  if (reachesTomoHome(path, opts.tomoHome, opts.workspaceDir)) return `${path} is inside Tomo's own home, which no group may reach`;
  const open: GroupPathPolicy = { ...policy, readDirs: ["/"], readFiles: [], writeDirs: ["/"] };
  return groupPathDenial(access === "write" ? "Write" : "Read", { file_path: path }, opts.workspaceDir, open);
}
