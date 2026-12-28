// What the weekly upkeep is handed: the week's `said` lines and the cores'
// sizes. Synchronous and bounded: it runs on the daemon's event loop.
import { realpathSync } from "node:fs";
import { join } from "node:path";
import { isEnoent } from "../fs-utils.js";
import { isoWeekTag } from "../lcm/blocks.js";
import {
  collectMemoryFiles,
  coreSize,
  isCoreMemoryPath,
  MEMORY_FILE_HARD_KB,
  MEMORY_SCAN_BUDGET_MS,
  MEMORY_SOFT_KB,
  MEMORY_SOFT_LINES,
  readMemoryFile,
} from "../workspace/memory-index.js";

/** One wording for the weekly `said` check and the daily pass's evidence findings. */
export const MISQUOTED_RULE = "- They said something else: correct the line to what they said, and keep `said` and its date.";
export const OVERSTATED_RULE = "- The line says more than they did (a one-off written as a standing rule, a \"maybe\" as a decision, a wider scope): cut it back to what they said. Keep the extra as a separate `inferred` line only if it is still useful.";
/** `today`: the date in "(no source found, checked …)". */
export const NO_SOURCE_RULE = (today: string): string =>
  `- You find no source: look before you change it. If the owner only answered "ok" or "好" around then, read your own message just before that reply (recall_conversation with no query, \`before\` set to the reply's time, limit 3). When they agreed to something you proposed, the line is \`said\`: rewrite it as "agreed to <what> (my proposal)". If it came from a group, a task report or an email, or is something you read with a tool (a state, a reading, a count, an id, a status: the conversation need not show it), mark it \`from:<source>\`, naming the source. Otherwise it is your own conclusion: make it \`inferred\` and add "(no source found, checked ${today})". Don't delete it. If that line is a rule, a goal or a commitment, add a todo to ask the owner; you can't ask them in this turn.`;

/** At most this many lines are listed for one week; the rest are counted, not carried over. */
export const SAID_CHECK_MAX_LINES = 20;
/** Covers any file the tools wrote; one slow read cannot hold the event loop for a hand-grown file. */
const SAID_READ_MAX_BYTES = 4 * MEMORY_FILE_HARD_KB * 1024;
/** A listed line is cut to this many characters (code points): the nudge stays small whatever a line holds. */
const SAID_LINE_MAX_CHARS = 300;
const CORES = ["MEMORY.md", "private/MEMORY.md"] as const;

/** `- YYYY-MM-DD [said] …` (or `*`), the per-line provenance prefix. */
const SAID_LINE_RE = /^\s*[-*]\s+(\d{4})-(\d{2})-(\d{2})\s+\[said\]\s/;
/** Matched too, so a line marked back by hand is not checked twice in a week. */
const ALREADY_CHECKED_RE = /no source found, checked \d{4}-\d{2}-\d{2}/i;

interface SaidLine {
  /** Relative to memory/. */
  path: string;
  /** 1-based. */
  line: number;
  text: string;
}

export interface SaidLines {
  lines: SaidLine[];
  /** Lines of that week past the cap: not listed. */
  more: number;
  /** The scan is incomplete: it ran out of time, a file or folder could not be read, or a file was read only up to the bound. */
  truncated: boolean;
}

/** The ISO week (`YYYY-Www`) a local `YYYY-MM-DD` falls in, or undefined for a date that isn't one. */
function weekOfLocalDate(y: string, m: string, d: string): string | undefined {
  const date = new Date(Number(y), Number(m) - 1, Number(d), 12);
  if (date.getFullYear() !== Number(y) || date.getMonth() !== Number(m) - 1 || date.getDate() !== Number(d)) return undefined;
  return isoWeekTag(date);
}

/**
 * `YYYY-MM-DD [said]` lines dated in `week`. Cores first, read before the
 * timed walk; no journal/, archive/, groups/ (members' words are never
 * `said`), people registry or attachments. private/ included: the list goes
 * only to the owner's DM, and only with no group summoned in.
 */
export function collectSaidLines(memoryDir: string, week: string, opts: { max?: number; budgetMs?: number; now?: () => number } = {}): SaidLines {
  const max = opts.max ?? SAID_CHECK_MAX_LINES;
  // collectMemoryFiles compares real paths: the root must be one too.
  let root: string;
  try { root = realpathSync(memoryDir); } catch (err) {
    if (isEnoent(err)) return { lines: [], more: 0, truncated: false };
    throw err;
  }
  const cores = readCores(root);
  const topics = readTopics(root, opts.budgetMs ?? MEMORY_SCAN_BUDGET_MS, opts.now);
  const { lines, more } = saidLinesIn([...cores.files, ...topics.files], week, max);
  return { lines, more, truncated: topics.truncated || cores.partial || topics.partial };
}

