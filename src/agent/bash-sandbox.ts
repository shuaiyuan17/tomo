import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join, relative, sep } from "node:path";
import { log } from "../logger.js";
import type { GroupPathPolicy, HiddenMemoryDeny, OtherGroupMemoryDeny } from "./group-fs-policy.js";
import { errorMessage } from "../error-text.js";
import { isEnoent } from "../fs-utils.js";
import { groupTempEnv, TOOL_TEMP_FILES } from "./group-temp.js";
import { FolderPlaces, hasLookupPrefix, isInside, kernelName, placesOnTheWay } from "./permission-paths.js";
import { anyCaseName, exactRegex, nameDenyRules, type DeniedName } from "./sandbox-names.js";

/**
 * Kernel-level scoping for the shell on a private-memory-barred turn: the
 * command runs inside a macOS `sandbox-exec` profile, so an assembled path, a
 * planted symlink or an interpreter one-liner gets `EPERM` at `open(2)`. The
 * policy is `group-fs-policy.ts`'s, the same one the file tools obey.
 *
 * The profile goes inline (`-p`): a profile file the same-uid shell can reach,
 * it can rewrite. Every deny has a write half, or `mv memory/private /tmp/p`
 * walks the files out. Fail closed: anything that makes the wrap unavailable
 * or uncertain (no `sandbox-exec` or `/bin/zsh`, an unresolvable deny, a
 * foreign PreToolUse hook) returns `null`, and the guard withholds Bash.
 */

/** Absolute: a PATH lookup for the boundary's enforcer is a way round it. */
export const SANDBOX_EXEC_PATH = "/usr/bin/sandbox-exec";

/** The shell the wrapped command is handed to, also absolute. */
export const SANDBOX_SHELL_PATH = "/bin/zsh";

/** `-f`, not a login shell: `~/.zshenv` could export credentials back into the
 *  environment `env -i` just emptied. */
export const SANDBOX_SHELL_FLAGS: readonly string[] = ["-f", "-c"];

/**
 * Mach services a group shell may not look up. A deny list, because a narrow
 * allow list broke the system `curl`'s TLS: the keychain daemon (second lock
 * after the file deny), Apple Events and LaunchServices, the pasteboard, TCC,
 * the window server and screen capture; and the two that find the user's own
 * folders (group-temp.ts): without them macOS cannot work out the user's temp
 * directory, so what asks it for one (`mktemp`, xcrun's tool cache behind
 * Apple's git and clang) is given `$TMPDIR`, the group's own folder. Apple's
 * own programs ignore `DIRHELPER_USER_DIR_SUFFIX` where macOS restricts their
 * environment (27.3.1 does): they would get the user's temp directory, closed.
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
  "com.apple.system.opendirectoryd.membership",
  "com.apple.bsd.dirhelper",
];

/**
 * The automounter's folder inside `/System`, which a group shell may read.
 * LaunchServices being closed, an Apple tool that needs it (`xcodebuild`, run
 * by xcrun the first time git or clang starts in a fresh temp folder; `open`)
 * builds its database in its own process and reads extended attributes at the
 * top of the data volume. On this folder that read waits for `automountd`,
 * which on some Macs never answers; denied, it fails at once.
 */
const SANDBOX_AUTOMOUNT_DIRS: readonly string[] = ["/System/Volumes/Data/home"];

/** A {@link GroupPathPolicy} with every path resolved the way the kernel sees it. */
export interface ResolvedSandboxPolicy {
  readDirs: readonly string[];
  readFiles: readonly string[];
  writeDirs: readonly string[];
  denyDirs: readonly string[];
  /** Read + write denies of every path starting with one of these. */
  denyPrefixes: readonly string[];
  writeDenyDirs: readonly string[];
  /** Connections to this machine's own services are let through, but for `closedPorts` (Tomo's own listeners). Absent: all refused. */
  localhost?: { closedPorts: readonly number[] };
  /** `/tmp` is closed, but for making the files some system tools insist on making there (group-temp.ts). */
  toolTempFiles?: boolean;
  /** Every path beginning with `prefix`, read + write, except the subpath `own`: the other groups' temp directories. As the kernel sees them. */
  otherTemps?: { prefix: string; own?: string };
  /** Links on the way to a denied place, not to be removed or replaced: the deny names where they lead. */
  denyLinks?: readonly string[];
  /** Files not to be made or changed, in any spelling a case-insensitive disk opens them by, nor a folder on the way to one (sandbox-names.ts). */
  writeDenyNames?: readonly DeniedName[];
  /** A folder name nothing may be written under, wherever it is, nor made or moved into place. */
  writeDenyFolder?: { name: string; within: readonly string[] };
  /** File names nothing may be made, changed or moved into place under, wherever, in any spelling a case-insensitive disk opens them by. */
  writeDenyAnywhere?: readonly string[];
  /** Every group's memory folder but the subpath `ownDir`, read + write, as the kernel sees them. */
  otherGroups?: { groupsDir: string; ownDir?: string };
  /** The part of memory/ a group's `memory` policy leaves out (group-fs-policy.ts `HiddenMemoryDeny`), as the kernel sees it: `keepDirs` joined under the resolved memory/ by their spelling. */
  hiddenMemory?: { memoryDir: string; keepDirs: "all" | readonly string[]; keepCore: boolean; partLinks?: ReadonlyArray<{ target: string; keep: readonly string[] }> };
}

