import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { MEMORY_TOOL_NAMES, SPACE_MEMORY_TOOL_NAMES } from "../src/mcp/memory-tools.js";
import { TOMO_TOOL_NAMES } from "../src/permissions/policy-config.js";
import { SEARCH_TOOLS } from "../src/agent/private-memory-access.js";
import { ATTACHMENT_PATHS, AUDIENCES, AUDIENCE_IDS, FILE_READ_OPERATIONS, MATRIX, PRIVATE_SOURCES, type PrivateSource, declaredOnlyCount, isChecked, kindsWithoutColumn, rowlessNames, undecidedCells, type MatrixRow } from "./helpers/audience-matrix.js";
import { CHANNEL_OUTBOUND, SourceIndex, definedTools } from "./helpers/audience-registry.js";

// The audience matrix's meta tests: a tool, a harness event type, a session
// kind, a channel method or a module that sends through a channel, added
// without its row (or a row with an undecided cell), fails here. Each check is
// also run on a fixture that breaks it, so it is seen to fail.

/** One type-checked program over src/, shared by every scan here. */
const index = new SourceIndex();
const SESSION_KINDS = await index.stringUnion("sessions/keys.ts", "SessionKind");
const EVENT_TYPES = await index.stringUnion("tomo-event.ts", "TomoEventType");
const DEFINED_TOOLS = await definedTools(index);

// A fixture tree is compiled inside its test, with the node types: seconds on a busy runner, where the default limit is five.
const COMPILES = { timeout: 60_000 };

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
  "agent/proactive-send.ts": "outlet:send_message direct to an unknown group",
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
  const kinds = SESSION_KINDS;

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
  const types = EVENT_TYPES;

  it("each TomoEventType has an event row, and each event row a type", () => {
    expect(types.length).toBeGreaterThan(40);
    expect(rowlessNames("event", types)).toEqual([]);
    // `<type>/<producer>`: one producer's note of a type, checked on its own.
    expect([...ids("event")].filter((id) => !types.includes(id.split("/")[0]!))).toEqual([]);
  });

  it("fails for a type added without a row", () => {
    expect(rowlessNames("event", [...types, "party-line"])).toEqual(["party-line"]);
  });

  it("each call that marks a note for the owner (markOwnerAudience, markOwnerPrivate) is a producer with its own event row", async () => {
    expect(unmappedMarks(await index.callsTo("markOwnerAudience", "markOwnerPrivate"))).toEqual([]);
    const rows = new Set(MATRIX.map((row) => row.id));
    expect(Object.values(OWNER_MARK_SITES).flatMap((site) => site.rows).filter((id) => !rows.has(id))).toEqual([]);
  });

  it("fails for a new place that marks a note, in a new module or a known one", async () => {
    const sites = await index.callsTo("markOwnerAudience", "markOwnerPrivate");
    expect(unmappedMarks([...sites, { at: "agent/new-notes.ts:3", file: "agent/new-notes.ts" }])).toEqual(["agent/new-notes.ts: 1 marking calls, 0 mapped"]);
    expect(unmappedMarks([...sites, { at: "agent.ts:999", file: "agent.ts" }])).toEqual([`agent.ts: ${OWNER_MARK_SITES["agent.ts"]!.sites + 1} marking calls, ${OWNER_MARK_SITES["agent.ts"]!.sites} mapped`]);
  });
});

/**
 * Every module that puts an owner mark on a note, how many calls it makes,
 * and the event rows for its notes (checked through the producer where the
 * row's cells are checked, declared with the reason where not).
 */
const OWNER_MARK_SITES: Record<string, { sites: number; rows: string[] }> = {
  "agent.ts": { sites: 3, rows: ["event:skipped-message", "event:web", "event:memory-check"] },
  "agent/interrupted-agent-notices.ts": { sites: 1, rows: ["event:interrupted-agents"] },
  "agent/force-compactor.ts": { sites: 1, rows: ["event:force-compacted/memory-pass"] },
  // The same note, for a day the model rolled up before its pass.
  "memory/missed-pass.ts": { sites: 1, rows: ["event:force-compacted/memory-pass"] },
  "agent/inbound-replay.ts": { sites: 2, rows: ["event:inbox", "event:inbox/interrupted"] },
  "agent/deferred-group-turns.ts": { sites: 1, rows: ["event:summon-busy"] },
  "agent/agent-parts.ts": { sites: 1, rows: ["event:errors/delivery"] },
  "agent/subsessions/wiring.ts": { sites: 2, rows: ["event:subsession-report", "event:subsession-unanswered", "event:subsession-message", "event:subsession-activity", "event:subsession-handback"] },
  "owner-actions/note.ts": { sites: 1, rows: ["event:owner-actions"] },
  "agent/project-wiring.ts": { sites: 1, rows: ["event:project-note"] },
};

