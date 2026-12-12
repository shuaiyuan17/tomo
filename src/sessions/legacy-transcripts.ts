/**
 * The legacy transcript filename migration: carrying each key's transcript
 * files from the old many-to-one names (`legacyTranscriptFileStem`) to the
 * collision-free ones (`transcriptFileStem`), refusing or parking a family that
 * more than one key shared, and withholding a known-mixed file until it is
 * parked. The rules are in src/sessions/CLAUDE.md; the reasoning is in the
 * header of `ensureTranscriptMigrated`.
 *
 * It exists only for transcripts written before the collision-free names
 * (#357, first released in v0.10.0 on 2026-10-05). An install that started on
 * a later version has nothing under an old name, and every key settles on its
 * first touch. Once a minimum upgrade version excludes installs from before
 * v0.10.0, this file can be deleted whole, with the calls into it in store.ts.
 *
 * Moved out of SessionStore unchanged. It reaches the store only through
 * `LegacyTranscriptHost`; what both it and the store use (the sidecar read
 * path, the family moves a re-key shares, the move primitive) stays in the
 * store.
 */
import { existsSync, readdirSync } from "node:fs";
import { basename, join } from "node:path";
import type { Session, SessionEntry, SessionMessage } from "./types.js";
import { log } from "../logger.js";
import { iterateJsonlBackwardsSync } from "../jsonl.js";
import { FileLockTimeoutError, isFileLockHeldSync, withFileLockSync, type FileLockOptions } from "../file-lock.js";
import {
  legacyTranscriptFileStem, transcriptFileStem,
  LEGACY_SIDECAR_NAME_RE, AMBIGUOUS_NAME_RE,
  freeSuffixedName, suffixedNameTime,
} from "./transcript-names.js";
import type { LegacyStemLedger } from "./legacy-stem-ledger.js";
import { usableTimestamp } from "./transcript-order.js";
import {
  renameIfPresent, warnOnce,
  type OwnershipProbe, type CarryOutcome,
} from "./store-support.js";

/**
 * The transcript-migration critical section is a handful of `rename`s that run
 * once per key per process, so contention past a second means the holder is
 * wedged — and waiting longer just blocks an inbound message for a migration
 * the next start can redo.
 */
const TRANSCRIPT_LOCK_OPTIONS: FileLockOptions = { timeoutMs: 1_000 };

/**
 * How long a key whose transcript migration could not be completed (the
 * transcript lock was held elsewhere, a rename raced, ownership could not be
 * read, a move failed part-way) waits before the next inbound message retries
 * it.
 *
 * The key is deliberately NOT marked as checked in that case — marking it is
 * what orphaned the legacy file permanently — but "not marked" must not mean
 * "take a 1s lock timeout on every single message either". So the retry is
 * throttled rather than abandoned, and the work still happens inside this
 * process run instead of waiting for a restart.
 */
const TRANSCRIPT_MIGRATION_RETRY_MS = 60_000;

/** What the migration reads and calls on SessionStore. Values that the store
 *  reassigns (`registry`, `registryLoadError`) are functions, so every read
 *  sees the store's current state; the rest are fixed for the store's life. */
export interface LegacyTranscriptHost {
  readonly dir: string;
  readonly readOnly: boolean;
  readonly ledger: LegacyStemLedger;
  /** The store's session cache (the same Map, never replaced). */
  readonly sessions: Map<string, Session>;
  readonly registryPath: string;
  readonly registryLockPath: string;
  registry(): readonly SessionEntry[];
  registryLoadError(): Error | null;
  loadRegistry(): void;
  transcriptPath(key: string): string;
  dirNames(): string[];
  legacySidecarsFor(base: string, names?: readonly string[]): string[];
  archivesForStem(stem: string, names?: readonly string[]): string[];
  monthsWithArchiveSidecars(stem: string, names?: readonly string[]): string[];
  quarantinedNamesFor(stem: string, names?: readonly string[]): string[];
  transcriptFamilyMoves(from: string, to: string): { from: string; base: string; sidecarOnly: boolean }[];
  carryOntoBase(from: string, base: string, sidecarOnly: boolean): string | null;
  dropCachedSession(key: string): void;
}

