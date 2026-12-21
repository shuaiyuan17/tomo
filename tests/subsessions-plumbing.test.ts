import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultRuntimePaths } from "../src/runtime-paths.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  isGroupSessionKey,
  isTaskSessionKey,
  parseRawSessionKey,
  privateReplyTargetFromSessionKey,
  sessionKind,
  taskIdFromSessionKey,
  taskSessionKey,
} from "../src/sessions/keys.js";
import { normalizeSendTarget } from "../src/agent/send-target.js";
import { isStorableSessionKey } from "../src/cron/scope.js";
import { isMemoryWrite, SUBSESSION_MEMORY_WRITE_DENIAL, subsessionMemoryGate, subsessionMemoryGuardHooks } from "../src/agent/subsessions/memory-guard.js";
import { log } from "../src/logger.js";
import { PendingNotesQueue } from "../src/agent/pending-notes-queue.js";
import { buildSubsessionPrompt, formatPostCompactReminder } from "../src/agent/subsessions/prompt.js";
import { SubsessionStore } from "../src/agent/subsessions/store.js";
import type { SubsessionService } from "../src/agent/subsessions/service.js";
import { subsessionHarness } from "./helpers/subsession-harness.js";
import { buildTaskOwnerTools, buildTaskSelfTools, SUBSESSION_SELF_TOOL_NAMES, SUBSESSION_TASK_TOOL_NAMES } from "../src/mcp/subsession-tools.js";
import { PROGRESS_TEXT_MAX } from "../src/agent/subsessions/types.js";
import { formatTomoEvent, isOwnerAudienceNote, markOwnerAudience } from "../src/tomo-event.js";
import { buildIdentityPrompt, buildSystemPrompt, DELEGATION_NOTE, SHELF_NOTE } from "../src/workspace/index.js";

describe("task: session keys", () => {
  it("are their own kind: not a DM, not a group, not a raw channel key", () => {
    const key = taskSessionKey("s3");
    expect(key).toBe("task:s3");
    expect(isTaskSessionKey(key)).toBe(true);
    expect(sessionKind(key)).toBe("task");
    expect(sessionKind("dm:owner")).toBe("owner-dm");
    expect(sessionKind("telegram:-100123")).toBe("group");
    expect(sessionKind("telegram:42")).toBe("raw");
    expect(parseRawSessionKey(key)).toBeUndefined();
    expect(isGroupSessionKey(key)).toBe(false);
    expect(privateReplyTargetFromSessionKey(key)).toBeUndefined();
  });

  it("carry only well-formed short ids", () => {
    expect(taskIdFromSessionKey("task:s12")).toBe("s12");
    for (const bad of ["task:", "task:s0", "task:s01", "task:x1", "task:s1:dm:owner", "dm:s1"]) {
      expect(taskIdFromSessionKey(bad)).toBeUndefined();
    }
  });

  it("are no send_message target, but are a cron delivery key", () => {
    expect(normalizeSendTarget("task:s1", undefined)).toBeNull();
    expect(isStorableSessionKey("task:s1")).toBe(true);
    expect(isStorableSessionKey("task:nope")).toBe(false);
  });
});

