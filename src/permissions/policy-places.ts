import { existsSync, readdirSync, type Dirent } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { kernelRealPath } from "../agent/bash-sandbox.js";
import { placesOnTheWay } from "../agent/permission-paths.js";
import { isDirectory, isEnoent } from "../fs-utils.js";
import { isRecord } from "../is-record.js";
import { log } from "../logger.js";
import { SHELF_DIR } from "../shelf/files.js";
import { CLAUDE_FOLDER, CLI_LOADED_FILES, pathWithin, PROMPT_FILES, type PolicyPlaces } from "./policy-config.js";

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

/**
 * {@link SIGN_INS} as absolute paths, with where the environment moved gh's and
 * git's. `unresolvable`: one of them exists and cannot be listed, so a link in
 * it, which leads out of its deny, cannot be found.
 */
export function signInPaths(home: string = homedir(), env: NodeJS.ProcessEnv = process.env): { paths: string[]; unresolvable?: string } {
  const moved = [
    env.GH_CONFIG_DIR,
    ...(env.XDG_CONFIG_HOME ? [join(env.XDG_CONFIG_HOME, "gh"), join(env.XDG_CONFIG_HOME, "git", "credentials")] : []),
    env.CLAUDE_CONFIG_DIR, env.CODEX_HOME,
  ].filter((p): p is string => typeof p === "string" && isAbsolute(p));
  const all = [...SIGN_INS.map((name) => join(home, name)), ...moved];
  let unresolvable: string | undefined;
  // What lies directly in one of them and is a link (`~/.claude/projects`, kept
  // in a synced folder): a deny follows the link it is given, not one inside it.
  const linked = all.flatMap((dir) => {
    try {
      return readdirSync(dir, { withFileTypes: true }).filter((e) => e.isSymbolicLink()).map((e) => join(dir, e.name))
        .filter((p) => kernelRealPath(p) !== null);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") unresolvable ??= `${dir} cannot be listed`;
      return [];
    }
  });
  return { paths: [...all, ...linked], ...(unresolvable ? { unresolvable } : {}) };
}

/** Tomo's own package: what the daemon runs at its next start. */
const INSTALL_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

export interface PolicyPlacesInput {
  tomoHome: string;
  workspaceDir: string;
  /** Tomo's state directories, wherever they are. */
  dataDirs: readonly string[];
  /** {@link configuredPrograms}. */
  runs?: readonly string[];
  /** {@link programPathsAsWritten}. */
  runsAsWritten?: readonly string[];
  /** See {@link placesFor}. */
  deep?: boolean;
  /** How many entries to look at under each starting folder. */
  lookAt?: number;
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
  const above: string[] = [];
  for (let dir = dirname(ws); dir !== dirname(dir); dir = dirname(dir)) above.push(dir);
  const readOnly = [join(ws, "memory"), join(ws, "home"), join(ws, CLAUDE_FOLDER), join(ws, ".git"),
    ...[ws, ...above].flatMap((dir) => CLI_LOADED_FILES.map((name) => join(dir, name))), ...PROMPT_FILES.map((name) => join(ws, name))];
  const closed = [
    join(ws, "memory", "private"), join(ws, "secrets"), join(ws, SHELF_DIR), ...input.dataDirs,
    ...signInPaths(input.home ?? homedir()).paths,
  ];
  const spelledHome = input.home ?? homedir();
  // Who can write at a link that leads to one of these decides where it leads.
  const links = [...closed, ...readOnly].flatMap((p) => placesOnTheWay(p).slice(0, -1));
  return {
    home,
    tomoHome: at(input.tomoHome),
    workspaceDir: at(ws),
    closed: closed.map(at),
    readOnly: readOnly.map(at),
    asWritten: {
      home: spelledHome, tomoHome: input.tomoHome, workspaceDir: ws, closed: [...closed], readOnly: [...readOnly],
      runsLater: [input.installDir ?? INSTALL_DIR, ...(input.runsAsWritten ?? [])], real: (p) => p,
    },
    // Places as they lie, never resolved here: a link's own place is one of them.
    runsLater: [at(input.installDir ?? INSTALL_DIR), ...(input.runs ?? []), ...links, ...linkedRunPlaces(home, at(input.tomoHome), join(at(ws), ".claude"), input.deep === true, input.lookAt)],
    real,
  };
}

