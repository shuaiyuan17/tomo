/**
 * The owner's own skills in `<workspace>/.claude/skills/`, as `tomo doctor`
 * sees them: how many, and which ones Claude Code will not load as written.
 * Read-only and bounded (entries, bytes per SKILL.md). The bundled `tomo-`
 * skills are left out: Tomo writes those itself (bundled-skills.ts).
 *
 * What Claude Code does with a SKILL.md (checked on SDK 0.3.x):
 * - no SKILL.md in the folder: the folder is not a skill;
 * - front matter that does not parse as YAML: the skill still loads, but
 *   with every field dropped (name falls back to the folder name,
 *   description to the first line of the body, `allowed-tools` and the rest
 *   stop applying), and nothing says so at normal verbosity;
 * - no `description`: the first line of the body stands in, so Claude
 *   matches the skill against arbitrary prose. `name` may be left out (the
 *   folder name stands in).
 * There is no YAML parser in Tomo's dependencies, so the parse check is a
 * structural one: the block's top-level lines must be `key: value` pairs,
 * comments, list items or indented continuations, and it must be closed.
 */
import { closeSync, opendirSync, openSync, readSync, statSync, type Dir } from "node:fs";
import { join } from "node:path";
import { isEnoent } from "../fs-utils.js";

/** Bundled skills carry this prefix; the owner's own do not (bundled-skills.ts). */
export const BUNDLED_SKILL_PREFIX = "tomo-";
/** At most this many directory entries are looked at. */
export const MAX_SKILL_ENTRIES = 500;
/** Only the top of a SKILL.md is read: the front matter is there. */
const MAX_SKILL_HEAD_BYTES = 64 * 1024;

export interface SkillProblem {
  /** The skill's folder name. */
  name: string;
  problem: string;
}

export type CustomSkillsCheck =
  | { kind: "ok"; count: number; problems: SkillProblem[]; /** More entries than MAX_SKILL_ENTRIES: the rest were not looked at. */ truncated: boolean }
  | { kind: "unreadable"; detail: string };

/** Count the custom skills under `skillsDir` and say which are broken. ENOENT: none. Never throws. */
export function inspectCustomSkills(skillsDir: string): CustomSkillsCheck {
  let dir: Dir;
  try {
    dir = opendirSync(skillsDir);
  } catch (err) {
    if (isEnoent(err)) return { kind: "ok", count: 0, problems: [], truncated: false };
    return { kind: "unreadable", detail: (err as NodeJS.ErrnoException).code ?? "read failed" };
  }
  const names: string[] = [];
  let truncated = false;
  try {
    for (let entry = dir.readSync(); entry; entry = dir.readSync()) {
      if (names.length >= MAX_SKILL_ENTRIES) { truncated = true; break; }
      names.push(entry.name);
    }
  } catch (err) {
    return { kind: "unreadable", detail: (err as NodeJS.ErrnoException).code ?? "read failed" };
  } finally {
    try { dir.closeSync(); } catch { /* already closed */ }
  }

  let count = 0;
  const problems: SkillProblem[] = [];
  for (const name of names.sort()) {
    if (name.startsWith(BUNDLED_SKILL_PREFIX) || name.startsWith(".")) continue;
    const folder = join(skillsDir, name);
    if (!isDirectory(folder)) continue;
    count++;
    const head = readHead(join(folder, "SKILL.md"));
    if (head.kind === "missing") problems.push({ name, problem: "no SKILL.md, so it is not loaded" });
    else if (head.kind === "unreadable") problems.push({ name, problem: `SKILL.md could not be read (${head.detail})` });
    else {
      const problem = skillFrontMatterProblem(head.text);
      if (problem) problems.push({ name, problem });
    }
  }
  return { kind: "ok", count, problems, truncated };
}

/** Why Claude Code would not read this SKILL.md's front matter as meant, or null when it would. */
export function skillFrontMatterProblem(text: string): string | null {
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/);
  if (lines[0]?.trim() !== "---") return "SKILL.md has no front matter (a --- block with a description), so Claude goes by its first line";
  const end = lines.findIndex((line, i) => i > 0 && line.trim() === "---");
  if (end < 0) return "the front matter is never closed with ---, so it is not read";
  const keys = new Set<string>();
  for (let i = 1; i < end; i++) {
    const line = lines[i];
    if (line.trim() === "" || /^\s*#/.test(line)) continue;
    if (/^\s/.test(line)) {
      if (/^\t/.test(line)) return `the front matter does not parse (line ${i + 1} is indented with a tab), so all its fields are ignored`;
      continue;
    }
    if (line.startsWith("- ")) continue;
    const key = /^([A-Za-z0-9_-]+)\s*:(?:\s|$)/.exec(line);
    if (!key) return `the front matter does not parse (line ${i + 1} is not "key: value"), so all its fields are ignored`;
    if (keys.has(key[1])) return `the front matter does not parse ("${key[1]}" appears twice), so all its fields are ignored`;
    keys.add(key[1]);
  }
  if (!keys.has("description")) return "no description in the front matter, so Claude goes by its first line";
  const at = lines.findIndex((line, i) => i > 0 && i < end && /^description\s*:/.test(line));
  const value = lines[at].replace(/^description\s*:\s*/, "").trim();
  // A block scalar (| or >) or an indented continuation carries the value on the next lines.
  const continues = /^[|>]/.test(value) || (at + 1 < end && /^\s+\S/.test(lines[at + 1]));
  if ((value === "" || value === '""' || value === "''") && !continues) return "the description is empty, so Claude goes by its first line";
  return null;
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function readHead(path: string): { kind: "ok"; text: string } | { kind: "missing" } | { kind: "unreadable"; detail: string } {
  let fd: number;
  try {
    if (!statSync(path).isFile()) return { kind: "unreadable", detail: "not a file" };
    fd = openSync(path, "r");
  } catch (err) {
    if (isEnoent(err)) return { kind: "missing" };
    return { kind: "unreadable", detail: (err as NodeJS.ErrnoException).code ?? "read failed" };
  }
  try {
    const buffer = Buffer.alloc(MAX_SKILL_HEAD_BYTES);
    const bytes = readSync(fd, buffer, 0, buffer.length, 0);
    return { kind: "ok", text: buffer.subarray(0, bytes).toString("utf8") };
  } catch (err) {
    return { kind: "unreadable", detail: (err as NodeJS.ErrnoException).code ?? "read failed" };
  } finally {
    closeSync(fd);
  }
}
