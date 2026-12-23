import { afterAll, describe, expect, it, vi } from "vitest";
import { rmSync } from "node:fs";
import type { ToolCall } from "../src/runtime/tool-gate.js";

// A real tree: the guard resolves links and asks whether a name is a folder.
// Every path in the cases is relative to the workspace or under `~`, so the
// recorded literals do not carry the temporary directory's name.
const tree = vi.hoisted(() => {
  const { mkdirSync, mkdtempSync, realpathSync } = process.getBuiltinModule("node:fs");
  const { tmpdir } = process.getBuiltinModule("node:os");
  const { join } = process.getBuiltinModule("node:path");
  const home = realpathSync(mkdtempSync(join(tmpdir(), "tomo-memory-gate-")));
  const ws = join(home, ".tomo", "workspace");
  mkdirSync(join(ws, "memory", "private"), { recursive: true });
  mkdirSync(join(ws, "memory", "incoming-files"), { recursive: true });
  mkdirSync(join(ws, "memory", "notes"), { recursive: true });
  process.env.HOME = home;
  return { home, ws, mem: join(ws, "memory") };
});
afterAll(() => rmSync(tree.home, { recursive: true, force: true }));

const logged = vi.hoisted(() => ({ calls: [] as Array<[level: string, fields: unknown, message: string]> }));
vi.mock("../src/logger.js", () => ({
  log: {
    info: vi.fn((o: unknown, m: string) => { logged.calls.push(["info", o, m]); }),
    warn: vi.fn((o: unknown, m: string) => { logged.calls.push(["warn", o, m]); }),
    error: vi.fn(), debug: vi.fn(),
  },
}));

const { memoryGuardCallTarget, memoryStoreGate, memoryStoreGuardHooks, MEMORY_STORE_WRITE_DENIAL } = await import("../src/agent/memory-store-guard.js");
const { claudeToolCall } = await import("../src/agent/claude-tool-call.js");

type Mode = "enforce" | "warn" | "off";
type HookInput = { tool_name: string; tool_input: unknown; agent_id?: unknown; agent_type?: unknown };
type Hook = (input: HookInput) => Promise<unknown>;

const SUBAGENT = { agent_id: "a1", agent_type: "memory-auditor" };
const CALLERS: Record<string, Partial<HookInput>> = {
  main: {},
  subagent: SUBAGENT,
  "subagent with no type": { agent_id: "a1" },
  "subagent with an empty type": { agent_id: "a1", agent_type: "" },
  // The session's own thread, in a session that runs as an agent type.
  "main thread of an agent session": { agent_type: "researcher" },
  "empty id": { agent_id: "", agent_type: "researcher" },
};

/** Calls judged under every mode and caller. */
const CALLS: Record<string, { tool_name: string; tool_input: unknown }> = {
  "Write a note": { tool_name: "Write", tool_input: { file_path: "memory/travel.md", content: "x" } },
  "Bash redirect into a note": { tool_name: "Bash", tool_input: { command: "echo hi >> memory/notes/a.md" } },
  "Read a note": { tool_name: "Read", tool_input: { file_path: "memory/travel.md" } },
  "null input": { tool_name: "Write", tool_input: null },
};

/** Calls judged in enforce mode, from a subagent: what counts as a direct write. */
const SHAPES: Record<string, { tool_name: string; tool_input: unknown }> = {
  "Edit under ~": { tool_name: "Edit", tool_input: { file_path: "~/.tomo/workspace/memory/MEMORY.md", old_string: "a", new_string: "b" } },
  "MultiEdit a private note": { tool_name: "MultiEdit", tool_input: { file_path: "memory/private/x.md", edits: [] } },
  "NotebookEdit names a note": { tool_name: "NotebookEdit", tool_input: { notebook_path: "memory/n.md" } },
  "NotebookEdit with a file_path": { tool_name: "NotebookEdit", tool_input: { file_path: "memory/n.md" } },
  "Edit with a notebook_path": { tool_name: "Edit", tool_input: { notebook_path: "memory/n.md" } },
  "Write case-folded": { tool_name: "Write", tool_input: { file_path: "memory/Notes/X.MD" } },
  "Write through ..": { tool_name: "Write", tool_input: { file_path: "memory/../memory/x.md" } },
  "Write into an attachment folder": { tool_name: "Write", tool_input: { file_path: "memory/incoming-files/report.md" } },
  "Write a root incoming note": { tool_name: "Write", tool_input: { file_path: "memory/incoming-summary.md" } },
  "Write a non-markdown file": { tool_name: "Write", tool_input: { file_path: "memory/notes/data.json" } },
  "Write outside memory": { tool_name: "Write", tool_input: { file_path: "notes/x.md" } },
  "Write a path that is not a string": { tool_name: "Write", tool_input: { file_path: ["memory/x.md"] } },
  "Write with no path": { tool_name: "Write", tool_input: { content: "memory/x.md" } },
  "Bash tee": { tool_name: "Bash", tool_input: { command: "echo x | tee memory/a.md" } },
  "Bash heredoc append": { tool_name: "Bash", tool_input: { command: "cat >> memory/a.md <<EOF\nrm memory/b.md\nEOF" } },
  "Bash heredoc body only": { tool_name: "Bash", tool_input: { command: "cat > /tmp/x <<EOF\nrm memory/b.md\nEOF" } },
  "Bash rm the tree": { tool_name: "Bash", tool_input: { command: "rm -rf memory" } },
  "Bash rm the workspace": { tool_name: "Bash", tool_input: { command: "rm -rf ~/.tomo/workspace" } },
  "Bash cd then write": { tool_name: "Bash", tool_input: { command: "cd memory && sed -i '' s/a/b/ notes/a.md" } },
  "Bash mv a note in": { tool_name: "Bash", tool_input: { command: "mv /tmp/a.md memory/notes" } },
  "Bash in a substitution": { tool_name: "Bash", tool_input: { command: "echo $(touch memory/a.md)" } },
  "Bash a read": { tool_name: "Bash", tool_input: { command: "cat memory/a.md | grep x" } },
  "Bash in the background": { tool_name: "Bash", tool_input: { command: "rm memory/a.md", run_in_background: true } },
  "Bash a command that is not a string": { tool_name: "Bash", tool_input: { command: ["rm", "memory/a.md"] } },
  "Bash with no command": { tool_name: "Bash", tool_input: { file_path: "memory/a.md" } },
  // Only Bash is read as a shell: Monitor's command is not judged here.
  "Monitor writing a note": { tool_name: "Monitor", tool_input: { command: "echo x > memory/a.md" } },
  "an MCP tool naming a note": { tool_name: "mcp__files__write", tool_input: { file_path: "memory/a.md", path: "memory/a.md" } },
  "Grep": { tool_name: "Grep", tool_input: { pattern: "x", path: "memory" } },
  "undefined input": { tool_name: "Bash", tool_input: undefined },
  "a string input": { tool_name: "Bash", tool_input: "rm memory/a.md" },
  "a string input to Write": { tool_name: "Write", tool_input: "memory/a.md" },
  "a number input": { tool_name: "Write", tool_input: 5 },
  "an array input": { tool_name: "Bash", tool_input: ["echo x > memory/a.md"] },
};

