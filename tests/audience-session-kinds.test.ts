import { describe, expect, it, vi } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";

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
import { ownerT, raw } from "../src/i18n/index.js";
import { spaceSessionKey } from "../src/sessions/keys.js";

const SPACE_KEY = spaceSessionKey("c9");
import { DM, LEGACY_DM, OWNER_CHAT, SUMMONED, bootWorld } from "./helpers/audience-world.js";
import { SourceIndex } from "./helpers/audience-registry.js";
import { KIND_COLUMNS, KIND_COLUMN_IDS, KIND_ROWS, emptyKindCells, undecidedKindCells, type KindRow } from "./helpers/audience-session-kinds.js";

installAgentTestHooks();

const TESTS = import.meta.dirname;

/** The titles of a test file's it()/test() calls (`.skip`, `.only`, `.each(...)` included), read from its syntax tree. */
function testTitles(text: string): string[] {
  const out: string[] = [];
  const root = (e: ts.Expression): ts.Expression => (ts.isCallExpression(e) ? root(e.expression) : ts.isPropertyAccessExpression(e) ? root(e.expression) : e);
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node)) {
      const callee = root(node.expression);
      const first = node.arguments[0];
      if (ts.isIdentifier(callee) && (callee.text === "it" || callee.text === "test") && first) {
        if (ts.isStringLiteral(first) || ts.isNoSubstitutionTemplateLiteral(first)) out.push(first.text);
        // A title built in a loop: its fixed text, each substitution shown as `${…}`.
        else if (ts.isTemplateExpression(first)) out.push(first.head.text + first.templateSpans.map((span) => `\${…}${span.literal.text}`).join(""));
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile("t.ts", text, ts.ScriptTarget.ES2022, true));
  return out;
}

// Built while the file loads, not inside a test: the program over src/ takes
// seconds on a loaded or instrumented runner, more than one test's timeout.
const index = new SourceIndex();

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

  it("each pinned cell names a test file that has a test with that title (a title, not a comment or a string elsewhere)", () => {
    const missing: string[] = [];
    for (const row of KIND_ROWS) for (const column of KIND_COLUMN_IDS) {
      const m = /^pinned: (\S+) \| (.+)$/.exec(row.cells[column]);
      if (!m) continue;
      const file = join(TESTS, m[1]!);
      const titles = existsSync(file) ? testTitles(readFileSync(file, "utf8")) : [];
      if (!titles.some((title) => title.includes(m[2]!))) missing.push(`${row.id} × ${column}: ${m[1]} has no test "${m[2]}"`);
    }
    expect(missing).toEqual([]);
  });

  it("reads titles from it()/test() calls only", () => {
    const text = `// it("in a comment")\nconst s = "in a string";\nit("a real one", () => {});\ntest.each([1])(\`each %s\`, () => {});\ndescribe("a suite", () => { it.skip('skipped one', () => {}); });\nfor (const k of ks) it(\`\${k}: built\`, () => {});`;
    expect(testTitles(text)).toEqual(["a real one", "each %s", "skipped one", "${…}: built"]);
  });

  it("every session kind is a column", () => {
    const kinds = index.stringUnion("sessions/keys.ts", "SessionKind");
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
  it("a space's held-back failure is labelled as the space's and goes to the owner's private chat, with no /rewind (undecided: docs/session-kind-behaviours.md)", async () => {
    const world = await bootWorld();
    const target = agentInternals(world.agent).ownerNotices.ownerNoticeTarget(SPACE_KEY, raw("a turn"));
    expect(target.noticeKey).toBe(SPACE_KEY);
    expect(target.label).toContain(SPACE_KEY);
    expect(target).not.toHaveProperty("rewindable");
    expect(target).not.toHaveProperty("deliverTo");
    await stopAll();
  });

  it("a legacy DM key's held-back failure is labelled as a private chat's and goes only to the owner's own handles, with no /rewind", async () => {
    const world = await bootWorld();
    const notices = agentInternals(world.agent).ownerNotices;
    const target = notices.ownerNoticeTarget(LEGACY_DM, raw("a turn"));
    expect(target.noticeKey).toBe(LEGACY_DM);
    expect(target.label).toBe(ownerT("notices")("suppressed.label.privateChat", { key: LEGACY_DM }));
    expect(target).not.toHaveProperty("rewindable");
    expect(target).not.toHaveProperty("deliverTo");
    world.tg.clearDelivered();
    await expect(notices.sendOwnerNotice(raw("held back"), target.deliverTo)).resolves.toBe(true);
    expect(world.tg.delivered.map((d) => [d.chatId, d.text])).toEqual([[OWNER_CHAT, "held back"]]);
    await stopAll();
  });

  it("the owner's /new typed in a summoned group resets neither session and says /new belongs in the owner's private chat; dismissed, it resets the group's own", async () => {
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
    world.tg.clearDelivered();

    await world.tg.simulateCommand("new", chatId, "Alex", undefined, OWNER_CHAT);

    expect(world.tg.sent.map((m) => [m.chatId, m.text])).toEqual([[chatId, ownerT("commands")("newSummoned")]]);
    expect(parts.sessions.getSdkSessionId(SUMMONED)).toBeDefined();
    expect(parts.sessions.getSdkSessionId(DM)).toBeDefined();

    parts.router.dismissGroup("telegram", chatId);
    await world.tg.simulateCommand("new", chatId, "Alex", undefined, OWNER_CHAT);
    expect(parts.sessions.getSdkSessionId(SUMMONED)).toBeUndefined();
    expect(parts.sessions.getSdkSessionId(DM)).toBeDefined();
    await stopAll();
  });
});