export class LegacyTranscriptMigration {
  /** Keys whose legacy-named transcript files have been fully settled — carried
   *  over, refused as ambiguous, or never there (see
   *  `ensureTranscriptMigrated`). Never holds a key whose migration was merely
   *  ATTEMPTED: that is the bug this set used to carry. */
  private transcriptMigrationChecked = new Set<string>();
  /** Keys with a migration attempt on the stack, so a nested `transcriptPath`
   *  cannot recurse into it. */
  private transcriptMigrationInFlight = new Set<string>();
  /** Keys whose last migration attempt did not complete, and the wall-clock
   *  time from which the next inbound message may try again. */
  private transcriptMigrationRetryAt = new Map<string, number>();
  /** Legacy stems already reported as shared by more than one key — one warn
   *  per collision per process, not one per message. */
  private transcriptCollisionWarned = new Set<string>();
  /** Ditto for a migration skipped because the transcript lock was held. */
  private transcriptLockWarned = new Set<string>();
  /** Ditto for a quarantine pass that left part of a shared family readable. */
  private transcriptQuarantineIncompleteWarned = new Set<string>();
  /** Ditto for an ownership source (`_sessions.json`, `_legacy_stems.json`)
   *  that could not be read, which defers every key's migration. */
  private transcriptSourceWarned = new Set<string>();
  /** Case-folded legacy stems found to be shared by more than one key — the
   *  `ambiguous` half of `migrationStatus()`. */
  private transcriptAmbiguousStems = new Set<string>();
  /**
   * The last answer `probeLegacyStemOwnership` gave for a key, while its
   * migration is unsettled. `shared` on a key that KEEPS its legacy stem is the
   * one state in which reading the file would mix two sessions (see `get()`);
   * dropped as soon as the key settles.
   */
  private transcriptProbeAnswer = new Map<string, "shared" | "unknown">();
  /** Keys being served an empty session because their own transcript file is
   *  known-mixed and not parked yet — tracked so an `append()` inside that
   *  window keeps appending to one session rather than restarting it. */
  readonly transcriptWithheld = new Set<string>();
  /** One warn per key per streak for that withholding, and one for a deferral
   *  we keep serving through. */
  private transcriptWithheldWarned = new Set<string>();
  readonly transcriptDeferredServeWarned = new Set<string>();
  /** One warn per (corrupt copy, stem) pair, not one per inbound message. */
  private legacyStemLedgerCorruptWarned = new Set<string>();
  private readonly transcriptLockOptions: FileLockOptions;

  constructor(private readonly host: LegacyTranscriptHost, transcriptLockTimeoutMs?: number) {
    this.transcriptLockOptions = transcriptLockTimeoutMs === undefined ? TRANSCRIPT_LOCK_OPTIONS : { timeoutMs: transcriptLockTimeoutMs };
  }

  /** Advisory lock serializing transcript renames against other processes. */
  private get transcriptLockPath(): string {
    return join(this.host.dir, "_transcripts.lock");
  }

  /**
   * Carry `key`'s transcript and archives from the legacy filename to the
   * collision-free one, once per key per process. Returns true when the
   * question is SETTLED for this key, false when it must be retried.
   *
   * Only a key whose stem actually changed has files to MOVE — but every key is
   * checked for OWNERSHIP, including the ones that keep their legacy stem.
   * `dm:a:b` keeps `dm_a_b.jsonl` while `dm:a_b` takes a hash suffix, so the
   * STABLE key is the one left sitting on the shared file, and the version that
   * skipped the check for stable stems left it reading a mixed transcript
   * forever. That check reaches the registry and the session cache in memory
   * and reads one small JSON file; it takes no lock, opens no transcript and
   * renames nothing, and it is memoized per key.
   *
   * OWNERSHIP IS THE HARD PART. The legacy name is many-to-one, so a legacy
   * file may hold one key's history or several keys' histories interleaved, and
   * nothing on disk says which. So:
   *
   * - NO OTHER KNOWN KEY maps to that legacy stem, compared CASE-FOLDED
   *   because APFS and NTFS are (`imessage:A.b` and `imessage:a.b` are one file
   *   there) → the files are unambiguously this key's, and they are RENAMED.
   * - SOME OTHER KEY DOES → ambiguous. Nothing is merged and nothing is
   *   guessed. A key that moves leaves the legacy file exactly where it is — it
   *   is the only record of the mixed history — and starts fresh. A key that
   *   keeps its legacy stem cannot do that, because the mixed file IS its own
   *   active filename, so the family is parked under `.ambiguous-<ts>.jsonl`:
   *   unreachable but preserved, which beats silently serving one person's
   *   history to another.
   * - A SOURCE WE COULD NOT READ (an unparseable `_sessions.json` or
   *   `_legacy_stems.json`) → NOT SETTLED, retried later. "I cannot see the
   *   other owner" must never be allowed to read as "there is no other owner".
   *
   * NEVER THROWS: this sits under `get()`/`append()`, i.e. under every inbound
   * message. A lock we cannot take, an EACCES, a rename that races another
   * process — all degrade to "don't migrate", logged once, and RETRIED: see
   * below for why "retried" is load-bearing.
   *
   * AN INCOMPLETE ATTEMPT MUST NOT BE RECORDED AS A CHECK. The first version of
   * this marked the key before doing the work, so the one failure mode that
   * actually happens in the field — the transcript lock held by a second
   * process, a CLI command running against a live daemon — marked
   * the key, returned, and let the triggering message `append()` under the NEW
   * stem. From then on both files existed, and the legacy one was never looked
   * at again: `loadTranscript`, `searchTranscript`, `transcriptCreatedAt` and
   * `getLastSeq` all resolve through the new stem, so every message before the
   * failed migration was gone from the product while sitting intact on disk.
   * So the key is marked only when the migration actually finished, the retry
   * is throttled (`TRANSCRIPT_MIGRATION_RETRY_MS`) rather than dropped, and
   * when the retry finally runs and finds the destination taken, the legacy
   * file becomes a READ-ONLY SIDECAR rather than being abandoned or merged.
   */
  ensureTranscriptMigrated(key: string): boolean {
    if (this.host.readOnly) return true;
    if (this.transcriptMigrationChecked.has(key)) return true;
    // Re-entrancy, not memoization: `migrateLegacyTranscript` must be able to
    // call anything on the store (it reaches the registry and the ledger)
    // without a stray `transcriptPath` recursing back into here. Reported as
    // settled because the only caller that can see it is the migration itself,
    // which is mid-decision; cleared in `finally`, so an incomplete attempt
    // stays retryable.
    if (this.transcriptMigrationInFlight.has(key)) return true;
    const retryAt = this.transcriptMigrationRetryAt.get(key);
    // Throttled, and still UNSETTLED: `migrateSessionKeyLocked` refuses to
    // re-key on a false, and a deferred migration is exactly a case where we do
    // not yet know which files are this key's.
    if (retryAt !== undefined && Date.now() < retryAt) return false;

    this.transcriptMigrationInFlight.add(key);
    try {
      if (this.migrateLegacyTranscript(key)) {
        this.transcriptMigrationChecked.add(key);
        this.transcriptMigrationRetryAt.delete(key);
        this.transcriptProbeAnswer.delete(key);
        this.releaseWithheldSession(key);
        return true;
      }
      this.transcriptMigrationRetryAt.set(key, Date.now() + TRANSCRIPT_MIGRATION_RETRY_MS);
      return false;
    } catch (err) {
      log.warn({ err, key }, "Could not migrate legacy transcript files to the collision-free name; will retry");
      this.transcriptMigrationRetryAt.set(key, Date.now() + TRANSCRIPT_MIGRATION_RETRY_MS);
      return false;
    } finally {
      this.transcriptMigrationInFlight.delete(key);
    }
  }

