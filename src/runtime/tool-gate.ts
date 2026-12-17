/**
 * A tool call and a guard's answer to it, in shapes of tomo's own: what a
 * guard judges before a runtime runs a tool, whichever runtime that is. No
 * SDK import and nothing from src/agent, like the rest of this folder. A
 * runtime's adapter builds the `ToolCall` and turns the `GateDecision` back
 * into its own reply (for Claude: `agent/claude-tool-call.ts`, a PreToolUse
 * hook).
 *
 * A call carries what the runtime sent, verbatim, and next to it the few
 * fields the guards read, normalized by `kind`.
 *
 * WHY `name` AND `input` STAY ON THE CALL. The normalized fields are not
 * enough for a guard:
 * - a rewrite hands back the COMPLETE input, so the guard that wraps a shell
 *   command copies every other field of the original;
 * - when a guard's own judgement throws, it falls back to a text search over
 *   the raw input, and denies only a call that names what it protects;
 * - a tool no kind describes is still scanned by field name (a secrets list
 *   applies to any tool that names a path);
 * - some rules are about one tool by name, and log lines and refusals name
 *   the tool as the model knows it.
 *
 * NEVER COERCED. A normalized field is set only when the raw value already
 * has the expected type: a string field from a string, `background` from the
 * runtime's own flag. An input that is not an object, or a field of another
 * type, still gives a call, with those fields undefined and `input` as it
 * came. Each guard decides what a malformed call means; the adapter never
 * decides for it by making one look well-formed. An empty string is a string
 * and stays one.
 */

/**
 * Which agent made a call, as far as the runtime said. `agentId` is set
 * exactly when a subagent made it; a caller with only `agentType` is the
 * session's own thread in a session that runs as that agent type.
 */
export interface ToolCaller {
  /** The runtime's id for the subagent. Absent on the session's own thread. */
  agentId?: string;
  /** The agent type (which profile applies), when the runtime gave one. */
  agentType?: string;
}

/**
 * What a call does, with the fields the guards read. Paths, patterns and
 * commands are as spelled by the model: not expanded, not resolved.
 *
 * - `shell`: a command line (the Bash guards tokenize it; the sandbox wraps it).
 * - `read`: reads one named file.
 * - `write`: writes one named file, whether it creates, edits or patches it.
 *   One kind, because every guard bars the write tools as one set.
 * - `glob`: finds files by `pattern` under `path`; an absolute pattern names
 *   its own root, so the search guards need both.
 * - `grep`: searches file contents under `path`, in the files `glob` selects.
 *   Its search expression is not a field: no guard judges it as one.
 * - `list`: lists the directory `path`.
 * - `subagent`: starts a subagent. Whether it outlives the turn is the call's
 *   `background`.
 * - `mcp`: a tool of an MCP server, split into the server and the tool.
 * - `other`: everything else. A guard that cares matches on `name`.
 */
export type ToolCallKind =
  | { kind: "shell"; command?: string }
  | { kind: "read"; path?: string }
  | { kind: "write"; path?: string }
  | { kind: "glob"; pattern?: string; path?: string }
  | { kind: "grep"; path?: string; glob?: string }
  | { kind: "list"; path?: string }
  | { kind: "subagent" }
  | { kind: "mcp"; server: string; tool: string }
  | { kind: "other" };

/** One tool call a runtime is about to run. */
export type ToolCall = {
  /** The runtime's id of this call, when it gave one. */
  callId?: string;
  /** The runtime's own name for the tool, verbatim. */
  name: string;
  /** The runtime's own input, verbatim: the same value, never a copy. */
  input: unknown;
  /**
   * The call asks to keep running after it returns. On every kind: a runtime
   * may let any tool run in the background, and a pending compact refuses all
   * of them. For a `subagent` it is the runtime's default when the call does
   * not say.
   */
  background: boolean;
  /** Set when the runtime named an agent; a subagent's call has `caller.agentId`. */
  caller?: ToolCaller;
} & ToolCallKind;

/**
 * A guard's answer. `rewrite` is the complete replacement input, in the
 * runtime's own shape (built from `call.input`). Allowing with a rewrite
 * neither approves the call nor silences the other gates: a refusal from any
 * of them still wins.
 */
export type GateDecision =
  | { allow: true; rewrite?: unknown }
  | { allow: false; reason: string };

/** A guard over one tool call. A gate that throws refuses the call (the adapter fails closed). */
export type ToolGate = (call: ToolCall) => GateDecision | Promise<GateDecision>;

