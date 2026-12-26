import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { MEMORY_TOOL_NAMES, SPACE_MEMORY_TOOL_NAMES } from "../src/mcp/memory-tools.js";
import { TOMO_TOOL_NAMES } from "../src/permissions/policy-config.js";
import { AUDIENCES, AUDIENCE_IDS, MATRIX, declaredOnlyCount, isChecked, kindsWithoutColumn, rowlessNames, undecidedCells, type MatrixRow } from "./helpers/audience-matrix.js";
import { CHANNEL_OUTBOUND, SourceIndex, definedTools } from "./helpers/audience-registry.js";

// The audience matrix's meta tests: a tool, a harness event type, a session
// kind, a channel method or a module that sends through a channel, added
// without its row (or a row with an undecided cell), fails here. Each check is
// also run on a fixture that breaks it, so it is seen to fail.

/** One type-checked program over src/, shared by every scan here. */
const index = new SourceIndex();

/** A source tree in a temp dir, removed after the file's tests. */
function fixtureTree(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "tomo-audience-meta-"));
  afterAll(() => rmSync(root, { recursive: true, force: true }));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(root, path, ".."), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

const ids = (section: string) => new Set(MATRIX.filter((row) => row.id.startsWith(`${section}:`)).map((row) => row.id.slice(section.length + 1)));

/** `defineTool` calls whose name is not a literal or a constant: where the names come from instead. */
const RUNTIME_NAMED_TOOLS: Record<string, readonly string[]> = {
  // `tool` wraps defineTool for the memory tools, named from these lists.
  "mcp/memory-tools.ts:19": [...MEMORY_TOOL_NAMES, ...SPACE_MEMORY_TOOL_NAMES],
};

/** Every module outside src/channels/ that sends through a channel, and the outlet row that covers it. */
const OUTLET_MODULES: Record<string, string> = {
  "agent/delivery-pipeline.ts": "outlet:the turn's reply text",
  "agent/turn-runner.ts": "outlet:the turn's reply text",
  "voice/reply.ts": "outlet:the turn's reply text",
  "agent/proactive-send.ts": "outlet:send_message direct into another group's chat",
  "agent/owner-notices.ts": "outlet:the owner's notices (sendNotification)",
  "agent/doorbell.ts": "outlet:the owner's notices (sendNotification)",
  "agent/delivery-routing.ts": "outlet:the owner's notices (sendNotification)",
  "agent/agent-parts.ts": "outlet:the owner's notices (sendNotification)",
  "agent/mcp-auth-prompts.ts": "outlet:the owner's notices (sendNotification)",
  "credentials/broker.ts": "outlet:the owner's notices (sendNotification)",
  "credentials/capture.ts": "outlet:the owner's notices (sendNotification)",
  "agent/commands.ts": "outlet:fixed harness notices in the chat they answer (commands, activation, budget, summon expiry, permission prompts)",
  "agent/inbound-dispatcher.ts": "outlet:fixed harness notices in the chat they answer (commands, activation, budget, summon expiry, permission prompts)",
  "agent/inbound-turns.ts": "outlet:fixed harness notices in the chat they answer (commands, activation, budget, summon expiry, permission prompts)",
  "agent/store-wiring.ts": "outlet:fixed harness notices in the chat they answer (commands, activation, budget, summon expiry, permission prompts)",
  "agent/subsessions/owner-routing.ts": "outlet:fixed harness notices in the chat they answer (commands, activation, budget, summon expiry, permission prompts)",
  "permissions/broker.ts": "outlet:fixed harness notices in the chat they answer (commands, activation, budget, summon expiry, permission prompts)",
  "agent/subsessions/wiring.ts": "outlet:a sub-session's notices to the chat that owns it",
};

/** The `Channel` methods that are not outlets, and why. */
const CHANNEL_NOT_OUTBOUND: Record<string, string> = {
  onMessage: "inbound", onOwnMessageObserved: "inbound", settleMessage: "inbound bookkeeping", forgetMessage: "inbound bookkeeping",
  deleteInboundMessage: "deletes the owner's own message (a credential typed in a chat)", onCommand: "inbound", onAdmission: "inbound",
  onOwnerNotice: "the channel asking the agent to tell the owner (goes through owner notices)", canSendGroup: "a capability question",
  mirrorMedia: "records a sent file for the web history, which only the owner reads", recentMessages: "reads the chat's recent messages",
  startTyping: "a typing indicator, no text", start: "lifecycle", reachable: "lifecycle", closeIngestion: "lifecycle", quiesce: "lifecycle", teardown: "lifecycle", stop: "lifecycle",
};