  /**
   * Is this key's OWN active filename known to hold more than one key's
   * history, with the quarantine not yet done?
   *
   * Only a key that KEEPS its legacy stem can be in that state: a key whose stem
   * changed leaves the mixed file behind under a name it no longer reads (see
   * `refuseSharedLegacyStem`), so serving it is serving its own fresh file. The
   * `.ambiguous-` marker means the decision was taken and the active name is the
   * key's own fresh transcript from then on, so its presence ends the
   * withholding even while `quarantineAmbiguousFamily` is still parking archives.
   */
  withholdsTranscript(key: string): boolean {
    return !this.ensureTranscriptMigrated(key) && this.servesMixedTranscript(key);
  }

  servesMixedTranscript(key: string): boolean {
    if (this.transcriptProbeAnswer.get(key) !== "shared") return false;
    const stem = transcriptFileStem(key);
    // Not `safeKey`: that would re-enter the migration we are reporting on.
    if (stem !== legacyTranscriptFileStem(key)) return false;
    return this.host.quarantinedNamesFor(stem).length === 0;
  }

  /**
   * The empty session a key is served while its own transcript is known-mixed.
   *
   * CACHED, and remembered as withheld, so an `append()` in this window keeps
   * appending to one session instead of restarting from an empty tail on every
   * message. THE APPEND ITSELF STILL LANDS IN THE MIXED FILE — `append` writes
   * `transcriptPath(key)`, which is that name — so this is the one window in
   * which a file we know to be shared can still grow. It is bounded by
   * `TRANSCRIPT_MIGRATION_RETRY_MS`, the records are parked with the rest of the
   * family when the quarantine lands, and the alternative (dropping the
   * message) is the one outcome worse than writing it somewhere awkward.
   */
  withheldSession(key: string): Session {
    const cached = this.host.sessions.get(key);
    if (cached && this.transcriptWithheld.has(key)) return cached;
    warnOnce(this.transcriptWithheldWarned, key, () => log.warn(
      { key, file: this.host.transcriptPath(key) },
      "Withholding this session's transcript: the file is shared with another session key and could not be parked "
      + "yet, so reading it would serve another session's history. The session starts empty until the quarantine "
      + "lands; new messages are still recorded, and are parked with the rest of the family when it does",
    ));
    const now = Date.now();
    const session: Session = { key, messages: [], createdAt: now, updatedAt: now };
    this.host.sessions.set(key, session);
    this.transcriptWithheld.add(key);
    return session;
  }

