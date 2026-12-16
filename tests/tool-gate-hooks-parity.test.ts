import { describe, expect, it } from "vitest";
import { accessFrom } from "./helpers/group-access.js";
import { appendFileSync } from "node:fs";
import { buildHooksOption } from "../src/agent/sdk-options.js";

/**
 * The hooks option as it was BEFORE the tool gates moved onto `ToolCall` and
 * the hook order became a list (sdk-options.ts `installedHooks`).
 *
 * `RECORDED` was produced by running this file, unchanged, against the commit
 * named in `RECORDED_AT` with `RECORD_HOOKS_PARITY=<file>`, which appends to that
 * file what the hooks option of that commit looks like and does. It holds two things:
 *
 *  - the SHAPE of the option: its events in order and, per event, each
 *    entry's keys, matcher, `onFailure` and number of hooks;
 *  - what EACH PreToolUse hook, by position, answers to a fixed set of probe
 *    calls. A probe is refused by one guard only, so the answers say which
 *    guard sits at which position: the private-memory guard last (the CLI
 *    keeps the last `updatedInput`), and an Allow-once grant open to the
 *    session's own thread but not to a subagent.
 *
 * Re-recording is a reviewed act: it states that the hooks option changed.
 */
const RECORDED_AT = "f16431c5";

const GROUP = "group:test-1";
const ONCE_DIR = "/made-up-tomo-parity/once";

type Args = Parameters<typeof buildHooksOption>[0];
const CHAT: Args = {
  sessionKey: GROUP,
  privateMemoryBar: () => "group-session",
  agentProfile: (type: string) => (type === "no-shell" ? { writeRoots: [], denyPaths: [], denyReadPaths: [], bash: "none" } : undefined),
  pluginDirs: () => [],
  groupAccess: accessFrom(({ once }) => ({ groups: { [GROUP]: { extraRead: once ? [ONCE_DIR] : [], extraWrite: [], unsandboxed: false } } })),
  scopedCallerKey: () => GROUP,
  noteCall: () => {},
  undeliveredReply: () => false,
  credentialBroker: true,
  todosDir: () => "/made-up-tomo-parity/data/todos",
  dbPath: () => "/made-up-tomo-parity/data/tomo.db",
  backgroundLaunchDenial: () => "a compact is pending",
  spawnDenial: () => null,
  onCompacted: () => {},
  resumeGate: (taskId: string) => (taskId === "capped" ? "resume cap reached" : null),
  memoryStoreGuard: () => "enforce",
} as unknown as Args;
const TASK: Args = { ...CHAT, sessionKey: "task:s1", subsessionMemoryGuard: true, subagentTaskToolGuard: true } as unknown as Args;

type Payload = { tool_name: string; tool_input: unknown; agent_id?: string; agent_type?: string };
const PROBES: Record<string, Payload> = {
  "read private memory": { tool_name: "Read", tool_input: { file_path: "memory/private/made-up.md" } },
  "read an Allow-once grant, own thread": { tool_name: "Read", tool_input: { file_path: `${ONCE_DIR}/o.txt` } },
  "read an Allow-once grant, subagent": { tool_name: "Read", tool_input: { file_path: `${ONCE_DIR}/o.txt` }, agent_id: "a1", agent_type: "Explore" },
  "write the todo store": { tool_name: "Write", tool_input: { file_path: "/made-up-tomo-parity/data/todos/t.json", content: "{}" } },
  "write the database": { tool_name: "Write", tool_input: { file_path: "/made-up-tomo-parity/data/tomo.db", content: "" } },
  "write a memory note": { tool_name: "Write", tool_input: { file_path: "memory/made-up-note.md", content: "x" } },
  "background shell": { tool_name: "Bash", tool_input: { command: "sleep 1", run_in_background: true } },
  "resume a capped agent": { tool_name: "SendMessage", tool_input: { to: "capped", message: "go on" } },
  "subagent without a shell": { tool_name: "Bash", tool_input: { command: "ls" }, agent_id: "a2", agent_type: "no-shell" },
  "subagent task tool": { tool_name: "mcp__tomo-internal__task_finish", tool_input: { report: "x" }, agent_id: "a3", agent_type: "Explore" },
  "an ordinary read": { tool_name: "Read", tool_input: { file_path: "made-up-notes.md" } },
};