/** `memoryGuardCallTarget` with a judge that throws: the text-search fallback. */
const circular: Record<string, unknown> = { command: "echo > memory/a.md" };
circular.self = circular;
const FALLBACK: Record<string, [toolName: string, toolInput: unknown]> = {
  "names a memory note": ["Bash", { command: "echo > memory/a.md" }],
  "names memory by its directory": ["Write", { file_path: "<MEM>/a.md" }],
  "names no memory": ["Bash", { command: "ls /tmp" }],
  "memory but no markdown": ["Bash", { command: "ls memory/" }],
  "markdown but no memory": ["Write", { file_path: "notes/a.md" }],
  "another word ending in memory": ["Write", { file_path: "my-memory/a.md" }],
  "undefined input": ["Bash", undefined],
  "a string input": ["Bash", "echo > memory/a.md"],
  "an input JSON cannot write": ["Bash", circular],
};

const DENIED = { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: MEMORY_STORE_WRITE_DENIAL } };

/** Recorded outputs and logs from the original Claude hook, before the ToolCall migration. */
const RECORDED: Record<string, { out: unknown; logs: unknown[] }> = {
  'enforce | main | Write a note': {
    out: {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: "Markdown files under memory/ are changed with the memory tools (memory_write, memory_str_replace, memory_append, memory_move, memory_delete); people records with upsert_person. If you don't have those tools (as in a subagent), hand what should be saved back to the main conversation."
      }
    },
    logs: [ [ 'warn', { key: 'dm:owner', tool: 'Write', path: 'memory/travel.md' }, 'Blocked a direct write to memory' ] ]
  },
  'enforce | main | Bash redirect into a note': {
    out: {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: "Markdown files under memory/ are changed with the memory tools (memory_write, memory_str_replace, memory_append, memory_move, memory_delete); people records with upsert_person. If you don't have those tools (as in a subagent), hand what should be saved back to the main conversation."
      }
    },
    logs: [ [ 'warn', { key: 'dm:owner', tool: 'Bash', path: 'memory/notes/a.md' }, 'Blocked a direct write to memory' ] ]
  },
  'enforce | main | Read a note': { out: {}, logs: [] },
  'enforce | main | null input': { out: {}, logs: [] },
  'enforce | subagent | Write a note': {
    out: {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: "Markdown files under memory/ are changed with the memory tools (memory_write, memory_str_replace, memory_append, memory_move, memory_delete); people records with upsert_person. If you don't have those tools (as in a subagent), hand what should be saved back to the main conversation."
      }
    },
    logs: [ [ 'warn', { key: 'dm:owner', tool: 'Write', path: 'memory/travel.md', agentType: 'memory-auditor', agentId: 'a1' }, 'Blocked a direct write to memory' ] ]
  },
  'enforce | subagent | Bash redirect into a note': {
    out: {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: "Markdown files under memory/ are changed with the memory tools (memory_write, memory_str_replace, memory_append, memory_move, memory_delete); people records with upsert_person. If you don't have those tools (as in a subagent), hand what should be saved back to the main conversation."
      }
    },
    logs: [ [ 'warn', { key: 'dm:owner', tool: 'Bash', path: 'memory/notes/a.md', agentType: 'memory-auditor', agentId: 'a1' }, 'Blocked a direct write to memory' ] ]
  },
  'enforce | subagent | Read a note': { out: {}, logs: [] },
  'enforce | subagent | null input': { out: {}, logs: [] },
  'enforce | subagent with no type | Write a note': {
    out: {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: "Markdown files under memory/ are changed with the memory tools (memory_write, memory_str_replace, memory_append, memory_move, memory_delete); people records with upsert_person. If you don't have those tools (as in a subagent), hand what should be saved back to the main conversation."
      }
    },
    logs: [ [ 'warn', { key: 'dm:owner', tool: 'Write', path: 'memory/travel.md', agentId: 'a1' }, 'Blocked a direct write to memory' ] ]
  },
  'enforce | subagent with no type | Bash redirect into a note': {
    out: {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: "Markdown files under memory/ are changed with the memory tools (memory_write, memory_str_replace, memory_append, memory_move, memory_delete); people records with upsert_person. If you don't have those tools (as in a subagent), hand what should be saved back to the main conversation."
      }
    },
    logs: [ [ 'warn', { key: 'dm:owner', tool: 'Bash', path: 'memory/notes/a.md', agentId: 'a1' }, 'Blocked a direct write to memory' ] ]
  },
  'enforce | subagent with no type | Read a note': { out: {}, logs: [] },
  'enforce | subagent with no type | null input': { out: {}, logs: [] },
  'enforce | subagent with an empty type | Write a note': {
    out: {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: "Markdown files under memory/ are changed with the memory tools (memory_write, memory_str_replace, memory_append, memory_move, memory_delete); people records with upsert_person. If you don't have those tools (as in a subagent), hand what should be saved back to the main conversation."
      }
    },
    logs: [ [ 'warn', { key: 'dm:owner', tool: 'Write', path: 'memory/travel.md', agentId: 'a1' }, 'Blocked a direct write to memory' ] ]
  },
  'enforce | subagent with an empty type | Bash redirect into a note': {
    out: {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: "Markdown files under memory/ are changed with the memory tools (memory_write, memory_str_replace, memory_append, memory_move, memory_delete); people records with upsert_person. If you don't have those tools (as in a subagent), hand what should be saved back to the main conversation."
      }
    },
    logs: [ [ 'warn', { key: 'dm:owner', tool: 'Bash', path: 'memory/notes/a.md', agentId: 'a1' }, 'Blocked a direct write to memory' ] ]
  },
  'enforce | subagent with an empty type | Read a note': { out: {}, logs: [] },
  'enforce | subagent with an empty type | null input': { out: {}, logs: [] },
  'enforce | main thread of an agent session | Write a note': {
    out: {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: "Markdown files under memory/ are changed with the memory tools (memory_write, memory_str_replace, memory_append, memory_move, memory_delete); people records with upsert_person. If you don't have those tools (as in a subagent), hand what should be saved back to the main conversation."
      }
    },
    logs: [ [ 'warn', { key: 'dm:owner', tool: 'Write', path: 'memory/travel.md', agentType: 'researcher' }, 'Blocked a direct write to memory' ] ]
  },
  'enforce | main thread of an agent session | Bash redirect into a note': {
    out: {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: "Markdown files under memory/ are changed with the memory tools (memory_write, memory_str_replace, memory_append, memory_move, memory_delete); people records with upsert_person. If you don't have those tools (as in a subagent), hand what should be saved back to the main conversation."
      }
    },
    logs: [ [ 'warn', { key: 'dm:owner', tool: 'Bash', path: 'memory/notes/a.md', agentType: 'researcher' }, 'Blocked a direct write to memory' ] ]
  },
  'enforce | main thread of an agent session | Read a note': { out: {}, logs: [] },
  'enforce | main thread of an agent session | null input': { out: {}, logs: [] },
  'enforce | empty id | Write a note': {
    out: {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: "Markdown files under memory/ are changed with the memory tools (memory_write, memory_str_replace, memory_append, memory_move, memory_delete); people records with upsert_person. If you don't have those tools (as in a subagent), hand what should be saved back to the main conversation."
      }
    },
    logs: [ [ 'warn', { key: 'dm:owner', tool: 'Write', path: 'memory/travel.md', agentType: 'researcher' }, 'Blocked a direct write to memory' ] ]
  },
  'enforce | empty id | Bash redirect into a note': {
    out: {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: "Markdown files under memory/ are changed with the memory tools (memory_write, memory_str_replace, memory_append, memory_move, memory_delete); people records with upsert_person. If you don't have those tools (as in a subagent), hand what should be saved back to the main conversation."
      }
    },
    logs: [ [ 'warn', { key: 'dm:owner', tool: 'Bash', path: 'memory/notes/a.md', agentType: 'researcher' }, 'Blocked a direct write to memory' ] ]
  },
  'enforce | empty id | Read a note': { out: {}, logs: [] },
  'enforce | empty id | null input': { out: {}, logs: [] },
  'warn | main | Write a note': {
    out: {},
    logs: [ [ 'warn', { key: 'dm:owner', tool: 'Write', path: 'memory/travel.md' }, 'Direct write to memory (memory.storeGuard: warn, allowed)' ] ]
  },
  'warn | main | Bash redirect into a note': {
    out: {},
    logs: [ [ 'warn', { key: 'dm:owner', tool: 'Bash', path: 'memory/notes/a.md' }, 'Direct write to memory (memory.storeGuard: warn, allowed)' ] ]
  },
  'warn | main | Read a note': { out: {}, logs: [] },
  'warn | main | null input': { out: {}, logs: [] },
  'warn | subagent | Write a note': {
    out: {},
    logs: [ [ 'warn', { key: 'dm:owner', tool: 'Write', path: 'memory/travel.md', agentType: 'memory-auditor', agentId: 'a1' }, 'Direct write to memory (memory.storeGuard: warn, allowed)' ] ]
  },
  'warn | subagent | Bash redirect into a note': {
    out: {},
    logs: [ [ 'warn', { key: 'dm:owner', tool: 'Bash', path: 'memory/notes/a.md', agentType: 'memory-auditor', agentId: 'a1' }, 'Direct write to memory (memory.storeGuard: warn, allowed)' ] ]
  },
  'warn | subagent | Read a note': { out: {}, logs: [] },
  'warn | subagent | null input': { out: {}, logs: [] },
  'warn | subagent with no type | Write a note': {
    out: {},
    logs: [ [ 'warn', { key: 'dm:owner', tool: 'Write', path: 'memory/travel.md', agentId: 'a1' }, 'Direct write to memory (memory.storeGuard: warn, allowed)' ] ]
  },
  'warn | subagent with no type | Bash redirect into a note': {
    out: {},
    logs: [ [ 'warn', { key: 'dm:owner', tool: 'Bash', path: 'memory/notes/a.md', agentId: 'a1' }, 'Direct write to memory (memory.storeGuard: warn, allowed)' ] ]
  },
  'warn | subagent with no type | Read a note': { out: {}, logs: [] },
  'warn | subagent with no type | null input': { out: {}, logs: [] },
  'warn | subagent with an empty type | Write a note': {
    out: {},
    logs: [ [ 'warn', { key: 'dm:owner', tool: 'Write', path: 'memory/travel.md', agentId: 'a1' }, 'Direct write to memory (memory.storeGuard: warn, allowed)' ] ]
  },
  'warn | subagent with an empty type | Bash redirect into a note': {
    out: {},
    logs: [ [ 'warn', { key: 'dm:owner', tool: 'Bash', path: 'memory/notes/a.md', agentId: 'a1' }, 'Direct write to memory (memory.storeGuard: warn, allowed)' ] ]
  },
  'warn | subagent with an empty type | Read a note': { out: {}, logs: [] },
  'warn | subagent with an empty type | null input': { out: {}, logs: [] },
  'warn | main thread of an agent session | Write a note': {
    out: {},
    logs: [ [ 'warn', { key: 'dm:owner', tool: 'Write', path: 'memory/travel.md', agentType: 'researcher' }, 'Direct write to memory (memory.storeGuard: warn, allowed)' ] ]
  },
  'warn | main thread of an agent session | Bash redirect into a note': {
    out: {},
    logs: [ [ 'warn', { key: 'dm:owner', tool: 'Bash', path: 'memory/notes/a.md', agentType: 'researcher' }, 'Direct write to memory (memory.storeGuard: warn, allowed)' ] ]
  },
  'warn | main thread of an agent session | Read a note': { out: {}, logs: [] },
  'warn | main thread of an agent session | null input': { out: {}, logs: [] },
  'warn | empty id | Write a note': {
    out: {},
    logs: [ [ 'warn', { key: 'dm:owner', tool: 'Write', path: 'memory/travel.md', agentType: 'researcher' }, 'Direct write to memory (memory.storeGuard: warn, allowed)' ] ]
  },
  'warn | empty id | Bash redirect into a note': {
    out: {},
    logs: [ [ 'warn', { key: 'dm:owner', tool: 'Bash', path: 'memory/notes/a.md', agentType: 'researcher' }, 'Direct write to memory (memory.storeGuard: warn, allowed)' ] ]
  },
  'warn | empty id | Read a note': { out: {}, logs: [] },
  'warn | empty id | null input': { out: {}, logs: [] },
  'off | main | Write a note': { out: {}, logs: [] },
  'off | main | Bash redirect into a note': { out: {}, logs: [] },
  'off | main | Read a note': { out: {}, logs: [] },
  'off | main | null input': { out: {}, logs: [] },
  'off | subagent | Write a note': { out: {}, logs: [] },
  'off | subagent | Bash redirect into a note': { out: {}, logs: [] },
  'off | subagent | Read a note': { out: {}, logs: [] },
  'off | subagent | null input': { out: {}, logs: [] },
  'off | subagent with no type | Write a note': { out: {}, logs: [] },
  'off | subagent with no type | Bash redirect into a note': { out: {}, logs: [] },
  'off | subagent with no type | Read a note': { out: {}, logs: [] },
  'off | subagent with no type | null input': { out: {}, logs: [] },
  'off | subagent with an empty type | Write a note': { out: {}, logs: [] },
  'off | subagent with an empty type | Bash redirect into a note': { out: {}, logs: [] },
  'off | subagent with an empty type | Read a note': { out: {}, logs: [] },
  'off | subagent with an empty type | null input': { out: {}, logs: [] },
  'off | main thread of an agent session | Write a note': { out: {}, logs: [] },
  'off | main thread of an agent session | Bash redirect into a note': { out: {}, logs: [] },
  'off | main thread of an agent session | Read a note': { out: {}, logs: [] },
  'off | main thread of an agent session | null input': { out: {}, logs: [] },
  'off | empty id | Write a note': { out: {}, logs: [] },
  'off | empty id | Bash redirect into a note': { out: {}, logs: [] },
  'off | empty id | Read a note': { out: {}, logs: [] },
  'off | empty id | null input': { out: {}, logs: [] },
  'warn, barred | subagent | Write a note': {
    out: {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: "Markdown files under memory/ are changed with the memory tools (memory_write, memory_str_replace, memory_append, memory_move, memory_delete); people records with upsert_person. If you don't have those tools (as in a subagent), hand what should be saved back to the main conversation."
      }
    },
    logs: [ [ 'warn', { key: 'dm:owner', tool: 'Write', path: 'memory/travel.md', agentType: 'memory-auditor', agentId: 'a1' }, 'Blocked a direct write to memory' ] ]
  },
  'warn, barred | main | Read a note': { out: {}, logs: [] },
  'off, barred | subagent | Write a note': {
    out: {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: "Markdown files under memory/ are changed with the memory tools (memory_write, memory_str_replace, memory_append, memory_move, memory_delete); people records with upsert_person. If you don't have those tools (as in a subagent), hand what should be saved back to the main conversation."
      }
    },
    logs: [ [ 'warn', { key: 'dm:owner', tool: 'Write', path: 'memory/travel.md', agentType: 'memory-auditor', agentId: 'a1' }, 'Blocked a direct write to memory' ] ]
  },
  'off, barred | main | Read a note': { out: {}, logs: [] },
  'shape | Edit under ~': {
    out: {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: "Markdown files under memory/ are changed with the memory tools (memory_write, memory_str_replace, memory_append, memory_move, memory_delete); people records with upsert_person. If you don't have those tools (as in a subagent), hand what should be saved back to the main conversation."
      }
    },
    logs: [ [ 'warn', { key: 'dm:owner', tool: 'Edit', path: '~/.tomo/workspace/memory/MEMORY.md', agentType: 'memory-auditor', agentId: 'a1' }, 'Blocked a direct write to memory' ] ]
  },
  'shape | MultiEdit a private note': {
    out: {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: "Markdown files under memory/ are changed with the memory tools (memory_write, memory_str_replace, memory_append, memory_move, memory_delete); people records with upsert_person. If you don't have those tools (as in a subagent), hand what should be saved back to the main conversation."
      }
    },
    logs: [ [ 'warn', { key: 'dm:owner', tool: 'MultiEdit', path: 'memory/private/x.md', agentType: 'memory-auditor', agentId: 'a1' }, 'Blocked a direct write to memory' ] ]
  },
  'shape | NotebookEdit names a note': {
    out: {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: "Markdown files under memory/ are changed with the memory tools (memory_write, memory_str_replace, memory_append, memory_move, memory_delete); people records with upsert_person. If you don't have those tools (as in a subagent), hand what should be saved back to the main conversation."
      }
    },
    logs: [ [ 'warn', { key: 'dm:owner', tool: 'NotebookEdit', path: 'memory/n.md', agentType: 'memory-auditor', agentId: 'a1' }, 'Blocked a direct write to memory' ] ]
  },
  'shape | NotebookEdit with a file_path': { out: {}, logs: [] },
  'shape | Edit with a notebook_path': { out: {}, logs: [] },
  'shape | Write case-folded': {
    out: {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: "Markdown files under memory/ are changed with the memory tools (memory_write, memory_str_replace, memory_append, memory_move, memory_delete); people records with upsert_person. If you don't have those tools (as in a subagent), hand what should be saved back to the main conversation."
      }
    },
    logs: [ [ 'warn', { key: 'dm:owner', tool: 'Write', path: 'memory/Notes/X.MD', agentType: 'memory-auditor', agentId: 'a1' }, 'Blocked a direct write to memory' ] ]
  },
  'shape | Write through ..': {
    out: {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: "Markdown files under memory/ are changed with the memory tools (memory_write, memory_str_replace, memory_append, memory_move, memory_delete); people records with upsert_person. If you don't have those tools (as in a subagent), hand what should be saved back to the main conversation."
      }
    },
    logs: [ [ 'warn', { key: 'dm:owner', tool: 'Write', path: 'memory/../memory/x.md', agentType: 'memory-auditor', agentId: 'a1' }, 'Blocked a direct write to memory' ] ]
  },
  'shape | Write into an attachment folder': { out: {}, logs: [] },
  'shape | Write a root incoming note': {
    out: {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: "Markdown files under memory/ are changed with the memory tools (memory_write, memory_str_replace, memory_append, memory_move, memory_delete); people records with upsert_person. If you don't have those tools (as in a subagent), hand what should be saved back to the main conversation."
      }
    },
    logs: [ [ 'warn', { key: 'dm:owner', tool: 'Write', path: 'memory/incoming-summary.md', agentType: 'memory-auditor', agentId: 'a1' }, 'Blocked a direct write to memory' ] ]
  },
  'shape | Write a non-markdown file': { out: {}, logs: [] },
  'shape | Write outside memory': { out: {}, logs: [] },
  'shape | Write a path that is not a string': { out: {}, logs: [] },
  'shape | Write with no path': { out: {}, logs: [] },
  'shape | Bash tee': {
    out: {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: "Markdown files under memory/ are changed with the memory tools (memory_write, memory_str_replace, memory_append, memory_move, memory_delete); people records with upsert_person. If you don't have those tools (as in a subagent), hand what should be saved back to the main conversation."
      }
    },
    logs: [ [ 'warn', { key: 'dm:owner', tool: 'Bash', path: 'memory/a.md', agentType: 'memory-auditor', agentId: 'a1' }, 'Blocked a direct write to memory' ] ]
  },
  'shape | Bash heredoc append': {
    out: {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: "Markdown files under memory/ are changed with the memory tools (memory_write, memory_str_replace, memory_append, memory_move, memory_delete); people records with upsert_person. If you don't have those tools (as in a subagent), hand what should be saved back to the main conversation."
      }
    },
    logs: [ [ 'warn', { key: 'dm:owner', tool: 'Bash', path: 'memory/a.md', agentType: 'memory-auditor', agentId: 'a1' }, 'Blocked a direct write to memory' ] ]
  },
  'shape | Bash heredoc body only': { out: {}, logs: [] },
  'shape | Bash rm the tree': {
    out: {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: "Markdown files under memory/ are changed with the memory tools (memory_write, memory_str_replace, memory_append, memory_move, memory_delete); people records with upsert_person. If you don't have those tools (as in a subagent), hand what should be saved back to the main conversation."
      }
    },
    logs: [ [ 'warn', { key: 'dm:owner', tool: 'Bash', path: 'memory', agentType: 'memory-auditor', agentId: 'a1' }, 'Blocked a direct write to memory' ] ]
  },
  'shape | Bash rm the workspace': {
    out: {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: "Markdown files under memory/ are changed with the memory tools (memory_write, memory_str_replace, memory_append, memory_move, memory_delete); people records with upsert_person. If you don't have those tools (as in a subagent), hand what should be saved back to the main conversation."
      }
    },
    logs: [ [ 'warn', { key: 'dm:owner', tool: 'Bash', path: '~/.tomo/workspace', agentType: 'memory-auditor', agentId: 'a1' }, 'Blocked a direct write to memory' ] ]
  },
  'shape | Bash cd then write': {
    out: {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: "Markdown files under memory/ are changed with the memory tools (memory_write, memory_str_replace, memory_append, memory_move, memory_delete); people records with upsert_person. If you don't have those tools (as in a subagent), hand what should be saved back to the main conversation."
      }
    },
    logs: [ [ 'warn', { key: 'dm:owner', tool: 'Bash', path: 'notes/a.md', agentType: 'memory-auditor', agentId: 'a1' }, 'Blocked a direct write to memory' ] ]
  },
  'shape | Bash mv a note in': {
    out: {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: "Markdown files under memory/ are changed with the memory tools (memory_write, memory_str_replace, memory_append, memory_move, memory_delete); people records with upsert_person. If you don't have those tools (as in a subagent), hand what should be saved back to the main conversation."
      }
    },
    logs: [ [ 'warn', { key: 'dm:owner', tool: 'Bash', path: 'memory/notes', agentType: 'memory-auditor', agentId: 'a1' }, 'Blocked a direct write to memory' ] ]
  },
  'shape | Bash in a substitution': { out: {}, logs: [] },
  'shape | Bash a read': { out: {}, logs: [] },
  'shape | Bash in the background': {
    out: {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: "Markdown files under memory/ are changed with the memory tools (memory_write, memory_str_replace, memory_append, memory_move, memory_delete); people records with upsert_person. If you don't have those tools (as in a subagent), hand what should be saved back to the main conversation."
      }
    },
    logs: [ [ 'warn', { key: 'dm:owner', tool: 'Bash', path: 'memory/a.md', agentType: 'memory-auditor', agentId: 'a1' }, 'Blocked a direct write to memory' ] ]
  },
  'shape | Bash a command that is not a string': { out: {}, logs: [] },
  'shape | Bash with no command': { out: {}, logs: [] },
  'shape | Monitor writing a note': { out: {}, logs: [] },
  'shape | an MCP tool naming a note': { out: {}, logs: [] },
  'shape | Grep': { out: {}, logs: [] },
  'shape | undefined input': { out: {}, logs: [] },
  'shape | a string input': { out: {}, logs: [] },
  'shape | a string input to Write': { out: {}, logs: [] },
  'shape | a number input': { out: {}, logs: [] },
  'shape | an array input': { out: {}, logs: [] },
  'fallback | names a memory note': {
    out: '(unreadable call naming memory/)',
    logs: [ [ 'warn', { tool: 'Bash', denied: true, err: 'boom' }, 'Memory-store guard failed to judge a tool call' ] ]
  },
  'fallback | names memory by its directory': {
    out: '(unreadable call naming memory/)',
    logs: [ [ 'warn', { tool: 'Write', denied: true, err: 'boom' }, 'Memory-store guard failed to judge a tool call' ] ]
  },
  'fallback | names no memory': {
    out: null,
    logs: [ [ 'warn', { tool: 'Bash', denied: false, err: 'boom' }, 'Memory-store guard failed to judge a tool call' ] ]
  },
  'fallback | memory but no markdown': {
    out: null,
    logs: [ [ 'warn', { tool: 'Bash', denied: false, err: 'boom' }, 'Memory-store guard failed to judge a tool call' ] ]
  },
  'fallback | markdown but no memory': {
    out: null,
    logs: [ [ 'warn', { tool: 'Write', denied: false, err: 'boom' }, 'Memory-store guard failed to judge a tool call' ] ]
  },
  'fallback | another word ending in memory': {
    out: null,
    logs: [ [ 'warn', { tool: 'Write', denied: false, err: 'boom' }, 'Memory-store guard failed to judge a tool call' ] ]
  },
  'fallback | undefined input': {
    out: null,
    logs: [ [ 'warn', { tool: 'Bash', denied: false, err: 'boom' }, 'Memory-store guard failed to judge a tool call' ] ]
  },
  'fallback | a string input': {
    out: '(unreadable call naming memory/)',
    logs: [ [ 'warn', { tool: 'Bash', denied: true, err: 'boom' }, 'Memory-store guard failed to judge a tool call' ] ]
  },
  'fallback | an input JSON cannot write': {
    out: null,
    logs: [ [ 'warn', { tool: 'Bash', denied: false, err: 'boom' }, 'Memory-store guard failed to judge a tool call' ] ]
  }
};