  /**
   * Stop serving the EMPTY session a key was withheld, now that it is no longer
   * withheld.
   *
   * THE CACHE IS WHAT MADE AN EXTERNALLY COMPLETED QUARANTINE INVISIBLE. Another
   * process can park the family and write fresh history between two of this
   * process's attempts; this one's retry then parks zero files, sees the marker,
   * and settles — with the empty withheld session still in `this.host.sessions`. It
   * kept serving that empty history, and because `getLastSeq` reads the cached
   * tail, the next `append()` handed out seq 1 over a file that already had one.
   * So every transition out of the withheld state drops the cache and the next
   * `get()` reloads the tail (and re-derives seq) from disk.
   */
  private releaseWithheldSession(key: string): void {
    if (!this.transcriptWithheld.has(key)) return;
    this.host.dropCachedSession(key);
  }

  /**
   * One migration attempt. Returns true when the question is settled for this
   * key — everything carried over, deliberately refused, or nothing there to
   * begin with — and false when it should be tried again.
   */
  private migrateLegacyTranscript(key: string): boolean {
    const legacy = legacyTranscriptFileStem(key);
    const stem = transcriptFileStem(key);
    // NOTHING NAMED AFTER THE LEGACY STEM, so there is no shared file and no
    // ownership question: a fresh key, or one migrated on an earlier run. The
    // same predicate decides "settled" at the bottom, so entry and exit cannot
    // disagree — and the `existsSync` is first so the cheap answer comes first:
    // a key whose transcript is already there (every `dm:`/`telegram:`/
    // `heartbeat` key on a live install) spends one `stat` here and one more on
    // the ledger, then returns at `stem === legacy` below. No lock, no rename,
    // no transcript opened. A key with nothing costs one directory listing.
    if (!existsSync(join(this.host.dir, `${legacy}.jsonl`))
      && this.host.transcriptFamilyMoves(legacy, stem).length === 0) return true;

    const owners = this.probeLegacyStemOwnership(key, legacy);
    if (owners.kind === "unknown") {
      warnOnce(this.transcriptSourceWarned, owners.source, () => log.warn(
        { key, legacy, source: owners.source },
        "Deferring legacy transcript migration: an ownership source could not be read, and adopting a "
        + "legacy-named transcript while blind to its other owners is how one session starts serving another's "
        + "history",
      ));
      return false;
    }
    if (owners.kind === "shared") return this.refuseSharedLegacyStem(key, legacy, stem, owners.others);

    // A KEY THAT KEEPS ITS LEGACY STEM HAS NOTHING TO MOVE — its files are
    // already at their final names, and `from === to` would read as "the
    // destination is taken" and sidecar the live transcript. The ownership probe
    // above is the entire reason such a key reaches this far.
    if (stem === legacy) return true;

    let outcome: CarryOutcome;
    try {
      outcome = withFileLockSync(
        this.transcriptLockPath,
        () => this.carryLegacyTranscriptFamily(key, legacy, stem),
        this.transcriptLockOptions,
      );
    } catch (err) {
      if (!(err instanceof FileLockTimeoutError)) throw err;
      // Another process is mid-migration for this directory. Skipping is the
      // only safe answer on a message path — but NOT forgetting: see the header
      // of `ensureTranscriptMigrated`.
      warnOnce(this.transcriptLockWarned, legacy, () => log.warn(
        { err, key }, "Deferring legacy transcript migration: another process holds the transcript lock",
      ));
      return false;
    }

    if (outcome.kind === "deferred") return false;
    if (outcome.kind === "ambiguous") return this.refuseSharedLegacyStem(key, legacy, stem, outcome.others);

    if (outcome.carried > 0) {
      log.info(
        { key, from: legacy, to: stem, files: outcome.carried, sidecars: outcome.sidecars },
        "Migrated transcript files to a collision-free name",
      );
      // The bytes behind this key's paths moved underneath any cached session.
      // Drop the cache so the next `get()` reloads the tail (and `getLastSeq`
      // re-derives) from what is on disk.
      this.host.dropCachedSession(key);
    }
    if (outcome.sidecars.length > 0) {
      log.warn(
        { key, from: legacy, to: stem, sidecars: outcome.sidecars },
        "Legacy transcript kept as a read-only sidecar beside the migrated file, because the migrated name was "
        + "already in use: it is searched and loaded like the rest of the history, and never appended to or rotated",
      );
    }

    // Settled only if nothing legacy-named is left behind. Every step above is
    // a single rename and every one of them is idempotent, so when something
    // did survive (an EACCES on one archive, a name collision we could not
    // resolve) the honest answer is "try again".
    const settled = this.host.transcriptFamilyMoves(legacy, stem).length === 0;
    if (settled) this.host.ledger.pruneFor(legacy);
    return settled;
  }

