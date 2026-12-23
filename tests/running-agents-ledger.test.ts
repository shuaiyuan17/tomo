import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { formatInterruptedAgentsNotice, MAX_AUTO_RESUMES, resumeGate, resumeGateHooks, RunningAgentsLedger, type RunningTaskRecord } from "../src/agent/running-agents-ledger.js";
import { buildHooksOption } from "../src/agent/sdk-options.js";
import { WatchBus } from "../src/watch/bus.js";
import type { WatchTask } from "../src/watch/protocol.js";

let dir: string;
let path: string;
let clock = 1_000_000;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "ledger-")); path = join(dir, "data", "running-agents.json"); clock = 1_000_000; });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const open = (warn = vi.fn()) => new RunningAgentsLedger({ path, now: () => clock, warn });
const agent = (id: string, extra: Partial<WatchTask> = {}): WatchTask => ({
  taskId: id, taskType: "local_agent", subagentType: "general-purpose", description: `do ${id}`,
  ambient: false, background: true, startedAt: 1_000_000, ...extra,
});
const onDisk = () => JSON.parse(readFileSync(path, "utf8")) as { running: { taskId: string }[]; interrupted: { taskId: string }[] };

describe("running-agents ledger", () => {
  it("writes on every start and end, so a crash (no shutdown code) is covered", () => {
    const ledger = open();
    ledger.observe("dm:owner", [agent("a1")]);
    expect(onDisk().running.map((r) => r.taskId)).toEqual(["a1"]);
    ledger.observe("dm:owner", [agent("a1"), agent("a2")]);
    expect(onDisk().running.map((r) => r.taskId)).toEqual(["a1", "a2"]);
    // a1 finished normally: gone from disk at once.
    ledger.observe("dm:owner", [agent("a2")]);
    expect(onDisk().running.map((r) => r.taskId)).toEqual(["a2"]);
    // No shutdown, no freeze: the next process finds a2.
    const next = open();
    expect([...next.pendingBySession().get("dm:owner")!].map((r) => r.taskId)).toEqual(["a2"]);
    expect(onDisk()).toMatchObject({ running: [], interrupted: [{ taskId: "a2" }] });
  });

  it("drops stopped, completed-in-level, ambient and nested tasks", () => {
    const ledger = open();
    ledger.observe("dm:owner", [agent("s", { status: "stopped" }), agent("c", { status: "completed" }),
      agent("w", { ambient: true }), agent("n", { parentTaskId: "x" }), agent("m", { taskType: "monitor" })]);
    expect(existsSync(path) ? onDisk().running : []).toEqual([]);
  });

  it("freeze keeps what was running when shutdown closes the sessions", () => {
    const ledger = open();
    ledger.observe("dm:owner", [agent("a1")]);
    ledger.freeze();
    ledger.observe("dm:owner", []);
    expect(open().pendingBySession().get("dm:owner")?.map((r) => r.taskId)).toEqual(["a1"]);
  });

  it("acknowledging forgets the notice, so it is given once", () => {
    open().observe("dm:owner", [agent("a1")]);
    const second = open();
    second.acknowledge("dm:owner");
    expect(open().pendingBySession().size).toBe(0);
  });

  it("re-registers an agent resumed by SendMessage (a new task_started after it ended)", () => {
    const ledger = open();
    ledger.observe("dm:owner", [agent("a1", { runId: "r1" })]);
    ledger.observe("dm:owner", []);
    clock += 60_000;
    ledger.observe("dm:owner", [agent("a1", { runId: "r2", startedAt: clock })]);
    expect(onDisk().running).toMatchObject([{ taskId: "a1", startedAt: clock }]);
  });

  it("keeps sessions apart and records background commands as such", () => {
    const ledger = open();
    ledger.observe("telegram:-100", [agent("g1")]);
    ledger.observe("dm:owner", [agent("b1", { taskType: "local_bash", subagentType: undefined, description: "npm test" })]);
    const pending = open().pendingBySession();
    expect(pending.get("telegram:-100")?.map((r) => r.taskId)).toEqual(["g1"]);
    expect(pending.get("dm:owner")).toMatchObject([{ taskId: "b1", kind: "command" }]);
  });

  it("subscribes to the watch bus tasks events, `ended` included", () => {
    const bus = new WatchBus();
    const ledger = new RunningAgentsLedger({ path, now: () => clock, warn: vi.fn(), autoResume: true });
    const off = ledger.attach(bus);
    bus.publish({ type: "tasks", sessionKey: "dm:owner", tasks: [agent("a1")] });
    expect(onDisk().running.map((r) => r.taskId)).toEqual(["a1"]);

    // The CLI died (an empty snapshot): a1 now counts a resume…
    bus.publish({ type: "tasks", sessionKey: "dm:owner", tasks: [] });
    ledger.gateResume("dm:owner", "a1");
    expect(ledger.resumeCount("dm:owner", "a1")).toBe(1);
    // …until the bus reports it completed in `ended`, which clears the count.
    bus.publish({ type: "tasks", sessionKey: "dm:owner", tasks: [agent("a1")] });
    bus.publish({ type: "tasks", sessionKey: "dm:owner", tasks: [], ended: [{ taskId: "a1", status: "completed" }] });
    expect(ledger.resumeCount("dm:owner", "a1")).toBe(0);

    off();
    bus.publish({ type: "tasks", sessionKey: "dm:owner", tasks: [agent("a9")] });
    expect(onDisk().running.map((r) => r.taskId)).toEqual([]);
  });

  it("fills what a task's event leaves empty: start time from the clock, then the record's description and start", () => {
    const ledger = open();
    ledger.observe("dm:owner", [agent("a1", { startedAt: 0 })]);
    expect(onDisk().running).toMatchObject([{ taskId: "a1", startedAt: clock, description: "do a1", subagentType: "general-purpose" }]);
    const started = clock;
    clock += 5_000;
    ledger.observe("dm:owner", [agent("a1", { startedAt: 0, description: "", subagentType: undefined, toolUses: 3 })]);
    expect(onDisk().running).toEqual([expect.objectContaining({ taskId: "a1", startedAt: started, description: "do a1", subagentType: "general-purpose" })]);
  });

  it("throttles progress-only writes", () => {
    const ledger = open();
    ledger.observe("dm:owner", [agent("a1")]);
    const before = readFileSync(path, "utf8");
    clock += 1_000;
    ledger.observe("dm:owner", [agent("a1", { lastTool: "Read" })]);
    expect(readFileSync(path, "utf8")).toBe(before);
    clock += 30_000;
    ledger.observe("dm:owner", [agent("a1", { lastTool: "Grep" })]);
    expect(JSON.parse(readFileSync(path, "utf8")).running[0].lastActivityAt).toBe(clock);
  });

  it("a corrupt file does not throw: it is moved aside unchanged, and the ledger starts empty", () => {
    open().observe("dm:owner", [agent("a1")]);
    writeFileSync(path, "{not json");
    const warn = vi.fn();
    const ledger = open(warn);
    expect(ledger.pendingBySession().size).toBe(0);
    expect(warn).toHaveBeenCalledOnce();
    const asides = readdirSync(dirname(path)).filter((f) => f.startsWith("running-agents.json.corrupt-"));
    expect(asides).toHaveLength(1);
    expect(readFileSync(join(dirname(path), asides[0]), "utf8")).toBe("{not json");
    ledger.observe("dm:owner", [agent("a2")]);
    expect(onDisk().running.map((r) => r.taskId)).toEqual(["a2"]);
    // Well-formed JSON of the wrong shape: skipped, not fatal.
    rmSync(path); const w2 = vi.fn();
    writeFileSync(path, JSON.stringify({ version: 1, running: [{ bogus: true }], interrupted: "x" }));
    expect(open(w2).pendingBySession().size).toBe(0);
  });

  it.skipIf(process.getuid?.() === 0)("a file it may not read, in a folder it may not change, is never written over", () => {
    open().observe("dm:owner", [agent("a1")]);
    const before = readFileSync(path, "utf8");
    chmodSync(path, 0o000);
    chmodSync(dirname(path), 0o555);
    try {
      const warn = vi.fn();
      const ledger = open(warn);
      expect(warn).toHaveBeenCalledOnce();
      ledger.observe("dm:owner", [agent("a2")]);
    } finally {
      chmodSync(dirname(path), 0o755);
      chmodSync(path, 0o600);
    }
    expect(readFileSync(path, "utf8")).toBe(before);
  });

  describe("auto-resume", () => {
    const openOn = (warn = vi.fn()) => new RunningAgentsLedger({ path, now: () => clock, warn, autoResume: true });
    /** The agent was running when the daemon died: the next process gates it. */
    const crashWith = (...ids: string[]) => { openOn().observe("dm:owner", ids.map((id) => agent(id))); return openOn(); };
    const recs: RunningTaskRecord[] = [
      { sessionKey: "k", taskId: "a1", kind: "agent", taskType: "local_agent", subagentType: "general-purpose", description: "fix bug", startedAt: 0, lastActivityAt: 0 },
      { sessionKey: "k", taskId: "a2", kind: "agent", taskType: "local_agent", subagentType: "general-purpose", description: "loops", startedAt: 0, lastActivityAt: 0 },
      { sessionKey: "k", taskId: "e1", kind: "agent", taskType: "local_agent", subagentType: "Explore", description: "look", startedAt: 0, lastActivityAt: 0 },
      { sessionKey: "k", taskId: "u1", kind: "agent", taskType: "local_agent", description: "untyped", startedAt: 0, lastActivityAt: 0 },
      { sessionKey: "k", taskId: "b1", kind: "command", taskType: "local_bash", description: "npm test", startedAt: 0, lastActivityAt: 0 },
    ];

    it("off: the notice gives id, type, runtime and what cannot be resumed, and resumes nothing", () => {
      const body = formatInterruptedAgentsNotice(
        [{ ...recs[0], lastActivityAt: 12 * 60_000 }, ...recs.slice(1)],
        "UTC",
      );
      expect(body).toContain('- a1 "fix bug" (general-purpose, ran 12m, last activity 01/01 00:12 UTC)');
      expect(body).toMatch(/e1 "look" \(Explore.*cannot be resumed/);
      expect(body).toMatch(/b1 "npm test" \(background command.*rerun/);
      expect(body.split("\n").at(-1)).toBe(
        "Nothing has been resumed. To continue a resumable subagent, SendMessage to its id (names do not survive a restart; use the id) and it picks up from its saved transcript. "
        + "Explore/Plan subagents and background commands cannot be resumed; rerun them if still needed. "
        + "Decide for each whether it is still worth continuing.");
      expect(body).toContain('- u1 "untyped" (subagent, ran 0m, last activity 01/01 00:00 UTC)\n');
      expect(body).not.toMatch(/FAILED|right away|type unknown/);
    });

    it("on: the stored note marks failed and untyped ones and instructs nothing (the check turn does)", () => {
      const body = formatInterruptedAgentsNotice(recs, "UTC", { failed: new Set(["a2"]) });
      expect(body).toContain('- a1 "fix bug" (general-purpose, ran 0m, last activity 01/01 00:00 UTC)\n');
      expect(body).toContain(`- a2 "loops" (general-purpose, ran 0m, last activity 01/01 00:00 UTC) — FAILED: cut off again after ${MAX_AUTO_RESUMES} resumes; do not resume it`);
      expect(body).toMatch(/e1 "look" \(Explore[^\n]* — cannot be resumed\n/);
      expect(body).toContain("u1 \"untyped\" (subagent, ran 0m, last activity 01/01 00:00 UTC) — type unknown (could be Explore/Plan); do not resume it automatically");
      expect(body).toContain("The startup check says which to resume");
      expect(body).toContain("Resume none that has already been resumed or has finished since");
      expect(body).not.toMatch(/right away|Nothing has been resumed/);
    });

    it(`the gate allows ${MAX_AUTO_RESUMES} resumes of an interrupted agent, counted on disk, then denies`, () => {
      let ledger = crashWith("a1");
      for (let i = 1; i <= MAX_AUTO_RESUMES; i++) {
        expect(ledger.gateResume("dm:owner", "a1")).toBeNull();
        // Counted before the call runs: a crash right now still has it.
        expect(openOn().resumeCount("dm:owner", "a1")).toBe(i);
        // Resumed (running again), and the daemon dies again.
        ledger.observe("dm:owner", [agent("a1")]);
        ledger = openOn();
      }
      const reason = ledger.gateResume("dm:owner", "a1");
      expect(reason).toMatch(new RegExp(`already been resumed ${MAX_AUTO_RESUMES} times`));
      expect(ledger.resumeCount("dm:owner", "a1")).toBe(MAX_AUTO_RESUMES);
      // Every turn hits the same gate: a second try is denied too.
      expect(ledger.gateResume("dm:owner", "a1")).not.toBeNull();
    });

    it("the gate counts per session and agent, and leaves other SendMessage calls alone", () => {
      const ledger = crashWith("a1");
      expect(ledger.gateResume("dm:owner", "other")).toBeNull();
      expect(ledger.gateResume("telegram:1", "a1")).toBeNull();
      expect(ledger.resumeCount("telegram:1", "a1")).toBe(0);
      // A message to the agent while it runs is not a resume.
      ledger.observe("dm:owner", [agent("a1")]);
      expect(ledger.gateResume("dm:owner", "a1")).toBeNull();
      expect(ledger.resumeCount("dm:owner", "a1")).toBe(0);
    });

    it("Explore/Plan agents and commands are not gated", () => {
      openOn().observe("dm:owner", [agent("e1", { subagentType: "Explore" }), agent("b1", { taskType: "local_bash" })]);
      const ledger = openOn();
      expect(ledger.gateResume("dm:owner", "e1")).toBeNull();
      expect(ledger.gateResume("dm:owner", "b1")).toBeNull();
      expect(onDisk()).not.toHaveProperty("resumes");
    });

    it("a count that cannot be written denies the resume and is not kept", () => {
      const ledger = crashWith("a1");
      rmSync(path); mkdirSync(path);  // the ledger path is now a directory: every write fails
      expect(ledger.gateResume("dm:owner", "a1")).toMatch(/could not record/);
      expect(ledger.resumeCount("dm:owner", "a1")).toBe(0);
    });

    it("an agent that ends on its own clears its count; a shutdown does not", () => {
      let ledger = crashWith("a1");
      ledger.gateResume("dm:owner", "a1");
      ledger.observe("dm:owner", [agent("a1")]);
      ledger.freeze();
      ledger.observe("dm:owner", []);
      ledger = openOn();
      expect(ledger.resumeCount("dm:owner", "a1")).toBe(1);

      ledger.gateResume("dm:owner", "a1");
      ledger.observe("dm:owner", [agent("a1")]);
      ledger.observe("dm:owner", [agent("a1", { status: "completed" })]);
      expect(ledger.resumeCount("dm:owner", "a1")).toBe(0);
      expect(openOn().gateResume("dm:owner", "a1")).toBeNull();
      expect(openOn().resumeCount("dm:owner", "a1")).toBe(0);
    });

    it("an agent that disappears without completing (its CLI died, session closed) is gated too", () => {
      const ledger = openOn();
      ledger.observe("dm:owner", [agent("a1"), agent("a2"), agent("e1", { subagentType: "Explore" })]);
      // The CLI died: an empty snapshot, no end status.
      ledger.observe("dm:owner", []);
      expect(ledger.gateResume("dm:owner", "a1")).toBeNull();
      expect(ledger.resumeCount("dm:owner", "a1")).toBe(1);
      expect(ledger.resumeCount("dm:owner", "e1")).toBe(0);
      // Failed or stopped is not completed: still gated.
      ledger.observe("dm:owner", [agent("a2")]);
      ledger.observe("dm:owner", [agent("a2", { status: "failed" })]);
      ledger.gateResume("dm:owner", "a2");
      expect(ledger.resumeCount("dm:owner", "a2")).toBe(1);
      // A foreground run reported completed in `ended` clears it.
      ledger.observe("dm:owner", [agent("a1")]);
      ledger.observe("dm:owner", [], [{ taskId: "a1", status: "completed" }]);
      expect(ledger.resumeCount("dm:owner", "a1")).toBe(0);
      expect(ledger.gateResume("dm:owner", "a1")).toBeNull();
      expect(ledger.resumeCount("dm:owner", "a1")).toBe(0);
    });

    it("the same agent dying with its CLI again and again hits the cap within one run", () => {
      const ledger = openOn();
      ledger.observe("dm:owner", [agent("a1")]);
      ledger.observe("dm:owner", []);
      for (let i = 0; i < MAX_AUTO_RESUMES; i++) {
        expect(ledger.gateResume("dm:owner", "a1")).toBeNull();
        ledger.observe("dm:owner", [agent("a1")]);
        ledger.observe("dm:owner", []);
      }
      expect(ledger.gateResume("dm:owner", "a1")).toMatch(/already been resumed/);
    });

    it("one cut off again past the limit is owed a failure notice until it is sent", () => {
      let ledger = crashWith("a1");
      for (let i = 0; i < MAX_AUTO_RESUMES; i++) {
        expect(ledger.owedFailureNotices()).toEqual([]);
        ledger.gateResume("dm:owner", "a1");
        ledger.observe("dm:owner", [agent("a1")]);
        ledger = openOn();
      }
      expect(ledger.owedFailureNotices()).toEqual([{ sessionKey: "dm:owner", taskId: "a1" }]);
      expect(openOn().owedFailureNotices()).toEqual([{ sessionKey: "dm:owner", taskId: "a1" }]);
      ledger = openOn();
      ledger.failureNoticeSent("dm:owner", ["a1"]);
      expect(openOn().owedFailureNotices()).toEqual([]);
    });

    it("off: no counts are kept or written, and nothing is gated", () => {
      crashWith("a1").gateResume("dm:owner", "a1");
      const off = open();
      expect(off.gateResume("dm:owner", "a1")).toBeNull();
      off.observe("dm:owner", [agent("a2")]);
      expect(onDisk()).not.toHaveProperty("resumes");
    });

    it("discard removes the file", () => {
      open().observe("dm:owner", [agent("a1")]);
      RunningAgentsLedger.discard(path);
      expect(existsSync(path)).toBe(false);
      expect(open().pendingBySession().size).toBe(0);
    });

    it("the hook denies SendMessage with the gate's reason and passes everything else", async () => {
      const gate = vi.fn((id: string) => (id === "bad" ? "no" : null));
      const hook = resumeGateHooks(gate).PreToolUse[0].hooks[0];
      expect(await hook({ tool_name: "SendMessage", tool_input: { to: "bad", message: "x" } })).toEqual({
        hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "no" },
      });
      expect(await hook({ tool_name: "SendMessage", tool_input: { to: "ok" } })).toEqual({});
      expect(await hook({ tool_name: "Bash", tool_input: { to: "bad" } })).toEqual({});
      expect(gate).toHaveBeenCalledTimes(2);
      // Installed through the SDK options only when a gate is given.
      const hooks = (buildHooksOption({ resumeGate: gate }) as { hooks?: { PreToolUse?: { matcher?: string }[] } }).hooks;
      expect(hooks?.PreToolUse?.map((h) => h.matcher)).toContain("SendMessage");
      expect(buildHooksOption({})).toEqual({});
    });

    // Answers recorded from the hook's earlier implementation: the outputs
    // here must never change.
    it("the hook's recorded answers", async () => {
      const DENY = { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "no" } };
      const ALLOWED = {};
      const gate = vi.fn((id: string): string | null => (id === "bad" ? "no" : id === "blank" ? "" : null));
      const entry = resumeGateHooks(gate).PreToolUse[0];
      expect(entry.matcher).toBe("SendMessage");
      expect(entry.onFailure).toBe("block");
      const hook = entry.hooks[0] as unknown as (input: Record<string, unknown>) => Promise<unknown>;
      const table: Array<[label: string, input: Record<string, unknown>, expected: object, asked: string[]]> = [
        ["a capped agent", { tool_name: "SendMessage", tool_input: { to: "bad", message: "go on" } }, DENY, ["bad"]],
        ["a subagent resuming a capped agent", { tool_name: "SendMessage", tool_input: { to: "bad" }, agent_id: "a1", agent_type: "Explore" }, DENY, ["bad"]],
        ["an agent under the cap", { tool_name: "SendMessage", tool_input: { to: "ok" } }, ALLOWED, ["ok"]],
        ["an empty reason", { tool_name: "SendMessage", tool_input: { to: "blank" } }, ALLOWED, ["blank"]],
        ["an empty id", { tool_name: "SendMessage", tool_input: { to: "" } }, ALLOWED, [""]],
        ["an id that is not a string", { tool_name: "SendMessage", tool_input: { to: 5 } }, ALLOWED, []],
        ["an id in an array", { tool_name: "SendMessage", tool_input: { to: ["bad"] } }, ALLOWED, []],
        ["no id", { tool_name: "SendMessage", tool_input: { message: "bad" } }, ALLOWED, []],
        ["null input", { tool_name: "SendMessage", tool_input: null }, ALLOWED, []],
        ["no input", { tool_name: "SendMessage" }, ALLOWED, []],
        ["string input", { tool_name: "SendMessage", tool_input: "bad" }, ALLOWED, []],
        ["array input", { tool_name: "SendMessage", tool_input: ["bad"] }, ALLOWED, []],
        ["another tool with a `to`", { tool_name: "Bash", tool_input: { to: "bad" } }, ALLOWED, []],
        ["an MCP send_message", { tool_name: "mcp__tomo-internal__send_message", tool_input: { to: "bad" } }, ALLOWED, []],
      ];
      for (const [label, input, expected, asked] of table) {
        gate.mockClear();
        expect(await hook(input), label).toStrictEqual(expected);
        expect(gate.mock.calls.map(([id]) => id), label).toEqual(asked);
      }
      const failing = resumeGateHooks(() => { throw new Error("ledger down"); }).PreToolUse[0].hooks[0];
      await expect(failing({ tool_name: "SendMessage", tool_input: { to: "a1" } })).rejects.toThrow("ledger down");
      expect(await failing({ tool_name: "SendMessage", tool_input: {} })).toStrictEqual(ALLOWED);
    });

    // Honest about what the gate still reads: resuming an agent has no kind
    // and no normalized field, so the rule is about the tool named SendMessage
    // and its `to`. Another runtime's resume tool is not covered by it.
    it("the gate judges SendMessage by name and its raw `to`, and no other runtime's tool", async () => {
      const cap = vi.fn((id: string): string | null => (id === "bad" ? "no" : null));
      const gate = resumeGate(cap);
      expect(await gate({ name: "SendMessage", kind: "other", input: { to: "bad" }, background: false })).toEqual({ allow: false, reason: "no" });
      expect(await gate({ name: "SendMessage", kind: "other", input: { to: "ok" }, background: false, caller: { agentId: "a1" } })).toEqual({ allow: true });
      expect(await gate({ name: "send_input", kind: "other", input: { to: "bad", id: "bad" }, background: false })).toEqual({ allow: true });
      expect(await gate({ name: "SendMessage", kind: "other", input: { id: "bad" }, background: false })).toEqual({ allow: true });
      expect(cap.mock.calls).toEqual([["bad"], ["ok"]]);
    });
  });
});


describe("running-agents ledger: a forced compaction closing a session", () => {
  const openAuto = () => new RunningAgentsLedger({ path, now: () => clock, warn: vi.fn(), autoResume: true });

  it("records the session's running work as interrupted (on disk) before the close, and the close does not undo it", () => {
    const ledger = openAuto();
    ledger.observe("dm:owner", [agent("a1"), agent("b1", { taskType: "local_bash" })]);
    ledger.observe("telegram:-1", [agent("g1")]);
    const moved = ledger.markSessionInterrupted("dm:owner")!;
    expect(moved.map((r) => r.taskId)).toEqual(["a1", "b1"]);
    expect(onDisk()).toMatchObject({ running: [{ taskId: "g1" }], interrupted: [{ taskId: "a1" }, { taskId: "b1" }] });
    // A late progress event before the session is gone must not put them back under `running`.
    ledger.observe("dm:owner", [agent("a1", { toolUses: 3 })]);
    expect(onDisk().running.map((r) => r.taskId)).toEqual(["g1"]);
    ledger.observe("dm:owner", []);
    ledger.sessionClosed("dm:owner");
    expect(ledger.pendingBySession().get("dm:owner")?.map((r) => r.taskId)).toEqual(["a1", "b1"]);
    // Resumable through the same SendMessage gate as after a restart (counted), commands not.
    expect(ledger.gateResume("dm:owner", "a1")).toBeNull();
    expect(ledger.resumeCount("dm:owner", "a1")).toBe(1);
    // Resumed with the same id after the close: tracked again.
    ledger.observe("dm:owner", [agent("a1")]);
    expect(onDisk().running.map((r) => r.taskId).sort()).toEqual(["a1", "g1"]);
  });

  it("returns null and changes nothing when the record cannot be written", () => {
    const ledger = openAuto();
    ledger.observe("dm:owner", [agent("a1")]);
    rmSync(join(dir, "data"), { recursive: true, force: true });
    writeFileSync(join(dir, "data"), "not a dir");
    expect(ledger.markSessionInterrupted("dm:owner")).toBeNull();
    expect(ledger.pendingBySession().size).toBe(0);
  });

  it("words the notice for the compaction, not a restart", () => {
    const rec = { sessionKey: "dm:owner", taskId: "a1", kind: "agent" as const, taskType: "local_agent", subagentType: "general-purpose", description: "x", startedAt: 0, lastActivityAt: 60_000 };
    const text = formatInterruptedAgentsNotice([rec], "UTC", { failed: new Set() }, "force-compact");
    expect(text).toContain("force-compacted");
    expect(text).not.toContain("restarted or crashed");
    expect(text).toContain("The check after the compaction says which to resume");
  });
});
