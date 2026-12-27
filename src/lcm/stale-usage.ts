import { closeSync, existsSync, openSync } from "node:fs";
import { refuseIfReplaced, writeFileAtomicSync } from "../fs-utils.js";
import { getSdkSessionPath } from "../sessions/index.js";
import { isRawJsonlLine, parseJsonl, reportRawJsonlLines, serializeJsonlRecord } from "../jsonl.js";
import { log } from "../logger.js";
import { errorMessage } from "../error-text.js";
import { computeContextStatsFromEvents } from "./stats.js";
import {
  drainOldInodeAfterRename,
  readLateAppends,
  readWholeFileFromFd,
  type SdkEntry,
  type SdkEvent,
} from "./transcript-io.js";

/**
 * Before a turn the CLI checks the window locally: it takes the newest
 * assistant message with a real non-zero `usage` as the size of everything up
 * to it, adds an estimate of what follows, and over the limit refuses with
 * "Prompt is too long", no API call. A rewrite does not change that reading,
 * so forced compaction caps every reading above `ceiling` (original total kept
 * in `tomoUsageCapped`). Zeroing would not work: the CLI skips zeros to an
 * older, equally stale reading. Under-reading is safe (the API reply sets a
 * new anchor), so the ceiling is never above the harness's estimate.
 */

/** input + cache creation + cache read + output, as the CLI totals one reading (`EM`). */
function usageTotal(u: Record<string, unknown>): number {
  const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0);
  return n(u.input_tokens) + n(u.cache_creation_input_tokens) + n(u.cache_read_input_tokens) + n(u.output_tokens);
}

/** The reading the CLI takes from one usage object: the last valid `iterations` entry, else the top level (`Q9`). */
function effectiveUsageTotal(usage: unknown): number {
  if (usage === null || typeof usage !== "object") return 0;
  const u = usage as Record<string, unknown>;
  const top = usageTotal(u);
  const its = u.iterations;
  if (top === 0 || !Array.isArray(its)) return top;
  for (let i = its.length - 1; i >= 0; i--) {
    const it = its[i] as Record<string, unknown> | null;
    if (!it || typeof it !== "object") continue;
    if (it.type === "advisor_message" || it.type === "compaction") continue;
    if ((it.type === "message" || it.type === "fallback_message") && usageTotal(it) - (typeof it.output_tokens === "number" ? it.output_tokens : 0) > 0) {
      return usageTotal(it);
    }
    return top;
  }
  return top;
}

const SYNTHETIC_MODEL = "<synthetic>";

/** The anchor reading as described above, without the estimate after it; undefined when none. */
export function cliAnchorUsage(events: readonly unknown[]): number | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i] as { type?: string; subtype?: string; message?: { model?: string; usage?: unknown }; isUnmetered?: boolean } | null;
    if (!e || typeof e !== "object") continue;
    if (e.type === "system" && e.subtype === "compact_boundary") return 0;
    if (e.type !== "assistant" || !e.message || !("usage" in e.message)) continue;
    if (e.message.model === SYNTHETIC_MODEL || e.isUnmetered === true) continue;
    const u = e.message.usage as Record<string, unknown> | undefined;
    if (!u) continue;
    const inputSide = usageTotal(u) - (typeof u.output_tokens === "number" ? u.output_tokens : 0);
    if (inputSide <= 0) continue;
    return effectiveUsageTotal(u);
  }
  return undefined;
}

/** In place; returns how many changed. Raw lines untouched. */
export function capStaleUsage(entries: SdkEntry[], ceiling: number | ((index: number) => number), now: Date = new Date()): number {
  let changed = 0;
  for (const [i, e] of entries.entries()) {
    if (isRawJsonlLine(e)) continue;
    const cap = Math.max(2, Math.floor(typeof ceiling === "number" ? ceiling : ceiling(i)));
    if (e.type !== "assistant" || !e.message || typeof e.message !== "object") continue;
    const usage = (e.message as { usage?: unknown }).usage;
    if (usage === null || typeof usage !== "object") continue;
    const before = Math.max(effectiveUsageTotal(usage), usageTotal(usage as Record<string, unknown>));
    if (before <= cap) continue;
    const u = usage as Record<string, unknown>;
    const output = Math.min(typeof u.output_tokens === "number" && u.output_tokens >= 0 ? u.output_tokens : 0, Math.floor(cap / 2));
    const capped: Record<string, unknown> = {
      ...u,
      input_tokens: cap - output,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
      output_tokens: output,
    };
    delete capped.iterations;
    if (capped.cache_creation && typeof capped.cache_creation === "object") {
      capped.cache_creation = { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 0 };
    }
    entries[i] = {
      ...e,
      message: { ...(e.message as object), usage: capped } as unknown as typeof e.message,
      tomoUsageCapped: { from: before, to: cap, at: now.toISOString() },
    };
    changed++;
  }
  return changed;
}

