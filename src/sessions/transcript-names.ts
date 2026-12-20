import { existsSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";

/** Transcript filename schemes: the injective stem, the legacy stem, and the sidecar and quarantine names. */

/** `-<n>` only when two land in the same second, sorting after the bare form: a lexicographic sort is chronological. */
const SUFFIXED_FILE_TAIL = String.raw`-\d{8}-\d{6}(?:-\d+)?\.jsonl`;

/** Keyed by SDK session id; not the monthly rotation archives (`_archive_<stem>_<YYYY-MM>.jsonl`). */
export function compactionArchivePath(sessionsDir: string, sdkSessionId: string): string {
  return join(sessionsDir, `_archive_${sdkSessionId}.jsonl`);
}

/** The ledger's own filename; its `.corrupt-<ts>` copies are siblings. */
export const LEGACY_STEM_LEDGER_FILENAME = "_legacy_stems.json";

/**
 * A read-only legacy sidecar, left when the destination name was taken.
 * Readers include it, writers never see it, so seq stays unique within the
 * active file and its rotations.
 */
export const LEGACY_SIDECAR_REMAINDER_RE = new RegExp(`^\\.legacy${SUFFIXED_FILE_TAIL}$`);
export const LEGACY_SIDECAR_NAME_RE = new RegExp(`\\.legacy${SUFFIXED_FILE_TAIL}$`);

/** Kept for a human, seen by no reader; also the on-disk record of the decision (`quarantineAmbiguousFamily`). */
export const AMBIGUOUS_REMAINDER_RE = new RegExp(`^\\.ambiguous${SUFFIXED_FILE_TAIL}$`);
export const AMBIGUOUS_NAME_RE = new RegExp(`\\.ambiguous${SUFFIXED_FILE_TAIL}$`);

/** The month after `_archive_<stem>_`, for an archive or a file beside it. */
export const ARCHIVE_MONTH_RE = /^\d{4}-\d{2}/;

/**
 * Newest first, including months left with only a sidecar (an interrupted
 * re-key moves the archive first). Readers, the re-key and the quarantine walk
 * all use this set, so none misses a month another sees.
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

/** Case-folded, over-inclusive on the archive prefix on purpose: a needless row costs a line, a wrongly dropped one a collision. */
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

/** Never an existing file: each sidecar or quarantine is the only copy of its history. Null after a hundred tries. */
export function freeSuffixedName(dir: string, base: string, kind: "legacy" | "ambiguous"): string | null {
  const ts = fileTimestamp();
  for (let n = 0; n < 100; n++) {
    const name = n === 0 ? `${base}.${kind}-${ts}.jsonl` : `${base}.${kind}-${ts}-${n}.jsonl`;
    const path = join(dir, name);
    if (!existsSync(path)) return path;
  }
  return null;
}

/** The UTC instant in the suffix, second resolution; null without one. */
export function suffixedNameTime(name: string): number | null {
  const m = /-(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})(?:-\d+)?\.jsonl$/.exec(name);
  if (!m) return null;
  const [, year, month, day, hour, minute, second] = m.map(Number);
  if (year === undefined || month === undefined || day === undefined
    || hour === undefined || minute === undefined || second === undefined) return null;
  return Date.UTC(year, month - 1, day, hour, minute, second);
}

/** Many-to-one: `alex.smith@…` and `alex_smith@…` name the same file. */
export function legacyTranscriptFileStem(key: string): string {
  return key.replace(/[^a-zA-Z0-9_-]/g, "_");
}

/**
 * A character outside the keys that keep their legacy stem. `_` cannot be told
 * from an encoded `:` (`dm:a_b` vs `dm:a:b`), and `A-Z` would collide on a
 * case-insensitive disk; such keys take the hash suffix (lowercase hex
 * survives folding). Everyday keys (`dm:*`, numeric ids) are unaffected.
 */
const LEGACY_STABLE_KEY_CHAR = /[^a-z0-9:-]/;

/** Hex chars of SHA-256 kept as the suffix: 48 bits, ~16.7M keys before a 50%
 *  birthday chance, against a personal assistant's dozens. */
const KEY_HASH_HEX_CHARS = 12;

/**
 * Injective even under case folding: a key drawn from `[a-z0-9:-]` keeps its
 * legacy stem; any other gets `<legacy stem>.<hash of the full key>`, and the
 * two sets never meet (only suffixed stems contain `.`). Archive listing
 * relies instead on `archivesForStem`'s strict remainder test, since `dm:a`
 * is a prefix of `dm:ab`.
 */
export function transcriptFileStem(key: string): string {
  const legacy = legacyTranscriptFileStem(key);
  if (!LEGACY_STABLE_KEY_CHAR.test(key)) return legacy;
  const hash = createHash("sha256").update(key, "utf8").digest("hex").slice(0, KEY_HASH_HEX_CHARS);
  return `${legacy}.${hash}`;
}
