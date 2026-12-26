import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { MEMORY_TOOL_NAMES, SPACE_MEMORY_TOOL_NAMES } from "../src/mcp/memory-tools.js";
import { TOMO_TOOL_NAMES } from "../src/permissions/policy-config.js";
import { AUDIENCES, AUDIENCE_IDS, MATRIX, declaredOnlyCount, isChecked, kindsWithoutColumn, rowlessNames, undecidedCells, type MatrixRow } from "./helpers/audience-matrix.js";
import { CHANNEL_OUTBOUND, channelMethods, channelOutletModules, definedToolNames, stringUnion } from "./helpers/audience-registry.js";

// The audience matrix's meta tests: a tool, a harness event type, a session
// kind, a channel method or a module that sends through a channel, added
// without its row (or a row with an undecided cell), fails here. Each check is
// also run on a fixture that breaks it, so it is seen to fail.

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
  const kinds = stringUnion("sessions/keys.ts", "SessionKind");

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
  const types = stringUnion("tomo-event.ts", "TomoEventType");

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
    const { names, unresolved } = definedToolNames();
    expect(unresolved.filter((site) => !RUNTIME_NAMED_TOOLS[site])).toEqual([]);
    const all = [...names, ...Object.values(RUNTIME_NAMED_TOOLS).flat(), ...TOMO_TOOL_NAMES];
    expect(all.length).toBeGreaterThan(40);
    expect(rowlessNames("tool", all)).toEqual([]);
    expect([...ids("tool")].filter((name) => !all.includes(name))).toEqual([]);
  });

  describe("on a fixture source tree", () => {
    const root = mkdtempSync(join(tmpdir(), "tomo-audience-meta-"));
    afterAll(() => rmSync(root, { recursive: true, force: true }));
    mkdirSync(join(root, "mcp"), { recursive: true });
    writeFileSync(join(root, "mcp", "fake-tools.ts"), [
      `const FAKE_TOOL = "fake_constant_tool";`,
      `export const tools = [defineTool("fake_literal_tool", "d", {}, h), defineTool(FAKE_TOOL, "d", {}, h), defineTool(name, "d", {}, h)];`,
    ].join("\n"));

    it("a new tool, literal or constant, is found and has no row; a name built at run time is reported", () => {
      const { names, unresolved } = definedToolNames(root);
      expect(names).toEqual(["fake_constant_tool", "fake_literal_tool"]);
      expect(rowlessNames("tool", names)).toEqual(["fake_constant_tool", "fake_literal_tool"]);
      expect(unresolved).toEqual(["mcp/fake-tools.ts:2"]);
    });
  });
});

describe("every outlet has a row", () => {
  it("each Channel method is an outlet the scan watches, or named here as not one", () => {
    const methods = channelMethods();
    expect(methods.length).toBeGreaterThan(15);
    const outbound: readonly string[] = CHANNEL_OUTBOUND;
    expect(methods.filter((m) => !outbound.includes(m) && !CHANNEL_NOT_OUTBOUND[m])).toEqual([]);
    expect(outbound.filter((m) => !methods.includes(m))).toEqual([]);
  });

  it("each module that sends through a channel is covered by an outlet row, and each listed module still sends", () => {
    const found = channelOutletModules();
    expect(found.size).toBeGreaterThan(10);
    expect([...found.keys()].filter((module) => !OUTLET_MODULES[module])).toEqual([]);
    expect(Object.keys(OUTLET_MODULES).filter((module) => !found.has(module))).toEqual([]);
    const outlets = ids("outlet");
    expect(Object.values(OUTLET_MODULES).filter((id) => !outlets.has(id.slice("outlet:".length)))).toEqual([]);
  });

  describe("on a fixture source tree", () => {
    const root = mkdtempSync(join(tmpdir(), "tomo-audience-outlets-"));
    afterAll(() => rmSync(root, { recursive: true, force: true }));
    mkdirSync(join(root, "agent"), { recursive: true });
    mkdirSync(join(root, "channels"), { recursive: true });
    writeFileSync(join(root, "agent", "new-outlet.ts"), "await target.channel.send({ chatId, text });\nawait chat.reactToMessage(chatId, id, r);\n");
    writeFileSync(join(root, "channels", "telegram.ts"), "await this.channel.send({ chatId, text });\n");

    it("a new module sending through a channel is found (the channels themselves are not outlets of the agent)", () => {
      const found = channelOutletModules(root);
      expect([...found]).toEqual([["agent/new-outlet.ts", 2]]);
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
