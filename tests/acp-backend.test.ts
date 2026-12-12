/**
 * The acp backend against a fake ACP agent (tests/fixtures/fake-acp-agent.mjs),
 * never a real vendor CLI. What keeps the fence up is checked here: only
 * calls to Tomo's own MCP server are approved, every other permission
 * request is refused, and no prompt goes out on a session whose pinned
 * options (the sandbox mode) did not take — including after a resume, where
 * the agent falls back to its own default mode.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AcpBackend, decidePermission } from "../src/agent/acp/backend.js";
import type { AcpAgentConfig } from "../src/config.js";
import type { SubsessionRecord } from "../src/agent/subsessions/types.js";
import type { BackendTurn } from "../src/agent/subsessions/backend.js";

const FAKE = fileURLToPath(new URL("./fixtures/fake-acp-agent.mjs", import.meta.url));
let dir = "";
let backends: AcpBackend[] = [];
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "tomo-acp-")); backends = []; });
afterEach(async () => {
  await Promise.all(backends.map((b) => b.shutdown()));
  rmSync(dir, { recursive: true, force: true });
});

interface H {
  backend: AcpBackend;
  record: SubsessionRecord;
  updates: string[];
  tools: number;
  bridgeClosed: number;
  bridgeOpened: number;
  /** Every message the fake agent received or decided, in order (all processes). */
  log(): Array<Record<string, unknown>>;
  prompts(): string[];
  /** A fresh backend on the same record (a daemon restart). */
  restart(): AcpBackend;
}

function harness(env: Record<string, string> = {}, agentOver: Partial<AcpAgentConfig> = {}, recordOver: Partial<SubsessionRecord> = {}, bridgeGate?: Promise<void>): H {
  const logFile = join(dir, "agent.log");
  const cwd = join(dir, "work");
  const agent: AcpAgentConfig = {
    command: process.execPath,
    args: [FAKE],
    env: { FAKE_ACP_LOG: logFile, FAKE_ACP_STATE: join(dir, "state"), ...env },
    label: "Fake",
    sessionOptions: { mode: "workspace-write" },
    ...agentOver,
  };
  const record = {
    id: "s7", sessionKey: "task:s7", title: "t", brief: "the brief", status: "active", backend: "acp",
    acp: { agent: "fake", cwd, scratch: true }, sent: [], updates: [], ...recordOver,
  } as unknown as SubsessionRecord;
  const h = { record, updates: [] as string[], tools: 0, bridgeClosed: 0, bridgeOpened: 0 } as H;
  const make = () => {
    const b = new AcpBackend({
      agents: () => ({ fake: agent }),
      // Copies, as the real store hands out.
      getRecord: () => structuredClone(h.record),
      updateAcp: (_id, patch) => { if (h.record.acp) patch(h.record.acp); return structuredClone(h.record.acp); },
      noteUpdate: (_id, text) => { h.updates.push(text); },
      noteToolUse: () => { h.tools += 1; },
      openBridge: async () => { await bridgeGate; return {
        mcpServer: { name: `tomo_${(h.bridgeOpened += 1).toString(16).padStart(12, "0")}`, command: "/bin/true", args: ["task-bridge"], env: [{ name: "TOMO_TASK_TOKEN", value: "tok" }] },
        toolNames: ["task_update", "task_finish"],
        socketPath: join(dir, "x.sock"),
        close: async () => { h.bridgeClosed += 1; },
      }; },
      systemPrompt: () => "SYSTEM-PROMPT",
      clientVersion: "test",
    });
    backends.push(b);
    return b;
  };
  h.backend = make();
  h.restart = () => { h.backend = make(); return h.backend; };
  h.log = () => (existsSync(logFile) ? readFileSync(logFile, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>) : []);
  h.prompts = () => h.log().filter((e) => e.recv === "session/prompt").map((e) => ((e.params as { prompt: Array<{ text: string }> }).prompt[0].text));
  return h;
}

const turn = (prompt: string, extra: Partial<BackendTurn> = {}): BackendTurn => ({ prompt, bare: false, ...extra });
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