/**
 * {@link policyPlaces} for a configuration, loaded or about to be. `deep`: look
 * for links in the home directory's hidden folders some way down, for a check
 * that decides what is saved or used; too slow for every tool call. `file`: the
 * raw config.json, to tell what is wrong as written from what the disk makes so.
 */
export function placesFor(config: PlacesConfig, opts: { deep?: boolean; file?: Record<string, unknown> } = {}): PolicyPlaces {
  return policyPlaces({
    tomoHome: config.tomoHome,
    workspaceDir: config.workspaceDir,
    dataDirs: [join(config.tomoHome, "data"), ...(config.sessionsDir ? [config.sessionsDir] : [])],
    runs: config.programPaths ?? [],
    runsAsWritten: opts.file ? programPathsAsWritten(opts.file, undefined, undefined, config.workspaceDir) : [],
    deep: opts.deep === true,
  });
}

export interface PlacesConfig { tomoHome: string; workspaceDir: string; sessionsDir?: string; programPaths?: readonly string[] }

/** Hidden folders that are large and hold no start-up files of the owner's. */
const NOT_LOOKED_INTO = new Set([".Trash", ".cache", ".npm", ".nvm", ".cargo", ".rustup", ".gradle", ".m2", ".git", "node_modules", "Cache", "Caches"]);

/**
 * Where the links among an owner's files run later (start-up files, launch
 * agents) lead: with `~/.zshrc -> ~/dotfiles/zshrc` the dotfiles folder is such
 * a place. Looked for in the home directory itself, `~/.config`,
 * `LaunchAgents`, the two personal `bin`s and the workspace's `.claude`; `deep` goes four folders into
 * every hidden one. What a start-up file itself pulls in cannot be seen here.
 */
function linkedRunPlaces(home: string, tomoHome: string, claudeDir: string, deep: boolean, lookAt = 100_000): string[] {
  const out: string[] = [];
  // For each starting folder by itself: a very large one cannot use up the look at another.
  let budget = 0;
  const from = (dir: string, depth: number, only?: (name: string) => boolean): void => {
    budget = lookAt;
    walk(dir, depth, only);
  };
  const seen = new Set<string>();
  const walk = (dir: string, depth: number, only: (name: string) => boolean = () => true): void => {
    const real = kernelRealPath(dir);
    if (real === tomoHome) return;
    if (dir !== home) {
      // Through a link to `/` this would read the whole disk.
      if (real === null || pathWithin(home, real)) return;
      const visit = `${real}:${depth}`;
      if (seen.has(visit)) return;
      seen.add(visit);
    }
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch (err) {
      // Not readable: for the home directory itself there is no telling what it holds.
      if (dir === home && !isEnoent(err)) out.push(home);
      return;
    }
    for (const e of entries) {
      if (!only(e.name)) continue;
      if (budget-- <= 0) {
        if (budget === -1) log.warn({ home }, "Too many files in one of the home directory's hidden folders to look for every link to a start-up file; some folders a group may write could hold one");
        return;
      }
      const path = join(dir, e.name);
      const link = e.isSymbolicLink();
      // A link to the home directory or above it (`~/.wine/…/z:` to `/`) names no place of its own.
      if (link) out.push(...placesOnTheWay(path).filter((p) => !pathWithin(home, p)));
      // A linked folder's own links lead on just the same.
      if (depth > 0 && !NOT_LOOKED_INTO.has(e.name) && (e.isDirectory() || (link && isDirectory(path)))) walk(path, depth - 1);
    }
  };
  from(home, 0, (name) => name.startsWith(".") || ["bin", "go", "Library", "Applications"].includes(name));
  from(join(home, "Library"), 0, (name) => name === "LaunchAgents");
  for (const dir of ["Library/LaunchAgents", "bin", ".config", ".local/bin"]) from(join(home, dir), 1);
  // Skills, hooks and agents of Tomo's own sessions. The rest of Tomo's home is not looked into.
  from(claudeDir, deep ? 4 : 2);
  if (deep) {
    let hidden: string[] = [];
    try { hidden = readdirSync(home).filter((name) => name.startsWith(".") && !NOT_LOOKED_INTO.has(name)); } catch { /* said above */ }
    for (const name of hidden) if (isDirectory(join(home, name))) from(join(home, name), 3);
  }
  return out;
}