interface MemoryText {
  /** Relative to memory/. */
  path: string;
  content: Buffer;
}

interface MemoryTexts {
  files: MemoryText[];
  /** A file was there whose lines were not all seen. */
  partial: boolean;
}

function readCores(root: string): MemoryTexts {
  const files: MemoryText[] = [];
  let partial = false;
  for (const core of CORES) {
    let read: ReturnType<typeof readMemoryFile>;
    try { read = readMemoryFile(join(root, core), root, false, undefined, SAID_READ_MAX_BYTES); } catch { partial = true; continue; }
    if (read === null) continue;
    // There but not readable as a memory file (a link, a FIFO): its lines were not seen.
    if ("refused" in read) { partial = true; continue; }
    files.push({ path: core, content: read.bytes });
    if (read.partial) partial = true;
  }
  return { files, partial };
}

interface TopicTexts extends MemoryTexts {
  /** The walk ran out of time. */
  truncated: boolean;
}

/** Every other file the timed walk reads: no journal/, archive/, groups/, people or attachments. */
function readTopics(root: string, budgetMs: number, now: (() => number) | undefined): TopicTexts {
  const topics = collectMemoryFiles({
    memoryDir: root,
    excludePrivate: false,
    skipGroups: true,
    withContent: true,
    reportUnreadable: true,
    headBytes: SAID_READ_MAX_BYTES,
    maxFiles: Number.POSITIVE_INFINITY,
    budgetMs,
    now,
  });
  const files: MemoryText[] = [];
  let partial = topics.unreadableDirs.length > 0;
  for (const e of topics.entries) {
    if (isCoreMemoryPath(e.path)) continue;
    if (e.unreadable) { partial = true; continue; }
    if (!e.content) continue;
    files.push({ path: e.path, content: e.content });
    // Read up to the bound only: its size on disk is larger than what was read.
    if (e.bytes > e.content.length) partial = true;
  }
  return { files, partial, truncated: topics.truncated };
}

/** The first `max` lines dated in `week` not yet marked checked, each cut to SAID_LINE_MAX_CHARS, and how many more there were. */
function saidLinesIn(files: readonly MemoryText[], week: string, max: number): Pick<SaidLines, "lines" | "more"> {
  const lines: SaidLine[] = [];
  let more = 0;
  for (const file of files) {
    const text = file.content.toString("utf8").split("\n");
    for (const [i, lineText] of text.entries()) {
      const [, y, mo, d] = SAID_LINE_RE.exec(lineText) ?? [];
      if (y === undefined || mo === undefined || d === undefined || weekOfLocalDate(y, mo, d) !== week || ALREADY_CHECKED_RE.test(lineText)) continue;
      if (lines.length >= max) { more++; continue; }
      const chars = Array.from(lineText.trim());
      lines.push({ path: file.path, line: i + 1, text: chars.length <= SAID_LINE_MAX_CHARS ? chars.join("") : `${chars.slice(0, SAID_LINE_MAX_CHARS - 1).join("")}…` });
    }
  }
  return { lines, more };
}

/** Measured as the prompt does, read as the tools read. Null when absent or unreadable; `over` past the bound. */
function coreSizeOnDisk(root: string, rel: string): { lines: number; bytes: number } | "over" | null {
  let read: ReturnType<typeof readMemoryFile>;
  try { read = readMemoryFile(join(root, rel), root, false, undefined, SAID_READ_MAX_BYTES); } catch { return null; }
  if (read === null || "refused" in read) return null;
  if (read.partial) return "over";
  return coreSize(read.bytes.toString("utf8"));
}

/** One sentence: both cores' sizes against their soft budget (the weekly upkeep's `coreStatus`). */
export function coreStatusLine(memoryDir: string): string {
  let root: string | undefined;
  try { root = realpathSync(memoryDir); } catch { root = undefined; }
  const one = (file: string): string => {
    const s = root === undefined ? null : coreSizeOnDisk(root, file);
    if (s === null) return `${file} doesn't exist yet or can't be read`;
    if (s === "over") return `${file} is over ${SAID_READ_MAX_BYTES / 1024} KB`;
    return `${file} is ${s.lines} lines / ${(s.bytes / 1024).toFixed(1)} KB`;
  };
  return `${one("private/MEMORY.md")} and ${one("MEMORY.md")} (budget ${MEMORY_SOFT_LINES} lines or ${MEMORY_SOFT_KB} KB each).`;
}
