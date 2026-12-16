import { existsSync, readdirSync, statSync, type Dirent } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { kernelRealPath } from "../agent/bash-sandbox.js";
import { realResolve } from "../agent/permission-paths.js";
import { isEnoent } from "../fs-utils.js";
import { isRecord } from "../is-record.js";
import { SHELF_DIR } from "../shelf/files.js";
import type { PolicyPlaces } from "./policy-config.js";

/**
 * Keys and sign-ins in the home directory, closed to every group with a
 * `groupPolicies` entry also when the owner lists a directory above them.
 * `~/.claude` and `~/.codex` hold whole conversations too, the owner's
 * included. Files that are often links into a dotfiles folder are named
 * themselves: a deny follows the link it is given, not one inside it.
 */
const SIGN_INS: readonly string[] = [
  ".ssh", "Library/Keychains",
  ".config/gh", ".config/gh/hosts.yml", ".config/hub", ".config/git/credentials", ".git-credentials", ".netrc",
  ".claude", ".claude.json", ".codex",
  ".gnupg", ".password-store", ".config/op",
  ".aws", ".azure", ".config/gcloud", ".kube", ".docker/config.json", ".terraform.d/credentials.tfrc.json",
  ".npmrc", ".pypirc", ".gem/credentials", ".cargo/credentials", ".cargo/credentials.toml",
];

/** {@link SIGN_INS} as absolute paths, with where the environment moved gh's and git's. */
export function signInPaths(home: string = homedir(), env: NodeJS.ProcessEnv = process.env): string[] {
  const moved = [
    env.GH_CONFIG_DIR,
    ...(env.XDG_CONFIG_HOME ? [join(env.XDG_CONFIG_HOME, "gh"), join(env.XDG_CONFIG_HOME, "git", "credentials")] : []),
    env.CLAUDE_CONFIG_DIR, env.CODEX_HOME,
  ].filter((p): p is string => typeof p === "string" && isAbsolute(p));
  return [...SIGN_INS.map((name) => join(home, name)), ...moved];
}

/** Tomo's own package: what the daemon runs at its next start. */
export const INSTALL_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

export interface PolicyPlacesInput {
  tomoHome: string;
  workspaceDir: string;
  /** Tomo's state directories, wherever they are. */
  dataDirs: readonly string[];
  /** {@link configuredPrograms}. */
  runs?: readonly string[];
  /** Overridable for tests. */
  home?: string;
  installDir?: string;
}

/** This machine's {@link PolicyPlaces}, looked up now: a link may lead elsewhere the next time. */
export function policyPlaces(input: PolicyPlacesInput): PolicyPlaces {
  const real = (p: string) => kernelRealPath(p);
  const at = (p: string) => real(p) ?? p;
  const home = at(input.home ?? homedir());
  const ws = input.workspaceDir;
  return {
    home,
    tomoHome: at(input.tomoHome),
    workspaceDir: at(ws),
    closed: [
      join(ws, "memory", "private"), join(ws, "secrets"), join(ws, SHELF_DIR), ...input.dataDirs,
      ...signInPaths(input.home ?? homedir()),
    ].map(at),
    readOnly: [join(ws, "memory"), join(ws, "home"), join(ws, ".claude")].map(at),
    runsLater: [input.installDir ?? INSTALL_DIR, ...(input.runs ?? []), ...linkedRunPlaces(home)].map(at),
    real,
  };
}

/** {@link policyPlaces} for a configuration, loaded or about to be. */
export function placesFor(config: PlacesConfig): PolicyPlaces {
  return policyPlaces({
    tomoHome: config.tomoHome,
    workspaceDir: config.workspaceDir,
    dataDirs: [join(config.tomoHome, "data"), ...(config.sessionsDir ? [config.sessionsDir] : [])],
    runs: config.programPaths ?? [],
  });
}

export interface PlacesConfig { tomoHome: string; workspaceDir: string; sessionsDir?: string; programPaths?: readonly string[] }

