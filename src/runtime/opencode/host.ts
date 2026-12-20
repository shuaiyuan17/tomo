/**
 * The embedded OpenCode host, as Tomo uses it: a narrow interface written by
 * hand (the generated client is some 300 calls and still moving), and the
 * options a host is created with so that it reads and runs nothing but what
 * Tomo gives it.
 *
 * Every name here was read from `@opencode/sdk` 2.5.1's declarations and is
 * held by tests/opencode-plugin-contract.test.ts against the real package.
 */
import { mkdirSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import type { OpencodeModule } from "./load.js";

/** One event of the host's stream. Session events carry their session in `data.sessionID`. */
export interface RawEvent {
  type: string;
  data?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface PermissionRule {
  action: string;
  resource: string;
  effect: "allow" | "deny" | "ask";
}

/** A session as the host describes it: the slice Tomo reads before it resumes one. */
export interface SessionInfo {
  id: string;
  model?: { providerID: string; id: string };
  location?: { directory?: string };
}

/** The name of the error `sessions.get` rejects with for an id the database does not hold. */
export const SESSION_NOT_FOUND = "SessionNotFoundError";

/**
 * A file sent with a prompt. Tomo only ever sends bytes it already holds: a
 * `data:` URI with `source: inline`. Never a `uri` source or a `file:` URI:
 * the host reads those itself, with no permission check.
 */
export interface PromptFile {
  uri: `data:${string}`;
  source: { type: "inline" };
  name?: string;
}

/** A running command, subagent or generation the host tracks. A shell command's job id is its shell id. */
export interface HostJob {
  id: string;
  [key: string]: unknown;
}

/** The slice of the embedded host Tomo calls. */
export interface OpencodeHost {
  sessions: {
    create(input: {
      location: { directory: string };
      title?: string;
      agent?: string;
      model?: { providerID: string; id: string; variant?: string };
      permissions?: PermissionRule[];
    }): Promise<{ id: string }>;
    /**
     * Rejects when the database does not know the id, with an error named
     * `SESSION_NOT_FOUND`. It does not check the session's directory: whoever
     * resumes one compares `location.directory` with the workspace.
     */
    get(input: { sessionID: string }): Promise<SessionInfo>;
    /** Replaces the session's rule list (a resumed session keeps the list it was created with until this is called). */
    update(input: { sessionID: string; permissions: PermissionRule[] }): Promise<unknown>;
    switchModel(input: { sessionID: string; model: { providerID: string; id: string } }): Promise<unknown>;
    /** Resolves when the prompt is admitted, not when the turn ends. */
    prompt(input: { sessionID: string; text: string; files?: PromptFile[] }): Promise<unknown>;
    /** Ends the execution in flight, and with it the command a `shell` call is running. */
    interrupt(input: { sessionID: string }): Promise<unknown>;
    /**
     * The environment the session's shell commands start from, in place of
     * this process's own. Held in the host's memory only: it is gone after a
     * restart, and a session without one gets the whole `process.env`.
     */
    environment(input: { sessionID: string; variables: Record<string, string> }): Promise<unknown>;
    /**
     * The conversation's stored messages since OpenCode's last compaction
     * (with its own compaction off, all of them), oldest first: what each
     * model call is built from. Tomo reads their creation times.
     */
    context(input: { sessionID: string }): Promise<Array<{ id?: unknown; type?: unknown; time?: { created?: unknown } }>>;
    /**
     * One model call on the session's model outside its conversation: nothing
     * is stored. The plugin's `generate` hook sets its system prompt and tools
     * (plugin.ts); the conversation's own messages are not sent.
     */
    generate(input: { sessionID: string; prompt: string }): Promise<{ text: string; tokens?: unknown; cost?: unknown }>;
    /** Delete a conversation from the database. */
    remove(input: { sessionID: string }): Promise<unknown>;
  };
  events: { subscribe(input?: Record<string, unknown>, options?: { signal?: AbortSignal }): AsyncIterable<RawEvent> };
  model: { list(input: { location: { directory: string } }): Promise<{ data: Array<{ id: string; providerID: string }> }> };
  permission: {
    /** The questions waiting for an answer, of every session in the workspace. With Tomo's plugin in place there are none. */
    request: { list(input?: { location?: { directory: string } }): Promise<{ data: Array<{ id: string; sessionID: string; action?: string }> }> };
    /** `reject` without a message fails the tool call and ends the turn. */
    reply(input: { sessionID: string; requestID: string; decision: "reject" }): Promise<unknown>;
  };
  experimental: {
    session: {
      /** What the session's context holds now, against its model's window. */
      contextUsage(input: { sessionID: string }): Promise<{ window: { measured: number; limit: number } }>;
    };
    job: {
      list(input: { sessionID?: string; kind?: string; status?: string }): Promise<HostJob[]>;
      cancel(input: { id: string }): Promise<unknown>;
    };
  };
  close(): Promise<void>;
}

/** The dotted paths of `OpencodeHost`'s calls: what the contract test looks for on the real host, and the fake host implements. */
export const OPENCODE_HOST_CALLS = [
  "sessions.create", "sessions.get", "sessions.update", "sessions.switchModel", "sessions.prompt", "sessions.interrupt", "sessions.environment",
  "sessions.context", "sessions.generate", "sessions.remove",
  "events.subscribe", "model.list", "permission.request.list", "permission.reply", "experimental.session.contextUsage", "experimental.job.list", "experimental.job.cancel", "close",
] as const;

/** The one agent sessions run as. Its `system` is a placeholder: the plugin's context hook replaces the system prompt on every model call. */
export const OPENCODE_AGENT = "tomo";

/** Nothing is permitted unless a session's own list says so (the last matching rule wins). */
const DENY_ALL: PermissionRule = { action: "*", resource: "*", effect: "deny" };

/**
 * The rule list a session is created with: everything denied, then the named
 * actions put at `ask`. Never "allow all, deny a few": when only Code Mode's
 * `execute` is denied, the tools behind it become direct tools. And never
 * `allow` at all: an `ask` is offered to the model like an `allow`, but runs
 * only once something answers it, and the one thing that does is Tomo's
 * plugin, for a call its gate approved (plugin.ts, "No gate, no tool").
 * With the plugin not there, the call waits and does not run.
 */
export function sessionPermissions(grantableActions: readonly string[]): PermissionRule[] {
  return [DENY_ALL, ...grantableActions.map((action): PermissionRule => ({ action, resource: "*", effect: "ask" }))];
}

/**
 * The instruction file names OpenCode loads from the directories around a
 * file it has read. `AGENTS.md` alone because the host is created with
 * `instructions.claude: false`; with it on, `CLAUDE.md` is second. plugin.ts
 * puts each such file to the gates before the read.
 */
export const INSTRUCTION_FILES = ["AGENTS.md"] as const;

interface OpencodeHostLogEntry {
  level: string;
  message: unknown;
  [key: string]: unknown;
}

export interface CreateHostOptions {
  /** Tomo's folder for this host: the session database, OpenCode's config folder, its pty folder. */
  stateDir: string;
  /**
   * The one directory sessions run in. OpenCode sets plugins up per
   * directory, so a host that served any directory asked of it would have
   * places where Tomo's plugin was never looked at: every call that names a
   * directory is refused for another one.
   */
  workspaceDir: string;
  /**
   * Tomo's plugin (plugin.ts). The only one: no other is configured or
   * discovered. Its `setup` is handed to OpenCode, which calls it with its
   * plugin context; nothing here calls it, so its parameter is `never`.
   */
  plugin: { id: string; setup: (context: never) => unknown };
  /** OpenCode's own log lines, `warn` and above. */
  log: (entry: OpencodeHostLogEntry) => void;
  /** OpenCode's `providers` config block, for a provider that needs settings (a local model server's URL). */
  providers?: Record<string, unknown>;
  /** False starts from the model catalog bundled in the package, with no download. */
  fetchModels?: boolean;
}

/** The config the host runs on, as a JSON string: it is given as content, never read from a file. */
export function hostConfig(options: Pick<CreateHostOptions, "providers">): string {
  return JSON.stringify({
    default_agent: OPENCODE_AGENT,
    update: "disable",
    share: "disabled",
    snapshots: false,
    automations: false,
    // The workspace's services (Tomo's plugin among them) are not unloaded for being idle.
    experimental: { location_idle_timeout: false },
    permissions: [DENY_ALL],
    // Tomo manages the context itself (context.ts): OpenCode neither compacts
    // on its own nor on an overflow, and never summarizes with its own prompt.
    compaction: { auto: false },
    ...(options.providers ? { providers: options.providers } : {}),
    agents: { [OPENCODE_AGENT]: { mode: "primary", description: "Tomo", system: "You are Tomo." } },
  });
}

/**
 * The options for `OpenCode.create`. What each isolating one is for:
 * - `database.path`: sessions and sign-ins live in Tomo's state dir (the default is in memory);
 * - `config.directory`: OpenCode's config folder is an empty one of Tomo's; `project: false`
 *   and `claude: false` keep `opencode.json`, `.opencode/` and `.claude/` of the working
 *   directory and its parents out; `content` is the whole config;
 * - `instructions.claude: false`: no `~/.claude/CLAUDE.md`, and no `CLAUDE.md` among the
 *   instruction files loaded around a file that was read (`INSTRUCTION_FILES`);
 * - `fs.filewatcher: false`, `events.persist: false`, `pty.root`: no watcher on the
 *   workspace, no event log on disk, and the pty folder under the state dir.
 * The XDG folders are not options: load.ts sets them around the import.
 */
export function hostCreateOptions(options: CreateHostOptions): Record<string, unknown> {
  const { stateDir } = options;
  return {
    database: { path: join(stateDir, "sessions.db") },
    config: { directory: join(stateDir, "config"), project: false, claude: false, content: hostConfig(options) },
    instructions: { claude: false },
    fs: { filewatcher: false },
    pty: { root: join(stateDir, "pty") },
    events: { persist: false },
    ...(options.fetchModels === false ? { models: { fetch: false } } : {}),
    plugins: [options.plugin],
    log: { level: "warn", emit: (entry: OpencodeHostLogEntry) => { try { options.log(entry); } catch { /* a log line never breaks the host */ } } },
  };
}

/**
 * Create the host in `stateDir`. Throws when the module gives something that
 * lacks one of `OPENCODE_HOST_CALLS`. What comes back is those calls and no
 * others, with `options.workspaceDir` the only directory they accept.
 */
export async function createHost(mod: OpencodeModule, options: CreateHostOptions): Promise<OpencodeHost> {
  // 0700: the database beside the config folder holds the sign-in.
  for (const dir of [options.stateDir, join(options.stateDir, "config")]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const host = await mod.OpenCode.create(hostCreateOptions(options));
  const missing = missingHostCalls(host);
  if (missing.length > 0) {
    await (host as { close?: () => Promise<void> } | null)?.close?.().catch(() => {});
    throw new Error(`The OpenCode host lacks ${missing.join(", ")}: this is not the runtime Tomo was built for`);
  }
  return oneWorkspace(host as OpencodeHost, options.workspaceDir);
}

/** `host`'s calls of the narrow interface, refusing a directory that is not `workspaceDir`. */
export function oneWorkspace(host: OpencodeHost, workspaceDir: string): OpencodeHost {
  const key = (directory: string): string => {
    try { return realpathSync(directory); } catch { return resolve(directory); }
  };
  const workspace = key(workspaceDir);
  const here = <T extends { location?: { directory?: unknown } }>(input: T): T => {
    const directory = input?.location?.directory;
    if (typeof directory !== "string" || key(directory) !== workspace) {
      throw new Error(`The OpenCode host runs sessions in ${workspaceDir} only, not in ${String(directory)}`);
    }
    return input;
  };
  return {
    sessions: {
      create: async (input) => host.sessions.create(here(input)),
      get: (input) => host.sessions.get(input),
      update: (input) => host.sessions.update(input),
      switchModel: (input) => host.sessions.switchModel(input),
      prompt: (input) => host.sessions.prompt(input),
      interrupt: (input) => host.sessions.interrupt(input),
      environment: (input) => host.sessions.environment(input),
      context: (input) => host.sessions.context(input),
      generate: (input) => host.sessions.generate(input),
      remove: (input) => host.sessions.remove(input),
    },
    events: { subscribe: (input, options) => host.events.subscribe(input, options) },
    model: { list: async (input) => host.model.list(here(input)) },
    // Whatever is asked for, the answer is about the workspace: the default would be the daemon's own directory.
    permission: { request: { list: () => host.permission.request.list({ location: { directory: workspaceDir } }) }, reply: (input) => host.permission.reply(input) },
    experimental: { session: { contextUsage: (input) => host.experimental.session.contextUsage(input) }, job: { list: (input) => host.experimental.job.list(input), cancel: (input) => host.experimental.job.cancel(input) } },
    close: () => host.close(),
  };
}

/** Which of `paths` (dotted, as `OPENCODE_HOST_CALLS`) `host` does not have as a function. */
export function missingCalls(host: unknown, paths: readonly string[]): string[] {
  return paths.filter((path) => {
    const value = path.split(".").reduce<unknown>((at, key) => (at !== null && (typeof at === "object" || typeof at === "function") ? (at as Record<string, unknown>)[key] : undefined), host);
    return typeof value !== "function";
  });
}

/** Which of `OPENCODE_HOST_CALLS` `host` does not have as a function. */
export function missingHostCalls(host: unknown): string[] {
  return missingCalls(host, OPENCODE_HOST_CALLS);
}
