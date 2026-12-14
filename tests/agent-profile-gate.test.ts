import { describe, expect, it, vi } from "vitest";
import type { AgentProfile } from "../src/config.js";
import type { ToolCall } from "../src/runtime/tool-gate.js";

// Paths that exist on no machine: every containment answer below is lexical,
// so the recorded literals hold wherever the suite runs.
vi.mock("../src/config.js", () => ({ config: { workspaceDir: "/gate-ws" }, RESERVED_AGENT_TYPE: "(unknown)" }));
vi.mock("../src/workspace/index.js", () => ({
  MEMORY_DIR: "/gate-ws/memory",
  PRIVATE_MEMORY_DIR: "/gate-ws/memory/private",
  HOME_SCENE_DIR: "/gate-ws/home",
  PRIVATE_MEMORY_SUBDIR: "private",
}));
const logged = vi.hoisted(() => ({ calls: [] as Array<[level: string, fields: unknown, message: string]> }));
vi.mock("../src/logger.js", () => ({
  log: {
    info: vi.fn((o: unknown, m: string) => { logged.calls.push(["info", o, m]); }),
    warn: vi.fn((o: unknown, m: string) => { logged.calls.push(["warn", o, m]); }),
    error: vi.fn(), debug: vi.fn(),
  },
}));

const { agentProfileGate, agentProfileGuardHooks } = await import("../src/agent/agent-profile-guard.js");
const { claudeToolCall } = await import("../src/agent/claude-tool-call.js");

type Profile = AgentProfile;
type HookInput = { tool_name: string; tool_input: unknown; agent_id?: unknown; agent_type?: unknown };
type Hook = (input: HookInput) => Promise<unknown>;

const READONLY: Profile = {
  writeRoots: ["/gate-wt", "/gate-scratch"],
  denyPaths: ["/gate-apps", "/gate-ws/memory"],
  denyReadPaths: ["/gate-vault"],
  bash: "readonly",
};
const PROFILES: Record<string, Profile> = {
  reviewer: READONLY,
  implementer: { ...READONLY, bash: "worktree" },
  full: { ...READONLY, bash: "full" },
  nobash: { ...READONLY, bash: "none" },
  rootless: { ...READONLY, writeRoots: [] },
  // The type a subagent that reports none is looked up as. Config drops such
  // an entry; here it shows which name the lookup was asked for.
  "(unknown)": { ...READONLY, bash: "none" },
  "": { ...READONLY, bash: "none" },
};

const sub = (agent_type: string, tool_name: string, tool_input: unknown): HookInput => ({ tool_name, tool_input, agent_id: "sub-1", agent_type });
const reviewer = (tool_name: string, tool_input: unknown) => sub("reviewer", tool_name, tool_input);

