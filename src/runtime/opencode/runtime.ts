/**
 * The OpenCode runtime: how a `RuntimeSession` is opened on the embedded
 * OpenCode host. The second implementation of `AgentRuntime`
 * (runtime/session.ts), beside `ClaudeRuntime`.
 *
 * Two steps, as for Claude. `open()` must be synchronous (the manager
 * re-checks shutdown, holds and the key's generation right after it, with no
 * yield), and everything OpenCode needs first is asynchronous. So `prepare()`
 * runs in the manager's await zone: it starts the host on first use, waits
 * for the model to be listed and for Tomo's plugin to be set up, creates the
 * session or verifies the one to resume, binds it and registers its shell
 * environment. `open()` then only builds the session object over what was
 * prepared. A prepared session that is not opened after all is given back
 * with `discard()`.
 *
 * Bound before anything can run. A session's binding is in the plugin's
 * registry before `prepare()` returns, so before any prompt: the gate, the
 * prompt and the shell environment are in place for its first model call.
 * The binding bars every tool while no turn of Tomo's is in flight
 * (`OpencodeSession.turnInFlight`), which is also the case between
 * `prepare()` and `open()`.
 *
 * A host without the plugin has no gate. `prepare()` rejects until the plugin
 * is live in the workspace (OpenCode runs a plugin's setup when a location is
 * first used, not when the host is created), and rejects when the setup
 * failed. The session checks again before every prompt, and after it
 * (session.ts, "No plugin, no reply").
 *
 * One directory. Every session runs in `workspaceDir`: the host refuses to
 * create one anywhere else (host.ts, `oneWorkspace`), and a stored
 * conversation that belongs to another directory is not resumed: `prepare()`
 * answers as for one that is gone, so the caller starts a new conversation.
 *
 * Outside the workspace (`outsideWorkspace`). OpenCode's file tools (`read`,
 * `write`, `edit`, `patch`, `glob`, `grep`) ask its `external_directory`
 * action for a path outside the session's project. Like every action, the
 * session's rules never allow it: they deny it, or with `outsideWorkspace`
 * put it at `ask`, and Tomo's plugin answers that question only for the one
 * call its gate hook has just approved (plugin.ts, `bindingActions`). The
 * gates judged that call with the path as the model gave it, before the
 * question was asked. It is not a boundary for `shell`: in 2.5.1 a command
 * reads and writes outside the project with the action denied; what bounds a
 * command is Tomo's gates and its sandbox. The owner's session asks for
 * `outsideWorkspace`, as the owner's Claude session reads and writes
 * anywhere; a group's does not (stricter than its Claude session); the
 * default is off. "Outside" is OpenCode's notion, not Tomo's: its boundary is
 * the project (the git worktree around the directory, when there is one), so
 * with the action denied the file tools still reach the rest of a repository
 * the workspace sits in.
 *
 * Context. With `contexts` given, every session's model calls are sent
 * Tomo's view of its stored history (context.ts): summary blocks in place of
 * older stretches, pruned tool results. OpenCode's own compaction is off
 * (host.ts). A request the provider refuses as too long is recovered inside
 * the turn (session.ts, "Overflow"): a forced compaction, whose summaries are
 * written by the session's own model in a one-off call (`summarize`: a
 * conversation of its own with no tool and the summary prompt, deleted
 * after).
 *
 * What OpenCode reads from the daemon's environment. Provider keys and
 * `OPENCODE_*` variables in `process.env` are OpenCode's to read, so the host
 * may list models Tomo never configured. Which model a session runs on is
 * the caller's choice (the configured list), checked here only for being
 * listed by the host.
 */
