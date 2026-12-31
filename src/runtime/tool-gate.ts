/**
 * A tool call and a guard's answer to it in Tomo's own shapes, whichever
 * runtime runs the tool; no SDK import. Each runtime's adapter builds the
 * `ToolCall` and turns the `GateDecision` back into its own reply.
 *
 * A call keeps the runtime's `name` and `input` verbatim beside the normalized
 * fields: a rewrite must copy every other field, a guard whose judgement
 * throws falls back to a text search of the raw input, unknown tools are
 * scanned by field name, and refusals name the tool as the model knows it.
 * A normalized field is never coerced: it is set only from a raw value of the
 * expected type, so a malformed call still arrives, with those fields
 * undefined, and each guard decides what it means.
 */

/** `agentId` is set exactly when a subagent made the call; `agentType` alone is the session's own thread running as that agent type. */
export interface ToolCaller {
  /** The runtime's id for the subagent. Absent on the session's own thread. */
  agentId?: string;
  /** The agent type (which profile applies), when the runtime gave one. */
  agentType?: string;
}

/**
 * What a call does, with the fields the guards read, spelled as the model
 * wrote them (not expanded or resolved). `write` covers create, edit and
 * patch: every guard bars the write tools as one set. `glob` needs `pattern`
 * and `path` because an absolute pattern names its own root. A guard that
 * cares about an `other` call matches on `name`.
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
  /** On every kind (a pending compact refuses any background call); for a `subagent`, the runtime's default when the call does not say. */
  background: boolean;
  /** Set when the runtime named an agent; a subagent's call has `caller.agentId`. */
  caller?: ToolCaller;
  /** Aborted when the runtime takes the call back while a gate still judges it. Not every runtime says. */
  signal?: AbortSignal;
} & ToolCallKind;

/** `rewrite` is the complete replacement input in the runtime's shape; a refusal from any other gate still wins. */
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
 * `matcher` is the one tool name the gate judges. Matchers and by-name rules
 * use Claude tool names (`SendMessage`), so on another runtime they never
 * fire: safe only while that runtime's adapter refuses by default every tool
 * that does what those Claude tools do (runtime/opencode/tool-call.ts).
 */
export interface NamedGate {
  name: string;
  gate: ToolGate;
  matcher?: string;
}

/**
 * Several gates as one, by the Claude CLI's rules for several PreToolUse hooks
 * (agent/sdk-options.ts `installedHooks`; tests/tool-gate-order.test.ts), so a
 * list decides the same whichever runtime asks:
 * 1. Every gate judges the original call and is asked, in order, even after a
 *    refusal (a gate may keep a record of what it was asked).
 * 2. Any refusal wins; the reason is the first refusal's.
 * 3. The last rewrite is kept whole and earlier ones dropped, so the rewrite
 *    that matters (the sandbox wrap) goes last.
 * 4. A gate that throws, rewrites to a non-object or answers a non-decision
 *    refuses; `onGateError` hears the error, the model reads a fixed line.
 * A `matcher` gate is asked only when `name` equals it. An empty list allows
 * every call: the caller decides what that means before composing nothing.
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
