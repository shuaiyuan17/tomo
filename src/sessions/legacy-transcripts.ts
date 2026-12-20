/**
 * The legacy transcript filename migration: each key's files move from the old
 * many-to-one names (`legacyTranscriptFileStem`) to collision-free ones, a
 * family more than one key shared is refused or parked, and a known-mixed file
 * is withheld until parked. Rules: src/sessions/AGENTS.md. Only for transcripts
 * from before v0.10.0; deletable whole (with its calls in store.ts) once those
 * are no longer upgraded. It reaches the store only through
 * `LegacyTranscriptHost`.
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

/** A handful of renames: past a second the holder is wedged, and waiting longer only blocks an inbound message. */
const TRANSCRIPT_LOCK_OPTIONS: FileLockOptions = { timeoutMs: 1_000 };

/** Throttles retries of an unfinished migration, so an unsettled key does not pay the lock timeout on every message. */
const TRANSCRIPT_MIGRATION_RETRY_MS = 60_000;

/** Values the store reassigns (`registry`, `registryLoadError`) are functions, so every read sees its current state. */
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
  /** Settled keys (carried over, refused as ambiguous, or never there); never one only attempted. */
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
  /** `shared` on a key that keeps its legacy stem is the one state where reading the file would mix two sessions. */
  private transcriptProbeAnswer = new Map<string, "shared" | "unknown">();
  /** Served an empty session (own file known-mixed, not parked yet), so an `append()` meanwhile keeps one session. */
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
   * Carry `key`'s files to the collision-free name, once per key per process.
   * True when settled, false to retry. Every key is checked for ownership, not
   * only those whose stem changed: `dm:a:b` keeps `dm_a_b.jsonl` while `dm:a_b`
   * moves, so the stable key is left on the shared file. Another known owner
   * (case-folded) means nothing is merged or guessed; an unreadable source
   * means not settled ("cannot see another owner" never reads as "none").
   *
   * Never throws: it runs on every inbound message. A key is marked settled
   * only once the migration finished: marked on a failed attempt, the next
   * `append()` would go to the new stem and the old history would vanish from
   * every reader while intact on disk. Retries are throttled
   * (`TRANSCRIPT_MIGRATION_RETRY_MS`).
   */
  ensureTranscriptMigrated(key: string): boolean {
    if (this.host.readOnly) return true;
    if (this.transcriptMigrationChecked.has(key)) return true;
    // Re-entrancy guard; reported settled since only the migration itself sees this state.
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
   * Only a key that keeps its legacy stem can be served a mixed file. An
   * `.ambiguous-` marker ends the withholding even while archives are still
   * being parked: the active name is then the key's own fresh transcript.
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
   * Cached, so appends in this window keep one session. An append still lands
   * in the mixed file, the one window a known-shared file can grow; its records
   * are parked with the family, which beats dropping the message.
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

  /** Another process may have parked the family and written fresh history: the cached empty session would hide it and reuse a seq. */
  private releaseWithheldSession(key: string): void {
    if (!this.transcriptWithheld.has(key)) return;
    this.host.dropCachedSession(key);
  }

  /** True when settled (carried over, refused, or nothing there). */
  private migrateLegacyTranscript(key: string): boolean {
    const legacy = legacyTranscriptFileStem(key);
    const stem = transcriptFileStem(key);
    // Nothing named after the legacy stem: no ownership question (`existsSync` first, as the cheap test).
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

    // Settled only if nothing legacy-named is left; every step is an idempotent rename, so leftovers are retried.
    const settled = this.host.transcriptFamilyMoves(legacy, stem).length === 0;
    if (settled) this.host.ledger.pruneFor(legacy);
    return settled;
  }

  /** Leave the file (a key that moves) or park it (one that does not). True when final: ambiguity only grows. */
  private refuseSharedLegacyStem(key: string, legacy: string, stem: string, others: string[]): boolean {
    // At once: the ledger is the only source that survives every key involved being forgotten.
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
   * Park a shared family a stable-stem key sits on as `.ambiguous-<ts>.jsonl`,
   * kept for a human (records carry `channel` and `senderName`). The marker
   * records the decision (the fresh file has the mixed one's name), not that
   * the work finished, so the family is rescanned on every attempt: a file
   * whose newest record predates the decision is mixed and parked, one grown
   * since is the key's own, and an unreadable one counts as mixed.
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
          // The active file first, and nothing else if it cannot move: a marker
          // beside an archive would make the grown active file look post-decision.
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

  /** The oldest `.ambiguous-<ts>`, so the line between mixed and own history never moves forward on a retry. Null: not decided. */
  private quarantineDecisionTime(stem: string): number | null {
    let oldest: number | null = null;
    for (const name of this.host.quarantinedNamesFor(stem)) {
      const at = suffixedNameTime(name);
      if (at !== null && (oldest === null || at < oldest)) oldest = at;
    }
    return oldest;
  }

  /** Readable-named files holding only pre-decision records, active file first. */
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

  /** Reads only the newest record. One that cannot be placed counts as older: parked beats readable-and-mixed. */
  private predatesQuarantine(file: string, decidedAt: number): boolean {
    for (const record of iterateJsonlBackwardsSync<SessionMessage>(file)) {
      const newest = usableTimestamp(record);
      return newest === null ? true : newest < decidedAt;
    }
    return true;
  }

  /** Renames only, under the transcript lock; a taken destination makes a read-only sidecar. Each step is atomic, so a re-run converges. */
  private carryLegacyTranscriptFamily(key: string, legacy: string, stem: string): CarryOutcome {
    // Re-checked inside the lock: another owner may have been recorded, and what follows is irreversible.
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
   * Every other known key with the stem `legacy` (case-folded: APFS and NTFS
   * fold names), or `unknown` when a source does not parse. Three sources,
   * since none remembers enough alone: the ledger (survives forgetting), the
   * registry (keys this process never routed), the session cache. Blind spot:
   * a key that expired before the ledger existed left no trace.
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

    // Not inside a registry critical section: re-reading would discard the mutation in progress.
    if (!isFileLockHeldSync(this.host.registryLockPath)) this.host.loadRegistry();
    if (this.host.registryLoadError() !== null) return { kind: "unknown", source: this.host.registryPath };
    for (const entry of this.host.registry()) {
      consider(entry.channelKey);
      consider(entry.migratedFrom);
    }
    for (const cached of this.host.sessions.keys()) consider(cached);
    // A visible partner settles it whatever else is unreadable: `shared` parks
    // the family, where `unknown` would leave a stable-stem key reading it.
    if (others.size > 0) return { kind: "shared", others: [...others].sort() };

    // A healed ledger is not a clean one: the `.corrupt-` copies are the only record that some stem's owners were unreadable.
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
   * For an operator. `ambiguous`, `sidecars` and `orphans` come off the
   * directory; `settled` and `deferred` mean something only once keys were
   * touched. `orphans` (sidecars with no canonical file, from an interrupted
   * re-key) are still read, so they are a hint, not lost history.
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
      ambiguous.add((archive?.[1] ?? base).toLowerCase());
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
