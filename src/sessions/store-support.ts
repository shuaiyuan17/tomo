import { renameSync, statSync, unlinkSync } from "node:fs";
import type { OwedHandoff, ParkedLink, SessionEntry, UsageBaseline, SessionStats } from "./types.js";
import { DEFAULT_RUNTIME, parseRuntimeId, SESSION_RUNTIMES, type RuntimeId } from "../runtime/ids.js";
import { isEnoent } from "../fs-utils.js";
import { isRecord } from "../is-record.js";

/**
 * Shared private types and small filesystem helpers for SessionStore (store.ts).
 */

/** Rename `from` onto `to`, treating "it is already gone" as done: another
 *  process running the same migration is the expected reason. */
export function renameIfPresent(from: string, to: string): boolean {
  try {
    renameSync(from, to);
    return true;
  } catch (err) {
    if (isEnoent(err)) return false;
    throw err;
  }
}

export interface PendingNotesFile {
  version: 1;
  notes: Record<string, string[]>;
}

/**
 * `_legacy_stems.json`: legacy transcript filename stem → every session key
 * ever seen to own it.
 *
 * WHY A FILE AND NOT A DERIVATION. Deciding whether a legacy-named transcript
 * belongs to one key or several is a question about the PAST, and the registry
 * is a record of the present: `cleanupExpiredLocked` drops an unlinked entry
 * 30 days on (the transcript file outlives it), `clearSdkSessionId` removes a
 * metadata-only stub outright, and `migrateSessionKeyLocked` re-keys an entry
 * in place, keeping `migratedFrom` only for a non-DM→DM unification. Every one
 * of those erases the evidence that a second key ever shared the file, so an
 * inference from the live registry alone answers "only this key" for a file
 * that holds two people's messages — and `store.get()` then serves one
 * person's history to the other with no warning at all. So each of those
 * paths writes the key down here BEFORE forgetting it, and
 * `LegacyTranscriptMigration.probeLegacyStemOwnership` reads this as well as
 * the registry.
 */
export interface LegacyStemLedgerFile {
  version: 1;
  /** Legacy stem → session keys, sorted, deduplicated. */
  stems: Record<string, string[]>;
}

/**
 * What `probeLegacyStemOwnership` concluded.
 *
 * `unknown` is the whole reason this is a union rather than a `string[]`: an
 * empty answer and an unanswerable one are different states, and conflating
 * them is what adopts a shared transcript off an unreadable registry.
 */
export type OwnershipProbe =
  | { kind: "sole" }
  | { kind: "shared"; others: string[] }
  | { kind: "unknown"; source: string };

/**
 * What the `_legacy_stems.json.corrupt-*` copies in the sessions directory
 * still hold hostage.
 *
 * A QUARANTINE IS NOT A RESOLUTION, AND IT OUTLIVES THE PROCESS THAT MADE ONE.
 * Healing a malformed row moves it into a `.corrupt-` copy and rewrites the
 * ledger without it, so from then on the LEDGER looks clean while the fact that
 * some stem's owners were once unreadable lives only in that copy — and a stem
 * whose partner was named in the moved row would otherwise read as
 * single-owner to the next process, which adopts the shared file. So the copies
 * are part of the read path: `stems` maps every case-folded stem a copy still
 * names to the copy naming it, and `unparseable` is a copy that could not be
 * read row-wise at all (a crash mid-write, a mangled repair), which may name
 * ANY stem and therefore holds every stem the healed ledger has no row for.
 */
export type CorruptLedgerHold = { stems: Map<string, string>; unparseable: string | null };

/** No `.corrupt-` copy on disk — the steady state, and the one the scan must
 *  reach with a readdir and no file read. */
export const NO_CORRUPT_LEDGER_HOLD: CorruptLedgerHold = { stems: new Map(), unparseable: null };

/** What one pass of `carryLegacyTranscriptFamily` did, with the lock held. */
export type CarryOutcome =
  /** `carried` files moved; `sidecars` of them became read-only sidecars. */
  | { kind: "done"; carried: number; sidecars: string[] }
  /** The in-lock ownership re-check found another owner; nothing was moved. */
  | { kind: "ambiguous"; others: string[] }
  /** An ownership source became unreadable; nothing was moved, retry later. */
  | { kind: "deferred" };

/** Emit `body` the first time `token` is seen — one line per collision per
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
 * Are these two names the SAME FILE — same device, same inode?
 *
 * This is what tells "the destination is another key's live transcript" from
 * "the destination is the hard link this very migration created before it was
 * interrupted" (see `moveWithoutClobber`).
 */
export function sameFileOnDisk(from: string, to: string): "same" | "different" | "missing-source" {
  let source: ReturnType<typeof statSync>;
  try {
    source = statSync(from);
  } catch {
    return "missing-source";
  }
  try {
    const target = statSync(to);
    return source.dev === target.dev && source.ino === target.ino ? "same" : "different";
  } catch {
    return "different";
  }
}

/** Unlink `path`, treating "it is already gone" as success — the second half of
 *  a link+unlink move is idempotent by construction. */
export function unlinkIfPresent(path: string): void {
  try {
    unlinkSync(path);
  } catch (err) {
    if (!isEnoent(err)) throw err;
  }
}

/**
 * One file in a key's read set, and whether it is a READ-ONLY LEGACY SIDECAR —
 * a different seq run that no writer will touch again, and one whose position
 * in time cannot be read off its filename.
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