import { realpathSync } from "node:fs";
import { log } from "../../logger.js";
import { isTaskSessionKey } from "../../sessions/keys.js";
import type { ReplyContext } from "../../agent/live-session.js";
import { SdkResultError } from "../../agent/sdk-result.js";
import type { UsageRecorder } from "../../usage/ledger.js";
import type { AgentRuntime, ShellCall } from "../session.js";
import type { NamedGate } from "../tool-gate.js";
import type { RuntimeTool } from "../types.js";
import type { StretchForSummary } from "../../lcm/force-compact.js";
import { FORCE_SUMMARY_SYSTEM_PROMPT, FORCE_SUMMARY_TIMEOUT_MS, forceSummaryPrompt } from "../../lcm/force-summary-prompt.js";
import type { OpencodeContext, OpencodeContexts } from "./context.js";
import { EventPump, type SessionEvents } from "./event-pump.js";
import { createHost, OPENCODE_AGENT, SESSION_NOT_FOUND, sessionPermissions, type OpencodeHost } from "./host.js";
import { loadOpencode } from "./load.js";
import { BindingRegistry, bindingPermissions, sessionShellVariables, tomoPlugin, type SessionBinding, type TomoPlugin } from "./plugin.js";
import { OpencodeSession, SESSION_CLOSED, type PrepareBlock } from "./session.js";
import { sleep } from "../../sleep.js";

/** A model on the OpenCode host, in OpenCode's own two parts (`openai` / `gpt-6.1-sol`). */
export interface OpencodeModel {
  providerID: string;
  id: string;
}

/** What `prepare()` needs to know about one session. Everything a function is read on each use, so it can answer per turn. */
export interface OpencodePrepareRequest {
  /** Tomo's session key. */
  key: string;
  /** OpenCode's id of the conversation to resume; undefined for a new one. */
  resumeId: string | undefined;
  model: OpencodeModel;
  /** The system prompt, as the texts of its parts. Read before every model call. */
  systemPrompt: () => readonly string[];
  /** OpenCode's own tools the session may use, by OpenCode's names (`shell`, `read`, `patch`, …). */
  builtinTools: readonly string[];
  /** Tomo's own tools for this session, with the handlers of its key. Each must be in the runtime's catalog by name. */
  tools: readonly RuntimeTool[];
  /** The session's tool gates, in order (`sessionToolGates`). An empty list refuses every call. */
  gates: () => readonly NamedGate[];
  /** This turn may use no tool at all. */
  barred: () => boolean;
  /** The complete environment of the session's shell commands. */
  shellEnv: () => Record<string, string | undefined>;
  /** Take known credential values out of tool results (the credential broker is on). */
  redactOutput: boolean;
  /** A call the gates approved may reach outside the workspace's project (see "Outside the workspace" in the header). */
  outsideWorkspace: boolean;
  /**
   * True drops every instruction file OpenCode loads after a `read` from the
   * model calls of the turn in flight, and skips the look at them before the
   * read (plugin.ts, "Instruction files"). Read before every model call and
   * every `read`. Absent: kept when the gates allow reading them.
   */
  stripInstructions?: () => boolean;
  /** The session's title in OpenCode's own list. */
  title?: string;
}

/** A session that exists on the host, bound and with its environment registered, waiting to be opened. */
export interface PreparedOpencodeSession {
  /** OpenCode's id of the conversation: what the registry stores to resume it. */
  readonly sessionID: string;
  /** False when `prepare()` created the conversation. */
  readonly resumed: boolean;
  /** Give the session back unopened: its binding is removed and it stops listening. The conversation stays on the host. No-op once opened. */
  discard(): void;
}

export interface OpencodeOpenRequest {
  prepared: PreparedOpencodeSession;
  /** The inactivity timeout of a turn (`config.liveSessionTimeoutMs`). */
  timeoutMs: number;
  showThinking: boolean;
  /** `prepareReplyBlock` of agent/block-render.ts with this session's settings. */
  prepareBlock: PrepareBlock;
  onToolResult?: (toolName: string, content: unknown, isError: boolean, turn?: ReplyContext, call?: ShellCall) => void;
  recordUsage?: UsageRecorder;
}

/** The OpenCode runtime as the manager holds it: `AgentRuntime` plus the asynchronous step before `open()`. */
export interface OpencodeSessionRuntime extends AgentRuntime<OpencodeOpenRequest> {
  /**
   * In the manager's await zone. Rejects with a message that includes
   * "No conversation found" when `resumeId` is not in OpenCode's database or
   * belongs to another directory than the workspace (the manager then clears
   * the link and retries once on a new conversation), and with another error
   * for anything else, link kept.
   */
  prepare(request: OpencodePrepareRequest): Promise<PreparedOpencodeSession>;
}

