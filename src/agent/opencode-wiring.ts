/**
 * OpenCode host lifecycle and per-session requests (selection and hand-off:
 * session-runtime.ts). Only warm() loads OpenCode, at start with the switch
 * on; a later install needs a restart.
 *
 * A session there gets: the same prompt text (shared variant on a `dm:`
 * session for a turn not its own, see BARRED TURNS), Tomo's tools for its key,
 * OpenCode's shell, file, search and web tools, the same gates
 * (`sessionToolGates`), a shell env holding nothing the Claude shell does not,
 * and Tomo's context management on its own record. Not: skills, plugins,
 * subagents, external MCP, connectors, steering, rollup nudges. A task gets its
 * Claude counterpart's prompt, tools and gates; effort is not passed on.
 */
import { join } from "node:path";
import { config } from "../config.js";
import { isSpaceSessionKey, taskIdFromSessionKey } from "../sessions/keys.js";
import { SPACE_MEMORY_TOOL_NAMES } from "../mcp/memory-tools.js";
import { ownerT, type OwnerText } from "../i18n/index.js";
import { log } from "../logger.js";
import { errorMessage } from "../error-text.js";
import { opencodeLoadStarts } from "../child-env.js";
import { isDmSessionKey } from "../sessions/keys.js";
import { opencodeDataDir, opencodeRuntimeStatus, opencodeStateDir, type OpencodeRuntimeStatus } from "../runtime/opencode/install.js";
import { withOpencodeLcmTools } from "../mcp/opencode-lcm-tools.js";
import type { BrokenRecord, OpencodeContext, OpencodeContexts, OpencodeRuntime, OpencodeSessionRuntime } from "../runtime/opencode/index.js";
import type { ModelRef } from "../runtime/model-ref.js";
import type { RuntimeTool } from "../runtime/types.js";
import { SYSTEM_PROMPT_DYNAMIC_BOUNDARY } from "../workspace/system-prompt-blocks.js";
import { prepareReplyBlock } from "./block-render.js";
import type { OpencodeSessionHooks, OpencodeSessionRequest } from "./live-session-manager-deps.js";
import { sessionHookArgs, type SessionContext } from "./sdk-options.js";
import { sessionShellEnv } from "./session-env.js";
import { withoutCredentialEnv } from "./cli-credential-env.js";
import { buildSessionPrompt, type SessionPrompt } from "./session-prompt.js";
import { beforeShelfCalls } from "./shelf-origins.js";
import { sessionToolGates } from "./tool-gates.js";
import { resolveGroupPolicy } from "../permissions/group-policy.js";

/** Tomo's records of how it manages each OpenCode conversation's context (runtime/opencode/context-store.ts). Created on the first write. */
function opencodeContextDir(tomoHome: string): string {
  return join(opencodeDataDir(tomoHome), "context");
}

/**
 * OpenCode's own tools the owner's session may use: every one the adapter
 * can present to the gates (runtime/opencode/tool-call.ts). Not on the list,
 * so neither offered nor callable: `subagent`, `skill`, Code Mode's `execute`,
 * `question`, `todowrite`, `cd`.
 */
export const OWNER_BUILTIN_TOOLS = ["shell", "read", "write", "edit", "patch", "glob", "grep", "webfetch", "websearch"] as const;

/** What the owner is shown when a turn could not run because the runtime is not there. */
function opencodeUnavailableMessage(status: Exclude<OpencodeRuntimeStatus, { state: "installed" }>): string {
  const what = status.state === "missing"
    ? "the OpenCode runtime is not installed"
    : status.state === "outdated"
      ? `the installed OpenCode runtime is version ${status.version}, and this Tomo needs ${status.pinned}`
      : `the OpenCode runtime's install is not usable (${status.detail})`;
  return `This conversation is set to a model that runs on OpenCode, and ${what}. Nothing was run. Run \`tomo runtime install opencode\`, restart Tomo (\`tomo restart\`) and try again, or switch back with /model <a Claude model>.`;
}

