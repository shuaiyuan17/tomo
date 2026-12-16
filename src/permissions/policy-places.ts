import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { kernelRealPath } from "../agent/bash-sandbox.js";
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
  /** Files and directories the configuration has Tomo run: plugins, MCP servers. */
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
    runsLater: [input.installDir ?? INSTALL_DIR, ...(input.runs ?? [])].map(at),
    real,
  };
}

/** {@link policyPlaces} for a configuration, loaded or about to be. */
export function placesFor(config: {
  tomoHome: string; workspaceDir: string; sessionsDir?: string;
  plugins?: ReadonlyArray<{ ref?: string; path?: string }>; mcpServers?: Record<string, unknown>;
}): PolicyPlaces {
  return policyPlaces({
    tomoHome: config.tomoHome,
    workspaceDir: config.workspaceDir,
    dataDirs: [join(config.tomoHome, "data"), ...(config.sessionsDir ? [config.sessionsDir] : [])],
    runs: configuredPrograms(config),
  });
}

/** The absolute paths among what a configuration runs (plugin folders, an MCP server's command and arguments). */
export function configuredPrograms(config: {
  plugins?: ReadonlyArray<{ ref?: string; path?: string }>;
  mcpServers?: Record<string, unknown>;
}): string[] {
  const found: unknown[] = (config.plugins ?? []).flatMap((p) => [p.ref, p.path]);
  for (const entry of Object.values(config.mcpServers ?? {})) {
    const server = (entry as { server?: { command?: unknown; args?: unknown } }).server;
    found.push(server?.command, ...(Array.isArray(server?.args) ? server.args as unknown[] : []));
  }
  return found.filter((p): p is string => typeof p === "string" && /^(\/|~\/)/.test(p))
    .map((p) => (p.startsWith("~/") ? join(homedir(), p.slice(2)) : p));
}
