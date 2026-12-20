import { createHash } from "node:crypto";
import { constants, opendirSync, statSync, type Dirent } from "node:fs";
import { lstat, open, opendir, realpath } from "node:fs/promises";
import { join } from "node:path";

/**
 * The workspace skills directory (`<workspace>/.claude/skills/`): the only
 * place skills are loaded from (settingSources "project"; Claude Code's own
 * `~/.claude/skills/` is not read). Two readers live here:
 *
 * - `skillsDirSignature`, for the daemon: a cheap fingerprint of the folder
 *   (entry names and each SKILL.md's mtime and size), so a live session can
 *   ask the SDK to reload skills between turns only when something changed.
 * - `readSkillsFromDisk`, for the web process: the skills' names and
 *   descriptions from their SKILL.md front matter, when no live session can
 *   say what it loaded. Read-only, bounded, never through a link.
 *
 * `sanitizeSkillList` bounds what either side shows (also the SDK's list).
 */

/** How many entries of the skills folder are looked at. */
export const SKILLS_DIR_MAX_ENTRIES = 256;
/** How many skills a list carries at most. */
export const SKILLS_LIST_MAX = 200;
const SKILL_NAME_MAX = 128;
export const SKILL_DESCRIPTION_MAX = 500;
/** How much of a SKILL.md is read for its front matter. */
const SKILL_FRONT_MATTER_MAX_BYTES = 16 * 1024;

interface SkillEntry {
  /** As the skill is invoked: `name`, or `plugin:name` for a plugin's skill. */
  name: string;
  description: string;
  /** The plugin it came from (the part before the first `:`), else null. */
  plugin: string | null;
}
export interface SkillList { skills: SkillEntry[]; truncated: boolean }

export function workspaceSkillsDir(workspaceDir: string): string {
  return join(workspaceDir, ".claude", "skills");
}

const SOURCE_SUFFIX = /\s*\((?:project|user|local|managed|bundled|plugin(?::[^()]*)?)\)\s*$/;
const NAME = /^[\p{L}\p{N}._:-][\p{L}\p{N} ._:-]*$/u;

/** Control characters and runs of whitespace become one space; cut at a whole character. */
function cleanText(value: string, max: number): string {
  // eslint-disable-next-line no-control-regex
  const flat = value.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ").replace(/\s+/g, " ").trim();
  let out = "";
  for (const point of flat) {
    if (out.length + point.length > max) return out.trimEnd() + "…";
    out += point;
  }
  return out;
}

/**
 * Bounded, validated skill rows from a raw list (the SDK's
 * `supportedCommands()` / `reloadSkills()` answer, or the disk reader's).
 * Only name, description and plugin survive, as plain text. Claude Code's
 * own commands (`builtin`) and MCP prompts (`… (MCP)`) are not skills and are
 * left out; a name seen twice is listed once. Null when it is not a list.
 */
export function sanitizeSkillList(raw: unknown): SkillList | null {
  if (!Array.isArray(raw)) return null;
  const seen = new Set<string>();
  const skills: SkillEntry[] = [];
  let truncated = false;
  for (const item of raw.slice(0, 4 * SKILLS_LIST_MAX)) {
    if (!item || typeof item !== "object") continue;
    const { name, description, builtin } = item as { name?: unknown; description?: unknown; builtin?: unknown };
    if (builtin === true || typeof name !== "string" || name.length > SKILL_NAME_MAX || !NAME.test(name) || name.endsWith(" (MCP)")) continue;
    if (seen.has(name)) continue;
    if (skills.length >= SKILLS_LIST_MAX) { truncated = true; break; }
    seen.add(name);
    const colon = name.indexOf(":");
    // The SDK appends where a skill came from ("… (project)"); the page says that itself.
    const text = typeof description === "string" ? description.replace(SOURCE_SUFFIX, "") : "";
    skills.push({ name, description: cleanText(text, SKILL_DESCRIPTION_MAX), plugin: colon > 0 ? name.slice(0, colon) : null });
  }
  if (raw.length > 4 * SKILLS_LIST_MAX) truncated = true;
  return { skills, truncated };
}