/** What the owner is shown when the runtime is installed but this daemon did not load it when it started. */
function opencodeNotLoadedMessage(failure: string | undefined): string {
  const why = failure === undefined ? "it was installed, or switched on, after that" : `it did not load: ${failure}`;
  return `This conversation is set to a model that runs on OpenCode, and the OpenCode runtime was not loaded when Tomo started (${why}). Nothing was run. Restart Tomo (\`tomo restart\`) and try again, or switch back with /model <a Claude model>.`;
}

/**
 * The environment of an OpenCode session's shell commands: the session's
 * neutral environment (`sessionShellEnv`) with the credential names treated
 * as `buildSdkEnv` treats them for the Claude child, whose Bash tool inherits
 * them (cli-credential-env.ts, and the API key `auth` resolves). So every
 * variable here has the value the owner's Claude shell has for it; the Claude
 * CLI's own switches (`CLAUDE_CODE_*`, the cache TTL flag) are left out, they
 * configure a process this session does not run.
 */
export function opencodeShellEnv(sessionKey: string): NodeJS.ProcessEnv {
  const env = withoutCredentialEnv(sessionShellEnv(sessionKey), "any");
  if (config.auth.method === "api-key" && config.auth.apiKey) env.ANTHROPIC_API_KEY = config.auth.apiKey;
  return env;
}

/** How the messages above end: the way back to Claude for the owner's own conversation. */
const SWITCH_BACK = ", or switch back with /model <a Claude model>.";

/**
 * `err` as the turn of `key` reports it. For a sub-session `/model` is the
 * wrong way back (it switches the owner's conversation): a task that has not
 * finished a turn yet can be moved to Claude with `/s <id> model …`; one
 * that has cannot continue on Claude at all (its conversation is on
 * OpenCode, and it is never started over without it), so the message says
 * that instead. Every other key gets `err` as it is.
 */
export function opencodeErrorFor(key: string, err: unknown, task: { turnCompleted: boolean }): unknown {
  const id = taskIdFromSessionKey(key);
  if (id === undefined || !(err instanceof Error) || !err.message.includes(SWITCH_BACK)) return err;
  const instead = task.turnCompleted
    ? `. This task's conversation is on OpenCode and cannot continue on Claude: it picks up where it was once the runtime runs, or start a new task.`
    : `, or move the task to Claude with /s ${id} model <a Claude model>.`;
  return new Error(err.message.replaceAll(SWITCH_BACK, instead), { cause: err });
}

export interface OpencodeRequestParts {
  /** Tomo's own tools for the key (`buildTomoInternalTools`). */
  tools: readonly RuntimeTool[];
  /**
   * `memory/private/` is closed to the turn in flight
   * (`SessionAccess.isPrivateMemoryBarred`). Such a turn gets no tool at all, unless
   * the session was built for it (see BARRED TURNS in `buildOpencodeRequest`).
   */
  barred: () => boolean;
  /** For a sub-session: its prompt and scope, as its Claude session is given them (`SessionContext.subsession`). */
  subsession?: SessionContext["subsession"];
  /** For a space: its prompt (`SessionContext.space`). */
  space?: SessionContext["space"];
  /** The context of the conversation the key has open (`OpencodeHostService.contextFor`): the lcm tools act on it. */
  context?: () => OpencodeContext | undefined;
}

/**
 * A system prompt's blocks as an OpenCode session takes them: for `modelId`,
 * without the cache marker (OpenCode has none) and without empty blocks.
 */
function opencodeBlocks(prompt: SessionPrompt, modelId: string): string[] {
  return prompt.blocksFor(modelId).filter((block) => block !== "" && block !== SYSTEM_PROMPT_DYNAMIC_BOUNDARY);
}

/**
 * What the Claude path hands `sdkOptions` for this key, less what only its
 * CLI reads. `undeliveredReply`, `movedToBackground` and `onCompacted` are left out: they install
 * hooks of other events, which are not gates.
 */
