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
 * `_legacy_stems.json`: legacy transcript filename stem → every session key
 * ever seen to own it.
 *
 * Whether a legacy-named transcript belongs to one key or several is a
 * question about the past, and the registry records only the present:
 * `cleanupExpiredLocked` drops an unlinked entry (the transcript outlives it),
 * `clearSdkSessionId` removes a metadata-only stub, `migrateSessionKeyLocked`
 * re-keys in place. Inferred from the registry alone, a file holding two
 * people's messages would read as one key's, and `store.get()` would serve one
 * person's history to the other. So each of those paths records the key here
 * before forgetting it, and `probeLegacyStemOwnership` reads both.
 */
export interface LegacyStemLedgerFile {
  version: 1;
  /** Legacy stem → session keys, sorted, deduplicated. */
  stems: Record<string, string[]>;
}

/**
 * What `probeLegacyStemOwnership` concluded. `unknown` (a source could not be
 * read) is not `sole`: taking it for one would adopt a shared transcript off an
 * unreadable registry.
 */
export type OwnershipProbe =
  | { kind: "sole" }
  | { kind: "shared"; others: string[] }
  | { kind: "unknown"; source: string };

/**
 * The stems the `_legacy_stems.json.corrupt-*` copies still hold.
 *
 * Healing a malformed row moves it to a `.corrupt-` copy and rewrites the
 * ledger without it, so the ledger then looks clean while the copy is the only
 * record that the stem's owners were unreadable. Without reading the copies, a
 * stem named in a moved row would look single-owner to the next process, which
 * would adopt the shared file. `stems` maps each case-folded stem a copy names
 * to that copy. `unparseable` is a copy that cannot be read row by row (a crash
 * mid-write, a mangled repair); it may name any stem, so it holds every stem
 * the healed ledger has no row for.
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

/** The routing metadata a metadata-only stub carries into an adopted entry. */
export function stubMetadata(stub: SessionEntry): Partial<SessionEntry> {
  return {
    ...(stub.replyTarget ? { replyTarget: stub.replyTarget } : {}),
    ...(stub.chatTitle ? { chatTitle: stub.chatTitle } : {}),
  };
}

/**
 * The runtime an entry's link belongs to: the default when the field is
 * absent, and `undefined` for a value this build does not know (a newer
 * build's). Such an entry is kept as it is and never resumed, expired or
 * handed to this build's runtime.
 */
export function entryRuntime(entry: SessionEntry): RuntimeId | undefined {
  const raw: unknown = entry.runtime;
  return raw === undefined ? DEFAULT_RUNTIME : parseRuntimeId(raw);
}

/**
 * The entry's session id when it names a Claude session, else "". For readers
 * of the Claude SDK's own files (`<sdkSessionsDir>/<id>.jsonl` and what hangs
 * off it): an id of another runtime must not be looked up there, where it
 * could only miss or hit an unrelated session's file.
 */
export function claudeSessionId(entry: SessionEntry): string {
  return entryRuntime(entry) === "claude" ? entry.sdkSessionId : "";
}

/**
 * The link of `runtime` the entry has set aside, when it holds a usable one.
 * The field comes from a file, so its shape is checked here: a slot without a
 * session id is no link.
 */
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

/** Whether the entry holds anything under `parked`, a runtime this build does
 *  not know included: such an entry is not a metadata-only stub. */
export function hasParkedLinks(entry: SessionEntry): boolean {
  const all: unknown = entry.parked;
  return isRecord(all) && Object.keys(all).length > 0;
}

/**
 * Whether the entry holds a session of a runtime this build runs no session
 * on (OpenCode, or one it does not know), as its link or parked. Nothing here
 * can end such a session in that runtime's own store, so the entry is not
 * this build's to forget, and what it names stays in use.
 */
export function holdsUnrunnableLink(entry: { sdkSessionId: string; runtime?: unknown; parked?: unknown }): boolean {
  const runnable = (runtime: unknown): boolean => (SESSION_RUNTIMES as readonly unknown[]).includes(runtime);
  if (entry.sdkSessionId !== "" && !runnable(entry.runtime === undefined ? DEFAULT_RUNTIME : entry.runtime)) return true;
  return isRecord(entry.parked) && Object.keys(entry.parked).some((runtime) => !runnable(runtime));
}

/**
 * Every Claude session id the entry holds, linked or set aside. For whoever
 * decides that a Claude SDK file is no longer needed: a parked session is
 * resumed on the next switch back, so its files are in use.
 */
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

/**
 * Are these two names the same file (device and inode)? Tells another key's
 * live transcript from the hard link an interrupted move of ours left (see
 * `moveWithoutClobber`). Throws when either is there and cannot be examined.
 */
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

/**
 * One file in a key's read set. `sidecar`: a read-only legacy sidecar, with its
 * own seq run that no writer touches again, and whose position in time cannot
 * be read off its filename.
 */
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
