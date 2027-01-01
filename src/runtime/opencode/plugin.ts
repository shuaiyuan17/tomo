/**
 * Tomo's plugin in the embedded OpenCode host: the one place OpenCode asks
 * Tomo anything. Everything is looked up by OpenCode's session id in
 * `SessionBindings`: an unbound session gets no tool, prompt or shell. Hook
 * shapes are `@opencode/plugin` 2.5.1's, held against the real package by
 * tests/opencode-plugin-contract.test.ts (an unknown hook name is accepted and
 * never called). Only the gate (`tool execute.before`) is relied on to refuse.
 *
 * No gate, no tool. If `setup` or a `transform` throws, OpenCode drops the
 * whole plugin and runs without it. So permission rules never say `allow`
 * (`bindingPermissions`); only the permission hook turns an `ask` into
 * `allow`, for the one call the gate approved. Without the plugin a call stops
 * at an unanswered question, which the event pump rejects (`unguarded`).
 * `live()` is a courtesy, not the guard.
 *
 * Instruction files. After a `read`, OpenCode loads every `AGENTS.md` up to
 * the session's directory, asking nobody. The gate puts each to the gates
 * (`instructionFiles`) and the context hook rechecks before every model call;
 * a link turned in between is left open. `stripInstructions` drops them all.
 *
 * Shell timeout. OpenCode backgrounds a `shell` past its `timeout`, waking the
 * session long after the turn. `create.before` sets it to 0 (the inactivity
 * timeout bounds the turn), the context hook hides `timeout` and `background`
 * from the model, and `execute.after` reports a `shell` still running.
 */
import { existsSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { z } from "zod";
import { isRecord } from "../../is-record.js";
import { log } from "../../logger.js";
import { composeGates, type NamedGate, type ToolCall, type ToolGate } from "../tool-gate.js";
import { OWN_THREAD_CALL, type RuntimeTool, type RuntimeToolContent } from "../types.js";
import { withoutCutShortImages } from "./cut-short-images.js";
import { INSTRUCTION_FILES, sessionPermissions, type PermissionRule } from "./host.js";
import { OPENCODE_HOME_ENV } from "./load.js";
import { droppedRead, readAsOnDisk } from "./read-target.js";
import { OUTPUT_WITHHELD, redactKnownCredentials, type OutputRedactor } from "./redact.js";
import { HOST_TOOL_SERVER, opencodeToolCalls, type OpencodeToolCallOptions } from "./tool-call.js";

export const OPENCODE_PLUGIN_ID = "tomo-host";

/** The namespace Tomo's tools are registered under: OpenCode names each `tomo-internal_<name>`. */
export const HOST_NAMESPACE = HOST_TOOL_SERVER;
const HOST_PREFIX = `${HOST_NAMESPACE.replaceAll(".", "_")}_`;

/**
 * Names the session in the environment its shell starts from: the
 * `create.before` event carries no session id. Not passed on to the command.
 */
export const OPENCODE_SESSION_ENV = "TOMO_OPENCODE_SESSION";

/** What Tomo gives one OpenCode session. Every member is read on each use, so a binding can answer per turn. */
export interface SessionBinding {
  /** The directory the session was created in: where relative paths resolve, and the only `workdir` a `shell` call may name. */
  readonly workspaceDir: string;
  /** The system prompt, as the texts of its parts. */
  systemPrompt(): readonly string[];
  /** OpenCode's own tools this session may use, by OpenCode's names (`shell`, `read`, `patch`, …). */
  builtinTools(): readonly string[];
  /** Tomo's own tools for this session, with the handlers of its own session key. */
  hostTools(): readonly RuntimeTool[];
  /** The session's tool gates, in order (`sessionToolGates`). An empty list refuses every call. */
  gates(): readonly NamedGate[];
  /** Told of a call the gates approved, before it runs. It decides nothing; it must not throw. */
  beforeCall?(calls: readonly ToolCall[]): Promise<void>;
  /** This turn may use no tool at all (a turn that is not the session's own audience). */
  barred(): boolean;
  /** The complete environment of the session's shell commands. */
  shellEnv(): Record<string, string>;
  /**
   * Take known credential values out of every tool result. False (broker
   * off) passes results on as they are: the redactor would never be ready.
   */
  redactOutput(): boolean;
  /**
   * True lets an approved call reach outside the session's project: the
   * `external_directory` question is then answered like the tool's own.
   */
  outsideWorkspace?(): boolean;
  /**
   * A `shell` command was left in the background after all ("Shell timeout").
   * Cancelling the job kills it, and OpenCode then starts an execution nobody
   * prompted to report it: the session must expect that one.
   */
  backgroundShell(shellID: string): void;
  /** The session's title in OpenCode's own list. */
  readonly title?: string;
  /**
   * True drops every instruction file OpenCode loaded after a `read` from
   * every model call, for a session that must take no instructions from a file.
   */
  stripInstructions?(): boolean;
  /**
   * The messages a model call is sent, from those OpenCode built (system parts
   * and tools are for a size estimate). Throws when it cannot say: the model
   * call fails. Absent: the messages as OpenCode built them.
   */
  view?(messages: readonly unknown[], request: { system?: unknown; tools?: unknown }): unknown[];
  /** The system prompt of a one-off `generate` call on this session. Absent: such a call is refused. */
  generateSystem?(): readonly string[];
}

/** The sessions Tomo runs on a host, by OpenCode's session id, and the tools the host registers. */
export interface SessionBindings {
  /** Every tool some session may have: name, description and schema. Read once, when the plugin is set up. */
  catalog(): readonly RuntimeTool[];
  /** The binding of `sessionID`; undefined for an id Tomo did not bind (a subagent's child session, a session of another client), or one that is not a string. */
  get(sessionID: unknown): SessionBinding | undefined;
}

/** `SessionBindings` over a map. */
export class BindingRegistry implements SessionBindings {
  private readonly bound = new Map<string, SessionBinding>();
  constructor(private readonly tools: readonly RuntimeTool[]) {}

  catalog(): readonly RuntimeTool[] {
    return this.tools;
  }

  get(sessionID: unknown): SessionBinding | undefined {
    return typeof sessionID === "string" ? this.bound.get(sessionID) : undefined;
  }

  /** Bind a session; the function returned unbinds it, unless another binding took its place since. */
  bind(sessionID: string, binding: SessionBinding): () => void {
    this.bound.set(sessionID, binding);
    return () => {
      if (this.bound.get(sessionID) === binding) this.bound.delete(sessionID);
    };
  }
}

/** The variables to hand `sessions.environment` for a bound session, on every host start (the host keeps them in memory only). */
export function sessionShellVariables(sessionID: string, binding: SessionBinding): Record<string, string> {
  return { ...binding.shellEnv(), [OPENCODE_SESSION_ENV]: sessionID };
}

/** The permission action behind each built-in tool (the file-writing tools share one). */
const BUILTIN_ACTION: Readonly<Record<string, string>> = { write: "edit", edit: "edit", patch: "edit" };

/**
 * OpenCode's action for a path outside the session's project, asked by its
 * file tools and by `shell` for a line it cannot work the paths out of. At
 * `ask` only for a binding that says `outsideWorkspace`, answered for the one
 * call the gates just judged with the path or command the model gave.
 */
const EXTERNAL_DIRECTORY = "external_directory";

/** The permission actions a binding's session may be granted: those of its built-in tools, Tomo's own namespace, and outside its project when it says so. */
function bindingActions(binding: Pick<SessionBinding, "builtinTools" | "outsideWorkspace">): string[] {
  return [
    ...new Set(binding.builtinTools().map((tool) => BUILTIN_ACTION[tool] ?? tool)),
    `${HOST_PREFIX}*`,
    ...(binding.outsideWorkspace?.() === true ? [EXTERNAL_DIRECTORY] : []),
  ];
}

/** Everything denied, then the binding's tools at `ask`. Never `allow` ("No gate, no tool"). */
export function bindingPermissions(binding: Pick<SessionBinding, "builtinTools" | "outsideWorkspace">): PermissionRule[] {
  return sessionPermissions(bindingActions(binding));
}

function grants(binding: SessionBinding, action: unknown): boolean {
  if (typeof action !== "string") return false;
  return bindingActions(binding).some((granted) => (granted.endsWith("*") ? action.startsWith(granted.slice(0, -1)) : granted === action));
}

// The slice of the plugin context this file uses, as OpenCode passes it.
type Dispose = { dispose: () => Promise<void> };
/**
 * Hook events arrive as `unknown` (`@opencode/plugin` is not a dependency):
 * each callback reads the fields below, under 2.5.1's names, checking each
 * where it is read.
 */
type Hook = (name: string, callback: (event: unknown) => unknown) => Promise<Dispose>;

/** `tool execute.before` (`ToolHooks`). `input` is written back on a rewrite. */
interface GateEvent { sessionID?: unknown; messageID?: unknown; id?: unknown; tool?: unknown; codemode?: unknown; input?: unknown }
/** `session context` and `generate` (`SessionContext`). */
interface ContextEvent { sessionID?: unknown; system?: unknown; tools?: unknown; messages?: unknown }
/** `session title` (`SessionTitle`). */
interface TitleEvent { sessionID?: unknown; result?: unknown }
/** `shell create.before` (`ShellCreateBefore`). */
interface ShellEvent { env?: unknown; timeout?: unknown; shell?: unknown }
/** `permission evaluate` (`PermissionEvaluation`). */
interface PermissionEvent { sessionID?: unknown; action?: unknown; source?: unknown; effect?: unknown }
/** `tool execute.after` (`ToolHooks`): `result` when `status` is "completed", `error` when it is "error". */
interface AfterEvent { sessionID?: unknown; messageID?: unknown; id?: unknown; tool?: unknown; status?: unknown; result?: unknown; error?: unknown }
interface ToolEditor {
  namespace(namespace: { name: string; description: string }): void;
  add(tool: Record<string, unknown>): void;
}
export interface OpencodePluginContext {
  /** Where this run of `setup` is for. */
  location?: { directory?: string };
  tool: { hook: Hook; transform(edit: (editor: ToolEditor) => void): Promise<Dispose> };
  session: { hook: Hook };
  shell: { hook: Hook };
  permission: { hook: Hook };
}

export interface TomoPlugin {
  id: string;
  /** Returns what OpenCode calls when it takes this run's hooks out again (a reload, an unload, the host closing). */
  setup(context: OpencodePluginContext): Promise<() => void>;
  /** Whether the hooks are in place for `directory` right now: its last `setup` ran to its end and was not taken out since. */
  live(directory: string): boolean;
  /** Resolves once `directory`'s setup has run (on first use, not at host creation); rejects when it failed or after `timeoutMs`. */
  whenLive(directory: string, timeoutMs?: number): Promise<void>;
}

/** One run of `setup`: the hooks of a run act only while it is armed. */
interface Activation {
  armed: boolean;
  /** The calls the gate approved and that have not finished (`session\0message\0call`), each with the binding whose gates judged it. */
  readonly approved: Map<string, SessionBinding>;
}

const callKey = (sessionID: unknown, messageID: unknown, id: unknown): string | undefined =>
  typeof sessionID === "string" && typeof messageID === "string" && typeof id === "string" ? `${sessionID}\0${messageID}\0${id}` : undefined;

/** Approved calls kept at most: one is taken out when its tool ends, so only calls that never ended are left over. */
const MAX_APPROVED = 1_000;

const NOT_TOMO_SESSION = "This session is not one Tomo runs: nothing is available in it.";
/** What the model reads when the gate itself failed. Never the error's text. */
export const GATE_FAILED = "This call was refused: the check on it failed to run.";

type Verdict = { refuse: string } | { input?: unknown };
const refuse = (reason: string): Verdict => ({ refuse: reason });

/**
 * One tool call, judged; every doubt refuses. A path under `~` is refused
 * because OpenCode expands it to its own home, not the one the gates judge.
 * A throw anywhere in here is a refusal too (`gateHook`).
 */
async function judge(binding: SessionBinding | undefined, event: { tool?: unknown; input?: unknown; codemode?: unknown }): Promise<Verdict> {
  if (!binding) return refuse(NOT_TOMO_SESSION);
  if (event.codemode !== false) return refuse("Tools cannot be called from Code Mode in this session. Call the tool directly.");
  if (binding.barred()) return refuse("Tools are not available on this turn.");
  const tool = event.tool;
  if (typeof tool !== "string" || !offers(binding, tool)) return refuse(`The "${String(tool)}" tool is not available in this session.`);

  const options = { workspaceDir: binding.workspaceDir };
  const translated = opencodeToolCalls(tool, event.input, HOST_NAMESPACE, options);
  if ("refuse" in translated) return translated;
  if (translated.calls.length === 0) return refuse(`The "${tool}" call names nothing to judge.`);
  if (translated.calls.some((call) => call.background)) return refuse(BACKGROUND_REFUSED);
  const home = translated.calls.map(homePath).find((path) => path !== undefined);
  if (home !== undefined) return refuse(`Give the whole path instead of "~": ${home}`);

  const gates = binding.gates();
  if (gates.length === 0) return refuse("This call was refused: the session has no checks to judge it.");
  const gate = composeGates(gates, { onGateError: (name, err) => log.warn({ err, gate: name, tool }, "OpenCode: a tool gate failed and refused the call") });

  // A `read` is asked as what it will be on disk: a listing or a read (read-target.ts).
  const judged = tool === "read" ? readAsOnDisk(translated.calls, binding.workspaceDir) : translated.calls;
  const judgement = await judgeEach(gate, judged);
  let refusal = judgement.refusal;
  // A refused listing of a folder answers with the read's reason, as a file or a missing path would (read-target.ts).
  const unasked = refusal === undefined ? undefined : droppedRead(translated.calls, judged);
  if (unasked !== undefined) {
    const decision = await gate(unasked);
    if (!decision.allow) refusal = decision.reason;
  }
  // Unless the binding drops every loaded instruction file: then a file the
  // session may not read must not refuse the read of one it may.
  if (tool === "read" && binding.stripInstructions?.() !== true) {
    refusal ??= await readsRefused(gate, instructionFiles(translated.calls, binding.workspaceDir), binding.workspaceDir);
  }
  if (refusal !== undefined) return refuse(refusal);
  // After the gates, so that a path they refuse is never answered with whether it exists.
  const missing = missingRead(tool, translated.calls, binding.workspaceDir);
  if (missing !== undefined) return refuse(missing);
  await binding.beforeCall?.(judged);
  if (judgement.rewrite === undefined) return {};
  return rewriteVerdict(tool, judgement.rewrite, judged.length, options);
}

/** What the gates said of a call's judgements: the first refusal, and the last rewrite. */
interface Judgement {
  refusal: string | undefined;
  rewrite: unknown;
}

/** Every call is judged, even after one was refused: a gate may keep a record of what it was asked. */
async function judgeEach(gate: ToolGate, judged: readonly ToolCall[]): Promise<Judgement> {
  let refusal: string | undefined;
  let rewrite: unknown;
  for (const call of judged) {
    const decision = await gate(call);
    if (!decision.allow) refusal ??= decision.reason;
    else if (decision.rewrite !== undefined) rewrite = decision.rewrite;
  }
  return { refusal, rewrite };
}

/** A gate's rewrite of a call judged as `judgedCount` calls, checked as the model's own input is. */
function rewriteVerdict(tool: string, rewrite: unknown, judgedCount: number, options: OpencodeToolCallOptions): Verdict {
  // A rewrite is one whole input; of several judgements each may have meant another.
  if (judgedCount > 1) return refuse("This call was refused: a check needed to change it, and a call that is judged as several cannot be changed. For a patch, make one call per file.");
  // The rewrite is not put to the gates again: each gate judges the call the
  // model made (composeGates, rule 1), and a rewrite is a gate's own doing.
  const rewritten = opencodeToolCalls(tool, rewrite, HOST_NAMESPACE, options);
  if ("refuse" in rewritten) return rewritten;
  if (rewritten.calls.some((call) => call.background)) return refuse(BACKGROUND_REFUSED);
  return { input: rewrite };
}

/**
 * OpenCode's `read` of a missing path reads a look-alike sibling (a curly for
 * a straight apostrophe) no gate was asked about, or lists similar names, so
 * such a read is refused before the tool runs. A look, not a lock: a file
 * removed between the two still falls through. That matters only for the
 * single-file deny prefixes in Tomo's home (`TOMO_HOME_DENY_PREFIXES`) when a
 * group's workspace is Tomo's home: a known gap.
 */
function missingRead(tool: string, calls: readonly ToolCall[], workspaceDir: string): string | undefined {
  if (tool !== "read") return undefined;
  for (const call of calls) {
    if (call.kind !== "read") continue;
    if (typeof call.path !== "string") return "File not found.";
    if (!existsSync(resolve(workspaceDir, call.path))) return `File not found: ${call.path}`;
  }
  return undefined;
}

/** Put a `read` of each of `files` to `gate`, all of them; the first refusal's reason, or undefined when every one is allowed. */
async function readsRefused(gate: ToolGate, files: readonly string[], workspaceDir: string): Promise<string | undefined> {
  let refusal: string | undefined;
  for (const file of files) {
    const read = opencodeToolCalls("read", { path: file }, HOST_NAMESPACE, { workspaceDir });
    if ("refuse" in read) {
      refusal ??= read.refuse;
      continue;
    }
    for (const call of read.calls) {
      if (call.kind !== "read") continue;
      const decision = await gate(call);
      if (!decision.allow) refusal ??= decision.reason;
    }
  }
  return refusal;
}

/** The path of a call when it starts with `~`. Every built-in tool that takes a path is translated into calls that carry it. */
function homePath(call: ToolCall): string | undefined {
  const path = (call as { path?: unknown }).path;
  return typeof path === "string" && path.trimStart().startsWith("~") ? path : undefined;
}

/**
 * The `AGENTS.md` files OpenCode would load after this `read`, as absolute
 * paths, walking from where the target really is (links followed as OpenCode
 * follows them; a linked file is listed with its target). Listing one it then
 * does not load costs only a question.
 */
export function instructionFiles(calls: readonly ToolCall[], workspaceDir: string): string[] {
  const files = new Set<string>();
  const real = (path: string): string | undefined => {
    try { return realpathSync(path); } catch { return undefined; }
  };
  const root = real(workspaceDir) ?? resolve(workspaceDir);
  for (const call of calls) {
    if (call.kind !== "read" || typeof call.path !== "string") continue;
    const target = real(resolve(workspaceDir, call.path));
    if (target === undefined) continue;
    let dir = statSync(target).isDirectory() ? target : dirname(target);
    for (;;) {
      // The workspace itself and everything above it: OpenCode stops before these.
      const down = relative(dir, root);
      if (down === "" || (down !== ".." && !down.startsWith(`..${sep}`) && !isAbsolute(down))) break;
      for (const name of INSTRUCTION_FILES) {
        const file = join(dir, name);
        const fileTarget = real(file);
        if (fileTarget === undefined || fileTarget === target) continue;
        files.add(file);
        if (fileTarget !== file) files.add(fileTarget);
      }
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  return [...files];
}

const BACKGROUND_REFUSED = "Background commands are not available in this session. Run the command in the foreground.";

/** Whether `tool` (OpenCode's name) is one the binding lists: a built-in by name, or one of its own tools under the namespace. */
function offers(binding: SessionBinding, tool: string): boolean {
  if (binding.builtinTools().includes(tool)) return true;
  return tool.startsWith(HOST_PREFIX) && binding.hostTools().some((own) => own.name === tool.slice(HOST_PREFIX.length));
}

/**
 * Returns for a call that may run (`event.input` replaced on a rewrite),
 * throws for any other. An approved call is noted: the permission hook grants
 * on that note.
 */
function gateHook(bindings: SessionBindings, activation: Activation): (event: unknown) => Promise<void> {
  return async (input) => {
    const event: GateEvent | undefined = isRecord(input) ? input : undefined;
    let verdict: Verdict;
    let binding: SessionBinding | undefined;
    try {
      // Read once: the gates that judge the call are this binding's, and the grant is for this binding only.
      binding = bindings.get(event?.sessionID);
      verdict = activation.armed ? await judge(binding, event ?? {}) : refuse(NOT_SET_UP);
    } catch (err) {
      log.error({ err, tool: typeof event?.tool === "string" ? event.tool : undefined }, "OpenCode: the tool gate threw; the call is refused");
      throw new Error(GATE_FAILED, { cause: err });
    }
    if ("refuse" in verdict) throw new Error(verdict.refuse);
    const key = callKey(event?.sessionID, event?.messageID, event?.id);
    if (event === undefined || key === undefined || binding === undefined) throw new Error(GATE_FAILED);
    if (activation.approved.size >= MAX_APPROVED) activation.approved.delete(activation.approved.keys().next().value!);
    activation.approved.set(key, binding);
    if (verdict.input !== undefined) event.input = verdict.input;
  };
}

const NOT_SET_UP = "This call was refused: Tomo's checks are not in place here.";

const SHELL_NOTE = " In this session a command always runs in the foreground until it exits: there is no `timeout` and no `background`.";

/**
 * The binding's system prompt in place of OpenCode's, only its tools (none on
 * a barred turn: offered, the model would spend calls on refusals), and no
 * instruction file the gates would not let it read, nor a picture cut short
 * (cut-short-images.ts).
 */
function contextHook(bindings: SessionBindings): (event: unknown) => Promise<void> {
  return async (input) => {
    const event: ContextEvent | undefined = isRecord(input) ? input : undefined;
    const binding = bindings.get(event?.sessionID);
    if (!event || !binding) throw new Error(NOT_TOMO_SESSION);
    event.system = binding.systemPrompt().map((text) => ({ type: "text", text }));

    const offered: Record<string, unknown> = binding.barred() || !isRecord(event.tools) ? {} : event.tools;
    const builtin = new Set(binding.builtinTools());
    const own = new Map(binding.hostTools().map((tool) => [`${HOST_PREFIX}${tool.name}`, tool]));
    for (const name of Object.keys(offered)) {
      const ownTool = own.get(name);
      if (ownTool) {
        // The catalog entry is the host's; the description and schema the model reads are this session's.
        offered[name] = { description: ownTool.description, input: toolJsonSchema(ownTool) };
      } else if (!builtin.has(name)) {
        delete offered[name];
      } else if (name === "shell") {
        offered[name] = shellWithoutTimeout(offered[name]);
      }
    }
    event.tools = offered;

    if (Array.isArray(event.messages)) {
      const stored: unknown[] = event.messages;
      const messages = binding.view ? binding.view(stored, { system: event.system, tools: event.tools }) : stored;
      event.messages = withoutCutShortImages(await withoutUnreadableInstructions(binding, messages));
    }
  };
}

const COMPACTION_REFUSED = "OpenCode's own compaction is refused in a session Tomo runs: Tomo manages this conversation's context.";

/** The `compaction` callback: see the header. Always throws. */
function compactionTripwire(): (event: unknown) => void {
  return (event) => {
    const sessionID = isRecord(event) ? event.sessionID : undefined;
    log.error({ sessionID: typeof sessionID === "string" ? sessionID : undefined }, "OpenCode asked to compact a conversation, which its config turns off; refused");
    throw new Error(COMPACTION_REFUSED);
  };
}

/** The `generate` callback: the binding's one-off prompt and no tool, or a refusal. */
function generateHook(bindings: SessionBindings): (event: unknown) => void {
  return (input) => {
    const event: ContextEvent | undefined = isRecord(input) ? input : undefined;
    const system = bindings.get(event?.sessionID)?.generateSystem?.();
    if (!event || !system || system.length === 0) throw new Error(NOT_TOMO_SESSION);
    event.system = system.map((text) => ({ type: "text", text }));
    event.tools = {};
  };
}

/** The `title` callback: the binding's fixed title, so no model call is made for one. */
function titleHook(bindings: SessionBindings): (event: unknown) => void {
  return (input) => {
    if (!isRecord(input)) throw new Error(NOT_TOMO_SESSION);
    const event: TitleEvent = input;
    event.result = bindings.get(event.sessionID)?.title ?? "Tomo";
  };
}

/**
 * A marked instruction message (`metadata.instruction.paths`) is kept only when
 * the gates allow a read of each path and of what it resolves to now. All go
 * for `stripInstructions`, and when the marker has an unexpected shape.
 */
async function withoutUnreadableInstructions(binding: SessionBinding, messages: readonly unknown[]): Promise<unknown[]> {
  const strip = binding.stripInstructions?.() === true;
  let gate: ToolGate | undefined;
  const kept: unknown[] = [];
  for (const message of messages) {
    const instruction = (message as { metadata?: { instruction?: { paths?: unknown } } } | null)?.metadata?.instruction;
    if (instruction === undefined) {
      kept.push(message);
      continue;
    }
    if (strip) continue;
    const paths = instruction?.paths;
    const gates = binding.gates();
    if (!Array.isArray(paths) || paths.length === 0 || !paths.every((path) => typeof path === "string") || gates.length === 0) continue;
    const files = (paths as string[]).flatMap((path) => {
      try {
        const target = realpathSync(path);
        return target === path ? [path] : [path, target];
      } catch {
        return [path];
      }
    });
    gate ??= composeGates(gates, { onGateError: (name, err) => log.warn({ err, gate: name }, "OpenCode: a tool gate failed on an instruction file; the file is left out") });
    const refusal = await readsRefused(gate, files, binding.workspaceDir);
    if (refusal === undefined) kept.push(message);
    else log.warn({ paths, refusal }, "OpenCode: an instruction file it loaded is not one this session may read; left out of the model call");
  }
  return kept;
}

function shellWithoutTimeout(tool: unknown): unknown {
  if (!isRecord(tool)) return tool;
  const input = tool.input;
  if (!isRecord(input) || !isRecord(input.properties)) return tool;
  const properties = Object.fromEntries(Object.entries(input.properties).filter(([key]) => key !== "timeout" && key !== "background"));
  return { description: `${String(tool.description)}${SHELL_NOTE}`, input: { ...input, properties } };
}

/** A POSIX shell, not the daemon's `$SHELL`: a guard's rewritten line (the sandbox wrap) is written for one. */
export const OPENCODE_SHELL = ["/bin/zsh", "/bin/bash", "/bin/sh"].find((shell) => existsSync(shell)) ?? "/bin/sh";

/** The `create.before` callback. See "Shell timeout" in the header; `cwd` and `command` are left as they are. */
function shellHook(bindings: SessionBindings): (event: unknown) => void {
  return (input) => {
    const event: ShellEvent | undefined = isRecord(input) ? input : undefined;
    const binding = bindings.get(isRecord(event?.env) ? event.env[OPENCODE_SESSION_ENV] : undefined);
    // No session named: the environment is the daemon's own, and nothing Tomo runs starts a shell that way.
    if (!event || !binding) throw new Error(NOT_TOMO_SESSION);
    const env = { ...binding.shellEnv() };
    // load.ts leaves this one set in the daemon for OpenCode to find its home; a command must not take Tomo's folder for one.
    delete env[OPENCODE_HOME_ENV];
    event.env = env;
    event.timeout = 0;
    if (typeof event.shell === "string") event.shell = OPENCODE_SHELL;
  };
}

/**
 * The one place a tool is permitted: `allow` only for the call this run's gate
 * approved, not yet ended, in a session still bound as it was, for an action
 * the binding lists. Everything else is `deny`.
 */
function permissionHook(bindings: SessionBindings, activation: Activation): (event: unknown) => void {
  return (input) => {
    if (!isRecord(input)) throw new Error(NOT_TOMO_SESSION);
    const event: PermissionEvent = input;
    try {
      const binding = bindings.get(event.sessionID);
      const source = isRecord(event.source) ? event.source : undefined;
      const key = source?.type === "tool" ? callKey(event.sessionID, source.messageID, source.id) : undefined;
      // The same binding the gate judged with: a session bound anew since then was not judged by its new gates.
      const granted = activation.armed && binding !== undefined && !binding.barred() && key !== undefined && activation.approved.get(key) === binding && grants(binding, event.action);
      event.effect = granted && event.effect !== "deny" ? "allow" : "deny";
    } catch (err) {
      event.effect = "deny";
      log.error({ err }, "OpenCode: the permission check failed; denied");
    }
  };
}

/**
 * Reports a `shell` that came back still running, then redacts. Never throws:
 * OpenCode takes a throw here as a defect, not a refusal, and passes the
 * result on as it is.
 */
function afterHook(bindings: SessionBindings, activation: Activation, redact: OutputRedactor): (event: unknown) => Promise<void> {
  return async (input) => {
    const event: AfterEvent | undefined = isRecord(input) ? input : undefined;
    try {
      // The call is over: nothing more is granted on it.
      const key = callKey(event?.sessionID, event?.messageID, event?.id);
      if (key !== undefined) activation.approved.delete(key);
      const result = event?.tool === "shell" && event.status === "completed" && isRecord(event.result) ? event.result : undefined;
      const metadata = isRecord(result?.metadata) ? result.metadata : undefined;
      if (event && metadata?.status === "running" && typeof metadata.shellID === "string") {
        log.error({ sessionID: event.sessionID, shellID: metadata.shellID }, "OpenCode: a shell command was left running in the background");
        bindings.get(event.sessionID)?.backgroundShell(metadata.shellID);
      }
    } catch (err) {
      log.error({ err }, "OpenCode: the background-shell check failed");
    }
    await redactAfter(bindings, redact, event);
  };
}

/**
 * Fails closed: an output that could not be checked (redactor not ready or
 * threw), or one of a session with no binding, is replaced by a fixed notice.
 */
async function redactAfter(bindings: SessionBindings, redact: OutputRedactor, event: AfterEvent | undefined): Promise<void> {
  const failed = event?.status === "error";
  try {
    const binding = bindings.get(event?.sessionID);
    if (binding && !binding.redactOutput()) return;
    // No binding says whether to redact: a tool that ran for a session nobody bound, or one that outlived its session.
    if (!event || !binding) throw new Error(NOT_TOMO_SESSION);
    if (failed) {
      // OpenCode's error holds the message, and under `error` whatever was thrown, which says it again.
      const error = isRecord(event.error) ? event.error : undefined;
      const parts = { message: error?.message, metadata: error?.metadata, thrown: thrownText(error?.error) };
      const scrubbed = await redact(parts) as typeof parts;
      if (scrubbed !== parts) event.error = errorOnly(String(scrubbed.message), scrubbed.metadata);
    } else {
      event.result = await redact(event.result);
    }
  } catch (err) {
    log.warn({ err, tool: typeof event?.tool === "string" ? event.tool : undefined }, "OpenCode: withheld a tool result that could not be checked for credentials");
    try {
      if (failed) event.error = errorOnly(OUTPUT_WITHHELD, undefined);
      else if (event) event.result = { content: [{ type: "text", text: OUTPUT_WITHHELD }] };
    } catch (inner) {
      log.error({ err: inner }, "OpenCode: could not withhold a tool result");
    }
  }
}

/** A tool error of the message alone (OpenCode builds its own from it): what was thrown is left behind, since it repeats the message. */
function errorOnly(message: string, metadata: unknown): Record<string, unknown> {
  return { message, ...(metadata !== null && typeof metadata === "object" ? { metadata } : {}) };
}

function thrownText(thrown: unknown): string {
  if (thrown === undefined || thrown === null) return "";
  if (thrown instanceof Error) return `${thrown.message}\n${thrown.stack ?? ""}`;
  try {
    return typeof thrown === "string" ? thrown : JSON.stringify(thrown) ?? String(thrown);
  } catch {
    return String(thrown);
  }
}

/** Each tool's converted schema, kept with the shape it was converted from. */
const jsonSchemas = new WeakMap<RuntimeTool, { shape: RuntimeTool["inputSchema"]; schema: unknown }>();

/**
 * Input side, so a defaulted argument is optional. Registration takes zod's
 * own object: OpenCode validates with its hidden `~standard`, which a copy loses.
 */
function convertedSchema(tool: RuntimeTool): unknown {
  return z.toJSONSchema(z.object(tool.inputSchema), { io: "input", unrepresentable: "any" });
}

/**
 * {@link convertedSchema} as plain JSON for the model, converted once per tool
 * object. Each caller gets a copy: OpenCode owns what it is handed.
 */
export function toolJsonSchema(tool: RuntimeTool): unknown {
  const cached = jsonSchemas.get(tool);
  if (cached && cached.shape === tool.inputSchema) return structuredClone(cached.schema);
  const schema = convertedSchema(tool);
  jsonSchemas.set(tool, { shape: tool.inputSchema, schema });
  return structuredClone(schema);
}

/** Run one of Tomo's tools for the calling session. Throws what the model should read. */
async function runHostTool(bindings: SessionBindings, name: string, input: unknown, sessionID: unknown): Promise<{ content: Array<Record<string, unknown>> }> {
  const tool = bindings.get(sessionID)?.hostTools().find((own) => own.name === name);
  if (!tool) throw new Error(`The "${name}" tool is not available in this session.`);
  // The model's arguments are checked against this session's schema, as the Claude SDK checks them before a handler runs.
  const parsed = z.object(tool.inputSchema).safeParse(input);
  if (!parsed.success) throw new Error(`Invalid arguments for ${name}: ${z.prettifyError(parsed.error)}`);
  const result = await tool.handler(parsed.data, OWN_THREAD_CALL);
  if (result.isError) throw new Error(result.content.map((block) => (block.type === "text" ? block.text : "")).join("\n") || `${name} failed`);
  return { content: result.content.map(toolContent) };
}

/** An image goes the way OpenCode passes an MCP server's image on: a file part with a data URI. */
function toolContent(block: RuntimeToolContent): Record<string, unknown> {
  return block.type === "text"
    ? { type: "text", text: block.text }
    : { type: "file", uri: `data:${block.mimeType};base64,${block.data}`, mime: block.mimeType };
}

/** A directory as a key: links resolved when it exists, so that OpenCode's spelling and Tomo's meet. */
function directoryKey(directory: string): string {
  try { return realpathSync(directory); } catch { return resolve(directory); }
}

export interface TomoPluginOptions {
  /** The redactor of tool results, for tests. The credential broker's known values unless given. */
  redact?: OutputRedactor;
}

export function tomoPlugin(bindings: SessionBindings, options: TomoPluginOptions = {}): TomoPlugin {
  // The last run of `setup` per location: its activation, or the error it ended with.
  const locations = new Map<string, Activation | { error: unknown }>();
  const waiters = new Set<() => void>();
  const changed = (): void => { for (const waiter of [...waiters]) waiter(); };
  const live = (directory: string): boolean => {
    const state = locations.get(directoryKey(directory));
    return state !== undefined && "armed" in state && state.armed;
  };

  return {
    id: OPENCODE_PLUGIN_ID,
    live,
    whenLive(directory, timeoutMs = 30_000) {
      return new Promise((done, fail) => {
        const settled = (): boolean => {
          const state = locations.get(directoryKey(directory));
          if (state === undefined) return false;
          if ("error" in state) fail(new Error("Tomo's OpenCode plugin failed to set up", { cause: state.error }));
          else if (state.armed) done();
          else return false;
          return true;
        };
        if (settled()) return;
        const waiter = (): void => {
          if (!settled()) return;
          clearTimeout(timer);
          waiters.delete(waiter);
        };
        const timer = setTimeout(() => {
          waiters.delete(waiter);
          fail(new Error(`Tomo's OpenCode plugin was not set up for ${directory} within ${timeoutMs} ms`));
        }, timeoutMs);
        timer.unref?.();
        waiters.add(waiter);
      });
    },
    async setup(ctx) {
      const directory = directoryKey(typeof ctx.location?.directory === "string" ? ctx.location.directory : "");
      // Every hook of this run acts only while the run is armed: after all of them are in, until OpenCode takes them out.
      const activation: Activation = { armed: false, approved: new Map() };
      let toolsFailed = false;
      const disarm = (): void => {
        activation.armed = false;
        activation.approved.clear();
        if (locations.get(directory) === activation) locations.delete(directory);
        changed();
      };
      try {
        // The gate first: nothing that can fail runs before it is in place.
        await ctx.tool.hook("execute.before", gateHook(bindings, activation));
        await ctx.session.hook("context", contextHook(bindings));
        await ctx.session.hook("compaction", compactionTripwire());
        await ctx.session.hook("generate", generateHook(bindings));
        await ctx.shell.hook("create.before", shellHook(bindings));
        await ctx.permission.hook("evaluate", permissionHook(bindings, activation));
        await ctx.session.hook("title", titleHook(bindings));
        await ctx.tool.hook("execute.after", afterHook(bindings, activation, options.redact ?? redactKnownCredentials));
        await ctx.tool.transform((editor) => {
          // A throw from here makes OpenCode take the whole plugin out, later and without a word to Tomo: disarm instead.
          try {
            editor.namespace({ name: HOST_NAMESPACE, description: "Tomo's own tools." });
            for (const tool of bindings.catalog()) {
              editor.add({
                name: tool.name,
                description: tool.description,
                input: convertedSchema(tool),
                // A tool of its own in the model's list, never one behind Code Mode's `execute`.
                options: { namespace: HOST_NAMESPACE, codemode: false },
                execute: (input: unknown, context: { sessionID?: unknown } | undefined) => runHostTool(bindings, tool.name, input, context?.sessionID),
              });
            }
          } catch (err) {
            log.error({ err, directory }, "OpenCode: Tomo's tools could not be registered; nothing is permitted here");
            toolsFailed = true;
            disarm();
            locations.set(directory, { error: err });
            changed();
          }
        });
        // OpenCode may run the tools callback at once or only when it first needs the tools.
        if (!toolsFailed) {
          activation.armed = true;
          locations.set(directory, activation);
        }
        changed();
        return disarm;
      } catch (err) {
        log.error({ err, directory }, "OpenCode: Tomo's plugin failed to set up");
        disarm();
        locations.set(directory, { error: err });
        changed();
        throw err;
      }
    },
  };
}