/** One fresh hook per case (the warn-once set lives in it), fed the inputs in order. */
const CASES: Record<string, HookInput[]> = {
  // The main thread is never judged, an `--agent` session's included.
  "main: denied write": [{ tool_name: "Write", tool_input: { file_path: "/gate-apps/x", content: "x" } }],
  "main: bash": [{ tool_name: "Bash", tool_input: { command: "rm -rf /" } }],
  "main: agent_type without agent_id": [{ tool_name: "Write", tool_input: { file_path: "/gate-apps/x" }, agent_type: "reviewer" }],
  "main: empty agent_id": [{ tool_name: "Bash", tool_input: { command: "rm -rf /gate-apps" }, agent_id: "", agent_type: "reviewer" }],
  "main: secret": [{ tool_name: "Read", tool_input: { file_path: "/gate-vault/key" } }],

  // No profile: fail-open, one warning per type.
  "unprofiled: warns once per type": [
    sub("general-purpose", "Write", { file_path: "/gate-apps/x" }),
    sub("general-purpose", "Bash", { command: "rm -rf /gate-apps/x" }),
    sub("Explore", "Read", { file_path: "/x" }),
    sub("general-purpose", "Read", { file_path: "/gate-vault/key" }),
  ],
  "unprofiled: long bash is clipped in the audit line": [sub("general-purpose", "Bash", { command: `echo ${"a".repeat(200)}` })],
  "unprofiled: monitor is audited as bash": [sub("general-purpose", "Monitor", { command: "tail -f /var/log/x", description: "d" })],
  "no type: looked up as the reserved type": [
    { tool_name: "Bash", tool_input: { command: "ls" }, agent_id: "sub-1" },
    { tool_name: "Read", tool_input: { file_path: "/x" }, agent_id: "sub-1" },
  ],
  "null type: the reserved type too": [{ tool_name: "Bash", tool_input: { command: "ls" }, agent_id: "sub-1", agent_type: null }],
  "empty type: kept as it is": [{ tool_name: "Bash", tool_input: { command: "ls" }, agent_id: "sub-1", agent_type: "" }],

  // Write tools.
  "write: on denyPaths": [reviewer("Write", { file_path: "/gate-apps/x", content: "x" })],
  "write: outside writeRoots": [reviewer("Edit", { file_path: "/etc/hosts", old_string: "a", new_string: "b" })],
  "write: inside a writeRoot": [reviewer("MultiEdit", { file_path: "/gate-wt/src/a.ts", edits: [] })],
  "write: notebook": [reviewer("NotebookEdit", { notebook_path: "/gate-ws/memory/n.ipynb", new_source: "x" })],
  "write: the other tool's path field is not read": [reviewer("Edit", { notebook_path: "/gate-apps/n.ipynb" }), reviewer("NotebookEdit", { file_path: "/gate-apps/x" })],
  "write: a path that is not a string": [reviewer("Write", { file_path: { toString: "/gate-apps/x" } }), reviewer("Write", { file_path: 5 }), reviewer("Write", {})],
  "write: relative": [reviewer("Write", { file_path: "memory/x.md" }), reviewer("Write", { file_path: "notes/x.md" })],
  "write: no writeRoots": [sub("rootless", "Write", { file_path: "/gate-wt/x" })],
  "write: full mode has no writeRoots": [sub("full", "Write", { file_path: "/etc/hosts" }), sub("full", "Write", { file_path: "/gate-apps/x" })],
  "write: content naming a secret is not an access": [reviewer("Write", { file_path: "/gate-wt/x", content: "see /gate-vault/key" })],

  // Bash and Monitor.
  "bash: a read": [reviewer("Bash", { command: "git -C /gate-apps log --oneline | head" })],
  "bash: write verb on denyPaths": [reviewer("Bash", { command: "rm -rf /gate-apps/x" })],
  "bash: write verb outside writeRoots": [reviewer("Bash", { command: "touch /etc/marker" })],
  "bash: write verb inside": [reviewer("Bash", { command: "mkdir -p /gate-scratch/a && cp /gate-wt/a /gate-scratch/a/b" })],
  "bash: readonly needs an absolute path": [reviewer("Bash", { command: "rm -rf build" })],
  "bash: worktree takes a relative one": [sub("implementer", "Bash", { command: "rm -rf build" }), sub("implementer", "Bash", { command: "rm -rf memory" })],
  "bash: redirection": [reviewer("Bash", { command: "echo x > /etc/passwd" }), reviewer("Bash", { command: "echo x > /gate-wt/out 2> /dev/null" })],
  "bash: none": [sub("nobash", "Bash", { command: "ls" }), sub("nobash", "Monitor", { command: "ls" })],
  "bash: full": [sub("full", "Bash", { command: "rm -rf /etc/x" }), sub("full", "Bash", { command: "rm -rf /gate-apps/x" })],
  "bash: a command that is not a string": [reviewer("Bash", { command: ["rm", "-rf", "/gate-apps"] }), reviewer("Bash", {}), sub("nobash", "Bash", { command: 5 })],
  "bash: run in the background": [reviewer("Bash", { command: "rm -rf /gate-apps/x", run_in_background: true })],
  "monitor: judged as bash": [
    reviewer("Monitor", { command: "rm -rf /gate-apps/x", description: "d", timeout_ms: 1000 }),
    reviewer("Monitor", { command: "tail -f /gate-wt/log", description: "d" }),
    reviewer("Monitor", { command: 5 }),
  ],

  // The secrets list: any tool, by field name.
  "secret: read": [reviewer("Read", { file_path: "/gate-vault/key" })],
  "secret: grep and glob": [
    reviewer("Grep", { pattern: "key", path: "/gate-vault" }),
    reviewer("Grep", { pattern: "x", glob: "/gate-vault/*" }),
    reviewer("Glob", { pattern: "/gate-vault/**" }),
    reviewer("LS", { path: "/gate-ws/../gate-vault" }),
  ],
  "secret: bash": [reviewer("Bash", { command: "cat /gate-vault/key" }), reviewer("Bash", { command: "cat /gate-ws/../gate-vault/key" })],
  "secret: monitor": [reviewer("Monitor", { command: "tail -f /gate-vault/log" })],
  "secret: an MCP tool and a tool of no kind": [
    reviewer("mcp__files__read", { path: "/gate-vault/key" }),
    reviewer("mcp__shell__run", { command: "cat /gate-ws/../gate-vault/key" }),
    reviewer("WebFetch", { url: "file:///gate-vault/key" }),
    reviewer("SomethingNew", { notebook_path: "/gate-vault/n.ipynb" }),
  ],
  "secret: before the write rule, in field order": [
    reviewer("Write", { file_path: "/gate-apps/x", path: "/gate-vault/a" }),
    reviewer("Write", { command: "cat /gate-vault/b", file_path: "/gate-vault/a" }),
  ],
  "secret: empty and non-string fields are skipped": [reviewer("Read", { file_path: "", path: 5, pattern: null, glob: ["/gate-vault"], command: { c: "/gate-vault" } })],
  "secret: full mode is fenced too": [sub("full", "Bash", { command: "cat /gate-vault/key" })],

  // Inputs no tool should send.
  "malformed: null": [reviewer("Bash", null), reviewer("Write", null), reviewer("Read", null)],
  "malformed: undefined": [reviewer("Bash", undefined), reviewer("Write", undefined)],
  "malformed: a string": [reviewer("Bash", "rm -rf /gate-apps"), reviewer("Read", "/gate-vault/key"), sub("nobash", "Bash", "ls")],
  "malformed: a number": [reviewer("Bash", 5), reviewer("Write", 0)],
  "malformed: an array": [reviewer("Bash", ["rm -rf /gate-apps"]), reviewer("Write", ["/gate-apps/x"]), sub("nobash", "Bash", [])],
  "malformed: unprofiled": [sub("general-purpose", "Bash", null), sub("general-purpose", "Monitor", "tail")],
};

const DENIED = (reason: string) => ({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } });

/**
 * What the hook returned and logged BEFORE it was moved onto `ToolCall`:
 * recorded by running these cases against the old `agentProfileGuardHooks`,
 * not written by hand.
 */
