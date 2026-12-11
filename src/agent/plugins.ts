import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { log } from "../logger.js";
import { isEnoent } from "../fs-utils.js";

/** Normalized plugin entry from ~/.tomo/config.json `plugins`.
 *
 *  Accepted config forms (see config.ts parsePlugins):
 *    "./my-plugin"                          — local path (has a path separator, or starts with ./ ~/ /)
 *    "swift-lsp@claude-plugins-official"    — CLI-installed plugin id (exact key in installed_plugins.json)
 *    "swift-lsp"                            — CLI-installed plugin bare name (must be unambiguous)
 *    { "path": "...", "skipMcpDiscovery": true }
 *    { "name": "...", "skipMcpDiscovery": true }
 */
export interface PluginSpec {
  ref: string;
  /** True when the ref is known to be a filesystem path ("path" object form).
   *  Undefined for string form — inferred from the ref shape. */
  isPath?: boolean;
  skipMcpDiscovery?: boolean;
}

/** Matches the SDK's SdkPluginConfig (type widened at the call site). */
export interface ResolvedPlugin {
  type: "local";
  path: string;
  skipMcpDiscovery?: boolean;
}

interface InstalledPluginEntry {
  scope?: string;
  installPath?: string;
  version?: string;
  installedAt?: string;
}

/** Shape of ~/.claude/plugins/installed_plugins.json (version 2). */
interface InstalledPluginsFile {
  version?: number;
  plugins?: Record<string, InstalledPluginEntry[]>;
}

function expandHome(p: string): string {
  if (p === "~") return homedir();
  if (p.startsWith("~/")) return join(homedir(), p.slice(2));
  return p;
}

/** A ref is a path when it can't be a plugin name: contains a separator or
 *  starts with an explicit path prefix. Bare names never contain "/" (plugin
 *  names are [a-zA-Z0-9_-]; marketplace ids likewise, joined by "@"). */
function looksLikePath(ref: string): boolean {
  return ref.includes("/") || ref.startsWith("~") || ref.startsWith(".");
}

/** statSync follows symlinks, so a symlink to a directory passes. */
function isDirectory(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/** Signals that a directory actually contains plugin components. Some
 *  marketplace plugins define everything (e.g. lspServers) in the marketplace
 *  entry itself, leaving an empty cache dir — passing those to the SDK loads
 *  nothing, which deserves a warning rather than silence. */
const COMPONENT_MARKERS = [
  ".claude-plugin/plugin.json",
  "skills",
  "agents",
  "commands",
  "hooks",
  ".mcp.json",
  "SKILL.md",
  "bin",
  ".lsp.json",
  "output-styles",
];

function hasComponents(dir: string): boolean {
  return COMPONENT_MARKERS.some((m) => existsSync(join(dir, m)));
}

/** The CLI's installed-plugin list. Only a missing file is an empty list; any other failure is returned as `error`. */
function readInstalledPlugins(claudePluginsDir: string): { plugins: Record<string, InstalledPluginEntry[]>; error?: string } {
  const file = join(claudePluginsDir, "installed_plugins.json");
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as InstalledPluginsFile;
    const plugins = parsed.plugins;
    return { plugins: typeof plugins === "object" && plugins !== null ? plugins : {} };
  } catch (err) {
    return isEnoent(err) ? { plugins: {} } : { plugins: {}, error: String(err) };
  }
}

function pickInstallPath(entries: unknown): string | undefined {
  // Tolerate shape drift in a file we don't own: entries may be missing, a
  // bare object, or contain nulls / non-string paths in future CLI versions.
  const list = (Array.isArray(entries) ? entries : [entries]).filter(
    (e): e is InstalledPluginEntry => typeof e === "object" && e !== null,
  );
  const valid = list.filter((e) => typeof e.installPath === "string" && e.installPath.length > 0);
  // Prefer user scope; fall back to any entry with a path. Multiple entries
  // exist when the same plugin is installed at several scopes.
  return (valid.find((e) => e.scope === "user") ?? valid[0])?.installPath;
}

/** What became of one configured plugin ref (`inspectPlugins`). Paths only, never file contents. */
export type PluginResolution =
  | { ref: string; status: "resolved"; plugin: ResolvedPlugin; /** The `name@marketplace` id it matched, for an installed plugin. */ key?: string; /** The directory holds none of the component markers: the SDK may load nothing from it. */ noComponents: boolean }
  /** A path ref whose target is not a directory. */
  | { ref: string; status: "not-a-directory"; path: string }
  /** A name not in installed_plugins.json (`installedError`: that file could not be read). */
  | { ref: string; status: "not-installed"; installedError?: string }
  /** A bare name more than one marketplace provides. */
  | { ref: string; status: "ambiguous"; matches: string[] }
  /** Listed as installed, but its install path is missing on disk. */
  | { ref: string; status: "install-missing"; key: string; path?: string }
  | { ref: string; status: "error"; error: string };

/** Resolve configured plugin refs into SDK plugin configs.
 *
 *  Called at session spawn (not config load): CLI-installed plugin paths are
 *  version-pinned (cache/<mkt>/<name>/<version>) and change on update, with
 *  old dirs deleted after ~7 days — resolving late keeps a long-running
 *  daemon pointing at live paths. Unresolvable entries are skipped with a
 *  warning; a bad plugin ref should never take sessions down. */