function opencodeSessionContext(key: string, hooks: OpencodeSessionHooks, parts: OpencodeRequestParts): SessionContext {
  return {
    sessionKey: key,
    onPromptContext: hooks.onPromptContext,
    isOwnAudienceTurn: hooks.isOwnAudienceTurn,
    ...(hooks.fullAccess ? { fullAccess: hooks.fullAccess } : {}),
    scopedCallerKey: hooks.scopedCallerKey,
    ...(hooks.groupAccess ? { groupAccess: hooks.groupAccess } : {}),
    ...(hooks.noteSandboxedCall ? { noteSandboxedCall: hooks.noteSandboxedCall } : {}),
    backgroundLaunchDenial: hooks.backgroundLaunchDenial,
    spawnDenial: hooks.spawnDenial,
    ...(hooks.resumeGate ? { resumeGate: hooks.resumeGate } : {}),
    ...(parts.subsession ? { subsession: parts.subsession } : {}),
    ...(parts.space ? { space: parts.space } : {}),
    // A group's Group Chat Context block (title, participants, memory folder, listen mode).
    ...(hooks.group ? { group: hooks.group } : {}),
  };
}

/**
 * Tomo's tools for the session. A space's are its memory tools
 * (buildTomoInternalTools), by name too: nothing else it is handed. With an
 * open conversation, the lcm tools act on it.
 */
function requestTools(key: string, space: boolean, parts: OpencodeRequestParts): readonly RuntimeTool[] {
  if (space) return parts.tools.filter((tool) => (SPACE_MEMORY_TOOL_NAMES as readonly string[]).includes(tool.name));
  return parts.context ? withOpencodeLcmTools(parts.tools, { sessionKey: key, context: parts.context }) : parts.tools;
}

/**
 * The request for one session of `key` on `model`; throws for a model it
 * cannot ask for.
 *
 * BARRED TURNS. A turn `parts.barred` names gets no tool, except on two
 * sessions whose gates are built for it (the Claude list, private-memory gate
 * last, a sandboxed shell): a group's session (every turn barred) and a `dm:`
 * session on a summoned turn, which gets the shared prompt for that turn (read
 * per model call, no reload) and gates that read the audience per call. Only
 * with `runtimes.opencode.groups` on. A group's turn also gets no instruction
 * files (`stripInstructions`) and no file tools outside the workspace project,
 * stricter than Claude.
 */
export function buildOpencodeRequest(key: string, model: ModelRef, hooks: OpencodeSessionHooks, parts: OpencodeRequestParts): OpencodeSessionRequest {
  const modelId = `${model.providerID}/${model.modelID}`;
  if (model.variant !== undefined) {
    throw new Error(`The model ${modelId}#${model.variant} names a variant, which a session on OpenCode cannot be given yet. Nothing was run. List and choose the model without "#${model.variant}".`);
  }
  const context = opencodeSessionContext(key, hooks, parts);
  const prompt = buildSessionPrompt(context);
  const blocks = opencodeBlocks(prompt, modelId);
  // The other variant of a dm: session, for a turn that is not its own
  // audience. Built without telling `onPromptContext`: the lines a memory
  // change is measured against are the full prompt's (the manager tells a
  // change only on the owner's own turn).
  const shared = isDmSessionKey(key) && !prompt.isGroup ? opencodeBlocks(buildSessionPrompt({ ...context, onPromptContext: undefined, sharedPrompt: true }), modelId) : undefined;
  const ownTurn = (): boolean => hooks.isOwnAudienceTurn();
  const fullAccessSession = prompt.isGroup && !parts.subsession && resolveGroupPolicy(key, config).own.ownerEquivalent;
  // Once per session, as the Claude hooks are built: a guard that keeps
  // state between calls keeps it. No plugin is mounted on this runtime.
  const gates = sessionToolGates(sessionHookArgs(context, { isGroup: prompt.isGroup, pluginDirs: () => [] }));
  // As `sdkOptions` gives a space: no built-in tool and no instruction file, keyed by the session key.
  const space = isSpaceSessionKey(key);
  return {
    prepare: {
      key,
      model: { providerID: model.providerID, id: model.modelID },
      // A dm: session's audience is read per model call, as its gates read it per tool call.
      systemPrompt: shared ? () => (ownTurn() ? blocks : shared) : () => blocks,
      builtinTools: space ? [] : OWNER_BUILTIN_TOOLS,
      tools: requestTools(key, space, parts),
      gates: () => gates,
      beforeCall: (calls) => beforeShelfCalls(key, calls),
      // See BARRED TURNS above.
      barred: prompt.isGroup || shared ? () => false : parts.barred,
      shellEnv: () => opencodeShellEnv(key),
      // With the broker off the redactor never becomes ready, and `true` would withhold every tool result.
      redactOutput: config.credentialBroker?.enabled === true,
      // The owner's Claude session, and the owner's task, read and write anywhere; the gates see
      // every path either way. A group's file tools stay in the workspace.
      // A `groupFullAccess` group's own session is the owner's equal (permissions/group-policy.ts).
      outsideWorkspace: !space && (!prompt.isGroup || fullAccessSession),
      stripInstructions: space || (prompt.isGroup && !fullAccessSession) ? () => true : shared ? () => !ownTurn() : () => false,
      title: config.agentName ?? "Tomo",
    },
    open: {
      timeoutMs: config.liveSessionTimeoutMs,
      showThinking: config.showThinking,
      prepareBlock: (block) => prepareReplyBlock(block, { showThinking: config.showThinking, sessionKey: key }),
    },
  };
}