/** The directory a program's other files are in: its package or repository, or the folder it lies in. The file alone where that would be the home directory or the workspace. */
function programDir(file: string, home: string, workspaceDir: string | undefined): string {
  const above = (dir: string) => [home, workspaceDir].some((place) => place !== undefined && pathWithin(place, dir));
  for (let at = dirname(file), up = 0; up < 6 && !above(at); at = dirname(at), up++) {
    if (["package.json", "pyproject.toml", "setup.py", "go.mod", "Cargo.toml", ".git"].some((name) => existsSync(join(at, name)))) return at;
  }
  return above(dirname(file)) ? file : dirname(file);
}

/**
 * The places config.json has Tomo run something from: plugins, MCP servers,
 * agent CLIs, the continuity script, a channel's own program. Read off the raw
 * file, so the start, a reload and a grant judge the same thing. Every path in
 * those settings counts, also inside a longer argument or an environment
 * variable (`--import=/x`, `cd /x && …`, `PYTHONPATH`), and a directory too
 * (`uv --directory /x`): which of them is data cannot be told from here.
 */
export function configuredPrograms(file: Record<string, unknown>, env: NodeJS.ProcessEnv = process.env, home: string = homedir(), workspaceDir?: string): string[] {
  const out = new Set<string>();
  for (const full of programPathsAsWritten(file, env, home, workspaceDir)) {
    const way = placesOnTheWay(full);
    for (const place of way.slice(0, -1)) out.add(place);
    const end = way.at(-1)!;
    out.add(isDirectory(end) ? end : programDir(end, home, workspaceDir === undefined ? undefined : kernelRealPath(workspaceDir) ?? workspaceDir));
  }
  return [...out];
}

/** The paths {@link configuredPrograms} starts from, as config.json spells them. */
function programPathsAsWritten(file: Record<string, unknown>, env: NodeJS.ProcessEnv = process.env, home: string = homedir(), workspaceDir?: string): string[] {
  const out = new Set<string>();
  const add = (path: string) => {
    const full = path.replace(/^~(?=\/|$)/, home).replace(/(.)\/+$/, "$1");
    // HOME itself says nothing; nor does the workspace, which is every group's.
    if (pathWithin(home, full) || full === workspaceDir) return;
    out.add(full);
  };
  const each = (value: unknown): void => {
    if (Array.isArray(value)) for (const v of value) each(v);
    else if (isRecord(value)) for (const v of Object.values(value)) each(v);
    if (typeof value !== "string") return;
    const text = value.replace(/\$(?:\{(\w+)(?::-[^}]*)?\}|(\w+))/g, (as, a?: string, b?: string) => (a ?? b) === "HOME" ? home : env[(a ?? b)!] ?? as).trim();
    const there = (p: string) => existsSync(p.replace(/^~(?=\/|$)/, home));
    if (/^~?\//.test(text) && there(text)) { add(text); return; }
    // Each path in it: up to where a list or a quote ends. A name may hold
    // spaces, so the longest reading that exists, or else the one without.
    for (const m of text.matchAll(/(?:^-[A-Za-z]|^|[\s=:;,'"(|[<@`])(?=~?\/)/g)) {
      const from = text.slice(m.index + m[0].length);
      const words = from.split(/[=:;,'"()|[\]<>`]|&&/, 1)[0]!.trim().split(/(?=\s)/);
      let take = words.length;
      while (take > 1 && !there(words.slice(0, take).join(""))) take--;
      add(words.slice(0, take).join(""));
    }
  };
  each(file.plugins);
  each(file.mcpServers);
  if (isRecord(file.mcp)) each(file.mcp.servers);
  if (isRecord(file.acp)) each(file.acp.agents);
  each(isRecord(file.continuityScript) ? file.continuityScript.path : file.continuityScript);
  each(env.TOMO_CONTINUITY_SCRIPT);
  each(env.IMSG_CLI_PATH);
  if (isRecord(file.channels)) for (const c of Object.values(file.channels)) if (isRecord(c)) each(c.cliPath);
  return [...out];
}
