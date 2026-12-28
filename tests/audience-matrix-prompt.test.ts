import { afterAll, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

// The audience matrix's `prompt` mechanism, second half: what each prompt
// variant holds. tests/audience-matrix.test.ts checks which variant each
// column's turn runs on (full, shared, a group's, a task's or space's own);
// here the real workspace module builds each variant over a memory with a
// private core, a private file, a MEMORY.md line linking into private/ and a
// private person, and only the full variant holds them. Hermetic, as
// tests/group-memory-view-prompt.test.ts: the workspace resolves its paths at load.

const TEST_HOME = mkdtempSync(join(tmpdir(), "tomo-audience-prompt-"));
const WS = join(TEST_HOME, ".tomo", "workspace");
vi.stubEnv("HOME", TEST_HOME);
vi.stubEnv("TOMO_WORKSPACE", WS);
vi.resetModules();

const { buildSystemPrompt } = await import("../src/workspace/index.js");

afterAll(() => {
  vi.unstubAllEnvs();
  rmSync(TEST_HOME, { recursive: true, force: true });
});

const put = (rel: string, body: string) => { mkdirSync(join(WS, "memory", rel, ".."), { recursive: true }); writeFileSync(join(WS, "memory", rel), body); };
put("MEMORY.md", "- 2026-01-01 [said] SHARED-CORE-LINE\n- 2026-01-02 [said] PRIVATE-LINK-LINE, [health](private/health.md)\n- 2026-01-04 [said] PLAIN-MENTION-LINE, see private/health.md\n");
put("private/MEMORY.md", "- 2026-01-03 [said] PRIVATE-CORE-LINE\n");
put("private/health.md", "---\ndescription: PRIVATE-FILE-DESCRIPTION\n---\n- x\n");
put("private/people/kim.md", "---\nname: Private Kimberly\n---\n");
put("people/lee.md", "---\nname: Public Lee\n---\n");

const PRIVATE = ["PRIVATE-LINK-LINE", "PRIVATE-CORE-LINE", "PRIVATE-FILE-DESCRIPTION", "Private Kimberly"];

describe("the prompt variants", () => {
  const variants = {
    full: buildSystemPrompt({}),
    shared: buildSystemPrompt({ shared: true }),
    group: buildSystemPrompt({ isGroup: true }),
  };

  it("all hold the shared memory and the public roster", () => {
    for (const [name, prompt] of Object.entries(variants)) {
      expect(prompt, name).toContain("SHARED-CORE-LINE");
      expect(prompt, name).toContain("Public Lee");
    }
  });

  it("only the full variant holds the private lines (the matrix's `allowed` for the prompt row)", () => {
    for (const marker of PRIVATE) expect(variants.full, marker).toContain(marker);
    for (const name of ["shared", "group"] as const) {
      expect(PRIVATE.filter((marker) => variants[name].includes(marker)), name).toEqual([]);
    }
  });

  it("all keep a MEMORY.md line that names a private file in plain text: only a line linking into private/ is dropped", () => {
    for (const [name, prompt] of Object.entries(variants)) expect(prompt, name).toContain("PLAIN-MENTION-LINE, see private/health.md");
  });
});