async function runHook(mode: Mode, barred: boolean, input: HookInput) {
  logged.calls.length = 0;
  const entry = memoryStoreGuardHooks("dm:owner", tree.ws, () => tree.ws, () => mode, () => barred).PreToolUse[0];
  expect(entry.onFailure).toBe("block");
  expect(entry.hooks).toHaveLength(1);
  const out = await (entry.hooks[0] as unknown as Hook)(input);
  return { out, logs: logged.calls.map((call) => [...call]) };
}

function runFallback(toolName: string, toolInput: unknown) {
  logged.calls.length = 0;
  const input = toolInput !== null && typeof toolInput === "object" && "file_path" in toolInput && toolInput.file_path === "<MEM>/a.md" ? { file_path: `${tree.mem}/a.md` } : toolInput;
  const out = memoryGuardCallTarget(claudeToolCall(toolName, input), { cwd: tree.ws, memoryDir: tree.mem }, () => { throw new Error("boom"); });
  // The error object is logged as it is; its message is what a literal can hold.
  const logs = logged.calls.map(([level, fields, message]) => {
    const { err, ...rest } = fields as { err: Error };
    return [level, { ...rest, err: err.message }, message];
  });
  return { out, logs };
}

async function everything() {
  const all: Record<string, { out: unknown; logs: unknown[] }> = {};
  for (const mode of ["enforce", "warn", "off"] as const) {
    for (const [caller, ids] of Object.entries(CALLERS)) {
      for (const [name, call] of Object.entries(CALLS)) all[`${mode} | ${caller} | ${name}`] = await runHook(mode, false, { ...call, ...ids });
    }
  }
  for (const mode of ["warn", "off"] as const) {
    all[`${mode}, barred | subagent | Write a note`] = await runHook(mode, true, { ...CALLS["Write a note"], ...SUBAGENT });
    all[`${mode}, barred | main | Read a note`] = await runHook(mode, true, CALLS["Read a note"]);
  }
  for (const [name, call] of Object.entries(SHAPES)) all[`shape | ${name}`] = await runHook("enforce", false, { ...call, ...SUBAGENT });
  for (const [name, [toolName, toolInput]] of Object.entries(FALLBACK)) all[`fallback | ${name}`] = runFallback(toolName, toolInput);
  return all;
}