export interface OpencodeRuntimeOptions {
  /** The directory sessions run in: where relative paths resolve, and the cwd the guards use. */
  workspaceDir: string;
  /** Every tool some session may have (name, description, schema): registered once with the host. Read when the host starts. */
  catalog: () => readonly RuntimeTool[];
  /** Start the host with Tomo's plugin, for sessions in `workspaceDir` only. `opencodeHostStarter` for the real one. Called on the first `prepare()`; a failed start is tried again by the next. */
  startHost: (plugin: TomoPlugin, workspaceDir: string) => Promise<OpencodeHost>;
  /**
   * How long `prepare()` waits, on one clock, for the host to start and its
   * event stream to attach, the model to be listed and the plugin to be set
   * up. (The host's calls on the conversation itself are not on this clock.)
   * A host that is still coming up by then is left to: the next `prepare()`
   * waits for the same one. One whose event stream does not attach is closed,
   * and the next `prepare()` starts the host again.
   */
  readyTimeoutMs?: number;
  /** Tomo's context management (see "Context" in the header). Absent: OpenCode's messages are sent as it built them, and an overflow fails the turn. */
  contexts?: OpencodeContexts;
  /** How long one forced-compaction summary call may take. */
  summaryTimeoutMs?: number;
}

/** `startHost` for the real package: load the pinned runtime (load.ts) and create the host in `stateDir` (host.ts). */
export function opencodeHostStarter(options: {
  runtimeDir: string;
  dataDir: string;
  stateDir: string;
  providers?: Record<string, unknown>;
  fetchModels?: boolean;
}): (plugin: TomoPlugin, workspaceDir: string) => Promise<OpencodeHost> {
  return async (plugin, workspaceDir) => {
    const mod = await loadOpencode({ runtimeDir: options.runtimeDir, dataDir: options.dataDir });
    return createHost(mod, {
      stateDir: options.stateDir,
      workspaceDir,
      plugin,
      log: (entry) => log.warn({ opencode: entry.message, level: entry.level }, "OpenCode host"),
      ...(options.providers ? { providers: options.providers } : {}),
      ...(options.fetchModels === undefined ? {} : { fetchModels: options.fetchModels }),
    });
  };
}

const DEFAULT_READY_TIMEOUT_MS = 30_000;

/** `promise`, or a rejection with `message` once `deadline` (a `Date.now()` time) has passed. */
function byDeadline<T>(promise: Promise<T>, deadline: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), Math.max(0, deadline - Date.now()));
    promise.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (err: unknown) => { clearTimeout(timer); reject(err instanceof Error ? err : new Error(String(err))); },
    );
  });
}
const SUPERSEDED = "This OpenCode session was prepared again before it was opened";
const MODEL_POLL_MS = 125;
/** A host still not up after this many `readyTimeoutMs` is given up on: the next `prepare()` starts another. */
const HOST_START_PATIENCE = 10;
/** How long a failed start waits at most for its pump to stop and its host to close. */
const CLOSE_LIMIT_MS = 5_000;

/** A host being created, or created and not yet taken by a start, with the plugin it was given. */
interface Creating {
  since: number;
  bindings: BindingRegistry;
  plugin: TomoPlugin;
  host: Promise<OpencodeHost>;
}

interface Started {
  host: OpencodeHost;
  pump: EventPump;
  bindings: BindingRegistry;
  plugin: TomoPlugin;
}

/** What `prepare()` made, behind the handle the manager holds. */
interface PreparedState {
  request: OpencodePrepareRequest;
  started: Started;
  sessionID: string;
  unbind: () => void;
  /** The session's events, listened to from the end of `prepare()`. */
  events: SessionEvents | undefined;
  /** Its context, with `contexts`. */
  context: OpencodeContext | undefined;
  /** How often the context hook asked for the prompt since the session last armed the check. */
  consulted: number;
  session: OpencodeSession | undefined;
  /** Opened or discarded. */
  used: boolean;
}