  /**
   * The legacy stem is shared. Record it, warn once, and either leave the file
   * alone (a key that moves) or park it (a key that does not).
   *
   * Returns true when the refusal is final. Ambiguity only ever grows — a
   * second owner is never un-learned — so retrying would re-derive the same
   * refusal once per message; the only reason to come back is a ledger write
   * that did not land.
   */
  private refuseSharedLegacyStem(key: string, legacy: string, stem: string, others: string[]): boolean {
    // WRITE IT DOWN THE MOMENT WE SEE IT, wherever we saw it — including the
    // in-memory session cache, which the next process does not have. The ledger
    // is the only source that survives every key involved being forgotten, so a
    // collision detected and not persisted is a collision the next daemon
    // cannot see.
    if (!this.host.ledger.remember([key, ...others])) return false;
    this.transcriptAmbiguousStems.add(legacy.toLowerCase());

    if (stem !== legacy) {
      warnOnce(this.transcriptCollisionWarned, legacy.toLowerCase(), () => log.warn(
        { file: join(this.host.dir, `${legacy}.jsonl`), keys: [key, ...others] },
        "Transcript filename collision: this file was shared by more than one session key and cannot be "
        + "split automatically. It is left in place for manual inspection; the sessions continue in "
        + "separate files from now on",
      ));
      return true;
    }
    return this.quarantineAmbiguousFamily(key, legacy, others);
  }

  /**
   * Park a shared transcript family that a STABLE-STEM key is sitting on, under
   * `.ambiguous-<ts>.jsonl`.
   *
   * `dm:a:b` and `dm:a_b` both resolve to `dm_a_b.jsonl`, and `dm:a:b` keeps
   * that name — so "leave the mixed file where it is and start fresh", which is
   * what a key that moves does, would leave this key reading and APPENDING to
   * the mixed file forever. The family is renamed out of every read and write
   * path instead: unreachable, but preserved for
   * `cat ~/.tomo/data/sessions/dm_a_b.ambiguous-*.jsonl` (the records carry
   * `channel` and `senderName`).
   *
   * THE PARKED FILE IS ALSO THE RECORD THAT THIS HAPPENED, and it has to be:
   * the fresh file this key opens next has the very same name as the mixed one,
   * so without a marker the next process start would park the fresh history
   * too, and the one after that, forever.
   *
   * BUT THE MARKER ONLY SAYS THE DECISION WAS TAKEN — NOT THAT THE WORK
   * FINISHED. Treating it as "done" (which the first version did, on the first
   * `.ambiguous-` name it found anywhere in the family) meant one failed archive
   * rename, or a crash between two of them, left the remaining MIXED ARCHIVES
   * under readable names with the key marked settled — a `searchTranscript` that
   * still answers out of two people's history, and nothing left that would ever
   * revisit it. So the family is RESCANNED on every attempt, and settled means
   * "no file of this family is left under a name a reader resolves".
   *
   * What separates a mixed file from the fresh history this key has written
   * since is the decision's own timestamp, which is in the marker's name: a file
   * whose NEWEST record predates it is pre-decision and is parked, a file that
   * has grown since is this key's own and is left alone. On the first attempt
   * there is no marker and the whole family is pre-decision by definition. A
   * file with nothing readable in it counts as pre-decision, which is the
   * preserve-rather-than-serve direction this whole path errs in.
   */
  private quarantineAmbiguousFamily(key: string, stem: string, others: string[]): boolean {
    const decidedAt = this.quarantineDecisionTime(stem);
    let parked: string[];
    try {
      parked = withFileLockSync(this.transcriptLockPath, () => {
        const moved: string[] = [];
        // Re-listed inside the lock, like every other mover here.
        const targets = this.mixedFamilyTargets(stem, decidedAt);
        for (const { from, base, active } of targets) {
          const to = freeSuffixedName(this.host.dir, base, "ambiguous");
          if (to && renameIfPresent(from, to)) {
            moved.push(basename(to));
            continue;
          }
          // THE ACTIVE FILE IS PARKED FIRST AND NOTHING ELSE MOVES IF IT CANNOT
          // BE. A marker beside an archive while the mixed active file is still
          // live would read as "the decision was taken" on the next attempt, and
          // the active file — which has kept growing since — would then look
          // post-decision and never be parked at all.
          if (active) return moved;
        }
        return moved;
      }, this.transcriptLockOptions);
    } catch (err) {
      if (!(err instanceof FileLockTimeoutError)) throw err;
      warnOnce(this.transcriptLockWarned, stem, () => log.warn(
        { err, key }, "Deferring legacy transcript migration: another process holds the transcript lock",
      ));
      return false;
    }

    if (parked.length > 0) this.host.dropCachedSession(key);
    // Rescanned against the marker we have NOW: anything still readable and
    // pre-decision means the work is unfinished, whatever the marker says.
    const left = this.mixedFamilyTargets(stem, this.quarantineDecisionTime(stem));
    if (left.length > 0) {
      // Once per stem per process, like every other line on this path: the retry
      // runs every `TRANSCRIPT_MIGRATION_RETRY_MS` until it lands.
      warnOnce(this.transcriptQuarantineIncompleteWarned, stem.toLowerCase(), () => log.warn(
        { stem, key, files: left.map((target) => basename(target.from)), parked },
        "Deferring legacy transcript migration: part of a shared transcript family could not be parked as "
        + "`.ambiguous-*.jsonl` and is still readable, so the collision is not settled yet",
      ));
      return false;
    }
    if (parked.length === 0 && decidedAt === null) return false;
    warnOnce(this.transcriptCollisionWarned, stem.toLowerCase(), () => log.warn(
      { stem, keys: [key, ...others], files: parked },
      parked.length > 0
        ? "Transcript filename collision: this stem was shared by more than one session key, and this key keeps that "
          + "filename — so the mixed history was parked beside it as `.ambiguous-*.jsonl` for manual inspection "
          + "rather than left where both keys would keep reading and appending to it. Every session involved starts "
          + "fresh from here"
        : "Transcript filename collision: this stem was shared by more than one session key and its mixed history "
          + "is already parked beside it as `.ambiguous-*.jsonl`; the sessions continue in separate files",
    ));
    return true;
  }