const RECORDED: Record<string, { out: unknown[]; logs: unknown[] }> = {
  'main: denied write': { out: [ {} ], logs: [] },
  'main: bash': { out: [ {} ], logs: [] },
  'main: agent_type without agent_id': { out: [ {} ], logs: [] },
  'main: empty agent_id': { out: [ {} ], logs: [] },
  'main: secret': { out: [ {} ], logs: [] },
  'unprofiled: warns once per type': {
    out: [ {}, {}, {}, {} ],
    logs: [
      [
        'warn',
        { key: 'dm:owner', agentType: 'general-purpose', tool: 'Write' },
        'Subagent has no agentProfiles entry — allowing unscoped (fail-open)'
      ],
      [ 'info', { key: 'dm:owner', agentType: 'general-purpose', agentId: 'sub-1', command: 'rm -rf /gate-apps/x' }, 'Subagent Bash call' ],
      [ 'warn', { key: 'dm:owner', agentType: 'Explore', tool: 'Read' }, 'Subagent has no agentProfiles entry — allowing unscoped (fail-open)' ]
    ]
  },
  'unprofiled: long bash is clipped in the audit line': {
    out: [ {} ],
    logs: [
      [
        'info',
        {
          key: 'dm:owner',
          agentType: 'general-purpose',
          agentId: 'sub-1',
          command: 'echo aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
        },
        'Subagent Bash call'
      ],
      [
        'warn',
        { key: 'dm:owner', agentType: 'general-purpose', tool: 'Bash' },
        'Subagent has no agentProfiles entry — allowing unscoped (fail-open)'
      ]
    ]
  },
  'unprofiled: monitor is audited as bash': {
    out: [ {} ],
    logs: [
      [ 'info', { key: 'dm:owner', agentType: 'general-purpose', agentId: 'sub-1', command: 'tail -f /var/log/x' }, 'Subagent Bash call' ],
      [
        'warn',
        { key: 'dm:owner', agentType: 'general-purpose', tool: 'Monitor' },
        'Subagent has no agentProfiles entry — allowing unscoped (fail-open)'
      ]
    ]
  },
  'no type: looked up as the reserved type': {
    out: [
      {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: 'Blocked by the "(unknown)" agent permission profile: the Bash tool is not available to this agent type (bash: "none").'
        }
      },
      {}
    ],
    logs: [
      [ 'info', { key: 'dm:owner', agentType: '(unknown)', agentId: 'sub-1', command: 'ls' }, 'Subagent Bash call' ],
      [
        'warn',
        { key: 'dm:owner', agentType: '(unknown)', tool: 'Bash', reason: 'the Bash tool is not available to this agent type (bash: "none").' },
        'Blocked by agent permission profile'
      ]
    ]
  },
  'null type: the reserved type too': {
    out: [
      {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: 'Blocked by the "(unknown)" agent permission profile: the Bash tool is not available to this agent type (bash: "none").'
        }
      }
    ],
    logs: [
      [ 'info', { key: 'dm:owner', agentType: '(unknown)', agentId: 'sub-1', command: 'ls' }, 'Subagent Bash call' ],
      [
        'warn',
        { key: 'dm:owner', agentType: '(unknown)', tool: 'Bash', reason: 'the Bash tool is not available to this agent type (bash: "none").' },
        'Blocked by agent permission profile'
      ]
    ]
  },
  'empty type: kept as it is': {
    out: [
      {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: 'Blocked by the "" agent permission profile: the Bash tool is not available to this agent type (bash: "none").'
        }
      }
    ],
    logs: [
      [ 'info', { key: 'dm:owner', agentType: '', agentId: 'sub-1', command: 'ls' }, 'Subagent Bash call' ],
      [
        'warn',
        { key: 'dm:owner', agentType: '', tool: 'Bash', reason: 'the Bash tool is not available to this agent type (bash: "none").' },
        'Blocked by agent permission profile'
      ]
    ]
  },
  'write: on denyPaths': {
    out: [
      {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: 'Blocked by the "reviewer" agent permission profile: `/gate-apps/x` is on this agent\'s denyPaths (readable, but not writable by this agent).'
        }
      }
    ],
    logs: [
      [
        'warn',
        {
          key: 'dm:owner',
          agentType: 'reviewer',
          tool: 'Write',
          reason: "`/gate-apps/x` is on this agent's denyPaths (readable, but not writable by this agent)."
        },
        'Blocked by agent permission profile'
      ]
    ]
  },
  'write: outside writeRoots': {
    out: [
      {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: 'Blocked by the "reviewer" agent permission profile: `/etc/hosts` is outside this agent\'s writeRoots (/gate-wt, /gate-scratch).'
        }
      }
    ],
    logs: [
      [
        'warn',
        { key: 'dm:owner', agentType: 'reviewer', tool: 'Edit', reason: "`/etc/hosts` is outside this agent's writeRoots (/gate-wt, /gate-scratch)." },
        'Blocked by agent permission profile'
      ]
    ]
  },
  'write: inside a writeRoot': { out: [ {} ], logs: [] },
  'write: notebook': {
    out: [
      {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: 'Blocked by the "reviewer" agent permission profile: `/gate-ws/memory/n.ipynb` is on this agent\'s denyPaths (readable, but not writable by this agent).'
        }
      }
    ],
    logs: [
      [
        'warn',
        {
          key: 'dm:owner',
          agentType: 'reviewer',
          tool: 'NotebookEdit',
          reason: "`/gate-ws/memory/n.ipynb` is on this agent's denyPaths (readable, but not writable by this agent)."
        },
        'Blocked by agent permission profile'
      ]
    ]
  },
  "write: the other tool's path field is not read": { out: [ {}, {} ], logs: [] },
  'write: a path that is not a string': { out: [ {}, {}, {} ], logs: [] },
  'write: relative': {
    out: [
      {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: 'Blocked by the "reviewer" agent permission profile: `memory/x.md` is on this agent\'s denyPaths (readable, but not writable by this agent).'
        }
      },
      {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: 'Blocked by the "reviewer" agent permission profile: `notes/x.md` is outside this agent\'s writeRoots (/gate-wt, /gate-scratch).'
        }
      }
    ],
    logs: [
      [
        'warn',
        {
          key: 'dm:owner',
          agentType: 'reviewer',
          tool: 'Write',
          reason: "`memory/x.md` is on this agent's denyPaths (readable, but not writable by this agent)."
        },
        'Blocked by agent permission profile'
      ],
      [
        'warn',
        { key: 'dm:owner', agentType: 'reviewer', tool: 'Write', reason: "`notes/x.md` is outside this agent's writeRoots (/gate-wt, /gate-scratch)." },
        'Blocked by agent permission profile'
      ]
    ]
  },
  'write: no writeRoots': {
    out: [
      {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: 'Blocked by the "rootless" agent permission profile: this agent has no writeRoots, so Write is denied everywhere.'
        }
      }
    ],
    logs: [
      [
        'warn',
        { key: 'dm:owner', agentType: 'rootless', tool: 'Write', reason: 'this agent has no writeRoots, so Write is denied everywhere.' },
        'Blocked by agent permission profile'
      ]
    ]
  },
  'write: full mode has no writeRoots': {
    out: [
      {},
      {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: 'Blocked by the "full" agent permission profile: `/gate-apps/x` is on this agent\'s denyPaths (readable, but not writable by this agent).'
        }
      }
    ],
    logs: [
      [
        'warn',
        {
          key: 'dm:owner',
          agentType: 'full',
          tool: 'Write',
          reason: "`/gate-apps/x` is on this agent's denyPaths (readable, but not writable by this agent)."
        },
        'Blocked by agent permission profile'
      ]
    ]
  },
  'write: content naming a secret is not an access': { out: [ {} ], logs: [] },
  'bash: a read': {
    out: [ {} ],
    logs: [
      [ 'info', { key: 'dm:owner', agentType: 'reviewer', agentId: 'sub-1', command: 'git -C /gate-apps log --oneline | head' }, 'Subagent Bash call' ]
    ]
  },
  'bash: write verb on denyPaths': {
    out: [
      {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: 'Blocked by the "reviewer" agent permission profile: `rm` writes to `/gate-apps/x`, which is on this agent\'s denyPaths (readable, but not writable by this agent).'
        }
      }
    ],
    logs: [
      [ 'info', { key: 'dm:owner', agentType: 'reviewer', agentId: 'sub-1', command: 'rm -rf /gate-apps/x' }, 'Subagent Bash call' ],
      [
        'warn',
        {
          key: 'dm:owner',
          agentType: 'reviewer',
          tool: 'Bash',
          reason: "`rm` writes to `/gate-apps/x`, which is on this agent's denyPaths (readable, but not writable by this agent)."
        },
        'Blocked by agent permission profile'
      ]
    ]
  },
  'bash: write verb outside writeRoots': {
    out: [
      {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: 'Blocked by the "reviewer" agent permission profile: `touch` writes and `/etc/marker` is outside this agent\'s writeRoots.'
        }
      }
    ],
    logs: [
      [ 'info', { key: 'dm:owner', agentType: 'reviewer', agentId: 'sub-1', command: 'touch /etc/marker' }, 'Subagent Bash call' ],
      [
        'warn',
        { key: 'dm:owner', agentType: 'reviewer', tool: 'Bash', reason: "`touch` writes and `/etc/marker` is outside this agent's writeRoots." },
        'Blocked by agent permission profile'
      ]
    ]
  },
  'bash: write verb inside': {
    out: [ {} ],
    logs: [
      [
        'info',
        { key: 'dm:owner', agentType: 'reviewer', agentId: 'sub-1', command: 'mkdir -p /gate-scratch/a && cp /gate-wt/a /gate-scratch/a/b' },
        'Subagent Bash call'
      ]
    ]
  },
  'bash: readonly needs an absolute path': {
    out: [
      {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: 'Blocked by the "reviewer" agent permission profile: `rm` writes, and in "readonly" mode a write has to name an absolute path inside this agent\'s writeRoots (/gate-wt, /gate-scratch).'
        }
      }
    ],
    logs: [
      [ 'info', { key: 'dm:owner', agentType: 'reviewer', agentId: 'sub-1', command: 'rm -rf build' }, 'Subagent Bash call' ],
      [
        'warn',
        {
          key: 'dm:owner',
          agentType: 'reviewer',
          tool: 'Bash',
          reason: '`rm` writes, and in "readonly" mode a write has to name an absolute path inside this agent\'s writeRoots (/gate-wt, /gate-scratch).'
        },
        'Blocked by agent permission profile'
      ]
    ]
  },
  'bash: worktree takes a relative one': {
    out: [
      {},
      {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: 'Blocked by the "implementer" agent permission profile: `rm` writes to `/gate-ws/memory`, which is on this agent\'s denyPaths (readable, but not writable by this agent).'
        }
      }
    ],
    logs: [
      [ 'info', { key: 'dm:owner', agentType: 'implementer', agentId: 'sub-1', command: 'rm -rf build' }, 'Subagent Bash call' ],
      [ 'info', { key: 'dm:owner', agentType: 'implementer', agentId: 'sub-1', command: 'rm -rf memory' }, 'Subagent Bash call' ],
      [
        'warn',
        {
          key: 'dm:owner',
          agentType: 'implementer',
          tool: 'Bash',
          reason: "`rm` writes to `/gate-ws/memory`, which is on this agent's denyPaths (readable, but not writable by this agent)."
        },
        'Blocked by agent permission profile'
      ]
    ]
  },
  'bash: redirection': {
    out: [
      {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: 'Blocked by the "reviewer" agent permission profile: the redirection target `/etc/passwd` is outside this agent\'s writeRoots.'
        }
      },
      {}
    ],
    logs: [
      [ 'info', { key: 'dm:owner', agentType: 'reviewer', agentId: 'sub-1', command: 'echo x > /etc/passwd' }, 'Subagent Bash call' ],
      [
        'warn',
        { key: 'dm:owner', agentType: 'reviewer', tool: 'Bash', reason: "the redirection target `/etc/passwd` is outside this agent's writeRoots." },
        'Blocked by agent permission profile'
      ],
      [ 'info', { key: 'dm:owner', agentType: 'reviewer', agentId: 'sub-1', command: 'echo x > /gate-wt/out 2> /dev/null' }, 'Subagent Bash call' ]
    ]
  },
  'bash: none': {
    out: [
      {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: 'Blocked by the "nobash" agent permission profile: the Bash tool is not available to this agent type (bash: "none").'
        }
      },
      {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: 'Blocked by the "nobash" agent permission profile: the Bash tool is not available to this agent type (bash: "none").'
        }
      }
    ],
    logs: [
      [ 'info', { key: 'dm:owner', agentType: 'nobash', agentId: 'sub-1', command: 'ls' }, 'Subagent Bash call' ],
      [
        'warn',
        { key: 'dm:owner', agentType: 'nobash', tool: 'Bash', reason: 'the Bash tool is not available to this agent type (bash: "none").' },
        'Blocked by agent permission profile'
      ],
      [ 'info', { key: 'dm:owner', agentType: 'nobash', agentId: 'sub-1', command: 'ls' }, 'Subagent Bash call' ],
      [
        'warn',
        { key: 'dm:owner', agentType: 'nobash', tool: 'Monitor', reason: 'the Bash tool is not available to this agent type (bash: "none").' },
        'Blocked by agent permission profile'
      ]
    ]
  },
  'bash: full': {
    out: [
      {},
      {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: 'Blocked by the "full" agent permission profile: `rm` writes to `/gate-apps/x`, which is on this agent\'s denyPaths (readable, but not writable by this agent).'
        }
      }
    ],
    logs: [
      [ 'info', { key: 'dm:owner', agentType: 'full', agentId: 'sub-1', command: 'rm -rf /etc/x' }, 'Subagent Bash call' ],
      [ 'info', { key: 'dm:owner', agentType: 'full', agentId: 'sub-1', command: 'rm -rf /gate-apps/x' }, 'Subagent Bash call' ],
      [
        'warn',
        {
          key: 'dm:owner',
          agentType: 'full',
          tool: 'Bash',
          reason: "`rm` writes to `/gate-apps/x`, which is on this agent's denyPaths (readable, but not writable by this agent)."
        },
        'Blocked by agent permission profile'
      ]
    ]
  },
  'bash: a command that is not a string': {
    out: [ {}, {}, {} ],
    logs: [
      [ 'info', { key: 'dm:owner', agentType: 'reviewer', agentId: 'sub-1', command: undefined }, 'Subagent Bash call' ],
      [ 'info', { key: 'dm:owner', agentType: 'reviewer', agentId: 'sub-1', command: undefined }, 'Subagent Bash call' ],
      [ 'info', { key: 'dm:owner', agentType: 'nobash', agentId: 'sub-1', command: undefined }, 'Subagent Bash call' ]
    ]
  },
  'bash: run in the background': {
    out: [
      {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: 'Blocked by the "reviewer" agent permission profile: `rm` writes to `/gate-apps/x`, which is on this agent\'s denyPaths (readable, but not writable by this agent).'
        }
      }
    ],
    logs: [
      [ 'info', { key: 'dm:owner', agentType: 'reviewer', agentId: 'sub-1', command: 'rm -rf /gate-apps/x' }, 'Subagent Bash call' ],
      [
        'warn',
        {
          key: 'dm:owner',
          agentType: 'reviewer',
          tool: 'Bash',
          reason: "`rm` writes to `/gate-apps/x`, which is on this agent's denyPaths (readable, but not writable by this agent)."
        },
        'Blocked by agent permission profile'
      ]
    ]
  },
  'monitor: judged as bash': {
    out: [
      {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: 'Blocked by the "reviewer" agent permission profile: `rm` writes to `/gate-apps/x`, which is on this agent\'s denyPaths (readable, but not writable by this agent).'
        }
      },
      {},
      {}
    ],
    logs: [
      [ 'info', { key: 'dm:owner', agentType: 'reviewer', agentId: 'sub-1', command: 'rm -rf /gate-apps/x' }, 'Subagent Bash call' ],
      [
        'warn',
        {
          key: 'dm:owner',
          agentType: 'reviewer',
          tool: 'Monitor',
          reason: "`rm` writes to `/gate-apps/x`, which is on this agent's denyPaths (readable, but not writable by this agent)."
        },
        'Blocked by agent permission profile'
      ],
      [ 'info', { key: 'dm:owner', agentType: 'reviewer', agentId: 'sub-1', command: 'tail -f /gate-wt/log' }, 'Subagent Bash call' ],
      [ 'info', { key: 'dm:owner', agentType: 'reviewer', agentId: 'sub-1', command: undefined }, 'Subagent Bash call' ]
    ]
  },
  'secret: read': {
    out: [
      {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: 'Blocked by the "reviewer" agent permission profile: `/gate-vault` is on this agent\'s denyReadPaths, and Read\'s `file_path` names it.'
        }
      }
    ],
    logs: [
      [
        'warn',
        {
          key: 'dm:owner',
          agentType: 'reviewer',
          tool: 'Read',
          reason: "`/gate-vault` is on this agent's denyReadPaths, and Read's `file_path` names it."
        },
        'Blocked by agent permission profile'
      ]
    ]
  },
  'secret: grep and glob': {
    out: [
      {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: 'Blocked by the "reviewer" agent permission profile: `/gate-vault` is on this agent\'s denyReadPaths, and Grep\'s `path` names it.'
        }
      },
      {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: 'Blocked by the "reviewer" agent permission profile: `/gate-vault` is on this agent\'s denyReadPaths, and Grep\'s `glob` names it.'
        }
      },
      {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: 'Blocked by the "reviewer" agent permission profile: `/gate-vault` is on this agent\'s denyReadPaths, and Glob\'s `pattern` names it.'
        }
      },
      {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: 'Blocked by the "reviewer" agent permission profile: `/gate-vault` is on this agent\'s denyReadPaths, and LS\'s `path` names it.'
        }
      }
    ],
    logs: [
      [
        'warn',
        { key: 'dm:owner', agentType: 'reviewer', tool: 'Grep', reason: "`/gate-vault` is on this agent's denyReadPaths, and Grep's `path` names it." },
        'Blocked by agent permission profile'
      ],
      [
        'warn',
        { key: 'dm:owner', agentType: 'reviewer', tool: 'Grep', reason: "`/gate-vault` is on this agent's denyReadPaths, and Grep's `glob` names it." },
        'Blocked by agent permission profile'
      ],
      [
        'warn',
        {
          key: 'dm:owner',
          agentType: 'reviewer',
          tool: 'Glob',
          reason: "`/gate-vault` is on this agent's denyReadPaths, and Glob's `pattern` names it."
        },
        'Blocked by agent permission profile'
      ],
      [
        'warn',
        { key: 'dm:owner', agentType: 'reviewer', tool: 'LS', reason: "`/gate-vault` is on this agent's denyReadPaths, and LS's `path` names it." },
        'Blocked by agent permission profile'
      ]
    ]
  },
  'secret: bash': {
    out: [
      {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: 'Blocked by the "reviewer" agent permission profile: `/gate-vault` is on this agent\'s denyReadPaths, and Bash\'s `command` names it.'
        }
      },
      {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: 'Blocked by the "reviewer" agent permission profile: `/gate-vault` is on this agent\'s denyReadPaths, and Bash\'s `command` names it.'
        }
      }
    ],
    logs: [
      [ 'info', { key: 'dm:owner', agentType: 'reviewer', agentId: 'sub-1', command: 'cat /gate-vault/key' }, 'Subagent Bash call' ],
      [
        'warn',
        {
          key: 'dm:owner',
          agentType: 'reviewer',
          tool: 'Bash',
          reason: "`/gate-vault` is on this agent's denyReadPaths, and Bash's `command` names it."
        },
        'Blocked by agent permission profile'
      ],
      [ 'info', { key: 'dm:owner', agentType: 'reviewer', agentId: 'sub-1', command: 'cat /gate-ws/../gate-vault/key' }, 'Subagent Bash call' ],
      [
        'warn',
        {
          key: 'dm:owner',
          agentType: 'reviewer',
          tool: 'Bash',
          reason: "`/gate-vault` is on this agent's denyReadPaths, and Bash's `command` names it."
        },
        'Blocked by agent permission profile'
      ]
    ]
  },
  'secret: monitor': {
    out: [
      {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: 'Blocked by the "reviewer" agent permission profile: `/gate-vault` is on this agent\'s denyReadPaths, and Monitor\'s `command` names it.'
        }
      }
    ],
    logs: [
      [ 'info', { key: 'dm:owner', agentType: 'reviewer', agentId: 'sub-1', command: 'tail -f /gate-vault/log' }, 'Subagent Bash call' ],
      [
        'warn',
        {
          key: 'dm:owner',
          agentType: 'reviewer',
          tool: 'Monitor',
          reason: "`/gate-vault` is on this agent's denyReadPaths, and Monitor's `command` names it."
        },
        'Blocked by agent permission profile'
      ]
    ]
  },
  'secret: an MCP tool and a tool of no kind': {
    out: [
      {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: 'Blocked by the "reviewer" agent permission profile: `/gate-vault` is on this agent\'s denyReadPaths, and mcp__files__read\'s `path` names it.'
        }
      },
      {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: 'Blocked by the "reviewer" agent permission profile: `/gate-vault` is on this agent\'s denyReadPaths, and mcp__shell__run\'s `command` names it.'
        }
      },
      {},
      {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: 'Blocked by the "reviewer" agent permission profile: `/gate-vault` is on this agent\'s denyReadPaths, and SomethingNew\'s `notebook_path` names it.'
        }
      }
    ],
    logs: [
      [
        'warn',
        {
          key: 'dm:owner',
          agentType: 'reviewer',
          tool: 'mcp__files__read',
          reason: "`/gate-vault` is on this agent's denyReadPaths, and mcp__files__read's `path` names it."
        },
        'Blocked by agent permission profile'
      ],
      [
        'warn',
        {
          key: 'dm:owner',
          agentType: 'reviewer',
          tool: 'mcp__shell__run',
          reason: "`/gate-vault` is on this agent's denyReadPaths, and mcp__shell__run's `command` names it."
        },
        'Blocked by agent permission profile'
      ],
      [
        'warn',
        {
          key: 'dm:owner',
          agentType: 'reviewer',
          tool: 'SomethingNew',
          reason: "`/gate-vault` is on this agent's denyReadPaths, and SomethingNew's `notebook_path` names it."
        },
        'Blocked by agent permission profile'
      ]
    ]
  },
  'secret: before the write rule, in field order': {
    out: [
      {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: 'Blocked by the "reviewer" agent permission profile: `/gate-vault` is on this agent\'s denyReadPaths, and Write\'s `path` names it.'
        }
      },
      {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: 'Blocked by the "reviewer" agent permission profile: `/gate-vault` is on this agent\'s denyReadPaths, and Write\'s `file_path` names it.'
        }
      }
    ],
    logs: [
      [
        'warn',
        {
          key: 'dm:owner',
          agentType: 'reviewer',
          tool: 'Write',
          reason: "`/gate-vault` is on this agent's denyReadPaths, and Write's `path` names it."
        },
        'Blocked by agent permission profile'
      ],
      [
        'warn',
        {
          key: 'dm:owner',
          agentType: 'reviewer',
          tool: 'Write',
          reason: "`/gate-vault` is on this agent's denyReadPaths, and Write's `file_path` names it."
        },
        'Blocked by agent permission profile'
      ]
    ]
  },
  'secret: empty and non-string fields are skipped': { out: [ {} ], logs: [] },
  'secret: full mode is fenced too': {
    out: [
      {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: 'Blocked by the "full" agent permission profile: `/gate-vault` is on this agent\'s denyReadPaths, and Bash\'s `command` names it.'
        }
      }
    ],
    logs: [
      [ 'info', { key: 'dm:owner', agentType: 'full', agentId: 'sub-1', command: 'cat /gate-vault/key' }, 'Subagent Bash call' ],
      [
        'warn',
        { key: 'dm:owner', agentType: 'full', tool: 'Bash', reason: "`/gate-vault` is on this agent's denyReadPaths, and Bash's `command` names it." },
        'Blocked by agent permission profile'
      ]
    ]
  },
  'malformed: null': {
    out: [ {}, {}, {} ],
    logs: [ [ 'info', { key: 'dm:owner', agentType: 'reviewer', agentId: 'sub-1', command: undefined }, 'Subagent Bash call' ] ]
  },
  'malformed: undefined': {
    out: [ {}, {} ],
    logs: [ [ 'info', { key: 'dm:owner', agentType: 'reviewer', agentId: 'sub-1', command: undefined }, 'Subagent Bash call' ] ]
  },
  'malformed: a string': {
    out: [ {}, {}, {} ],
    logs: [
      [ 'info', { key: 'dm:owner', agentType: 'reviewer', agentId: 'sub-1', command: undefined }, 'Subagent Bash call' ],
      [ 'info', { key: 'dm:owner', agentType: 'nobash', agentId: 'sub-1', command: undefined }, 'Subagent Bash call' ]
    ]
  },
  'malformed: a number': {
    out: [ {}, {} ],
    logs: [ [ 'info', { key: 'dm:owner', agentType: 'reviewer', agentId: 'sub-1', command: undefined }, 'Subagent Bash call' ] ]
  },
  'malformed: an array': {
    out: [ {}, {}, {} ],
    logs: [
      [ 'info', { key: 'dm:owner', agentType: 'reviewer', agentId: 'sub-1', command: undefined }, 'Subagent Bash call' ],
      [ 'info', { key: 'dm:owner', agentType: 'nobash', agentId: 'sub-1', command: undefined }, 'Subagent Bash call' ]
    ]
  },
  'malformed: unprofiled': {
    out: [ {}, {} ],
    logs: [
      [ 'info', { key: 'dm:owner', agentType: 'general-purpose', agentId: 'sub-1', command: undefined }, 'Subagent Bash call' ],
      [
        'warn',
        { key: 'dm:owner', agentType: 'general-purpose', tool: 'Bash' },
        'Subagent has no agentProfiles entry — allowing unscoped (fail-open)'
      ],
      [ 'info', { key: 'dm:owner', agentType: 'general-purpose', agentId: 'sub-1', command: undefined }, 'Subagent Bash call' ]
    ]
  }
};

