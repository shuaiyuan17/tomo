/**
 * A session's tool gates as a list, for a runtime that is not Claude.
 *
 * The list is not built here. `installedHooks` (sdk-options.ts) stays the one
 * place that decides which guards a session gets and in what order; this
 * reads the gate behind each of its `PreToolUse` entries (`gateBehind`,
 * claude-tool-call.ts). So another runtime is handed the same gate closures,
 * in the same order, under the same names, and a guard added to
 * `installedHooks` is on both runtimes without a second list to keep in step.
 */
import type { NamedGate } from "../runtime/tool-gate.js";
import { gateBehind } from "./claude-tool-call.js";
import { installedHooks, type BuildHooksArgs, type InstalledHooks } from "./sdk-options.js";

export type { NamedGate };

/**
 * The gates `installedHooks(args)` installs, in its order (the private-memory
 * gate last, which `installedHooks` itself asserts). The entries that are not
 * gates (redaction, the nudge, the compact mark) are left out: they are
 * Claude hooks of other events, and a runtime that needs what they do does it
 * its own way.
 *
 * A `PreToolUse` entry with no gate behind it throws: it would be a guard the
 * Claude path has and this list silently lacks. Every guard is made with
 * `asPreToolUseHook`, so today there is none.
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
