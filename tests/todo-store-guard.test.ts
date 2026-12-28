import { afterAll, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { readFileSync, rmSync, statSync, symlinkSync } from "node:fs";
import { join } from "node:path";

// A real tree: ~/.tomo/{data/todos,workspace}, a store file, and a symlink
// into the store from the workspace.
const tree = vi.hoisted(() => {
  const { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } = process.getBuiltinModule("node:fs");
  const { tmpdir } = process.getBuiltinModule("node:os");
  const { join } = process.getBuiltinModule("node:path");
  const home = realpathSync(mkdtempSync(join(tmpdir(), "tomo-todo-guard-")));
  const tomoHome = join(home, ".tomo");
  const ws = join(tomoHome, "workspace");
  const data = join(tomoHome, "data");
  const todos = join(data, "todos");
  mkdirSync(todos, { recursive: true });
  mkdirSync(join(data, "sessions"), { recursive: true });
  mkdirSync(join(ws, "memory", "private"), { recursive: true });
  mkdirSync(join(ws, "home"), { recursive: true });
  writeFileSync(join(todos, "todos.json"), '{"version":1,"next_id":2,"items":[{"title":"OWNER SECRET"}]}\n');
  symlinkSync(todos, join(ws, "innocent"));
  process.env.HOME = home;
  return { home, tomoHome, ws, data, todos };
});

vi.mock("../src/config.js", () => ({
  config: { workspaceDir: tree.ws, tomoHome: tree.tomoHome, sessionsDir: `${tree.data}/sessions` },
}));
vi.mock("../src/workspace/index.js", () => ({
  MEMORY_DIR: `${tree.ws}/memory`,
  PRIVATE_MEMORY_DIR: `${tree.ws}/memory/private`,
  HOME_SCENE_DIR: `${tree.ws}/home`,
  PRIVATE_MEMORY_SUBDIR: "private",
}));
vi.mock("../src/logger.js", () => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const { claudeToolCall } = await import("../src/agent/claude-tool-call.js");
const { todoGateDecision, todoStoreGate, todoStoreGuardHooks, writesTodoStore, TODO_STORE_WRITE_DENIAL } = await import("../src/agent/todo-store-guard.js");
const { privateMemoryGuardHooks } = await import("../src/agent/private-memory-guard.js");
const { SANDBOX_EXEC_PATH, SANDBOX_SHELL_PATH } = await import("../src/agent/bash-sandbox.js");
const { sandboxRunsHere } = await import("./helpers/sandbox-exec.js");

afterAll(() => rmSync(tree.home, { recursive: true, force: true }));

const ctx = { cwd: tree.ws, todosDir: tree.todos };
const STORE = join(tree.todos, "todos.json");

type HookResult = { hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string; updatedInput?: Record<string, unknown> } };
type Hook = (input: { tool_name: string; tool_input: unknown }) => Promise<HookResult>;

describe("writesTodoStore — file tools", () => {
  it("denies Write, Edit, MultiEdit and NotebookEdit into the store, however spelled", () => {
    for (const call of [
      { tool_name: "Write", tool_input: { file_path: STORE, content: "{}" } },
      { tool_name: "Edit", tool_input: { file_path: "~/.tomo/data/todos/todos.json", old_string: "a", new_string: "b" } },
      { tool_name: "MultiEdit", tool_input: { file_path: join(tree.todos, "done.ndjson"), edits: [] } },
      { tool_name: "NotebookEdit", tool_input: { notebook_path: join(tree.todos, "x.ipynb") } },
      { tool_name: "Write", tool_input: { file_path: "../data/todos/todos.json" } },
      { tool_name: "Write", tool_input: { file_path: "innocent/todos.json" } },
      { tool_name: "Write", tool_input: { file_path: join(tree.todos, "..", "todos", "new.json") } },
    ]) expect(writesTodoStore(claudeToolCall(call.tool_name, call.tool_input), ctx), JSON.stringify(call)).toBe(true);
  });

  it("denies a link reached through a missing folder and `..`: the kernel finds nothing there, the CLI tidies to the link and writes where it leads", () => {
    symlinkSync(join(tree.todos, "made.json"), join(tree.ws, "later.json"));
    expect(writesTodoStore(claudeToolCall("Write", { file_path: "missing/../later.json", content: "{}" }), ctx)).toBe(true);
  });

  it("denies a path that names a file by volume and inode, which the kernel opens and no realpath places, by the file tools and the shell", () => {
    const st = statSync(tree.todos);
    const byNumber = `/.vol/${st.dev}/${st.ino}/todos.json`;
    for (const call of [
      claudeToolCall("Write", { file_path: byNumber, content: "{}" }),
      claudeToolCall("Write", { file_path: `/tmp/../.vol/${st.dev}/${st.ino}/todos.json`, content: "{}" }),
      claudeToolCall("Write", { file_path: `//./.VOL/${st.dev}/${st.ino}`, content: "{}" }),
      claudeToolCall("Bash", { command: `echo '{}' > ${byNumber}` }),
      claudeToolCall("Bash", { command: `cp /etc/hosts ${byNumber}` }),
    ]) expect(writesTodoStore(call, ctx), JSON.stringify(call)).toBe(true);
    expect(writesTodoStore(claudeToolCall("Write", { file_path: join(tree.ws, ".vol", "x.json"), content: "{}" }), ctx)).toBe(false);
    expect(writesTodoStore(claudeToolCall("Write", { file_path: "/.volumes-elsewhere/x.json", content: "{}" }), ctx)).toBe(false);
  });

  it("does not judge an input it cannot read (the tool rejects it on its own)", () => {
    expect(writesTodoStore(claudeToolCall("Write", { content: "x" }), ctx)).toBe(false);
    expect(writesTodoStore(claudeToolCall("Write", null), ctx)).toBe(false);
    expect(writesTodoStore(claudeToolCall("Bash", { command: 42 }), ctx)).toBe(false);
  });

  it("leaves other paths and reads alone", () => {
    expect(writesTodoStore(claudeToolCall("Write", { file_path: join(tree.ws, "memory", "TODO.md") }), ctx)).toBe(false);
    expect(writesTodoStore(claudeToolCall("Write", { file_path: join(tree.data, "todos-notes.json") }), ctx)).toBe(false);
    expect(writesTodoStore(claudeToolCall("Read", { file_path: STORE }), ctx)).toBe(false);
  });
});

describe("writesTodoStore — Bash", () => {
  it("denies writes whose target is in the store", () => {
    for (const command of [
      "echo x > ~/.tomo/data/todos/todos.json",
      `echo '{}' > ${STORE}`,
      "echo x >> ~/.tomo/data/todos/done.ndjson",
      `rm ${STORE}`,
      "rm ~/.tomo/data/todos/todos.json",
      "true && rm ~/.tomo/data/todos/todos.json",
      "ls; rm ~/.tomo/data/todos/todos.json",
      "echo $(rm ~/.tomo/data/todos/todos.json)",
      "sudo -n rm ~/.tomo/data/todos/todos.json",
      "FOO=1 /bin/rm ~/.tomo/data/todos/todos.json",
      "rm -rf ~/.tomo/data",
      "cd ~/.tomo && rm -rf data/todos",
      "cd ~/.tomo/data && rm -rf todos",
      "echo x | tee ~/.tomo/data/todos/todos.json",
      `cp /tmp/x.json ${STORE}`,
      `cp -t ${tree.todos} /tmp/x.json`,
      `mv ${join(tree.ws, "x.json")} ${tree.todos}/`,
      `ln -sf /tmp/x ${STORE}`,
      `sed -i '' 's/a/b/' ${STORE}`,
      `perl -i -pe 's/a/b/' ${STORE}`,
      `truncate -s 0 ${STORE}`,
      `dd if=/dev/zero of=${STORE} count=1`,
      "jq . x > innocent/todos.json",
    ]) expect(writesTodoStore(claudeToolCall("Bash", { command }), ctx), command).toBe(true);
  });

  it("denies a `>&` redirection into the store, and a store file with a space in its name", () => {
    for (const command of [
      "jq . x >& ~/.tomo/data/todos/todos.json",
      `jq . x >&${STORE}`,
      "ls && jq . x >& innocent/todos.json",
      `echo x > "${join(tree.data, "todos/..", "todos", "my list.json")}"`,
      "cd ~/.tomo/data && echo x > \"todos/my list.json\"",
      "/bin/rm ~/.tomo/data/todos/todos.json",
    ]) expect(writesTodoStore(claudeToolCall("Bash", { command }), ctx), command).toBe(true);
  });

  it("lets a file-descriptor duplication next to a read of the store through", () => {
    for (const command of [
      `cat ${STORE} 2>&1`,
      `cat ${STORE} >&2`,
      `cat ${STORE} > /dev/null 2>&1`,
      `cat ${STORE} 2>&-`,
      `cat ${STORE} >& /tmp/out.txt`,
    ]) expect(writesTodoStore(claudeToolCall("Bash", { command }), ctx), command).toBe(false);
  });

  it("lets reads and quoted text through", () => {
    for (const command of [
      "grep 'data/todos' x.log",
      "grep 'rm' ~/.tomo/data/todos/todos.json",
      "grep -e rm -e mv ~/.tomo/data/todos/done.ndjson",
      "echo rm ~/.tomo/data/todos/todos.json",
      "sed 's/a/b/' ~/.tomo/data/todos/todos.json",
      "git commit -m \"fix data/todos\"",
      "git commit -m \"docs: explain todos.json and done.ndjson\"",
      "cat ~/.tomo/data/todos/todos.json",
      `jq '.items[] | .title' ${STORE}`,
      `cp ${STORE} /tmp/backup.json`,
      `dd if=${STORE} of=/tmp/backup.json`,
      `ln -s ${STORE} /tmp/link.json`,
      "echo 'x > ~/.tomo/data/todos/todos.json'",
      "tomo todo due --max 3",
      "ls /tmp && echo hi > /tmp/out.txt",
      "rm -rf /tmp/scratch",
    ]) expect(writesTodoStore(claudeToolCall("Bash", { command }), ctx), command).toBe(false);
  });
});

describe("todoGateDecision — a failing check blocks only calls that name the store", () => {
  const boom = () => { throw new Error("guard bug"); };
  it("denies a call that names the store, allows everything else", () => {
    expect(todoGateDecision(claudeToolCall("Bash", { command: "cat ~/.tomo/data/todos/todos.json" }), ctx, boom)).toBe("deny");
    expect(todoGateDecision(claudeToolCall("Write", { file_path: STORE }), ctx, boom)).toBe("deny");
    expect(todoGateDecision(claudeToolCall("Bash", { command: "ls -la" }), ctx, boom)).toBe("allow");
    expect(todoGateDecision(claudeToolCall("Read", { file_path: join(tree.ws, "notes.md") }), ctx, boom)).toBe("allow");
    expect(todoGateDecision(claudeToolCall("WebFetch", { url: "https://example.com" }), ctx, boom)).toBe("allow");
  });
});

describe("todoStoreGuardHooks", () => {
  const hook = (todoStoreGuardHooks("dm:shuai", tree.ws, () => tree.todos).PreToolUse[0].hooks[0]) as unknown as Hook;

  it("denies with a reason that points at the tools, and fails closed", async () => {
    const entry = todoStoreGuardHooks("dm:shuai", tree.ws, () => tree.todos).PreToolUse[0];
    expect(entry.onFailure).toBe("block");
    const result = await hook({ tool_name: "Edit", tool_input: { file_path: STORE, old_string: "a", new_string: "b" } });
    expect(result.hookSpecificOutput?.permissionDecision).toBe("deny");
    expect(result.hookSpecificOutput?.permissionDecisionReason).toBe(TODO_STORE_WRITE_DENIAL);
    expect(TODO_STORE_WRITE_DENIAL).toMatch(/todo_resolve/);
  });

  it("allows everything else", async () => {
    expect(await hook({ tool_name: "Write", tool_input: { file_path: join(tree.ws, "notes.md") } })).toEqual({});
    expect(await hook({ tool_name: "Bash", tool_input: { command: "tomo todo due" } })).toEqual({});
  });
});

// data/todos/ is out of a group's reach: the private-memory
// guard already bars all of data/ on a barred turn; pinned here for the store.
describe("a group session cannot read the store", () => {
  const groupHook = (privateMemoryGuardHooks("telegram:-100123", () => "group-session").PreToolUse[0].hooks[0]) as unknown as Hook;

  it("denies the file tools", async () => {
    for (const call of [
      { tool_name: "Read", tool_input: { file_path: STORE } },
      { tool_name: "Grep", tool_input: { pattern: "SECRET", path: tree.todos } },
      { tool_name: "Glob", tool_input: { pattern: `${tree.todos}/*.json` } },
    ]) expect((await groupHook(call)).hookSpecificOutput?.permissionDecision, JSON.stringify(call)).toBe("deny");
  });

  const sandboxRuns = sandboxRunsHere(SANDBOX_EXEC_PATH, SANDBOX_SHELL_PATH);
  it.runIf(sandboxRuns)("runs Bash in a kernel sandbox that cannot open the store", async () => {
    for (const command of [`cat ${STORE}`, "cat innocent/todos.json", `ls ${tree.todos}`]) {
      const result = await groupHook({ tool_name: "Bash", tool_input: { command } });
      const wrapped = result.hookSpecificOutput?.updatedInput?.command;
      expect(typeof wrapped, command).toBe("string");
      let out: string;
      let code = 0;
      try {
        out = execFileSync("/bin/zsh", ["-lc", `cd ${tree.ws} && ${wrapped as string}`], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
      } catch (err) {
        const e = err as { status?: number; stdout?: string; stderr?: string };
        code = e.status ?? -1;
        out = `${e.stdout ?? ""}${e.stderr ?? ""}`;
      }
      expect(code, command).not.toBe(0);
      expect(out).not.toContain("OWNER SECRET");
    }
    expect(readFileSync(STORE, "utf8")).toContain("OWNER SECRET");
  });
});

// What the hook answered before the guard was moved onto ToolCall, recorded
// by running that code: the outputs and log lines here must never change.
describe("todoStoreGuardHooks: the recorded answers", () => {
  const DENY = { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: TODO_STORE_WRITE_DENIAL } };
  const ALLOWED = {};
  const hookFor = (cwd: string, todosDir: () => string) =>
    todoStoreGuardHooks("dm:owner", cwd, todosDir).PreToolUse[0].hooks[0] as unknown as (input: Record<string, unknown>) => Promise<unknown>;
  const table: Array<[label: string, input: Record<string, unknown>, expected: object]> = [
    ["Write into the store", { tool_name: "Write", tool_input: { file_path: STORE, content: "{}" } }, DENY],
    ["Edit, tilde path", { tool_name: "Edit", tool_input: { file_path: "~/.tomo/data/todos/todos.json" } }, DENY],
    ["MultiEdit", { tool_name: "MultiEdit", tool_input: { file_path: STORE, edits: [] } }, DENY],
    ["NotebookEdit by notebook_path", { tool_name: "NotebookEdit", tool_input: { notebook_path: join(tree.todos, "x.ipynb") } }, DENY],
    ["a subagent's Write", { tool_name: "Write", tool_input: { file_path: STORE }, agent_id: "a1", agent_type: "Explore" }, DENY],
    ["NotebookEdit naming file_path", { tool_name: "NotebookEdit", tool_input: { file_path: STORE } }, ALLOWED],
    ["Write naming notebook_path", { tool_name: "Write", tool_input: { notebook_path: STORE } }, ALLOWED],
    ["Write, path not a string", { tool_name: "Write", tool_input: { file_path: 5 } }, ALLOWED],
    ["Write, path in an array", { tool_name: "Write", tool_input: { file_path: [STORE] } }, ALLOWED],
    ["Write, no path", { tool_name: "Write", tool_input: {} }, ALLOWED],
    ["Write, empty path", { tool_name: "Write", tool_input: { file_path: "" } }, ALLOWED],
    ["Write, null input", { tool_name: "Write", tool_input: null }, ALLOWED],
    ["Write, no input", { tool_name: "Write" }, ALLOWED],
    ["Write, string input", { tool_name: "Write", tool_input: STORE }, ALLOWED],
    ["Write, array input", { tool_name: "Write", tool_input: [STORE] }, ALLOWED],
    ["Write elsewhere", { tool_name: "Write", tool_input: { file_path: join(tree.ws, "notes.md") } }, ALLOWED],
    ["Read of the store", { tool_name: "Read", tool_input: { file_path: STORE } }, ALLOWED],
    ["Bash rm of an ancestor", { tool_name: "Bash", tool_input: { command: "rm -rf ~/.tomo/data" } }, DENY],
    ["Bash redirect", { tool_name: "Bash", tool_input: { command: `echo x > ${STORE}` } }, DENY],
    ["Bash cd then relative", { tool_name: "Bash", tool_input: { command: `cd ${tree.data} && rm todos/todos.json` } }, DENY],
    ["background Bash", { tool_name: "Bash", tool_input: { command: `rm ${STORE}`, run_in_background: true } }, DENY],
    ["Bash read", { tool_name: "Bash", tool_input: { command: `cat ${STORE}` } }, ALLOWED],
    ["Bash, empty command", { tool_name: "Bash", tool_input: { command: "" } }, ALLOWED],
    ["Bash, command not a string", { tool_name: "Bash", tool_input: { command: 5 } }, ALLOWED],
    ["Bash, command in an array", { tool_name: "Bash", tool_input: { command: [`rm ${STORE}`] } }, ALLOWED],
    ["Bash, other field", { tool_name: "Bash", tool_input: { cmd: `rm ${STORE}` } }, ALLOWED],
    ["Bash, no command", { tool_name: "Bash", tool_input: {} }, ALLOWED],
    ["Bash, null input", { tool_name: "Bash", tool_input: null }, ALLOWED],
    ["Bash, string input", { tool_name: "Bash", tool_input: `rm ${STORE}` }, ALLOWED],
    ["a tool that is not Bash, with a command", { tool_name: "Shell", tool_input: { command: `rm ${STORE}` } }, ALLOWED],
    ["an MCP tool naming the store", { tool_name: "mcp__fs__write_file", tool_input: { file_path: STORE, path: STORE } }, ALLOWED],
    ["Agent", { tool_name: "Agent", tool_input: { prompt: `rm ${STORE}` } }, ALLOWED],
  ];

  it("answers every call as before, and logs a refusal the same way", async () => {
    const { log } = await import("../src/logger.js");
    const hook = hookFor(tree.ws, () => tree.todos);
    for (const [label, input, expected] of table) {
      vi.mocked(log.warn).mockClear();
      expect(await hook(input), label).toStrictEqual(expected);
      if (expected === DENY) {
        expect(vi.mocked(log.warn).mock.calls, label).toEqual([[{ key: "dm:owner", tool: input.tool_name }, "Blocked a direct write to the todo store"]]);
      } else {
        expect(log.warn, label).not.toHaveBeenCalled();
      }
    }
  });

  it("when the judgement throws, denies only a call whose input names the store", async () => {
    const { log } = await import("../src/logger.js");
    // No cwd: resolving a relative path throws inside the judgement.
    const hook = hookFor(undefined as unknown as string, () => tree.todos);
    vi.mocked(log.warn).mockClear();
    expect(await hook({ tool_name: "Write", tool_input: { file_path: "data/todos/todos.json" } })).toStrictEqual(DENY);
    expect(vi.mocked(log.warn).mock.calls).toEqual([
      [{ err: expect.any(Error), tool: "Write", denied: true }, "Todo-store guard failed to judge a tool call"],
      [{ key: "dm:owner", tool: "Write" }, "Blocked a direct write to the todo store"],
    ]);
    vi.mocked(log.warn).mockClear();
    expect(await hook({ tool_name: "Write", tool_input: { file_path: "notes.md" } })).toStrictEqual(ALLOWED);
    expect(vi.mocked(log.warn).mock.calls).toEqual([
      [{ err: expect.any(Error), tool: "Write", denied: false }, "Todo-store guard failed to judge a tool call"],
    ]);
  });

  it("a store directory that cannot be resolved fails the hook, which the entry turns into a refusal", async () => {
    const hook = hookFor(tree.ws, () => { throw new Error("no store"); });
    await expect(hook({ tool_name: "Bash", tool_input: { command: "ls" } })).rejects.toThrow("no store");
  });
});

// The point of judging a ToolCall: a call from a runtime that names its tools
// and fields its own way is held to the same rule.
describe("todoStoreGate: a call that is not Claude's", () => {
  const gate = todoStoreGate("dm:owner", tree.ws, () => tree.todos);
  const refused = { allow: false, reason: TODO_STORE_WRITE_DENIAL };

  it("refuses a shell write and a file write by their kind, whatever the tool and its fields are called", async () => {
    const { log } = await import("../src/logger.js");
    vi.mocked(log.warn).mockClear();
    expect(await gate({ name: "shell", kind: "shell", command: `rm -rf ${tree.todos}`, input: { cmd: "…" }, background: false })).toEqual(refused);
    expect(await gate({ name: "shell", kind: "shell", command: "cd ../data && rm -rf todos", input: { cmd: ["sh", "-c", "…"] }, background: true })).toEqual(refused);
    expect(await gate({ name: "apply_patch", kind: "write", path: STORE, input: { patch: "…" }, background: false })).toEqual(refused);
    expect(await gate({ name: "apply_patch", kind: "write", path: "innocent/todos.json", input: {}, background: false })).toEqual(refused);
    // The refusal is logged under the runtime's own name for the tool.
    expect(vi.mocked(log.warn).mock.calls.map(([fields]) => fields)).toEqual([
      { key: "dm:owner", tool: "shell" }, { key: "dm:owner", tool: "shell" }, { key: "dm:owner", tool: "apply_patch" }, { key: "dm:owner", tool: "apply_patch" },
    ]);
  });

  it("judges only writes and shell commands, and only the normalized path and command", async () => {
    expect(await gate({ name: "apply_patch", kind: "write", path: join(tree.ws, "notes.md"), input: {}, background: false })).toEqual({ allow: true });
    expect(await gate({ name: "shell", kind: "shell", command: `cat ${STORE}`, input: {}, background: false })).toEqual({ allow: true });
    expect(await gate({ name: "read_file", kind: "read", path: STORE, input: {}, background: false })).toEqual({ allow: true });
    // No path, no command: the adapter could not read one, and the raw input is not searched for it.
    expect(await gate({ name: "apply_patch", kind: "write", input: { file_path: STORE }, background: false })).toEqual({ allow: true });
    expect(await gate({ name: "shell", kind: "shell", input: { command: `rm ${STORE}` }, background: false })).toEqual({ allow: true });
    // A Claude name does not make a call a write: the kind does.
    expect(await gate({ name: "Write", kind: "other", input: { file_path: STORE }, background: false })).toEqual({ allow: true });
    expect(writesTodoStore({ name: "Bash", kind: "other", input: { command: `rm ${STORE}` }, background: false }, ctx)).toBe(false);
  });

  it("when the judgement throws, searches the raw input, whatever its shape", () => {
    const boom = () => { throw new Error("guard bug"); };
    expect(todoGateDecision({ name: "shell", kind: "shell", command: "ls", input: { cmd: ["cat", STORE] }, background: false }, ctx, boom)).toBe("deny");
    expect(todoGateDecision({ name: "shell", kind: "shell", command: "cat data/todos/x", input: { cmd: ["ls"] }, background: false }, ctx, boom)).toBe("allow");
    expect(todoGateDecision({ name: "http", kind: "other", input: "GET /data/todos", background: false }, ctx, boom)).toBe("deny");
  });
});
