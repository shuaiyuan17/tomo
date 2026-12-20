/**
 * The high-context spawn gate: at `lcm.blockSpawnAtPct` context use, a new
 * background subagent is refused, since the rollup gate defers a compact while
 * any runs and a session that keeps starting them would never compact. Every
 * session type; on one lcm does not compact, the refusal says so, and an SDK
 * compact lifts it at once (LiveSession.compactedSinceLastResult). Not touched:
 * SendMessage, a foreground Agent call, other tools, running agents. The
 * reading is the nudger's (`lastResult`, estimates unknown); no latch.
 */

import type { ToolCall } from "../runtime/tool-gate.js";

/** Tool names the SDK uses for a subagent launch (`Task` is the older name). */
export const SUBAGENT_TOOLS: ReadonlySet<string> = new Set(["Agent", "Task"]);

/** Tools that only ever start background work, whatever their input says. */
export const ALWAYS_BACKGROUND_TOOLS: ReadonlySet<string> = new Set(["Monitor"]);

/**
 * Does this Agent/Task call start a subagent that runs in the background? The
 * SDK's Agent tool runs in the background by default: only an explicit
 * `run_in_background: false` keeps it in the foreground, and remote isolation
 * is always background.
 */
export function agentRunsInBackground(toolInput: unknown): boolean {
  if (toolInput === null || typeof toolInput !== "object") return true;
  const input = toolInput as { run_in_background?: unknown; isolation?: unknown };
  if (input.isolation === "remote") return true;
  return input.run_in_background !== false;
}

/** Is this call the launch of a new background subagent? What the gate asks, of any runtime's call. */
export function isBackgroundSubagentLaunch(call: ToolCall): boolean {
  return call.kind === "subagent" && call.background;
}

/**
 * {@link isBackgroundSubagentLaunch} on a Claude tool's raw name and input.
 * Not through `claudeToolCall`: the adapter (claude-tool-call.ts) imports
 * `SUBAGENT_TOOLS` and `agentRunsInBackground` from here, so both give the same
 * answer, and importing it back would be a cycle.
 */
export function launchesBackgroundSubagent(toolName: string, toolInput: unknown): boolean {
  return SUBAGENT_TOOLS.has(toolName) && agentRunsInBackground(toolInput);
}

/** The context reading the gate looks at: the nudger's QueryResult fields. */
export interface ContextReading {
  contextUsed: number;
  contextMax: number;
  contextEstimated?: boolean;
}

/** Is `pct` an active threshold? 0 and 100 (and anything outside) mean off. */
export function spawnGateEnabled(pct: number): boolean {
  return Number.isFinite(pct) && pct > 0 && pct < 100;
}

/** The refusal the model reads (English, like every tool result: src/i18n/AGENTS.md). */
function spawnGateMessage(pct: number, lcmManaged = true): string {
  const first = lcmManaged
    ? "compact first (lcm compact / daily rollup), then start new background agents"
    : "no new background agents until this session is compacted";
  return `Context is at ${pct}%: ${first}. ` +
    "Agents already running are unaffected; SendMessage to them, and a foreground agent (run_in_background: false), still work.";
}

/**
 * Why a new background subagent must be refused right now, or null. Unknown
 * usage (no reading yet, no window, an estimated reading) never blocks.
 */
export function spawnDenial(reading: ContextReading | null | undefined, blockAtPct: number, lcmManaged = true): string | null {
  if (!spawnGateEnabled(blockAtPct)) return null;
  if (!reading || !(reading.contextMax > 0) || reading.contextEstimated) return null;
  const usedFrac = reading.contextUsed / reading.contextMax;
  if (usedFrac < blockAtPct / 100) return null;
  return spawnGateMessage(Math.round(usedFrac * 100), lcmManaged);
}

/**
 * PostCompact hook: the SDK just compacted this session, so the gate's last
 * reading is stale. A hook rather than only the `compact_boundary` stream
 * event: the CLI awaits its hooks, so this lands before any later tool call's
 * PreToolUse decision, while the stream event can still be queued behind block
 * delivery.
 */
export function compactedHooks(onCompacted: () => void) {
  return {
    PostCompact: [{
      hooks: [async () => {
        onCompacted();
        return {};
      }],
    }],
  };
}