describe("fenced permissions", () => {
  it("approves only calls to Tomo's own MCP server, once; refuses the rest and files the refusal", async () => {
    const h = harness();
    const out = await h.backend.runTurn(h.record, turn("do:mcp"));
    const decisions = h.log().filter((e) => e.decision);
    expect(decisions.find((d) => d.decision === "mcp")?.outcome).toEqual({ outcome: "selected", optionId: "allow_once" });
    expect(decisions.find((d) => d.decision === "mcp-other")?.outcome).toEqual({ outcome: "selected", optionId: "cancel" });
    // The agent ended its turn on the refusal (not Tomo's cancel): a normal end, told to the next prompt.
    expect(out).toEqual({ ok: true });
    expect(h.updates.some((u) => u.includes("Refused") && u.includes("other: thing"))).toBe(true);
    await h.backend.runTurn(h.record, turn("next"));
    expect(h.prompts().at(-1)).toContain("request to step outside the sandbox was refused");
  });

  it("refuses an escalation, so the step never runs", async () => {
    const h = harness();
    await h.backend.runTurn(h.record, turn("do:escalate"));
    expect(h.log().find((e) => e.decision === "escalate")?.outcome).toEqual({ outcome: "selected", optionId: "cancel" });
    expect(h.log().some((e) => e.executed)).toBe(false);
  });

  it("refuses calls that only look like the bridge's: a tool it doesn't serve, another server, an odd kind, an extra key", async () => {
    const h = harness();
    await h.backend.runTurn(h.record, turn("do:forged"));
    const forged = h.log().filter((e) => typeof e.decision === "string" && e.decision.startsWith("forged:"));
    expect(forged.map((d) => d.decision)).toEqual(["forged:not-served", "forged:plain-tomo", "forged:odd-kind", "forged:no-kind", "forged:extra-key", "forged:wrong-title"]);
    for (const d of forged) expect(d.outcome).toEqual({ outcome: "selected", optionId: "reject" });
  });

  it("never picks an allow option for anything but the bridge's own tools, nor ever allow_always", () => {
    const opts = [{ optionId: "a", kind: "allow_once" }, { optionId: "A", kind: "allow_always" }, { optionId: "r", kind: "reject_once" }];
    const bridge = { name: "tomo_0a1b2c3d4e5f", toolNames: ["task_update", "task_finish"] };
    const codex = (tool: string, over: Record<string, unknown> = {}) => ({ kind: "execute", title: `${bridge.name}: ${tool}`, rawInput: { server: bridge.name, tool, arguments: {} }, ...over });
    expect(decidePermission({ options: opts }, codex("task_update"), bridge)).toEqual({ allowed: true, outcome: { outcome: "selected", optionId: "a" } });
    expect(decidePermission({ options: opts }, { kind: "execute", title: "MCP Tool task_finish", rawInput: { ServerName: bridge.name, ToolName: "task_finish", Arguments: {} } }, bridge).allowed).toBe(true);
    // No bridge known: nothing is allowed.
    expect(decidePermission({ options: opts }, codex("task_update"), undefined).allowed).toBe(false);
    // Not an MCP call.
    expect(decidePermission({ options: opts }, { kind: "execute", title: "rm -rf /", rawInput: { command: "rm -rf /" } }, bridge)).toEqual({ allowed: false, outcome: { outcome: "selected", optionId: "r" } });
    // Another server, or the fixed name a server of the agent's own config could have.
    expect(decidePermission({ options: opts }, codex("task_update", { rawInput: { server: "other", tool: "task_update" } }), bridge).allowed).toBe(false);
    expect(decidePermission({ options: opts }, codex("task_update", { rawInput: { server: "tomo", tool: "task_update" } }), bridge).allowed).toBe(false);
    // A tool the bridge doesn't serve.
    expect(decidePermission({ options: opts }, codex("memory_write"), bridge).allowed).toBe(false);
    // Forged shapes: no tool, an extra key, keys of both shapes.
    expect(decidePermission({ options: opts }, codex("task_update", { rawInput: { server: bridge.name } }), bridge).allowed).toBe(false);
    expect(decidePermission({ options: opts }, codex("task_update", { rawInput: { server: bridge.name, tool: "task_update", command: "rm -rf ~" } }), bridge).allowed).toBe(false);
    expect(decidePermission({ options: opts }, codex("task_update", { rawInput: { ServerName: bridge.name, ToolName: "task_finish", BypassSandbox: true } }), bridge).allowed).toBe(false);
    // Unknown or missing kind, or a title about something else.
    expect(decidePermission({ options: opts }, codex("task_update", { kind: "edit" }), bridge).allowed).toBe(false);
    expect(decidePermission({ options: opts }, codex("task_update", { kind: "made_up" }), bridge).allowed).toBe(false);
    expect(decidePermission({ options: opts }, codex("task_update", { kind: undefined }), bridge).allowed).toBe(false);
    expect(decidePermission({ options: opts }, codex("task_update", { title: "echo x > /elsewhere/f" }), bridge).allowed).toBe(false);
    expect(decidePermission({ options: opts }, codex("task_update", { title: undefined }), bridge).allowed).toBe(false);
    // Never "always".
    expect(decidePermission({ options: opts.filter((o) => o.kind === "allow_always") }, codex("task_update"), bridge)).toEqual({ allowed: false, outcome: { outcome: "cancelled" } });
  });
});

