/**
 * Tomo's plugin in the embedded OpenCode host: the one place OpenCode asks
 * Tomo anything. A plugin is registered once for the host, and a host runs
 * many sessions, so everything here is looked up by OpenCode's session id in
 * `SessionBindings`: a session Tomo did not bind gets no tool, no prompt and
 * no shell.
 *
 * What it registers (names and shapes read from `@opencode/plugin` 2.5.1;
 * tests/opencode-plugin-contract.test.ts holds them against the real package,
 * because a hook registered under a name OpenCode does not know is accepted
 * and then never called):
 *
 * - `tool execute.before`: the gate. The only hook whose throw OpenCode
 *   documents as refusing the call, so every refusal is made here and every
 *   branch refuses on doubt. See `judge`, and "No gate, no tool" below.
 * - `tool` transform: Tomo's own tools under the `tomo-internal` namespace,
 *   outside Code Mode. One catalog for the host; each call runs the handler of
 *   the calling session's binding.
 * - `session context`: before every model call of a turn, the system prompt
 *   is replaced by the binding's (OpenCode's own prompt goes with it) and the
 *   tools the binding does not list are taken out of what the model is
 *   offered. The messages are the binding's view of the stored history
 *   (`view`: summary blocks and pruned tool results, context-view.ts), when
 *   it has one. It does not remove what OpenCode put into the messages: see
 *   "Instruction files" below.
 * - `session compaction`: a tripwire. The host runs with OpenCode's own
 *   compaction off (host.ts), so nothing should ask; a request that comes
 *   anyway is logged and refused, never answered by a summary written with
 *   OpenCode's prompt.
 * - `session generate`: a one-off model call outside a conversation, which
 *   the context hook does not see. Only a binding that says what such a call
 *   is told (`generateSystem`: the forced-compaction summarizer) gets one,
 *   with no tool; for every other session it is refused.
 * - `shell create.before`: the command starts from the binding's environment,
 *   not the daemon's, in a POSIX shell, and its timeout is taken off. See
 *   "Shell timeout".
 * - `permission evaluate`: the only thing that ever permits a tool. See "No
 *   gate, no tool".
 * - `session title`: a fixed title, so no model call is made for one.
 * - `tool execute.after`: known credential values are taken out of the
 *   result before the model and the database get it (`redactAfter`), and a
 *   tripwire: see "Shell timeout".
 *
 * Hygiene and guard are kept apart. Only the gate is relied on to refuse.
 * The other hooks throw on a session they do not know too, and in 2.5.1 that
 * fails the model call or the command, but OpenCode does not promise it.
 *
 * No gate, no tool. OpenCode sets a plugin up once per location (directory),
 * when the location is first used and again when it is reloaded or was
 * unloaded for being idle. When `setup` throws, or a `transform` callback
 * throws later, it logs a line, takes every hook of that plugin back out and
 * runs the location without it: no gate, its own system prompt, the daemon's
 * environment. So "the gate refuses" cannot be what keeps a tool from
 * running. What does:
 * - a session's permission rules never say `allow`. They deny everything and
 *   then put the session's tools at `ask` (`bindingPermissions`);
 * - the only thing that turns an `ask` into an `allow` is this plugin's
 *   permission hook, and it does so for one call at a time: the call the
 *   gate hook has just approved (same session, message and call id), on a
 *   location whose setup ran to its end, for an action the binding lists;
 * - so with the plugin gone, or half set up, a tool call that asks for a
 *   permission before it acts stops at a question nobody answers and does
 *   not run. The event pump answers it with a rejection and tells the
 *   session (`unguarded`), which ends the turn. That covers what a tool can
 *   do, not every start of a shell: a `shell` line with no command in it
 *   (`X=1`, a bare comment) asks nothing, and OpenCode starts a shell for it
 *   without a question. It runs no program.
 * `live(directory)` says whether a location's hooks are in place, for a
 * session to check before it prompts; it is a courtesy, not the guard.
 *
 * Instruction files. After a successful `read`, OpenCode looks for
 * `AGENTS.md` in the directory of the file (the directory itself, for a read
 * of one) and in each one above it, up to but not including the session's
 * directory, and puts what it finds into the conversation as a user message
 * that stays for later turns. It follows symlinks and asks nobody. The gate
 * therefore mirrors that walk (`instructionFiles`, from
 * `SessionInstructions.discover` in 2.5.1) and puts every file it would load
 * to the gates as a `read` of its own, with the link's target when it is one:
 * a refusal of any refuses the whole read. The contract test fails when
 * OpenCode loads a file that was not asked about.
 * That is a look before the read, and a file can appear, or a link be turned,
 * between the look and OpenCode's own. So the context hook looks again, at
 * what was in fact loaded: OpenCode marks such a message with the paths it
 * came from, and before every model call each marked message is kept only if
 * the gates allow a read of every one of its paths (and of what a link points
 * at now). What is left open is a link turned after OpenCode read through it
 * and before the next model call. A binding may also ask for all of those
 * messages to be dropped (`stripInstructions`), which closes that too: a
 * group's session does, and a `dm:` session on a turn that is not its own
 * audience. Such a binding is not asked about the files before the read
 * either, since nothing loaded reaches a model call.
 *
 * Shell timeout. OpenCode's `shell` tool does not stop a foreground command
 * at its `timeout` (two minutes when the call names none): it moves it to the
 * background, tells the model so, and wakes the session with a message when
 * the command ends, long after the turn. A Tomo session on OpenCode has no
 * background work (the manager neither waits for it nor stops it), and
 * refusing `background: true` does not prevent this. 2.5.1 has no option for
 * it. What it has: the tool reads the timeout back from the `create.before`
 * event after the plugins ran, and waits without a limit when it is 0. So the
 * hook sets it to 0: a command runs until it exits or the turn is
 * interrupted, which kills it. Bounding a turn is the session's job (its
 * inactivity timeout), as it is for any tool that hangs. The model is told:
 * the context hook takes `timeout` and `background` out of the tool's schema
 * and says so in its description. `execute.after` reports a `shell` result
 * that still came back as running to the binding, which must stop it.
 */
import { existsSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { z } from "zod";
import { isRecord } from "../../is-record.js";
import { log } from "../../logger.js";
import { composeGates, type NamedGate, type ToolCall, type ToolGate } from "../tool-gate.js";
import type { RuntimeTool, RuntimeToolContent } from "../types.js";
import { INSTRUCTION_FILES, sessionPermissions, type PermissionRule } from "./host.js";
import { OPENCODE_HOME_ENV } from "./load.js";
import { droppedRead, readAsOnDisk } from "./read-target.js";
import { OUTPUT_WITHHELD, redactKnownCredentials, type OutputRedactor } from "./redact.js";
import { HOST_TOOL_SERVER, opencodeToolCalls } from "./tool-call.js";

export const OPENCODE_PLUGIN_ID = "tomo-host";

/** The namespace Tomo's tools are registered under: OpenCode names each `tomo-internal_<name>`. */
export const HOST_NAMESPACE = HOST_TOOL_SERVER;
const HOST_PREFIX = `${HOST_NAMESPACE.replaceAll(".", "_")}_`;

/**
 * A variable of the environment a session's shell starts from, naming the
 * session. The `create.before` event carries the command and its environment
 * but not its session, so this is how the hook finds the binding
 * (`sessionShellVariables`). It is not passed on to the command.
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
  /** This turn may use no tool at all (a turn that is not the session's own audience). */
  barred(): boolean;
  /** The complete environment of the session's shell commands. */
  shellEnv(): Record<string, string>;
  /**
   * Take known credential values out of every tool result (the credential
   * broker is on). False passes results on as they are: with the broker off
   * the redactor holds no value and never becomes ready.
   */
  redactOutput(): boolean;
  /**
   * True lets a call the gates approved reach outside the session's project:
   * OpenCode's `external_directory` question is then answered for that call
   * like the tool's own (see `bindingActions`). Absent or false, it is denied.
   */
  outsideWorkspace?(): boolean;
  /**
   * A `shell` command was left running in the background after all (the
   * shell hook did not hold; see "Shell timeout" in this file's header). The
   * job to cancel has this id (`experimental.job.cancel`). Cancelling it
   * kills the command, and OpenCode then tells the session so, which starts
   * an execution nobody prompted: the session must expect that one.
   */
  backgroundShell(shellID: string): void;
  /** The session's title in OpenCode's own list. */
  readonly title?: string;
  /**
   * True drops the instruction files OpenCode loaded after a `read` (see
   * "Instruction files" in the header) from every model call. The gates were asked about each
   * of them either way; this is for a session that must not take
   * instructions from a file at all.
   */
  stripInstructions?(): boolean;
  /**
   * The messages a model call of this session is sent, from the ones
   * OpenCode built from its stored history (and the call's system parts and
   * tools, for an estimate of its size). Throws when it cannot say: the model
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
 * OpenCode's action for a path outside the session's project (the git
 * worktree around its directory, else the directory): its file tools ask it
 * for such a path, and `shell` for a command line it cannot work the paths
 * out of. Like every action it is only ever at `ask`, and only for a binding
 * that says `outsideWorkspace`: the question is answered for the one call the
 * gates have just approved, which they judged with the path or the command
 * the model gave.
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

/**
 * The rule list to create a binding's session with: everything denied, then
 * its built-in tools and Tomo's own namespace at `ask`. Never `allow`: see "No
 * gate, no tool" in this file's header.
 */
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
 * A hook's event reaches its callback as `unknown`: `@opencode/plugin` types
 * them, but it is not a dependency. Each callback checks it is an object and
 * reads it as one of the shapes below: the fields it reads and writes, under
 * the names 2.5.1 gives them, each checked where it is read.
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
  /**
   * Resolves once `directory` is live (OpenCode runs `setup` when a location
   * is first used, not when the host is created). Rejects when its setup
   * failed, or after `timeoutMs`.
   */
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
 * One tool call, judged. Refuses when:
 * - the session has no binding (a subagent's child session has none);
 * - the call comes from Code Mode (`codemode` is anything but false);
 * - the turn is barred from tools;
 * - the tool is not one the binding lists;
 * - the adapter has no translation for the call (tool-call.ts refuses by default);
 * - a path in it starts with `~` (OpenCode expands that to its own home
 *   folder, which is not the one the gates would judge);
 * - the call asks to run in the background;
 * - the binding has no gates (an empty list would allow everything);
 * - any gate refuses any of the calls it translates to (for a `read`, the
 *   half that matches what is on disk: `readAsOnDisk`, refused in the read
 *   half's words), or, for a `read` of a binding that keeps instruction
 *   files, the read of one OpenCode would load after it (`instructionFiles`);
 * - it is a `read` of a path that does not exist (`missingRead`);
 * - a gate rewrites a call that is judged as several (a patch of several
 *   files; a `read` of a path that could not be looked at, which is a read
 *   and a listing), or rewrites it into something the adapter would refuse
 *   or a background call.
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
  // Every call is judged, even after one was refused: a gate may keep a record of what it was asked.
  let refusal: string | undefined;
  let rewrite: unknown;
  for (const call of judged) {
    const decision = await gate(call);
    if (!decision.allow) refusal ??= decision.reason;
    else if (decision.rewrite !== undefined) rewrite = decision.rewrite;
  }
  // A refused listing of a folder answers with the read's reason, as a file or a missing path would (read-target.ts).
  const unasked = refusal === undefined ? undefined : droppedRead(translated.calls, judged);
  if (unasked !== undefined) {
    const decision = await gate(unasked);
    if (!decision.allow) refusal = decision.reason;
  }
  // What OpenCode will load into the conversation after this read is read
  // too, unless the binding drops every such file before any model call
  // (`stripInstructions`): then what is loaded is never sent, and a file the
  // session may not read must not refuse the read of one it may.
  if (tool === "read" && binding.stripInstructions?.() !== true) {
    refusal ??= await readsRefused(gate, instructionFiles(translated.calls, binding.workspaceDir), binding.workspaceDir);
  }
  if (refusal !== undefined) return refuse(refusal);
  // After the gates, so that a path they refuse is never answered with whether it exists.
  const missing = missingRead(tool, translated.calls, binding.workspaceDir);
  if (missing !== undefined) return refuse(missing);
  if (rewrite === undefined) return {};

  // A rewrite is one whole input; of several judgements each may have meant another.
  if (judged.length > 1) return refuse("This call was refused: a check needed to change it, and a call that is judged as several cannot be changed. For a patch, make one call per file.");
  // What runs is the rewrite, so it must still be a call this session may make.
  // It is not put to the gates again: every gate judges the call the model
  // made (composeGates, rule 1), as on the Claude path, and a rewrite is a
  // gate's own doing (the sandbox wrapping a command), not the model's.
  const rewritten = opencodeToolCalls(tool, rewrite, HOST_NAMESPACE, options);
  if ("refuse" in rewritten) return rewritten;
  if (rewritten.calls.some((call) => call.background)) return refuse(BACKGROUND_REFUSED);
  return { input: rewrite };
}

/**
 * Why a `read` is refused when it names nothing on disk. OpenCode's `read`
 * does not stop there: it reads the one sibling whose name differs only in
 * look-alike characters (a curly for a straight apostrophe), a file no gate
 * was asked about, and failing that lists similar names from the directory.
 * So a read of a missing path is refused here, before the tool runs. A relative path is
 * the workspace's, as it is for OpenCode (the session's directory) and the
 * guards (a path under `~` was refused before this).
 *
 * This is a look before the read, not a lock: a file removed by somebody else
 * between the two still falls through to the sibling. Group sessions run here
 * too (`runtimes.opencode.groups`), and most of their guards are over whole
 * directories, which that does not affect. The exception is the deny prefixes
 * in Tomo's home (`TOMO_HOME_DENY_PREFIXES`, agent/group-fs-policy.ts), single
 * files by name: a group turn can create or remove a file beside them only
 * when the workspace is Tomo's home (or contains it), and in that setup the
 * window between this look and the read is a known gap, not closed here.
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
 * The instruction files OpenCode would load after this `read` (see
 * "Instruction files" in the header), as absolute paths: each existing
 * `AGENTS.md` from the target's own directory upward, stopping before the
 * workspace (or any directory that holds it), never the target itself. Links
 * are followed the way OpenCode follows them: the walk starts from where the
 * target really is, and a file that is a link is listed with its target too.
 * Listing a file OpenCode then does not load costs nothing but a question.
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
 * The `execute.before` callback. It returns for a call that may run (with
 * `event.input` replaced on a rewrite) and throws for every other.
 * `event.tool` is never reassigned. A call it lets through is noted as
 * approved: that note is what the permission hook grants on.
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
 * The `context` callback: the binding's system prompt in place of OpenCode's,
 * only the binding's tools (none on a barred turn, whose every call the gate
 * refuses: offered, the model would only spend calls on refusals), and no
 * instruction file the gates would not let the session read.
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
      event.messages = await withoutUnreadableInstructions(binding, messages);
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
 * `messages` without the instruction files this session may not read (see
 * "Instruction files" in the header). OpenCode marks the message it made from
 * such files with `metadata.instruction.paths`; one is kept only when the
 * gates allow a read of each path and of what it resolves to now. All of
 * them go for a binding that asks (`stripInstructions`), and when the marker
 * is not in the shape this was written for.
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

/**
 * The shell a command runs in. OpenCode would take the daemon's `$SHELL`,
 * whatever that is; the line a guard hands back (the sandbox wrap) is written
 * for a POSIX shell.
 */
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
 * The `evaluate` callback: the one place a tool is permitted ("No gate, no
 * tool" in the header). `allow` only for a question about a tool call the
 * gate of this same run approved and that has not ended, in a session still
 * bound as it was then, for an action the binding lists. Everything else is
 * `deny`: nobody is there to answer a question.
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
 * The `execute.after` callback: tells the binding about a `shell` call that
 * came back still running, then takes known credential values out of the
 * result. Never throws: a throw here is a defect in OpenCode's eyes, not a
 * refusal, and the result would go on as it is. The tripwire reads the result
 * first, as the tool gave it.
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
 * Known credential values out of a tool's result, or out of its error. Fails
 * closed: an output that could not be checked (the redactor is not
 * ready, or it threw) is replaced by a fixed notice, never passed on. So is
 * the result or the error of a session with no binding: the gate refuses its
 * calls, so there should be none, and one that started while the session was
 * bound and ended after it closed is checked by nobody.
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
 * A tool's arguments as the JSON Schema OpenCode registers: the input side,
 * so an argument with a default is optional. What zod returns also carries a
 * hidden `~standard` validator, which OpenCode checks a registered tool's
 * arguments with: a copy would lose it, so registration takes this one.
 */
function convertedSchema(tool: RuntimeTool): unknown {
  return z.toJSONSchema(z.object(tool.inputSchema), { io: "input", unrepresentable: "any" });
}

/**
 * {@link convertedSchema} as plain JSON, for what the model is shown. The
 * context hook asks for every host tool before every model call, so the
 * conversion is done once per tool object (and again only if its shape is
 * replaced); each caller gets its own copy, since OpenCode owns what it is
 * handed and the cached one must stay as converted.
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
  const result = await tool.handler(parsed.data, undefined);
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