async function runCase(inputs: HookInput[]) {
  logged.calls.length = 0;
  const entry = agentProfileGuardHooks("dm:owner", (type) => PROFILES[type]).PreToolUse[0];
  expect(entry.onFailure).toBe("block");
  expect(entry.hooks).toHaveLength(1);
  const hook = entry.hooks[0] as unknown as Hook;
  const out: unknown[] = [];
  for (const input of inputs) out.push(await hook(input));
  return { out, logs: logged.calls.map((call) => [...call]) };
}

describe("agentProfileGuardHooks: the same outputs and log lines as before the move", () => {
  it("has a record for every case", () => {
    expect(Object.keys(RECORDED)).toEqual(Object.keys(CASES));
  });

  it.each(Object.keys(CASES))("%s", async (name) => {
    expect(await runCase(CASES[name])).toStrictEqual(RECORDED[name]);
  });

  // The one place the Claude path is not what it was. The SDK types both
  // fields as strings; the adapter refuses a payload where either is anything
  // else (claude-tool-call.ts), so the hook throws and its entry blocks the
  // call. The old code looked the raw value up as a profile key.
  it("an id or type that is not a string is refused before any profile is consulted", async () => {
    const lookup = vi.fn(() => undefined);
    const entry = agentProfileGuardHooks("dm:owner", lookup).PreToolUse[0];
    expect(entry.onFailure).toBe("block");
    const hook = entry.hooks[0] as unknown as Hook;
    await expect(hook({ tool_name: "Bash", tool_input: { command: "ls" }, agent_id: 7, agent_type: 9 })).rejects.toThrow(TypeError);
    await expect(hook({ tool_name: "Bash", tool_input: { command: "ls" }, agent_id: "a1", agent_type: 9 })).rejects.toThrow(TypeError);
    expect(lookup).not.toHaveBeenCalled();
    // The same type as a string is an ordinary profile lookup.
    const typed = agentProfileGuardHooks("dm:owner", (type) => (type === "9" ? PROFILES.nobash : undefined)).PreToolUse[0].hooks[0] as unknown as Hook;
    expect(await typed({ tool_name: "Bash", tool_input: { command: "ls" }, agent_id: "a1", agent_type: "9" }))
      .toStrictEqual(DENIED('Blocked by the "9" agent permission profile: the Bash tool is not available to this agent type (bash: "none").'));
  });
});