function unmappedMarks(sites: Array<{ file: string }>): string[] {
  const counts = new Map<string, number>();
  for (const site of sites) if (site.file !== "tomo-event.ts") counts.set(site.file, (counts.get(site.file) ?? 0) + 1);
  return [
    ...[...counts].filter(([file, n]) => OWNER_MARK_SITES[file]?.sites !== n).map(([file, n]) => `${file}: ${n} marking calls, ${OWNER_MARK_SITES[file]?.sites ?? 0} mapped`),
    ...Object.keys(OWNER_MARK_SITES).filter((file) => !counts.has(file)).map((file) => `${file}: mapped, but marks nothing now`),
  ];
}

describe("every tool has a row", () => {
  it("each tool a defineTool call makes (and every name the group policy knows) has a tool row, and each tool row a tool", () => {
    const { byFile, unresolved } = DEFINED_TOOLS;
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

    it("finds a new tool in every string form, and reports a name with no literal type", COMPILES, async () => {
      const { byFile, unresolved } = await definedTools(new SourceIndex(root));
      const names = byFile.get("mcp/fake-tools.ts");
      expect(names).toEqual(["fake_constant_tool", "fake_literal_tool", "fake_quoted_tool", "fake_single_tool", "fake_template_tool"]);
      expect(rowlessNames("tool", names!)).toEqual(names);
      expect(unresolved).toEqual(["mcp/fake-tools.ts:6", "mcp/fake-tools.ts:6"]);
    });
  });
});

/** Tool modules that reach no private source, and why. */
const NO_PRIVATE_SOURCE: Record<string, string> = {
  "mcp/message-tools.ts": "outlets: rows in the outlet section (send, react, edit, unsend, rename, list_sessions); post_message writes the calling project's own feed",
  "mcp/credential-tools.ts": "asks the owner for a secret and hands it to the broker; the tool row checks who may ask",
  "mcp/permission-tools.ts": "asks the owner for a permission; returns the owner's answer",
  "mcp/takeover-tools.ts": "hands the owner's browser to the owner; the tool row checks who may ask",
  "mcp/project-task-tools.ts": "project-local transcript and task records only. Cross-project and worker scopes are checked in project-tasks.test.ts",
  "mcp/project-tools.ts": "the owner's projects (titles, task counts, one's conversation as data), for the owner's own turn on their DM; the tool rows check who may call",
  "mcp/settings-tools.ts": "the owner's everyday settings, none of them a secret; the tool row checks who may read them",
  "mcp/question-tools.ts": "puts a question to the owner in their own chat and returns whether it went out; the tool row checks who may ask",
  "mcp/home-tools.ts": "the 3D room's state, shared with the owner's web UI; the tool row checks who may read it",
  "mcp/pet-tools.ts": "the pet's state, shown in every chat",
};

/** The operations a private source must account for, enumerated from the code. */
function operationsOf(source: PrivateSource, byFile: Map<string, string[]>): string[] {
  const runtime = (file: string) => Object.entries(RUNTIME_NAMED_TOOLS).filter(([site]) => site.split(":")[0] === file).flatMap(([, names]) => names);
  return [...new Set([
    ...(source.modules ?? []).flatMap((file) => [...(byFile.get(file) ?? []), ...runtime(file)]),
    ...(source.files ? ["Read", ...SEARCH_TOOLS, "Bash"] : []),
    ...(source.attachments ? ATTACHMENT_PATHS : []),
  ])].sort();
}

/** Operations a source can be reached by with no entry, and entries for no operation. */
function unaccounted(sources: Record<string, PrivateSource>, byFile: Map<string, string[]>): string[] {
  return Object.entries(sources).flatMap(([name, source]) => {
    const expected = operationsOf(source, byFile);
    const listed = Object.keys(source.operations);
    return [
      ...expected.filter((op) => !listed.includes(op)).map((op) => `${name}: ${op} has no entry`),
      ...listed.filter((op) => !expected.includes(op)).map((op) => `${name}: ${op} is no operation of it`),
    ];
  });
}

