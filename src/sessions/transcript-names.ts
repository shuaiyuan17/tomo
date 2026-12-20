import { existsSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";

/**
 * Transcript filename schemes: the injective stem, the legacy stem, and the
 * suffixed sidecar / quarantine names the lazy migration produces.
 */

/**
 * The tail both suffixed-file families share: `-<YYYYMMDD-HHmmss>[-<n>].jsonl`.
 * `-<n>` appears only when two would land in the same second and sorts after
 * the bare form, so a lexicographic sort of these names is chronological.
 */
const SUFFIXED_FILE_TAIL = String.raw`-\d{8}-\d{6}(?:-\d+)?\.jsonl`;

/**
 * `<sessionsDir>/_archive_<sdkSessionId>.jsonl`: the compaction archive, where
 * a rollup, a compact or a prune keeps what it replaced. Keyed by SDK session
 * id, not by session key; not to be confused with the monthly rotation
 * archives (`_archive_<stem>_<YYYY-MM>.jsonl`).
 */
export function compactionArchivePath(sessionsDir: string, sdkSessionId: string): string {
  return join(sessionsDir, `_archive_${sdkSessionId}.jsonl`);
}

/** The ledger's own filename; its `.corrupt-<ts>` copies are siblings. */
export const LEGACY_STEM_LEDGER_FILENAME = "_legacy_stems.json";

/**
 * `<base>.legacy-<ts>.jsonl`: a read-only legacy sidecar, what the migration
 * leaves when the destination name is taken. Renamed once, never rewritten.
 *
 * Readers include it (`loadTranscript`, `searchTranscript`,
 * `transcriptCreatedAt`, `countRecentUserMessages`); writers do not see it
 * (`append`, `getLastSeq`, rotation, `archivesForStem`). So the pre-migration
 * history stays reachable without renumbering any `seq`, and seq stays unique
 * where it must be: within the active file and its rotation family.
 */
export const LEGACY_SIDECAR_REMAINDER_RE = new RegExp(`^\\.legacy${SUFFIXED_FILE_TAIL}$`);
export const LEGACY_SIDECAR_NAME_RE = new RegExp(`\\.legacy${SUFFIXED_FILE_TAIL}$`);

/**
 * `<base>.ambiguous-<ts>.jsonl`: kept, but no reader sees it.
 *
 * Only for a key that keeps its legacy stem and turns out to share it: its own
 * active filename is the mixed file, so it cannot be left in place the way a
 * moving key leaves it. These exist so a human can read them, and so the
 * decision is recorded on disk (see `quarantineAmbiguousFamily`).
 */
export const AMBIGUOUS_REMAINDER_RE = new RegExp(`^\\.ambiguous${SUFFIXED_FILE_TAIL}$`);
export const AMBIGUOUS_NAME_RE = new RegExp(`\\.ambiguous${SUFFIXED_FILE_TAIL}$`);

/**
 * The `YYYY-MM` that opens what follows `_archive_<stem>_` in a rotation
 * archive's name (the archive itself, or a sidecar or quarantine beside it).
 */
export const ARCHIVE_MONTH_RE = /^\d{4}-\d{2}/;

/**
 * The months of `stem`'s rotation family, newest first: every month with a
 * canonical `_archive_<stem>_<YYYY-MM>.jsonl` in `names`, unioned with every
 * month that has only a `.legacy-<ts>.jsonl` sidecar left (an interrupted
 * re-key can move the archive on before its sidecars).
 *
 * The readers (`transcriptReadSet`), the re-key (`transcriptFamilyMoves`) and
 * the quarantine walk all iterate this one set, so none sees a month another
 * misses.
 */
export function familyMonths(stem: string, names: readonly string[]): string[] {
  const prefix = `_archive_${stem}_`;
  const months = new Set<string>();
  for (const name of names) {
    if (!name.startsWith(prefix)) continue;
    const rest = name.slice(prefix.length);
    const month = ARCHIVE_MONTH_RE.exec(rest);
    if (!month) continue;
    const tail = rest.slice(month[0].length);
    if (tail === ".jsonl" || LEGACY_SIDECAR_REMAINDER_RE.test(tail)) months.add(month[0]);
  }
  return [...months].sort().reverse();
}

/**
 * Is anything in `names` (already lower-cased) named after `stem`?
 *
 * Case-folded, and over-inclusive on the archive prefix on purpose:
 * `_archive_dm_a_` also matches `_archive_dm_a_b_2026-01.jsonl`. A row kept
 * needlessly costs a line of JSON; a row dropped wrongly costs a collision
 * warning.
 */
export function stemHasFilesOnDisk(stem: string, names: ReadonlySet<string>): boolean {
  const folded = stem.toLowerCase();
  for (const name of names) {
    if (name === `${folded}.jsonl`) return true;
    if (name.startsWith(`${folded}.legacy-`) && name.endsWith(".jsonl")) return true;
    if (name.startsWith(`${folded}.ambiguous-`) && name.endsWith(".jsonl")) return true;
    if (name.startsWith(`_archive_${folded}_`)) return true;
  }
  return false;
}

/** `YYYYMMDD-HHmmss` in UTC: sortable, filename-safe, second resolution. */
export function fileTimestamp(at: Date = new Date()): string {
  const p = (n: number, width = 2): string => String(n).padStart(width, "0");
  return `${p(at.getUTCFullYear(), 4)}${p(at.getUTCMonth() + 1)}${p(at.getUTCDate())}`
    + `-${p(at.getUTCHours())}${p(at.getUTCMinutes())}${p(at.getUTCSeconds())}`;
}

/**
 * A free `<base>.<kind>-<ts>[-<n>].jsonl` in `dir`, or null when the first
 * hundred candidates are all taken. A rename must never land on an existing
 * sidecar or quarantine file: each is the only copy of the history inside it.
 */
export function freeSuffixedName(dir: string, base: string, kind: "legacy" | "ambiguous"): string | null {
  const ts = fileTimestamp();
  for (let n = 0; n < 100; n++) {
    const name = n === 0 ? `${base}.${kind}-${ts}.jsonl` : `${base}.${kind}-${ts}-${n}.jsonl`;
    const path = join(dir, name);
    if (!existsSync(path)) return path;
  }
  return null;
}

/**
 * The UTC instant encoded in a `-<YYYYMMDD-HHmmss>[-<n>].jsonl` suffix, or null
 * when the name does not carry one. Second resolution, like the names.
 */
export function suffixedNameTime(name: string): number | null {
  const m = /-(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})(?:-\d+)?\.jsonl$/.exec(name);
  if (!m) return null;
  const [, year, month, day, hour, minute, second] = m.map(Number);
  if (year === undefined || month === undefined || day === undefined
    || hour === undefined || minute === undefined || second === undefined) return null;
  return Date.UTC(year, month - 1, day, hour, minute, second);
}

