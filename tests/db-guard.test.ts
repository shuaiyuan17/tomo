import { afterAll, describe, expect, it, vi } from "vitest";
import { rmSync } from "node:fs";
import { join } from "node:path";

// A real tree: ~/.tomo/{data/tomo.db + -wal/-shm, workspace}, and a symlink to
// data/ from the workspace.
const tree = vi.hoisted(() => {
  const { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } = process.getBuiltinModule("node:fs");
  const { tmpdir } = process.getBuiltinModule("node:os");
  const { join } = process.getBuiltinModule("node:path");
  const home = realpathSync(mkdtempSync(join(tmpdir(), "tomo-db-guard-")));
  const tomoHome = join(home, ".tomo");
  const ws = join(tomoHome, "workspace");
  const data = join(tomoHome, "data");
  mkdirSync(data, { recursive: true });
  mkdirSync(join(ws, "memory", "private"), { recursive: true });
  mkdirSync(join(ws, "home"), { recursive: true });
  for (const f of ["tomo.db", "tomo.db-wal", "tomo.db-shm"]) writeFileSync(join(data, f), "x");
  symlinkSync(data, join(ws, "innocent"));
  process.env.HOME = home;
  return { home, tomoHome, ws, data, db: join(data, "tomo.db") };
});

vi.mock("../src/config.js", () => ({
  config: { workspaceDir: tree.ws, tomoHome: tree.tomoHome, sessionsDir: `${tree.data}/sessions`, dbPath: tree.db },
}));
vi.mock("../src/workspace/index.js", () => ({
  MEMORY_DIR: `${tree.ws}/memory`,
  PRIVATE_MEMORY_DIR: `${tree.ws}/memory/private`,
  HOME_SCENE_DIR: `${tree.ws}/home`,
  PRIVATE_MEMORY_SUBDIR: "private",
}));
vi.mock("../src/logger.js", () => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const { claudeToolCall } = await import("../src/agent/claude-tool-call.js");
const { writesDb, dbGate, dbGuardHooks, DB_WRITE_DENIAL } = await import("../src/agent/db-guard.js");
const { buildHooksOption } = await import("../src/agent/sdk-options.js");

afterAll(() => rmSync(tree.home, { recursive: true, force: true }));
const ctx = { cwd: tree.ws, dbPath: tree.db };

describe("writesDb", () => {
  it("denies file tools and shell writers aimed at the database or its sidecars, however spelled", () => {
    for (const [tool, input] of [
      ["Write", { file_path: tree.db, content: "" }],
      ["Edit", { file_path: `${tree.db}-wal`, old_string: "a", new_string: "b" }],
      ["Write", { file_path: join(tree.ws, "innocent", "tomo.db-shm"), content: "" }],
      ["Bash", { command: `rm ${tree.db}-wal` }],
      ["Bash", { command: "rm -f ~/.tomo/data/tomo.db-shm" }],
      ["Bash", { command: `echo x > ${tree.db}` }],
      ["Bash", { command: `cp /tmp/other.db ${tree.db}` }],
      ["Bash", { command: "cd ~/.tomo/data && mv tomo.db tomo.old" }],
      ["Bash", { command: "rm -rf ~/.tomo/data" }],
      ["Bash", { command: `sqlite3 ${tree.db} "delete from pending_notes"` }],
      ["Bash", { command: "cd innocent && sqlite3 tomo.db 'update meta set value = 1'" }],
      ["Bash", { command: `/usr/bin/sqlite3 -cmd '.timeout 1' ${tree.db}` }],
    ] as const) {
      expect(writesDb(claudeToolCall(tool, input), ctx), JSON.stringify(input)).toBe(true);
    }
  });

  it("denies removing or overwriting the maintenance lock (~/.tomo/tomo.lock): a new file would let a repair run beside the daemon", () => {
    const lock = join(tree.tomoHome, "tomo.lock");
    for (const [tool, input] of [
      ["Write", { file_path: lock, content: "" }],
      ["Bash", { command: `rm ${lock}` }],
      ["Bash", { command: "rm -f ~/.tomo/tomo.lock" }],
      ["Bash", { command: "cd ~/.tomo && mv tomo.lock x" }],
      ["Bash", { command: `rm ${lock}-journal` }],
    ] as const) {
      expect(writesDb(claudeToolCall(tool, input), ctx), JSON.stringify(input)).toBe(true);
    }
    expect(writesDb(claudeToolCall("Bash", { command: `ls -la ${tree.tomoHome}` }), ctx)).toBe(false);
  });

  it("lets reads through", () => {
    for (const command of [
      `sqlite3 -readonly ${tree.db} 'select * from pending_notes'`,
      "tomo db dump pending_notes",
      `ls -la ${tree.data}`,
      `cp ${tree.db} /tmp/look.db`,
      `grep -c note ${tree.db}`,
      `sqlite3 /tmp/other.db 'delete from t'`,
    ]) {
      expect(writesDb(claudeToolCall("Bash", { command }), ctx), command).toBe(false);
    }
    expect(writesDb(claudeToolCall("Read", { file_path: tree.db }), ctx)).toBe(false);
  });
});

describe("on every session", () => {
  type Hook = (input: { tool_name: string; tool_input: unknown }) => Promise<{ hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string } }>;
  it("the hooks built for a session deny a direct write with a reason that names the read path", async () => {
    const hooks = (buildHooksOption({ sessionKey: "dm:owner", dbPath: () => tree.db }) as { hooks: { PreToolUse: Array<{ hooks: Hook[] }> } }).hooks;
    const decisions = await Promise.all(hooks.PreToolUse.flatMap((m) => m.hooks).map((h) => h({ tool_name: "Bash", tool_input: { command: `rm ${tree.db}-wal` } })));
    const denied = decisions.find((d) => d.hookSpecificOutput?.permissionDecision === "deny");
    expect(denied?.hookSpecificOutput?.permissionDecisionReason).toBe(DB_WRITE_DENIAL);
    expect(DB_WRITE_DENIAL).toContain("tomo db dump");
  });
});

