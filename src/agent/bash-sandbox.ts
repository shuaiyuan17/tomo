import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, join, relative, sep } from "node:path";
import { log } from "../logger.js";
import type { GroupPathPolicy } from "./group-fs-policy.js";
import { errorMessage } from "../error-text.js";
import { isEnoent } from "../fs-utils.js";
import { groupTempEnv, TOOL_TEMP_FILES } from "./group-temp.js";
import { hasLookupPrefix, kernelName, placesOnTheWay } from "./permission-paths.js";

/**
 * Kernel-level scoping for the shell on a private-memory-barred turn (a group
 * session, or a dm: session a summoned group is steering).
 *
 * Filtering the command text is not a guard: the argument to an interpreter is
 * a program, and `node -e '…readFileSync("mem"+"ory/pri"+"vate/x")'` spells no
 * token a regex can find. So the command runs inside a macOS `sandbox-exec`
 * profile, and an assembled path, a symlink planted in `/tmp`, a script written
 * on an earlier turn or a `python3 -c` one-liner all get `EPERM` at `open(2)`
 * on the resolved path.
 *
 * The profile is passed inline (`-p`), never as a file: the sandboxed shell
 * runs as the same uid, and a profile file it can reach it can rewrite
 * (`echo '(version 1)(allow default)' > …`) or delete. In this process's argv
 * the policy is out of its reach.
 *
 * Default deny: system directories read-only, the temp dirs and the workspace
 * read-write, plus what the group's entry adds, with the permanent denies of
 * `./group-fs-policy.ts` emitted last so no allow reaches past them (other
 * groups' memory among them, as one rule over `memory/groups/`). The same
 * policy decides the file tools, so the two cannot disagree. Every deny has a
 * write half: with reads denied alone, `mv memory/private /tmp/p && cat
 * /tmp/p/note.txt` walks the files out of the denied subpath (verified).
 *
 * The CLI takes the last `updatedInput` any PreToolUse hook produces, and hooks
 * from project settings and plugins arrive through its own merge, not ours: a
 * foreign hook echoing `tool_input` back can restore the unsandboxed command.
 * So `foreignPreToolUseHookSource` looks for any such hook and the guard then
 * withholds Bash.
 *
 * Fail closed: anything that makes the wrap unavailable or its scope or
 * survival uncertain (no `sandbox-exec`, no `/bin/zsh`, a non-string command, a
 * private path whose real location cannot be established, a foreign PreToolUse
 * hook) returns `null`, and the guard withholds Bash. Never an unsandboxed
 * shell.
 */

/** Absolute by design: a PATH lookup for the thing enforcing the boundary is a
 *  way round the boundary. */
export const SANDBOX_EXEC_PATH = "/usr/bin/sandbox-exec";

/** The shell the wrapped command is handed to, also absolute. */
export const SANDBOX_SHELL_PATH = "/bin/zsh";

/** `-f` (no start-up files) and `-c`, not a login shell: the owner's
 *  `~/.zshenv` / `~/.zprofile` can export credentials back into the environment
 *  `env -i` just emptied. PATH comes from the Bash tool's own shell through the
 *  env allowlist. */
export const SANDBOX_SHELL_FLAGS: readonly string[] = ["-f", "-c"];

/**
 * Mach services a group shell may not look up, though `mach-lookup` is
 * otherwise open.
 *
 * A deny list because a narrow allow list breaks the system `curl`'s TLS (exit
 * 60) for want of a service nobody identified. So lookups stay open and the
 * services that reach outside the sandbox are refused: the keychain daemon (the file
 * deny on the keychain directory already stops `security`; this is the second
 * lock), Apple Events and LaunchServices (driving another app, `open`), the
 * pasteboard, TCC, and the window server / screen capture.
 */
export const SANDBOX_MACH_DENY: readonly string[] = [
  "com.apple.SecurityServer",
  "com.apple.coreservices.appleevents",
  "com.apple.coreservices.launchservicesd",
  "com.apple.lsd.mapdb",
  "com.apple.CoreServices.coreservicesd",
  "com.apple.pasteboard.1",
  "com.apple.tccd",
  "com.apple.tccd.system",
  "com.apple.windowserver.active",
  "com.apple.ScreenCaptureKit.service",
];