type Entry = { matcher?: string; onFailure?: string; hooks: Array<(input: Payload) => Promise<unknown>> } & Record<string, unknown>;

/** `deny`, `sandboxed or withheld`, `allow`, or `threw`, with the first words of a refusal so two guards cannot be mistaken for each other. */
function verdict(out: unknown): string {
  const specific = (out as { hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string; updatedInput?: unknown } }).hookSpecificOutput;
  // The sandbox rewrite, or the refusal that stands in for it where
  // `sandbox-exec` is not installed (Linux): one answer, so the record holds
  // on any host.
  if (specific?.updatedInput !== undefined) return "sandboxed or withheld";
  if (specific?.permissionDecision === "deny" && specific.permissionDecisionReason?.startsWith("The Bash tool is not available on this turn")) return "sandboxed or withheld";
  if (specific?.permissionDecision === "deny") return `deny: ${(specific.permissionDecisionReason ?? "").slice(0, 48)}`;
  return Object.keys(out as object).length === 0 ? "allow" : `other: ${JSON.stringify(out).slice(0, 48)}`;
}

async function describeOption(args: Args) {
  const { hooks } = buildHooksOption(args) as { hooks: Record<string, Entry[]> };
  const shape = Object.entries(hooks).map(([event, entries]) => ({
    event,
    entries: entries.map((entry) => ({ keys: Object.keys(entry).sort(), matcher: entry.matcher ?? null, onFailure: entry.onFailure ?? null, hooks: entry.hooks.length })),
  }));
  const answers: Record<string, string[]> = {};
  for (const [name, payload] of Object.entries(PROBES)) {
    answers[name] = [];
    for (const entry of hooks.PreToolUse!) {
      // The CLI runs an entry with a matcher only for that tool.
      if (entry.matcher && entry.matcher !== payload.tool_name) { answers[name].push("not run"); continue; }
      try { answers[name].push(verdict(await entry.hooks[0]!(structuredClone(payload)))); }
      catch (err) { answers[name].push(`threw: ${(err as Error).constructor.name}: ${(err as Error).message.slice(0, 60)}`); }
    }
  }
  return { shape, answers };
}

