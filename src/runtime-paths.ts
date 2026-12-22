import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

export interface RuntimePaths {
  homeDir: string;
  tomoHome: string;
  configPath: string;
  configBackupPath: string;
  restartReasonFile: string;
  pidFile: string;
  watchSocketPath: string;
  workspaceDir: string;
  sessionsDir: string;
  /** Tomo's SQLite database (src/db). Always under `<tomoHome>/data`, even when
   *  SESSIONS_DIR moves the transcripts: one file, so stores can share a transaction. */
  dbPath: string;
  logsDir: string;
  sdkSessionsDir: string;
  /** `TOMO_WORKSPACE` / `SESSIONS_DIR` set but blank, so ignored; config/validate.ts names them in the startup notice. */
  ignoredEnvOverrides: readonly string[];
}

export interface RuntimePathOptions {
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  tomoHome?: string;
  workspaceDir?: string;
  sessionsDir?: string;
  logsDir?: string;
}

const SDK_PROJECT_NAME_MAX = 200;

/**
 * The folder name the SDK gives a workspace: every UTF-16 unit outside
 * [a-zA-Z0-9] becomes "-", and a name over 200 is cut there with a hash of the
 * whole path. The SDK exports no helper for it;
 * tests/sdk-project-dir-agreement.test.ts pins this copy to its reader.
 */
function sdkProjectName(path: string): string {
  const name = path.replace(/[^a-zA-Z0-9]/g, "-");
  if (name.length <= SDK_PROJECT_NAME_MAX) return name;
  let hash = 0;
  for (let i = 0; i < path.length; i++) hash = ((hash << 5) - hash + path.charCodeAt(i)) | 0;
  return `${name.slice(0, SDK_PROJECT_NAME_MAX)}-${Math.abs(hash).toString(36)}`;
}

/**
 * The path the SDK names a workspace by: the agent process's own cwd, so links
 * resolved and letters in the case on disk, in NFC on macOS. What does not
 * exist yet is kept as written.
 */
function sdkCwd(path: string): string {
  const real = realPathSoFar(path);
  return process.platform === "darwin" ? real.normalize("NFC") : real;
}

function realPathSoFar(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    const parent = dirname(path);
    return parent === path ? path : join(realPathSoFar(parent), basename(path));
  }
}

/** The SDK's encoded-workspace session dir under ~/.claude/projects, in one place so every feature reads the same JSONL files. */
export function sdkSessionsDirForWorkspace(workspaceDir: string, homeDir = homedir()): string {
  return join(homeDir, ".claude", "projects", sdkProjectName(sdkCwd(resolve(workspaceDir))));
}

/** Blank is not an override: `resolve("")` is the cwd. */
function envOverride(env: NodeJS.ProcessEnv, name: string, ignored: string[]): string | undefined {
  const value = env[name];
  if (value === undefined) return undefined;
  if (value.trim() === "") {
    ignored.push(name);
    return undefined;
  }
  return value;
}

export function createRuntimePaths(options: RuntimePathOptions = {}): RuntimePaths {
  const env = options.env ?? process.env;
  const ignoredEnvOverrides: string[] = [];
  const homeDir = resolve(options.homeDir ?? homedir());
  const tomoHome = resolve(options.tomoHome ?? join(homeDir, ".tomo"));
  const workspaceDir = resolve(
    options.workspaceDir ?? envOverride(env, "TOMO_WORKSPACE", ignoredEnvOverrides) ?? join(tomoHome, "workspace"),
  );
  const sessionsDir = resolve(
    options.sessionsDir ?? envOverride(env, "SESSIONS_DIR", ignoredEnvOverrides) ?? join(tomoHome, "data", "sessions"),
  );
  const logsDir = resolve(options.logsDir ?? join(tomoHome, "logs"));

  return {
    homeDir,
    tomoHome,
    configPath: join(tomoHome, "config.json"),
    configBackupPath: join(tomoHome, "config.json.bak"),
    restartReasonFile: join(tomoHome, "data", ".restart-reason"),
    pidFile: join(tomoHome, "tomo.pid"),
    watchSocketPath: join(tomoHome, "watch.sock"),
    workspaceDir,
    sessionsDir,
    dbPath: join(tomoHome, "data", "tomo.db"),
    logsDir,
    sdkSessionsDir: sdkSessionsDirForWorkspace(workspaceDir, homeDir),
    ignoredEnvOverrides,
  };
}

export const defaultRuntimePaths = createRuntimePaths();
