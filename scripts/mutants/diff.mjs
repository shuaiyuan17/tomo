/**
 * The lines a change wrote, read from `git diff --unified=0` text. Pure.
 *
 * A line counts when it was added on the new side. Not counted:
 * - a line only re-indented: the caller diffs with `-w`, so git shows none;
 * - a renamed file's unchanged lines: with `-M` git shows only the edits;
 * - moved code: an added line that reads as a deleted one (whitespace aside),
 *   in a run of such lines with at least 20 letters and digits between them,
 *   git's own threshold for a moved block. Moved code is not what the change
 *   wrote, and an extract-function refactor would otherwise fill the budget.
 */

/** Letters and digits a run of matching lines needs before it counts as moved, as in git's `--color-moved`. */
const MOVED_MIN_ALNUM = 20;

/** @typedef {{ path: string, line: number, text: string }} AddedLine */

/**
 * @param {string} diff  `git diff -U0` output
 * @returns {{ added: AddedLine[], deleted: string[] }}
 */
export function parseDiff(diff) {
  /** @type {AddedLine[]} */
  const added = [];
  /** @type {string[]} */
  const deleted = [];
  /** @type {string | undefined} */
  let path;
  let inHunk = false;
  let next = 0;
  for (const raw of diff.split("\n")) {
    if (raw.startsWith("diff --git ")) {
      path = undefined;
      inHunk = false;
      continue;
    }
    if (!inHunk) {
      // A header: only before the first hunk, since a deleted line reading `-- x` shows as `--- x`.
      if (raw.startsWith("+++ ")) path = raw === "+++ /dev/null" ? undefined : unquote(raw.slice(4)).replace(/^b\//, "");
    }
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw);
    if (hunk) {
      inHunk = true;
      next = Number(hunk[1]);
      continue;
    }
    if (!inHunk) continue;
    if (raw.startsWith("+")) {
      if (path !== undefined) added.push({ path, line: next, text: raw.slice(1) });
      next += 1;
    } else if (raw.startsWith("-")) {
      deleted.push(raw.slice(1));
    } else if (raw.startsWith(" ")) {
      next += 1;
    }
  }
  return { added, deleted };
}

/** git quotes a path holding unusual characters: `"b/a\tb.ts"`. */
function unquote(path) {
  if (!path.startsWith("\"")) return path;
  return JSON.parse(path.replace(/\\([0-7]{3})/g, (_, oct) => `\\u00${Number.parseInt(oct, 8).toString(16).padStart(2, "0")}`));
}

const norm = (text) => text.trim().replace(/\s+/g, " ");
const alnum = (text) => (text.match(/[A-Za-z0-9]/g) ?? []).length;

/**
 * The changed lines per file, moved code left out, blank lines too.
 * @param {string} diff @param {(path: string) => boolean} [keep]
 * @returns {Map<string, number[]>}
 */
export function changedLines(diff, keep = () => true) {
  const { added, deleted } = parseDiff(diff);
  const gone = new Set(deleted.map(norm).filter(Boolean));
  /** @type {Map<string, number[]>} */
  const out = new Map();
  let i = 0;
  while (i < added.length) {
    // A run: consecutive new lines of one file that each read as a deleted line (blank lines join any run).
    const at = added[i];
    if (!gone.has(norm(at.text)) || norm(at.text) === "") {
      record(out, at, keep);
      i += 1;
      continue;
    }
    let end = i;
    let letters = 0;
    while (end < added.length && added[end].path === at.path && added[end].line === at.line + (end - i) && (gone.has(norm(added[end].text)) || norm(added[end].text) === "")) {
      letters += alnum(added[end].text);
      end += 1;
    }
    if (letters < MOVED_MIN_ALNUM) for (let j = i; j < end; j += 1) record(out, added[j], keep);
    i = end;
  }
  return out;
}

function record(out, line, keep) {
  if (norm(line.text) === "" || !keep(line.path)) return;
  if (!out.has(line.path)) out.set(line.path, []);
  out.get(line.path)?.push(line.line);
}

/** A backend source file this tool mutates: `src/**\/*.ts`, not a declaration file. */
export function isMutable(path) {
  return /^src\/.+\.ts$/.test(path) && !path.endsWith(".d.ts");
}