/** A {@link GroupPathPolicy} with every path resolved the way the kernel sees it. */
export interface ResolvedSandboxPolicy {
  readDirs: readonly string[];
  readFiles: readonly string[];
  writeDirs: readonly string[];
  denyDirs: readonly string[];
  /** Read + write denies of every path starting with one of these. */
  denyPrefixes: readonly string[];
  writeDenyDirs: readonly string[];
  /** Connections to this machine's own services are let through. Absent: refused. */
  localhost?: boolean;
  /** `/tmp` is closed, but for making the files some system tools insist on making there (group-temp.ts). */
  toolTempFiles?: boolean;
  /** Every path beginning with `prefix`, read + write, except the subpath `own`: the other groups' temp directories. As the kernel sees them. */
  otherTemps?: { prefix: string; own?: string };
  /** Links on the way to a denied place. Not to be removed or replaced: the
   *  deny names where they lead, which would then be somewhere else. */
  denyLinks?: readonly string[];
  /** Files not to be made or changed, in any spelling a case-insensitive disk opens them by. */
  writeDenyNames?: readonly string[];
  /** A folder name nothing may be written under, wherever it is, nor made or moved into place. */
  writeDenyFolder?: { name: string; within: readonly string[] };
  /** Every group's memory folder but the turn's own: `groupsDir` and all
   *  under it, read + write, except the subpath `ownDir` (absent: none
   *  excepted). Both as the kernel sees them. */
  otherGroups?: { groupsDir: string; ownDir?: string };
  /** The part of memory/ a group's `memory` policy leaves out (group-fs-policy.ts `HiddenMemoryDeny`), as the kernel sees it: `keepDirs` joined under the resolved memory/ by their spelling. */
  hiddenMemory?: { memoryDir: string; keepDirs: "all" | readonly string[]; keepCore: boolean; partLinks?: ReadonlyArray<{ target: string; keep: readonly string[] }> };
}

/**
 * The sandbox profile for a group turn's shell: default deny.
 *
 * Order is the policy. SBPL applies the last rule that matches (measured: a
 * `deny` followed by an `allow` of its parent reads the file, the other order
 * does not). So every allow comes first (system read-only dirs, start-up files,
 * the workspace and temp dirs, the group's extras) and the permanent denies
 * come last.
 *
 * Network: outbound IP is open except to localhost (unless the group's policy
 * has `localhost` on), which on macOS also covers this machine's own LAN
 * address (measured). Unix sockets are closed except the resolver's. Daemons
 * on this machine (build servers, the web UI, MCP servers, ssh-agent) run
 * outside the sandbox, so a socket to one is a way out of it.
 *
 * `file-read-metadata` is open everywhere: `stat` of a parent is what `ls`,
 * `realpath` and git's repository discovery do, and it reveals that a file
 * exists, never what is in it.
 */