describe("pinned session options", () => {
  it("sets the sandbox mode on a new session before the first prompt, and passes the bridge", async () => {
    const h = harness();
    expect(await h.backend.runTurn(h.record, turn("hello"))).toEqual({ ok: true });
    const log = h.log();
    const setIdx = log.findIndex((e) => e.recv === "session/set_config_option" && (e.params as { configId: string }).configId === "mode");
    const promptIdx = log.findIndex((e) => e.recv === "session/prompt");
    expect(setIdx).toBeGreaterThan(-1);
    expect(setIdx).toBeLessThan(promptIdx);
    const created = log.find((e) => e.recv === "session/new")?.params as { mcpServers: Array<{ name: string }>; cwd: string };
    expect(created.mcpServers.map((s) => s.name)).toEqual(["tomo_000000000001"]);
    expect(created.cwd).toBe(join(dir, "work"));
    expect(existsSync(join(dir, "work"))).toBe(true);
    // The session id is on the record.
    expect(h.record.acp?.sessionId).toMatch(/^sess-/);
  });

  it("sends no prompt when the mode does not take", async () => {
    const h = harness({ FAKE_ACP_STICKY_MODE: "agent" });
    const out = await h.backend.runTurn(h.record, turn("hello"));
    expect(out.ok).toBe(false);
    expect(out.failure?.detail).toContain("session option mode");
    expect(h.prompts()).toEqual([]);
  });

  it("sets the mode again after a resume (the agent falls back to its default there)", async () => {
    const h = harness();
    await h.backend.runTurn(h.record, turn("hello"));
    const first = h.record.acp?.sessionId;
    await h.backend.shutdown();
    const b = h.restart();
    expect(await b.runTurn(h.record, turn("again"))).toEqual({ ok: true });
    const log = h.log();
    const resumeIdx = log.findIndex((e) => e.recv === "session/resume");
    expect((log[resumeIdx].params as { sessionId: string }).sessionId).toBe(first);
    const setAfter = log.findIndex((e, i) => i > resumeIdx && e.recv === "session/set_config_option" && (e.params as { value: string }).value === "workspace-write");
    const promptAfter = log.findIndex((e, i) => i > resumeIdx && e.recv === "session/prompt");
    expect(setAfter).toBeGreaterThan(resumeIdx);
    expect(setAfter).toBeLessThan(promptAfter);
    expect(h.record.acp?.sessionId).toBe(first);
  });

  it("checks the pins last, so a preference that moves the mode can't slip past", async () => {
    const h = harness({ FAKE_ACP_MODEL_RESETS_MODE: "1" }, {}, { model: "fake-2" });
    expect(await h.backend.runTurn(h.record, turn("hello"))).toEqual({ ok: true });
    const sets = h.log().filter((e) => e.recv === "session/set_config_option").map((e) => (e.params as { configId: string }).configId);
    expect(sets).toEqual(["model", "mode"]);
  });

  it("catches a mode change reported right after the answer that set it (same write)", async () => {
    const h = harness({ FAKE_ACP_MODE_FLIPS: "1" });
    const out = await h.backend.runTurn(h.record, turn("hello"));
    expect(out.ok).toBe(false);
    expect(out.failure?.detail).toContain("session option mode");
    expect(h.prompts()).toEqual([]);
  });

  it("ends the agent when it reports a pinned option moved mid-turn", async () => {
    const h = harness();
    const out = await h.backend.runTurn(h.record, turn("do:modeswitch"));
    expect(out.ok).toBe(false);
    expect(out.failure?.detail).toContain("session option mode");
    expect(h.backend.hasLiveSession(h.record)).toBe(false);
    expect(h.updates.some((u) => u.startsWith("Stopped"))).toBe(true);
  });

  it("applies the task's model, and only notes it when it does not take", async () => {
    const h = harness({}, {}, { model: "fake-9" });
    expect(await h.backend.runTurn(h.record, turn("hello"))).toEqual({ ok: true });
    expect(h.log().some((e) => e.recv === "session/set_config_option" && (e.params as { configId: string }).configId === "model")).toBe(true);
    expect(h.updates.some((u) => u.includes("model"))).toBe(true);
  });
});