export class OpencodeRuntime implements OpencodeSessionRuntime {
  readonly name = "opencode";

  private started: Promise<Started> | undefined;
  /** The host coming up: kept past a start that ran out of time, so that two hosts never come up on one state directory. */
  private creating: Creating | undefined;
  /** The pump of the host being started or running: what `shutdown()` stops, attached yet or not. */
  private attaching: EventPump | undefined;
  private stopped = false;
  private readonly prepared = new WeakMap<PreparedOpencodeSession, PreparedState>();
  private readonly live = new Set<OpencodeSession>();
  /** Closed sessions whose execution may still be running, by OpenCode's session id. */
  private readonly closing = new Map<string, Promise<void>>();
  /** What is prepared or open on each conversation, by OpenCode's session id. */
  private readonly byConversation = new Map<string, PreparedState>();
  /** The last closed session of a conversation, kept while its prompt call may still be out. */
  private readonly retired = new Map<string, OpencodeSession>();
  /** The last `prepare()` of each conversation being resumed, settled either way. */
  private readonly preparing = new Map<string, Promise<void>>();

  constructor(private readonly options: OpencodeRuntimeOptions) {}

  prepare(request: OpencodePrepareRequest): Promise<PreparedOpencodeSession> {
    const id = request.resumeId;
    if (id === undefined) return this.prepareOne(request);
    // One at a time per conversation: the rules and the environment a later one sets are not overwritten by an earlier one's calls still out.
    const run = (this.preparing.get(id) ?? Promise.resolve()).then(() => this.prepareOne(request));
    const tail = run.then(() => {}, () => {});
    this.preparing.set(id, tail);
    void tail.then(() => { if (this.preparing.get(id) === tail) this.preparing.delete(id); });
    return run;
  }