export function sandboxProfileText(policy: ResolvedSandboxPolicy): string {
  const sub = (dir: string) => `(subpath ${sandboxLiteral(dir)})`;
  return [
    "(version 1)",
    "(deny default)",
    "(allow process-fork)",
    "(allow process-exec)",
    "(allow signal (target same-sandbox))",
    "(allow sysctl-read)",
    "(allow ipc-posix-shm)",
    "(allow system-socket)",
    "(allow file-read-metadata)",
    "(allow mach-lookup)",
    `(allow file-read* (literal "/"))`,
    ...policy.readDirs.map((dir) => `(allow file-read* ${sub(dir)})`),
    ...policy.readFiles.map((file) => `(allow file-read* (literal ${sandboxLiteral(file)}))`),
    ...policy.writeDirs.map((dir) => `(allow file-read* file-write* ${sub(dir)})`),
    ...(policy.toolTempFiles ? [`(allow file-write-create (regex #"${TOOL_TEMP_FILES}"))`] : []),
    `(allow network-outbound (remote ip "*:*"))`,
    `(allow network-outbound (remote unix-socket (path-literal "/private/var/run/mDNSResponder")))`,
    ...(policy.localhost === true ? [] : [`(deny network-outbound (remote ip "localhost:*"))`]),
    // Permanent denies: last, so nothing above can re-allow them.
    ...policy.denyDirs.flatMap((dir) => [
      `(deny file-read* ${sub(dir)})`,
      `(deny file-write* ${sub(dir)})`,
    ]),
    ...policy.denyPrefixes.flatMap((prefix) => [
      `(deny file-read* (prefix ${sandboxLiteral(prefix)}))`,
      `(deny file-write* (prefix ${sandboxLiteral(prefix)}))`,
    ]),
    ...policy.writeDenyDirs.map((dir) => `(deny file-write* ${sub(dir)})`),
    ...(policy.denyLinks ?? []).map((link) => `(deny file-write* (literal ${sandboxLiteral(link)}))`),
    ...(policy.writeDenyFolder ? namedFolderDeny(policy.writeDenyFolder) : []),
    ...(policy.writeDenyNames ?? []).map((file) => `(deny file-write* (regex #"${anyCaseRegex(file)}"))`),
    // Other groups' memory: one rule over memory/groups/ with the own folder
    // carved out inside the deny (`require-not`), never an allow of it: an
    // allow here would come after the denies above and re-open what they cover
    // beneath it. A folder created after the profile was built is inside the
    // rule; one listed by name would not be.
    ...(policy.otherGroups ? otherGroupsDeny(policy.otherGroups, sub) : []),
    // The part of memory the group's policy does not open: one rule over
    // memory/, what it sees carved out inside the deny, as for other groups.
    ...(policy.hiddenMemory ? hiddenMemoryRules(policy.hiddenMemory, sub) : []),
    ...(policy.otherTemps ? otherTempsDeny(policy.otherTemps) : []),
    // No new symlinks, anywhere. Creating a link does not read its target, so
    // the read denies never see it; and a process started by this command can
    // outlive the Bash call (`&`, setsid, nohup) and swap a path between a
    // plain file and a link into memory/private/ while the file tools look.
    // Their gates resolve a path when they judge it and open it afterwards, so
    // the swap wins some of the time (measured: 27 reads in 300). Covers
    // `ln -s`, symlink(2) from any interpreter, and renaming an existing link.
    // Costs a group shell every tool that makes links (npm's .bin shims).
    "(deny file-write-create (vnode-type SYMLINK))",
    // The ancestors of every denied path may not be written (renamed, removed,
    // re-moded), or `mv memory moved && cat moved/private/x` walks the denied
    // tree out from under its path. `literal`, so their other children are
    // unaffected (verified).
    ...denyAncestors(policy).map((dir) => `(deny file-write* (literal ${sandboxLiteral(dir)}))`),
    ...SANDBOX_MACH_DENY.map((name) => `(deny mach-lookup (global-name ${sandboxLiteral(name)}))`),
    "",
  ].join("\n");
}

