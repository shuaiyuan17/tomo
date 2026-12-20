/**
 * The legacy stem ownership ledger (`_legacy_stems.json`): which keys have
 * owned each legacy transcript stem, so a migration still sees an owner the
 * registry forgot, and the quarantine of rows or files that will not parse.
 * Its lock is always innermost (registry → transcript → ledger), and nothing
 * here takes another, so no two processes can build a cycle.
 */
import { readFileSync, existsSync, renameSync, statSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { log } from "../logger.js";
import { isEnoent, writeJsonAtomicSync } from "../fs-utils.js";
import { withFileLockSync, type FileLockOptions } from "../file-lock.js";
import { legacyTranscriptFileStem, LEGACY_STEM_LEDGER_FILENAME, stemHasFilesOnDisk, fileTimestamp } from "./transcript-names.js";
import { NO_CORRUPT_LEDGER_HOLD, type LegacyStemLedgerFile, type CorruptLedgerHold } from "./store-support.js";

/** The `stems` object of a parsed ledger file, or null when it is missing or
 *  not a plain object (the file is then unreadable as a whole). */
function ledgerStems(data: unknown): Record<string, unknown> | null {
  const stems = (data as Partial<LegacyStemLedgerFile> | null)?.stems;
  if (!stems || typeof stems !== "object" || Array.isArray(stems)) return null;
  return stems as Record<string, unknown>;
}

/** Empty strings pass (never written, skipped by the probe); the `.corrupt-` copies use the stricter `isRepairedOwnerList`. */
function isOwnerList(owners: unknown): owners is string[] {
  return Array.isArray(owners) && owners.every((key) => typeof key === "string");
}

/** No empty owner, so a hand repair that left a blank one keeps holding its stem. */
function isRepairedOwnerList(owners: unknown): owners is string[] {
  return isOwnerList(owners) && owners.every((owner) => owner.length > 0);
}

/** Every key's first touch reads the ledger: a failed lock or rename is not retried per message. */
const LEDGER_QUARANTINE_RETRY_MS = 60_000;

export class LegacyStemLedger {
  private readonly dir: string;
  private readonly readOnly: boolean;
  private readonly ledgerLockOptions: FileLockOptions;
  /** The ledger's read failure is logged once per streak, not once per key. */
  private legacyStemLedgerErrorLogged = false;
  /** Case-folded stems whose row did not parse: only their migrations defer. */
  private legacyStemLedgerMalformedStems = new Set<string>();
  /** The whole file was moved aside: fail closed, since absent otherwise means "nothing was ever shared". */
  private legacyStemLedgerUnparseable = false;
  /** When the next whole-file quarantine may be tried, after one that failed. */
  private quarantineRetryAt = 0;
  /** One row-healing attempt per streak, not one per key touch. */
  private legacyStemLedgerHealAttempted = false;
  /** Keyed by the copies' names, sizes and mtimes, so deleting or repairing one invalidates it. */
  private legacyStemLedgerCorruptCache: { signature: string; hold: CorruptLedgerHold } | null = null;
  /** The directory listing's failure is logged once per process. */
  private corruptScanErrorLogged = false;

  constructor(opts: { dir: string; readOnly: boolean; lockOptions: FileLockOptions }) {
    this.dir = opts.dir;
    this.readOnly = opts.readOnly;
    this.ledgerLockOptions = opts.lockOptions;
  }

  /** A case-folded stem whose ledger row could not be parsed in this process. */
  isMalformedStem(stem: string): boolean {
    return this.legacyStemLedgerMalformedStems.has(stem);
  }

  /** The directory's entry names: `[]` when it does not exist, null when it
   *  exists and cannot be listed. */
  private dirNames(): string[] | null {
    try {
      return readdirSync(this.dir);
    } catch (err) {
      if (isEnoent(err)) return [];
      if (!this.corruptScanErrorLogged) {
        this.corruptScanErrorLogged = true;
        log.warn({ err, dir: this.dir }, "Could not list the sessions directory for quarantined ledger copies; every migration they could cover stays deferred");
      }
      return null;
    }
  }
  get path(): string {
    return join(this.dir, LEGACY_STEM_LEDGER_FILENAME);
  }

  /** Advisory lock for the ledger's read-modify-write; the innermost lock (see
   *  the file header). */
  private get legacyStemLedgerLockPath(): string {
    return `${this.path}.lock`;
  }

  /**
   * Legacy stem → owning keys. A file that will not parse answers `ok: false`
   * (it may name the very owner that makes a transcript ambiguous). Rows parse
   * one at a time, so a bad row defers only its stem (`malformed`). Never
   * throws (runs under `get()`) and never writes (callers may hold locks).
   */
  load():
    { ok: true; stems: Record<string, string[]>; malformed: string[] } | { ok: false } {
    if (this.legacyStemLedgerUnparseable && !existsSync(this.path)) {
      // The bytes moved to `.corrupt-<ts>`: absent must not read as "nothing recorded".
      return { ok: false };
    }
    if (!existsSync(this.path)) return { ok: true, stems: {}, malformed: [] };
    let data: unknown;
    try {
      data = JSON.parse(readFileSync(this.path, "utf-8"));
    } catch (err) {
      this.noteLegacyStemLedgerUnreadable(err);
      return { ok: false };
    }
    const stems = ledgerStems(data);
    if (stems === null) {
      this.noteLegacyStemLedgerUnreadable(new Error("missing or malformed `stems` object"));
      return { ok: false };
    }
    const good: Record<string, string[]> = {};
    const malformed: string[] = [];
    for (const [stem, owners] of Object.entries(stems)) {
      if (isOwnerList(owners)) {
        good[stem] = owners;
        continue;
      }
      malformed.push(stem);
      // For the process's life: once healing takes the row out, this set and the copy are all that say it was unreadable.
      this.legacyStemLedgerMalformedStems.add(stem.toLowerCase());
    }
    if (malformed.length > 0) {
      this.noteLegacyStemLedgerUnreadable(
        new Error(`malformed owner list for ${malformed.length} stem(s): ${malformed.map((x) => JSON.stringify(x)).join(", ")}`),
      );
    } else {
      this.legacyStemLedgerErrorLogged = false;
      this.legacyStemLedgerHealAttempted = false;
      this.legacyStemLedgerUnparseable = false;
    }
    return { ok: true, stems: good, malformed };
  }

  /** `load` plus the two repairs, here because this path is never mid-write and the write paths refuse while it is unreadable. */
  read():
    { ok: true; stems: Record<string, string[]>; malformed: string[] } | { ok: false } {
    const loaded = this.load();
    if (this.readOnly) return loaded;
    if (loaded.ok && loaded.malformed.length === 0) return loaded;
    if (loaded.ok) {
      if (!this.healLegacyStemLedgerRows()) return loaded;
      const reread = this.load();
      // The stems whose rows were bad stay in `legacyStemLedgerMalformedStems`,
      // so they keep deferring even though the re-read no longer lists them.
      return reread.ok ? { ...reread, malformed: loaded.malformed } : reread;
    }
    this.quarantineUnparseableLedger();
    return { ok: false };
  }

  /**
   * Unparseable rows go verbatim to a `.corrupt-<ts>` sibling (written first, so
   * a crash leaves them in two places, never none), good ones are rewritten
   * atomically under the lock. One attempt per failure streak.
   */
  private healLegacyStemLedgerRows(): boolean {
    if (this.legacyStemLedgerHealAttempted) return false;
    this.legacyStemLedgerHealAttempted = true;
    try {
      return withFileLockSync(this.legacyStemLedgerLockPath, () => {
        // Re-read inside the lock: another process may have repaired or
        // replaced the file meanwhile.
        let data: unknown;
        try {
          data = JSON.parse(readFileSync(this.path, "utf-8"));
        } catch {
          return false;
        }
        const stems = ledgerStems(data);
        if (stems === null) return false;
        const good: Record<string, unknown> = {};
        const bad: Record<string, unknown> = {};
        for (const [stem, owners] of Object.entries(stems)) {
          if (isOwnerList(owners)) good[stem] = owners;
          else bad[stem] = owners;
        }
        if (Object.keys(bad).length === 0) return true;
        const to = this.freeLegacyStemLedgerCorruptName();
        if (to === null) return false;
        // Verbatim, for a human to look at.
        writeJsonAtomicSync(to, { version: 1, stems: bad });
        writeJsonAtomicSync(this.path, { version: 1, stems: good });
        log.warn(
          { file: this.path, to, stems: Object.keys(bad) },
          "Moved unreadable rows out of the legacy transcript stem ledger into a `.corrupt-` sibling and kept the "
          + "readable ones; only the sessions named by those rows stay deferred, and the quarantined copy is the "
          + "only record of the owners they held",
        );
        return true;
      }, this.ledgerLockOptions);
    } catch (err) {
      log.warn(
        { err, file: this.path },
        "Could not move the unreadable rows out of the legacy transcript stem ledger; every session named by a bad "
        + "row stays deferred",
      );
      return false;
    }
  }

  /**
   * The bytes are kept and nothing is rebuilt from `{}`; `remember` refuses and
   * migrations defer until a readable ledger is back. The flag is set only once
   * the bytes have moved; a failed move is retried after
   * `LEDGER_QUARANTINE_RETRY_MS`.
   */
  private quarantineUnparseableLedger(): void {
    if (this.legacyStemLedgerUnparseable) return;
    if (Date.now() < this.quarantineRetryAt) return;
    let settled = false;
    try {
      settled = withFileLockSync(this.legacyStemLedgerLockPath, () => {
        // Re-checked inside the lock: another process may have replaced the file
        // with a good one, which must not be quarantined.
        try {
          if (ledgerStems(JSON.parse(readFileSync(this.path, "utf-8"))) !== null) return true;
        } catch {
          // Still unparseable.
        }
        if (!existsSync(this.path)) return true;
        if (!this.quarantineLegacyStemLedger()) return false;
        this.legacyStemLedgerUnparseable = true;
        return true;
      }, this.ledgerLockOptions);
    } catch (err) {
      log.warn(
        { err, file: this.path },
        "Could not quarantine the unparseable legacy transcript stem ledger; migrations stay deferred",
      );
    }
    if (!settled) this.quarantineRetryAt = Date.now() + LEDGER_QUARANTINE_RETRY_MS;
  }

  /** A free `_legacy_stems.json.corrupt-<ts>[-<n>]`, or null when a hundred of
   *  them are taken. */
  private freeLegacyStemLedgerCorruptName(): string | null {
    const ts = fileTimestamp();
    for (let n = 0; n < 100; n++) {
      const to = n === 0
        ? `${this.path}.corrupt-${ts}`
        : `${this.path}.corrupt-${ts}-${n}`;
      if (!existsSync(to)) return to;
    }
    return null;
  }

  /**
   * Read off the directory on every probe, so the hold survives a restart and
   * reaches other processes; usually one `readdir`. Cached against the copies'
   * names, sizes and mtimes. Null when the directory cannot be listed.
   */
  private corruptLegacyStemLedgerHold(): CorruptLedgerHold | null {
    const prefix = `${LEGACY_STEM_LEDGER_FILENAME}.corrupt-`;
    const names = this.dirNames();
    if (names === null) return null;
    const files = names.filter((name) => name.startsWith(prefix)).sort();
    if (files.length === 0) {
      this.legacyStemLedgerCorruptCache = null;
      return NO_CORRUPT_LEDGER_HOLD;
    }
    const signature = files.map((name) => {
      try {
        const st = statSync(join(this.dir, name));
        return `${name}:${st.size}:${st.mtimeMs}`;
      } catch {
        return `${name}:gone`;
      }
    }).join("|");
    const cached = this.legacyStemLedgerCorruptCache;
    if (cached !== null && cached.signature === signature) return cached.hold;

    const stems = new Map<string, string>();
    let unparseable: string | null = null;
    for (const name of files) {
      // A healed copy's keys are the stems to hold; one with no readable keys is `unparseable`.
      let rows: Record<string, unknown> | null;
      try {
        rows = ledgerStems(JSON.parse(readFileSync(join(this.dir, name), "utf-8")));
      } catch {
        unparseable ??= name;
        continue;
      }
      if (rows === null) {
        unparseable ??= name;
        continue;
      }
      for (const [stem, owners] of Object.entries(rows)) {
        // A row that now parses as an owner list was repaired in place and
        // holds nothing.
        if (isRepairedOwnerList(owners)) continue;
        const folded = stem.toLowerCase();
        if (!stems.has(folded)) stems.set(folded, name);
      }
    }
    const hold: CorruptLedgerHold = { stems, unparseable };
    this.legacyStemLedgerCorruptCache = { signature, hold };
    return hold;
  }

  /**
   * The copy that makes `target` unknown, the sessions directory when it cannot
   * be listed, or null. A stem with a row in the healed `stems` has readable
   * owners, so not even an unparseable copy holds it.
   */
  heldByCorrupt(target: string, stems: Record<string, string[]>): string | null {
    const hold = this.corruptLegacyStemLedgerHold();
    if (hold === null) return this.dir;
    const named = hold.stems.get(target);
    if (named !== undefined) return join(this.dir, named);
    if (hold.unparseable === null) return null;
    for (const stem of Object.keys(stems)) {
      if (stem.toLowerCase() === target) return null;
    }
    return join(this.dir, hold.unparseable);
  }

  /** One line per failure streak: the ledger is read on every key's first
   *  touch, so a corrupt file must not write a line per message. */
  private noteLegacyStemLedgerUnreadable(err: unknown): void {
    if (this.legacyStemLedgerErrorLogged) return;
    this.legacyStemLedgerErrorLogged = true;
    log.warn(
      { err, file: this.path },
      "Could not load the legacy transcript stem ledger; the migrations that depend on what it says are deferred "
      + "until it reads again, and the part that could not be read is moved to a `.corrupt-<ts>` sibling from here "
      + "— a whole unparseable file, or just the rows that would not parse",
    );
  }

  /** Verbatim, to a name no reader matches; on failure nothing is written. */
  private quarantineLegacyStemLedger(): boolean {
    const to = this.freeLegacyStemLedgerCorruptName();
    if (to === null) return false;
    try {
      renameSync(this.path, to);
    } catch (err) {
      log.warn(
        { err, file: this.path },
        "Could not quarantine the unparseable legacy transcript stem ledger; nothing was recorded",
      );
      return false;
    }
    log.warn(
      { from: this.path, to },
      "The legacy transcript stem ledger could not be parsed and was quarantined. NOTHING is rebuilt from `{}` on "
      + "top of it — every transcript migration in this process stays deferred — and the quarantined copy is the "
      + "only record of any owner it still named",
    );
    return true;
  }

  /**
   * False when nothing could be persisted: the caller must then not forget the
   * key (a lost record is a cross-session leak). Writes only for stems not yet
   * recorded.
   */
  remember(keys: readonly string[]): boolean {
    const wanted = new Map<string, Set<string>>();
    for (const key of keys) {
      if (!key) continue;
      const stem = legacyTranscriptFileStem(key);
      let bucket = wanted.get(stem);
      if (!bucket) wanted.set(stem, bucket = new Set());
      bucket.add(key);
    }
    if (wanted.size === 0) return true;

    try {
      return withFileLockSync(this.legacyStemLedgerLockPath, () => {
        // Re-read inside the lock: this is a read-modify-write.
        let loaded = this.load();
        // Never rebuild from `{}`: an unreadable ledger means no write, and the
        // caller keeps what it was about to forget.
        if (!loaded.ok) return false;
        if (loaded.malformed.length > 0) {
          // A rewrite would silently drop the bad rows (they are not in
          // `stems`), so carry them to the `.corrupt-` sibling first.
          if (!this.healLegacyStemLedgerRows()) return false;
          loaded = this.load();
          if (!loaded.ok || loaded.malformed.length > 0) return false;
        }
        const stems = loaded.stems;
        let changed = false;
        for (const [stem, owners] of wanted) {
          const existing = new Set(stems[stem] ?? []);
          const before = existing.size;
          for (const owner of owners) existing.add(owner);
          if (existing.size === before) continue;
          stems[stem] = [...existing].sort();
          changed = true;
        }
        if (changed) {
          writeJsonAtomicSync(this.path, { version: 1, stems } satisfies LegacyStemLedgerFile);
        }
        return true;
      }, this.ledgerLockOptions);
    } catch (err) {
      log.warn(
        { err, file: this.path, keys: [...keys] },
        "Could not record legacy transcript stem ownership; keeping the session entries for the next pass",
      );
      return false;
    }
  }

  /**
   * Drop rows whose stem has no file left (active, archive, sidecar or
   * quarantine): such a row cannot change an answer, since a migration settles
   * on the absence of those files first. Best effort.
   */
  prune(): string[] {
    let names: Set<string>;
    try {
      names = new Set(readdirSync(this.dir).map((n) => n.toLowerCase()));
    } catch {
      return [];
    }
    const before = this.load();
    if (!before.ok || before.malformed.length > 0) return [];
    const candidates = Object.keys(before.stems).filter((stem) => !stemHasFilesOnDisk(stem, names));
    if (candidates.length === 0) return [];

    try {
      return withFileLockSync(this.legacyStemLedgerLockPath, () => {
        // Re-read and re-filter inside the lock: another process may have added
        // a row.
        const loaded = this.load();
        // The rewrite would drop an unreadable row; pruning waits for the read
        // path to carry it aside.
        if (!loaded.ok || loaded.malformed.length > 0) return [];
        const stems = loaded.stems;
        const dropped = candidates.filter((stem) => stem in stems);
        if (dropped.length === 0) return [];
        for (const stem of dropped) delete stems[stem];
        writeJsonAtomicSync(this.path, { version: 1, stems } satisfies LegacyStemLedgerFile);
        log.debug({ stems: dropped }, "Pruned legacy transcript stem ledger rows with nothing left on disk");
        return dropped;
      }, this.ledgerLockOptions);
    } catch (err) {
      log.warn({ err, file: this.path }, "Could not prune the legacy transcript stem ledger");
      return [];
    }
  }

  /** After one stem's migration settled. `prune` catches rows of keys that never had a legacy file. */
  pruneFor(legacy: string): void {
    let names: Set<string>;
    try {
      names = new Set(readdirSync(this.dir).map((n) => n.toLowerCase()));
    } catch {
      return;
    }
    if (stemHasFilesOnDisk(legacy, names)) return;
    const loaded = this.load();
    if (!loaded.ok) return;
    const folded = legacy.toLowerCase();
    if (!Object.keys(loaded.stems).some((stem) => stem.toLowerCase() === folded)) return;
    this.prune();
  }
}