describe("system prompt", () => {
  it("goes in the session when the agent takes one", async () => {
    const h = harness({ FAKE_ACP_SYSPROMPT: "1" });
    await h.backend.runTurn(h.record, turn("hello"));
    const created = h.log().find((e) => e.recv === "session/new")?.params as { systemPrompt?: { mode: string; content: Array<{ text: string }> } };
    expect(created.systemPrompt?.mode).toBe("append");
    expect(created.systemPrompt?.content[0].text).toBe("SYSTEM-PROMPT");
    expect(h.prompts()[0]).not.toContain("SYSTEM-PROMPT");
  });

  it("tops the first prompt otherwise, and only the first", async () => {
    const h = harness();
    await h.backend.runTurn(h.record, turn("hello"));
    await h.backend.runTurn(h.record, turn("again"));
    expect((h.log().find((e) => e.recv === "session/new")?.params as Record<string, unknown>).systemPrompt).toBeUndefined();
    expect(h.prompts()[0].startsWith("SYSTEM-PROMPT")).toBe(true);
    expect(h.prompts()[1]).toBe("again");
  });
});

describe("instructions across a resume", () => {
  it("sends them again on a resumed session no prompt ever went through on", async () => {
    // The first setup fails after the session id is on the record (the mode does not take).
    const h = harness({ FAKE_ACP_STICKY_MODE: "agent" });
    expect((await h.backend.runTurn(h.record, turn("hello"))).ok).toBe(false);
    expect(h.record.acp?.sessionId).toBeTruthy();
    expect(h.record.acp?.prompted).toBeUndefined();
    await h.backend.shutdown();
    const fixed = harness();
    fixed.record = h.record;
    const b = fixed.restart();
    expect(await b.runTurn(h.record, turn("again"))).toEqual({ ok: true });
    expect(h.log().some((e) => e.recv === "session/resume")).toBe(true);
    expect(h.prompts().at(-1)!.startsWith("SYSTEM-PROMPT")).toBe(true);
    expect(h.record.acp?.prompted).toBe(true);
    // Once one went through, a resume sends them no more.
    await b.shutdown();
    const c = fixed.restart();
    await c.runTurn(h.record, turn("third"));
    expect(h.prompts().at(-1)).toBe("third");
  });
});

