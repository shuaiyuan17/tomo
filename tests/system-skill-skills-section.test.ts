import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** The bundled tomo-system skill tells Tomo how skills load: it must match what the harness does (skills reload between turns). */
const root = join(import.meta.dirname, "..", "defaults", "skills");
const text = readFileSync(join(root, "system", "SKILL.md"), "utf8");
const section = text.slice(text.indexOf("## Skills"), text.indexOf("\n## ", text.indexOf("## Skills") + 1));

describe("the system skill's Skills section", () => {
  it("does not say a restart or a new session is needed for a new skill", () => {
    expect(section).not.toMatch(/restart Tomo to load/i);
    expect(section).toMatch(/next message/);
    expect(section).toContain("~/.claude/skills/");
    expect(section).toContain("TOMO_WORKSPACE");
  });
  it("names no bundled skill that does not exist, and claims no fixed list", () => {
    const bundled = new Set(readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => `tomo-${e.name}`));
    for (const named of section.match(/tomo-[a-z-]+(?=[`/])/g) ?? []) expect(bundled.has(named), named).toBe(true);
    expect(section).not.toMatch(/Current built-in skills:/);
  });
});