export function resolvePlugins(
  specs: readonly PluginSpec[],
  claudePluginsDir: string = join(homedir(), ".claude", "plugins"),
  /** Base for relative local paths. Defaults to ~/.tomo so "./x" means the
   *  same directory regardless of where the daemon was launched. */
  relativeBase: string = join(homedir(), ".tomo"),
): ResolvedPlugin[] {
  const resolved: ResolvedPlugin[] = [];
  for (const result of inspectPlugins(specs, claudePluginsDir, relativeBase, (file, error) => {
    log.warn({ file, err: error }, "Failed to read installed_plugins.json");
  })) {
    logResolution(result);
    if (result.status === "resolved") resolved.push(result.plugin);
  }
  return resolved;
}

/**
 * Where each configured plugin ref resolves to, or why it does not. Reads
 * the filesystem only (stat, installed_plugins.json); logs nothing, so
 * `tomo doctor` can show the same answer the session start acts on.
 * `onInstalledReadError` is told once when installed_plugins.json exists but
 * cannot be read.
 */
export function inspectPlugins(
  specs: readonly PluginSpec[],
  claudePluginsDir: string = join(homedir(), ".claude", "plugins"),
  relativeBase: string = join(homedir(), ".tomo"),
  onInstalledReadError?: (file: string, error: string) => void,
): PluginResolution[] {
  if (specs.length === 0) return [];
  let installed: ReturnType<typeof readInstalledPlugins> | null = null;
  const getInstalled = () => {
    if (installed) return installed;
    installed = readInstalledPlugins(claudePluginsDir);
    if (installed.error !== undefined) onInstalledReadError?.(join(claudePluginsDir, "installed_plugins.json"), installed.error);
    return installed;
  };

  return specs.map((spec): PluginResolution => {
    try {
      return resolveOne(spec, getInstalled, relativeBase);
    } catch (err) {
      // Defensive scope: one malformed entry (or unexpected CLI state-file
      // shape) must never take session spawn down with it.
      return { ref: spec.ref, status: "error", error: String(err) };
    }
  });
}

/** The session start's log line for one resolution (unchanged wording). */
function logResolution(result: PluginResolution): void {
  switch (result.status) {
    case "resolved":
      if (result.noComponents) {
        log.warn(
          { plugin: result.ref, path: result.plugin.path },
          "Plugin directory has no recognizable components (skills/agents/commands/hooks/.mcp.json). If it is defined entirely by its marketplace entry (e.g. lspServers-only plugins), the SDK cannot load it from this path.",
        );
      }
      return;
    case "not-a-directory":
      log.warn({ plugin: result.ref, path: result.path }, "Plugin path is not a directory; skipping");
      return;
    case "not-installed":
      log.warn(
        { plugin: result.ref },
        "Plugin not found in ~/.claude/plugins/installed_plugins.json — install it with `claude plugin install`, or use a local path; skipping",
      );
      return;
    case "ambiguous":
      log.warn(
        { plugin: result.ref, matches: result.matches },
        "Plugin name is ambiguous across marketplaces — use the full `name@marketplace` form; skipping",
      );
      return;
    case "install-missing":
      log.warn({ plugin: result.ref, key: result.key, path: result.path }, "Installed plugin path missing on disk; skipping");
      return;
    case "error":
      log.warn({ plugin: result.ref, err: result.error }, "Plugin resolution failed; skipping");
      return;
  }
}

function resolveOne(
  spec: PluginSpec,
  getInstalled: () => { plugins: Record<string, InstalledPluginEntry[]>; error?: string },
  relativeBase: string,
): PluginResolution {
  const isPath = spec.isPath ?? looksLikePath(spec.ref);
  let dir: string;
  let key: string | undefined;

  if (isPath) {
    const expanded = expandHome(spec.ref);
    dir = isAbsolute(expanded) ? expanded : resolve(relativeBase, expanded);
    if (!isDirectory(dir)) return { ref: spec.ref, status: "not-a-directory", path: dir };
  } else {
    const { plugins: installed, error } = getInstalled();
    let matches: string[] = [];
    if (spec.ref.includes("@")) {
      key = installed[spec.ref] ? spec.ref : undefined;
    } else {
      matches = bareNameMatches(installed, spec.ref);
      key = matches.length === 1 ? matches[0] : undefined;
    }
    if (!key) {
      if (matches.length > 1) return { ref: spec.ref, status: "ambiguous", matches };
      return { ref: spec.ref, status: "not-installed", ...(error !== undefined ? { installedError: error } : {}) };
    }
    const installPath = pickInstallPath(installed[key]);
    if (!installPath || !isDirectory(installPath)) {
      return { ref: spec.ref, status: "install-missing", key, ...(installPath ? { path: installPath } : {}) };
    }
    dir = installPath;
  }

  return {
    ref: spec.ref,
    status: "resolved",
    plugin: {
      type: "local",
      path: dir,
      ...(spec.skipMcpDiscovery ? { skipMcpDiscovery: true } : {}),
    },
    ...(key ? { key } : {}),
    noComponents: !hasComponents(dir),
  };
}

/** Installed ids (`name@marketplace`) a bare plugin name matches. Resolved only when exactly one does. */
function bareNameMatches(
  installed: Record<string, InstalledPluginEntry[]>,
  name: string,
): string[] {
  return Object.keys(installed).filter((k) => k === name || k.startsWith(`${name}@`));
}
