import { renameSync, statSync, unlinkSync } from "node:fs";
import type { OwedHandoff, ParkedLink, SessionEntry, UsageBaseline, SessionStats } from "./types.js";
import { DEFAULT_RUNTIME, parseRuntimeId, SESSION_RUNTIMES, type RuntimeId } from "../runtime/ids.js";
import { isEnoent } from "../fs-utils.js";
import { isRecord } from "../is-record.js";

/** Shared private types and small filesystem helpers for SessionStore (store.ts). */

/** Rename `from` onto `to`; false when `from` is already gone (another
 *  process running the same migration got there first). */
export function renameIfPresent(from: string, to: string): boolean {
  try {
    renameSync(from, to);
    return true;
  } catch (err) {
    if (isEnoent(err)) return false;
    throw err;
  }
}

/**
 * Legacy stem → every key ever seen to own it. Ownership is about the past and
 * the registry records only the present (expiry, stub removal and re-keys
 * forget keys), so a mixed file would read as one key's and serve one
 * person's history to another. Those paths record the key here first.
 */
export interface LegacyStemLedgerFile {
  version: 1;
  /** Legacy stem → session keys, sorted, deduplicated. */
  stems: Record<string, string[]>;
}

/** `unknown` is not `sole`: that would adopt a shared transcript off an unreadable source. */
export type OwnershipProbe =
  | { kind: "sole" }
  | { kind: "shared"; others: string[] }
  | { kind: "unknown"; source: string };

/**
 * The stems the `.corrupt-` ledger copies hold: after healing, a copy is the
 * only record that a stem's owners were unreadable. `stems`: case-folded stem
 * → copy. `unparseable`: a copy that cannot be read row by row, holding every
 * stem the healed ledger has no row for.
 */
export type CorruptLedgerHold = { stems: Map<string, string>; unparseable: string | null };

/** No `.corrupt-` copy on disk: the steady state, which the scan reaches with
 *  one readdir and no file read. */
export const NO_CORRUPT_LEDGER_HOLD: CorruptLedgerHold = { stems: new Map(), unparseable: null };

/** What one pass of `carryLegacyTranscriptFamily` did, with the lock held. */
export type CarryOutcome =
  /** `carried` files moved; `sidecars` of them became read-only sidecars. */
  | { kind: "done"; carried: number; sidecars: string[] }
  /** The in-lock ownership re-check found another owner; nothing was moved. */
  | { kind: "ambiguous"; others: string[] }
  /** An ownership source became unreadable; nothing was moved, retry later. */
  | { kind: "deferred" };

/** Run `body` the first time `token` is seen: one line per collision per
 *  process, not one per inbound message. */
export function warnOnce(seen: Set<string>, token: string, body: () => void): void {
  if (seen.has(token)) return;
  seen.add(token);
  body();
}

/**
 * Is an assistant record one the conversation's history shows as words of Tomo's? Not an empty one, nor
 * one that ends on a bare `NO_REPLY` line: the turn chose silence and nothing of it went to the chat.
 */
export function showsAsReply(content: string): boolean {
  const lines = content.split("\n").map((line) => line.trim()).filter((line) => line !== "");
  return lines.length > 0 && !/^NO_REPLY$/i.test(lines.at(-1)!);
}

/** The routing metadata a metadata-only stub carries into an adopted entry. */
export function stubMetadata(stub: SessionEntry): Partial<SessionEntry> {
  return {
    ...(stub.replyTarget ? { replyTarget: stub.replyTarget } : {}),
    ...(stub.lastSource ? { lastSource: stub.lastSource } : {}),
    ...(stub.chatTitle ? { chatTitle: stub.chatTitle } : {}),
  };
}

/** Undefined for a value this build does not know: such an entry is kept and never resumed, expired or handed to a runtime. */
export function entryRuntime(entry: SessionEntry): RuntimeId | undefined {
  const raw: unknown = entry.runtime;
  return raw === undefined ? DEFAULT_RUNTIME : parseRuntimeId(raw);
}

/** Else "": another runtime's id must never be looked up among the SDK's files. */
export function claudeSessionId(entry: SessionEntry): string {
  return entryRuntime(entry) === "claude" ? entry.sdkSessionId : "";
}

/** Shape-checked, since it comes from a file: a slot without a session id is no link. */
export function parkedLink(entry: SessionEntry, runtime: RuntimeId): ParkedLink | undefined {
  const all: unknown = entry.parked;
  const slot: unknown = isRecord(all) ? all[runtime] : undefined;
  if (!isRecord(slot) || typeof slot.id !== "string" || slot.id === "") return undefined;
  const baseline = slot.usageBaseline as UsageBaseline | undefined;
  return {
    id: slot.id,
    seenSeq: typeof slot.seenSeq === "number" && Number.isFinite(slot.seenSeq) ? slot.seenSeq : 0,
    ...(isRecord(baseline) && baseline.sdkSessionId === slot.id ? { usageBaseline: baseline } : {}),
  };
}

