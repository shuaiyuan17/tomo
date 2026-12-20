import { lstatSync, readdirSync, realpathSync, type Dirent } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative } from "node:path";
import { expandTilde } from "./bash-write-targets.js";
import { abs, foldPath, isInside, isInsideExact, placesOnTheWay, realResolve } from "./permission-paths.js";
import { attachmentPathsIn, callIsBarredSearch, effectiveSearchRoot, isSearchCall, isSendMessageCall, messageOf } from "./private-memory-access.js";
import type { ToolCall } from "../runtime/tool-gate.js";
import { claudeToolCall } from "./claude-tool-call.js";
import { isEnoent } from "../fs-utils.js";
import { log } from "../logger.js";
import { CLAUDE_FOLDER, CLI_LOADED_FILES, pathWithin, policyPathProblem, PROMPT_FILES, type PolicyPlaces } from "../permissions/policy-config.js";
import { signInPaths } from "../permissions/policy-places.js";
import { groupTempPrefix, sharedCliTempDirs } from "./group-temp.js";
import { SHELF_DIR } from "../shelf/files.js";

/**
 * The one path policy for a group turn, shared by the Bash sandbox profile
 * (`./bash-sandbox.ts`) and the file-tool guard (`./private-memory-guard.ts`).
 *
 * Default deny: a group turn may read the system directories a shell needs,
 * read and write the workspace (not write memory/: the memory tools do that;
 * nor home/ or .claude/, below) and its own temp dir (group-temp.ts; summoned
 * into the owner's session, the shared ones), and touch whatever its group
 * entry in `groupSandbox` adds. Everything else is out of reach: the owner's
 * home directory, Tomo's own config, logs and state, other checkouts.
 *
 * Permanent denies win over every allow, the group's extras included: private
 * memory, the workspace's `secrets/` and `shelf/`, Tomo's config file, logs and
 * state, the login keychains and `~/.ssh`. They are fixed paths, so nothing
 * depends on what exists when the policy is built. The rest of Tomo's home is
 * unreachable because no allow covers it: an extra that would is dropped
 * ({@link reachesTomoHome}). The workspace's `home/` (the scene) and `.claude/`
 * (settings, hooks, skills the CLI loads) are read-only.
 *
 * Why one policy: with the shell boxed in and the file tools not, a group could
 * `Write` the config file and flip itself to unsandboxed; with the file tools
 * boxed in and the shell not, the same through `echo >`. Both enforcement
 * points therefore ask this module, so they cannot disagree.
 *
 * Paths here are as spelled; the profile builder and {@link groupPathDenial}
 * resolve them (the kernel matches resolved paths).
 */

/** One group's entry in `groupSandbox.groups`, as stored. What it grants is
 *  read from the group's policy (permissions/group-policy.ts), not from here. */
export interface GroupSandboxEntry {
  /** Extra directories the group may read. */
  extraRead: string[];
  /** Extra directories the group may read and write. */
  extraWrite: string[];
  /** Full trust: Bash runs unsandboxed and the file tools keep only the
   *  private-memory guards (what `groupShellAllowlist` grants). */
  unsandboxed: boolean;
  /** "Always allow" grants by durable grant id: provenance and the revoke
   *  handle. The sandbox reads `extraRead` / `extraWrite`, never this. */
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

/** Is `p` acceptable as an extra directory? Absolute (or `~`-rooted), no `..`
 *  segment, and not `/` or the home directory itself: granting either would
 *  make the allowlist meaningless. */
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
 * Names directly in Tomo's home that are denied by prefix: each file Tomo
 * writes there, together with the siblings its writers create (the config's
 * `.bak` and hand-made `.bak-*` copies, the atomic writer's
 * `<name>.<pid>.<uuid>.tmp`, and the `<name>.lock` directories). A prefix, so a sibling made later is
 * covered without being listed. `data/` and `logs/` are denied as subpaths.
 *
 * Normally Tomo's home is outside every allow and these are a second lock. When
 * the workspace is Tomo's home (or contains it), they are the only lock.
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
  /**
   * A folder of this name is not a group's to make or write, wherever it is.
   * `within`: directories a group has that lie under such a folder themselves
   * (a worktree in `.claude/worktrees/`): there it counts below them only.
   */
  writeDenyFolder?: { name: string; within: string[] };
  /** Set when a protected entry is a symlink whose target cannot be
   *  established: the turn gets no shell and no file tools (fail closed). */
  unresolvable?: string;
  /** The shell may connect to services on this machine. */
  localhost?: boolean;
  /** The group's own temp directory, which its shell is pointed at (group-temp.ts). Absent: the shared ones. */
  tempDir?: string;
  /** The temp directories of all groups, by how they begin, and the turn's own among them: the others are closed, also inside a directory the owner listed. Real paths. */
  otherTemps?: { prefix: string; own?: string };
  /** Every other group's memory, for the shell only; see {@link OtherGroupMemoryDeny}. */
  otherGroupMemory?: OtherGroupMemoryDeny;
  /** The shared memory a group's `memory` policy leaves out, for the shell only; see {@link HiddenMemoryDeny}. */
  hiddenMemory?: HiddenMemoryDeny;
}

