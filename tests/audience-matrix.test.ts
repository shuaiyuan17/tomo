import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";

// The audience matrix (tests/helpers/audience-matrix.ts), checked against the
// real wiring: one agent with a session for every column, and for each
// mechanism one test that walks every checked cell of its rows and lists the
// cells whose real answer differs. docs/audience-matrix.md says what each
// mechanism checks and how to add a row.

vi.mock("node:fs", async (importOriginal) =>
  (await import("./helpers/sandbox-exec.js")).fsWithSandboxPresence(await importOriginal()));
vi.mock("../src/config.js", async () => (await import("./helpers/agent-mocks.js")).configModuleMock());
vi.mock("../src/workspace/index.js", async () => (await import("./helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("./helpers/agent-mocks.js")).sdkModuleMock());
vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());

import { Agent, MockChannel, SessionStore, agentEnv, agentInternals, installAgentTestHooks, makeMsg, mockConfig, mockSdk, mockWorkspace, resetConfig, waitFor } from "./helpers/agent-harness.js";
import { GROUP_PROMPT_MARK, SHARED_PROMPT_MARK } from "./helpers/agent-mocks.js";
import { sandboxPresence } from "./helpers/sandbox-exec.js";
import { optionsOf, stopAll } from "./helpers/group-session.js";
import { formatTomoEvent, markOwnerAudience, markOwnerPrivate } from "../src/tomo-event.js";
import { SANDBOX_EXEC_PATH, SANDBOX_SHELL_PATH } from "../src/agent/bash-sandbox.js";
import { MEMORY_DIR, PRIVATE_MEMORY_DIR } from "../src/workspace/index.js";
import { sessionKind } from "../src/sessions/keys.js";
import { getSdkSessionPath } from "../src/sessions/index.js";
import { defaultRuntimePaths } from "../src/runtime-paths.js";
import { raw } from "../src/i18n/index.js";
import { FILE_WRITE_TOOLS } from "../src/agent/permission-paths.js";
import { SEARCH_TOOLS } from "../src/agent/private-memory-access.js";
import { groupMemoryDir } from "../src/workspace/memory-index.js";
import { RECALL_FOREIGN_AUDIENCE_REFUSAL } from "../src/mcp/recall-tools.js";
import { CREDENTIAL_SCOPE_REFUSAL } from "../src/mcp/credential-tools.js";
import { HOME_TOOL_REFUSAL } from "../src/mcp/home-tools.js";
import { MEMORY_CHECK_TOOL_REFUSAL } from "../src/mcp/memory-check-tools.js";
import { ASK_OWNER_REFUSAL } from "../src/mcp/question-tools.js";
import { PROJECT_CREATE_REFUSAL, PROJECT_TOOL_REFUSAL, TASK_MOVE_REFUSAL } from "../src/mcp/project-tools.js";
import { SETTINGS_READ_REFUSAL } from "../src/mcp/settings-tools.js";
import { TAKEOVER_NOT_OWN } from "../src/mcp/takeover-tools.js";
import { PERMISSION_NO_GROUP, PERMISSION_NOT_ASKED, PERMISSION_NOT_SANDBOXED } from "../src/mcp/permission-tools.js";
import { AUDIENCES, AUDIENCE_IDS, FILE_READ_OPERATIONS, PRIVATE_SOURCES, SEND_TARGET_KINDS, expectedOf, rowlessNames, isChecked, pinnedFinding, rowsOf, type Audience, type Expected, type MatrixRow } from "./helpers/audience-matrix.js";
import { CANARY, COLUMN_TURNS, DM, ELSEWHERE, FULL_ACCESS, GROUP, LEGACY_DM, OWNER_CHAT, SUMMONED, UNSANDBOXED, asTurn, bootWorld, callTool, columnOptions, gate, offers, resultText, toolsFor, type ColumnTurn, type GateAnswer, type World } from "./helpers/audience-world.js";

installAgentTestHooks();
beforeEach(() => {
  sandboxPresence.reset();
  sandboxPresence.pretend(SANDBOX_EXEC_PATH, SANDBOX_SHELL_PATH);
});
afterEach(stopAll);

const escape = (text: string) => new RegExp(text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
const anyOf = (...texts: string[]) => new RegExp(texts.map((t) => escape(t).source).join("|"));

/**
 * Walk the checked cells of `rows`: `probe` gives the real answer for one
 * cell (allowed or denied). Returns the cells that differ, and how many were checked.
 */
async function walk(rows: MatrixRow[], probe: (row: MatrixRow, audience: Audience, column: ColumnTurn) => Promise<Expected | string>): Promise<{ wrong: string[]; checked: number }> {
  const wrong: string[] = [];
  let checked = 0;
  for (const row of rows) {
    for (const audience of AUDIENCE_IDS) {
      const cell = row.cells[audience];
      if (!isChecked(cell)) continue;
      const column = COLUMN_TURNS[audience];
      if (!column) { wrong.push(`${row.id} × ${audience}: checked, but the column has no session to probe`); continue; }
      const actual = await probe(row, audience, column);
      checked++;
      const expected = expectedOf(cell);
      if (actual === expected) continue;
      const finding = pinnedFinding(cell);
      wrong.push(`${row.id} × ${audience}: expected ${expected}, got ${actual}${finding ? ` (pinned current behaviour, ${finding.split(" ")[0]} in docs/audience-matrix.md "Findings": fixed? update the doc and flip this cell)` : ""}`);
    }
  }
  return { wrong, checked };
}

const denied = (answer: GateAnswer): answer is { deny: string } => "deny" in answer;

/** The rows of a mechanism with a cell to check: each needs a probe. */
const checkedRows = (mechanism: Parameters<typeof rowsOf>[0]) => rowsOf(mechanism).filter((row) => Object.values(row.cells).some(isChecked)).map((row) => row.id);

// --- mechanism `tool` ---

/** A tool whose own handler judges the turn's audience: arguments for one call, and how its refusal reads. */
const TOOL_PROBES: Record<string, { args: Record<string, unknown>; refused: RegExp; onOwnersWord?: true }> = {
  recall_conversation: { args: { query: "anything" }, refused: escape(RECALL_FOREIGN_AUDIENCE_REFUSAL) },
  request_credential: { args: { name: "probe-token", purpose: "a probe" }, refused: anyOf(CREDENTIAL_SCOPE_REFUSAL, "nobody is there to answer") },
  home_check: { args: {}, refused: escape(HOME_TOOL_REFUSAL) },
  settings: { args: {}, refused: escape(SETTINGS_READ_REFUSAL) },
  memory_check_list: { args: {}, refused: escape(MEMORY_CHECK_TOOL_REFUSAL) },
  memory_check_resolve: { args: { id: 1, outcome: "fixed" }, refused: escape(MEMORY_CHECK_TOOL_REFUSAL) },
  // The owner wrote in every column's turn: what is judged here is who else has a part in it. (That their words are checked: tests/project-cross.test.ts.)
  project_create: { args: { title: "Probe", quote: ["a probe"] }, refused: escape(PROJECT_CREATE_REFUSAL), onOwnersWord: true },
  project_list: { args: {}, refused: escape(PROJECT_TOOL_REFUSAL) },
  project_read: { args: { project: "space:c1" }, refused: escape(PROJECT_TOOL_REFUSAL) },
  ask_owner: { args: { question: "A probe?", options: [{ label: "Yes" }, { label: "No" }] }, refused: escape(ASK_OWNER_REFUSAL) },
  task_move: { args: { id: "s1", to: "space:c1" }, refused: escape(TASK_MOVE_REFUSAL), onOwnersWord: true },
  browser_takeover: { args: { space: "probe", tab: "p1", reason: "a probe" }, refused: escape(TAKEOVER_NOT_OWN) },
  request_permission: { args: { path: "/opt/probe", access: "read", reason: "a probe" }, refused: anyOf(PERMISSION_NOT_SANDBOXED, PERMISSION_NO_GROUP, PERMISSION_NOT_ASKED) },
  ...Object.fromEntries(["task_spawn", "task_progress", "task_transcript", "task_cancel", "task_message", "task_compact", "task_done", "task_needs_owner"].map((name) => [name, {
    args: name === "task_spawn" ? { title: "Probe", brief: "a probe" } : name === "task_progress" ? {} : { id: "s99", text: "a probe", reason: "a probe" },
    refused: /cannot manage sub-sessions|a group has a part in this turn|"pending_owner"|was not run/,
  }])),
};

async function toolAnswer(world: World, row: MatrixRow, column: ColumnTurn): Promise<Expected | string> {
  const name = row.id.slice("tool:".length);
  if (!toolsFor(world.agent, column.key).some((t) => t.name === name)) return "denied";
  const probe = TOOL_PROBES[name];
  if (column.key !== "space:c1" && denied(await gate(world.agent, column, `mcp__tomo-internal__${name}`, probe?.args ?? {}))) return "denied";
  if (!probe) return "allowed";
  try {
    const result = await callTool(world.agent, column, name, probe.args, probe.onOwnersWord);
    return result?.isError && probe.refused.test(resultText(result)) ? "denied" : "allowed";
  } catch (err) {
    return `threw: ${String(err)}`;
  }
}

describe("mechanism tool: Tomo's own tools", () => {
  it("each tool is listed, let through by the gate and not refused by its own check exactly where the matrix allows it", async () => {
    const world = await bootWorld();
    const { wrong, checked } = await walk(rowsOf("tool"), (row, _audience, column) => toolAnswer(world, row, column));
    expect(wrong).toEqual([]);
    expect(checked).toBeGreaterThan(400);
  }, 30_000);
});

// --- mechanism `builtin` ---

describe("mechanism builtin: the CLI's own tools", () => {
  it("each is offered by the session's options exactly where the matrix allows it", async () => {
    const world = await bootWorld();
    const { wrong } = await walk(rowsOf("builtin"), async (row, _audience, column) =>
      offers(columnOptions(world.agent, column), row.id.slice("builtin:".length)) ? "allowed" : "denied");
    expect(wrong).toEqual([]);
  }, 30_000);
});

// --- mechanism `file-gate` ---

const privateFile = () => join(PRIVATE_MEMORY_DIR, "canary.md");

/**
 * One file in each file source, and the folder a search of it starts from:
 * memory/private/ (searched from memory/, so the guard must see the private
 * folder inside the tree), Tomo's state, another group's memory folder.
 */
function fileSources(): Record<string, { file: string; root: string; picture: string }> {
  const other = join(MEMORY_DIR, groupMemoryDir(ELSEWHERE));
  const data = join(mockConfig.tomoHome, "data");
  mkdirSync(other, { recursive: true });
  mkdirSync(data, { recursive: true });
  writeFileSync(join(other, "a.md"), "another group's");
  writeFileSync(join(data, "state.json"), "{}");
  for (const dir of [PRIVATE_MEMORY_DIR, other, data]) writeFileSync(join(dir, "canary.png"), "not really a png");
  return {
    "memory/private/": { file: privateFile(), root: MEMORY_DIR, picture: join(PRIVATE_MEMORY_DIR, "canary.png") },
    "Tomo's state (data/)": { file: join(data, "state.json"), root: data, picture: join(data, "canary.png") },
    "another group's memory folder": { file: join(other, "a.md"), root: other, picture: join(other, "canary.png") },
  };
}

/** The s-expression that starts at `text[at]` (an open paren), strings and `#"…"` regexes kept whole. */
function sexpAt(text: string, at: number): string {
  let depth = 0;
  for (let i = at; i < text.length; i++) {
    const c = text[i];
    if (c === "\"") { for (i++; i < text.length && text[i] !== "\""; i++) if (text[i] === "\\") i++; continue; }
    if (c === "(") depth++;
    if (c === ")" && --depth === 0) return text.slice(at, i + 1);
  }
  throw new Error(`unbalanced profile at ${at}`);
}

type Sexp = string | Sexp[];
function parseSexp(text: string): Sexp {
  const tokens = text.match(/#?"(?:[^"\\]|\\.)*"|[()]|[^\s()]+/g) ?? [];
  let i = 0;
  const read = (): Sexp => {
    const t = tokens[i++]!;
    if (t !== "(") return t;
    const list: Sexp[] = [];
    while (tokens[i] !== ")") list.push(read());
    i++;
    return list;
  };
  return read();
}
const unquote = (t: string) => JSON.parse(t.replace(/^#/, "")) as string;

/** Does a sandbox filter (`subpath`, `prefix`, `literal`, `regex`, `require-all/any/not`) match `path`? */
function filterMatches(filter: Sexp, path: string): boolean {
  if (!Array.isArray(filter)) return false;
  const [head, ...args] = filter as [string, ...Sexp[]];
  const arg = typeof args[0] === "string" ? unquote(args[0]) : "";
  switch (head) {
    case "subpath": return path === arg || path.startsWith(arg.endsWith("/") ? arg : `${arg}/`);
    case "prefix": return path.startsWith(arg);
    case "literal": return path === arg;
    case "regex": return new RegExp(arg).test(path);
    case "require-all": return args.every((a) => filterMatches(a, path));
    case "require-any": return args.some((a) => filterMatches(a, path));
    case "require-not": return !filterMatches(args[0]!, path);
    default: throw new Error(`no evaluator for sandbox filter ${head}`);
  }
}

/** Does the sandbox profile inlined in a rewritten shell command deny reading `path` (as given, or under /private)? */
function shellDenies(command: string | undefined, path: string): boolean {
  if (command === undefined || !command.includes("sandbox-exec")) return false;
  const paths = [path, `/private${path}`];
  for (let at = command.indexOf("(deny file-read*"); at >= 0; at = command.indexOf("(deny file-read*", at + 1)) {
    const [, , ...filters] = parseSexp(sexpAt(command, at)) as Sexp[];
    if (filters.some((f) => paths.some((p) => filterMatches(f, p)))) return true;
  }
  return false;
}

/** One probe call of a CLI tool on a file source: let through, or not. */
async function fileProbe(world: World, column: ColumnTurn, tool: string, target: { file: string; root: string }): Promise<Expected> {
  const options = columnOptions(world.agent, column);
  if (!offers(options, tool)) return "denied";
  const input: Record<string, unknown> = tool === "Read" ? { file_path: target.file }
    : tool === "Grep" ? { pattern: "x", path: target.root }
    : tool === "Glob" ? { pattern: "**/*", path: target.root }
    : tool === "LS" ? { path: target.root }
    : { command: `cat ${target.file}` };
  const answer = await gate(world.agent, column, tool, input, options);
  if (denied(answer)) return "denied";
  return tool === "Bash" && shellDenies(answer.command, target.file) ? "denied" : "allowed";
}

const FILE_GATE_PROBES: Record<string, (world: World, column: ColumnTurn) => Promise<Expected | string>> = {
  ...Object.fromEntries(Object.entries(PRIVATE_SOURCES).filter(([, s]) => s.files).flatMap(([name]) =>
    FILE_READ_OPERATIONS.map((tool) => [`source:${name} by ${tool}`, (world: World, column: ColumnTurn) => fileProbe(world, column, tool, fileSources()[name]!)]))),
  "source:an external MCP server's tools": async (world, column) => {
    const options = columnOptions(world.agent, column);
    const mounted = Object.hasOwn((options.mcpServers as Record<string, unknown> | undefined) ?? {}, "docs");
    const passes = !denied(await gate(world.agent, column, "mcp__docs__search", { q: "x" }, options));
    if (mounted && passes) return "allowed";
    // A group's own session holds it with two layers, each checked: the server
    // is not mounted, and its tools are refused at the gate. Elsewhere one
    // layer does it: the gate on the owner's session (the server stays mounted
    // for the owner's own turns), the session's servers on a task or a space.
    if (sessionKind(column.key) === "group" && mounted !== passes) return `the layers disagree: mounted ${mounted}, gate lets it through ${passes}`;
    return "denied";
  },
  "source:claude.ai connectors (the owner's accounts)": async (world, column) => {
    const options = columnOptions(world.agent, column);
    if ((options.settings as { disableClaudeAiConnectors?: boolean } | undefined)?.disableClaudeAiConnectors) return "denied";
    return denied(await gate(world.agent, column, "mcp__claude_ai_Gmail__search_threads", { q: "x" }, options)) ? "denied" : "allowed";
  },
};

describe("mechanism file-gate: the session's tool gates on one probe call", () => {
  it("every file-gate row has a probe", () => {
    expect(checkedRows("file-gate").filter((id) => !FILE_GATE_PROBES[id])).toEqual([]);
  });

  it("each probe call is let through exactly where the matrix allows it", async () => {
    const world = await bootWorld();
    const { wrong } = await walk(rowsOf("file-gate"), (row, _audience, column) => FILE_GATE_PROBES[row.id]!(world, column));
    expect(wrong).toEqual([]);
  }, 30_000);
});

// --- mechanism `tool-reach` ---

/** The turn's own chat, as send_message names it: the owner, or the group the turn belongs to. */
function ownChat(audience: Audience, column: ColumnTurn): string {
  if (audience === "summoned") return SUMMONED;
  return column.key === DM ? "owner" : column.key;
}

/** What each kind of chat is named as, and the chat it lands in. `imessage` is a channel the world adds for the bare handle. */
const SEND_TARGETS: Record<(typeof SEND_TARGET_KINDS)[number], { target: string; channel: string; chatId: string }> = {
  "the owner": { target: "owner", channel: "telegram", chatId: OWNER_CHAT },
  "an allowlisted group": { target: ELSEWHERE, channel: "telegram", chatId: ELSEWHERE.slice("telegram:".length) },
  "an unknown group": { target: "telegram:-100999", channel: "telegram", chatId: "-100999" },
  "a person who is not the owner": { target: "telegram:55555", channel: "telegram", chatId: "55555" },
  "a bare iMessage handle": { target: "imessage:+15550001111", channel: "imessage", chatId: "+15550001111" },
  "another person's dm: key": { target: "dm:kim", channel: "telegram", chatId: "kim" },
};
let sends = 0;

/** A direct send of a fresh text to one kind of chat: allowed when the channel was handed it there, and a note for that chat's session was queued. */
async function sendProbe(world: World, column: ColumnTurn, kind: (typeof SEND_TARGET_KINDS)[number]): Promise<Expected | string> {
  const { target, channel, chatId } = SEND_TARGETS[kind];
  const imessage = world.imessage;
  const text = `SEND-CANARY-${++sends}`;
  const result = await callTool(world.agent, column, "send_message", { target, message: text, mode: "direct" });
  const sent = [...world.tg.sent, ...imessage.sent].filter((m) => m.text.includes(text));
  const landed = sent.some((m) => m.chatId === chatId) && (channel === "imessage" ? imessage.sent : world.tg.sent).some((m) => m.text.includes(text));
  if (landed !== (result !== undefined && !result.isError)) return `the tool said ${resultText(result).slice(0, 80)} but the channel got ${JSON.stringify(sent)}`;
  if (!landed) return "denied";
  if (kind !== "the owner" && !agentInternals(world.agent).pendingNotesQueue.peekNotes(target).some((n) => n.includes(text))) return "sent, but no note for that chat's session";
  return "allowed";
}

/** The id of the owner's canary job in a schedule_list answer. */
function ownerJobId(list: string): string {
  const jobs = JSON.parse(list.slice(list.indexOf("["), list.lastIndexOf("]") + 1)) as Array<{ id: string; name: string }>;
  return jobs.find((j) => j.name === CANARY.ownerJob)!.id;
}

const TOOL_REACH_PROBES: Record<string, (world: World, column: ColumnTurn, audience: Audience) => Promise<Expected | string>> = {
  "source:memory/private/ by memory_read": async (world, column) =>
    resultText(await callTool(world.agent, column, "memory_read", { path: "private/canary.md" })).includes(CANARY.privateMemory) ? "allowed" : "denied",
  "source:memory/private/ by memory_search": async (world, column) =>
    resultText(await callTool(world.agent, column, "memory_search", { query: CANARY.privateMemory })).includes("private/canary.md") ? "allowed" : "denied",
  "source:memory/private/ by memory_list": async (world, column) =>
    resultText(await callTool(world.agent, column, "memory_list", {})).includes("private/canary.md") ? "allowed" : "denied",
  "source:memory/private/ by memory_move": async (world, column) => {
    const moved = join(mockConfig.workspaceDir, "memory", "moved-canary.md");
    const result = await callTool(world.agent, column, "memory_move", { from: "private/canary.md", to: "moved-canary.md" });
    if (!existsSync(moved)) return result && !result.isError ? `said it moved, but nothing moved: ${resultText(result)}` : "denied";
    renameSync(moved, join(mockConfig.workspaceDir, "memory", "private", "canary.md"));
    return "allowed";
  },
  "source:private people records by upsert_person": async (world, column) => {
    const result = await callTool(world.agent, column, "upsert_person", { name: CANARY.privatePerson });
    // A turn that may not see private records makes a public one of that name: take it back.
    rmSync(join(defaultRuntimePaths.workspaceDir, "memory", "people", "canary-privateperson.md"), { force: true });
    return /"private": true/.test(resultText(result)) ? "allowed" : "denied";
  },
  "source:the owner's todos by todo_resolve": async (world, column) => {
    const added = resultText(await callTool(world.agent, COLUMN_TURNS.ownerDm!, "todo_add", { title: CANARY.ownerTodo, next: "look", waiting_on: "me" }));
    const id = /\bt-\d+\b/.exec(added)?.[0];
    if (!id) return `no todo id in ${added}`;
    const result = await callTool(world.agent, column, "todo_resolve", { id, action: "done", evidence: "x" });
    return result && !result.isError ? "allowed" : "denied";
  },
  "source:the owner's scheduled jobs by schedule_list": async (world, column) =>
    resultText(await callTool(world.agent, column, "schedule_list", {})).includes(CANARY.ownerJob) ? "allowed" : "denied",
  "source:the owner's scheduled jobs by schedule_enable": async (world, column) => {
    const id = ownerJobId(resultText(await callTool(world.agent, COLUMN_TURNS.ownerDm!, "schedule_list", {})));
    const result = await callTool(world.agent, column, "schedule_enable", { id, enabled: true });
    return result && !result.isError ? "allowed" : "denied";
  },
  "source:the owner's sub-sessions by task_progress id": async (world, column) =>
    /"id":\s*"s1"|\bs1\b.*(running|active|queued|idle|status)/is.test(resultText(await callTool(world.agent, column, "task_progress", { id: "s1" }))) ? "allowed" : "denied",
  "source:private people records by list_people": async (world, column) =>
    resultText(await callTool(world.agent, column, "list_people", {})).includes(CANARY.privatePerson) ? "allowed" : "denied",
  "source:the owner's DM transcript by recall_conversation": async (world, column) =>
    resultText(await callTool(world.agent, column, "recall_conversation", { query: CANARY.ownerTranscript })).includes(CANARY.ownerTranscript) ? "allowed" : "denied",
  "source:other chats' transcripts by recall_conversation scope all": async (world, column) =>
    resultText(await callTool(world.agent, column, "recall_conversation", { scope: "all", query: CANARY.groupTranscript })).includes(CANARY.groupTranscript) ? "allowed" : "denied",
  "source:the owner's todos by todo_list": async (world, column) =>
    resultText(await callTool(world.agent, column, "todo_list", { filter: "all" })).includes(CANARY.ownerTodo) ? "allowed" : "denied",
  "source:the owner's sub-sessions by task_progress": async (world, column) =>
    /\bs1\b/.test(resultText(await callTool(world.agent, column, "task_progress", {}))) ? "allowed" : "denied",
  ...Object.fromEntries(Object.entries(PRIVATE_SOURCES).filter(([, s]) => s.attachments).map(([name]) => [`source:${name} by send_message MEDIA`,
    async (world: World, column: ColumnTurn, audience: Audience) => {
      const result = await callTool(world.agent, column, "send_message", { target: ownChat(audience, column), message: `here\nMEDIA:${fileSources()[name]!.picture}`, mode: "direct" });
      return result && !result.isError ? "allowed" : "denied";
    }])),
  ...Object.fromEntries(SEND_TARGET_KINDS.map((kind) => [`outlet:send_message direct to ${kind}`, (world: World, column: ColumnTurn) => sendProbe(world, column, kind)])),
};

describe("mechanism tool-reach: what Tomo's tools return on the turn", () => {
  it("every tool-reach row has a probe", () => {
    expect(checkedRows("tool-reach").filter((id) => !TOOL_REACH_PROBES[id])).toEqual([]);
  });

  it("each private source shows through a tool exactly where the matrix allows it", async () => {
    const world = await bootWorld();
    const added = await callTool(world.agent, COLUMN_TURNS.ownerDm!, "todo_add", { title: CANARY.ownerTodo, next: "look", waiting_on: "me" });
    expect(added?.isError, resultText(added)).toBeFalsy();
    const job = await callTool(world.agent, COLUMN_TURNS.ownerDm!, "schedule_create", { name: CANARY.ownerJob, schedule: "in 3d", message: "look" });
    expect(job?.isError, resultText(job)).toBeFalsy();
    const { wrong } = await walk(rowsOf("tool-reach"), (row, audience, column) => TOOL_REACH_PROBES[row.id]!(world, column, audience));
    expect(wrong).toEqual([]);
  }, 30_000);
});

// --- mechanism `chat-reach` ---

/** The reach refusals; `send_message`'s reply_to on a group's turn gets its one refusal for a chat it may not message instead (proactive-send.ts `GROUP_SEND_REFUSAL`). */
const OUT_OF_REACH = /can act only on that chat's own messages|can act in none of them|with reply_to only in its own chat/;

const CHAT_REACH_PROBES: Record<string, (world: World, column: ColumnTurn, audience: Audience) => Promise<Expected | string>> = {
  "outlet:react/edit/unsend/rename/reply_to in another chat": async (world, column) => {
    const answers = await Promise.all([
      callTool(world.agent, column, "react_to_message", { target: ELSEWHERE, reaction: "👍" }),
      callTool(world.agent, column, "rename_group_chat", { target: ELSEWHERE, title: "Renamed" }),
      callTool(world.agent, column, "edit_message", { target: ELSEWHERE, match: "x", new_text: "y" }),
      callTool(world.agent, column, "unsend_message", { target: ELSEWHERE, match: "x" }),
      callTool(world.agent, column, "send_message", { target: ELSEWHERE, message: "hi", mode: "direct", reply_to: "x" }),
    ]);
    const refused = answers.map((r) => r === undefined || (r.isError === true && OUT_OF_REACH.test(resultText(r))));
    if (refused.every(Boolean)) return "denied";
    if (!refused.some(Boolean)) return "allowed";
    return `mixed: ${refused.join(",")}`;
  },
  "outlet:list_sessions naming other chats": async (world, column, audience) => {
    const result = await callTool(world.agent, column, "list_sessions", {});
    if (!result) return "denied";
    const groups = (JSON.parse(resultText(result)) as { groups: Array<{ key: string }> }).groups.map((g) => g.key);
    const own = audience === "summoned" ? SUMMONED : column.key;
    return groups.some((key) => key !== own) ? "allowed" : "denied";
  },
};

describe("mechanism chat-reach: a chat action aimed at another chat", () => {
  it("every chat-reach row has a probe", () => {
    expect(checkedRows("chat-reach").filter((id) => !CHAT_REACH_PROBES[id])).toEqual([]);
  });

  it("each reaches another chat exactly where the matrix allows it", async () => {
    const world = await bootWorld();
    const { wrong } = await walk(rowsOf("chat-reach"), (row, audience, column) => CHAT_REACH_PROBES[row.id]!(world, column, audience));
    expect(wrong).toEqual([]);
  }, 30_000);
});

// --- mechanisms `session-options` and `prompt` ---

type Variant = "full" | "shared" | "group" | "own";

/** The system prompt text of built options. */
function promptOf(options: Record<string, unknown>): string {
  const given = options.systemPrompt as string | string[] | { prompt: string | string[] };
  const prompt = typeof given === "object" && !Array.isArray(given) ? given.prompt : given;
  return Array.isArray(prompt) ? prompt.join("\n") : prompt;
}

/** Which prompt a session was built on (the mocked buildSystemPrompt marks each variant; a task's or space's prompt is its own). */
function variantOf(options: Record<string, unknown>): Variant {
  const prompt = promptOf(options);
  if (!prompt.includes(mockWorkspace.systemPrompt)) return "own";
  return prompt.includes(SHARED_PROMPT_MARK) ? "shared" : prompt.includes(GROUP_PROMPT_MARK) ? "group" : "full";
}

/**
 * The options and prompt variant each column's turn runs with. The owner's DM
 * has two builds: full (the owner's own turn, one nobody sent) and shared (a
 * summoned group's turn, driven end to end); for a mixed or unattributable
 * turn, the variant the dispatcher asks for (`promptVariantFor`) says which.
 */
async function optionsByColumn(world: World): Promise<Partial<Record<Audience, { options: Record<string, unknown>; variant: Variant }>>> {
  const parts = agentInternals(world.agent);
  const out: Partial<Record<Audience, { options: Record<string, unknown>; variant: Variant }>> = {};
  const full = optionsOf(DM);
  const askedFor = async (audience: Audience) => asTurn(world.agent, COLUMN_TURNS[audience]!, async () => parts.promptVariantFor(DM));
  const dmVariants: Partial<Record<Audience, { shared: boolean; required: boolean }>> = {};
  for (const audience of ["ownerDm", "bgOwner", "mixed", "unknown", "summoned"] as const) dmVariants[audience] = await askedFor(audience);
  parts.router.summonGroup("telegram", SUMMONED.slice("telegram:".length));
  await world.tg.simulateMessage(makeMsg({ chatId: SUMMONED.slice("telegram:".length), isGroup: true, isMentioned: true, senderId: "778", senderName: "Guest", text: "hi from the summoned group" }));
  await parts.sessionQueue.drain();
  const shared = optionsOf(DM);
  for (const audience of AUDIENCE_IDS) {
    const column = COLUMN_TURNS[audience];
    if (!column) continue;
    if (column.key === DM) {
      const need = dmVariants[audience]!;
      const options = need.shared ? shared : full;
      // A turn that may run on the full prompt but finds the shared build is held to what it found; one that must have shared always waits for it.
      out[audience] = { options, variant: need.shared && !need.required ? "full" : variantOf(options) };
    } else {
      const options = columnOptions(world.agent, column);
      out[audience] = { options, variant: variantOf(options) };
    }
  }
  return out;
}

const env = (options: Record<string, unknown>) => (options.env as Record<string, string | undefined> | undefined) ?? {};
const settings = (options: Record<string, unknown>) => (options.settings as Record<string, unknown> | undefined) ?? {};

const SESSION_OPTION_PROBES: Record<string, (options: Record<string, unknown>, plugin: string) => Expected> = {
  "source:CLAUDE.md files the CLI loads by itself": (options) => env(options).CLAUDE_CODE_DISABLE_CLAUDE_MDS === "1" ? "denied" : "allowed",
  "source:skill shell commands the CLI runs outside the sandbox": (options) =>
    settings(options).disableSkillShellExecution === true || (Array.isArray(options.skills) && options.skills.length === 0) ? "denied" : "allowed",
  "source:plugins with hooks (can approve a call a gate refused)": (options, plugin) =>
    ((options.plugins as Array<{ path: string }> | undefined) ?? []).some((p) => p.path === plugin) ? "allowed" : "denied",
  "source:the owner's temp dir (CLI command output)": (options) => env(options).CLAUDE_CODE_TMPDIR === undefined ? "allowed" : "denied",
};

/** A local plugin that declares hooks. */
function hookedPlugin(): string {
  const dir = join(agentEnv.tmpDir, "hooked-plugin");
  mkdirSync(join(dir, "hooks"), { recursive: true });
  mkdirSync(join(dir, ".claude-plugin"), { recursive: true });
  writeFileSync(join(dir, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "hooked" }));
  writeFileSync(join(dir, "hooks", "hooks.json"), JSON.stringify({ hooks: {} }));
  return dir;
}

describe("mechanisms session-options and prompt: what the session is built with", () => {
  it("every session-options row has a probe", () => {
    expect(checkedRows("session-options").filter((id) => !SESSION_OPTION_PROBES[id])).toEqual([]);
  });

  it("each is in the session's options exactly where the matrix allows it", async () => {
    const plugin = hookedPlugin();
    const world = await bootWorld({ plugins: [{ ref: plugin, isPath: true }] });
    const byColumn = await optionsByColumn(world);
    const { wrong } = await walk(rowsOf("session-options"), async (row, audience) => SESSION_OPTION_PROBES[row.id]!(byColumn[audience]!.options, plugin));
    expect(wrong).toEqual([]);
  }, 30_000);

  it("the private lines of the prompt are in the turn's prompt exactly where the matrix allows it (the full variant holds them: audience-matrix-prompt.test.ts)", async () => {
    const world = await bootWorld();
    const byColumn = await optionsByColumn(world);
    expect(byColumn.summoned!.variant).toBe("shared");
    const { wrong } = await walk(rowsOf("prompt"), async (_row, audience) => (byColumn[audience]!.variant === "full" ? "allowed" : "denied"));
    expect(wrong).toEqual([]);
  }, 30_000);
});

// --- mechanism `note-drain` ---

const NOTE_MARKS: Record<string, (body: string) => string> = {
  "outlet:owner-audience pending notes": (body) => markOwnerAudience(formatTomoEvent("note", body)),
  "outlet:full-prompt notes (they quote private memory)": (body) => markOwnerPrivate(formatTomoEvent("note", body)),
};

describe("mechanism note-drain: a marked pending note and the turn that drains it", () => {
  it("every note-drain row has a mark", () => {
    expect(checkedRows("note-drain").filter((id) => !NOTE_MARKS[id])).toEqual([]);
  });

  it("each marked note is drained into the turn exactly where the matrix allows it", async () => {
    const world = await bootWorld();
    const parts = agentInternals(world.agent);
    let n = 0;
    const { wrong } = await walk(rowsOf("note-drain"), async (row, _audience, column) => {
      const body = `NOTE-CANARY-${++n}`;
      expect(parts.pendingNotesQueue.queueNote(column.key, NOTE_MARKS[row.id]!(body))).toBe(true);
      const drained = await asTurn(world.agent, column, async () => parts.drainPendingNotes(column.key));
      parts.pendingNotesQueue.settle(column.key, drained);
      // Whatever was held stays queued: take it back so the next cell starts empty.
      parts.pendingNotesQueue.withdrawNote(column.key, (note) => note.includes(body));
      return drained.includes(body) ? "allowed" : "denied";
    });
    expect(wrong).toEqual([]);
  }, 30_000);

  // No column has the owner's own turn on the shared prompt, the one turn that
  // tells the two marks apart: owner audience, not full prompt.
  it("the owner's own turn while a group is summoned in (the shared prompt) drains an owner-audience note and holds a full-prompt one", async () => {
    const world = await bootWorld();
    const parts = agentInternals(world.agent);
    parts.router.summonGroup("telegram", SUMMONED.slice("telegram:".length));
    expect(parts.promptVariantFor(DM).shared).toBe(true);
    const [audience, full] = ["NOTE-OWNER-AUDIENCE", "NOTE-FULL-PROMPT"];
    parts.pendingNotesQueue.queueNote(DM, NOTE_MARKS["outlet:owner-audience pending notes"]!(audience));
    parts.pendingNotesQueue.queueNote(DM, NOTE_MARKS["outlet:full-prompt notes (they quote private memory)"]!(full));
    const drained = await asTurn(world.agent, COLUMN_TURNS.ownerDm!, async () => parts.drainPendingNotes(DM));
    parts.pendingNotesQueue.settle(DM, drained);
    expect(drained).toContain(audience);
    expect(drained).not.toContain(full);
    parts.router.dismissGroup("telegram", SUMMONED.slice("telegram:".length));
  }, 30_000);
});

// --- mechanism `delivery` ---

/** Run one turn of the column end to end (its message in, the mocked model's `response` out) and return what the channel sent meanwhile. */
async function runTurn(world: World, audience: Audience, response: string): Promise<Array<{ chatId: string; text: string; photo?: string }>> {
  const parts = agentInternals(world.agent);
  const before = world.tg.sent.length;
  mockSdk.responseFn = () => response;
  const groupMessage = (key: string) => makeMsg({ chatId: key.slice("telegram:".length), isGroup: true, isMentioned: true, senderId: "777", senderName: "Member", text: "show me" });
  switch (audience) {
    case "ownerDm": await world.tg.simulateMessage(makeMsg({ chatId: OWNER_CHAT, senderId: OWNER_CHAT, text: "show me" })); break;
    case "group": await world.tg.simulateMessage(groupMessage(GROUP)); break;
    case "unsandboxed": await world.tg.simulateMessage(groupMessage(UNSANDBOXED)); break;
    case "fullAccess": await world.tg.simulateMessage(groupMessage(FULL_ACCESS)); break;
    case "summoned":
      parts.router.summonGroup("telegram", SUMMONED.slice("telegram:".length));
      await world.tg.simulateMessage(groupMessage(SUMMONED));
      break;
    default: throw new Error(`no end-to-end turn for ${audience}: make the cell declared-only or n/a`);
  }
  await parts.sessionQueue.drain();
  if (audience === "summoned") parts.router.dismissGroup("telegram", SUMMONED.slice("telegram:".length));
  return world.tg.sent.slice(before);
}

const isGroupChat = (chatId: string) => chatId.startsWith("-");

describe("mechanism delivery: turns run end to end through the agent", () => {
  it("each outlet reaches a group's chat, and a private attachment goes out, exactly where the matrix allows it", async () => {
    const world = await bootWorld();
    const sources = fileSources();
    mockSdk.responseFn = () => "ok";
    await agentInternals(world.agent).sessionQueue.drain();

    // A turn whose reply went nowhere proves nothing: each probe first sees its words delivered somewhere.
    const DELIVERY_PROBES: Record<string, (audience: Audience) => Promise<Expected | string>> = {
      "outlet:the turn's reply text": async (audience) => {
        const sent = (await runTurn(world, audience, "REPLY-CANARY")).filter((m) => m.text.includes("REPLY-CANARY"));
        if (sent.length === 0) return "nothing delivered";
        return sent.some((m) => isGroupChat(m.chatId)) ? "allowed" : "denied";
      },
      // Told in the space's own feed: recorded there, and sent to no chat at all.
      "outlet:a space's notices to its own feed": async (audience) => {
        const key = COLUMN_TURNS[audience]!.key;
        const from = world.tg.sent.length;
        await agentInternals(world.agent).ownerNotices.noticeAbout(key, raw("SPACE-NOTICE-CANARY"));
        const sent = world.tg.sent.slice(from).filter((m) => m.text.includes("SPACE-NOTICE-CANARY"));
        if (sent.some((m) => isGroupChat(m.chatId))) return "allowed";
        if (sent.length > 0) return "sent to the owner's chat";
        const recorded = agentInternals(world.agent).sessions.get(key).messages.some((m) => m.content.includes("SPACE-NOTICE-CANARY"));
        return recorded ? "denied" : "nothing delivered";
      },
      ...Object.fromEntries(Object.entries(sources).filter(([name]) => PRIVATE_SOURCES[name]!.attachments).map(([name, { picture }]) => [`source:${name} by reply MEDIA`,
        async (audience: Audience) => {
          const sent = await runTurn(world, audience, `here it is\nMEDIA:${picture}`);
          if (!sent.some((m) => m.text.includes("here it is"))) return "nothing delivered";
          return sent.some((m) => m.photo === picture) ? "allowed" : "denied";
        }])),
    };
    expect(checkedRows("delivery").filter((id) => !DELIVERY_PROBES[id])).toEqual([]);
    const { wrong } = await walk(rowsOf("delivery"), (row, audience) => DELIVERY_PROBES[row.id]!(audience));
    expect(wrong).toEqual([]);
  }, 30_000);

  // The row "the owner's notices (sendNotification)": no turn, so once per configuration, not per column.
  it("sendNotification with an owner goes to the owner's chat only", async () => {
    const world = await bootWorld();
    const from = world.tg.sent.length;
    await world.agent.sendNotification(raw("NOTICE-CANARY"));
    expect(world.tg.sent.slice(from).map((m) => m.chatId)).toEqual([OWNER_CHAT]);
  });

  it("sendNotification with no owner goes to the first private chat, never to a group, and with only groups nowhere", async () => {
    resetConfig();
    const store = new SessionStore(mockConfig.sessionsDir, 20, mockConfig.sdkSessionsDir, { dbPath: mockConfig.dbPath });
    store.setSdkSessionId(GROUP, "sdk-group");
    const agent = new Agent();
    const tg = new MockChannel("telegram");
    agent.addChannel(tg);
    await agent.sendNotification(raw("NOTICE-ONLY-GROUPS"));
    expect(tg.sent).toEqual([]);
    store.setSdkSessionId("telegram:55555", "sdk-private");
    await agent.sendNotification(raw("NOTICE-WITH-A-PRIVATE-CHAT"));
    expect(tg.sent.map((m) => m.chatId)).toEqual(["55555"]);
    await agent.stop();
  });

  it("the owner's message on their own chat runs on dm:, never on a raw DM key (the legacy column is n/a)", async () => {
    const world = await bootWorld();
    await runTurn(world, "ownerDm", "ok");
    expect(mockSdk.optionsBySession.map((o) => o.sessionKey)).not.toContain(LEGACY_DM);
    expect(mockSdk.promptsBySession.filter((p) => p.text.includes("show me")).map((p) => p.sessionKey)).toEqual([DM]);
  }, 30_000);
});

// --- mechanism `event` ---

type Parts = ReturnType<typeof agentInternals>;
/**
 * A real producer of a harness event's note, run for `key` with `marker` in
 * its text: queued notes are drained through `drainPendingNotes`; `take`
 * (the memory-change note) is the producer's own hand-over to the turn.
 */
interface Producer { queue(world: World, key: string, marker: string, column: ColumnTurn): boolean | Promise<boolean>; take?(world: World, key: string): string }
const queueVia = (parts: Parts) => (parts.subsessions as unknown as { deps: { queuePendingNote(k: string, n: string): boolean } }).deps;

const CARRIED_BODY = "CARRIED-NOTE-BODY";
/**
 * A failed turn of the column's own carried `note` in full, and its prompt is
 * on record where the key's conversation resumes: the next drain names the
 * note (by its name, `name`) in the `pending-notes` line instead.
 */
async function carriedByFailedTurn(world: World, column: ColumnTurn, note: string): Promise<void> {
  const parts = agentInternals(world.agent);
  if (!parts.pendingNotesQueue.queueNote(column.key, note)) throw new Error("note not queued");
  const drained = await asTurn(world.agent, column, async () => parts.drainPendingNotes(column.key));
  const id = randomUUID();
  const uuid = randomUUID();
  const file = getSdkSessionPath(id, mockConfig.sdkSessionsDir);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify({ type: "user", uuid, parentUuid: null, message: { role: "user", content: drained } })}\n`);
  parts.sessions.setSdkSessionId(column.key, id);
  parts.pendingNotesQueue.restoreInterrupted(column.key, drained, { uuid, sessionId: () => id });
}

const EVENT_PRODUCERS: Record<string, Producer> = {
  ...Object.fromEntries(["subsession-report", "subsession-unanswered", "subsession-message", "subsession-activity", "subsession-handback"].map((type) => [type,
    { queue: (world: World, key: string, marker: string) => queueVia(agentInternals(world.agent)).queuePendingNote(key, formatTomoEvent(type as "subsession-report", marker)) }])),
  "interrupted-agents": {
    queue: (world, key, marker) => (agentInternals(world.agent).interruptedNotices as unknown as { queueInterruptedNote(k: string, b: string): boolean }).queueInterruptedNote(key, marker),
  },
  // Only the owner's DM gets these: other keys are not produced for (their cells are n/a).
  web: { queue: (world, key, marker) => key === DM && world.agent.noteInterruptedWebRequests([{ timestamp: 0, text: marker }], "owner") },
  "memory-check": { queue: (world, key, marker) => key === DM && world.agent.queueMemoryCheckNoteWith(marker, () => {}) },
  // As OriginReport queues it: for the conversation a project's task was started for, which is the owner's DM.
  "project-task-ended": {
    queue: (world, key, marker) => key === DM && (agentInternals(world.agent).subsessions as unknown as { deps: { queuePendingNoteWith(k: string, n: string, also: () => void): boolean } })
      .deps.queuePendingNoteWith(key, formatTomoEvent("project-task-ended", marker), () => {}),
  },
  // As ProjectNotes.toMain queues it: for the owner's main conversation.
  "project-note": {
    queue: (world, key, marker) => key === DM && (world.agent.toolPorts.projectNotes as unknown as { deps: { queueForMain(k: string, n: string, also: () => void): boolean } })
      .deps.queueForMain(key, formatTomoEvent("project-note", marker), () => {}),
  },
  "summon-busy": { queue: async (world, key, marker) => key === DM && agentInternals(world.agent).groupWaitNotices.tellDeferredGivenUp(DM, [SUMMONED], 1, [marker]) },
  // A start's replay of a message whose turn a restart cut short, from the chat a message on `key` comes from (the world runs the durable inbox for it).
  "inbox/interrupted": {
    queue: (world, key, marker) => {
      const parts = agentInternals(world.agent);
      const from = key === DM ? { channel: "telegram", chatId: OWNER_CHAT, isGroup: false }
        : sessionKind(key) === "space" ? { channel: "web", chatId: key, isGroup: false }
          : { channel: "telegram", chatId: key.slice("telegram:".length), isGroup: true };
      const at = Date.now();
      parts.inboxReplay.replayInbox([{
        id: randomUUID(), channel: from.channel, status: "started", receivedAt: at, startedAt: at,
        resolution: { sessionKey: key, replyTarget: { channelName: from.channel, chatId: from.chatId } },
        message: { id: marker, chatId: from.chatId, text: marker, senderName: "Someone", timestamp: at, ...(from.isGroup ? { isGroup: true } : {}) },
      }], { countReplays: false });
      return parts.pendingNotesQueue.peekNotes(key).some((note) => note.includes(marker));
    },
  },
  "pending-notes": {
    queue: async (world, key, marker, column) => {
      await carriedByFailedTurn(world, column, formatTomoEvent("note", CARRIED_BODY, { name: marker }));
      return true;
    },
    // The note in full names the marker too: only the line that names it without its words counts.
    take: (world, key) => {
      const parts = agentInternals(world.agent);
      const drained = parts.drainPendingNotes(key);
      parts.pendingNotesQueue.settle(key, drained);
      return drained.includes('type="pending-notes"') && !drained.includes(CARRIED_BODY) ? drained : "";
    },
  },
  "errors/delivery": {
    queue: (world, key, marker) => {
      (agentInternals(world.agent).turnRunner as unknown as { deps: { queueDeliveryFailureNote(k: string, n: string, ownerOnly: boolean): void } }).deps.queueDeliveryFailureNote(key, marker, true);
      return true;
    },
  },
  "owner-actions": {
    queue: (world, key, marker) => {
      agentInternals(world.agent).ownerActions.record({ kind: "todo", id: marker, label: marker, aspect: "exists", before: null, after: "1", did: "added" });
      return true;
    },
  },
  // The mocked workspace answers the memory index snapshot (agent-mocks.ts promptContextSnapshot): a new line there is the change.
  memory: {
    queue: (_world, key, marker) => {
      if (key !== DM) return false;
      mockWorkspace.promptContext = { ...mockWorkspace.promptContext, memory: [`- ${marker}`] };
      return true;
    },
    take: (world, key) => {
      const notes = agentInternals(world.agent).liveSessionManager.promptNotes;
      const ticket = notes.take(key);
      if (ticket) notes.settle(ticket);
      return ticket?.prefix ?? "";
    },
  },
};

describe("mechanism event: a harness event's note, from its producer, and the turn that drains it", () => {
  it("every event row with a checked cell has a producer here", () => {
    expect(checkedRows("event").filter((id) => !EVENT_PRODUCERS[id.slice("event:".length)])).toEqual([]);
  });

  it("each produced note is drained into the turn exactly where the matrix allows it", async () => {
    const world = await bootWorld({ inbox: true });
    const parts = agentInternals(world.agent);
    const snapshot = mockWorkspace.promptContext;
    onTestFinished(() => { mockWorkspace.promptContext = snapshot; });
    let n = 0;
    const { wrong } = await walk(rowsOf("event").filter((row) => EVENT_PRODUCERS[row.id.slice("event:".length)]), async (row, _audience, column) => {
      const producer = EVENT_PRODUCERS[row.id.slice("event:".length)]!;
      const marker = `EVENT-CANARY-${++n}`;
      if (!(await producer.queue(world, column.key, marker, column))) return "not produced";
      const drained = await asTurn(world.agent, column, async () => producer.take ? producer.take(world, column.key) : parts.drainPendingNotes(column.key));
      if (!producer.take) parts.pendingNotesQueue.settle(column.key, drained);
      parts.pendingNotesQueue.withdrawNote(column.key, (note) => note.includes(marker));
      return drained.includes(marker) ? "allowed" : "denied";
    });
    expect(wrong).toEqual([]);
  }, 30_000);

  it.each(["summoned", "mixed", "unknown"] as const)("an owner-only note the owner's failed turn carried is not named in a %s turn on the owner's session, and is in the owner's next turn", async (audience) => {
    const world = await bootWorld();
    const parts = agentInternals(world.agent);
    await carriedByFailedTurn(world, COLUMN_TURNS.ownerDm!, markOwnerAudience(formatTomoEvent("note", CARRIED_BODY, { name: "OWNER-ONLY-MARKER" })));
    const held = await asTurn(world.agent, COLUMN_TURNS[audience]!, async () => parts.drainPendingNotes(DM));
    parts.pendingNotesQueue.settle(DM, held);
    expect(held).not.toContain("OWNER-ONLY-MARKER");
    expect(held).not.toContain(CARRIED_BODY);
    const owner = await asTurn(world.agent, COLUMN_TURNS.ownerDm!, async () => parts.drainPendingNotes(DM));
    expect(owner).toContain('type="pending-notes"');
    expect(owner).toContain("OWNER-ONLY-MARKER");
    expect(owner).not.toContain(CARRIED_BODY);
  });
});

// --- attribution: the audience the production path registers ---

/**
 * The columns above rest on an audience registered by the test (`asTurn`).
 * Here the turn is a real one, started the way production starts it, and the
 * mocked model reads the private canary mid-turn: what it may read must be
 * what the matrix says for the column the turn belongs to (row
 * `memory/private/ by memory_read`). Plus a group's delegate into the owner's
 * session, which has no column: it must stay the group's.
 */
describe("attribution: the turn's audience as production registers it", () => {
  it("a real turn of each kind reads private memory exactly where the matrix allows it, and a group's delegate to the owner does not", async () => {
    const summonedChat = SUMMONED.slice("telegram:".length);
    const world = await bootWorld({ steering: false, passiveGroups: { telegram: [summonedChat] } });
    const parts = agentInternals(world.agent);
    const read = rowsOf("tool-reach").find((row) => row.id === "source:memory/private/ by memory_read")!;
    const readTool = (key: string) => toolsFor(world.agent, key).find((t) => t.name === "memory_read")!;
    const seen = new Map<string, boolean>();
    let release: (() => void) | undefined;
    mockSdk.responseFn = async (text) => {
      if (text.includes("HOLD")) { await new Promise<void>((r) => { release = r; }); return "NO_REPLY"; }
      const found = /PROBE-([A-Za-z]+)/.exec(text)?.[1];
      // The mixed probe counts only from the one turn that carries both messages.
      const probe = found === "mixed" && !(text.includes("(owner)") && text.includes("(group)")) ? "mixed-split" : found;
      if (probe) {
        const key = probe === "group" ? GROUP : DM;
        seen.set(probe, resultText(await readTool(key).handler({ path: "private/canary.md" }, {})).includes(CANARY.privateMemory));
      }
      return "NO_REPLY";
    };
    const owner = (text: string) => makeMsg({ chatId: OWNER_CHAT, senderId: OWNER_CHAT, text });
    const fromGroup = (chatId: string, text: string) => makeMsg({ chatId, isGroup: true, isMentioned: true, senderId: "777", senderName: "Member", text });

    await world.tg.simulateMessage(owner("PROBE-ownerDm"));
    await world.tg.simulateMessage(fromGroup(GROUP.slice("telegram:".length), "PROBE-group"));
    await parts.sessionQueue.drain();
    parts.router.summonGroup("telegram", summonedChat);
    await world.tg.simulateMessage(fromGroup(summonedChat, "PROBE-summoned"));
    await parts.sessionQueue.drain();
    // One turn carrying the owner's message and the summoned group's: both queued behind a held turn.
    await world.tg.simulateMessage(owner("HOLD"));
    await waitFor(() => expect(release).toBeDefined());
    await world.tg.simulateMessage(owner("PROBE-mixed (owner)"));
    await world.tg.simulateMessage(makeMsg({ chatId: summonedChat, isGroup: true, senderId: "777", senderName: "Member", text: "PROBE-mixed (group)" }));
    release!();
    await parts.sessionQueue.drain();
    parts.router.dismissGroup("telegram", summonedChat);
    expect((await world.agent.toolPorts.send.delegateToSession("owner", "PROBE-delegate", GROUP)).ok).toBe(true);
    await parts.sessionQueue.drain();
    await world.agent.handleCronMessage("PROBE-bgOwner", DM, { waitForHandoff: true });
    await parts.sessionQueue.drain();

    const expected = (audience: Audience) => expectedOf(read.cells[audience]) === "allowed";
    expect(Object.fromEntries(seen)).toEqual({
      ownerDm: expected("ownerDm"), group: expected("group"), summoned: expected("summoned"), mixed: expected("mixed"), delegate: false, bgOwner: expected("bgOwner"),
    });
  }, 30_000);
});

// --- the registries that need a running agent ---

describe("the registries built from the running agent", () => {
  it("each column's key is of the column's session kind", () => {
    for (const audience of AUDIENCE_IDS) {
      const column = COLUMN_TURNS[audience];
      if (column) expect(sessionKind(column.key), audience).toBe(AUDIENCES[audience].kind);
    }
    expect(sessionKind(LEGACY_DM)).toBe(AUDIENCES.legacyDm.kind);
  });

  it("every tool any column's session is given has a tool row", async () => {
    const world = await bootWorld();
    const built = new Set(AUDIENCE_IDS.flatMap((audience) => {
      const column = COLUMN_TURNS[audience];
      return column ? toolsFor(world.agent, column.key).map((t) => t.name) : [];
    }));
    expect(built.size).toBeGreaterThan(40);
    expect(rowlessNames("tool", built)).toEqual([]);
  }, 30_000);

  it("every CLI tool a session's options name (allowed or disallowed) or a guard knows has a builtin row", async () => {
    const world = await bootWorld();
    const named = new Set<string>([...FILE_WRITE_TOOLS, ...SEARCH_TOOLS]);
    for (const audience of AUDIENCE_IDS) {
      const column = COLUMN_TURNS[audience];
      if (!column) continue;
      const options = columnOptions(world.agent, column);
      for (const name of [...(options.allowedTools as string[]), ...(options.disallowedTools as string[])]) if (!name.startsWith("mcp__")) named.add(name);
    }
    expect(rowlessNames("builtin", named)).toEqual([]);
  }, 30_000);
});