describe("every cell is decided", () => {
  it("each row has one cell per column, each allowed, denied, pinned, n/a with a reason, or declared-only with its value and reason", () => {
    expect(undecidedCells(MATRIX)).toEqual([]);
    expect(new Set(MATRIX.map((row) => row.id)).size).toBe(MATRIX.length);
  });

  it("fails on a fixture with an empty cell, a malformed one, a missing column and a stray one", () => {
    const base = MATRIX[0]!;
    const broken: MatrixRow[] = [
      { ...base, id: "fixture:empty", cells: { ...base.cells, group: "" as never } },
      { ...base, id: "fixture:bare-na", cells: { ...base.cells, group: "n/a: " as never } },
      { ...base, id: "fixture:declared-without-value", cells: { ...base.cells, group: "declared-only: because" as never } },
      { ...base, id: "fixture:missing", cells: Object.fromEntries(Object.entries(base.cells).filter(([a]) => a !== "space")) as never },
      { ...base, id: "fixture:stray", cells: { ...base.cells, partyLine: "allowed" } as never },
    ];
    expect(undecidedCells(broken).map((line) => line.split(" × ")[0])).toEqual(["fixture:empty", "fixture:bare-na", "fixture:declared-without-value", "fixture:missing", "fixture:stray"]);
  });
});

describe("every session kind has a column", () => {
  const kinds = index.stringUnion("sessions/keys.ts", "SessionKind");

  it("each member of SessionKind is the kind of some column", () => {
    expect(kinds.length).toBeGreaterThanOrEqual(5);
    expect(kindsWithoutColumn(kinds)).toEqual([]);
    for (const audience of AUDIENCE_IDS) expect(kinds, audience).toContain(AUDIENCES[audience].kind);
  });

  it("fails for a kind added to the union without a column", () => {
    expect(kindsWithoutColumn([...kinds, "party-line"])).toEqual(["party-line"]);
  });
});

describe("every harness event type has a row", () => {
  const types = index.stringUnion("tomo-event.ts", "TomoEventType");

  it("each TomoEventType has an event row, and each event row a type", () => {
    expect(types.length).toBeGreaterThan(40);
    expect(rowlessNames("event", types)).toEqual([]);
    expect([...ids("event")].filter((type) => !types.includes(type))).toEqual([]);
  });

  it("fails for a type added without a row", () => {
    expect(rowlessNames("event", [...types, "party-line"])).toEqual(["party-line"]);
  });
});

describe("every tool has a row", () => {
  it("each tool a defineTool call makes (and every name the group policy knows) has a tool row, and each tool row a tool", () => {
    const { byFile, unresolved } = definedTools(index);
    expect(unresolved.filter((site) => !RUNTIME_NAMED_TOOLS[site])).toEqual([]);
    expect(Object.keys(RUNTIME_NAMED_TOOLS).filter((site) => !unresolved.includes(site))).toEqual([]);
    const all = [...[...byFile.values()].flat(), ...Object.values(RUNTIME_NAMED_TOOLS).flat(), ...TOMO_TOOL_NAMES];
    expect(all.length).toBeGreaterThan(40);
    expect(rowlessNames("tool", all)).toEqual([]);
    expect([...ids("tool")].filter((name) => !all.includes(name))).toEqual([]);
  });

  describe("on a fixture source tree", () => {
    const root = fixtureTree({
      "mcp/fake-tools.ts": [
        `declare function defineTool(name: string, ...rest: unknown[]): unknown;`,
        `const FAKE_TOOL = "fake_constant_tool";`,
        `const fakeSingle = 'fake_single_tool';`,
        `export function make(name: string, n: number) {`,
        `  return [defineTool("fake_literal_tool"), defineTool(FAKE_TOOL), defineTool(fakeSingle), defineTool('fake_quoted_tool'),`,
        `    defineTool(\`fake_template_tool\`), defineTool(\`fake_${"${n}"}_tool\`), defineTool(name)];`,
        `}`,
      ].join("\n"),
    });

    it("finds a new tool in every string form, and reports a name with no literal type", () => {
      const { byFile, unresolved } = definedTools(new SourceIndex(root));
      const names = byFile.get("mcp/fake-tools.ts");
      expect(names).toEqual(["fake_constant_tool", "fake_literal_tool", "fake_quoted_tool", "fake_single_tool", "fake_template_tool"]);
      expect(rowlessNames("tool", names!)).toEqual(names);
      expect(unresolved).toEqual(["mcp/fake-tools.ts:6", "mcp/fake-tools.ts:6"]);
    });
  });
});