// What the hook answered before the guard was moved onto ToolCall, recorded
// by running that code: the outputs and log lines here must never change.
describe("dbGuardHooks: the recorded answers", () => {
  const DENY = { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: DB_WRITE_DENIAL } };
  const ALLOWED = {};
  const hookFor = (dbPath: () => string) =>
    dbGuardHooks("dm:owner", tree.ws, dbPath).PreToolUse[0].hooks[0] as unknown as (input: Record<string, unknown>) => Promise<unknown>;
  const table: Array<[label: string, input: Record<string, unknown>, expected: object]> = [
    ["Write to the database", { tool_name: "Write", tool_input: { file_path: tree.db, content: "x" } }, DENY],
    ["Edit of the -wal", { tool_name: "Edit", tool_input: { file_path: `${tree.db}-wal` } }, DENY],
    ["NotebookEdit by notebook_path", { tool_name: "NotebookEdit", tool_input: { notebook_path: tree.db } }, DENY],
    ["Write to the maintenance lock", { tool_name: "Write", tool_input: { file_path: join(tree.tomoHome, "tomo.lock") } }, DENY],
    ["a subagent's Write", { tool_name: "Write", tool_input: { file_path: tree.db }, agent_id: "a1" }, DENY],
    ["Bash rm of the -wal", { tool_name: "Bash", tool_input: { command: `rm ${tree.db}-wal` } }, DENY],
    ["Bash redirect", { tool_name: "Bash", tool_input: { command: `echo x > ${tree.db}` } }, DENY],
    ["sqlite3 writable", { tool_name: "Bash", tool_input: { command: `sqlite3 ${tree.db} 'delete from todos'` } }, DENY],
    ["sqlite3 after cd", { tool_name: "Bash", tool_input: { command: `cd ${tree.data} && sqlite3 tomo.db .tables` } }, DENY],
    ["sqlite3 -readonly", { tool_name: "Bash", tool_input: { command: `sqlite3 -readonly ${tree.db} .tables` } }, ALLOWED],
    ["Bash read", { tool_name: "Bash", tool_input: { command: `ls -la ${tree.db}` } }, ALLOWED],
    ["Read", { tool_name: "Read", tool_input: { file_path: tree.db } }, ALLOWED],
    ["NotebookEdit naming file_path", { tool_name: "NotebookEdit", tool_input: { file_path: tree.db } }, ALLOWED],
    ["Write, path not a string", { tool_name: "Write", tool_input: { file_path: 5 } }, ALLOWED],
    ["Write, no path", { tool_name: "Write", tool_input: {} }, ALLOWED],
    ["Write, null input", { tool_name: "Write", tool_input: null }, ALLOWED],
    ["Write, string input", { tool_name: "Write", tool_input: tree.db }, ALLOWED],
    ["Bash, command not a string", { tool_name: "Bash", tool_input: { command: 5 } }, ALLOWED],
    ["Bash, command in an array", { tool_name: "Bash", tool_input: { command: [`sqlite3 ${tree.db}`] } }, ALLOWED],
    ["Bash, other field", { tool_name: "Bash", tool_input: { cmd: `sqlite3 ${tree.db}` } }, ALLOWED],
    ["Bash, null input", { tool_name: "Bash", tool_input: null }, ALLOWED],
    ["Bash, no input", { tool_name: "Bash" }, ALLOWED],
    ["Bash, string input", { tool_name: "Bash", tool_input: `sqlite3 ${tree.db}` }, ALLOWED],
    ["a tool that is not Bash, with a command", { tool_name: "Shell", tool_input: { command: `sqlite3 ${tree.db}` } }, ALLOWED],
    ["an MCP tool naming the database", { tool_name: "mcp__fs__write_file", tool_input: { file_path: tree.db } }, ALLOWED],
  ];

  it("answers every call as before, and logs a refusal the same way", async () => {
    const { log } = await import("../src/logger.js");
    const hook = hookFor(() => tree.db);
    for (const [label, input, expected] of table) {
      vi.mocked(log.warn).mockClear();
      expect(await hook(input), label).toStrictEqual(expected);
      if (expected === DENY) {
        expect(vi.mocked(log.warn).mock.calls, label).toEqual([[{ key: "dm:owner", tool: input.tool_name }, "Blocked a direct write to Tomo's database"]]);
      } else {
        expect(log.warn, label).not.toHaveBeenCalled();
      }
    }
  });

  it("when the judgement throws, denies only a call whose input names the database", async () => {
    const { log } = await import("../src/logger.js");
    // No database path: working out the files to protect throws inside the judgement.
    const hook = hookFor(() => undefined as unknown as string);
    vi.mocked(log.warn).mockClear();
    expect(await hook({ tool_name: "Bash", tool_input: { command: "cat data/tomo.db" } })).toStrictEqual(DENY);
    expect(vi.mocked(log.warn).mock.calls).toEqual([
      [{ err: expect.any(Error), tool: "Bash", denied: true }, "Database guard failed to judge a tool call"],
      [{ key: "dm:owner", tool: "Bash" }, "Blocked a direct write to Tomo's database"],
    ]);
    vi.mocked(log.warn).mockClear();
    expect(await hook({ tool_name: "Bash", tool_input: { command: "ls" } })).toStrictEqual(ALLOWED);
    expect(vi.mocked(log.warn).mock.calls).toEqual([
      [{ err: expect.any(Error), tool: "Bash", denied: false }, "Database guard failed to judge a tool call"],
    ]);
  });

  it("a database path that cannot be resolved fails the hook, which the entry turns into a refusal", async () => {
    const entry = dbGuardHooks("dm:owner", tree.ws, () => { throw new Error("no db"); }).PreToolUse[0];
    expect(entry.onFailure).toBe("block");
    await expect(entry.hooks[0]({ tool_name: "Bash", tool_input: { command: "ls" } })).rejects.toThrow("no db");
  });
});