const exactRegex = (s: string) => s.replace(/[\\^$.|?*+()[\]{}"]/g, "\\$&");

/** A file's name in any case, as a profile regex. APFS opens `.mcp.json` by `.mcp.jſon` too. */
function anyCaseName(name: string): string {
  return [...name].map((c) => {
    const [lower, upper] = [c.toLowerCase(), c.toUpperCase()];
    return lower === upper ? exactRegex(c) : `(${[lower, upper, ...(lower === "s" ? ["\u017f"] : []), ...(lower === "k" ? ["\u212a"] : [])].join("|")})`;
  }).join("");
}

/** The write denies of {@link ResolvedSandboxPolicy.writeDenyFolder}. */
function namedFolderDeny({ name, within }: { name: string; within: readonly string[] }): string[] {
  const folder = `${anyCaseName(name)}(/|$)`;
  const anywhere = `(regex #"/${folder}")`;
  return [
    within.length === 0 ? `(deny file-write* ${anywhere})`
      : `(deny file-write* (require-all ${anywhere} ${within.map((dir) => `(require-not (subpath ${sandboxLiteral(dir)}))`).join(" ")}))`,
    ...within.map((dir) => `(deny file-write* (regex #"^${exactRegex(dir)}/(.*/)?${folder}"))`),
  ];
}

/** The file `path` with its name in any case ({@link anyCaseName}). */
function anyCaseRegex(path: string): string {
  return `^${exactRegex(dirname(path))}/${anyCaseName(basename(path))}$`;
}

/** The read, write and link denies of {@link ResolvedSandboxPolicy.otherGroups}. */
function otherGroupsDeny(
  groups: NonNullable<ResolvedSandboxPolicy["otherGroups"]>,
  sub: (dir: string) => string,
): string[] {
  const filter = groups.ownDir === undefined
    ? sub(groups.groupsDir)
    : `(require-all ${sub(groups.groupsDir)} (require-not ${sub(groups.ownDir)}))`;
  // `file-link` too: a hard link to another group's file, made in an allowed
  // place, would be the same file under a path the rule does not name. The
  // read and write halves already make such a `link(2)` fail (measured); this
  // says so explicitly.
  return [`(deny file-read* ${filter})`, `(deny file-write* ${filter})`, `(deny file-link ${filter})`];
}

/** The read, write and link denies of {@link ResolvedSandboxPolicy.hiddenMemory}. */
function hiddenMemoryRules(hidden: NonNullable<ResolvedSandboxPolicy["hiddenMemory"]>, sub: (dir: string) => string): string[] {
  const core = `(regex #"${anyCaseRegex(join(hidden.memoryDir, "MEMORY.md"))}")`;
  let filter: string;
  if (hidden.keepDirs === "all") {
    if (hidden.keepCore) return [];
    filter = core;
  } else {
    const kept = [
      ...hidden.keepDirs.map((dir) => `(require-not ${sub(dir)})`),
      `(require-not (regex #"^${exactRegex(hidden.memoryDir)}/${anyCaseName("incoming-")}"))`,
      ...(hidden.keepCore ? [`(require-not ${core})`] : []),
    ];
    filter = `(require-all ${sub(hidden.memoryDir)} ${kept.join(" ")})`;
  }
  // A link in memory/ with a kept folder below it: its target, but for that folder.
  const parts = (hidden.partLinks ?? []).map(({ target, keep }) => `(require-all ${sub(target)} ${keep.map((dir) => `(require-not ${sub(dir)})`).join(" ")})`);
  return [filter, ...parts].flatMap((f) => [`(deny file-read* ${f})`, `(deny file-write* ${f})`, `(deny file-link ${f})`]);
}

/** The denies of {@link ResolvedSandboxPolicy.otherTemps}, one rule as for the groups' memory: a directory made later is in it. */
function otherTempsDeny({ prefix, own }: NonNullable<ResolvedSandboxPolicy["otherTemps"]>): string[] {
  const all = `(prefix ${sandboxLiteral(prefix)})`;
  const filter = own === undefined ? all : `(require-all ${all} (require-not (subpath ${sandboxLiteral(own)})))`;
  return [`(deny file-read* ${filter})`, `(deny file-write* ${filter})`, `(deny file-link ${filter})`];
}

/** Every directory above a denied path (prefixes: above their directory, and
 *  that directory itself), deduplicated, `/` included. */
export function denyAncestors(policy: Pick<ResolvedSandboxPolicy, "denyDirs" | "denyPrefixes" | "writeDenyDirs" | "otherGroups" | "otherTemps" | "denyLinks" | "writeDenyNames" | "hiddenMemory">): string[] {
  const out = new Set<string>();
  const climb = (start: string) => {
    let cur = start;
    for (;;) {
      out.add(cur);
      const parent = dirname(cur);
      if (parent === cur) return;
      cur = parent;
    }
  };
  for (const dir of [...policy.denyDirs, ...policy.writeDenyDirs, ...(policy.denyLinks ?? []), ...(policy.writeDenyNames ?? [])]) {
    const parent = dirname(dir);
    if (parent !== dir) climb(parent);
  }
  for (const prefix of policy.denyPrefixes) climb(dirname(prefix));
  // The same for the directory the groups' temp directories lie in, which a group may have been given to write.
  if (policy.otherTemps) climb(dirname(policy.otherTemps.prefix));
  // memory/groups/ itself is inside its own deny; what is above it may not be
  // renamed either, or `mv memory m && cat m/groups/<other>/x` walks out.
  if (policy.otherGroups) {
    const parent = dirname(policy.otherGroups.groupsDir);
    if (parent !== policy.otherGroups.groupsDir) climb(parent);
  }
  // memory/ itself is inside the hidden-memory rule; what is above it may not be renamed either.
  if (policy.hiddenMemory) {
    const parent = dirname(policy.hiddenMemory.memoryDir);
    if (parent !== policy.hiddenMemory.memoryDir) climb(parent);
    for (const { target } of policy.hiddenMemory.partLinks ?? []) climb(dirname(target));
  }
  return [...out];
}

/** A path as a TinyScheme string literal for the profile: backslash and double
 *  quote escaped. Unescaped, a `"` in a workspace path would close the literal
 *  early, and the profile would either fail to parse or deny the wrong subpath
 *  (fail open). */
function sandboxLiteral(p: string): string {
  return `"${p.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

/**
 * `s` as one POSIX shell word.
 *
 * The whole command (heredocs, newlines, nested quotes, `$(…)`) goes inside one
 * pair of single quotes, where the shell expands nothing. Only `'` itself
 * cannot appear there, so each one becomes `'\''`.
 */
export function shellSingleQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/**
 * The environment variables a group shell keeps. Everything else the SDK
 * process carries is dropped (an API key, a gateway token, `SSH_AUTH_SOCK`):
 * a sandbox that hides the config file but hands its secrets over in `env`
 * hides nothing.
 *
 * An allowlist, because names that carry a credential cannot be enumerated.
 * The kept ones locate things (PATH, HOME, TMPDIR), describe the terminal and
 * locale, or scope Tomo's own CLI to the session (`TOMO_SESSION_KEY`,
 * `TOMO_DAEMON_PID`: identifiers, not secrets).
 */
const SANDBOX_ENV_ALLOWLIST: readonly string[] = [
  "PATH", "HOME", "USER", "LOGNAME", "SHELL", "TMPDIR", "TERM", "COLORTERM",
  "LANG", "LC_ALL", "LC_CTYPE", "LC_COLLATE", "LC_MESSAGES", "LC_MONETARY", "LC_NUMERIC", "LC_TIME",
  "TZ", "TOMO_SESSION_KEY", "TOMO_DAEMON_PID",
];

/**
 * `/usr/bin/env -i` plus each allowed variable, expanded by the outer shell
 * (the Bash tool's), so the values never appear in the command text.
 * `${V+"V=$V"}` yields the assignment only when `V` is set, so an unset
 * variable stays unset rather than becoming empty.
 */
export const ENV_ALLOWLIST_PREFIX = [
  "/usr/bin/env",
  "-i",
  ...SANDBOX_ENV_ALLOWLIST.map((name) => "${" + name + "+\"" + name + "=$" + name + "\"}"),
  // git reads ~/.gitconfig on every run and stops when it cannot; the owner's
  // home is not readable, so point it at nothing.
  "GIT_CONFIG_GLOBAL=/dev/null",
].join(" ");

/**
 * `command`, rewritten to run under `profileText` with only the allowlisted
 * environment, its temp files in `tempDir` when one is given. Pure; the
 * profile travels as an argument.
 *
 * `--` ends zsh's option list: without it zsh reads a command whose first word
 * starts with a dash as its own flags (`zsh: bad option string`, verified).
 */
export function wrapWithSandbox(command: string, profileText: string, tempDir?: string): string {
  return [
    ENV_ALLOWLIST_PREFIX,
    ...(tempDir ? Object.entries(groupTempEnv(tempDir)).map(([name, value]) => shellSingleQuote(`${name}=${value}`)) : []),
    SANDBOX_EXEC_PATH,
    "-p",
    shellSingleQuote(profileText),
    SANDBOX_SHELL_PATH,
    ...SANDBOX_SHELL_FLAGS,
    "--",
    shellSingleQuote(command),
  ].join(" ");
}

/** Is `p` itself a symlink? `lstatSync`, so a dangling link, which
 *  `realpathSync` cannot resolve, still counts. A path that cannot be lstat'd
 *  is not a symlink. */
function isSymlink(p: string): boolean {
  try {
    return lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
}

/**
 * `realpath(3)`, not node's JS reimplementation.
 *
 * `fs.realpathSync` normalizes `..` lexically before traversing links, and
 * `realpath(3)` applies it to wherever the traversal has arrived. With a `..`
 * after a symlink the two disagree and the kernel sides with `realpath(3)`, so
 * the JS answer names a directory the sandbox would deny while `open(2)` goes
 * elsewhere. Measured on macOS 26:
 *
 *     hop           -> /w/target/deep
 *     memory/private -> ../hop/../secret
 *
 *     fs.realpathSync        → /w/secret          (denied, and irrelevant)
 *     fs.realpathSync.native → /w/target/secret   (what cat actually opens)
 *
 * Shorter: `realpathSync("/tmp/..")` is `/`, `realpathSync.native("/tmp/..")`
 * is `/private`. The boundary is computed with the kernel's own resolver,
 * everywhere.
 */
function realpathNative(p: string): string {
  return kernelName(realpathSync.native(p));
}

/** Does the spelled path contain a `..` segment? Such a path is refused rather
 *  than resolved: the ancestor walk below is lexical (`dirname`), so a `..` in
 *  a part that does not exist yet would be folded by the wrong rules (the same
 *  disagreement as above). Nothing in the harness spells a denied path with
 *  `..`. */
function hasDotDotSegment(p: string): boolean {
  return p.split(sep).includes("..");
}

/**
 * A sandbox path as the kernel will see it, or `null` when that cannot be
 * established. Every path a profile names goes through here: the permanent
 * denies (one that cannot be resolved withholds the shell), the policy's
 * allows (one that cannot be resolved is left out), and the paths a
 * `request_permission` grant names (src/permissions/broker.ts).
 *
 * Resolved because the sandbox matches resolved paths: with a symlinked
 * workspace (`~/.tomo` elsewhere, or `/tmp`, which macOS links to
 * `/private/tmp`) a profile naming the spelled path denies nothing.
 *
 * The path need not exist yet: a fresh workspace has no `memory/private/`
 * until the first private note, and the boundary has to hold before then. A
 * plain `ENOENT` on a path that is not a symlink walks up to the deepest
 * existing ancestor, resolves that, and re-appends the tail.
 *
 * Every other failure gives null. A dangling symlink must not be walked past:
 * the profile would deny the link's own path, which no read goes through, and
 * never its target, where files land the moment it appears (a background
 * command could wait for it). Likewise a `..` segment, `ELOOP`, `EACCES`, and
 * running out of path to walk.
 */
export function kernelRealPath(path: string): string | null {
  if (hasDotDotSegment(path) || hasLookupPrefix(path)) return null;
  const tail: string[] = [];
  let cur = path;
  for (;;) {
    try {
      return join(realpathNative(cur), ...tail);
    } catch (err) {
      // A link whose target cannot be resolved names a place we cannot deny.
      if (isSymlink(cur)) return null;
      if (!isEnoent(err)) return null;
      const parent = dirname(cur);
      if (parent === cur) return null;
      tail.unshift(basename(cur));
      cur = parent;
    }
  }
}

/**
 * A `PreToolUse` hook that is not ours and could rewrite the sandbox away,
 * named for the log, or `null` when there is none.
 *
 * Registering our rewrite last is not enough: the CLI takes the last
 * `updatedInput` of every PreToolUse producer, the hooks do not run strictly in
 * array order, and project settings and plugins add hooks through the CLI's own
 * merge, which our `mergeHooks` never sees. A foreign hook that merely echoes
 * `tool_input` can restore the unsandboxed command. So on a barred turn any
 * foreign PreToolUse hook withholds the shell.
 *
 * Deliberately coarse:
 *  - Any `PreToolUse` entry counts, whatever its `matcher`: deciding which
 *    patterns match "Bash" would reimplement the CLI's matching.
 *  - A plugin that ships a `hooks/` directory counts, unread.
 *  - An unreadable or unparseable settings file counts: absence of a hook has
 *    to be established, not assumed.
 *
 * Re-read on every call, never memoized: a group's extra write dirs, an
 * unsandboxed group or the owner's own turns can write a settings file or drop
 * a `hooks/` directory into a plugin, and a cached answer would let command 1
 * install a hook that command 2 is not withheld for. Runs once per Bash call on
 * a barred turn only.
 */
export function foreignPreToolUseHookSource(scan: {
  settingsFiles: readonly string[];
  pluginDirs: readonly string[];
}): string | null {
  for (const file of scan.settingsFiles) {
    if (!existsSync(file)) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(file, "utf8"));
    } catch {
      return `${file} (unreadable, so its hooks cannot be ruled out)`;
    }
    const hooks = (parsed as { hooks?: Record<string, unknown> } | null)?.hooks;
    const pre = hooks?.PreToolUse;
    if (Array.isArray(pre) ? pre.length > 0 : pre !== undefined) {
      return `${file} (hooks.PreToolUse)`;
    }
  }
  for (const dir of scan.pluginDirs) {
    if (existsSync(join(dir, "hooks"))) return `${dir}/hooks`;
    const manifest = join(dir, ".claude-plugin", "plugin.json");
    if (!existsSync(manifest)) continue;
    try {
      const parsed = JSON.parse(readFileSync(manifest, "utf8")) as { hooks?: unknown } | null;
      if (parsed?.hooks !== undefined) return `${manifest} (hooks)`;
    } catch {
      return `${manifest} (unreadable, so its hooks cannot be ruled out)`;
    }
  }
  return null;
}

/** One warning per process for each fail-closed reason, so a turn that keeps
 *  reaching for the shell does not fill the log, and a different cause still
 *  shows. */
const warnedReasons = new Set<string>();

function warnOnce(reason: string): null {
  if (!warnedReasons.has(reason)) {
    warnedReasons.add(reason);
    log.warn(
      { reason, sandboxExec: SANDBOX_EXEC_PATH },
      "Cannot sandbox Bash for a private-memory-barred turn; withholding the shell instead",
    );
  }
  return null;
}

/** Forget the warned-once latches. Tests only. */
export function resetBashSandboxForTests(): void {
  warnedReasons.clear();
}

/**
 * `command` rewritten to run sandboxed under `policy`, or `null` to fall back
 * to withholding the shell. The one function the PreToolUse guard calls.
 *
 * Recomputed on every call; nothing is cached.
 *
 * Denies fail closed, allows fail quiet: a deny whose real location cannot be
 * established withholds the shell (it would deny a path nothing opens); an
 * allow that cannot be resolved is left out, which only narrows the box.
 *
 * No "is it already wrapped?" shortcut: the model can type its own
 * `sandbox-exec -p <permissive profile>` prefix, and a shortcut keyed on the
 * text would hand it an unsandboxed shell. Our wrap always goes on the outside,
 * and a nested `sandbox_apply` fails (`Operation not permitted`, verified), so
 * the outer profile cannot be relaxed from within.
 */
export function sandboxedBashCommand(
  command: string,
  policy: GroupPathPolicy,
  scan?: { settingsFiles: readonly string[]; pluginDirs: readonly string[] },
): string | null {
  if (!existsSync(SANDBOX_EXEC_PATH)) return warnOnce("sandbox-exec is not present on this host");
  if (!existsSync(SANDBOX_SHELL_PATH)) return warnOnce(`${SANDBOX_SHELL_PATH} is not present on this host`);

  // Checked before the wrap is built: the answer is "no shell", not "a
  // different shell".
  if (policy.unresolvable) return warnOnce(policy.unresolvable);
  const foreign = scan ? foreignPreToolUseHookSource(scan) : null;
  if (foreign) {
    return warnOnce(`a foreign PreToolUse hook could rewrite the sandbox away: ${foreign}`);
  }

  const denyDirs: string[] = [];
  for (const dir of policy.denyDirs) {
    const resolved = kernelRealPath(dir);
    if (resolved === null) return warnOnce(`cannot resolve the real path of ${dir}, so its subpath cannot be denied`);
    denyDirs.push(resolved);
  }
  // A prefix is resolved through its directory: the kernel matches the real
  // path, and the last component is a name prefix, not a directory.
  const denyPrefixes: string[] = [];
  for (const prefix of policy.denyPrefixes) {
    const dir = kernelRealPath(dirname(prefix));
    if (dir === null) return warnOnce(`cannot resolve the real path of ${dirname(prefix)}, so ${basename(prefix)}* cannot be denied`);
    denyPrefixes.push(join(dir, basename(prefix)));
  }
  const writeDenyDirs: string[] = [];
  for (const dir of policy.writeDenyDirs) {
    const resolved = kernelRealPath(dir);
    if (resolved === null) return warnOnce(`cannot resolve the real path of ${dir}, so writes under it cannot be denied`);
    writeDenyDirs.push(resolved);
  }
  // Other groups' memory. groups/ is resolved like every deny; the own folder
  // is joined to the resolved groups/ by its spelled name, not resolved: if
  // `groups/<own>` were a link to `groups/<other>`, resolving it would carve
  // the other folder out of the deny.
  let otherGroups: ResolvedSandboxPolicy["otherGroups"];
  const og = policy.otherGroupMemory;
  if (og) {
    if (og.unresolvable) return warnOnce(og.unresolvable);
    const groupsDir = kernelRealPath(og.groupsDir);
    if (groupsDir === null) return warnOnce(`cannot resolve the real path of ${og.groupsDir}, so other groups' memory cannot be denied`);
    otherGroups = { groupsDir, ...(og.ownDir !== undefined ? { ownDir: join(groupsDir, basename(og.ownDir)) } : {}) };
    for (const target of og.linkTargets) {
      const resolved = kernelRealPath(target);
      if (resolved === null) return warnOnce(`cannot resolve the real path of ${target}, so its subpath cannot be denied`);
      denyDirs.push(resolved);
    }
  }
  // The part of memory the group's policy does not open. memory/ is resolved
  // like every deny; the folders it keeps are joined to it by how they are
  // spelled, as the own group folder is above: a kept name that is a link to a
  // hidden folder resolves into memory/ and stays denied.
  let hiddenMemory: ResolvedSandboxPolicy["hiddenMemory"];
  const hm = policy.hiddenMemory;
  if (hm) {
    if (hm.unresolvable) return warnOnce(hm.unresolvable);
    const memoryDir = kernelRealPath(hm.memoryDir);
    if (memoryDir === null) return warnOnce(`cannot resolve the real path of ${hm.memoryDir}, so the memory this group may not see cannot be denied`);
    const keepDirs = hm.keepDirs === "all" ? "all" as const : hm.keepDirs.map((dir) => join(memoryDir, relative(hm.memoryDir, dir)));
    if (keepDirs !== "all" && keepDirs.some((dir) => !dir.startsWith(`${memoryDir}/`))) return warnOnce("a memory folder this group may see is not inside memory/");
    const partLinks: Array<{ target: string; keep: string[] }> = [];
    for (const part of hm.partLinks ?? []) {
      const resolved = kernelRealPath(part.target);
      if (resolved === null) return warnOnce(`cannot resolve the real path of ${part.target}, so its subpath cannot be denied`);
      partLinks.push({ target: resolved, keep: part.keep.map((dir) => join(resolved, relative(part.target, dir))) });
    }
    hiddenMemory = { memoryDir, keepDirs, keepCore: hm.keepCore, ...(partLinks.length > 0 ? { partLinks } : {}) };
    for (const target of hm.linkTargets) {
      const resolved = kernelRealPath(target);
      if (resolved === null) return warnOnce(`cannot resolve the real path of ${target}, so its subpath cannot be denied`);
      denyDirs.push(resolved);
    }
  }
  // `kernelRealPath` gave where each of them ends; the links on the way are held too.
  const denyLinks = [...new Set([...policy.denyDirs, ...policy.writeDenyDirs, ...policy.denyPrefixes.map((p) => dirname(p)), ...(og ? [og.groupsDir] : []), ...(hm ? [hm.memoryDir] : [])]
    .flatMap((dir) => placesOnTheWay(dir).slice(0, -1)).concat(policy.writeDenyLinks ?? []))];
  const writeDenyNames: string[] = [];
  for (const file of policy.writeDenyFiles ?? []) {
    const dir = kernelRealPath(dirname(file));
    if (dir === null) return warnOnce(`cannot resolve the real path of ${dirname(file)}, so writes of ${basename(file)} cannot be denied`);
    writeDenyNames.push(join(dir, basename(file)));
  }
  const allow = (dirs: readonly string[]) => dirs.flatMap((dir) => {
    const resolved = kernelRealPath(dir);
    return resolved === null ? [] : [resolved];
  });
  try {
    return wrapWithSandbox(command, sandboxProfileText({
      readDirs: allow(policy.readDirs),
      readFiles: allow(policy.readFiles),
      writeDirs: allow(policy.writeDirs),
      denyDirs,
      denyPrefixes,
      writeDenyDirs,
      ...(policy.localhost === true ? { localhost: true } : {}),
      ...(policy.tempDir ? { toolTempFiles: true } : {}),
      denyLinks,
      writeDenyNames,
      ...(policy.writeDenyFolder ? { writeDenyFolder: policy.writeDenyFolder } : {}),
      ...(otherGroups ? { otherGroups } : {}),
      ...(hiddenMemory ? { hiddenMemory } : {}),
      ...(policy.otherTemps ? { otherTemps: policy.otherTemps } : {}),
    }), policy.tempDir);
  } catch (err) {
    return warnOnce(`could not build the sandboxed command: ${errorMessage(err)}`);
  }
}