  /**
   * When the decision to park `stem`'s family was FIRST taken, read off the
   * OLDEST `.ambiguous-<ts>` name in it, or null when it has not been taken yet.
   *
   * Oldest, not newest, and that is the whole point: this is the line between
   * "mixed history from before the decision" and "what this key has written
   * since", so it has to be the same line on every attempt. Reading the newest
   * marker instead moves the line forward to the moment of the latest rename —
   * after which the key's own post-decision history looks older than the
   * decision, and a retry would park it.
   *
   * Second resolution, like the names. The comparison it feeds is "older than
   * the decision", so the truncation errs toward calling a file post-decision,
   * i.e. toward leaving it alone.
   */
  private quarantineDecisionTime(stem: string): number | null {
    let oldest: number | null = null;
    for (const name of this.host.quarantinedNamesFor(stem)) {
      const at = suffixedNameTime(name);
      if (at !== null && (oldest === null || at < oldest)) oldest = at;
    }
    return oldest;
  }

  /**
   * Every file of `stem`'s family that is still under a READABLE name and holds
   * only pre-decision records — i.e. everything a quarantine attempt still owes.
   * The active file comes first; see the caller for why that matters.
   */
  private mixedFamilyTargets(
    stem: string,
    decidedAt: number | null,
  ): { from: string; base: string; active: boolean }[] {
    const names = this.host.dirNames();
    const targets: { from: string; base: string; active: boolean }[] = [];
    const consider = (from: string, base: string, active = false): void => {
      if (decidedAt !== null && !this.predatesQuarantine(from, decidedAt)) return;
      targets.push({ from, base, active });
    };
    const active = join(this.host.dir, `${stem}.jsonl`);
    if (existsSync(active)) consider(active, stem, true);
    for (const sidecar of this.host.legacySidecarsFor(stem, names)) consider(sidecar, stem);
    const months = new Set<string>();
    for (const archive of this.host.archivesForStem(stem, names)) {
      const month = /_(\d{4}-\d{2})\.jsonl$/.exec(archive)?.[1];
      if (month) months.add(month);
    }
    for (const month of this.host.monthsWithArchiveSidecars(stem, names)) months.add(month);
    for (const month of [...months].sort().reverse()) {
      const base = `_archive_${stem}_${month}`;
      const archive = join(this.host.dir, `${base}.jsonl`);
      if (existsSync(archive)) consider(archive, base);
      for (const sidecar of this.host.legacySidecarsFor(base, names)) consider(sidecar, base);
    }
    return targets;
  }

  /** Is every record in `file` older than the quarantine decision? Read from the
   *  back, so it costs one chunk rather than the file. A record we cannot place
   *  counts as older: preserved-and-unreachable beats readable-and-mixed. */
  private predatesQuarantine(file: string, decidedAt: number): boolean {
    for (const record of iterateJsonlBackwardsSync<SessionMessage>(file)) {
      const newest = usableTimestamp(record);
      return newest === null ? true : newest < decidedAt;
    }
    return true;
  }