/**
 * The legacy transcript stem, still used for every key it is safe for (see
 * `transcriptFileStem`). The lazy migration uses it to find old files.
 *
 * It is many-to-one: every character outside `[A-Za-z0-9_-]` becomes `_`, so
 * `imessage:any;-;alex.smith@example.com` and
 * `imessage:any;-;alex_smith@example.com`, two different people, name the
 * same file.
 */
export function legacyTranscriptFileStem(key: string): string {
  return key.replace(/[^a-zA-Z0-9_-]/g, "_");
}

/**
 * Matches a character outside the set of keys that keep their legacy stem.
 *
 * `_` is excluded: in a stem it cannot be told from an encoded `:`, so
 * `dm:a_b` and `dm:a:b` would collide.
 *
 * `A-Z` is excluded because the default filesystems (APFS, NTFS) are
 * case-insensitive: `imessage:AbC` and `imessage:abc` would name the same
 * file. A key with an uppercase letter takes the hash suffix, which tells it
 * from its case-folded twin (hex is lowercase, so the suffix survives folding).
 *
 * Everyday keys are unaffected: `dm:*` keys are lowercased at construction,
 * numeric chat ids have no letters, and `heartbeat` is lowercase. The keys that
 * take a suffix are iMessage chat GUIDs, which carry `;`, `+` or `@` anyway.
 */
const LEGACY_STABLE_KEY_CHAR = /[^a-z0-9:-]/;

/** Hex chars of SHA-256 kept as the suffix: 48 bits, ~16.7M keys before a 50%
 *  birthday chance, against a personal assistant's dozens. */
const KEY_HASH_HEX_CHARS = 12;

/**
 * The filename stem for a session key's transcript: `<stem>.jsonl` for the
 * active file, `_archive_<stem>_<YYYY-MM>.jsonl` for rotation archives.
 * Injective even under case folding (see `LEGACY_STABLE_KEY_CHAR`):
 *
 * - A key drawn only from `[a-z0-9:-]` keeps its legacy stem, so `dm:alice`
 *   and `telegram:-100123` never need migrating. On that alphabet the legacy
 *   mapping is `: → _` and identity elsewhere, `_` is not in it, and the stem
 *   is already lowercase.
 * - Any other key gets `<legacy stem>.<hash of the full key>`. Hashing the key,
 *   not the stem, separates keys whose legacy stems collide or fold together.
 * - The two sets cannot meet: a legacy stem never contains `.`, a suffixed
 *   stem always does.
 *
 * Archive listing does not rely on this: `dm:a` is a prefix of `dm:ab`, and
 * what keeps `dm:a` from claiming `dm:ab`'s archives is the strict remainder
 * test in `archivesForStem` (exactly `YYYY-MM.jsonl` after the prefix).
 */
export function transcriptFileStem(key: string): string {
  const legacy = legacyTranscriptFileStem(key);
  if (!LEGACY_STABLE_KEY_CHAR.test(key)) return legacy;
  const hash = createHash("sha256").update(key, "utf8").digest("hex").slice(0, KEY_HASH_HEX_CHARS);
  return `${legacy}.${hash}`;
}
