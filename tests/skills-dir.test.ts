import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { chmodSync, linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { parseSkillFrontMatter, readSkillsFromDisk, sanitizeSkillList, skillsDirSignature, SKILL_DESCRIPTION_MAX, SKILLS_DIR_MAX_ENTRIES, SKILLS_LIST_MAX, workspaceSkillsDir } from "../src/workspace/skills-dir.js";

/** The workspace skills folder's two readers: the daemon's change fingerprint and the web process's list. */
let workspace: string;
let skills: string;
let outside: string;
beforeEach(() => {
  workspace = realpathSync(mkdtempSync(join(tmpdir(), "tomo-skills-dir-")));
  outside = realpathSync(mkdtempSync(join(tmpdir(), "tomo-skills-out-")));
  skills = workspaceSkillsDir(workspace);
});
afterEach(() => {
  try { chmodSync(skills, 0o755); } catch { /* not there */ }
  rmSync(workspace, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
});
const skill = (name: string, front: string, dir = skills) => {
  mkdirSync(join(dir, name), { recursive: true });
  writeFileSync(join(dir, name, "SKILL.md"), `---\n${front}\n---\n\n# Body\n`);
};

describe("skillsDirSignature", () => {
  it("is the empty folder's for a missing folder, and changes when a skill is added or its SKILL.md edited", async () => {
    const missing = skillsDirSignature(skills);
    mkdirSync(skills, { recursive: true });
    expect(skillsDirSignature(skills)).toBe(missing);
    skill("alpha", "name: alpha");
    const one = skillsDirSignature(skills);
    expect(one).not.toBe(missing);
    expect(skillsDirSignature(skills)).toBe(one);
    const later = new Date(Date.now() + 60_000);
    utimesSync(join(skills, "alpha", "SKILL.md"), later, later);
    const edited = skillsDirSignature(skills);
    expect(edited).not.toBe(one);
    skill("beta", "name: beta");
    expect(skillsDirSignature(skills)).not.toBe(edited);
    rmSync(join(skills, "beta"), { recursive: true });
    expect(skillsDirSignature(skills)).toBe(edited);
  });

  it("sees a skill added or removed past the folders it fingerprints in detail", () => {
    mkdirSync(skills, { recursive: true });
    for (let i = 0; i < SKILLS_DIR_MAX_ENTRIES; i++) mkdirSync(join(skills, `a${String(i).padStart(3, "0")}`));
    skill("zz-last", "name: zz-last");
    const before = skillsDirSignature(skills);
    rmSync(join(skills, "zz-last"), { recursive: true });
    skill("zz-other", "name: zz-other");
    expect(skillsDirSignature(skills)).not.toBe(before);
  });

  it("is null when the folder cannot be read", async () => {
    if (process.getuid?.() === 0) return;
    skill("alpha", "name: alpha");
    chmodSync(skills, 0o000);
    expect(skillsDirSignature(skills)).toBeNull();
  });
});

describe("sanitizeSkillList", () => {
  it("keeps name, description and plugin only, and leaves out Claude Code's own commands and MCP prompts", () => {
    expect(sanitizeSkillList([
      { name: "weekly-review", description: "Review\nthe\u0007 week", argumentHint: "<x>", extra: "secret" },
      { name: "demo-plugin:plug-skill", description: "From a plugin (plugin:demo-plugin)" },
      { name: "project-skill", description: "Mine (project)" },
      { name: "compact", description: "Claude Code's", builtin: true },
      { name: "github:pr (MCP)", description: "a prompt" },
      { name: "weekly-review", description: "a duplicate" },
      { name: "../etc", description: "bad name" },
      { name: "<script>", description: "bad name" },
      "not an object", null, { description: "no name" },
    ])).toEqual({ truncated: false, skills: [
      { name: "weekly-review", description: "Review the week", plugin: null },
      { name: "demo-plugin:plug-skill", description: "From a plugin", plugin: "demo-plugin" },
      { name: "project-skill", description: "Mine", plugin: null },
    ] });
    expect(sanitizeSkillList({ skills: [] })).toBeNull();
  });

  it("caps the count and the description length", () => {
    const many = Array.from({ length: SKILLS_LIST_MAX + 5 }, (_, i) => ({ name: `s${i}`, description: "d".repeat(SKILL_DESCRIPTION_MAX + 50) }));
    const list = sanitizeSkillList(many)!;
    expect(list.skills).toHaveLength(SKILLS_LIST_MAX);
    expect(list.truncated).toBe(true);
    expect(list.skills[0].description.length).toBeLessThanOrEqual(SKILL_DESCRIPTION_MAX + 1);
    expect(list.skills[0].description.endsWith("…")).toBe(true);
  });
});

describe("parseSkillFrontMatter", () => {
  it("reads plain, quoted and block descriptions, and nothing without front matter", () => {
    expect(parseSkillFrontMatter("---\nname: a\ndescription: \"Quoted: yes\"\n---\nbody")).toEqual({ name: "a", description: "Quoted: yes" });
    expect(parseSkillFrontMatter("---\nname: b\ndescription: >-\n  Folded\n  text\nother: 1\n---\n")).toEqual({ name: "b", description: "Folded text" });
    expect(parseSkillFrontMatter("# no front matter\ndescription: x")).toEqual({});
  });
});

describe("readSkillsFromDisk", () => {
  it("lists each real skill folder by its front matter, and a missing folder as empty", async () => {
    expect(await readSkillsFromDisk(workspace)).toEqual({ skills: [], truncated: false });
    skill("tomo-system", "name: tomo-system\ndescription: Check system status.");
    skill("my-folder", "name: weekly-review\ndescription: |\n  Walk through the week.");
    skill("no-front", "description: Only a description.");
    mkdirSync(join(skills, "empty-folder"));
    writeFileSync(join(skills, "README.md"), "not a skill");
    expect(await readSkillsFromDisk(workspace)).toEqual({ truncated: false, skills: [
      { name: "weekly-review", description: "Walk through the week.", plugin: null },
      { name: "no-front", description: "Only a description.", plugin: null },
      { name: "tomo-system", description: "Check system status.", plugin: null },
    ] });
  });

  it("never follows a link: a linked skill folder, a linked or hard-linked SKILL.md, or a linked skills folder", async () => {
    skill("real", "name: real\ndescription: Real.");
    skill("elsewhere", "name: elsewhere\ndescription: OUTSIDE-SECRET", outside);
    symlinkSync(join(outside, "elsewhere"), join(skills, "linked-folder"));
    mkdirSync(join(skills, "linked-file"));
    symlinkSync(join(outside, "elsewhere", "SKILL.md"), join(skills, "linked-file", "SKILL.md"));
    mkdirSync(join(skills, "hard-linked"));
    linkSync(join(outside, "elsewhere", "SKILL.md"), join(skills, "hard-linked", "SKILL.md"));
    const list = await readSkillsFromDisk(workspace);
    expect(list).toEqual({ truncated: false, skills: [{ name: "real", description: "Real.", plugin: null }] });
    expect(JSON.stringify(list)).not.toContain("OUTSIDE-SECRET");

    rmSync(skills, { recursive: true });
    symlinkSync(outside, skills);
    expect(await readSkillsFromDisk(workspace)).toBeNull();
  });

  it("is null, not empty, when the folder or a SKILL.md in it cannot be read", async () => {
    if (process.getuid?.() === 0) return;
    skill("real", "name: real");
    chmodSync(join(skills, "real", "SKILL.md"), 0o000);
    expect(await readSkillsFromDisk(workspace)).toBeNull();
    chmodSync(join(skills, "real", "SKILL.md"), 0o644);
    chmodSync(skills, 0o444); // listable, but nothing in it can be reached
    expect(await readSkillsFromDisk(workspace)).toBeNull();
    chmodSync(skills, 0o000);
    expect(await readSkillsFromDisk(workspace)).toBeNull();
  });
});