describe("sub-session memory guard", () => {
  const ctx = { cwd: "/ws", workspaceDir: "/ws" };
  it("denies writes to memory and the prompt files, and allows reads", () => {
    expect(isMemoryWrite("Write", { file_path: "/ws/memory/notes.md", content: "x" }, ctx)).toBe(true);
    expect(isMemoryWrite("Edit", { file_path: "/ws/SOUL.md", old_string: "a", new_string: "b" }, ctx)).toBe(true);
    expect(isMemoryWrite("Bash", { command: "echo hi >> /ws/memory/MEMORY.md" }, ctx)).toBe(true);
    expect(isMemoryWrite("Read", { file_path: "/ws/memory/notes.md" }, ctx)).toBe(false);
    expect(isMemoryWrite("Write", { file_path: "/ws/tmp/out.md", content: "x" }, ctx)).toBe(false);
  });

  it("answers the hook with a deny and a reason", async () => {
    const hooks = subsessionMemoryGuardHooks("task:s1", "/ws", "/ws");
    const deny = await hooks.PreToolUse[0].hooks[0]({ tool_name: "Write", tool_input: { file_path: "/ws/memory/a.md", content: "x" } });
    expect(deny).toMatchObject({ hookSpecificOutput: { permissionDecision: "deny" } });
    expect(await hooks.PreToolUse[0].hooks[0]({ tool_name: "Read", tool_input: { file_path: "/ws/memory/a.md" } })).toEqual({});
  });

  // The point of judging a ToolCall: a call from a runtime that names its
  // tools and fields its own way is held to the same rule.
  it("judges a call that is not Claude's by its kind, path and command", async () => {
    const warn = vi.spyOn(log, "warn").mockImplementation(() => undefined);
    const gate = subsessionMemoryGate("task:s1", "/ws", "/ws");
    const refused = { allow: false, reason: SUBSESSION_MEMORY_WRITE_DENIAL };
    expect(await gate({ name: "apply_patch", kind: "write", path: "memory/a.md", input: { patch: "…" }, background: false })).toEqual(refused);
    expect(await gate({ name: "shell", kind: "shell", command: "echo hi >> /ws/SOUL.md", input: { cmd: "…" }, background: false })).toEqual(refused);
    expect(warn.mock.calls.map(([fields]) => fields)).toEqual([{ key: "task:s1", tool: "apply_patch" }, { key: "task:s1", tool: "shell" }]);
    expect(await gate({ name: "read_file", kind: "read", path: "/ws/memory/a.md", input: {}, background: false })).toEqual({ allow: true });
    expect(await gate({ name: "shell", kind: "shell", command: "cat /ws/SOUL.md", input: {}, background: false })).toEqual({ allow: true });
    // No normalized path or command: the raw input is not searched, and a Claude name alone is not a kind.
    expect(await gate({ name: "apply_patch", kind: "write", input: { file_path: "/ws/memory/a.md" }, background: false })).toEqual({ allow: true });
    expect(await gate({ name: "Write", kind: "other", input: { file_path: "/ws/memory/a.md" }, background: false })).toEqual({ allow: true });
    // Unless the judgement throws (no cwd): then the raw input is what is searched.
    const blind = subsessionMemoryGate("task:s1", undefined as unknown as string, "/ws");
    expect(await blind({ name: "apply_patch", kind: "write", path: "notes.md", input: { patch: "*** /ws/memory/a.md" }, background: false })).toEqual(refused);
    expect(await blind({ name: "apply_patch", kind: "write", path: "notes.md", input: { patch: "*** notes.md" }, background: false })).toEqual({ allow: true });
  });

  // Answers recorded by running the hook: the outputs and log lines here must
  // never change, whatever code implements the guard.
  describe("the recorded answers", () => {
    const DENY = { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: SUBSESSION_MEMORY_WRITE_DENIAL } };
    const ALLOWED = {};
    const hookFor = (cwd: string) =>
      subsessionMemoryGuardHooks("task:s1", cwd, "/ws").PreToolUse[0].hooks[0] as unknown as (input: Record<string, unknown>) => Promise<unknown>;
    const table: Array<[label: string, input: Record<string, unknown>, expected: object]> = [
      ["Write into memory", { tool_name: "Write", tool_input: { file_path: "/ws/memory/a.md", content: "x" } }, DENY],
      ["Write into memory/projects", { tool_name: "Write", tool_input: { file_path: "/ws/memory/projects/a.md" } }, DENY],
      ["relative Write", { tool_name: "Write", tool_input: { file_path: "memory/a.md" } }, DENY],
      ["Edit of a prompt file", { tool_name: "Edit", tool_input: { file_path: "/ws/SOUL.md" } }, DENY],
      ["MultiEdit of a prompt file", { tool_name: "MultiEdit", tool_input: { file_path: "/ws/CONTINUITY.md", edits: [] } }, DENY],
      ["NotebookEdit by notebook_path", { tool_name: "NotebookEdit", tool_input: { notebook_path: "/ws/memory/n.ipynb" } }, DENY],
      ["a subagent's Write", { tool_name: "Write", tool_input: { file_path: "/ws/AGENT.md" }, agent_id: "a1", agent_type: "Explore" }, DENY],
      ["Bash append", { tool_name: "Bash", tool_input: { command: "echo hi >> /ws/memory/MEMORY.md" } }, DENY],
      ["Bash rm of the workspace", { tool_name: "Bash", tool_input: { command: "rm -rf /ws" } }, DENY],
      ["Bash sed -i", { tool_name: "Bash", tool_input: { command: "sed -i '' s/a/b/ IDENTITY.md" } }, DENY],
      ["Bash read", { tool_name: "Bash", tool_input: { command: "cat /ws/memory/MEMORY.md" } }, ALLOWED],
      ["Read", { tool_name: "Read", tool_input: { file_path: "/ws/memory/a.md" } }, ALLOWED],
      ["Write elsewhere", { tool_name: "Write", tool_input: { file_path: "/ws/tmp/out.md" } }, ALLOWED],
      ["NotebookEdit naming file_path", { tool_name: "NotebookEdit", tool_input: { file_path: "/ws/memory/a.md" } }, ALLOWED],
      ["Write, path not a string", { tool_name: "Write", tool_input: { file_path: 5 } }, ALLOWED],
      ["Write, no path", { tool_name: "Write", tool_input: {} }, ALLOWED],
      ["Write, null input", { tool_name: "Write", tool_input: null }, ALLOWED],
      ["Write, string input", { tool_name: "Write", tool_input: "/ws/memory/a.md" }, ALLOWED],
      ["Bash, command not a string", { tool_name: "Bash", tool_input: { command: 5 } }, ALLOWED],
      ["Bash, other field", { tool_name: "Bash", tool_input: { cmd: "rm -rf /ws/memory" } }, ALLOWED],
      ["Bash, null input", { tool_name: "Bash", tool_input: null }, ALLOWED],
      ["Bash, no input", { tool_name: "Bash" }, ALLOWED],
      ["a tool that is not Bash, with a command", { tool_name: "Shell", tool_input: { command: "rm -rf /ws/memory" } }, ALLOWED],
      ["an MCP tool naming memory", { tool_name: "mcp__fs__write_file", tool_input: { file_path: "/ws/memory/a.md" } }, ALLOWED],
      ["the memory tool itself", { tool_name: "mcp__tomo-internal__memory_write", tool_input: { path: "projects/a.md" } }, ALLOWED],
    ];

    it("answers every call as before, and logs a refusal the same way", async () => {
      const warn = vi.spyOn(log, "warn").mockImplementation(() => undefined);
      const hook = hookFor("/ws");
      for (const [label, input, expected] of table) {
        warn.mockClear();
        expect(await hook(input), label).toStrictEqual(expected);
        if (expected === DENY) {
          expect(warn.mock.calls, label).toEqual([[{ key: "task:s1", tool: input.tool_name }, "Blocked a sub-session's write to memory or a prompt file"]]);
        } else {
          expect(warn, label).not.toHaveBeenCalled();
        }
      }
    });

    it("when the judgement throws, denies only a call whose input names a protected path", async () => {
      const warn = vi.spyOn(log, "warn").mockImplementation(() => undefined);
      // No cwd: resolving a relative path throws inside the judgement.
      const hook = hookFor(undefined as unknown as string);
      expect(await hook({ tool_name: "Write", tool_input: { file_path: "workspace/memory/a.md" } })).toStrictEqual(DENY);
      expect(warn.mock.calls).toEqual([
        [{ err: expect.any(Error), key: "task:s1", tool: "Write", denied: true }, "Sub-session memory guard failed to judge a tool call"],
        [{ key: "task:s1", tool: "Write" }, "Blocked a sub-session's write to memory or a prompt file"],
      ]);
      warn.mockClear();
      expect(await hook({ tool_name: "Write", tool_input: { file_path: "notes.md" } })).toStrictEqual(ALLOWED);
      expect(warn.mock.calls).toEqual([
        [{ err: expect.any(Error), key: "task:s1", tool: "Write", denied: false }, "Sub-session memory guard failed to judge a tool call"],
      ]);
      expect(subsessionMemoryGuardHooks("task:s1", "/ws", "/ws").PreToolUse[0].onFailure).toBe("block");
    });
  });
});