/**
 * Read + write denies of the part of memory/ a group's `memory` policy does
 * not open: one rule over memory/ with what it sees carved out inside the deny
 * (as {@link OtherGroupMemoryDeny}), so a folder made later is in it. What
 * stays: the folders it names (`keepDirs`, as spelled under memory/; `"all"`
 * when only MEMORY.md is held back), its own folder, inbound attachments
 * (`incoming-*`), and MEMORY.md when `keepCore`. A link directly in memory/
 * whose folder is not kept is followed and its target denied too (MEMORY.md
 * as well, when it is a link and not kept); one whose target cannot be told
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
 * Read + write denies of every group's memory folder but the turn's own: all
 * of `memory/groups/` (the directory itself, so it cannot be listed, and a
 * file lying directly in it, which is no group's) except `ownDir`.
 *
 * The shell needs its own rule: the file tools refuse another group's folder
 * in the guard (`callReachesOtherGroupMemory`), by name and by real path, but
 * the shell has only this profile. Without this rule, `cat`, `grep -r .` or
 * `cp` from a group's shell would return what another group chat had saved.
 *
 * One rule over the directory, never a list of its folders: a deny per folder
 * that exists now misses a group whose folder is created later, by the
 * memory tools in the harness, while a command started by this turn is still
 * running. So the rule is "all of groups/ but the own folder", which covers a
 * folder made at any time. With no single group behind the turn (several
 * audiences on a summoned turn) `ownDir` is absent and every folder is denied.
 *
 * Aliases: the rule denies paths, so a second name for another group's file
 * in an allowed place (a hard link, a symlink nested in that folder pointing
 * out of it) reads through. A group shell cannot make one: memory/ is not
 * writable from it, and `link(2)` of a file under another group's folder is
 * denied three times over (the read half, the write half, and an explicit
 * `file-link` deny, measured). A symlink it makes elsewhere that points into
 * another group's folder resolves into it and is denied there. Aliases made
 * by the owner, by an `unsandboxed` group's shell or by any process outside
 * the sandbox are out of scope, for the same reason an unsandboxed group's
 * shell is: the owner chose them. A nested symlink that points at an allowed
 * file shows only what was allowed anyway. Links directly in groups/ are
 * still followed and their targets denied ({@link linkTargets}), except a
 * target that is, holds or lies in the turn's own folder: denying it would
 * take the own folder away, and what lies there is the turn's to read.
 *
 * Kept apart from the deny lists above because the file tools judge other
 * groups' folders in the guard, with their own rules for spelling and case;
 * this field is read by the sandbox profile alone.
 */