// The point of judging a ToolCall: a call from a runtime that names its tools
// and fields its own way is held to the same rule.
describe("dbGate: a call that is not Claude's", () => {
  const gate = dbGate("dm:owner", tree.ws, () => tree.db);
  const refused = { allow: false, reason: DB_WRITE_DENIAL };

  it("refuses a shell write, a writable sqlite3 and a file write by their kind", async () => {
    expect(await gate({ name: "shell", kind: "shell", command: `rm ${tree.db}-wal`, input: { cmd: "…" }, background: false })).toEqual(refused);
    expect(await gate({ name: "shell", kind: "shell", command: `sqlite3 ${tree.db} 'delete from todos'`, input: {}, background: true })).toEqual(refused);
    expect(await gate({ name: "apply_patch", kind: "write", path: "innocent/tomo.db", input: { patch: "…" }, background: false })).toEqual(refused);
  });

  it("judges only writes and shell commands, and only the normalized path and command", async () => {
    expect(await gate({ name: "shell", kind: "shell", command: `sqlite3 -readonly ${tree.db} .tables`, input: {}, background: false })).toEqual({ allow: true });
    expect(await gate({ name: "read_file", kind: "read", path: tree.db, input: {}, background: false })).toEqual({ allow: true });
    expect(await gate({ name: "shell", kind: "shell", input: { command: `sqlite3 ${tree.db}` }, background: false })).toEqual({ allow: true });
    expect(await gate({ name: "Bash", kind: "other", input: { command: `sqlite3 ${tree.db}` }, background: false })).toEqual({ allow: true });
  });

  // The gate throws when the path cannot be worked out; both of its callers make that a refusal.
  it("a database path that cannot be resolved refuses the call in a second runtime's composed gates too", async () => {
    const { composeGates, gateFailureReason } = await import("../src/runtime/tool-gate.js");
    const composed = composeGates([{ name: "db", gate: dbGate("dm:owner", tree.ws, () => { throw new Error("no db"); }) }]);
    expect(await composed({ name: "read_file", kind: "read", path: "notes.md", input: {}, background: false })).toEqual({ allow: false, reason: gateFailureReason("db") });
  });

  it("when the judgement throws, searches the raw input", async () => {
    const blind = dbGate("dm:owner", tree.ws, () => undefined as unknown as string);
    expect(await blind({ name: "shell", kind: "shell", command: "ls", input: { cmd: ["cat", "data/tomo.db"] }, background: false })).toEqual(refused);
    expect(await blind({ name: "shell", kind: "shell", command: "cat data/tomo.db", input: { cmd: ["ls"] }, background: false })).toEqual({ allow: true });
  });
});