describe("every outlet has a row", () => {
  it("each Channel method is an outlet the scan watches, or named here as not one", () => {
    const methods = index.channelMethods();
    expect(methods.length).toBeGreaterThan(15);
    const outbound: readonly string[] = CHANNEL_OUTBOUND;
    expect(methods.filter((m) => !outbound.includes(m) && !CHANNEL_NOT_OUTBOUND[m])).toEqual([]);
    expect(outbound.filter((m) => !methods.includes(m))).toEqual([]);
  });

  it("each module that sends through a channel is covered by an outlet row, and each listed module still sends", () => {
    const found = index.channelOutletModules();
    expect(found.size).toBeGreaterThan(10);
    expect([...found.keys()].filter((module) => !OUTLET_MODULES[module])).toEqual([]);
    expect(Object.keys(OUTLET_MODULES).filter((module) => !found.has(module))).toEqual([]);
    const outlets = ids("outlet");
    expect(Object.values(OUTLET_MODULES).filter((id) => !outlets.has(id.slice("outlet:".length)))).toEqual([]);
  });

  describe("on a fixture source tree", () => {
    const root = fixtureTree({
      "channels/types.ts": [
        "export interface Channel {",
        "  name: string;",
        "  send(m: { chatId: string; text: string }): Promise<void>;",
        "  editMessage?(chatId: string, id: string, text: string): Promise<void>;",
        "  reactToMessage?(chatId: string, id: string, r: string): Promise<void>;",
        "}",
      ].join("\n"),
      "channels/telegram.ts": `import type { Channel } from "./types.js";\nexport async function own(c: Channel) { await c.send({ chatId: "1", text: "x" }); }\n`,
      "agent/new-outlet.ts": [
        `import type { Channel } from "../channels/types.js";`,
        `declare function getChannel(name: string): Channel | undefined;`,
        `export async function a(target: { channel: Channel }) { await target.channel.editMessage!("1", "2", "x"); }`,
        `export async function b(c: Channel) { await c.reactToMessage?.("1", "2", "x"); }`,
        `export async function d() { await getChannel("telegram")?.send({ chatId: "1", text: "x" }); }`,
        `export async function e(thing: { name: string; send(m: { chatId: string; text: string }): Promise<void> }) { await thing.send({ chatId: "1", text: "x" }); }`,
        `export async function notAChannel(res: { send(n: number): void }) { res.send(1); }`,
      ].join("\n"),
    });

    it("finds a non-null call, an optional call, a call on getChannel(...)?. and a channel under any name; the channels themselves are not outlets of the agent", () => {
      const found = new SourceIndex(root).channelOutletModules();
      expect([...found]).toEqual([["agent/new-outlet.ts", 4]]);
      expect([...found.keys()].filter((module) => !OUTLET_MODULES[module])).toEqual(["agent/new-outlet.ts"]);
    });
  });
});

describe("the measure", () => {
  it("counts the cells no test checks (declared-only), to drive down", () => {
    const declared = declaredOnlyCount();
    const checked = MATRIX.reduce((n, row) => n + Object.values(row.cells).filter(isChecked).length, 0);
    // Lower the ceiling as checks land; raise it only with the reason in docs/audience-matrix.md "Declared-only cells".
    expect(declared.total).toBeLessThanOrEqual(DECLARED_ONLY_CEILING);
    expect(checked).toBeGreaterThan(0);
  });
});

const DECLARED_ONLY_CEILING = 254;