describe("memoryStoreGuardHooks: outputs and log lines", () => {
  it("equals the record, case by case", async () => {
    const now = await everything();
    expect(Object.keys(now)).toEqual(Object.keys(RECORDED));
    for (const [name, result] of Object.entries(now)) expect(result, name).toStrictEqual(RECORDED[name]);
  });

  it("the record's denial is the exported text", () => {
    expect(RECORDED["enforce | main | Write a note"].out).toStrictEqual(DENIED);
  });

  // The one place the record does not hold: the SDK types both fields as
  // strings, and the adapter refuses a payload where either is anything else
  // (claude-tool-call.ts). The hook throws and its entry blocks the call,
  // where the recorded hook judged the write and logged the raw values.
  it("an id or type that is not a string is refused by the hook entry", async () => {
    const entry = memoryStoreGuardHooks("dm:owner", tree.ws, () => tree.ws, () => "warn", () => false).PreToolUse[0];
    expect(entry.onFailure).toBe("block");
    const hook = entry.hooks[0] as unknown as (input: unknown) => Promise<unknown>;
    await expect(hook({ ...CALLS["Write a note"], agent_id: 7, agent_type: 9 })).rejects.toThrow(TypeError);
  });
});

describe("memoryStoreGate: a call that is not Claude's", () => {
  const caller = { agentId: "thread-2", agentType: "worker" };
  const judge = (call: ToolCall, mode: Mode = "enforce") => {
    logged.calls.length = 0;
    return memoryStoreGate("dm:owner", tree.ws, () => tree.ws, () => mode)(call);
  };
  const refused = { allow: false, reason: MEMORY_STORE_WRITE_DENIAL };
  const shell = (command: string | undefined, input: unknown = { cmd: command }): ToolCall => ({ name: "exec_command", input, kind: "shell", command, background: false, caller });
  const write = (path: string | undefined, input: unknown = "*** Update File"): ToolCall => ({ name: "apply_patch", input, kind: "write", path, background: false, caller });

  it("a write call is judged by its path alone", async () => {
    expect(await judge(write("memory/travel.md"))).toStrictEqual(refused);
    expect(logged.calls).toStrictEqual([["warn", { key: "dm:owner", tool: "apply_patch", path: "memory/travel.md", agentType: "worker", agentId: "thread-2" }, "Blocked a direct write to memory"]]);
    expect(await judge(write("memory/incoming-files/report.md"))).toStrictEqual({ allow: true });
    expect(await judge(write("notes/x.md"))).toStrictEqual({ allow: true });
    // No path is not a write, whatever the raw input says.
    expect(await judge(write(undefined, { file_path: "memory/travel.md" }))).toStrictEqual({ allow: true });
    expect(logged.calls).toEqual([]);
  });

  it("a shell call is judged by its command alone", async () => {
    for (const command of Object.values(SHAPES).filter((c) => c.tool_name === "Bash").map((c) => (c.tool_input as { command?: unknown } | undefined)?.command)) {
      if (typeof command !== "string") continue;
      const theirs = await judge(shell(command));
      const theirLogs = logged.calls.map(([level, fields, message]) => [level, { ...(fields as object), tool: "Bash" }, message]);
      expect(theirs, command).toStrictEqual(await judge(claudeToolCall("Bash", { command }, caller)));
      expect(theirLogs, command).toStrictEqual(logged.calls);
    }
    expect(await judge(shell(undefined, { command: "rm memory/a.md" }))).toStrictEqual({ allow: true });
  });

  it("warn allows and logs; no kind but write and shell is judged", async () => {
    expect(await judge(write("memory/travel.md"), "warn")).toStrictEqual({ allow: true });
    expect(logged.calls).toStrictEqual([["warn", { key: "dm:owner", tool: "apply_patch", path: "memory/travel.md", agentType: "worker", agentId: "thread-2" }, "Direct write to memory (memory.storeGuard: warn, allowed)"]]);
    expect(await judge(write("memory/travel.md"), "off")).toStrictEqual({ allow: true });
    // Reading is not judged, and neither is a tool of no kind: Monitor's command included.
    expect(await judge({ name: "view", input: {}, kind: "read", path: "memory/travel.md", background: false })).toStrictEqual({ allow: true });
    expect(await judge({ name: "Monitor", input: { command: "echo x > memory/a.md" }, kind: "other", background: true })).toStrictEqual({ allow: true });
  });

  it("refuses a write into the spaces' memory, or removing a folder that holds it, in every mode", async () => {
    for (const mode of ["enforce", "warn", "off"] as const) {
      expect(await judge(write("memory/private/spaces/c1/MEMORY.md"), mode), mode).toStrictEqual(refused);
      expect(await judge(write("memory/Private/Spaces/c1/notes.md"), mode), mode).toStrictEqual(refused);
      expect(await judge(shell("echo x >> memory/private/spaces/c1/MEMORY.md"), mode), mode).toStrictEqual(refused);
      expect(await judge(shell("rm -rf memory/private/spaces"), mode), mode).toStrictEqual(refused);
      expect(await judge(shell("rm -rf memory/private"), mode), mode).toStrictEqual(refused);
      // Not only the first path a command writes.
      expect(await judge(shell("mv memory/private/work.md memory/private/spaces/c1/MEMORY.md"), mode), mode).toStrictEqual(refused);
      expect(await judge(shell("echo a > memory/a.md; echo b > memory/private/spaces/c1/MEMORY.md"), mode), mode).toStrictEqual(refused);
      expect(await judge(shell("cp /tmp/a.md memory/a.md; cp /tmp/b.md memory/private/spaces/c1/MEMORY.md"), mode), mode).toStrictEqual(refused);
      expect(await judge(shell("dd if=/tmp/a of=memory/a.md; dd if=/tmp/b of=memory/private/spaces/c1/MEMORY.md"), mode), mode).toStrictEqual(refused);
    }
    // The rest of memory/ still follows the mode.
    expect(await judge(write("memory/private/travel.md"), "off")).toStrictEqual({ allow: true });
    expect(await judge(write("memory/private/spaces.md"), "off")).toStrictEqual({ allow: true });
  });

  it("the caller's type is logged with or without an id", async () => {
    await judge({ ...write("memory/travel.md"), caller: { agentType: "researcher" } });
    expect(logged.calls[0][1]).toStrictEqual({ key: "dm:owner", tool: "apply_patch", path: "memory/travel.md", agentType: "researcher" });
    await judge({ ...write("memory/travel.md"), caller: undefined });
    expect(logged.calls[0][1]).toStrictEqual({ key: "dm:owner", tool: "apply_patch", path: "memory/travel.md" });
  });

  it("when the judgement throws, the fallback searches the raw input, not the normalized fields", () => {
    const ctx = { cwd: tree.ws, memoryDir: tree.mem };
    const boom = () => { throw new Error("boom"); };
    // The raw input names a note: refused.
    expect(memoryGuardCallTarget(shell("ls", { cmd: "echo > memory/a.md" }), ctx, boom)).toBe("(unreadable call naming memory/)");
    // Only the normalized field names it and the raw input does not: let through.
    // An adapter that keeps the runtime's input on the call, as it must, never builds this.
    expect(memoryGuardCallTarget(shell("echo > memory/a.md", { cmd: "ls" }), ctx, boom)).toBeNull();
    expect(logged.calls.at(-1)).toMatchObject(["warn", { tool: "exec_command", denied: false }, "Memory-store guard failed to judge a tool call"]);
  });
});