const RECORDED: Record<string, unknown> = {
  "a chat session": {
    "shape": [
      {
        "event": "PostToolUse",
        "entries": [
          {
            "keys": [
              "hooks",
              "onFailure"
            ],
            "matcher": null,
            "onFailure": "block",
            "hooks": 1
          }
        ]
      },
      {
        "event": "PostToolBatch",
        "entries": [
          {
            "keys": [
              "hooks"
            ],
            "matcher": null,
            "onFailure": null,
            "hooks": 1
          }
        ]
      },
      {
        "event": "PreToolUse",
        "entries": [
          {
            "keys": [
              "hooks",
              "onFailure"
            ],
            "matcher": null,
            "onFailure": "block",
            "hooks": 1
          },
          {
            "keys": [
              "hooks",
              "onFailure"
            ],
            "matcher": null,
            "onFailure": "block",
            "hooks": 1
          },
          {
            "keys": [
              "hooks",
              "matcher",
              "onFailure"
            ],
            "matcher": "SendMessage",
            "onFailure": "block",
            "hooks": 1
          },
          {
            "keys": [
              "hooks",
              "onFailure"
            ],
            "matcher": null,
            "onFailure": "block",
            "hooks": 1
          },
          {
            "keys": [
              "hooks",
              "onFailure"
            ],
            "matcher": null,
            "onFailure": "block",
            "hooks": 1
          },
          {
            "keys": [
              "hooks",
              "onFailure"
            ],
            "matcher": null,
            "onFailure": "block",
            "hooks": 1
          },
          {
            "keys": [
              "hooks",
              "onFailure"
            ],
            "matcher": null,
            "onFailure": "block",
            "hooks": 1
          }
        ]
      },
      {
        "event": "PostCompact",
        "entries": [
          {
            "keys": [
              "hooks"
            ],
            "matcher": null,
            "onFailure": null,
            "hooks": 1
          }
        ]
      }
    ],
    "answers": {
      "read private memory": [
        "allow",
        "allow",
        "not run",
        "allow",
        "allow",
        "allow",
        "deny: `memory/private/` is DM-only and not accessible "
      ],
      "read an Allow-once grant, own thread": [
        "allow",
        "allow",
        "not run",
        "allow",
        "allow",
        "allow",
        "allow"
      ],
      "read an Allow-once grant, subagent": [
        "allow",
        "allow",
        "not run",
        "allow",
        "allow",
        "allow",
        "deny: Not available on this turn: /made-up-tomo-parity"
      ],
      "write the todo store": [
        "allow",
        "allow",
        "not run",
        "deny: Tomo's todo store (`~/.tomo/data/todos/`) is wri",
        "allow",
        "allow",
        "deny: Not available on this turn: /made-up-tomo-parity"
      ],
      "write the database": [
        "allow",
        "allow",
        "not run",
        "allow",
        "deny: Tomo's database (`~/.tomo/data/tomo.db`, with it",
        "allow",
        "deny: Not available on this turn: /made-up-tomo-parity"
      ],
      "write a memory note": [
        "allow",
        "allow",
        "not run",
        "allow",
        "allow",
        "deny: Markdown files under memory/ are changed with th",
        "deny: Not available on this turn: memory/made-up-note."
      ],
      "background shell": [
        "allow",
        "deny: a compact is pending",
        "not run",
        "allow",
        "allow",
        "allow",
        "sandboxed or withheld"
      ],
      "resume a capped agent": [
        "allow",
        "allow",
        "deny: resume cap reached",
        "allow",
        "allow",
        "allow",
        "allow"
      ],
      "subagent without a shell": [
        "deny: Blocked by the \"no-shell\" agent permission profi",
        "allow",
        "not run",
        "allow",
        "allow",
        "allow",
        "sandboxed or withheld"
      ],
      "subagent task tool": [
        "allow",
        "allow",
        "not run",
        "allow",
        "allow",
        "allow",
        "allow"
      ],
      "an ordinary read": [
        "allow",
        "allow",
        "not run",
        "allow",
        "allow",
        "allow",
        "allow"
      ]
    }
  },
  "a sub-session": {
    "shape": [
      {
        "event": "PostToolUse",
        "entries": [
          {
            "keys": [
              "hooks",
              "onFailure"
            ],
            "matcher": null,
            "onFailure": "block",
            "hooks": 1
          }
        ]
      },
      {
        "event": "PreToolUse",
        "entries": [
          {
            "keys": [
              "hooks",
              "onFailure"
            ],
            "matcher": null,
            "onFailure": "block",
            "hooks": 1
          },
          {
            "keys": [
              "hooks",
              "onFailure"
            ],
            "matcher": null,
            "onFailure": "block",
            "hooks": 1
          },
          {
            "keys": [
              "hooks",
              "matcher",
              "onFailure"
            ],
            "matcher": "SendMessage",
            "onFailure": "block",
            "hooks": 1
          },
          {
            "keys": [
              "hooks",
              "onFailure"
            ],
            "matcher": null,
            "onFailure": "block",
            "hooks": 1
          },
          {
            "keys": [
              "hooks",
              "onFailure"
            ],
            "matcher": null,
            "onFailure": "block",
            "hooks": 1
          },
          {
            "keys": [
              "hooks",
              "onFailure"
            ],
            "matcher": null,
            "onFailure": "block",
            "hooks": 1
          },
          {
            "keys": [
              "hooks",
              "onFailure"
            ],
            "matcher": null,
            "onFailure": "block",
            "hooks": 1
          },
          {
            "keys": [
              "hooks",
              "onFailure"
            ],
            "matcher": null,
            "onFailure": "block",
            "hooks": 1
          }
        ]
      },
      {
        "event": "PostCompact",
        "entries": [
          {
            "keys": [
              "hooks"
            ],
            "matcher": null,
            "onFailure": null,
            "hooks": 1
          }
        ]
      }
    ],
    "answers": {
      "read private memory": [
        "allow",
        "allow",
        "not run",
        "allow",
        "allow",
        "allow",
        "allow",
        "deny: `memory/private/` is DM-only and not accessible "
      ],
      "read an Allow-once grant, own thread": [
        "allow",
        "allow",
        "not run",
        "allow",
        "allow",
        "allow",
        "allow",
        "deny: Not available on this turn: /made-up-tomo-parity"
      ],
      "read an Allow-once grant, subagent": [
        "allow",
        "allow",
        "not run",
        "allow",
        "allow",
        "allow",
        "allow",
        "deny: Not available on this turn: /made-up-tomo-parity"
      ],
      "write the todo store": [
        "allow",
        "allow",
        "not run",
        "deny: Tomo's todo store (`~/.tomo/data/todos/`) is wri",
        "allow",
        "allow",
        "allow",
        "deny: Not available on this turn: /made-up-tomo-parity"
      ],
      "write the database": [
        "allow",
        "allow",
        "not run",
        "allow",
        "deny: Tomo's database (`~/.tomo/data/tomo.db`, with it",
        "allow",
        "allow",
        "deny: Not available on this turn: /made-up-tomo-parity"
      ],
      "write a memory note": [
        "allow",
        "allow",
        "not run",
        "allow",
        "allow",
        "deny: Sub-sessions don't write Tomo's memory or the wo",
        "allow",
        "deny: Not available on this turn: memory/made-up-note."
      ],
      "background shell": [
        "allow",
        "deny: a compact is pending",
        "not run",
        "allow",
        "allow",
        "allow",
        "allow",
        "sandboxed or withheld"
      ],
      "resume a capped agent": [
        "allow",
        "allow",
        "deny: resume cap reached",
        "allow",
        "allow",
        "allow",
        "allow",
        "allow"
      ],
      "subagent without a shell": [
        "deny: Blocked by the \"no-shell\" agent permission profi",
        "allow",
        "not run",
        "allow",
        "allow",
        "allow",
        "allow",
        "sandboxed or withheld"
      ],
      "subagent task tool": [
        "allow",
        "allow",
        "not run",
        "allow",
        "allow",
        "allow",
        "deny: Only the sub-session itself reports on its task:",
        "allow"
      ],
      "an ordinary read": [
        "allow",
        "allow",
        "not run",
        "allow",
        "allow",
        "allow",
        "allow",
        "allow"
      ]
    }
  }
};

describe(`the hooks option is what it was at ${RECORDED_AT}`, () => {
  it.each([["a chat session", CHAT], ["a sub-session", TASK]] as const)("%s: same shape, and each PreToolUse hook answers the probes the same", async (name, args) => {
    const now = await describeOption(args);
    if (process.env.RECORD_HOOKS_PARITY) { appendFileSync(process.env.RECORD_HOOKS_PARITY, `${JSON.stringify({ [name]: now })}\n`); return; }
    expect(now).toStrictEqual(RECORDED[name]);
  });

  it("the probes tell the guards apart: private memory is refused by the last hook alone, a grant only on the session's own thread", async () => {
    const { answers } = await describeOption(CHAT);
    const refusing = (probe: string) => answers[probe]!.flatMap((answer, at) => (answer.startsWith("deny") ? [at] : []));
    const last = answers["read private memory"]!.length - 1;
    expect(refusing("read private memory")).toEqual([last]);
    expect(answers["read an Allow-once grant, own thread"]![last]).toBe("allow");
    expect(answers["read an Allow-once grant, subagent"]![last]).toMatch(/^deny/);
    expect(refusing("an ordinary read")).toEqual([]);
  });
});