  /**
   * Move `legacy`'s active transcript and monthly archives onto `stem`, with
   * the transcript lock held.
   *
   * RENAMES ONLY. NOTHING IS EVER REWRITTEN. When the destination is free it is
   * a plain rename; when it is taken the legacy file is renamed to
   * `<base>.legacy-<ts>.jsonl` and becomes a read-only sidecar instead. There
   * is no merge, no seq renumbering and no backup copy, which is the point:
   * every defect review found on this path lived in the merge — an `append()`
   * from a second process erased between the merge's read and its rename, seq
   * shifted under rotation's "already archived" dedupe, a pass that died
   * half-applied and duplicated records on re-run, offsets recomputed after an
   * interrupted run. A single `rename` has none of those states. Each file is
   * one atomic operation, so every crash point leaves a state this function
   * converges on when it runs again.
   */
  private carryLegacyTranscriptFamily(key: string, legacy: string, stem: string): CarryOutcome {
    // RE-CHECKED INSIDE THE LOCK. The probe before the lock is a read of three
    // sources, two of which another process can change while we wait for the
    // lock (it can record a second owner in the ledger, or link a session key
    // into the registry), and what happens below is irreversible.
    const owners = this.probeLegacyStemOwnership(key, legacy);
    if (owners.kind === "shared") return { kind: "ambiguous", others: owners.others };
    if (owners.kind === "unknown") return { kind: "deferred" };

    // Re-listed inside the lock: another process may have done some or all of
    // this between our scan and here.
    const moves = this.host.transcriptFamilyMoves(legacy, stem);
    if (moves.length === 0) return { kind: "done", carried: 0, sidecars: [] };

    let carried = 0;
    const sidecars: string[] = [];
    for (const { from, base, sidecarOnly } of moves) {
      const landed = this.host.carryOntoBase(from, base, sidecarOnly);
      if (landed === null) continue;
      carried++;
      if (LEGACY_SIDECAR_NAME_RE.test(landed)) sidecars.push(landed);
    }
    return { kind: "done", carried, sidecars };
  }

  /**
   * Every OTHER session key we know of that shares `legacy` as its legacy
   * filename stem — i.e. every key whose history could be mixed into the same
   * legacy file — or an explicit "a source could not be read".
   *
   * CASE-FOLDED, because the filesystem underneath usually is: `imessage:A.b`
   * and `imessage:a.b` have legacy stems differing only in case, and on APFS
   * and NTFS those are ONE file. Comparing the stems verbatim answered "sole
   * owner" for a file two keys share.
   *
   * Three sources, because no one of them remembers enough:
   *
   * - THE LEDGER (`_legacy_stems.json`), which is the only source that survives
   *   a key being forgotten. See `LegacyStemLedgerFile` for what erases the
   *   other two.
   * - THE REGISTRY, active and unlinked entries alike, `channelKey` and
   *   `migratedFrom` — the live picture, and the only one that knows about a
   *   key this process has never routed a message for.
   * - THE IN-MEMORY SESSION CACHE, for a key touched in this process before the
   *   registry had an entry for it.
   *
   * AN UNREADABLE SOURCE IS NOT AN EMPTY ONE. Either file existing and failing
   * to parse yields `unknown`, which defers the migration: reading "I cannot
   * tell" as "no other owner" is precisely how a shared file gets adopted.
   *
   * WHAT THIS STILL CANNOT SEE: a key whose registry entry aged out before the
   * ledger existed — i.e. before this code first ran on the install — left no
   * trace anywhere, so its partner's legacy file looks unambiguously
   * single-owner and will be adopted. Nothing in the data can distinguish that
   * from a genuinely single-owner file; the ledger closes the window from here
   * on, it cannot reconstruct what was already discarded.
   */
  probeLegacyStemOwnership(key: string, legacy: string): OwnershipProbe {
    const answer = this.probeLegacyStemOwnershipUncached(key, legacy);
    // REMEMBERED, because `get()` has to be able to tell the one deferral that
    // must not be served (a known-shared file under this key's own name) from
    // every other one. Keyed by session key and dropped when the key settles.
    const previous = this.transcriptProbeAnswer.get(key);
    if (answer.kind === "sole") this.transcriptProbeAnswer.delete(key);
    else if (answer.kind === "unknown" && previous === "shared") {
      // An unreadable source cannot un-share a file we already saw shared:
      // `unknown` means "cannot tell", and the last thing we could tell was
      // that another owner is in there. Keep withholding until a readable
      // probe answers `sole` or the family is parked.
    } else this.transcriptProbeAnswer.set(key, answer.kind);
    // Only a readable `sole` answer ends the withholding here (the settle
    // path above it is the other exit). `unknown` must not: dropping the
    // withheld cache on it would reload the still-mixed file.
    if (answer.kind === "sole") this.releaseWithheldSession(key);
    return answer;
  }

