import { describe, expect, it, vi } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

// The session-kind behaviour table (tests/helpers/audience-session-kinds.ts):
// every cell decided, every pinned cell naming a test that exists, every
// session kind a column. Plus the pins this table needed that no test had.

vi.mock("node:fs", async (importOriginal) =>
  (await import("./helpers/sandbox-exec.js")).fsWithSandboxPresence(await importOriginal()));
vi.mock("../src/config.js", async () => (await import("./helpers/agent-mocks.js")).configModuleMock());
vi.mock("../src/workspace/index.js", async () => (await import("./helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("./helpers/agent-mocks.js")).sdkModuleMock());
vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());

import { agentInternals, installAgentTestHooks, makeMsg } from "./helpers/agent-harness.js";
import { stopAll } from "./helpers/group-session.js";
import { DM, OWNER_CHAT, SUMMONED, bootWorld } from "./helpers/audience-world.js";
import { SourceIndex } from "./helpers/audience-registry.js";
import { KIND_COLUMNS, KIND_COLUMN_IDS, KIND_ROWS, emptyKindCells, undecidedKindCells, type KindRow } from "./helpers/audience-session-kinds.js";

installAgentTestHooks();

const TESTS = import.meta.dirname;

describe("the session-kind behaviour table", () => {
  it("every cell is pinned by a test, undecided with what the code does today, or n/a with a reason", () => {
    expect(emptyKindCells(KIND_ROWS)).toEqual([]);
    expect(new Set(KIND_ROWS.map((row) => row.id)).size).toBe(KIND_ROWS.length);
  });

  it("fails on a fixture with an empty cell, a bare undecided, a pin without a title, and a missing column", () => {
    const base = KIND_ROWS[0]!;
    const broken: KindRow[] = [
      { ...base, id: "fixture-empty", cells: { ...base.cells, task: "" as never } },
      { ...base, id: "fixture-bare", cells: { ...base.cells, task: "undecided: " } },
      { ...base, id: "fixture-no-title", cells: { ...base.cells, task: "pinned: x.test.ts | " } },
      { ...base, id: "fixture-missing", cells: Object.fromEntries(Object.entries(base.cells).filter(([c]) => c !== "space")) as never },
    ];
    expect(emptyKindCells(broken)).toEqual(["fixture-empty × task", "fixture-bare × task", "fixture-no-title × task", "fixture-missing × space"]);
  });

  it("each pinned cell names a test file that has a test with that title", () => {
    const missing: string[] = [];
    for (const row of KIND_ROWS) for (const column of KIND_COLUMN_IDS) {
      const m = /^pinned: (\S+) \| (.+)$/.exec(row.cells[column]);
      if (!m) continue;
      const file = join(TESTS, m[1]!);
      const text = existsSync(file) ? readFileSync(file, "utf8") : "";
      if (!text.includes(m[2]!)) missing.push(`${row.id} × ${column}: ${m[1]} has no test "${m[2]}"`);
    }
    expect(missing).toEqual([]);
  });

  it("every session kind is a column", () => {
    const kinds = new SourceIndex().stringUnion("sessions/keys.ts", "SessionKind");
    const columns = new Set<string>(Object.values(KIND_COLUMNS).map((c) => c.kind));
    expect(kinds.filter((kind) => !columns.has(kind))).toEqual([]);
  });

  it("every undecided cell is a question in docs/session-kind-behaviours.md", () => {
    const doc = readFileSync(join(TESTS, "..", "docs", "session-kind-behaviours.md"), "utf8");
    const unasked = undecidedKindCells().filter(({ row, column }) => !doc.includes(`\`${row} × ${column}\``));
    expect(unasked).toEqual([]);
  });
});

describe("pins the table needed", () => {
  it("the owner's /new typed in a summoned group resets the group's own session, not the dm: session the summoned turns run on (undecided: docs/session-kind-behaviours.md)", async () => {
    const world = await bootWorld();
    const parts = agentInternals(world.agent);
    const chatId = SUMMONED.slice("telegram:".length);
    // The group's own session first, then a summoned turn on the owner's.
    await world.tg.simulateMessage(makeMsg({ chatId, isGroup: true, isMentioned: true, senderId: "777", senderName: "Member", text: "before" }));
    await parts.sessionQueue.drain();
    parts.router.summonGroup("telegram", chatId);
    await world.tg.simulateMessage(makeMsg({ chatId, isGroup: true, isMentioned: true, senderId: OWNER_CHAT, senderName: "Alex", text: "summoned" }));
    await parts.sessionQueue.drain();
    expect(parts.sessions.getSdkSessionId(DM)).toBeDefined();
    expect(parts.sessions.getSdkSessionId(SUMMONED)).toBeDefined();

    await world.tg.simulateCommand("new", chatId, "Alex", undefined, OWNER_CHAT);

    expect(parts.sessions.getSdkSessionId(SUMMONED)).toBeUndefined();
    expect(parts.sessions.getSdkSessionId(DM)).toBeDefined();
    await stopAll();
  });
});