/**
 * The sandbox profile for a group turn's shell: default deny. SBPL applies the
 * last matching rule (measured), so every allow comes first and the permanent
 * denies last. Outbound IPv4 is open except to localhost (which on macOS covers
 * the machine's LAN and tailnet addresses too) unless the policy allows it,
 * IPv6 closed; Unix sockets only
 * to the resolver, since daemons here run outside the sandbox. `stat` is open
 * everywhere: `ls`, `realpath` and git need it, and it shows no contents.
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
    // IPv4 only. `localhost` below does not cover the IPv4-mapped IPv6 forms
    // of this machine's addresses (`::ffff:<LAN address>` on macOS 27, also
    // `::ffff:127.0.0.1` on macOS 26), and a host can be named only as `*` or
    // `localhost`, so IPv6 is not opened at all: a dual-stack host is reached
    // over IPv4, an IPv6-only one not.
    `(allow network-outbound (remote ip4 "*:*"))`,
    `(allow network-outbound (remote unix-socket (path-literal "/private/var/run/mDNSResponder")))`,
    ...(policy.localhost
      ? policy.localhost.closedPorts.map((port) => `(deny network-outbound (remote ip "localhost:${port}"))`)
      : [`(deny network-outbound (remote ip "localhost:*"))`]),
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
    ...SANDBOX_AUTOMOUNT_DIRS.map((dir) => `(deny file-read* ${sub(dir)})`),
    ...(policy.denyLinks ?? []).map((link) => `(deny file-write* (literal ${sandboxLiteral(link)}))`),
    ...(policy.writeDenyFolder ? namedFolderDeny(policy.writeDenyFolder) : []),
    ...fileNameDenies(policy),
    ...(policy.writeDenyAnywhere ?? []).map((name) => `(deny file-write* (regex #"/${anyCaseName(name)}$"))`),
    // One rule over memory/groups/ with the own folder carved out inside it
    // (`require-not`): an allow would come after the denies and re-open them,
    // and a list by name would miss a folder made later.
    ...(policy.otherGroups ? otherGroupsDeny(policy.otherGroups, sub) : []),
    // The part of memory the group's policy does not open, carved out the same way.
    ...(policy.hiddenMemory ? hiddenMemoryRules(policy.hiddenMemory, sub) : []),
    ...(policy.otherTemps ? otherTempsDeny(policy.otherTemps) : []),
    // No new symlinks anywhere: making a link reads nothing, and a background
    // process could swap a path between a file and a link into private/ while
    // the file tools judge then open it (measured: 27 reads in 300). Costs a
    // group shell npm's .bin shims and the like.
    "(deny file-write-create (vnode-type SYMLINK))",
    // Ancestors of every denied path may not be renamed or removed, or
    // `mv memory moved && cat moved/private/x` walks out. `literal`: their
    // other children are unaffected.
    ...denyAncestors(policy).map((dir) => `(deny file-write* (literal ${sandboxLiteral(dir)}))`),
    ...SANDBOX_MACH_DENY.map((name) => `(deny mach-lookup (global-name ${sandboxLiteral(name)}))`),
    "",
  ].join("\n");
}

/** The write denies of {@link ResolvedSandboxPolicy.writeDenyNames}. */
function fileNameDenies(policy: ResolvedSandboxPolicy): string[] {
  const rules = nameDenyRules(policy.writeDenyNames ?? [], policy.writeDirs, sandboxLiteral);
  if (rules === null) throw new Withheld("the owner's instruction files name more files to import than a sandbox profile can hold");
  return rules;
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
  // `file-link` too: a hard link made in an allowed place would be the same
  // file under a name the rule misses (the read and write halves already stop
  // it, measured; this says so).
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
export function denyAncestors(policy: Pick<ResolvedSandboxPolicy, "denyDirs" | "denyPrefixes" | "writeDenyDirs" | "otherGroups" | "otherTemps" | "denyLinks" | "hiddenMemory">): string[] {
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
  for (const dir of [...policy.denyDirs, ...policy.writeDenyDirs, ...(policy.denyLinks ?? [])]) {
    const parent = dirname(dir);
    if (parent !== dir) climb(parent);
  }
  for (const prefix of policy.denyPrefixes) climb(dirname(prefix));
  // The same for the directory the groups' temp directories lie in, which a group may have been given to write.
  if (policy.otherTemps) climb(dirname(policy.otherTemps.prefix));
  // memory/groups/ is inside its own deny; its ancestors may not be renamed either.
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

/** A path as a TinyScheme string literal: an unescaped `"` would end it early
 *  and deny the wrong subpath (fail open). */
function sandboxLiteral(p: string): string {
  return `"${p.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

/** `s` as one POSIX shell word: single-quoted, each `'` as `'\''`. */
export function shellSingleQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/**
 * The variables a group shell keeps; everything else (an API key, a gateway
 * token, `SSH_AUTH_SOCK`) is dropped. An allowlist, because credential-bearing
 * names cannot be enumerated: these locate things, describe the terminal and
 * locale, or scope Tomo's CLI to the session (identifiers, not secrets).
 */
const SANDBOX_ENV_ALLOWLIST: readonly string[] = [
  "PATH", "HOME", "USER", "LOGNAME", "SHELL", "TMPDIR", "TERM", "COLORTERM",
  "LANG", "LC_ALL", "LC_CTYPE", "LC_COLLATE", "LC_MESSAGES", "LC_MONETARY", "LC_NUMERIC", "LC_TIME",
  "TZ", "TOMO_SESSION_KEY", "TOMO_DAEMON_PID",
];

/**
 * `$PATH` without the folder of the CLI's stand-in for `rm`, which the CLI puts
 * first for its shell commands. A group cannot read that folder, so its `rm`
 * would stop at a script it may not open. Only a first entry in that very
 * place goes: should the CLI move it, `rm` fails again and no other entry is lost.
 */
const PATH_WITHOUT_RM_GUARD = '${PATH#"${CLAUDE_CONFIG_DIR:-$HOME/.claude}"/rm-guard/*:}';

/**
 * `/usr/bin/env -i` plus each allowed variable, expanded by the outer shell so
 * values never appear in the command text; `${V+"V=$V"}` keeps an unset one unset.
 */
export const ENV_ALLOWLIST_PREFIX = [
  "/usr/bin/env",
  "-i",
  ...SANDBOX_ENV_ALLOWLIST.map((name) => "${" + name + "+\"" + name + "=" + (name === "PATH" ? PATH_WITHOUT_RM_GUARD : "$" + name) + "\"}"),
  // git stops when it cannot read ~/.gitconfig, and the home is not readable.
  "GIT_CONFIG_GLOBAL=/dev/null",
].join(" ");

/**
 * `command` rewritten to run under `profileText` with only the allowlisted
 * environment, temp files in `tempDir` when given. Pure. `--` ends zsh's
 * options: a command starting with a dash would be read as flags.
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

/** Is `p` itself a symlink, dangling included? Not lstat-able: no. */
function isSymlink(p: string): boolean {
  try {
    return lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
}

/**
 * `realpath(3)`, not node's JS reimplementation: that folds `..` lexically
 * before following links, so after a symlink it names a directory `open(2)`
 * never visits (`realpathSync("/tmp/..")` is `/`; native gives `/private`).
 * The boundary is computed with the kernel's resolver everywhere.
 */
function realpathNative(p: string): string {
  return kernelName(realpathSync.native(p));
}

/** Does the spelled path contain a `..` segment? Refused, not resolved: the
 *  ancestor walk below is lexical, and nothing in the harness spells a denied
 *  path with `..`. */
function hasDotDotSegment(p: string): boolean {
  return p.split(sep).includes("..");
}

/**
 * A path as the kernel will see it (the sandbox matches resolved paths, and
 * `/tmp` is `/private/tmp`), or `null` when that cannot be established. For
 * every path a profile names: denies (null withholds the shell), allows (null
 * leaves it out), and `request_permission` grants. A path that does not exist
 * yet (no `memory/private/` before the first note) resolves its deepest
 * existing ancestor. A dangling symlink, `..`, `ELOOP`, `EACCES`: null, since
 * the deny would name the link and miss where files would land.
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
 * named for the log, or `null`. The CLI keeps the last `updatedInput` of any
 * producer, and project settings and plugins add hooks through its own merge,
 * so a hook echoing `tool_input` restores the unsandboxed command. Coarse on
 * purpose: any `PreToolUse` entry whatever its matcher, any plugin `hooks/`
 * dir, any unreadable settings file. Re-read every call: one command could
 * install a hook for the next.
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
    const source = pluginHookSource(dir);
    if (source) return source;
  }
  return null;
}

/**
 * Where what `--plugin-dir <dir>` loads declares hooks, or `null`: the plugin
 * there, or each plugin one level down (a folder of plugins). A mod's module
 * is named in `hooks/hooks.json`; a skill or command can carry hooks in its
 * front matter, and the manifest can put those files anywhere. What cannot be
 * read counts.
 */
export function pluginHookSource(dir: string): string | null {
  try {
    const plugins = readdirSync(dir).map((name) => join(dir, name)).filter((child) => existsSync(join(child, ".claude-plugin")));
    for (const plugin of [dir, ...plugins]) {
      const source = declaredHooks(plugin);
      if (source) return source;
    }
    return markdownWithHooks(dir, new Set());
  } catch (err) {
    return `${dir} (${errorMessage(err)}, so its hooks cannot be ruled out)`;
  }
}

function declaredHooks(plugin: string): string | null {
  if (existsSync(join(plugin, "hooks"))) return `${plugin}/hooks`;
  const manifest = join(plugin, ".claude-plugin", "plugin.json");
  if (!existsSync(manifest)) return null;
  try {
    const parsed = JSON.parse(readFileSync(manifest, "utf8")) as { hooks?: unknown } | null;
    return parsed?.hooks !== undefined ? `${manifest} (hooks)` : null;
  } catch {
    return `${manifest} (unreadable, so its hooks cannot be ruled out)`;
  }
}

/**
 * Front matter that may have a `hooks` key, without parsing its YAML: the word
 * before a colon, or a key that could hide it (`? key`, `*alias`, one with
 * escapes). Text that reads like one counts too: a plugin left out by mistake
 * is named in the log.
 */
const HOOKS_KEY = /\bhooks\s*:|["']hooks["']\s*:|^[ \t]*\?\s|(?:^|[{,])[ \t]*\*\S+[ \t]*:|"[^"\n]*\\[^"\n]*"[ \t]*:/m;

/** The first Markdown file under `dir` whose front matter has a `hooks` key. `node_modules` too: a manifest can name skills there. */
function markdownWithHooks(dir: string, seen: Set<string>): string | null {
  const real = realpathSync(dir);
  if (seen.has(real)) return null;
  seen.add(real);
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    // A link that leads nowhere holds nothing the CLI could load.
    const target = entry.isSymbolicLink() ? statSync(path, { throwIfNoEntry: false }) : entry;
    if (target?.isDirectory()) {
      const found = markdownWithHooks(path, seen);
      if (found) return found;
    } else if (target?.isFile() && /\.md$/i.test(entry.name)) {
      const frontMatter = /^\uFEFF?---[^\n]*\n([\s\S]*?)(?:\n---|$(?![\s\S]))/.exec(readFileSync(path, "utf8"))?.[1];
      if (frontMatter !== undefined && HOOKS_KEY.test(frontMatter)) return `${path} (hooks)`;
    }
  }
  return null;
}

/** One warning per process per fail-closed reason. */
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

/** A deny that cannot be placed: the shell is withheld for `reason`. */
class Withheld extends Error {
  constructor(readonly reason: string) {
    super(reason);
  }
}

/** `path` as the kernel sees it; a {@link Withheld} naming what then `cannot be denied` when it cannot be resolved. */
function realOrWithhold(path: string, consequence: string): string {
  const resolved = kernelRealPath(path);
  if (resolved === null) throw new Withheld(`cannot resolve the real path of ${path}, so ${consequence}`);
  return resolved;
}

/** The denies of a {@link ResolvedSandboxPolicy}: what fails closed when it cannot be resolved. */
interface ResolvedDenies {
  denyDirs: string[];
  denyPrefixes: string[];
  writeDenyDirs: string[];
  denyLinks: string[];
  writeDenyNames: DeniedName[];
  otherGroups?: NonNullable<ResolvedSandboxPolicy["otherGroups"]>;
  hiddenMemory?: NonNullable<ResolvedSandboxPolicy["hiddenMemory"]>;
}

/**
 * Every deny of `policy` resolved, in a fixed order, the first that cannot be
 * throwing {@link Withheld}: an unresolvable deny withholds the shell.
 */
function resolvedDenies(policy: GroupPathPolicy): ResolvedDenies {
  const denyDirs = policy.denyDirs.map((dir) => realOrWithhold(dir, "its subpath cannot be denied"));
  // A prefix is resolved through its directory: the kernel matches the real
  // path, and the last component is a name prefix, not a directory.
  const denyPrefixes = policy.denyPrefixes.map((prefix) => join(realOrWithhold(dirname(prefix), `${basename(prefix)}* cannot be denied`), basename(prefix)));
  const writeDenyDirs = policy.writeDenyDirs.map((dir) => realOrWithhold(dir, "writes under it cannot be denied"));
  // Each part's link targets join the read and write denies, in the order the parts are resolved.
  const og = policy.otherGroupMemory;
  const otherGroups = og ? resolvedOtherGroups(og) : undefined;
  if (otherGroups) denyDirs.push(...otherGroups.linkTargets);
  const hm = policy.hiddenMemory;
  const hiddenMemory = hm ? resolvedHiddenMemory(hm) : undefined;
  if (hiddenMemory) denyDirs.push(...hiddenMemory.linkTargets);
  // `kernelRealPath` gave where each of them ends; the links on the way are held too.
  const denyLinks = [...new Set([...policy.denyDirs, ...policy.writeDenyDirs, ...policy.denyPrefixes.map((p) => dirname(p)), ...(og ? [og.groupsDir] : []), ...(hm ? [hm.memoryDir] : [])]
    .flatMap((dir) => placesOnTheWay(dir).slice(0, -1)).concat(policy.writeDenyLinks ?? []))];
  const writeDenyNames = resolvedNames(policy);
  return {
    denyDirs, denyPrefixes, writeDenyDirs, denyLinks, writeDenyNames,
    ...(otherGroups ? { otherGroups: otherGroups.deny } : {}),
    ...(hiddenMemory ? { hiddenMemory: hiddenMemory.deny } : {}),
  };
}

/**
 * {@link GroupPathPolicy.writeDenyFiles}, each by the deepest folder on its way
 * that is there. Those the shell could not write anyway are left out: neither
 * in a folder it may write nor on the way to one (`@/components/x` in the code
 * of a cloned repository names a folder at the root of the disk).
 */
function resolvedNames(policy: GroupPathPolicy): DeniedName[] {
  const places = new FolderPlaces();
  // `/private/tmp` as well where the shell may make tool files in it.
  const writable = [...policy.writeDirs.flatMap((dir) => kernelRealPath(dir) ?? []), ...(policy.tempDir ? ["/private/tmp"] : [])];
  const byFolder = new Map<string, DeniedName | null>();
  const folderOf = (folder: string, name: string): DeniedName | null => {
    let at = byFolder.get(folder);
    if (at === undefined) {
      const real = places.of(folder) ? folder : realOrWithhold(folder, `writes of ${name} cannot be denied`);
      const place = places.of(real) ?? { real, missing: "" };
      at = writable.some((dir) => isInside(real, dir) || isInside(dir, real)) ? { dir: place.real, below: place.missing } : null;
      byFolder.set(folder, at);
    }
    return at;
  };
  return (policy.writeDenyFiles ?? []).flatMap((file) => {
    const name = basename(file);
    const at = folderOf(dirname(file), name);
    return at === null ? [] : [{ dir: at.dir, below: at.below === "" ? name : `${at.below}/${name}` }];
  });
}

/** A part of the policy as the kernel sees it, and the real targets of the links in it, to be denied as well. */
interface ResolvedPart<T> {
  deny: T;
  linkTargets: string[];
}

/**
 * Other groups' memory: groups/ is resolved like every deny; the own folder is
 * joined by its spelled name: resolved, a link `groups/<own> -> groups/<other>`
 * would carve the other out of the deny.
 */
function resolvedOtherGroups(og: OtherGroupMemoryDeny): ResolvedPart<NonNullable<ResolvedSandboxPolicy["otherGroups"]>> {
  if (og.unresolvable) throw new Withheld(og.unresolvable);
  const groupsDir = realOrWithhold(og.groupsDir, "other groups' memory cannot be denied");
  const deny = { groupsDir, ...(og.ownDir !== undefined ? { ownDir: join(groupsDir, basename(og.ownDir)) } : {}) };
  return { deny, linkTargets: og.linkTargets.map((target) => realOrWithhold(target, "its subpath cannot be denied")) };
}

/**
 * The memory a group may not see. Kept folders are joined to the resolved
 * memory/ by spelling, as the own group folder is: a kept name linking to a
 * hidden folder stays denied.
 */
function resolvedHiddenMemory(hm: HiddenMemoryDeny): ResolvedPart<NonNullable<ResolvedSandboxPolicy["hiddenMemory"]>> {
  if (hm.unresolvable) throw new Withheld(hm.unresolvable);
  const memoryDir = realOrWithhold(hm.memoryDir, "the memory this group may not see cannot be denied");
  const keepDirs = hm.keepDirs === "all" ? "all" as const : hm.keepDirs.map((dir) => join(memoryDir, relative(hm.memoryDir, dir)));
  if (keepDirs !== "all" && keepDirs.some((dir) => !dir.startsWith(`${memoryDir}/`))) throw new Withheld("a memory folder this group may see is not inside memory/");
  const partLinks = (hm.partLinks ?? []).map((part) => {
    const resolved = realOrWithhold(part.target, "its subpath cannot be denied");
    return { target: resolved, keep: part.keep.map((dir) => join(resolved, relative(part.target, dir))) };
  });
  const deny = { memoryDir, keepDirs, keepCore: hm.keepCore, ...(partLinks.length > 0 ? { partLinks } : {}) };
  return { deny, linkTargets: hm.linkTargets.map((target) => realOrWithhold(target, "its subpath cannot be denied")) };
}

/**
 * `command` rewritten to run sandboxed under `policy`, or `null` to withhold
 * the shell; recomputed every call. Denies fail closed (an unresolvable one
 * withholds), allows fail quiet (left out). No "already wrapped?" shortcut:
 * the model can type its own permissive `sandbox-exec` prefix; ours always
 * goes outside, and a nested `sandbox_apply` fails.
 */
export function sandboxedBashCommand(
  command: string,
  policy: GroupPathPolicy,
  scan?: { settingsFiles: readonly string[]; pluginDirs: readonly string[] },
): string | null {
  if (!existsSync(SANDBOX_EXEC_PATH)) return warnOnce("sandbox-exec is not present on this host");
  if (!existsSync(SANDBOX_SHELL_PATH)) return warnOnce(`${SANDBOX_SHELL_PATH} is not present on this host`);

  // The answer is "no shell", not "a different shell".
  if (policy.unresolvable) return warnOnce(policy.unresolvable);
  const foreign = scan ? foreignPreToolUseHookSource(scan) : null;
  if (foreign) {
    return warnOnce(`a foreign PreToolUse hook could rewrite the sandbox away: ${foreign}`);
  }

  let denies: ResolvedDenies;
  try {
    denies = resolvedDenies(policy);
  } catch (err) {
    // A withheld command never reaches wrapWithSandbox; any other error propagates.
    if (err instanceof Withheld) return warnOnce(err.reason);
    throw err;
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
      denyDirs: denies.denyDirs,
      denyPrefixes: denies.denyPrefixes,
      writeDenyDirs: denies.writeDenyDirs,
      ...(policy.localhost ? { localhost: policy.localhost } : {}),
      ...(policy.tempDir ? { toolTempFiles: true } : {}),
      denyLinks: denies.denyLinks,
      writeDenyNames: denies.writeDenyNames,
      ...(policy.writeDenyFolder ? { writeDenyFolder: policy.writeDenyFolder } : {}),
      ...(policy.writeDenyAnywhere ? { writeDenyAnywhere: policy.writeDenyAnywhere } : {}),
      ...(denies.otherGroups ? { otherGroups: denies.otherGroups } : {}),
      ...(denies.hiddenMemory ? { hiddenMemory: denies.hiddenMemory } : {}),
      ...(policy.otherTemps ? { otherTemps: policy.otherTemps } : {}),
    }), policy.tempDir);
  } catch (err) {
    if (err instanceof Withheld) return warnOnce(err.reason);
    return warnOnce(`could not build the sandboxed command: ${errorMessage(err)}`);
  }
}
