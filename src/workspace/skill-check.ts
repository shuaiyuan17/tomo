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
 * It can miss a malformed value (an unclosed `[` or quote), so doctor says
 * "may not load as meant" of what it finds, never that the rest is sound.
 */
import { opendirSync, type Dir } from "node:fs";
import { join } from "node:path";
import { isEnoent, readFileBoundedSync, isDirectory } from "../fs-utils.js";

/** Bundled skills carry this prefix; the owner's own do not (bundled-skills.ts). */
const BUNDLED_SKILL_PREFIX = "tomo-";
/** At most this many directory entries are looked at. */
export const MAX_SKILL_ENTRIES = 500;
/** Only the top of a SKILL.md is read: the front matter is there. */
const MAX_SKILL_HEAD_BYTES = 64 * 1024;

interface SkillProblem {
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
      const problem = skillFrontMatterProblem(head.text, head.truncated);
      if (problem) problems.push({ name, problem });
    }
  }
  return { kind: "ok", count, problems, truncated };
}

/** Why Claude Code would not read this SKILL.md's front matter as meant, or null when it would. */
export function skillFrontMatterProblem(text: string, truncated = false): string | null {
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/);
  if (lines[0]?.trim() !== "---") return "SKILL.md has no front matter (a --- block with a description), so Claude goes by its first line";
  const end = lines.findIndex((line, i) => i > 0 && line.trim() === "---");
  if (end < 0) return truncated ? `the front matter is not closed with --- in its first ${MAX_SKILL_HEAD_BYTES / 1024} KB (doctor reads no further)` : "the front matter is never closed with ---, so it is not read";
  // The lines between the two ---, the first of them line 2 of the file.
  const block = lines.slice(1, end);
  const keys = new Set<string>();
  for (const [i, line] of block.entries()) {
    if (line.trim() === "" || /^\s*#/.test(line)) continue;
    if (/^\s/.test(line)) {
      if (/^\t/.test(line)) return `the front matter does not parse (line ${i + 2} is indented with a tab), so all its fields are ignored`;
      continue;
    }
    if (line.startsWith("- ")) continue;
    const [, key] = /^([A-Za-z0-9_-]+)\s*:(?:\s|$)/.exec(line) ?? [];
    if (key === undefined) return `the front matter does not parse (line ${i + 2} is not "key: value"), so all its fields are ignored`;
    if (keys.has(key)) return `the front matter does not parse ("${key}" appears twice), so all its fields are ignored`;
    keys.add(key);
  }
  const at = block.findIndex((line) => /^description\s*:/.test(line));
  const [descriptionLine, nextLine] = at < 0 ? [] : block.slice(at);
  if (!keys.has("description") || descriptionLine === undefined) return "no description in the front matter, so Claude goes by its first line";
  const value = descriptionLine.replace(/^description\s*:\s*/, "").trim();
  // A block scalar (| or >) or an indented continuation carries the value on the next lines.
  const continues = /^[|>]/.test(value) || (nextLine !== undefined && /^\s+\S/.test(nextLine));
  if ((value === "" || value === '""' || value === "''") && !continues) return "the description is empty, so Claude goes by its first line";
  return null;
}

function readHead(path: string): { kind: "ok"; text: string; truncated: boolean } | { kind: "missing" } | { kind: "unreadable"; detail: string } {
  try {
    return { kind: "ok", ...readFileBoundedSync(path, MAX_SKILL_HEAD_BYTES) };
  } catch (err) {
    if (isEnoent(err)) return { kind: "missing" };
    const code = (err as NodeJS.ErrnoException).code;
    return { kind: "unreadable", detail: code === "ENOTREG" || code === "EISDIR" ? "not a file" : code ?? "read failed" };
  }
}
