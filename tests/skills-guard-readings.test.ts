import { afterAll, describe, expect, it, vi } from "vitest";
import { rmSync } from "node:fs";
import { join } from "node:path";

// skillsCanUseTool against a real workspace: the skills carve-out approves a
// write only when both readings of its path land in `.claude/skills/` (the
// kernel walks `link/..` from the link's target; the CLI's file tools tidy it
// away first). tests/permissions.test.ts holds the lexical cases.

const tree = vi.hoisted(() => {
  const { mkdirSync, mkdtempSync, realpathSync, symlinkSync } = process.getBuiltinModule("node:fs");
  const { tmpdir } = process.getBuiltinModule("node:os");
  const { join } = process.getBuiltinModule("node:path");
  const root = realpathSync(mkdtempSync(join(tmpdir(), "tomo-skills-readings-")));
  const ws = join(root, "workspace");
  const skills = join(ws, ".claude", "skills");
  // `deep` leads two folders down, inside the skills folder.
  mkdirSync(join(skills, "a", "b"), { recursive: true });
  symlinkSync(join(skills, "a", "b"), join(skills, "deep"));
  // `third`'s stored target walks `..` after `high`: Node's JS realpath reads
  // skills/tdir, the kernel opens .claude/tdir, outside the skills folder.
  mkdirSync(join(ws, ".claude", "far", "d"), { recursive: true });
  mkdirSync(join(ws, ".claude", "far", "tdir"));
  mkdirSync(join(skills, "tdir"));
  symlinkSync(join(ws, ".claude", "far", "d"), join(skills, "high"));
  symlinkSync("high/../tdir", join(skills, "third"));
  return { root, ws, skills };
});
afterAll(() => rmSync(tree.root, { recursive: true, force: true }));

vi.mock("../src/config.js", () => ({ config: { workspaceDir: tree.ws } }));

const { skillsCanUseTool } = await import("../src/agent/skills-guard.js");

describe("skillsCanUseTool: both readings of a path", () => {
  it("does not approve a write that the CLI would put elsewhere in `.claude/`; it gets the answer any such write gets", async () => {
    // Not join(): it would tidy the `..` away.
    const spelled = `${tree.skills}/deep/../../settings.local.json`;
    const plain = join(tree.ws, ".claude", "settings.local.json");
    const out = await skillsCanUseTool("Write", { file_path: spelled, content: "{}" });
    const direct = await skillsCanUseTool("Write", { file_path: plain, content: "{}" });
    expect(out.behavior).toBe("deny");
    expect(direct.behavior).toBe("deny");
    const message = (r: typeof out, p: string) => (r.behavior === "deny" ? r.message.replace(p, "<path>") : "");
    expect(message(out, spelled)).toBe(message(direct, plain));
  });

  it("approves a write through the same link that stays in the skills folder by both readings", async () => {
    expect((await skillsCanUseTool("Write", { file_path: `${tree.skills}/deep/SKILL.md`, content: "x" })).behavior).toBe("allow");
    expect((await skillsCanUseTool("Write", { file_path: `${tree.skills}/deep/../SKILL.md`, content: "x" })).behavior).toBe("allow");
  });

  it("does not approve a write the kernel puts outside the skills folder though Node's JS realpath reads it inside", async () => {
    expect((await skillsCanUseTool("Write", { file_path: join(tree.skills, "third", "SKILL.md"), content: "x" })).behavior).toBe("deny");
    expect((await skillsCanUseTool("Write", { file_path: join(tree.skills, "tdir", "SKILL.md"), content: "x" })).behavior).toBe("allow");
  });
});