function isMissing(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

/** How many entries of the skills folder are read at most (before sorting); more marks the listing incomplete. */
const SKILLS_DIR_SCAN_MAX = 4096;

/** Up to SKILLS_DIR_SCAN_MAX entries, read one at a time (a huge folder is never read whole), and whether there were more. */
function scanSync(dir: string): { entries: Dirent[]; more: boolean } {
  const handle = opendirSync(dir);
  try {
    const entries: Dirent[] = [];
    for (let entry = handle.readSync(); entry; entry = handle.readSync()) {
      if (entries.length >= SKILLS_DIR_SCAN_MAX) return { entries, more: true };
      entries.push(entry);
    }
    return { entries, more: false };
  } finally { handle.closeSync(); }
}
async function scan(dir: string): Promise<{ entries: Dirent[]; more: boolean }> {
  const handle = await opendir(dir);
  try {
    const entries: Dirent[] = [];
    for (let entry = await handle.read(); entry; entry = await handle.read()) {
      if (entries.length >= SKILLS_DIR_SCAN_MAX) return { entries, more: true };
      entries.push(entry);
    }
    return { entries, more: false };
  } finally { await handle.close().catch(() => {}); }
}

/**
 * A fingerprint of the skills folder: the names of its entries (up to
 * SKILLS_DIR_SCAN_MAX) and, for the first SKILLS_DIR_MAX_ENTRIES folders by
 * name, their SKILL.md's mtime and size. So adding or removing any skill is
 * seen; an edit only within those first folders (the bound). A missing folder
 * is the empty folder's fingerprint. Null when any of it cannot be read:
 * unreadable is not empty, and is no reason to reload. Synchronous on
 * purpose: a bounded listing and `stat`s, run right before a turn, with no
 * wait between the read and the turn it decides about.
 */
export function skillsDirSignature(dir: string): string | null {
  let names: string[];
  let more = false;
  try {
    const listing = scanSync(dir);
    more = listing.more;
    names = listing.entries.filter((entry) => entry.isDirectory() || entry.isSymbolicLink()).map((entry) => entry.name).sort();
  } catch (err) {
    if (!isMissing(err)) return null;
    names = [];
  }
  const parts: string[] = [];
  for (const name of names.slice(0, SKILLS_DIR_MAX_ENTRIES)) {
    try {
      const info = statSync(join(dir, name, "SKILL.md"));
      parts.push(`${name}\u0000${info.mtimeMs}\u0000${info.size}`);
    } catch (err) {
      if (!isMissing(err)) return null;
      parts.push(`${name}\u0000-`);
    }
  }
  return createHash("sha256").update(`${more ? "+" : ""}${names.slice(SKILLS_DIR_MAX_ENTRIES).join("\u0000")}\n${parts.join("\n")}`).digest("hex");
}

/** The `name` and `description` of a SKILL.md's YAML front matter (scalars and `|` / `>` blocks only). */
export function parseSkillFrontMatter(text: string): { name?: string; description?: string } {
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/);
  if (lines[0]?.trim() !== "---") return {};
  const out: { name?: string; description?: string } = {};
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i];
    if (line === undefined || line.trim() === "---") break;
    const [, key, raw] = /^(name|description):\s*(.*)$/.exec(line) ?? [];
    if ((key !== "name" && key !== "description") || raw === undefined) continue;
    let value = raw.trim();
    if (/^[|>][+-]?$/.test(value)) {
      const block: string[] = [];
      for (let next = lines[i + 1]; next !== undefined && (/^\s/.test(next) || next === "") && next.trim() !== "---"; next = lines[i + 1]) {
        block.push(next.trim());
        i++;
      }
      value = block.join(value.startsWith("|") ? "\n" : " ").trim();
    } else if ((value.startsWith("\"") && value.endsWith("\"") && value.length >= 2) || (value.startsWith("'") && value.endsWith("'") && value.length >= 2)) {
      value = value.slice(1, -1);
    }
    out[key] = value;
  }
  return out;
}