describe("turn outcomes", () => {
  it("counts the agent's tool calls and reads its context usage", async () => {
    const h = harness();
    await h.backend.runTurn(h.record, turn("hello"));
    expect(h.tools).toBe(1);
    expect(h.backend.contextUsage(h.record)).toEqual({ used: 1234, estimated: false, max: 200000 });
  });

  it("keeps the instructions for the next prompt when the first one fails", async () => {
    const h = harness();
    expect((await h.backend.runTurn(h.record, turn("do:quota"))).ok).toBe(false);
    expect(await h.backend.runTurn(h.record, turn("again"))).toEqual({ ok: true });
    expect(h.prompts()[1].startsWith("SYSTEM-PROMPT")).toBe(true);
    expect(h.record.acp?.prompted).toBe(true);
  });

  it("maps a quota error and a refusal to failures", async () => {
    const h = harness();
    const quota = await h.backend.runTurn(h.record, turn("do:quota"));
    expect(quota.ok).toBe(false);
    expect(quota.failure?.detail).toContain("quota is used up");
    const refused = await h.backend.runTurn(h.record, turn("do:refuse"));
    expect(refused.ok).toBe(false);
    expect(refused.failure?.refusal).toBe("refusal");
  });

  it("an interrupt stops the turn (stopped) and the commands it started; the next turn resumes the same session", async () => {
    const h = harness();
    const running = h.backend.runTurn(h.record, turn("do:sleep"));
    await waitFor(() => h.log().some((e) => e.sleeping));
    const sleeper = h.log().find((e) => e.sleeping)?.sleeping as number;
    expect(h.backend.hasTurnInFlight(h.record)).toBe(true);
    expect(await h.backend.interruptTurn(h.record)).toBe(true);
    expect(await running).toEqual({ ok: false, stopped: true });
    // session/cancel alone leaves the agent's command running (as Codex does): the interrupt must not.
    await waitFor(() => !alive(sleeper));
    expect(await h.backend.runTurn(h.record, turn("next"))).toEqual({ ok: true });
    expect(h.log().filter((e) => e.recv === "session/new")).toHaveLength(1);
    expect(h.log().filter((e) => e.recv === "session/resume")).toHaveLength(1);
  });

  it("after an interrupt the next turn waits for the old agent to be gone, as the service runs it (interrupt not awaited)", async () => {
    const h = harness({ FAKE_ACP_SLOW_EXIT: "400" });
    const running = h.backend.runTurn(h.record, turn("do:sleep"));
    await waitFor(() => h.log().some((e) => e.sleeping));
    const first = h.log().find((e) => e.sleeping)?.pid as number;
    const interrupting = h.backend.interruptTurn(h.record);
    // A second interrupt before the first one settles still reports the turn as being stopped.
    expect(await h.backend.interruptTurn(h.record)).toBe(true);
    expect(await running).toEqual({ ok: false, stopped: true });
    expect(await h.backend.runTurn(h.record, turn("next"))).toEqual({ ok: true });
    await interrupting;
    const exited = h.log().find((e) => e.exited === first)?.t as number;
    const resumed = h.log().find((e) => e.recv === "session/resume")?.t as number;
    expect(exited).toBeGreaterThan(0);
    expect(resumed).toBeGreaterThanOrEqual(exited);
  });

  it("a stop, or an interrupt, while the next turn waits for the old agent to go keeps a new one from starting", async () => {
    for (const how of ["stop", "interrupt"] as const) {
      const h = harness({ FAKE_ACP_SLOW_EXIT: "400" });
      const running = h.backend.runTurn(h.record, turn("do:sleep"));
      await waitFor(() => h.log().some((e) => e.sleeping));
      void h.backend.interruptTurn(h.record);
      expect(await running).toEqual({ ok: false, stopped: true });
      const next = h.backend.runTurn(h.record, turn("next"));
      await new Promise((r) => setTimeout(r, 50));
      if (how === "stop") await h.backend.stop(h.record, 5000);
      else expect(await h.backend.interruptTurn(h.record)).toBe(true);
      expect(await next).toEqual({ ok: false, stopped: true });
      // The old agent is gone, and no other one was started.
      expect(h.log().some((e) => e.exited)).toBe(true);
      expect(h.log().filter((e) => e.recv === "initialize")).toHaveLength(1);
      expect(h.backend.holdsWorkdir(h.record)).toBe(false);
      rmSync(join(dir, "agent.log"), { force: true });
    }
  });

  it("an interrupt while the agent is still being set up stops the turn before anything is sent", async () => {
    const h = harness({ FAKE_ACP_SLOW_INIT: "300" });
    const running = h.backend.runTurn(h.record, turn("hello"));
    await waitFor(() => h.log().some((e) => e.recv === "initialize"));
    expect(await h.backend.interruptTurn(h.record)).toBe(true);
    expect(await running).toEqual({ ok: false, stopped: true });
    expect(h.prompts()).toHaveLength(0);
  });

  it("stop and shutdown wait for an interrupted agent that is still going", async () => {
    for (const how of ["stop", "shutdown"] as const) {
      const h = harness({ FAKE_ACP_SLOW_EXIT: "400" });
      const running = h.backend.runTurn(h.record, turn("do:sleep"));
      await waitFor(() => h.log().some((e) => e.sleeping));
      const pid = h.log().find((e) => e.sleeping)?.pid as number;
      void h.backend.interruptTurn(h.record);
      await running;
      if (how === "stop") await h.backend.stop(h.record, 5000); else await h.backend.shutdown();
      expect(alive(pid)).toBe(false);
      rmSync(join(dir, "agent.log"), { force: true });
    }
  });

  it("stop ends the whole process group: a command the agent started dies with it", async () => {
    const h = harness();
    const running = h.backend.runTurn(h.record, turn("do:sleep"));
    await waitFor(() => h.log().some((e) => e.sleeping));
    const sleeper = h.log().find((e) => e.sleeping)?.sleeping as number;
    expect(alive(sleeper)).toBe(true);
    await h.backend.stop(h.record, 5000);
    expect((await running).stopped).toBe(true);
    await waitFor(() => !alive(sleeper));
    expect(h.bridgeClosed).toBe(1);
    expect(h.backend.hasLiveSession(h.record)).toBe(false);
  });

  it("marks the scratch directory as made only when it creates it", async () => {
    const h = harness();
    await h.backend.runTurn(h.record, turn("hello"));
    expect(h.record.acp).toMatchObject({ scratch: true, scratchMade: expect.stringMatching(/^\d+:\d+:\d+$/) });
    // One already there (not Tomo's for this task): worked in, never marked.
    mkdirSync(join(dir, "theirs"), { recursive: true });
    const other = harness({}, {}, { acp: { agent: "fake", cwd: join(dir, "theirs"), scratch: true } } as Partial<SubsessionRecord>);
    await other.backend.runTurn(other.record, turn("hello"));
    expect(other.record.acp?.scratchMade).toBeUndefined();
  });

  it("holds its working directory while the agent is live and while it is being ended, not after", async () => {
    const h = harness();
    expect(h.backend.holdsWorkdir(h.record)).toBe(false);
    await h.backend.runTurn(h.record, turn("hello"));
    expect(h.backend.holdsWorkdir(h.record)).toBe(true);
    const ending = h.backend.stop(h.record, 5000);
    // The kill is under way: the process group may not be gone yet.
    expect(h.backend.hasLiveSession(h.record)).toBe(false);
    expect(h.backend.holdsWorkdir(h.record)).toBe(true);
    await ending;
    expect(h.backend.holdsWorkdir(h.record)).toBe(false);
  });

  it("an agent that dies mid-turn fails the turn; the next one starts it again and resumes", async () => {
    const h = harness();
    await h.backend.runTurn(h.record, turn("hello"));
    const died = await h.backend.runTurn(h.record, turn("do:die"));
    expect(died.ok).toBe(false);
    expect(await h.backend.runTurn(h.record, turn("after"))).toEqual({ ok: true });
    expect(h.log().some((e) => e.recv === "session/resume")).toBe(true);
  });
});