describe("pending notes: sub-session reports", () => {
  const memoryStore = () => {
    const data = new Map<string, string[]>();
    return { getPendingNotes: (k: string) => [...(data.get(k) ?? [])], setPendingNotes: (k: string, n: string[]) => { data.set(k, [...n]); } };
  };

  it("a report note is pinned: the note cap never drops it", () => {
    const q = new PendingNotesQueue(memoryStore() as never);
    const report = formatTomoEvent("subsession-report", "the report", { name: "s1" });
    q.queueNote("dm:owner", report);
    for (let i = 0; i < 40; i++) q.queueNote("dm:owner", formatTomoEvent("note", `filler ${i}`));
    expect(q.peekNotes("dm:owner")).toContain(report);
  });

  it("a failed task's handback note is pinned too", () => {
    const q = new PendingNotesQueue(memoryStore() as never);
    const handback = formatTomoEvent("subsession-handback", "1. the owner's message", { name: "s1" });
    q.queueNote("dm:owner", handback);
    for (let i = 0; i < 40; i++) q.queueNote("dm:owner", formatTomoEvent("note", `filler ${i}`));
    expect(q.peekNotes("dm:owner")).toContain(handback);
  });

  it("hasNote sees queued and in-flight notes", () => {
    const q = new PendingNotesQueue(memoryStore() as never);
    q.queueNote("dm:owner", "marker-a");
    expect(q.hasNote("dm:owner", (n) => n.includes("marker-a"))).toBe(true);
    q.drain("dm:owner");
    expect(q.hasNote("dm:owner", (n) => n.includes("marker-a"))).toBe(true);
    expect(q.hasNote("dm:owner", (n) => n.includes("marker-b"))).toBe(false);
  });

  it("a note marked for the owner is held back from a turn that is not the owner's own", () => {
    const store = memoryStore();
    const q = new PendingNotesQueue(store as never);
    const report = markOwnerAudience(formatTomoEvent("subsession-report", "private task text", { name: "s1" }));
    const plain = formatTomoEvent("note", "anyone may see this");
    q.queueNote("dm:owner", report);
    q.queueNote("dm:owner", plain);
    const groupPrefix = q.drain("dm:owner", { holdOwnerAudience: true });
    expect(groupPrefix).toContain("anyone may see this");
    expect(groupPrefix).not.toContain("private task text");
    // Still queued (and on disk) for the owner's own next turn.
    expect(store.getPendingNotes("dm:owner").some((n) => n.includes("private task text"))).toBe(true);
    q.settle("dm:owner", groupPrefix);
    expect(q.drain("dm:owner")).toContain("private task text");
  });

  it("the owner mark survives the report's pinning and the interrupted prefix", () => {
    const report = markOwnerAudience(formatTomoEvent("subsession-report", "r", { name: "s1" }));
    expect(report.startsWith('<tomo-event type="subsession-report" name="s1"')).toBe(true);
    expect(isOwnerAudienceNote(report)).toBe(true);
    expect(markOwnerAudience(report)).toBe(report);
    expect(isOwnerAudienceNote(formatTomoEvent("note", 'body says audience="owner"'))).toBe(false);
  });
});

describe("sub-session prompt", () => {
  it("offers the owner-facing tools and carries no memory instructions", () => {
    const prompt = buildSubsessionPrompt({ agentName: "Tomo", ownerName: "Shuai" });
    for (const name of ["task_reply", "task_ask", "task_finish"]) expect(prompt).toContain(name);
    // One tool speaks: an answer or unprompted news.
    expect(prompt).not.toContain("task_notify");
    expect(prompt).not.toMatch(/MEMORY\.md index|memory_write/);
    expect(prompt).toContain("task_plan");
    expect(prompt).not.toContain("task_progress");
  });

  it("keeps progress out of task_reply, reminders included, and says subagents can't report for it", () => {
    const prompt = buildSubsessionPrompt({ agentName: "Tomo", ownerName: "Shuai" });
    expect(prompt).toContain("Never for progress, not even when a reminder says the owner hasn't heard from you");
    expect(prompt).toContain("at most once in 15 minutes");
    expect(prompt).toContain("Subagents you start (Agent tool) can't use the task_* tools");
  });

  it("says task_finish is refused while a message the task has not read is waiting (in the tool, where it applies)", () => {
    const finish = buildTaskSelfTools({ service: () => undefined, key: "task:s1" }).find((t) => t.name === "task_finish")!;
    expect(finish.description).toMatch(/Refused while a message you have not read yet is waiting[^\n]*next turn/);
  });
});