/** A real directory, not a link to one. */
async function isRealDir(path: string): Promise<boolean> {
  const info = await lstat(path);
  return info.isDirectory() && !info.isSymbolicLink();
}

/** Its SKILL.md is missing, or a link (refused, never followed): not a skill to list. */
const SKIP = Symbol("skip");

/**
 * The head of `<skillsDir>/<name>/SKILL.md`, if it is an ordinary
 * single-link file reached through no link. SKIP when it is missing or not
 * such a file; throws when it cannot be read (unreadable is not missing).
 */
async function readSkillHead(realSkillsDir: string, name: string): Promise<string | typeof SKIP> {
  const folder = join(realSkillsDir, name);
  const path = join(folder, "SKILL.md");
  let folderBefore;
  try { folderBefore = await lstat(folder); }
  catch (err) { if (isMissing(err)) return SKIP; throw err; }
  if (!folderBefore.isDirectory()) return SKIP;
  let file;
  try { file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (err) {
    const code = (err as { code?: unknown }).code;
    if (isMissing(err) || code === "ELOOP" || code === "EMLINK" || code === "EFTYPE") return SKIP;
    throw err;
  }
  try {
    const info = await file.stat();
    if (!info.isFile() || info.nlink !== 1) return SKIP;
    // A folder above may have been swapped for a link between the listing and
    // the open: the path must still resolve to itself, to the very file opened.
    // Checked on both sides of the open, as the memory reader does (Node has no openat).
    const now = await lstat(path);
    const folderAfter = await lstat(folder);
    if (await realpath(path) !== path || now.ino !== info.ino || now.dev !== info.dev
      || !folderAfter.isDirectory() || folderAfter.ino !== folderBefore.ino || folderAfter.dev !== folderBefore.dev) return SKIP;
    const buffer = Buffer.alloc(Math.min(SKILL_FRONT_MATTER_MAX_BYTES, info.size));
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    return buffer.subarray(0, bytesRead).toString("utf8");
  } finally {
    await file.close().catch(() => {});
  }
}

/**
 * The workspace's skills as their SKILL.md front matter names them: its
 * `name` (else the folder's) and its description. Only real folders holding
 * an ordinary SKILL.md count; links are never followed. A missing folder is
 * an empty list; null when the folder, or a SKILL.md in it, cannot be read.
 */
export async function readSkillsFromDisk(workspaceDir: string): Promise<SkillList | null> {
  let realSkillsDir: string;
  let listing;
  try {
    const workspace = await realpath(workspaceDir);
    for (const part of [join(workspace, ".claude"), workspaceSkillsDir(workspace)]) {
      if (!await isRealDir(part)) return null;
    }
    realSkillsDir = workspaceSkillsDir(workspace);
    listing = await scan(realSkillsDir);
  } catch (err) {
    return isMissing(err) ? { skills: [], truncated: false } : null;
  }
  const dirs = listing.entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
  const looked = dirs.slice(0, SKILLS_DIR_MAX_ENTRIES);
  const raw: Array<{ name: string; description: string }> = [];
  try {
    for (const name of looked) {
      const head = await readSkillHead(realSkillsDir, name);
      if (head === SKIP) continue;
      const front = parseSkillFrontMatter(head);
      // The SDK names a skill by its front matter's `name`, else by its folder.
      raw.push({ name: front.name && NAME.test(front.name) ? front.name : name, description: front.description ?? "" });
    }
  } catch {
    return null;
  }
  const list = sanitizeSkillList(raw)!;
  return { skills: list.skills, truncated: list.truncated || listing.more || dirs.length > looked.length };
}