export interface OpencodeHostDeps {
  /** Every tool a session on this runtime may have: registered once with the host, when it starts. */
  catalog: () => readonly RuntimeTool[];
  /** A conversation's context record could not be used and was set aside (runtime/opencode/context.ts): the owner is told. */
  onContextBroken?: (broken: BrokenRecord) => void;
  /** For tests: stands in for the real runtime's modules. */
  load?: () => Promise<Pick<typeof import("../runtime/opencode/index.js"), "OpencodeRuntime" | "opencodeHostStarter" | "loadOpencode" | "OpencodeContexts" | "OpencodeContextStore">>;
  /** For tests: stands in for `opencodeRuntimeStatus(config.tomoHome)`. */
  status?: () => OpencodeRuntimeStatus;
}

/** The one OpenCode runtime of a daemon: made on first use, shut down with it. */
export class OpencodeHostService {
  private starting: Promise<OpencodeRuntime> | undefined;
  private stopped = false;
  /** The load at daemon start, once asked for. */
  private loading: Promise<void> | undefined;
  private loaded = false;
  private loadFailure: string | undefined;
  private contextsMade: OpencodeContexts | undefined;

  constructor(private readonly deps: OpencodeHostDeps) {}

  /** The context of the conversation `key` has open on OpenCode, if one is (none before the runtime is made). */
  contextFor(key: string): OpencodeContext | undefined {
    return this.contextsMade?.forKey(key);
  }

  /**
   * Was OpenCode loaded when the daemon started? Until then (and for good
   * when it did not load) a session on it can only fail, so a new task is
   * not started on one of its models.
   */
  loadedAtStart(): boolean {
    return this.loaded && !this.stopped;
  }

  /**
   * The runtime; rejects with the owner's message when missing, mismatched, or
   * not loaded at start. Never loaded after `warm()` (its import changes
   * process-wide variables a concurrent child would inherit), so a later
   * install needs a restart. The host starts on the first `prepare()`.
   */
  runtime(): Promise<OpencodeSessionRuntime> {
    if (this.stopped) return Promise.reject(new Error("Session is closed"));
    if (this.starting) return this.starting;
    const starting = this.create();
    this.starting = starting;
    starting.catch(() => { if (this.starting === starting) this.starting = undefined; });
    return starting;
  }

  /**
   * At daemon start, before channels ingest, with the switch on: import
   * OpenCode, whose import points `XDG_*` and `TMPDIR` at Tomo's folders while
   * it runs; `opencodeLoadStarts` keeps every child env the daemon hands out
   * (child-env.ts) on the old values meanwhile. A failure is logged for the
   * first turn to report. Undefined while off.
   */
  warm(): Promise<void> | undefined {
    if (!config.runtimes.opencode.enabled) return undefined;
    return (this.loading ??= this.loadNow());
  }