describe("stopping", () => {
  it("a stop while the bridge opens keeps the agent from starting", async () => {
    let open!: () => void;
    const gate = new Promise<void>((r) => { open = r; });
    const h = harness({}, {}, {}, gate);
    const running = h.backend.runTurn(h.record, turn("hello"));
    await new Promise((r) => setTimeout(r, 20));
    await h.backend.stop(h.record, 5000);
    open();
    expect(await running).toEqual({ ok: false, stopped: true });
    await new Promise((r) => setTimeout(r, 100));
    expect(h.log()).toEqual([]);
    expect(h.bridgeClosed).toBe(1);
    expect(h.backend.hasLiveSession(h.record)).toBe(false);
  });

  it("shutdown also stops a start whose bridge is still opening", async () => {
    let open!: () => void;
    const gate = new Promise<void>((r) => { open = r; });
    const h = harness({}, {}, {}, gate);
    const running = h.backend.runTurn(h.record, turn("hello"));
    await new Promise((r) => setTimeout(r, 20));
    await h.backend.shutdown();
    open();
    expect(await running).toEqual({ ok: false, stopped: true });
    await new Promise((r) => setTimeout(r, 100));
    expect(h.log()).toEqual([]);
  });

  it("a refusal it cannot file is still a refusal", async () => {
    const h = harness();
    (h.backend as unknown as { deps: { noteUpdate: () => void } }).deps.noteUpdate = () => { throw new Error("table unwritable"); };
    const out = await h.backend.runTurn(h.record, turn("do:escalate"));
    expect(out).toEqual({ ok: true });
    expect(h.log().find((e) => e.decision === "escalate")?.outcome).toEqual({ outcome: "selected", optionId: "cancel" });
  });

  it("an agent that exits takes the commands it started with it", async () => {
    const h = harness();
    const out = await h.backend.runTurn(h.record, turn("do:orphan"));
    expect(out.ok).toBe(false);
    const sleeper = h.log().find((e) => e.sleeping)?.sleeping as number;
    await waitFor(() => !alive(sleeper));
  });
});