describe("every way to reach a private source is checked", () => {
  const { byFile } = DEFINED_TOOLS;

  it("each source names an entry for every tool its modules define, every CLI reading tool and both attachment paths", () => {
    expect([...FILE_READ_OPERATIONS].sort()).toEqual(["Read", ...SEARCH_TOOLS, "Bash"].sort());
    expect(unaccounted(PRIVATE_SOURCES, byFile)).toEqual([]);
  });

  it("each module that defines a tool is a private source's, or named here as reaching none", () => {
    const claimed = new Set(Object.values(PRIVATE_SOURCES).flatMap((s) => s.modules ?? []));
    expect([...byFile.keys(), ...Object.keys(RUNTIME_NAMED_TOOLS).map((site) => site.split(":")[0]!)]
      .filter((file) => !claimed.has(file) && !NO_PRIVATE_SOURCE[file])).toEqual([]);
    expect(Object.keys(NO_PRIVATE_SOURCE).filter((file) => claimed.has(file) || !byFile.has(file))).toEqual([]);
  });

  it("each entry's rows exist and have checked cells; each `via` names a row that exists", () => {
    const rows = new Map(MATRIX.map((row) => [row.id, row]));
    const broken = Object.entries(PRIVATE_SOURCES).flatMap(([name, source]) => Object.entries(source.operations).flatMap(([op, entry]) => {
      if ("row" in entry) return entry.row.filter((id) => !rows.get(id) || !Object.values(rows.get(id)!.cells).some(isChecked)).map((id) => `${name} ${op}: ${id}`);
      if ("via" in entry) return rows.has(entry.via) ? [] : [`${name} ${op}: ${entry.via}`];
      return [];
    }));
    expect(broken).toEqual([]);
  });

  it("fails for a tool added to a source's module without an entry, and for a source whose module is new", () => {
    const fixture = new Map(byFile);
    fixture.set("mcp/memory-tools.ts", [...(fixture.get("mcp/memory-tools.ts") ?? []), "memory_export"]);
    expect(unaccounted(PRIVATE_SOURCES, fixture)).toEqual(["memory/private/: memory_export has no entry"]);
    const withSource = { ...PRIVATE_SOURCES, "a new source": { modules: ["mcp/new-tools.ts"], operations: {} } };
    expect(unaccounted(withSource, new Map([...byFile, ["mcp/new-tools.ts", ["new_read"]]]))).toEqual(["a new source: new_read has no entry"]);
  });
});

describe("every outlet has a row", () => {
  it("each Channel method is an outlet the scan watches, or named here as not one", async () => {
    const methods = await index.channelMethods();
    expect(methods.length).toBeGreaterThan(15);
    const outbound: readonly string[] = CHANNEL_OUTBOUND;
    expect(methods.filter((m) => !outbound.includes(m) && !CHANNEL_NOT_OUTBOUND[m])).toEqual([]);
    expect(outbound.filter((m) => !methods.includes(m))).toEqual([]);
  });

  it("each module that sends through a channel is covered by an outlet row, and each listed module still sends", async () => {
    const found = await index.channelOutletModules();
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

    it("finds a non-null call, an optional call, a call on getChannel(...)?. and a channel under any name; the channels themselves are not outlets of the agent", COMPILES, async () => {
      const found = await new SourceIndex(root).channelOutletModules();
      expect([...found]).toEqual([["agent/new-outlet.ts", 4]]);
      expect([...found.keys()].filter((module) => !OUTLET_MODULES[module])).toEqual(["agent/new-outlet.ts"]);
    });
  });
});

describe("the measure", () => {
  it("counts the cells no test checks (declared-only), to drive down", () => {
    const declared = declaredOnlyCount();
    const checked = MATRIX.reduce((n, row) => n + Object.values(row.cells).filter(isChecked).length, 0);
    // Exact, so a check that lands forces the count down here and in docs/audience-matrix.md; raise it only with the reason there.
    expect(declared.total).toBe(DECLARED_ONLY_COUNT);
    expect(checked).toBeGreaterThan(0);
  });
});

const DECLARED_ONLY_COUNT = 273;