  private async prepareOne(request: OpencodePrepareRequest): Promise<PreparedOpencodeSession> {
    if (this.stopped) throw new Error(SESSION_CLOSED);
    // One clock for the whole wait, the host's start included. A start this
    // prepare begins is bounded by the same budget itself (and says which
    // step did not finish); one another prepare began is bounded here too.
    const deadline = Date.now() + this.readyTimeoutMs();
    const joining = this.started !== undefined;
    const starting = this.start();
    const started = await (joining ? byDeadline(starting, deadline, this.notStartedMessage()) : starting);
    const { host } = started;
    const { workspaceDir } = this.options;

    // Listing the models is also what makes OpenCode set its plugins up.
    await this.waitForModel(host, request.model, deadline);
    // No gate, no session.
    await started.plugin.whenLive(workspaceDir, Math.max(0, deadline - Date.now()));

    const catalog = new Set(started.bindings.catalog().map((tool) => tool.name));
    const unregistered = request.tools.filter((tool) => !catalog.has(tool.name)).map((tool) => tool.name);
    if (unregistered.length > 0) throw new Error(`These tools are not registered with the OpenCode host: ${unregistered.join(", ")}`);

    const state: PreparedState = { request, started, sessionID: "", unbind: () => {}, events: undefined, context: undefined, consulted: 0, session: undefined, used: false };
    const binding: SessionBinding = {
      workspaceDir,
      title: request.title ?? "Tomo",
      systemPrompt: () => {
        state.consulted += 1;
        return request.systemPrompt();
      },
      builtinTools: () => request.builtinTools,
      hostTools: () => request.tools,
      gates: request.gates,
      // No turn of Tomo's in flight: whatever is running, nobody asked for it.
      barred: () => state.session?.turnInFlight() !== true || request.barred(),
      shellEnv: () => definedOnly(request.shellEnv()),
      redactOutput: () => request.redactOutput,
      outsideWorkspace: () => request.outsideWorkspace,
      stripInstructions: () => request.stripInstructions?.() === true,
      backgroundShell: (shellID) => {
        if (state.session) state.session.backgroundShell(shellID);
        else void host.experimental.job.cancel({ id: shellID }).catch((err) => log.error({ err, shellID }, "Could not cancel a background shell command"));
      },
    };
    // Nothing is allowed by rule: the plugin's permission hook grants each call the gates approved.
    const permissions = bindingPermissions(binding);

    let sessionID: string;
    if (request.resumeId !== undefined) {
      sessionID = request.resumeId;
      // One session object per conversation: an earlier one still open is retired first, with whatever it runs.
      this.supersede(sessionID);
      // An earlier session object on this conversation may still have an execution ending.
      await this.closing.get(sessionID);
      await this.verifyResume(host, sessionID, request.model);
    } else {
      const created = await host.sessions.create({ location: { directory: workspaceDir }, title: binding.title, agent: OPENCODE_AGENT, model: request.model, permissions });
      sessionID = created.id;
    }
    if (this.stopped) throw new Error(SESSION_CLOSED);

    if (request.resumeId !== undefined) {
      // Again, with no await between here and the binding: whatever was opened on it meanwhile.
      this.supersede(sessionID);
      await this.closing.get(sessionID);
      if (this.byConversation.has(sessionID)) throw new Error(`The OpenCode conversation ${sessionID} was opened by another session meanwhile`);
      // A closed session whose prompt call never returned: that call may still start an execution, which would run under the new binding.
      const retired = this.retired.get(sessionID);
      if (retired?.lingering()) throw new Error(`The OpenCode conversation ${sessionID} cannot be opened yet: an earlier prompt to the host has not returned`);
      this.retired.delete(sessionID);
    }
    const contexts = this.options.contexts;
    const context = contexts?.open({
      key: request.key,
      sessionID,
      storedMessages: () => host.sessions.context({ sessionID }),
      summarize: (stretch, signal) => this.summarize(request.model, stretch, signal),
      // An owner's task has no recall_conversation: a stretch it could not summarize is not archived out of its sight.
      archive: !isTaskSessionKey(request.key),
    });
    if (context) binding.view = (messages, call) => context.view(messages, call);
    const unbindSession = started.bindings.bind(sessionID, binding);
    const unbind = (): void => {
      unbindSession();
      if (context) contexts!.close(context);
    };
    state.context = context;
    this.byConversation.set(sessionID, state);
    state.sessionID = sessionID;
    state.unbind = unbind;
    try {
      if (request.resumeId !== undefined) {
        // A resumed conversation keeps the rules it was created with: it gets this build's.
        await host.sessions.update({ sessionID, permissions });
      }
      // The host keeps the environment in memory only, so it is registered on every start.
      if (state.used) throw new Error(SUPERSEDED);
      await host.sessions.environment({ sessionID, variables: sessionShellVariables(sessionID, binding) });
      // The stream does not replay: the session listens from here, with no await before the queue is open.
      // A stream that was lost and does not come back fails the build, by the same deadline.
      await byDeadline(started.pump.whenAttached(), deadline, this.notAttachedMessage());
      if (this.stopped) throw new Error(SESSION_CLOSED);
      // Retired while it was being prepared (the conversation was prepared again): no queue, the later one has it.
      if (state.used) throw new Error(SUPERSEDED);
      state.events = started.pump.open(sessionID);
    } catch (err) {
      unbind();
      if (this.byConversation.get(sessionID) === state) this.byConversation.delete(sessionID);
      throw err;
    }

    const handle: PreparedOpencodeSession = {
      sessionID,
      resumed: request.resumeId !== undefined,
      discard: () => {
        if (state.used) return;
        state.used = true;
        unbind();
        state.events?.close();
        if (this.byConversation.get(sessionID) === state) this.byConversation.delete(sessionID);
      },
    };
    this.prepared.set(handle, state);
    return handle;
  }