/**
 * Where the links in an owner's home that stand for files run later really
 * lead: `~/.zshrc -> ~/dotfiles/zshrc` makes the dotfiles folder such a place.
 * Looked for where they are usually put: directly in the home directory, and in
 * `.config` (one folder deep), `LaunchAgents` and the two personal `bin`s. What
 * a start-up file itself pulls in cannot be seen from here.
 */
function linkedRunPlaces(home: string): string[] {
  const out: string[] = [];
  const links = (dir: string, only: (name: string) => boolean = () => true): string[] => {
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch (err) {
      // Not there: nothing in it. Not readable: no telling, so the whole home counts.
      if (!isEnoent(err) && (err as NodeJS.ErrnoException).code !== "ENOTDIR") out.push(home);
      return [];
    }
    const kept = entries.filter((e) => only(e.name));
    for (const e of kept) if (e.isSymbolicLink()) out.push(realResolve(join(dir, e.name), "/", true) ?? home);
    return kept.filter((e) => e.isDirectory()).map((e) => join(dir, e.name));
  };
  links(home, (name) => name.startsWith(".") || name === "bin" || name === "Library" || name === "Applications");
  for (const dir of links(join(home, ".config"))) links(dir);
  links(join(home, "Library"), (name) => name === "LaunchAgents");
  for (const dir of ["Library/LaunchAgents", "bin", ".local/bin"]) links(join(home, dir));
  return out;
}

/** The directory a program's other files are in: its package or repository, or the folder it lies in. */
function programDir(file: string, home: string): string {
  let dir = dirname(file);
  for (let at = dir, up = 0; up < 6 && at !== "/" && at !== home && !home.startsWith(`${at}/`); at = dirname(at), up++) {
    if (["package.json", "pyproject.toml", "setup.py", "go.mod", "Cargo.toml", ".git"].some((name) => existsSync(join(at, name)))) { dir = at; break; }
  }
  return dir;
}

const isDir = (p: string) => { try { return statSync(p).isDirectory(); } catch { return false; } };

/**
 * The places config.json has Tomo run something from: plugins, MCP servers,
 * agent CLIs, the continuity script, a channel's own program. Read off the raw
 * file, so the start, a reload and a grant judge the same thing. Every path in
 * those settings counts, inside a longer argument or an environment variable
 * too (`--import=/x`, `cd /x && …`, `PYTHONPATH`); a directory that is a whole
 * argument does not, being what a server is pointed at, not what it runs.
 */
export function configuredPrograms(file: Record<string, unknown>, env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string[] {
  const out = new Set<string>();
  const add = (text: string, whole: "program" | "argument") => {
    for (const [, found] of text.matchAll(/(?:^|[\s=:;,'"(])((?:~|\$HOME|\$\{HOME\})?\/[^\s=:;,'"()]+)/g)) {
      const path = found!.replace(/^(~|\$HOME|\$\{HOME\})/, home).replace(/(.)\/+$/, "$1");
      const dir = isDir(path);
      if (dir && whole === "argument" && found === text) continue;
      out.add(dir ? path : programDir(path, home));
    }
  };
  const each = (value: unknown, whole: "program" | "argument"): void => {
    if (typeof value === "string") add(value, whole);
    else if (Array.isArray(value)) for (const v of value) each(v, whole);
    else if (isRecord(value)) for (const [k, v] of Object.entries(value)) each(v, k === "args" ? "argument" : whole);
  };
  each(file.plugins, "program");
  each(file.mcpServers, "program");
  if (isRecord(file.mcp)) each(file.mcp.servers, "program");
  if (isRecord(file.acp)) each(file.acp.agents, "program");
  each(isRecord(file.continuityScript) ? file.continuityScript.path : file.continuityScript, "program");
  each(env.TOMO_CONTINUITY_SCRIPT, "program");
  each(env.IMSG_CLI_PATH, "program");
  if (isRecord(file.channels)) for (const c of Object.values(file.channels)) if (isRecord(c)) each(c.cliPath, "program");
  return [...out];
}
