/**
 * The reading the Claude CLI's local window check takes from a transcript
 * (src/lcm/stale-usage.ts says what it is for): the newest assistant message
 * with a real non-zero `usage`, without the estimate the CLI adds after it.
 * Written apart from the cap's own readers, so a test of the cap does not
 * check it against itself.
 */

/** input + cache creation + cache read + output, as the CLI totals one reading (`EM`). */
function usageTotal(u: Record<string, unknown>): number {
  const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0);
  return n(u.input_tokens) + n(u.cache_creation_input_tokens) + n(u.cache_read_input_tokens) + n(u.output_tokens);
}

const inputSide = (u: Record<string, unknown>): number => usageTotal(u) - (typeof u.output_tokens === "number" ? u.output_tokens : 0);

/** The reading the CLI takes from one usage object: the last valid `iterations` entry, else the top level (`Q9`). */
function effectiveUsageTotal(u: Record<string, unknown>): number {
  const top = usageTotal(u);
  const its = u.iterations;
  if (top === 0 || !Array.isArray(its)) return top;
  for (let i = its.length - 1; i >= 0; i--) {
    const it = its[i] as Record<string, unknown> | null;
    if (!it || typeof it !== "object") continue;
    if (it.type === "advisor_message" || it.type === "compaction") continue;
    if ((it.type === "message" || it.type === "fallback_message") && inputSide(it) > 0) return usageTotal(it);
    return top;
  }
  return top;
}

/** The anchor reading; 0 after a compact boundary, undefined when there is none. */
export function cliAnchorUsage(events: readonly unknown[]): number | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i] as { type?: string; subtype?: string; message?: { model?: string; usage?: unknown }; isUnmetered?: boolean } | null;
    if (!e || typeof e !== "object") continue;
    if (e.type === "system" && e.subtype === "compact_boundary") return 0;
    if (e.type !== "assistant" || !e.message || !("usage" in e.message)) continue;
    if (e.message.model === "<synthetic>" || e.isUnmetered === true) continue;
    const u = e.message.usage as Record<string, unknown> | null | undefined;
    if (!u || typeof u !== "object") continue;
    if (inputSide(u) <= 0) continue;
    return effectiveUsageTotal(u);
  }
  return undefined;
}