/** The call goes through as it is. */
export const ALLOW: GateDecision = Object.freeze({ allow: true });

/** Refuse the call; the model reads `reason`. */
export function deny(reason: string): GateDecision {
  return { allow: false, reason };
}

/**
 * One gate of a session's ordered list, with the name the list knows it by
 * (`agent/tool-gates.ts`). `matcher`, when set, is the one tool name the gate
 * was written for: it judges calls of that name and no other.
 *
 * That name is a CLAUDE tool name (`SendMessage`), as are the names some
 * gates compare `call.name` with. On another runtime's calls a matcher gate
 * is therefore never asked and a by-name rule never fires. That is safe only
 * while that runtime's adapter refuses, by default, every tool that does
 * what those Claude tools do (runtime/opencode/tool-call.ts refuses
 * subagents, messaging between agents and anything it does not name).
 */
export interface NamedGate {
  name: string;
  gate: ToolGate;
  matcher?: string;
}

/**
 * Several gates as one, for a runtime that asks once per call. The rules are
 * the Claude CLI's own for several PreToolUse hooks, so a list of gates
 * decides the same whichever runtime asks. They are taken from what tomo
 * already depends on and pins: every hook is run and their answers combined,
 * "a refusal from any wins, the last `updatedInput` is kept"
 * (`installedHooks` and `assertPrivateMemoryGateLast` in
 * agent/sdk-options.ts, the private-memory guard's place at the end of that
 * list, tests/tool-gate-order.test.ts).
 *
 * 1. EVERY GATE JUDGES THE ORIGINAL CALL. No gate sees another's rewrite, and
 *    every gate is asked, in list order, even after one has refused (a gate
 *    may keep a record of what it was asked).
 * 2. ANY REFUSAL WINS, whatever the others answered and wherever it stands in
 *    the list. The reason is the FIRST refusal's, in list order.
 * 3. THE LAST REWRITE IS KEPT, whole: rewrites are never merged, and an
 *    earlier one is dropped without a word. A list with more than one
 *    rewriting gate must therefore put the one that matters last, as
 *    `installedHooks` does for the sandbox wrap.
 * 4. A GATE THAT THROWS (or rejects) REFUSES, as a hook entry with
 *    `onFailure: "block"` does. So does a gate whose rewrite is not an object
 *    (`claudeHookOutput` throws on one), or whose answer is not a decision.
 *    `onGateError` hears the error (what it throws itself is dropped); the
 *    model reads a fixed line, never the error's text.
 *
 * A gate with a `matcher` is asked only about a call whose `name` equals it
 * (the CLI runs a hook entry with a matcher for that tool only). The
 * comparison is plain equality: tomo's matchers are single tool names.
 *
 * An empty list allows every call: what that means for a session is its
 * caller's to decide before it composes nothing.
 */
export function composeGates(
  gates: readonly NamedGate[],
  options: { onGateError?: (name: string, err: unknown) => void } = {},
): ToolGate {
  const list = [...gates];
  return async (call) => {
    let refusal: string | undefined;
    let rewrite: unknown;
    const refuse = (reason: string) => { refusal ??= reason; };
    for (const { name, gate, matcher } of list) {
      if (matcher !== undefined && matcher !== call.name) continue;
      try {
        const decision = await gate(call);
        if (decision === null || typeof decision !== "object" || typeof decision.allow !== "boolean") {
          throw new TypeError("A tool gate must answer with a decision");
        }
        if (!decision.allow) {
          if (typeof decision.reason !== "string") throw new TypeError("A tool gate's refusal must carry a reason");
          refuse(decision.reason);
          continue;
        }
        if (decision.rewrite === undefined) continue;
        if (decision.rewrite === null || typeof decision.rewrite !== "object" || Array.isArray(decision.rewrite)) {
          throw new TypeError("A tool gate's rewrite must be the complete input object");
        }
        rewrite = decision.rewrite;
      } catch (err) {
        refuse(gateFailureReason(name));
        // The listener is for a log line: it cannot undo the refusal or stop the gates after this one.
        try { options.onGateError?.(name, err); } catch { /* refused already */ }
      }
    }
    if (refusal !== undefined) return deny(refusal);
    return rewrite === undefined ? ALLOW : { allow: true, rewrite };
  };
}

/** What the model reads when a gate could not judge a call. */
export function gateFailureReason(name: string): string {
  return `This call was refused: the "${name}" check on it failed to run.`;
}
