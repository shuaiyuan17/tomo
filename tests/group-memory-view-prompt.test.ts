import { afterAll, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

// ---------------------------------------------------------------------------
// The prompt of a group whose policy opens part of memory (#1075): MEMORY.md,
// the memory files list and the people roster hold only that part. Hermetic,
// as tests/workspace.test.ts: the workspace module resolves its paths at load.
// ---------------------------------------------------------------------------

const TEST_HOME = mkdtempSync(join(tmpdir(), "tomo-memory-view-prompt-"));
const WS = join(TEST_HOME, ".tomo", "workspace");
vi.stubEnv("HOME", TEST_HOME);
vi.stubEnv("TOMO_WORKSPACE", WS);
vi.resetModules();

const { buildSystemPrompt, promptContextSnapshot } = await import("../src/workspace/index.js");

afterAll(() => {
  vi.unstubAllEnvs();
  rmSync(TEST_HOME, { recursive: true, force: true });
});

const put = (rel: string, body: string) => { mkdirSync(join(WS, "memory", rel, ".."), { recursive: true }); writeFileSync(join(WS, "memory", rel), body); };
put("MEMORY.md", "- 2026-01-01 [said] CORE-LINE\n");
put("work/a.md", "---\ndescription: WORK-DESCRIPTION\n---\n- x\n");
put("infra/b.md", "---\ndescription: INFRA-DESCRIPTION\n---\n- x\n");
put("people/kim.md", "---\nname: Kim Roster\n---\n");

describe("a group's prompt", () => {
  it("unset: all shared memory, as before", () => {
    for (const prompt of [buildSystemPrompt({ isGroup: true }), buildSystemPrompt({ isGroup: true, memoryView: { visible: "all", core: true } })]) {
      expect(prompt).toContain("CORE-LINE");
      expect(prompt).toContain("WORK-DESCRIPTION");
      expect(prompt).toContain("INFRA-DESCRIPTION");
      expect(prompt).toContain("Kim Roster");
      expect(prompt).not.toContain("Only part of memory is open");
    }
    expect(buildSystemPrompt({ isGroup: true })).toBe(buildSystemPrompt({ isGroup: true, memoryView: { visible: "all", core: true } }));
  });

  it("with a view: only the folders it names, MEMORY.md only with core, no roster without people/", () => {
    const prompt = buildSystemPrompt({ isGroup: true, memoryView: { visible: ["work"], core: false } });
    expect(prompt).toContain("WORK-DESCRIPTION");
    expect(prompt).not.toContain("INFRA-DESCRIPTION");
    expect(prompt).not.toContain("CORE-LINE");
    expect(prompt).not.toContain("## MEMORY.md");
    expect(prompt).not.toContain("Kim Roster");
    expect(prompt).toContain("Only part of memory is open to this chat: work/");
    const withCore = buildSystemPrompt({ isGroup: true, memoryView: { visible: ["work", "people"], core: true } });
    expect(withCore).toContain("CORE-LINE");
    expect(withCore).toContain("Kim Roster");
  });

  it("the snapshot a live session is compared with holds the same part", () => {
    const snap = promptContextSnapshot({ isGroup: true, memoryView: { visible: ["work"], core: false } });
    expect(snap.memory).toEqual([]);
    expect(snap.files.join("\n")).toContain("work/a.md");
    expect(snap.files.join("\n")).not.toContain("infra");
    expect(snap.people).toEqual([]);
    // The owner's prompt is never held to a group's view.
    expect(buildSystemPrompt({ memoryView: { visible: [], core: false } })).toContain("INFRA-DESCRIPTION");
  });
});
