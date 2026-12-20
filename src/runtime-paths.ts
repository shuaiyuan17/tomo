import { homedir } from "node:os";
import { join, resolve } from "node:path";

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

/** The SDK's encoded-workspace session dir under ~/.claude/projects, in one place so every feature reads the same JSONL files. */
export function sdkSessionsDirForWorkspace(workspaceDir: string, homeDir = homedir()): string {
  const encodedWorkspace = resolve(workspaceDir).replace(/[/.]/g, "-");
  return join(homeDir, ".claude", "projects", encodedWorkspace);
}

/**
 * Set but blank is not an override (as `envVar()` in config/validate.ts, which
 * imports this module): `resolve("")` is the cwd, so `TOMO_WORKSPACE=` would
 * make the launch directory the workspace.
 */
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