  open(request: OpencodeOpenRequest): OpencodeSession {
    const state = this.prepared.get(request.prepared);
    if (!state) throw new Error("This OpenCode session was not prepared by this runtime");
    if (state.used) throw new Error("This prepared OpenCode session was already opened or given back");
    if (this.stopped) {
      request.prepared.discard();
      throw new Error(SESSION_CLOSED);
    }
    const { sessionID, started, events } = state;
    if (!events) throw new Error("This prepared OpenCode session has no event queue");
    state.used = true;
    const { workspaceDir } = this.options;
    const session = new OpencodeSession({
      key: state.request.key,
      sessionID,
      model: `${state.request.model.providerID}/${state.request.model.id}`,
      host: started.host,
      events,
      whenAttached: () => started.pump.whenAttached(),
      prepareBlock: request.prepareBlock,
      timeoutMs: request.timeoutMs,
      showThinking: request.showThinking,
      live: () => started.plugin.live(workspaceDir),
      plugin: {
        arm: () => { state.consulted = 0; },
        consulted: () => state.consulted,
      },
      unbind: state.unbind,
      onClosed: (closed) => {
        if (this.byConversation.get(sessionID) === state) this.byConversation.delete(sessionID);
        this.sessionClosed(sessionID, closed);
      },
      ...(request.onToolResult ? { onToolResult: request.onToolResult } : {}),
      ...(request.recordUsage ? { recordUsage: request.recordUsage } : {}),
      ...(state.context ? { onPromptStored: (id: string | undefined) => state.context!.turnStarted(id) } : {}),
      ...(state.context ? { recoverOverflow: (window: number | undefined, signal: AbortSignal, onRound: () => void) => state.context!.forceCompact(window, signal, onRound) } : {}),
    });
    state.session = session;
    this.live.add(session);
    return session;
  }

  /** Close every session, stop reading events and close the host. `prepare()` and `open()` refuse from here on. */
  async shutdown(): Promise<void> {
    this.stopped = true;
    for (const session of [...this.live]) session.close();
    // A start still waiting for the event stream to attach would wait for ever: stopping its pump fails it, and it closes its host.
    await this.attaching?.stop().catch(() => {});
    const started = await this.started?.catch(() => undefined);
    // One that a start ran out of time for, and no later one took.
    if (this.creating) this.abandon(this.creating);
    if (!started) return;
    // Closing the host ends whatever still runs; nobody waits to see each execution end.
    await started.pump.stop();
    await started.host.close();
  }

