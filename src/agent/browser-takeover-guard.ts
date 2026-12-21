// PreToolUse guard: while the owner operates a browser tab (browser takeover), no agent drives ego.
import { log } from "../logger.js";
import { ALLOW, deny, type ToolGate } from "../runtime/tool-gate.js";
import { asPreToolUseHook } from "./claude-tool-call.js";

/** `ego-browser` as a word anywhere in the command: a path to it, a pipe into it, a subshell. */
const EGO = /(?:^|[^\w-])ego-browser(?![\w-])/;

/**
 * Refuses a shell call naming `ego-browser` while `denial()` gives a reason,
 * on every session: a navigation, a new page or a focus change could send the
 * owner's typing (a password) somewhere else. A text filter, deny-only.
 */
export function browserTakeoverGate(sessionKey: string | undefined, denial: () => string | null): ToolGate {
  return (call) => {
    if (call.kind !== "shell" || call.command === undefined || !EGO.test(call.command)) return ALLOW;
    const reason = denial();
    if (!reason) return ALLOW;
    log.info({ key: sessionKey }, "Refused a browser command during a browser takeover");
    return deny(reason);
  };
}

/** {@link browserTakeoverGate} as the PreToolUse hook. */
export function browserTakeoverGuardHooks(sessionKey: string | undefined, denial: () => string | null) {
  return asPreToolUseHook(browserTakeoverGate(sessionKey, denial));
}