/** The hand-off the entry records as owed (`SessionEntry.handoff`), when it is a usable one. From a file, so its shape is checked. */
export function owedHandoffOf(entry: SessionEntry): OwedHandoff | undefined {
  const h: unknown = entry.handoff;
  const runtime = isRecord(h) ? parseRuntimeId(h.runtime) : undefined;
  if (!isRecord(h) || runtime === undefined) return undefined;
  const { sinceSeq, untilSeq } = h;
  if (!finite(sinceSeq) || !finite(untilSeq)) return undefined;
  const skip = Array.isArray(h.skip) ? h.skip.filter(finite) : [];
  return { runtime, sinceSeq, untilSeq, ...(skip.length > 0 ? { skip } : {}), ...(finite(h.at) ? { at: h.at } : {}) };
}

function finite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

/** The entry's `startSeq` (see SessionEntry.startSeq), when it is a usable one. */
export function startSeqOf(entry: SessionEntry): number | undefined {
  const seq: unknown = entry.startSeq;
  return finite(seq) ? seq : undefined;
}

/** The entry's `lastReplyAt` (see SessionEntry.lastReplyAt), when it is a usable time. */
export function replyAtOf(entry: SessionEntry): number | undefined {
  const at: unknown = entry.lastReplyAt;
  return finite(at) && at > 0 ? at : undefined;
}

/** Whether the entry holds anything under `parked`, a runtime this build does
 *  not know included: such an entry is not a metadata-only stub. */
export function hasParkedLinks(entry: SessionEntry): boolean {
  const all: unknown = entry.parked;
  return isRecord(all) && Object.keys(all).length > 0;
}

/** Linked or parked: nothing here can end such a session, so the entry is not this build's to forget. */
export function holdsUnrunnableLink(entry: { sdkSessionId: string; runtime?: unknown; parked?: unknown }): boolean {
  const runnable = (runtime: unknown): boolean => (SESSION_RUNTIMES as readonly unknown[]).includes(runtime);
  if (entry.sdkSessionId !== "" && !runnable(entry.runtime === undefined ? DEFAULT_RUNTIME : entry.runtime)) return true;
  return isRecord(entry.parked) && Object.keys(entry.parked).some((runtime) => !runnable(runtime));
}

/** Linked or parked: a parked session resumes on the next switch back, so its files are in use. */
export function claudeSessionIdsOf(entry: SessionEntry): string[] {
  const linked = claudeSessionId(entry);
  const parked = parkedLink(entry, "claude")?.id;
  return [...(linked ? [linked] : []), ...(parked && parked !== linked ? [parked] : [])];
}

/** Record the runtime of a link being set or replaced. The default is never
 *  written: an older build reads the file, and existing files do not change. */
export function setEntryRuntime(entry: SessionEntry, runtime: RuntimeId): void {
  if (runtime === DEFAULT_RUNTIME) delete entry.runtime;
  else entry.runtime = runtime;
}

/** Tells another key's transcript from the hard link our interrupted move left. Throws when either exists and cannot be examined. */
export function sameFileOnDisk(from: string, to: string): "same" | "different" | "missing-source" {
  let source: ReturnType<typeof statSync>;
  try {
    source = statSync(from);
  } catch (err) {
    if (isEnoent(err)) return "missing-source";
    throw err;
  }
  try {
    const target = statSync(to);
    return source.dev === target.dev && source.ino === target.ino ? "same" : "different";
  } catch (err) {
    if (isEnoent(err)) return "different";
    throw err;
  }
}

/** Unlink `path`; already gone counts as success, so the second half of a
 *  link+unlink move is idempotent. */
export function unlinkIfPresent(path: string): void {
  try {
    unlinkSync(path);
  } catch (err) {
    if (!isEnoent(err)) throw err;
  }
}

/** `sidecar`: read-only, its own seq run, and no place in time readable off its name. */
export interface TranscriptReadFile {
  path: string;
  sidecar: boolean;
}

/** All-zero stats for a new entry. A fresh object each call: entries add to
 *  their stats in place. */
export function emptyStats(): SessionStats {
  return {
    totalQueries: 0,
    totalCostUsd: 0,
    totalInputTokens: 0,
    totalOutputTokens: 0,
    totalCacheReadTokens: 0,
    totalCacheCreationTokens: 0,
    contextUsed: 0,
    contextMax: 0,
  };
}