  /**
   * One forced-compaction summary, written by `model` (the session's own) in
   * a one-off call: a conversation of its own, created with every permission
   * denied, bound so that the plugin's `generate` hook gives the call the
   * summary prompt and no tool, and deleted after. `generate` stores nothing
   * and sends nothing of another conversation. Throws on any failure: the
   * caller then archives the stretch with a placeholder instead.
   */
  async summarize(model: OpencodeModel, stretch: StretchForSummary, signal?: AbortSignal): Promise<string> {
    if (this.stopped) throw new Error(SESSION_CLOSED);
    if (signal?.aborted) throw new Error("the summary call was stopped");
    const { host, bindings } = await this.start();
    const { workspaceDir } = this.options;
    const created = await host.sessions.create({ location: { directory: workspaceDir }, title: "Tomo summary", agent: OPENCODE_AGENT, model, permissions: sessionPermissions([]) });
    const system = [FORCE_SUMMARY_SYSTEM_PROMPT];
    const unbind = bindings.bind(created.id, {
      workspaceDir,
      title: "Tomo summary",
      systemPrompt: () => system,
      generateSystem: () => system,
      builtinTools: () => [],
      hostTools: () => [],
      gates: () => [],
      barred: () => true,
      shellEnv: () => ({}),
      redactOutput: () => false,
      backgroundShell: (shellID) => { void host.experimental.job.cancel({ id: shellID }).catch(() => {}); },
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    try {
      // Stopped while the conversation was being made: no call at all.
      if (signal?.aborted) throw new Error("the summary call was stopped");
      const timeoutMs = this.options.summaryTimeoutMs ?? FORCE_SUMMARY_TIMEOUT_MS;
      const result = await Promise.race([
        host.sessions.generate({ sessionID: created.id, prompt: forceSummaryPrompt(stretch) }),
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`the summary call took longer than ${timeoutMs} ms`)), timeoutMs); }),
        // The owner's Stop: the turn ends now. The model call itself is not cancelled (OpenCode has no way to): it runs
        // on at the provider after the conversation is deleted below, and its result is ignored.
        new Promise<never>((_, reject) => {
          onAbort = () => reject(new Error("the summary call was stopped"));
          signal?.addEventListener("abort", onAbort, { once: true });
        }),
      ]);
      if (typeof result?.text !== "string") throw new Error("the summary call returned no text");
      log.info({ model: `${model.providerID}/${model.id}`, tokens: result.tokens, cost: result.cost }, "OpenCode: forced-compaction summary written");
      return result.text;
    } finally {
      clearTimeout(timer);
      if (onAbort) signal?.removeEventListener("abort", onAbort);
      unbind();
      await host.sessions.remove({ sessionID: created.id }).catch((err) => log.warn({ err, sessionID: created.id }, "OpenCode: could not delete the summary call's conversation"));
    }
  }

  /**
   * Retire what this runtime still holds on a conversation: an open session
   * (its turn fails, its execution is interrupted) or a prepared one nobody
   * opened. Two bindings in a row on one conversation would let the earlier
   * one's execution run under the later one's gates.
   */
  private supersede(sessionID: string): void {
    const earlier = this.byConversation.get(sessionID);
    if (!earlier) return;
    log.warn({ sessionID }, "OpenCode: a conversation is prepared again while a session on it is still open; the earlier one is retired");
    if (earlier.session) {
      earlier.session.interrupt(new SdkResultError("This conversation was opened again, so I stopped the turn that was running.", "error_during_execution", ["the conversation was prepared again"]));
    } else {
      earlier.used = true;
      earlier.unbind();
      earlier.events?.close();
    }
    this.byConversation.delete(sessionID);
  }

  private sessionClosed(sessionID: string, session: OpencodeSession): void {
    this.live.delete(session);
    const settled = session.whenClosed();
    this.closing.set(sessionID, settled);
    this.retired.set(sessionID, session);
    void settled.then(() => {
      if (this.closing.get(sessionID) === settled) this.closing.delete(sessionID);
      void session.whenPromptReturned().then(() => { if (this.retired.get(sessionID) === session) this.retired.delete(sessionID); });
    });
  }

  private readyTimeoutMs(): number {
    return this.options.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS;
  }

  private notStartedMessage(): string {
    return `The OpenCode runtime did not start within ${Math.ceil(this.readyTimeoutMs() / 1000)} s. Nothing was run; the next message tries again.`;
  }

  private notAttachedMessage(): string {
    return `The OpenCode runtime's event stream did not connect within ${Math.ceil(this.readyTimeoutMs() / 1000)} s. Nothing was run; the next message tries again.`;
  }

  /**
   * The host, its event pump attached, started once. A failed start is not
   * remembered, and neither is one that has not attached within
   * `readyTimeoutMs`. If the host was not up yet, it goes on coming up and
   * the next start takes it (`createHost`); if its event stream did not
   * attach, its pump is stopped and it is closed, and the next start creates
   * another.
   */
  private start(): Promise<Started> {
    if (this.started) return this.started;
    const deadline = Date.now() + this.readyTimeoutMs();
    const starting = (async (): Promise<Started> => {
      const creating = this.createHost();
      const { bindings, plugin } = creating;
      const host = await byDeadline(creating.host, deadline, this.notStartedMessage());
      // Taken: from here on it is this start's to close.
      if (this.creating === creating) this.creating = undefined;
      if (this.stopped) {
        await host.close().catch(() => {});
        throw new Error(SESSION_CLOSED);
      }
      const pump = new EventPump(host, {
        onUnrouted: (event) => {
          // A session with no reader has no binding either: it gets no prompt and no tool.
          if (event.type === "session.execution.started") log.warn({ sessionID: event.data?.sessionID }, "OpenCode started an execution for a session Tomo has not open");
        },
        onStreamLost: (err) => log.warn({ err }, "OpenCode: the event stream was lost; subscribing again"),
      });
      this.attaching = pump;
      try {
        pump.start();
        await byDeadline(pump.whenAttached(), deadline, this.notAttachedMessage());
      } catch (err) {
        // Bounded: a close that hangs must not keep this start, and every prepare after it, waiting.
        await byDeadline(pump.stop().catch(() => {}).then(() => host.close()), Date.now() + CLOSE_LIMIT_MS, "the host did not close in time")
          .catch((closeErr) => log.warn({ err: closeErr }, "OpenCode: a host whose event stream did not attach could not be closed"));
        if (this.attaching === pump) this.attaching = undefined;
        throw err;
      }
      return { host, pump, bindings, plugin };
    })();
    this.started = starting;
    starting.catch(() => { if (this.started === starting) this.started = undefined; });
    return starting;
  }

  /**
   * The host coming up, or a new one. A start that ran out of time leaves its
   * host here: starting another beside it would begin from zero each time (a
   * host slower than `readyTimeoutMs` would never be up) and put two on one
   * state directory. Only one that is not up after `HOST_START_PATIENCE`
   * times that long is given up on, and closed if it comes up after all.
   */
  private createHost(): Creating {
    const earlier = this.creating;
    if (earlier) {
      if (Date.now() - earlier.since < this.readyTimeoutMs() * HOST_START_PATIENCE) return earlier;
      log.error("OpenCode: the host did not come up for a long time; another is started");
      this.abandon(earlier);
    }
    const bindings = new BindingRegistry(this.options.catalog());
    const plugin = tomoPlugin(bindings);
    const creating: Creating = { since: Date.now(), bindings, plugin, host: this.options.startHost(plugin, this.options.workspaceDir) };
    this.creating = creating;
    // A host that failed to start is not remembered.
    creating.host.catch(() => { if (this.creating === creating) this.creating = undefined; });
    return creating;
  }

  /** Nobody takes this host any more: it is closed when it comes up. */
  private abandon(creating: Creating): void {
    if (this.creating === creating) this.creating = undefined;
    void creating.host.then((late) => late.close()).catch((err) => log.warn({ err }, "OpenCode: a host given up on could not be started or closed"));
  }

  private async waitForModel(host: OpencodeHost, model: OpencodeModel, deadline: number): Promise<void> {
    for (;;) {
      const listed = await byDeadline(host.model.list({ location: { directory: this.options.workspaceDir } }), deadline,
        `The OpenCode runtime did not list its models within ${Math.ceil(this.readyTimeoutMs() / 1000)} s. Nothing was run; the next message tries again.`);
      if (listed.data.some((entry) => entry.providerID === model.providerID && entry.id === model.id)) return;
      if (this.stopped) throw new Error(SESSION_CLOSED);
      if (Date.now() + MODEL_POLL_MS > deadline) throw new Error(`The model ${model.providerID}/${model.id} is not available on the OpenCode runtime`);
      await sleep(MODEL_POLL_MS);
    }
  }

  /**
   * The conversation to resume must be in the database and in the workspace
   * (the directory relative paths resolve against, which the guards assume,
   * and the only one the plugin is known to be live in). One that is not is
   * as good as gone: the caller starts a new one. It is put on the model
   * asked for.
   */
  private async verifyResume(host: OpencodeHost, sessionID: string, model: OpencodeModel): Promise<void> {
    let info: Awaited<ReturnType<OpencodeHost["sessions"]["get"]>>;
    // Not an id of OpenCode's at all: the host would answer with a schema error, and it names no conversation either way.
    if (!sessionID.startsWith("ses")) throw new Error(`No conversation found with session ID: ${sessionID}`);
    try {
      info = await host.sessions.get({ sessionID });
    } catch (err) {
      // Only "not there" is a conversation that is gone. A database that could not be read is not: the link stays.
      if ((err as { name?: unknown } | null)?.name === SESSION_NOT_FOUND) throw new Error(`No conversation found with session ID: ${sessionID}`, { cause: err });
      throw err;
    }
    const directory = info.location?.directory;
    if (typeof directory !== "string" || real(directory) !== real(this.options.workspaceDir)) {
      log.warn({ sessionID, directory }, "OpenCode: the stored conversation belongs to another directory than the workspace; it is not resumed");
      throw new Error(`No conversation found with session ID: ${sessionID} (it belongs to another directory than the workspace)`);
    }
    if (info.model?.providerID !== model.providerID || info.model.id !== model.id) {
      await host.sessions.switchModel({ sessionID, model });
    }
  }
}

function real(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

function definedOnly(env: Record<string, string | undefined>): Record<string, string> {
  return Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
}