export interface OtherGroupMemoryDeny {
  /** `memory/groups/`, as spelled. */
  groupsDir: string;
  /** The turn's own folder in it, as spelled; absent: no folder is the turn's. */
  ownDir?: string;
  /** The real targets of the entries in `groupsDir` (the own one excepted)
   *  that are symlinks: `groups/<other>` opened through a link lands at its
   *  target, outside the subpath the rule names, so the target is denied by
   *  its own path. A target overlapping the own folder is left out. A second
   *  lock: only the owner can make such a link. */
  linkTargets: string[];
  /** An entry that is a link whose target cannot be established, a groups/
   *  that cannot be listed, or an entry that cannot be lstat'd (other than
   *  ENOENT): the shell is withheld (fail closed). */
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
  /** For a group with a `groupPolicies` entry: its directories pass the
   *  configuration's own check again, against what is on disk now, and the
   *  sign-ins in the home directory are closed. */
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
  /** The turn's own folder under `groupsMemoryDir` (`groupMemoryDir` of its
   *  group); absent when the turn has no single group. */
  ownGroupMemoryDir?: string;
  /** The group's policy says `fileWrite: false`: the workspace is read-only and the group's write directories are not given; only the temp directory is written. */
  readOnly?: boolean;
  /** memory/ and the folders under it the group's `memory` policy opens (absolute, as spelled), its own folder among them; `"all"`: every folder, MEMORY.md held back. Absent: all of it. */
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

/** `p` resolved the way the kernel sees it (unfolded), or its absolute
 *  spelling when it cannot be resolved. */
function realOrSpelled(p: string): string {
  return realResolve(p, "/", true) ?? abs(p, "/");
}

/**
 * Would granting `extra` reach into Tomo's home outside the workspace? True for
 * Tomo's home itself, any directory above it, and anything inside it that is
 * not inside the workspace. Such an extra is dropped, not narrowed: the
 * default-deny profile is what keeps the config file, logs, state and anything
 * created there later out of reach, and an extra over that tree would undo it
 * for every path the fixed denies do not name.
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
 * The targets of protected entries in Tomo's home that are symlinks.
 *
 * A prefix deny is matched against the path the kernel opens, and a symlink is
 * opened at its target: `~/.tomo/config.json -> <workspace>/x` would leave the
 * config readable through the workspace allow. So every entry a prefix covers
 * is lstat'd, and a link's real target is denied too. A link whose target
 * cannot be resolved (dangling, a loop), or a home that cannot be listed,
 * yields `unresolvable`: no shell, no file tools, rather than a deny that
 * might name the wrong place. A missing home has nothing to protect.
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
    // Case- and Unicode-insensitive, like every deny: on a case-insensitive
    // volume `Config.json` is opened by `config.json`, and the kernel matches
    // the name as stored, which the exact-case prefix would miss. Such an
    // entry is denied by its own path. foldPath (NFKC + lowercase) is the fold
    // every deny uses, so Unicode-equivalent spellings (a long s) cannot slip
    // past.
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
 * {@link OtherGroupMemoryDeny} for `groupsDir`, with the real targets of the
 * entries that are links. Listing groups/ here is not how the rule is scoped
 * (that is the one rule over the directory); it only finds links, as
 * {@link protectedLinkTargets} does for Tomo's home. A missing groups/ has
 * no entries yet.
 */
export function otherGroupMemoryDeny(groupsDir: string, ownDir: string | undefined): OtherGroupMemoryDeny {
  // An own folder that is not one name directly in groups/ carves nothing
  // out: every folder is denied, the safe reading of an unexpected key.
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
  // The own folder as the kernel sees it, to leave out a link target that
  // overlaps it. Spelled under the resolved groups/, as the profile names it.
  let ownReal: string | undefined;
  if (own !== undefined) {
    try {
      ownReal = join(realpathSync.native(groupsDir), own);
    } catch {
      return { ...deny, unresolvable: `${groupsDir} cannot be resolved` };
    }
  }
  for (const name of names) {
    // The own folder as a link is left alone: a link to another group's
    // folder resolves inside groups/ and is denied there; one elsewhere
    // opens what the rest of the profile allows there.
    if (name === own) continue;
    const entry = join(groupsDir, name);
    let link: boolean;
    try {
      link = lstatSync(entry).isSymbolicLink();
    } catch (err) {
      // Only ENOENT means it went away since readdir; anything else means
      // what it is cannot be told (fail closed).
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
    // Another group's entry that is, holds or lies in the own folder: not
    // denied, or the turn would lose its own folder. What else such a
    // target holds under groups/ is still inside the rule.
    if (ownReal !== undefined && (isInsideExact(target, ownReal) || isInsideExact(ownReal, target))) continue;
    deny.linkTargets.push(target);
  }
  return deny;
}

/** Group + extra pairs already warned about: the policy is rebuilt on every
 *  guarded call, so the warning goes out once per process. */
const warnedInvalidExtras = new Set<string>();

/**
 * The config schema accepts some extras this module refuses (an absolute
 * spelling of the home directory, for one), and refusing them there would stop
 * a config that starts today from starting. So they are dropped here, and the
 * owner is told in the log why the grant does nothing.
 */
function warnInvalidExtra(groupKey: string | undefined, extra: string): void {
  const id = `${groupKey ?? ""}\0${extra}`;
  if (warnedInvalidExtras.has(id)) return;
  warnedInvalidExtras.add(id);
  log.warn({ group: groupKey, extra }, "Ignoring a groupSandbox extra path: not a directory a group can be granted (/, the home directory, relative, or with ..)");
}


/**
 * Where the links in the workspace's own `.claude/` lead (a skill kept in a
 * shared folder), and the links in there in turn: what lies at the end is
 * loaded, and run, as if it lay here. A folder on the way that exists and
 * cannot be listed may hold such a link: `unresolvable`.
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
  const ways = files.map(placesOnTheWay).filter((way) => way.length > 1);
  return { ends: ways.map((way) => way.at(-1)!), links: ways.flatMap((way) => way.slice(0, -1)) };
}

export function groupPathPolicy(input: GroupPathPolicyInput): GroupPathPolicy {
  const home = input.userHome ?? homedir();
  const links = protectedLinkTargets(input.tomoHome);
  const keep = (p: string) => {
    if (!isValidExtraPath(p, home)) {
      warnInvalidExtra(input.groupKey, p);
      return false;
    }
    return !reachesTomoHome(expandTilde(p), input.tomoHome, input.workspaceDir);
  };
  // Checked when the configuration was read, and again now: a link may have been moved since.
  const passes = (access: "read" | "write") => (p: string) => {
    const problem = input.checked ? policyPathProblem(p, access, input.checked) : null;
    if (problem) warnInvalidExtra(input.groupKey, p);
    return problem === null;
  };
  const extraRead = (input.entry?.extraRead ?? []).filter(keep).filter(passes("read")).map(expandTilde);
  const extraWrite = (input.entry?.extraWrite ?? []).filter(keep).filter(passes("write")).map(expandTilde);
  const fromClaude = linkedFromClaudeFolder(join(input.workspaceDir, CLAUDE_FOLDER), realOrSpelled(input.workspaceDir));
  const tempDirs = input.ownTempDir !== undefined ? (input.ownTempDir === null ? [] : [input.ownTempDir]) : input.tempDirs ?? defaultTempDirs();
  const tempPrefix = input.ownTempDir === undefined ? null : groupTempPrefix(input.ownTempDir);
  const writeDirs = ["/dev", ...tempDirs, ...(input.readOnly ? [] : [input.workspaceDir, ...extraWrite])];
  const above: string[] = [];
  for (let at = dirname(input.workspaceDir); at !== dirname(at); at = dirname(at)) {
    if (writeDirs.some((dir) => isInside(realOrSpelled(at), realOrSpelled(dir)))) above.push(at);
  }
  const loadedFiles = [
    ...[input.workspaceDir, ...above].flatMap((dir) => CLI_LOADED_FILES.map((name) => join(dir, name))),
    ...PROMPT_FILES.map((name) => join(input.workspaceDir, name)),
  ];
  const loadedEnds = endsOf(loadedFiles);
  const underClaude = (dir: string) => foldPath(dir).split("/").includes(CLAUDE_FOLDER);
  const signIns = input.checked ? signInPaths(home) : { paths: [] };
  const unresolvable = links.unresolvable ?? fromClaude.unresolvable ?? signIns.unresolvable;
  return {
    readDirs: [...SYSTEM_READ_DIRS, ...extraRead, ...(input.readOnly ? [input.workspaceDir, ...extraWrite] : [])],
    // Nothing from the owner's home: a login shell's start-up files can export
    // credentials, so the group shell is started without them (`zsh -f`), and
    // git is pointed away from ~/.gitconfig (GIT_CONFIG_GLOBAL=/dev/null).
    readFiles: [],
    writeDirs,
    // Fixed paths, never an enumeration of what exists now: a deny list built
    // from `readdir` misses whatever is created after it is built. Everything
    // else under Tomo's home is out of reach because nothing grants it (the
    // profile denies by default and `reachesTomoHome` drops any extra over it).
    denyDirs: [
      input.privateDir,
      join(input.workspaceDir, "secrets"),
      // The Shelf (src/shelf/files.ts): what Tomo made for the owner. A group
      // may neither read it nor put a page there for the owner's viewer.
      join(input.workspaceDir, SHELF_DIR),
      ...input.dataDirs,
      ...(input.tomoHome ? [join(input.tomoHome, "logs"), join(input.tomoHome, "data")] : []),
      join(home, "Library", "Keychains"),
      join(home, ".ssh"),
      ...links.targets,
      // Closed also inside a directory the owner listed: other conversations' command output.
      ...(input.ownTempDir === undefined ? [] : sharedCliTempDirs().filter((dir) => !(input.ownTempDir && isInside(input.ownTempDir, realOrSpelled(dir))))),
      ...signIns.paths,
      ...(input.entry?.deny ?? []).map(expandTilde),
    ],
    denyPrefixes: input.tomoHome ? TOMO_HOME_DENY_PREFIXES.map((name) => join(input.tomoHome!, name)) : [],
    // memory/ (the private dir's parent) is written by the memory tools, which
    // run in the harness, not in this shell. A group shell that could write it
    // would put its words into the shared core, which goes into the owner's prompt.
    // .git: the CLI runs git in the workspace itself, outside the sandbox, and
    // git what a repository's config names. (One in a folder is the group's.)
    // For a group with a policy, also what Tomo runs or loads from inside the
    // workspace: a server's script there.
    writeDenyDirs: [dirname(input.privateDir), input.homeSceneDir, join(input.workspaceDir, ".claude"), join(input.workspaceDir, ".git"),
      ...fromClaude.ends,
      ...(input.checked ? input.checked.runsLater.filter((dir) => pathWithin(dir, input.checked!.workspaceDir) && !pathWithin(input.checked!.workspaceDir, dir)) : [])],
    writeDenyLinks: [...fromClaude.links, ...loadedEnds.links.filter((link) => !loadedFiles.includes(link))],
    // Read into the owner's own sessions with no tool call; the servers
    // `.mcp.json` names are started, unsandboxed.
    writeDenyFiles: [...loadedFiles, ...loadedEnds.ends],
    // The CLI finds a skill in `<any folder>/.claude/skills/` once a file
    // beside it is touched, and runs the commands in it itself, outside the
    // sandbox and past every gate. Anywhere, not only in the workspace: a
    // folder made elsewhere can be moved in, and the rename names only the
    // folder above it.
    writeDenyFolder: { name: CLAUDE_FOLDER, within: writeDirs.map(realOrSpelled).filter(underClaude) },
    ...(input.ownTempDir ? { tempDir: input.ownTempDir } : {}),
    ...(tempPrefix ? { otherTemps: { prefix: tempPrefix, ...(input.ownTempDir ? { own: input.ownTempDir } : {}) } } : {}),
    ...(unresolvable ? { unresolvable } : {}),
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

// ---------------------------------------------------------------------------
// The file-tool side
// ---------------------------------------------------------------------------

/**
 * `p` as spelled (absolute) and as the kernel resolves it; null when it cannot
 * be resolved (a symlink loop), which every caller reads as "no". The real path
 * keeps the on-disk spelling (realpath(3)), so the allow side can compare it
 * exactly.
 */
function spellingsOf(p: string, cwd: string): { spelled: string; real: string } | null {
  const expanded = expandTilde(p);
  const real = realResolve(expanded, cwd, true);
  if (real === null) return null;
  return { spelled: abs(expanded, cwd), real };
}

/** Deny dirs, each as spelled and as resolved. */
function resolvedDenyDirs(dirs: readonly string[], cwd: string): string[] {
  return dirs.flatMap((d) => {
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

/** Inside a permanent deny, as spelled or as resolved? Case-folded: over-matching
 *  a deny only refuses more, which is the safe direction. */
function hitsDeny(p: { spelled: string; real: string }, denies: readonly string[]): boolean {
  return denies.some((d) => isInside(p.spelled, d) || isInside(p.real, d));
}

/**
 * Inside an allow? Judged on the resolved path only (a symlink in the workspace
 * pointing out of it opens the target, not the link), and exactly: on a
 * case-sensitive volume `/work/Project` and `/work/project` are different
 * directories, and granting one must not grant the other. On a case-insensitive
 * volume realpath(3) returns the on-disk spelling for both sides, so nothing
 * is lost there.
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
  writeDeny: string[];
  writeDenyFolder?: { name: string; within: string[] };
  otherTemps?: { prefix: string; own?: string };
}

function resolveGroupPathPolicy(policy: GroupPathPolicy, cwd: string): ResolvedGroupPathPolicy {
  return {
    read: resolvedAllowDirs([...policy.readDirs, ...policy.writeDirs], cwd),
    readFiles: resolvedAllowDirs(policy.readFiles, cwd),
    write: resolvedAllowDirs(policy.writeDirs, cwd),
    deny: resolvedDenyDirs(policy.denyDirs, cwd),
    denyPrefixes: policy.denyPrefixes.flatMap((p) => resolvedDenyDirs([dirname(p)], cwd).map((d) => foldPath(join(d, basename(p))))),
    writeDeny: resolvedDenyDirs([...policy.writeDenyDirs, ...(policy.writeDenyFiles ?? [])], cwd),
    ...(policy.writeDenyFolder ? { writeDenyFolder: policy.writeDenyFolder } : {}),
    ...(policy.otherTemps ? { otherTemps: policy.otherTemps } : {}),
  };
}

/** In another group's temp directory, as spelled or as resolved? */
function hitsOtherTemp(p: { spelled: string; real: string }, temps: ResolvedGroupPathPolicy["otherTemps"]): boolean {
  if (!temps) return false;
  const prefix = foldPath(temps.prefix);
  return [p.spelled, p.real].some((at) => foldPath(at).startsWith(prefix) && !(temps.own !== undefined && isInside(at, temps.own)));
}

/** Starts with a denied prefix, as spelled or as resolved? Case-folded, like
 *  every deny. */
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
  if (hitsDeny(s, r.deny) || hitsDenyPrefix(s, r.denyPrefixes) || hitsOtherTemp(s, r.otherTemps) || hitsDeny(s, r.writeDeny)) return `${p} is never writable from a group turn`;
  if (r.writeDenyFolder && [s.spelled, s.real].some((at) => inNamedFolder(at, r.writeDenyFolder!))) {
    return `${p} is in a ${r.writeDenyFolder.name} folder, which is never writable from a group turn`;
  }
  // Nor is a directory above a denied path: overwriting or replacing it would
  // move the protected tree out from under its name.
  if ([...r.deny, ...r.writeDeny, ...(r.otherTemps ? [r.otherTemps.prefix] : [])].some((d) => isInside(d, s.spelled) || isInside(d, s.real))) return `${p} contains a protected path and is not writable from a group turn`;
  if (!inAllow(s, r.write)) return `${p} is outside what this group may write`;
  return null;
}

/**
 * Why this file-tool call is refused on a (sandboxed) group turn, or null when
 * the group policy allows it. The shell is the sandbox profile's job, not this
 * one's. By the call's `kind`:
 *
 * - `read`: the path must be readable.
 * - `write` (Edit / Write / MultiEdit / NotebookEdit): the path must be writable.
 * - `glob` / `grep` / `list`: the search's effective root must be readable,
 *   and no permanent deny may sit at, inside or above it (the same structural
 *   rule as `barredSearch`).
 * - send_message: every `MEDIA:` / `STICKER:` path must be readable: the
 *   attachment is a read.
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
  return `Not available on this turn: ${detail}. A group turn can read the workspace (except memory/private/, secrets/ and ${SHELF_DIR}/) and write it (except memory/, which the memory tools write, secrets/, ${SHELF_DIR}/, home/, .git/, any .claude/ folder, .mcp.json, and the files loaded into every conversation such as CLAUDE.md, AGENTS.md and SOUL.md), read system directories, and use ${tempDir === undefined ? "the temp dirs" : `its own temp dir (${tempDir}, $TMPDIR in the shell) but not /tmp`}; anything else needs the owner to add it to this group's sandbox config. Do not retry with a different spelling of the path.`;
}

/**
 * Why `path` can never be granted to a group, or null when it can. For
 * `request_permission` (src/permissions/broker.ts): a request the owner could
 * approve but that would grant nothing (or something other than what the card
 * shows) is refused before the owner is asked.
 *
 * - Not a valid extra (`/`, the home directory itself, relative, `..`).
 * - Inside Tomo's home outside the workspace: {@link groupPathPolicy} drops
 *   such an extra, so approving it would do nothing.
 * - A permanent deny for this access: what no group may read (or write), or,
 *   for write, a directory above a protected path. Judged with every allow
 *   opened up, so only the denies speak.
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
