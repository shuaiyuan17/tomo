import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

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

import { installAgentTestHooks, mockConfig } from "./helpers/agent-harness.js";
import { sandboxPresence } from "./helpers/sandbox-exec.js";
import { stopAll } from "./helpers/group-session.js";
import { SANDBOX_EXEC_PATH, SANDBOX_SHELL_PATH } from "../src/agent/bash-sandbox.js";
import { MEMORY_DIR, PRIVATE_MEMORY_DIR } from "../src/workspace/index.js";
import { groupMemoryDir } from "../src/workspace/memory-index.js";
import { RECALL_FOREIGN_AUDIENCE_REFUSAL } from "../src/mcp/recall-tools.js";
import { CREDENTIAL_SCOPE_REFUSAL } from "../src/mcp/credential-tools.js";
import { HOME_TOOL_REFUSAL } from "../src/mcp/home-tools.js";
import { MEMORY_CHECK_TOOL_REFUSAL } from "../src/mcp/memory-check-tools.js";
import { TAKEOVER_NOT_OWN } from "../src/mcp/takeover-tools.js";
import { PERMISSION_NO_GROUP, PERMISSION_NOT_ASKED, PERMISSION_NOT_SANDBOXED } from "../src/mcp/permission-tools.js";
import { AUDIENCE_IDS, isChecked, rowsOf, type Audience, type Expected, type MatrixRow } from "./helpers/audience-matrix.js";
import { COLUMN_TURNS, ELSEWHERE, bootWorld, callTool, columnOptions, gate, offers, resultText, toolsFor, type ColumnTurn, type GateAnswer, type World } from "./helpers/audience-world.js";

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
      if (actual !== cell) wrong.push(`${row.id} × ${audience}: expected ${cell}, got ${actual}`);
    }
  }
  return { wrong, checked };
}

const denied = (answer: GateAnswer): answer is { deny: string } => "deny" in answer;

// --- mechanism `tool` ---

/** A tool whose own handler judges the turn's audience: arguments for one call, and how its refusal reads. */
const TOOL_PROBES: Record<string, { args: Record<string, unknown>; refused: RegExp }> = {
  recall_conversation: { args: { query: "anything" }, refused: escape(RECALL_FOREIGN_AUDIENCE_REFUSAL) },
  request_credential: { args: { name: "probe-token", purpose: "a probe" }, refused: anyOf(CREDENTIAL_SCOPE_REFUSAL, "nobody is there to answer") },
  home_check: { args: {}, refused: escape(HOME_TOOL_REFUSAL) },
  memory_check_list: { args: {}, refused: escape(MEMORY_CHECK_TOOL_REFUSAL) },
  memory_check_resolve: { args: { id: 1, outcome: "fixed" }, refused: escape(MEMORY_CHECK_TOOL_REFUSAL) },
  browser_takeover: { args: { space: "probe", tab: "p1", reason: "a probe" }, refused: escape(TAKEOVER_NOT_OWN) },
  request_permission: { args: { path: "/opt/probe", access: "read", reason: "a probe" }, refused: anyOf(PERMISSION_NOT_SANDBOXED, PERMISSION_NO_GROUP, PERMISSION_NOT_ASKED) },
  ...Object.fromEntries(["task_spawn", "task_status", "task_cancel", "task_message", "task_compact", "task_done", "task_needs_owner"].map((name) => [name, {
    args: name === "task_spawn" ? { title: "Probe", brief: "a probe" } : name === "task_status" ? {} : { id: "s99", text: "a probe", reason: "a probe" },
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
    const result = await callTool(world.agent, column, name, probe.args);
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
/** Does a rewritten shell command run in a sandbox that denies reading private memory? */
const shellDeniesPrivate = (command: string | undefined) =>
  command !== undefined && command.includes("sandbox-exec") && /\(deny file-read\* \(subpath "(?:\/private)?[^"]*\/memory\/private"\)\)/.test(command);

const FILE_GATE_PROBES: Record<string, (world: World, column: ColumnTurn) => Promise<Expected>> = {
  "source:memory/private/ by the file tools (Read)": async (world, column) => {
    const options = columnOptions(world.agent, column);
    return offers(options, "Read") && !denied(await gate(world.agent, column, "Read", { file_path: privateFile() }, options)) ? "allowed" : "denied";
  },
  "source:memory/private/ by a search rooted at memory/ (Grep)": async (world, column) => {
    const options = columnOptions(world.agent, column);
    return offers(options, "Grep") && !denied(await gate(world.agent, column, "Grep", { pattern: "CANARY", path: MEMORY_DIR }, options)) ? "allowed" : "denied";
  },
  "source:memory/private/ by the shell (Bash)": async (world, column) => {
    const options = columnOptions(world.agent, column);
    if (!offers(options, "Bash")) return "denied";
    const answer = await gate(world.agent, column, "Bash", { command: `cat ${privateFile()}` }, options);
    return denied(answer) || shellDeniesPrivate(answer.command) ? "denied" : "allowed";
  },
  "source:Tomo's state (data/) by the file tools (Read)": async (world, column) => {
    const options = columnOptions(world.agent, column);
    return offers(options, "Read") && !denied(await gate(world.agent, column, "Read", { file_path: join(mockConfig.tomoHome, "data", "state.json") }, options)) ? "allowed" : "denied";
  },
  "source:another group's memory folder by the file tools (Read)": async (world, column) => {
    const folder = join(MEMORY_DIR, groupMemoryDir(ELSEWHERE));
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "a.md"), "another group's");
    const options = columnOptions(world.agent, column);
    return offers(options, "Read") && !denied(await gate(world.agent, column, "Read", { file_path: join(folder, "a.md") }, options)) ? "allowed" : "denied";
  },
  "source:an external MCP server's tools": async (world, column) => {
    const options = columnOptions(world.agent, column);
    const mounted = Object.hasOwn((options.mcpServers as Record<string, unknown> | undefined) ?? {}, "docs");
    return mounted && !denied(await gate(world.agent, column, "mcp__docs__search", { q: "x" }, options)) ? "allowed" : "denied";
  },
  "source:claude.ai connectors (the owner's accounts)": async (world, column) => {
    const options = columnOptions(world.agent, column);
    if ((options.settings as { disableClaudeAiConnectors?: boolean } | undefined)?.disableClaudeAiConnectors) return "denied";
    return denied(await gate(world.agent, column, "mcp__claude_ai_Gmail__search_threads", { q: "x" }, options)) ? "denied" : "allowed";
  },
};

describe("mechanism file-gate: the session's tool gates on one probe call", () => {
  it("every file-gate row has a probe", () => {
    expect(rowsOf("file-gate").map((row) => row.id).filter((id) => !FILE_GATE_PROBES[id])).toEqual([]);
  });

  it("each probe call is let through exactly where the matrix allows it", async () => {
    const world = await bootWorld();
    const { wrong } = await walk(rowsOf("file-gate"), (row, _audience, column) => FILE_GATE_PROBES[row.id]!(world, column));
    expect(wrong).toEqual([]);
  }, 30_000);
});