describe("sub-session tools", () => {
  let dir = "";
  afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); dir = ""; vi.restoreAllMocks(); });

  function service(): SubsessionService {
    dir = mkdtempSync(join(tmpdir(), "tomo-subtools-"));
    const svc = subsessionHarness({
      path: join(dir, "t.json"),
      cfg: { maxRunning: 1 },
      onTurn: () => new Promise(() => {}),
      store: new SubsessionStore(join(dir, "t.json")),
      deps: { hasSdkSession: () => false },
    }).service;
    // Recovery done (the tools work from here); dispatch stays closed.
    svc.recoverAtStartup();
    return svc;
  }
  const call = (tools: ReturnType<typeof buildTaskOwnerTools>, name: string, args: Record<string, unknown>) =>
    tools.find((t) => t.name === name)!.handler(args as never, undefined as never) as Promise<{ content: Array<{ text: string }>; isError?: boolean }>;

  it("lists the tool names once for allowedTools", () => {
    expect(new Set(SUBSESSION_TASK_TOOL_NAMES).size).toBe(SUBSESSION_TASK_TOOL_NAMES.length);
    expect(SUBSESSION_TASK_TOOL_NAMES).toContain("task_spawn");
    expect(SUBSESSION_TASK_TOOL_NAMES).toContain("task_finish");
  });

  it("a scope sees and steers only its own tasks", async () => {
    const svc = service();
    const owner = buildTaskOwnerTools({ service: () => svc, scope: () => "dm:owner" });
    const group = buildTaskOwnerTools({ service: () => svc, scope: () => "telegram:-100123" });
    const spawned = await call(owner, "task_spawn", { title: "Mine", brief: "b" });
    expect(spawned.isError).toBeUndefined();
    expect(spawned.content[0].text).toContain("s1");
    expect((await call(group, "task_status", {})).content[0].text).toBe("No sub-sessions.");
    expect((await call(group, "task_cancel", { id: "s1" })).isError).toBe(true);
    expect((await call(group, "task_message", { id: "s1", text: "hi" })).isError).toBe(true);
    expect((await call(owner, "task_status", { id: "s1" })).content[0].text).toContain("Mine");
  });

  it("task_cancel marks a reason it was given as said, and its own default as not", async () => {
    const svc = service();
    const owner = buildTaskOwnerTools({ service: () => svc, scope: () => "dm:owner" });
    await call(owner, "task_spawn", { title: "One", brief: "b" });
    await call(owner, "task_spawn", { title: "Two", brief: "b" });
    expect((await call(owner, "task_cancel", { id: "s1", reason: "not needed any more" })).isError).toBeUndefined();
    expect((await call(owner, "task_cancel", { id: "s2", reason: "  " })).isError).toBeUndefined();
    expect(svc.get("s1")!.transitions.at(-1)).toMatchObject({ to: "cancelled", reason: "not needed any more", said: true });
    expect(svc.get("s2")!.transitions.at(-1)).toMatchObject({ to: "cancelled", reason: "cancelled from the main session" });
    expect(svc.get("s2")!.transitions.at(-1)).not.toHaveProperty("said");
  });

  it("task_message attaches the owner's own messages only when asked and only when the turn has some", async () => {
    const svc = service();
    let mine: Array<{ text: string; at: number; channel: string }> = [];
    const owner = buildTaskOwnerTools({ service: () => svc, scope: () => "dm:owner", ownerMessages: () => mine });
    await call(owner, "task_spawn", { title: "Mine", brief: "b" });
    // Nothing of the owner's in this turn (a background wake): attaching is refused, nothing relayed.
    const refused = await call(owner, "task_message", { id: "s1", text: "go", attach_owner_message: true });
    expect(refused.isError).toBe(true);
    expect(refused.content[0].text).toContain("no message from the owner");
    expect(svc.get("s1")!.pendingInput).toHaveLength(0);
    // Without attaching: the main session's own note.
    expect((await call(owner, "task_message", { id: "s1", text: "a note" })).isError).toBeUndefined();
    expect(svc.get("s1")!.pendingInput.at(-1)).toMatchObject({ from: "main", words: "a note" });
    // With the owner's message in this turn: copied in as theirs, not the model's retelling.
    mine = [{ text: "ship it", at: 1, channel: "imessage" }];
    const passed = await call(owner, "task_message", { id: "s1", text: "They said ship it.", attach_owner_message: true });
    expect(passed.content[0].text).toContain("with the owner's message");
    expect(svc.get("s1")!.pendingInput.at(-1)).toMatchObject({ from: "owner", words: "ship it" });
    expect(svc.get("s1")!.pendingInput.at(-1)!.text).toContain("[1970-01-01T00:00:00.001Z · imessage] ship it");
  });

  it("task_message with no owner message attached lifts a harness pause and says so; a stop the owner made stays theirs", async () => {
    const svc = service();
    const owner = buildTaskOwnerTools({ service: () => svc, scope: () => "dm:owner", ownerMessages: () => [] });
    await call(owner, "task_spawn", { title: "Mine", brief: "b" });
    const pauseAs = (kind: "quota" | "stopped_by_owner") => {
      const store = svc["store"];
      if (store.get("s1")!.status === "queued") store.transition("s1", "start");
      store.transition("s1", "stuck", { reason: kind === "quota" ? "the weekly (all models) quota window is at 85%" : "stopped by the owner", patch: (r) => { r.pausedBy = kind === "quota" ? { kind, resetsAt: Date.now() + 3_600_000 } : { kind }; } });
    };
    pauseAs("quota");
    const lifted = await call(owner, "task_message", { id: "s1", text: "继续" });
    expect(lifted.isError).toBeUndefined();
    expect(lifted.content[0].text).toContain("Lifted s1's pause (the weekly (all models) quota window is at 85%)");
    expect(lifted.content[0].text).toContain("the main session lifted it");
    expect(lifted.content[0].text).toContain("not paused for usage again until the window that paused it resets");
    expect(svc.get("s1")).toMatchObject({ quotaPass: { until: expect.any(Number) } });
    expect(svc.get("s1")!.status).not.toBe("waiting");
    expect(svc.get("s1")!.pendingInput.at(-1)).toMatchObject({ from: "main", words: "继续" });

    pauseAs("stopped_by_owner");
    const kept = await call(owner, "task_message", { id: "s1", text: "go on" });
    expect(kept.isError).toBeUndefined();
    expect(kept.content[0].text).toContain("waits for the owner's own word");
    expect(kept.content[0].text).toContain("attach_owner_message");
    expect(svc.get("s1")).toMatchObject({ status: "waiting", waitingOn: "owner" });
  });

  it("the task_message description says a note alone lifts a harness pause", () => {
    const tool = buildTaskOwnerTools({ service: () => service(), scope: () => "dm:owner" }).find((t) => t.name === "task_message")!;
    expect(tool.description).toContain("goes on with your note alone");
    expect(tool.description).not.toContain("does not let a paused task run");
    expect(tool.description).toContain("answer to its question");
  });

  it("task_finish takes what the owner has to do; task_done clears it, only in the owning scope", async () => {
    const svc = service();
    const owner = buildTaskOwnerTools({ service: () => svc, scope: () => "dm:owner" });
    const group = buildTaskOwnerTools({ service: () => svc, scope: () => "telegram:-100123" });
    await call(owner, "task_spawn", { title: "Mine", brief: "b" });
    expect((await call(owner, "task_done", { id: "s1", report: 1 })).content[0].text).toContain("asks nothing of the owner");
    // As its first turn leaves it (dispatch is not open here, so nothing else starts it).
    svc["store"].transition("s1", "start");
    const self = buildTaskSelfTools({ service: () => svc, key: "task:s1" });
    const out = await call(self as never, "task_finish", { report: "PR #4 is open.", owner_action: "Merge PR #4" });
    expect(out.content[0].text).toContain("needing the owner");
    expect(svc.get("s1")).toMatchObject({ status: "finished", ownerAction: "Merge PR #4" });
    expect((await call(group, "task_done", { id: "s1", report: 1 })).isError).toBe(true);
    expect(svc.get("s1")?.ownerAction).toBe("Merge PR #4");
    // task_cancel agrees with /s stop: a finished task waiting on the owner is not cancelled; task_done clears it.
    const cancel = await call(owner, "task_cancel", { id: "s1" });
    expect(cancel.isError).toBe(true);
    expect(cancel.content[0].text).toContain(`task_done("s1", ${svc.get("s1")!.reportSeq})`);
    expect(svc.get("s1")).toMatchObject({ status: "finished", ownerAction: "Merge PR #4" });
    const report = svc.get("s1")!.reportSeq!;
    const done = await call(owner, "task_done", { id: "s1", report });
    expect(done.isError).toBeUndefined();
    expect(svc.get("s1")?.ownerAction).toBeUndefined();
  });

  it("task_message with the owner's message takes a task out of needing them and says so; task_needs_owner puts it back", async () => {
    const svc = service();
    const owner = buildTaskOwnerTools({ service: () => svc, scope: () => "dm:owner", ownerMessages: () => [{ at: Date.now() + 1000, channel: "telegram", text: "which one?" }] });
    const group = buildTaskOwnerTools({ service: () => svc, scope: () => "telegram:-100123" });
    await call(owner, "task_spawn", { title: "Mine", brief: "b" });
    expect((await call(owner, "task_needs_owner", { id: "s1", action: "Merge PR #4" })).content[0].text).toContain("only a finished task");
    svc["store"].transition("s1", "start");
    svc.finish("task:s1", "PR #4 is open.", "Merge PR #4");
    const out = await call(owner, "task_message", { id: "s1", text: "they ask", attach_owner_message: true });
    expect(out.content[0].text).toContain('out of "Needs you" (it asked them to: Merge PR #4)');
    expect(svc.get("s1")?.ownerAction).toBeUndefined();
    expect((await call(group, "task_needs_owner", { id: "s1", action: "Merge PR #4" })).isError).toBe(true);
    expect((await call(owner, "task_needs_owner", { id: "s1", action: "Merge PR #4" })).isError).toBeUndefined();
    expect(svc.get("s1")).toMatchObject({ status: "finished", ownerAction: "Merge PR #4" });
    // Said too when the relay interrupts a turn of the finished task.
    const relay = svc.relay.bind(svc);
    svc.relay = (...a) => ({ ...relay(...a), interrupted: true });
    const cut = await call(owner, "task_message", { id: "s1", text: "they ask", attach_owner_message: true, interrupt: true });
    expect(cut.content[0].text).toContain("was asked to stop");
    expect(cut.content[0].text).toContain('out of "Needs you"');
    expect((await call(owner, "task_needs_owner", { id: "s1", action: "Merge PR #4" })).isError).toBeUndefined();
    expect((await call(owner, "task_needs_owner", { id: "s1", action: "Merge PR #5" })).content[0].text).toContain("already needs the owner to: Merge PR #4");
  });

  it("the delegation note is in the owner's DM prompt only with sub-sessions on, never a group's (a task's: sdk-options.test)", () => {
    expect(buildSystemPrompt({ subsessions: true })).toContain(DELEGATION_NOTE);
    expect(buildIdentityPrompt({ subsessions: true })).toContain(DELEGATION_NOTE);
    expect(buildSystemPrompt({ subsessions: false })).not.toContain("task_spawn");
    expect(buildSystemPrompt({ isGroup: true, subsessions: true })).not.toContain("task_spawn");
    expect(buildIdentityPrompt({ subsessions: false })).not.toContain("task_spawn");
  });

  it("the Shelf note is in the owner's DM prompt, never a group's (a group can neither read nor write shelf/)", () => {
    // The configured workspace's shelf/, where the web process looks (not a fixed ~/.tomo path).
    const shelfDir = `${join(defaultRuntimePaths.workspaceDir, "shelf")}/`;
    expect(SHELF_NOTE).toContain(shelfDir);
    expect(SHELF_NOTE).toMatch(/self-contained \.html file/);
    expect(buildSystemPrompt({ subsessions: true })).toContain(SHELF_NOTE);
    expect(buildSystemPrompt({ subsessions: false })).toContain(SHELF_NOTE);
    expect(buildIdentityPrompt({ subsessions: false })).toContain(SHELF_NOTE);
    expect(buildSystemPrompt({ isGroup: true, subsessions: true })).not.toContain("## Shelf");
    expect(buildSystemPrompt({ isGroup: true, subsessions: true })).not.toContain("workspace/shelf/");
    expect(buildSubsessionPrompt({ agentName: "Tomo", ownerName: "Shuai" })).toContain(`${shelfDir} as one file`);
  });

  it("task_spawn's description says how to use it; when to use it is the owner prompt's DELEGATION_NOTE, said once", () => {
    const tools = buildTaskOwnerTools({ service: () => undefined, scope: () => "dm:owner" });
    const description = (tools.find((t) => t.name === "task_spawn") as { description: string }).description;
    expect(description).toContain("`brief` must say everything it needs");
    expect(description).not.toMatch(/quick question|tell the owner first|silently/);
    expect(DELEGATION_NOTE).toMatch(/Before you call `task_spawn`, tell the owner in one line what you're starting \(and why, if they didn't ask for one\), then stay free to talk/);
    expect(DELEGATION_NOTE).toMatch(/when the work will run long or the owner will likely come back to it with changes or follow-ups, and you can brief it self-contained\./);
    expect(DELEGATION_NOTE).toMatch(/Quick one-off asks stay here/);
    // A task has no memory: only work that can be briefed self-contained goes; a quick ask that grows can go later.
    expect(DELEGATION_NOTE).toMatch(/one that turns out long midway can be handed off then, with where things stand/);
    expect(DELEGATION_NOTE).toMatch(/check `task_status`: more work on an existing task goes to it with `task_message` \(with `attach_owner_message` for the owner's ask\), finished ones included/);
    expect(DELEGATION_NOTE).toMatch(/connectors or external MCP servers stays here however long it runs/);
  });

  it("refuses a turn that may not manage sub-sessions", async () => {
    const svc = service();
    const tools = buildTaskOwnerTools({ service: () => svc, scope: () => undefined });
    const out = await call(tools, "task_spawn", { title: "x", brief: "y" });
    expect(out.isError).toBe(true);
    // A summoned group's turn learns this from the refusal, not the prompt.
    expect(out.content[0].text).toMatch(/Ask the owner to ask again in private/);
  });

  it("task_ask with a message already waiting: read it at the end of the turn, or right after the call when it joins this turn", async () => {
    let joins = false;
    let result: Record<string, unknown> = { ok: true, waiting: false, via: "main" };
    const fake = { ask: async () => result, byKey: () => ({ id: "s1" }), takesMidTurnInput: () => joins } as unknown as SubsessionService;
    const self = buildTaskSelfTools({ service: () => fake, key: "task:s1" });
    expect((await call(self as never, "task_ask", { question: "Which?" })).content[0].text).toContain("does not pause: end this turn and read it.");
    joins = true;
    expect((await call(self as never, "task_ask", { question: "Which?" })).content[0].text).toContain("does not pause: it comes to you right after this call.");
    result = { ok: true, withdrawn: true };
    expect((await call(self as never, "task_ask", { question: "Which?" })).content[0].text).toContain("Not asked: a message is already waiting for you; it comes to you right after this call.");
  });

  it("task_finish refused for unread input says how many and that they come next turn", async () => {
    let joins = false;
    const fake = {
      finish: () => ({ ok: false, from: "active", refused: "x", unread: 2 }),
      byKey: () => ({ id: "s1" }),
      takesMidTurnInput: () => joins,
    } as unknown as SubsessionService;
    const self = buildTaskSelfTools({ service: () => fake, key: "task:s1" });
    const out = await call(self as never, "task_finish", { report: "done" });
    expect(out.isError).toBe(true);
    expect(out.content[0].text).toMatch(/still have 2 unread messages[^]*next turn: end this turn[^]*task_finish again/);
    // Its turn takes them at the next tool boundary: no need to end the turn.
    joins = true;
    const now = await call(self as never, "task_finish", { report: "done" });
    expect(now.content[0].text).toMatch(/still have 2 unread messages[^]*right after this call[^]*task_finish again/);
    expect(now.content[0].text).not.toContain("end this turn");
    const illegal = { finish: () => ({ ok: false, from: "cancelled" }), byKey: () => undefined } as unknown as SubsessionService;
    const other = await call(buildTaskSelfTools({ service: () => illegal, key: "task:s1" }) as never, "task_finish", { report: "done" });
    expect(other.content[0].text).toContain("this task is cancelled");
  });

  it("a task's own tools are bound to its key", async () => {
    const svc = service();
    const created = svc.spawn("dm:owner", { title: "Mine", brief: "b" });
    if (!created.ok) throw new Error(created.error);
    const self = buildTaskSelfTools({ service: () => svc, key: created.record.sessionKey });
    const other = buildTaskSelfTools({ service: () => svc, key: "task:s9" });
    expect((await call(self as never, "task_update", { line: "halfway" })).isError).toBeUndefined();
    expect(svc.get("s1")?.updates?.map((u) => u.text)).toEqual(["halfway"]);
    expect((await call(other as never, "task_update", { line: "x" })).isError).toBe(true);
  });

  it("has no task_progress: what the task is doing now is its plan step in progress", () => {
    const svc = service();
    const names = buildTaskSelfTools({ service: () => svc, key: "task:s1" }).map((t) => t.name);
    expect(names).not.toContain("task_progress");
    expect(SUBSESSION_SELF_TOOL_NAMES as readonly string[]).not.toContain("task_progress");
  });

  it("reminds the task after a compact of its plan, the steps it already filed done, and its updates", () => {
    const svc = service();
    const created = svc.spawn("dm:owner", { title: "Mine", brief: "b" });
    if (!created.ok) throw new Error(created.error);
    const record = { ...created.record, plan: [{ text: "Write tests", status: "in_progress" as const }], doneSteps: [{ at: 1, text: "Read the code", result: "found it" }], updates: [{ at: 2, text: "Chose B" }] };
    const reminder = formatPostCompactReminder(record);
    expect(reminder).toContain("[in progress] Write tests");
    expect(reminder).toContain("Read the code: found it");
    expect(reminder).toContain("Chose B");
  });

  it("the post-compact reminder quotes each message the task sent cut at 300 characters", () => {
    const svc = service();
    const created = svc.spawn("dm:owner", { title: "Mine", brief: "b" });
    if (!created.ok) throw new Error(created.error);
    const long = `${"a".repeat(299)}bcd`;
    const record = { ...created.record, sent: [{ at: 1, kind: "notify" as const, text: long, via: "main" as const }, { at: 2, kind: "notify" as const, text: "short" }] };
    const reminder = formatPostCompactReminder(record);
    expect(reminder).toContain(`(handed to the main session): ${"a".repeat(299)}…\n`);
    expect(reminder).not.toContain("bcd");
    expect(reminder).toContain("Z: short\n");
  });

  it("task_plan sets the steps ahead, files finished ones with their results, and allows one step in progress", async () => {
    const svc = service();
    const created = svc.spawn("dm:owner", { title: "Mine", brief: "b" });
    if (!created.ok) throw new Error(created.error);
    const self = buildTaskSelfTools({ service: () => svc, key: created.record.sessionKey });
    const steps = [{ step: "Read the code", status: "in_progress" }, { step: "Write tests" }];
    expect((await call(self as never, "task_plan", { steps })).isError).toBeUndefined();
    expect(svc.get("s1")?.plan).toEqual([{ text: "Read the code", status: "in_progress" }, { text: "Write tests", status: "pending" }]);
    expect((await call(self as never, "task_plan", { steps: [{ step: "Write tests", status: "in_progress" }], done: [{ step: "Read the code", result: "found it" }] })).isError).toBeUndefined();
    expect(svc.get("s1")?.plan).toEqual([{ text: "Write tests", status: "in_progress" }]);
    expect(svc.get("s1")?.doneSteps).toEqual([{ at: expect.any(Number), text: "Read the code", result: "found it" }]);
    const refused = await call(self as never, "task_plan", { steps: [{ step: "a", status: "in_progress" }, { step: "b", status: "in_progress" }] });
    expect(refused.isError).toBe(true);
    expect(svc.get("s1")?.plan).toHaveLength(1);
    // A blank step is refused, not read as clearing the plan.
    expect((await call(self as never, "task_plan", { steps: [{ step: "  " }], reason: "x" })).isError).toBe(true);
    expect(svc.get("s1")?.plan).toHaveLength(1);
    // Two steps alike are refused, saying how to tell them apart.
    const twice = await call(self as never, "task_plan", { steps: [{ step: "Write tests" }, { step: "Write tests" }], reason: "x" });
    expect(twice.isError).toBe(true);
    expect(JSON.stringify(twice.content)).toContain("its own words");
    expect(svc.get("s1")?.plan).toHaveLength(1);
    // A step longer than the limit is cut, not refused.
    expect((await call(self as never, "task_plan", { steps: [{ step: "Write tests", status: "in_progress" }, { step: "😀".repeat(200) }] })).isError).toBeUndefined();
    expect(Array.from(svc.get("s1")!.plan![1].text)).toHaveLength(120);
    await call(self as never, "task_plan", { steps: [{ step: "Write tests", status: "in_progress" }], reason: "dropped the emoji step" });
    const detail = (await call(self as never, "task_status", {})).content[0].text;
    expect(detail).toContain("[in progress] Write tests");
    expect(detail).toContain("Read the code — found it");
    // Dropping a step still ahead without a reason is refused, with a way out.
    const dropped = await call(self as never, "task_plan", { steps: [] });
    expect(dropped.isError).toBe(true);
    expect(dropped.content[0].text).toMatch(/reason/);
    // A step filed done in other words is named, so the task can tell it slipped.
    const paraphrased = await call(self as never, "task_plan", { steps: [], done: [{ step: "Wrote tests" }] });
    expect(paraphrased.isError).toBe(true);
    expect(paraphrased.content[0].text).toContain('"Write tests" is no longer in the plan and not in `done`');
    expect(paraphrased.content[0].text).toContain("in exactly these words");
    expect((await call(self as never, "task_plan", { steps: [{ step: "Write docs" }], reason: "Tests already exist" })).isError).toBeUndefined();
    expect((await call(self as never, "task_status", {})).content[0].text).toContain("Plan changed: Tests already exist");
    // An empty list clears the plan.
    await call(self as never, "task_plan", { steps: [], done: [{ step: "Write docs" }] });
    expect(svc.get("s1")?.plan).toBeUndefined();
    expect(svc.get("s1")?.doneSteps).toHaveLength(2);
  });

  it("task_update records a decision, and refuses a blank one", async () => {
    const svc = service();
    const created = svc.spawn("dm:owner", { title: "Mine", brief: "b" });
    if (!created.ok) throw new Error(created.error);
    const self = buildTaskSelfTools({ service: () => svc, key: created.record.sessionKey });
    expect((await call(self as never, "task_update", { line: "Scope: also add a plan checklist" })).isError).toBeUndefined();
    expect(svc.get("s1")?.updates).toEqual([{ at: expect.any(Number), text: "Scope: also add a plan checklist" }]);
    const blank = await call(self as never, "task_update", { line: "   " });
    expect(blank.isError).toBe(true);
    expect(svc.get("s1")?.updates).toHaveLength(1);
    expect((await call(self as never, "task_status", {})).content[0].text).toContain("Decisions and updates (newest last):");
    const other = buildTaskSelfTools({ service: () => svc, key: "task:s9" });
    expect((await call(other as never, "task_update", { line: "x" })).isError).toBe(true);
  });

  it("task_plan nudges toward task_update when steps are finished and no decision is on record", async () => {
    const svc = service();
    const created = svc.spawn("dm:owner", { title: "Mine", brief: "b" });
    if (!created.ok) throw new Error(created.error);
    const self = buildTaskSelfTools({ service: () => svc, key: created.record.sessionKey });
    const text = async (args: Record<string, unknown>) => (await call(self as never, "task_plan", args)).content[0].text;
    expect(await text({ steps: [{ step: "A", status: "in_progress" }, { step: "B" }] })).toBe("Plan saved.");
    expect(await text({ steps: [{ step: "B", status: "in_progress" }], done: [{ step: "A" }] })).toContain("record it with task_update");
    await call(self as never, "task_update", { line: "Using B: A was enough" });
    expect(await text({ steps: [], done: [{ step: "B" }] })).toBe("Plan saved.");
  });

  it("task_update keeps every line of a multi-line update, joined into one", async () => {
    const svc = service();
    const created = svc.spawn("dm:owner", { title: "Mine", brief: "b" });
    if (!created.ok) throw new Error(created.error);
    const self = buildTaskSelfTools({ service: () => svc, key: created.record.sessionKey });
    await call(self as never, "task_update", { line: "  Using the REST API, not the CLI:\r\n  - the CLI needs a login\n\n- the API is already authed  " });
    expect(svc.get("s1")?.updates?.at(-1)?.text).toBe("Using the REST API, not the CLI: - the CLI needs a login - the API is already authed");
    expect((await call(self as never, "task_update", { line: "\n \n" })).isError).toBe(true);
    await call(self as never, "task_update", { line: `${"a".repeat(PROGRESS_TEXT_MAX - 2)}\nbcd` });
    expect(svc.get("s1")?.updates?.at(-1)?.text).toBe(`${"a".repeat(PROGRESS_TEXT_MAX - 2)} b`);
    // A cut that lands on a joint leaves no trailing space, so the same update
    // sent again reads as a repeat (kept once), not as a new line.
    const atJoint = `${"c".repeat(PROGRESS_TEXT_MAX - 1)}\nd`;
    const before = svc.get("s1")!.updates!.length;
    await call(self as never, "task_update", { line: atJoint });
    await call(self as never, "task_update", { line: atJoint });
    expect(svc.get("s1")!.updates).toHaveLength(before + 1);
    expect(svc.get("s1")?.updates?.at(-1)?.text).toBe("c".repeat(PROGRESS_TEXT_MAX - 1));
    await call(self as never, "task_update", { line: "old mac\rline" });
    expect(svc.get("s1")?.updates?.at(-1)?.text).toBe("old mac line");
  });
});
