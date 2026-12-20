/**
 * The legacy transcript filename migration: carrying each key's transcript
 * files from the old many-to-one names (`legacyTranscriptFileStem`) to the
 * collision-free ones (`transcriptFileStem`), refusing or parking a family that
 * more than one key shared, and withholding a known-mixed file until it is
 * parked. The rules are in src/sessions/AGENTS.md; the reasoning is in the
 * header of `ensureTranscriptMigrated`.
 *
 * It exists only for transcripts written before v0.10.0; on a later install
 * every key settles on its first touch. Once upgrades from before v0.10.0 are
 * no longer supported, this file can be deleted whole, with its calls in
 * store.ts. It reaches the store only through `LegacyTranscriptHost`; what
 * both use (the sidecar read path, the family moves, the move primitive) stays
 * in the store.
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
  familyMonths, freeSuffixedName, suffixedNameTime,
} from "./transcript-names.js";
import type { LegacyStemLedger } from "./legacy-stem-ledger.js";
import { usableTimestamp } from "./transcript-order.js";
import {
  renameIfPresent, warnOnce,
  type OwnershipProbe, type CarryOutcome,
} from "./store-support.js";

/**
 * The critical section is a handful of renames, once per key per process, so a
 * wait past a second means the holder is wedged; waiting longer only blocks an
 * inbound message for a migration a retry can redo.
 */
const TRANSCRIPT_LOCK_OPTIONS: FileLockOptions = { timeoutMs: 1_000 };