describe("a lost session", () => {
  it("marks a reopened session prompted once a prompt went through", async () => {
    const h = harness({ FAKE_ACP_RESUME_FAILS: "1" });
    await h.backend.runTurn(h.record, turn("hello"));
    expect(h.record.acp?.prompted).toBe(true);
    await h.backend.shutdown();
    expect(await h.restart().runTurn(h.record, turn("again"))).toEqual({ ok: true });
    expect(h.record.acp?.reopened).toBe(1);
    expect(h.record.acp?.prompted).toBe(true);
  });

  it("starts a new one with a recap when resume fails, and notes it on the record", async () => {
    const h = harness({ FAKE_ACP_RESUME_FAILS: "1" });
    await h.backend.runTurn(h.record, turn("hello"));
    const first = h.record.acp?.sessionId;
    await h.backend.shutdown();
    const b = h.restart();
    expect(await b.runTurn(h.record, turn("again"))).toEqual({ ok: true });
    expect(h.record.acp?.sessionId).not.toBe(first);
    expect(h.record.acp?.reopened).toBe(1);
    const last = h.prompts().at(-1)!;
    expect(last).toContain('type="subsession-reopen"');
    expect(last).toContain("the brief");
    expect(h.updates.some((u) => u.includes("could not be resumed"))).toBe(true);
  });

  it("starts a new one when the agent can't resume at all", async () => {
    const h = harness({ FAKE_ACP_NO_RESUME: "1" });
    await h.backend.runTurn(h.record, turn("hello"));
    await h.backend.shutdown();
    const b = h.restart();
    expect(await b.runTurn(h.record, turn("again"))).toEqual({ ok: true });
    expect(h.log().filter((e) => e.recv === "session/new")).toHaveLength(2);
    expect(h.log().some((e) => e.recv === "session/resume" || e.recv === "session/load")).toBe(false);
  });

  it("fails plainly when the record has no acp state", async () => {
    const h = harness({}, {}, { acp: undefined });
    const out = await h.backend.runTurn(h.record, turn("hello"));
    expect(out.ok).toBe(false);
    expect(h.log()).toEqual([]);
  });
});

async function waitFor(check: () => boolean, ms = 5000): Promise<void> {
  const until = Date.now() + ms;
  while (!check()) {
    if (Date.now() > until) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 20));
  }
}
