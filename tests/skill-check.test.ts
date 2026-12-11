import { afterEach, describe, expect, it } from "vitest";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspectCustomSkills, MAX_SKILL_ENTRIES, skillFrontMatterProblem } from "../src/workspace/skill-check.js";

let dir = "";
afterEach(() => { if (dir) { try { chmodSync(dir, 0o755); } catch { /* gone */ } rmSync(dir, { recursive: true, force: true }); } });

function skill(skills: string, name: string, text?: string): void {
  mkdirSync(join(skills, name), { recursive: true });
  if (text !== undefined) writeFileSync(join(skills, name, "SKILL.md"), text);
}

const GOOD = "---\nname: notes\ndescription: Use when taking notes.\n---\nBody\n";

describe("skillFrontMatterProblem", () => {
  it("accepts what Claude Code reads as meant", () => {
    expect(skillFrontMatterProblem(GOOD)).toBeNull();
    expect(skillFrontMatterProblem("﻿---\r\ndescription: x\r\n---\r\n")).toBeNull();
    // No name: the folder name stands in.
    expect(skillFrontMatterProblem("---\ndescription: x\n---\n")).toBeNull();
    // Block scalars, continuations, lists, comments.
    expect(skillFrontMatterProblem("---\n# c\nname: a\ndescription: >\n  long\n  text\nallowed-tools:\n- Read\n- Bash\n---\n")).toBeNull();
    expect(skillFrontMatterProblem("---\ndescription:\n  on the next line\n---\n")).toBeNull();
    // An unquoted colon: Claude Code retries with the values quoted, and that parses.
    expect(skillFrontMatterProblem("---\ndescription: Use when: notes\n---\n")).toBeNull();
  });

  it.each([
    ["no front matter", "# Notes\nhi\n", "has no front matter"],
    ["an unclosed block", "---\ndescription: x\n", "never closed"],
    ["a line that is not key: value", "---\ndescription: x\nthis is prose\n---\n", "line 3 is not \"key: value\""],
    ["a tab-indented line", "---\ndescription: x\n\tmore\n---\n", "indented with a tab"],
    ["a key twice", "---\ndescription: x\ndescription: y\n---\n", "\"description\" appears twice"],
    ["no description", "---\nname: notes\n---\n", "no description"],
    ["an empty description", "---\ndescription: \"\"\nname: n\n---\n", "description is empty"],
  ])("names %s", (_label, text, problem) => {
    expect(skillFrontMatterProblem(text)).toContain(problem);
  });
});

describe("inspectCustomSkills", () => {
  it("reads a missing folder as none", () => {
    expect(inspectCustomSkills(join(tmpdir(), "tomo-no-such-skills-dir"))).toEqual({ kind: "ok", count: 0, problems: [], truncated: false });
  });

  it("counts the owner's own skills, leaves the bundled tomo- ones out, and names the broken ones", () => {
    dir = mkdtempSync(join(tmpdir(), "tomo-skills-"));
    skill(dir, "tomo-lcm", "no front matter at all");
    skill(dir, "notes", GOOD);
    skill(dir, "empty");
    skill(dir, "prose", "Just text\n");
    mkdirSync(join(dir, "folder-skill", "SKILL.md"), { recursive: true });
    writeFileSync(join(dir, "stray.md"), "not a skill folder");
    mkdirSync(join(dir, ".hidden"));
    const outside = mkdtempSync(join(tmpdir(), "tomo-skill-target-"));
    try {
      writeFileSync(join(outside, "SKILL.md"), GOOD);
      symlinkSync(outside, join(dir, "linked"));
      expect(inspectCustomSkills(dir)).toEqual({ kind: "ok", count: 5, truncated: false, problems: [
        { name: "empty", problem: "no SKILL.md, so it is not loaded" },
        { name: "folder-skill", problem: "SKILL.md could not be read (not a file)" },
        { name: "prose", problem: expect.stringContaining("no front matter") },
      ] });
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("does not call front matter unclosed when it read only part of the file", () => {
    expect(skillFrontMatterProblem("---\ndescription: x\n", true)).toContain("not closed with --- in its first 64 KB");
    dir = mkdtempSync(join(tmpdir(), "tomo-skills-"));
    skill(dir, "long", `---\ndescription: x\nnote: ${"y".repeat(70 * 1024)}\n---\n`);
    expect(inspectCustomSkills(dir)).toMatchObject({ problems: [{ name: "long", problem: expect.stringContaining("doctor reads no further") }] });
  });

  it("looks at a bounded number of entries", () => {
    dir = mkdtempSync(join(tmpdir(), "tomo-skills-"));
    for (let i = 0; i < MAX_SKILL_ENTRIES + 5; i++) writeFileSync(join(dir, `f${i}`), "");
    expect(inspectCustomSkills(dir)).toMatchObject({ kind: "ok", count: 0, truncated: true });
  });

  it("says a folder it cannot read is unreadable, not empty", () => {
    if (process.getuid?.() === 0) return;
    dir = mkdtempSync(join(tmpdir(), "tomo-skills-"));
    chmodSync(dir, 0o000);
    expect(inspectCustomSkills(dir)).toEqual({ kind: "unreadable", detail: "EACCES" });
  });
});