/**
 * How long a key whose migration did not complete (lock held elsewhere, a
 * rename raced, ownership unreadable, a move failed part-way) waits before the
 * next inbound message retries it. The key stays unsettled, but must not pay a
 * 1 s lock timeout on every message.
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
  quarantinedNamesFor(stem: string, names?: readonly string[]): string[];
  transcriptFamilyMoves(from: string, to: string): { from: string; base: string; sidecarOnly: boolean }[];
  carryOntoBase(from: string, base: string, sidecarOnly: boolean): string | null;
  dropCachedSession(key: string): void;
}

export class LegacyTranscriptMigration {
  /** Keys whose legacy-named files are settled: carried over, refused as
   *  ambiguous, or never there. Never a key whose migration was only attempted
   *  (see `ensureTranscriptMigrated`). */
  private transcriptMigrationChecked = new Set<string>();
  /** Keys with a migration attempt on the stack, so a nested `transcriptPath`
   *  cannot recurse into it. */
  private transcriptMigrationInFlight = new Set<string>();
  /** Keys whose last migration attempt did not complete, and the wall-clock
   *  time from which the next inbound message may try again. */
  private transcriptMigrationRetryAt = new Map<string, number>();
  /** Legacy stems already reported as shared: one warn per collision per
   *  process, not one per message. */
  private transcriptCollisionWarned = new Set<string>();
  /** Ditto for a migration skipped because the transcript lock was held. */
  private transcriptLockWarned = new Set<string>();
  /** Ditto for a quarantine pass that left part of a shared family readable. */
  private transcriptQuarantineIncompleteWarned = new Set<string>();
  /** Ditto for an ownership source (`_sessions.json`, `_legacy_stems.json`)
   *  that could not be read, which defers every key's migration. */
  private transcriptSourceWarned = new Set<string>();
  /** Case-folded legacy stems found shared by more than one key (for
   *  `migrationStatus()`). */
  private transcriptAmbiguousStems = new Set<string>();
  /**
   * The last answer `probeLegacyStemOwnership` gave for a key while its
   * migration is unsettled. `shared` on a key that keeps its legacy stem is the
   * one state in which reading the file would mix two sessions (see `get()`).
   */
  private transcriptProbeAnswer = new Map<string, "shared" | "unknown">();
  /** Keys served an empty session because their own file is known-mixed and
   *  not parked yet, so an `append()` in that window keeps one session rather
   *  than restarting it. */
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
   * question is settled for this key, false when it must be retried.
   *
   * Only a key whose stem changed has files to move, but every key is checked
   * for ownership: `dm:a:b` keeps `dm_a_b.jsonl` while `dm:a_b` takes a hash
   * suffix, so the stable key is the one left on the shared file. The check
   * reads memory and one small JSON file, takes no lock, and is memoized.
   *
   * The legacy name is many-to-one, so a legacy file may hold one key's history
   * or several interleaved, and nothing on disk says which:
   *
   * - No other known key maps to the stem (case-folded, as APFS and NTFS
   *   compare names): the files are this key's and are renamed.
   * - Another key does: ambiguous, nothing merged or guessed. A key that moves
   *   leaves the legacy file in place (the only record of the mixed history)
   *   and starts fresh. A key that keeps its stem cannot, since the mixed file
   *   is its own active name, so the family is parked as `.ambiguous-<ts>.jsonl`.
   * - A source could not be read (`_sessions.json`, `_legacy_stems.json`): not
   *   settled, retried later. "Cannot see another owner" never reads as "none".
   *
   * Never throws: it runs under `get()` and `append()` on every inbound message.
   * Any failure means "don't migrate", logged once, and retried.
   *
   * A key is marked settled only once the migration finished. Marking it on a
   * failed attempt (typically the lock held by a CLI against a live daemon)
   * would let the triggering message `append()` under the new stem, and every
   * reader resolves through the new stem, so the old history would vanish while
   * intact on disk. Instead the retry is throttled
   * (`TRANSCRIPT_MIGRATION_RETRY_MS`), and a retry that finds the destination
   * taken turns the legacy file into a read-only sidecar.
   */
  ensureTranscriptMigrated(key: string): boolean {
    if (this.host.readOnly) return true;
    if (this.transcriptMigrationChecked.has(key)) return true;
    // Re-entrancy guard: `migrateLegacyTranscript` may call anything on the
    // store without a stray `transcriptPath` recursing in here. Reported as
    // settled because only the migration itself can see this state.
    if (this.transcriptMigrationInFlight.has(key)) return true;
    const retryAt = this.transcriptMigrationRetryAt.get(key);
    // Throttled and still unsettled: `migrateSessionKeyLocked` refuses to re-key
    // on false, since it is not yet known which files are this key's.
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
   * Is this key's own active filename known to hold more than one key's
   * history, with the quarantine not yet done?
   *
   * Only a key that keeps its legacy stem can be: a key whose stem changed
   * leaves the mixed file under a name it no longer reads. An `.ambiguous-`
   * marker means the decision was taken and the active name is the key's own
   * fresh transcript, so it ends the withholding even while
   * `quarantineAmbiguousFamily` is still parking archives.
   */
  withholdsTranscript(key: string): boolean {
    return !this.ensureTranscriptMigrated(key) && this.servesMixedTranscript(key);
  }

  servesMixedTranscript(key: string): boolean {
    if (this.transcriptProbeAnswer.get(key) !== "shared") return false;
    const stem = transcriptFileStem(key);
    // Not `safeKey`: that would re-enter the migration we are reporting on.
    if (stem !== legacyTranscriptFileStem(key)) return false;
    try {
      return this.host.quarantinedNamesFor(stem).length === 0;
    } catch {
      // Whether the family was parked is unknown: keep withholding.
      return true;
    }
  }

  /**
   * The empty session a key is served while its own transcript is known-mixed.
   *
   * Cached and remembered as withheld, so an `append()` in this window keeps
   * one session instead of restarting from an empty tail each message. The
   * append still lands in the mixed file (`transcriptPath(key)` is that name):
   * the one window in which a known-shared file can grow. Its records are
   * parked with the family when the quarantine lands; dropping the message
   * would be worse.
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
   * Stop serving the empty withheld session, so the next `get()` reloads the
   * tail (and re-derives seq) from disk. Another process may have parked the
   * family and written fresh history meanwhile; serving the cached empty
   * session would hide it, and `getLastSeq` would hand out a seq already used.
   */
  private releaseWithheldSession(key: string): void {
    if (!this.transcriptWithheld.has(key)) return;
    this.host.dropCachedSession(key);
  }

  /**
   * One migration attempt. True when settled (everything carried over, refused,
   * or nothing there), false when it should be retried.
   */
  private migrateLegacyTranscript(key: string): boolean {
    const legacy = legacyTranscriptFileStem(key);
    const stem = transcriptFileStem(key);
    // Nothing named after the legacy stem: no ownership question. The same
    // predicate decides "settled" at the bottom. `existsSync` goes first as
    // the cheap test; a key with no files costs one directory listing.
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

    // A key that keeps its legacy stem has nothing to move; `from === to` would
    // read as "destination taken" and sidecar the live transcript.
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
      // Another process is mid-migration: skip, without settling (see
      // `ensureTranscriptMigrated`).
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
      // The files moved under any cached session: drop it so the next `get()`
      // reloads the tail (and `getLastSeq` re-derives) from disk.
      this.host.dropCachedSession(key);
    }
    if (outcome.sidecars.length > 0) {
      log.warn(
        { key, from: legacy, to: stem, sidecars: outcome.sidecars },
        "Legacy transcript kept as a read-only sidecar beside the migrated file, because the migrated name was "
        + "already in use: it is searched and loaded like the rest of the history, and never appended to or rotated",
      );
    }

    // Settled only if nothing legacy-named is left. Every step is an idempotent
    // rename, so anything left over (an EACCES on one archive, an unresolved
    // name collision) is simply retried.
    const settled = this.host.transcriptFamilyMoves(legacy, stem).length === 0;
    if (settled) this.host.ledger.pruneFor(legacy);
    return settled;
  }

  /**
   * The legacy stem is shared. Record it, warn once, and either leave the file
   * alone (a key that moves) or park it (a key that does not).
   *
   * Returns true when the refusal is final: ambiguity only grows, so the only
   * reason to come back is a ledger write that did not land.
   */
  private refuseSharedLegacyStem(key: string, legacy: string, stem: string, others: string[]): boolean {
    // Persist the collision at once, wherever it was seen (the session cache
    // included): the ledger is the only source that survives every key
    // involved being forgotten.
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
   * Park a shared family that a stable-stem key sits on as `.ambiguous-<ts>.jsonl`.
   *
   * `dm:a:b` and `dm:a_b` both map to `dm_a_b.jsonl` and `dm:a:b` keeps that
   * name, so leaving the file in place would have this key read and append to
   * the mixed history. The family is renamed out of every read and write path
   * and kept for a human (`cat ~/.tomo/data/sessions/dm_a_b.ambiguous-*.jsonl`;
   * records carry `channel` and `senderName`).
   *
   * The parked name is also the record of the decision: the key's fresh file
   * has the same name as the mixed one, and without a marker every restart
   * would park the fresh history again.
   *
   * The marker says the decision was taken, not that the work finished, so the
   * family is rescanned on every attempt, and settled means no file of it is
   * left under a name a reader resolves. The decision time in the marker's name
   * divides the two: a file whose newest record predates it is mixed and is
   * parked, a file that has grown since is the key's own. A file with nothing
   * readable counts as mixed (preserve rather than serve).
   */
  private quarantineAmbiguousFamily(key: string, stem: string, others: string[]): boolean {
    const decidedAt = this.quarantineDecisionTime(stem);
    let parked: string[];
    try {
      parked = withFileLockSync(this.transcriptLockPath, () => {
        const moved: string[] = [];
        // Re-listed inside the lock.
        const targets = this.mixedFamilyTargets(stem, decidedAt);
        for (const { from, base, active } of targets) {
          const to = freeSuffixedName(this.host.dir, base, "ambiguous");
          if (to && renameIfPresent(from, to)) {
            moved.push(basename(to));
            continue;
          }
          // The active file goes first, and nothing else moves if it cannot: a
          // marker beside an archive would date the decision, and the still-live
          // active file, grown since, would then look post-decision and never
          // be parked.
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
    // Rescan against the current marker: anything still readable and
    // pre-decision means the work is unfinished.
    const left = this.mixedFamilyTargets(stem, this.quarantineDecisionTime(stem));
    if (left.length > 0) {
      // Once per stem per process; the retry runs every
      // `TRANSCRIPT_MIGRATION_RETRY_MS` until it lands.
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
   * When the decision to park `stem`'s family was first taken (the oldest
   * `.ambiguous-<ts>` name in it), or null when it has not been.
   *
   * The oldest, so the line between mixed history and the key's own is the
   * same on every attempt; the newest would move it forward and a retry would
   * park the key's own history. Second resolution, which errs toward leaving a
   * file alone.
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
   * Every file of `stem`'s family still under a readable name and holding only
   * pre-decision records: what a quarantine attempt still owes. The active file
   * comes first (see the caller).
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
    for (const month of familyMonths(stem, names)) {
      const base = `_archive_${stem}_${month}`;
      const archive = join(this.host.dir, `${base}.jsonl`);
      if (existsSync(archive)) consider(archive, base);
      for (const sidecar of this.host.legacySidecarsFor(base, names)) consider(sidecar, base);
    }
    return targets;
  }

  /** Is every record in `file` older than the quarantine decision? Reads only
   *  the newest record. A record that cannot be placed counts as older:
   *  parked beats readable-and-mixed. */
  private predatesQuarantine(file: string, decidedAt: number): boolean {
    for (const record of iterateJsonlBackwardsSync<SessionMessage>(file)) {
      const newest = usableTimestamp(record);
      return newest === null ? true : newest < decidedAt;
    }
    return true;
  }

  /**
   * Move `legacy`'s active transcript and monthly archives onto `stem`, with
   * the transcript lock held. Renames only, never a rewrite or merge: a free
   * destination is a plain rename, a taken one makes the legacy file a
   * read-only sidecar (see `carryOntoBase`). Each file is one atomic step, so
   * every crash point leaves a state a re-run converges on.
   */
  private carryLegacyTranscriptFamily(key: string, legacy: string, stem: string): CarryOutcome {
    // Re-checked inside the lock: another process may have recorded a second
    // owner in the ledger or registry meanwhile, and what follows is
    // irreversible.
    const owners = this.probeLegacyStemOwnership(key, legacy);
    if (owners.kind === "shared") return { kind: "ambiguous", others: owners.others };
    if (owners.kind === "unknown") return { kind: "deferred" };

    // Re-listed inside the lock: another process may have done some of this.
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
   * Every other known session key whose legacy stem is `legacy` (whose history
   * could be mixed into the same file), or `unknown` when a source could not be
   * read. Compared case-folded: on APFS and NTFS `imessage:A.b` and
   * `imessage:a.b` name one file.
   *
   * Three sources, since none remembers enough alone:
   * - the ledger (`_legacy_stems.json`), the only one that survives a key being
   *   forgotten (see `LegacyStemLedgerFile`);
   * - the registry, active and unlinked entries, `channelKey` and
   *   `migratedFrom`: the only one that knows keys this process never routed;
   * - the session cache, for a key touched before the registry had an entry.
   *
   * A source that exists and fails to parse yields `unknown`, which defers.
   *
   * Blind spot: a key whose registry entry expired before the ledger was first
   * written left no trace, so its partner's file looks single-owner and is
   * adopted. Nothing in the data can tell that apart.
   */
  probeLegacyStemOwnership(key: string, legacy: string): OwnershipProbe {
    const answer = this.probeLegacyStemOwnershipUncached(key, legacy);
    // Remembered so `get()` can tell the one deferral that must not be served (a
    // known-shared file under the key's own name) from the others.
    const previous = this.transcriptProbeAnswer.get(key);
    if (answer.kind === "sole") this.transcriptProbeAnswer.delete(key);
    else if (answer.kind === "unknown" && previous === "shared") {
      // `unknown` cannot un-share a file already seen shared: keep withholding
      // until a readable probe answers `sole` or the family is parked.
    } else this.transcriptProbeAnswer.set(key, answer.kind);
    // Only `sole` ends the withholding here (settling is the other exit);
    // dropping the cache on `unknown` would reload the still-mixed file.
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
    // One bad row defers only its own stem; the source names the row.
    if (this.host.ledger.isMalformedStem(target)) {
      return { kind: "unknown", source: `${this.host.ledger.path} (row ${target})` };
    }
    for (const [stem, recorded] of Object.entries(ledger.stems)) {
      if (stem.toLowerCase() !== target) continue;
      for (const owner of recorded) consider(owner);
    }

    // Not inside a registry critical section: `mutateRegistry` already read
    // fresh, and re-reading would discard the mutation in progress
    // (`migrateSessionKey` reaches here).
    if (!isFileLockHeldSync(this.host.registryLockPath)) this.host.loadRegistry();
    if (this.host.registryLoadError() !== null) return { kind: "unknown", source: this.host.registryPath };
    for (const entry of this.host.registry()) {
      consider(entry.channelKey);
      consider(entry.migratedFrom);
    }
    for (const cached of this.host.sessions.keys()) consider(cached);
    // A visible partner settles it whatever else is unreadable (ambiguity only
    // grows), and `shared` parks the family where `unknown` would leave a
    // stable-stem key reading the mixed file.
    if (others.size > 0) return { kind: "shared", others: [...others].sort() };

    // A healed ledger is not a clean one: the `.corrupt-` copies are the only
    // record, in any other process, that some stem's owners were unreadable
    // (see `CorruptLedgerHold`).
    const heldBy = this.host.ledger.heldByCorrupt(target, ledger.stems);
    if (heldBy === this.host.dir) return { kind: "unknown", source: heldBy };
    if (heldBy !== null) {
      warnOnce(this.legacyStemLedgerCorruptWarned, `${heldBy}\u0000${target}`, () => log.warn(
        { file: heldBy, stem: target },
        "Deferring legacy transcript migration: a quarantined copy of the legacy transcript stem ledger may name "
        + "another owner of this transcript's stem, and the healed ledger no longer records that it ever did. "
        + "RELEASE THE HOLD BY DELETING THAT `.corrupt-` FILE once its rows have been read (or by repairing it into "
        + "valid JSON); until then every migration it covers stays deferred",
      ));
      return { kind: "unknown", source: heldBy };
    }
    return { kind: "sole" };
  }

  /**
   * What the legacy-transcript migration still owes, for an operator.
   *
   * `ambiguous`, `sidecars` and `orphans` are read off the directory, so they
   * are accurate at once. `settled` and `deferred` describe what this process
   * tried and could not finish, so they mean nothing until keys are touched;
   * the daemon logs the disk half at start and the whole again a few minutes in
   * (src/agent/maintenance.ts).
   *
   * `orphans` are sidecars with no canonical file beside them, left by a re-key
   * interrupted between moving an archive and its sidecars. Readers still cover
   * them (`familyMonths`), so this is a hint about an unfinished pass, not lost
   * history.
   *
   * TODO: surface this as a `tomo status` field.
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