interface UsageCeiling {
  overhead: number;
  scale?: number;
  max?: number;
}

export interface CapUsageResult {
  success: boolean;
  capped: number;
  error?: string;
}

/**
 * Per record: `overhead` plus `scale` times its own and its ancestors' content
 * (the size model of force-compact.ts), at most `max`: what the context really
 * held then; never a file-order sum (abandoned branches belong to no one
 * else's context). An unresolved ancestry gets Infinity: left
 * uncapped, never capped at a partial sum.
 */
function ceilingsThrough(entries: SdkEntry[], { overhead, scale = 1, max = Infinity }: UsageCeiling): (index: number) => number {
  type Rec = { uuid?: string; parentUuid?: string | null; type?: string; subtype?: string };
  const byUuid = new Map<string, Rec>();
  for (const e of entries) if (!isRawJsonlLine(e) && e.uuid) byUuid.set(e.uuid, e as Rec);
  const own = (e: Rec): number => {
    if (e.type === "user" || e.type === "assistant") return computeContextStatsFromEvents([e as never]).totalTokens;
    return 0;
  };
  const memo = new Map<string, number>();
  const through = (start: Rec): number => {
    // Iterative: a chain can be thousands of records long.
    const path: Rec[] = [];
    const onPath = new Set<string>();
    let base = 0;
    for (let e: Rec | undefined = start; e;) {
      if (e.type === "system" && e.subtype === "compact_boundary") break;
      if (e.uuid && memo.has(e.uuid)) { base = memo.get(e.uuid)!; break; }
      if (e.uuid) {
        // A cycle: what the CLI loads here is unknown, so no ceiling at all.
        if (onPath.has(e.uuid)) { base = Infinity; break; }
        onPath.add(e.uuid);
      }
      path.push(e);
      if (!e.uuid || !e.parentUuid) break; // a root
      const parent = byUuid.get(e.parentUuid);
      // A parent that is not in the file: the SDK may stitch something else
      // in its place, so a partial sum would be a ceiling too low to be safe.
      if (!parent) { base = Infinity; break; }
      e = parent;
    }
    let sum = base;
    for (const r of path.reverse()) {
      sum += own(r);
      if (r.uuid) memo.set(r.uuid, sum);
    }
    return sum;
  };
  return (i) => {
    const e = entries[i];
    if (!e || isRawJsonlLine(e)) return overhead;
    const content = through(e as Rec);
    return content === Infinity ? Infinity : Math.min(max, overhead + scale * content);
  };
}

/** As prune-tools (pinned snapshot, late appends spliced and capped, rename, drain). No trigger; nothing written when nothing to cap. */
export function capStaleUsageInFile(args: { sdkSessionId: string; sdkSessionsDir: string } & UsageCeiling): CapUsageResult {
  const path = getSdkSessionPath(args.sdkSessionId, args.sdkSessionsDir);
  if (!existsSync(path)) return { success: false, capped: 0, error: "Session file not found" };
  const fd = openSync(path, "r");
  try {
    const snapshot = readWholeFileFromFd(fd);
    const events: SdkEntry[] = parseJsonl<SdkEvent>(snapshot.text, { preserveUnparseable: true });
    reportRawJsonlLines(events, { sessionId: args.sdkSessionId, op: "cap-usage" });
    const { late, seenLateUuids, cursor, partial } = readLateAppends(fd, snapshot.size);
    if (partial) return { success: false, capped: 0, error: "Partial SDK write in flight; retry" };
    const all = [...events, ...late];
    const capped = capStaleUsage(all, ceilingsThrough(all, args));
    if (capped === 0) return { success: true, capped: 0 };
    // Refused when another rewrite published meanwhile: renaming would undo it.
    writeFileAtomicSync(path, all.map(serializeJsonlRecord).join("\n") + "\n", { fsync: true, beforeRename: refuseIfReplaced(path, fd) });
    drainOldInodeAfterRename({ sourceFd: fd, startOffset: cursor, path, removedUuids: new Set(), summaryUuid: "", seenLateUuids });
    log.info({ sessionId: args.sdkSessionId, capped, overhead: args.overhead, scale: args.scale }, "Capped stale usage readings after a forced compaction");
    return { success: true, capped };
  } catch (err) {
    return { success: false, capped: 0, error: errorMessage(err) };
  } finally {
    closeSync(fd);
  }
}