describe("agentProfileGate: a call that is not Claude's", () => {
  const caller = { agentId: "thread-2", agentType: "reviewer" };
  const gate = () => agentProfileGate("dm:owner", (type) => PROFILES[type]);
  const judge = (call: ToolCall) => { logged.calls.length = 0; return gate()(call); };
  const shell = (command: string, input: unknown = { cmd: command }): ToolCall => ({ name: "exec_command", input, kind: "shell", command, background: false, caller });
  const claude = (name: string, input: unknown) => judge(claudeToolCall(name, input, caller));

  it("a shell call is judged by its command, whatever the tool is called and however its input spells it", async () => {
    for (const command of ["rm -rf /gate-apps/x", "touch /etc/marker", "rm -rf build", "echo x > /etc/passwd", "git -C /gate-apps log", "mkdir -p /gate-scratch/a"]) {
      const theirs = await judge(shell(command));
      const audit = [...logged.calls[0]];
      expect(theirs, command).toStrictEqual(await claude("Bash", { command }));
      // The same audit line, and the refusal's log names the tool as its runtime does.
      expect(audit, command).toStrictEqual(logged.calls[0]);
    }
    await judge(shell("rm -rf /gate-apps/x", ["rm", "-rf", "/gate-apps/x"]));
    expect(logged.calls[1]).toMatchObject(["warn", { agentType: "reviewer", tool: "exec_command" }, "Blocked by agent permission profile"]);
    // An input that is not an object at all: the normalized command is enough.
    expect(await judge(shell("rm -rf /gate-apps/x", "rm -rf /gate-apps/x"))).toStrictEqual(await claude("Bash", { command: "rm -rf /gate-apps/x" }));
    // No command, nothing to judge: what a Claude call with a non-string command gets.
    expect(await judge({ name: "exec_command", input: { cmd: "rm -rf /gate-apps/x" }, kind: "shell", background: false, caller })).toStrictEqual({ allow: true });
  });

  it("a write call is judged by its path; only the no-writeRoots refusal names the tool", async () => {
    const write = (path: string | undefined, who = caller): ToolCall => ({ name: "apply_patch", input: "*** Update File: somewhere", kind: "write", path, background: false, caller: who });
    for (const path of ["/gate-apps/x", "/etc/hosts", "/gate-wt/src/a.ts", "memory/x.md"]) {
      expect(await judge(write(path)), path).toStrictEqual(await claude("Write", { file_path: path }));
    }
    expect(await judge(write(undefined))).toStrictEqual({ allow: true });
    expect(await judge(write("/gate-wt/x", { agentId: "t", agentType: "rootless" })))
      .toStrictEqual({ allow: false, reason: 'Blocked by the "rootless" agent permission profile: this agent has no writeRoots, so apply_patch is denied everywhere.' });
  });

  it("the secrets list reads the normalized fields too, so it holds when the input names them another way", async () => {
    const refused = (field: string, name: string) => ({ allow: false, reason: `Blocked by the "reviewer" agent permission profile: \`/gate-vault\` is on this agent's denyReadPaths, and ${name}'s \`${field}\` names it.` });
    expect(await judge(shell("cat /gate-vault/key"))).toStrictEqual(refused("command", "exec_command"));
    expect(await judge({ name: "view", input: { file: "/gate-vault/key" }, kind: "read", path: "/gate-vault/key", background: false, caller })).toStrictEqual(refused("path", "view"));
    expect(await judge({ name: "find", input: {}, kind: "glob", pattern: "/gate-vault/**", background: false, caller })).toStrictEqual(refused("pattern", "find"));
    expect(await judge({ name: "search", input: {}, kind: "grep", glob: "/gate-vault/*", background: false, caller })).toStrictEqual(refused("glob", "search"));
    expect(await judge({ name: "ls", input: null, kind: "list", path: "/gate-ws/../gate-vault", background: false, caller })).toStrictEqual(refused("path", "ls"));
    // A raw field is read first, so a call that has both is refused as it always was.
    expect(await judge({ name: "view", input: { file_path: "/gate-vault/key" }, kind: "read", path: "/gate-vault/key", background: false, caller })).toStrictEqual(refused("file_path", "view"));
  });

  it("still reads name and input: Monitor by name, and the secrets list by field name on a tool of no kind", async () => {
    // Kind `other` with a command the guard cannot see: only a tool NAMED Monitor is read as a shell.
    const other = (name: string, input: unknown): ToolCall => ({ name, input, kind: "other", background: true, caller });
    expect(await judge(other("watch", { command: "rm -rf /gate-apps/x" }))).toStrictEqual({ allow: true });
    expect(logged.calls).toEqual([]);
    expect(await judge(other("Monitor", { command: "rm -rf /gate-apps/x" }))).toMatchObject({ allow: false });
    expect(logged.calls[0][2]).toBe("Subagent Bash call");
    // A tool of no kind is scanned under the six field names and no others.
    expect(await judge(other("watch", { command: "tail -f /gate-vault/log" }))).toMatchObject({ allow: false });
    expect(await judge({ name: "mcp__files__read", input: { path: "/gate-vault/key" }, kind: "mcp", server: "files", tool: "read", background: false, caller })).toMatchObject({ allow: false });
    expect(await judge(other("watch", { cmd: "tail -f /gate-vault/log", target: "/gate-vault" }))).toStrictEqual({ allow: true });
  });

  it("the caller: an id makes it a subagent's call, a type alone does not", async () => {
    const call = (who: ToolCall["caller"]): ToolCall => ({ ...shell("rm -rf /gate-apps/x"), caller: who });
    expect(await judge(call(undefined))).toStrictEqual({ allow: true });
    expect(await judge(call({ agentType: "reviewer" }))).toStrictEqual({ allow: true });
    expect(logged.calls).toEqual([]);
    expect(await judge(call({ agentId: "t" }))).toStrictEqual({ allow: false, reason: 'Blocked by the "(unknown)" agent permission profile: the Bash tool is not available to this agent type (bash: "none").' });
    expect(await judge(call({ agentId: "t", agentType: "general-purpose" }))).toStrictEqual({ allow: true });
  });
});