  private probeLegacyStemOwnershipUncached(key: string, legacy: string): OwnershipProbe {
    const others = new Set<string>();
    const target = legacy.toLowerCase();
    const consider = (candidate: string | undefined): void => {
      if (!candidate || candidate === key) return;
      if (legacyTranscriptFileStem(candidate).toLowerCase() !== target) return;
      others.add(candidate);
    };

    const ledger = this.host.ledger.read();
    if (!ledger.ok) return { kind: "unknown", source: this.host.ledger.path };
    // ONE BAD ROW DEFERS ONE STEM. The rest of the ledger is evidence we can
    // still act on, so only a key whose own stem's row could not be read is
    // blind to its partners — and the warn token is per stem, so the line names
    // the row rather than the file.
    if (this.host.ledger.isMalformedStem(target)) {
      return { kind: "unknown", source: `${this.host.ledger.path} (row ${target})` };
    }
    for (const [stem, recorded] of Object.entries(ledger.stems)) {
      if (stem.toLowerCase() !== target) continue;
      for (const owner of recorded) consider(owner);
    }

    // Not while a registry critical section is open: `mutateRegistry` has
    // already forced a fresh read, and re-reading would discard the in-memory
    // mutation it is in the middle of making (`migrateSessionKey` reaches here).
    if (!isFileLockHeldSync(this.host.registryLockPath)) this.host.loadRegistry();
    if (this.host.registryLoadError() !== null) return { kind: "unknown", source: this.host.registryPath };
    for (const entry of this.host.registry()) {
      consider(entry.channelKey);
      consider(entry.migratedFrom);
    }
    for (const cached of this.host.sessions.keys()) consider(cached);
    // A NAMED OWNER BEATS AN UNREADABLE ONE. Ambiguity only ever grows, so a
    // partner we CAN see settles the question whatever else is unreadable — and
    // `shared` is the answer that parks the family, while `unknown` would leave a
    // stable-stem key reading the mixed file.
    if (others.size > 0) return { kind: "shared", others: [...others].sort() };

    // AND A HEALED LEDGER IS NOT A CLEAN ONE. The `_legacy_stems.json.corrupt-*`
    // copies beside it are the only record that some stem's owners were ever
    // unreadable, and they outlive the process that made them — which is the
    // whole point: the malformed-row set above is empty in every OTHER process,
    // so without this, `sole` is exactly what the next process answers for a file
    // whose partner was named in nothing but the rows that were moved aside.
    const heldBy = this.host.ledger.heldByCorrupt(target, ledger.stems);
    if (heldBy !== null) {
      const file = join(this.host.dir, heldBy);
      warnOnce(this.legacyStemLedgerCorruptWarned, `${heldBy}\u0000${target}`, () => log.warn(
        { file, stem: target },
        "Deferring legacy transcript migration: a quarantined copy of the legacy transcript stem ledger may name "
        + "another owner of this transcript's stem, and the healed ledger no longer records that it ever did. "
        + "RELEASE THE HOLD BY DELETING THAT `.corrupt-` FILE once its rows have been read (or by repairing it into "
        + "valid JSON); until then every migration it covers stays deferred",
      ));
      return { kind: "unknown", source: file };
    }
    return { kind: "sole" };
  }

  /**
   * What the legacy-transcript migration still owes, for an operator.
   *
   * TWO HALVES WITH DIFFERENT LIFETIMES, and mixing them up is what made the
   * daemon's start-up line misleading. `ambiguous`, `sidecars` and `orphans` are
   * read off the DIRECTORY, so they are accurate before any key has been
   * touched. `settled` and `deferred` are what THIS PROCESS tried and could not
   * finish — necessarily empty until keys start arriving, which is why the
   * daemon logs the disk half at start and the whole thing again a few minutes
   * in (see `Agent.start`).
   *
   * `orphans` are sidecars with no canonical file beside them
   * (`<base>.legacy-<ts>.jsonl` with no `<base>.jsonl`): the residue of a re-key
   * interrupted between moving an archive and moving its sidecars. Readers do
   * cover them — that is what the union month set in `transcriptReadSet` is for
   * — so this is an operator hint about an unfinished pass, not lost history.
   *
   * TODO(tomo status): surface this as a `tomo status` field. Deliberately not
   * built here — the shape is what this PR owes, the CLI is a separate change.
   */
  migrationStatus(): {
    settled: boolean;
    deferred: string[];
    ambiguous: string[];
    sidecars: string[];
    orphans: string[];
  } {
    let names: string[];
    try {
      names = readdirSync(this.host.dir);
    } catch {
      names = [];
    }
    const ambiguous = new Set(this.transcriptAmbiguousStems);
    for (const name of names) {
      if (!AMBIGUOUS_NAME_RE.test(name)) continue;
      const base = name.replace(AMBIGUOUS_NAME_RE, "");
      const archive = /^_archive_(.+)_\d{4}-\d{2}$/.exec(base);
      ambiguous.add((archive ? archive[1] : base).toLowerCase());
    }
    const deferred = [...this.transcriptMigrationRetryAt.keys()].sort();
    const present = new Set(names);
    const sidecars = names.filter((n) => LEGACY_SIDECAR_NAME_RE.test(n)).sort();
    return {
      settled: deferred.length === 0,
      deferred,
      ambiguous: [...ambiguous].sort(),
      sidecars,
      orphans: sidecars.filter((n) => !present.has(`${n.replace(LEGACY_SIDECAR_NAME_RE, "")}.jsonl`)),
    };
  }
}