  private async loadNow(): Promise<void> {
    const status = this.status();
    if (status.state !== "installed") {
      log.warn({ state: status.state, dir: status.dir }, "runtimes.opencode is on, but the OpenCode runtime is not installed; a turn on an OpenCode model will say so (tomo runtime install opencode)");
      return;
    }
    try {
      const { loadOpencode } = await this.load();
      // From here no child gets what the loader does to the environment (child-env.ts).
      const loadEnded = opencodeLoadStarts();
      try {
        await loadOpencode({ runtimeDir: status.dir, dataDir: opencodeDataDir(config.tomoHome) });
      } finally {
        loadEnded();
      }
      this.loaded = true;
      log.info({ version: status.version }, "OpenCode runtime loaded");
    } catch (err) {
      this.loadFailure = errorMessage(err);
      log.warn({ err }, "The OpenCode runtime did not load at start; a turn on an OpenCode model will report it");
    }
  }

  /** Close every OpenCode session and the host. Undefined, with nothing to wait for, when the runtime was never made. */
  shutdown(): Promise<void> | undefined {
    this.stopped = true;
    const starting = this.starting;
    if (!starting) return undefined;
    return starting.then((runtime) => runtime.shutdown(), () => undefined);
  }

  private status(): OpencodeRuntimeStatus {
    return (this.deps.status ?? (() => opencodeRuntimeStatus(config.tomoHome)))();
  }

  private load(): ReturnType<NonNullable<OpencodeHostDeps["load"]>> {
    return (this.deps.load ?? (() => import("../runtime/opencode/index.js")))();
  }

  private async create(): Promise<OpencodeRuntime> {
    await this.loading;
    const status = this.status();
    if (status.state !== "installed") throw new Error(opencodeUnavailableMessage(status));
    if (!this.loaded) throw new Error(opencodeNotLoadedMessage(this.loadFailure));
    const { OpencodeRuntime, opencodeHostStarter, OpencodeContexts, OpencodeContextStore } = await this.load();
    const dataDir = opencodeDataDir(config.tomoHome);
    // Every conversation's context; its folder is made on the first write only.
    const contexts = (this.contextsMade ??= new OpencodeContexts(new OpencodeContextStore(opencodeContextDir(config.tomoHome)), this.deps.onContextBroken));
    const startHost = opencodeHostStarter({ runtimeDir: status.dir, dataDir, stateDir: opencodeStateDir(config.tomoHome) });
    return new OpencodeRuntime({
      workspaceDir: config.workspaceDir,
      catalog: this.deps.catalog,
      contexts,
      startHost: async (plugin, workspaceDir) => {
        try {
          return await startHost(plugin, workspaceDir);
        } catch (err) {
          throw new Error(`The OpenCode runtime did not start (${errorMessage(err)}). Nothing was run. Check \`tomo doctor\`, or switch back with /model <a Claude model>.`, { cause: err });
        }
      },
    });
  }
}

/**
 * What the owner is told about a context record Tomo could not use: which
 * conversation (the owner's, which task, or which space, named by
 * `spaceName`), and what became of the file.
 */
export function opencodeContextNotice(broken: BrokenRecord, spaceName: (key: string) => string): OwnerText {
  const t = ownerT("notices");
  if (isSpaceSessionKey(broken.key)) {
    const space = spaceName(broken.key);
    if (broken.unreadable) return t("opencodeContext.unreadableSpace", { space, file: broken.path, reason: broken.reason });
    return broken.movedTo
      ? t("opencodeContext.setAsideSpace", { space, reason: broken.reason, moved: broken.movedTo })
      : t("opencodeContext.keptSpace", { space, file: broken.path, reason: broken.reason });
  }
  const task = taskIdFromSessionKey(broken.key);
  if (broken.unreadable) {
    return task !== undefined
      ? t("opencodeContext.unreadableTask", { task, file: broken.path, reason: broken.reason })
      : t("opencodeContext.unreadable", { file: broken.path, reason: broken.reason });
  }
  if (task !== undefined) {
    return broken.movedTo
      ? t("opencodeContext.setAsideTask", { task, reason: broken.reason, moved: broken.movedTo })
      : t("opencodeContext.keptTask", { task, file: broken.path, reason: broken.reason });
  }
  return broken.movedTo
    ? t("opencodeContext.setAside", { reason: broken.reason, moved: broken.movedTo })
    : t("opencodeContext.kept", { file: broken.path, reason: broken.reason });
}
