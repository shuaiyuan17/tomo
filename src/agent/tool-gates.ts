/**
 * A session's tool gates as a list for a non-Claude runtime, read off
 * `installedHooks` (`gateBehind`), which stays the one place deciding guards
 * and order, so both runtimes get the same closures.
 */
import type { NamedGate } from "../runtime/tool-gate.js";
import { gateBehind } from "./claude-tool-call.js";
import { installedHooks, type BuildHooksArgs, type InstalledHooks } from "./sdk-options.js";

export type { NamedGate };

/**
 * The gates `installedHooks(args)` installs, in order (private-memory last).
 * Non-gate hooks are left out. A `PreToolUse` entry with no gate behind it
 * throws: it would be a guard this list silently lacks.
 */
export function sessionToolGates(args: BuildHooksArgs): NamedGate[] {
  return gatesOf(installedHooks(args));
}

/** The gates of a list of installed hooks, order kept. Exported for tests. */
export function gatesOf(installed: readonly InstalledHooks[]): NamedGate[] {
  const gates: NamedGate[] = [];
  for (const entry of installed) {
    if (!("PreToolUse" in entry.hooks)) continue;
    const behind = gateBehind(entry.hooks);
    if (!behind) {
      throw new Error(`The "${entry.name}" hook is a PreToolUse entry that was not made with asPreToolUseHook, so it has no gate to hand to another runtime`);
    }
    gates.push({ name: entry.name, gate: behind.gate, ...(behind.matcher !== undefined ? { matcher: behind.matcher } : {}) });
  }
  return gates;
}
