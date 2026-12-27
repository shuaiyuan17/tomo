import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clearSecretValuesForTests, registerSecretValue } from "../src/credentials/redactor.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { ManagedBackend, UNCERTAIN_RESULT, type ManagedBackendDeps, type ManagedUsage } from "../src/agent/managed/backend.js";
import { ManagedProvisioner } from "../src/agent/managed/provision.js";
import { customToolsFrom, runTaskTool, type TaskToolDefinition } from "../src/agent/managed/tools.js";
import type { ManagedRemoteState, SubsessionRecord } from "../src/agent/subsessions/types.js";
import type { ManagedEvent } from "../src/agent/managed/api.js";
import { FakeManagedApi, replyTurn } from "./helpers/fake-managed-api.js";
import { taskRecord } from "./helpers/subsession-record.js";

const KEY = "sk-ant-api03-test-key-0123456789abcdef";

/** The fake API gives every event it emits or records an id; ManagedEvent's union does not promise one. */
function idOf(ev: ManagedEvent): string {
  if (!("id" in ev) || typeof ev.id !== "string") throw new Error(`event without an id: ${ev.type}`);
  return ev.id;
}

function record(id = "s1", remote: Partial<ManagedRemoteState> = {}): SubsessionRecord {
  return taskRecord({ id, sessionKey: `task:${id}`, title: "Read a README", brief: "b", backend: "managed", remote: { budgetCents: 500, ...remote } });
}

interface Harness {
  api: FakeManagedApi;
  backend: ManagedBackend;
  records: Map<string, SubsessionRecord>;
  calls: Array<{ name: string; input: unknown }>;
  usage: ManagedUsage[];
  remoteWrites: string[];
}

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "managed-backend-")); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

function harness(opts: { api?: FakeManagedApi; records?: SubsessionRecord[]; deps?: Partial<ManagedBackendDeps> } = {}): Harness {
  const api = opts.api ?? new FakeManagedApi();
  const records = new Map((opts.records ?? [record()]).map((r) => [r.id, r]));
  const calls: Array<{ name: string; input: unknown }> = [];
  const usage: ManagedUsage[] = [];
  const remoteWrites: string[] = [];
  const tool = (name: string, shape: Record<string, z.ZodType>, reply: string): TaskToolDefinition => ({
    name, description: `${name} tool`, inputSchema: shape,
    handler: (async (args: unknown) => { calls.push({ name, input: args }); return { content: [{ type: "text", text: reply }] }; }) as TaskToolDefinition["handler"],
  });
  const tools = [
    tool("task_update", { line: z.string().min(1) }, "Update saved."),
    tool("task_ask", { question: z.string().min(1) }, "Handed to the main session, which puts it to the owner. The task now waits for the owner; end this turn."),
    tool("task_finish", { report: z.string().min(1), owner_action: z.string().optional() }, "Finished. The main session has the report."),
  ];
  const backend = new ManagedBackend({
    config: () => ({ credentialName: "anthropic-managed", defaultModel: "claude-opus-5-5", budgetStepCents: 500 }),
    readApiKey: async () => KEY,
    createApi: () => api,
    provisioner: new ManagedProvisioner(join(dir, "managed-agents.json")),
    agentSpec: () => ({ system: "sys", customTools: customToolsFrom(tools), model: "claude-opus-5-5" }),
    tools: () => tools,
    getRecord: (id) => records.get(id),
    updateRemote: (id, patch) => {
      const r = records.get(id);
      if (!r) return undefined;
      r.remote ??= { budgetCents: 0 };
      patch(r.remote);
      remoteWrites.push(JSON.stringify(r.remote));
      api.calls.push("persist");
      return r.remote;
    },
    onUsage: (_r, u) => { usage.push(u); },
    quietMs: 2_000,
    reconnectDelayMs: 1,
    ...opts.deps,
  });
  return { api, backend, records, calls, usage, remoteWrites };
}

/** The custom tool results the client sent, as text. */
function results(api: FakeManagedApi): Array<{ id: string; text: string; isError?: boolean }> {
  return api.sent.filter((s) => s.event.type === "user.custom_tool_result").map((s) => {
    const e = s.event as { custom_tool_use_id: string; content: Array<{ text: string }>; is_error?: boolean };
    return { id: e.custom_tool_use_id, text: e.content[0].text, ...(e.is_error ? { isError: true } : {}) };
  });
}

const rawUserMessages = (api: FakeManagedApi) => api.sent.filter((s) => s.event.type === "user.message").map((s) => (s.event as { content: Array<{ text: string }> }).content[0].text);
/** What the client sent as messages, without the one-off send marker each carries. */
const userMessages = (api: FakeManagedApi) => rawUserMessages(api).map((t) => t.replace(/\n\n<!-- tomo-send-[0-9a-f-]+ -->$/, ""));

describe("ManagedBackend: one turn", () => {
  it("creates the session (budget, metadata, model), writes its id before sending, and returns the agent's text", async () => {
    const h = harness();
    h.api.script = (api, s, sent) => { if (sent.type === "user.message") replyTurn(api, s.id, sent, "Here is the summary."); };
    const outcome = await h.backend.runTurn(record(), { prompt: "<start>", bare: false, start: true, throughSeq: 0 });
    expect(outcome, JSON.stringify(outcome)).toEqual({ ok: true, response: "Here is the summary." });
    const r = h.records.get("s1")!;
    expect(r.remote?.sessionId).toMatch(/^sesn_/);
    expect(r.remote?.startSent).toBe(true);
    // The id is persisted before the first event goes to the session.
    expect(h.api.calls.indexOf("persist")).toBeLessThan(h.api.calls.indexOf("send:user.message"));
    expect(h.api.calls.indexOf("createSession")).toBeLessThan(h.api.calls.indexOf("persist"));
    // Stream first, then history, then send.
    expect(h.api.calls.indexOf("openStream")).toBeLessThan(h.api.calls.indexOf("list"));
    expect(h.api.calls.indexOf("list")).toBeLessThan(h.api.calls.indexOf("send:user.message"));
    const session = h.api.sessions.get(r.remote!.sessionId!)!;
    expect(session.budgetCents).toBe(500);
    expect(session.metadata).toMatchObject({ tomoTask: "s1" });
    expect((session.createParams as { agent: unknown }).agent).toMatchObject({ type: "agent_with_overrides", model: { id: "claude-opus-5-5" } });
    expect(userMessages(h.api)).toEqual(["<start>"]);
  });

  it("provisions one environment and one agent, and reuses them for the next task", async () => {
    const h = harness({ records: [record("s1"), record("s2")] });
    h.api.script = (api, s, sent) => { if (sent.type === "user.message") replyTurn(api, s.id, sent, "ok"); };
    await h.backend.runTurn(h.records.get("s1")!, { prompt: "a", bare: false });
    await h.backend.runTurn(h.records.get("s2")!, { prompt: "b", bare: false });
    expect(h.api.agents).toHaveLength(1);
    expect(h.api.environments).toHaveLength(1);
    const params = h.api.agents[0].params as { tools: Array<{ type: string; name?: string }> };
    expect(params.tools.map((t) => t.name ?? t.type)).toEqual(["agent_toolset_20260401", "task_update", "task_ask", "task_finish"]);
    expect(h.api.environments[0].params).toMatchObject({ config: { type: "cloud", networking: { type: "unrestricted" } } });
  });

  it("a provisioning file it cannot read is kept, and nothing is provisioned over it", async () => {
    const h = harness();
    writeFileSync(join(dir, "managed-agents.json"), "{ not json");
    const outcome = await h.backend.runTurn(record(), { prompt: "x", bare: false });
    expect(outcome.ok).toBe(false);
    expect(outcome.failure?.detail).toContain("fix or delete it");
    expect([h.api.agents.length, h.api.environments.length]).toEqual([0, 0]);
    expect(readFileSync(join(dir, "managed-agents.json"), "utf8")).toBe("{ not json");
  });

  it("does nothing for a /compact turn (the platform compacts on its own)", async () => {
    const h = harness();
    await expect(h.backend.runTurn(record(), { prompt: "/compact", bare: true })).resolves.toEqual({ ok: true });
    expect(h.api.calls).toEqual([]);
    expect(h.backend.contextUsage()).toBeUndefined();
  });

  it("fails the turn plainly when the keychain has no key", async () => {
    const h = harness({ deps: { readApiKey: async () => null } });
    const outcome = await h.backend.runTurn(record(), { prompt: "x", bare: false });
    expect(outcome.ok).toBe(false);
    expect(outcome.failure?.detail).toContain("no Anthropic API key");
  });

  it("reports what the turn cost from the session's list cost", async () => {
    const h = harness();
    h.api.script = (api, s, sent) => {
      if (sent.type !== "user.message") return;
      s.spentCents = 37;
      api.emit(s.id, { type: "session.status_running" });
      api.emit(s.id, { type: "span.model_request_end", model_usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 5, cache_creation_input_tokens: 1 } });
      api.emit(s.id, { type: "session.status_idle", stop_reason: { type: "end_turn" } });
    };
    await h.backend.runTurn(record(), { prompt: "x", bare: false });
    expect(h.usage).toEqual([{ deltaCents: 37, spentCents: 37, inputTokens: 100, outputTokens: 20, cacheReadTokens: 5, cacheCreationTokens: 1 }]);
    expect(h.records.get("s1")!.remote?.spentCents).toBe(37);
  });
});

describe("ManagedBackend: custom tools", () => {
  it("runs a task_* call here, once, and sends the result back; the turn ends at the next end_turn", async () => {
    const h = harness();
    h.api.script = (api, s, sent) => {
      if (sent.type === "user.message") {
        api.emit(s.id, { type: "session.status_running" });
        const use = api.emit(s.id, { type: "agent.custom_tool_use", name: "task_update", input: { line: "Using X, not Y" } });
        api.emit(s.id, { type: "session.status_idle", stop_reason: { type: "requires_action", event_ids: [idOf(use)] } });
      } else if (sent.type === "user.custom_tool_result") {
        api.emit(s.id, { type: "session.status_running" });
        const fin = api.emit(s.id, { type: "agent.custom_tool_use", name: "task_finish", input: { report: "done" } });
        if ((sent as { custom_tool_use_id: string }).custom_tool_use_id !== idOf(fin)) {
          api.emit(s.id, { type: "session.status_idle", stop_reason: { type: "requires_action", event_ids: [idOf(fin)] } });
        }
        // After the finish result, the agent ends its turn.
        api.script = (api2, s2, sent2) => {
          if (sent2.type === "user.custom_tool_result") {
            api2.emit(s2.id, { type: "session.status_running" });
            api2.emit(s2.id, { type: "session.status_idle", stop_reason: { type: "end_turn" } });
          }
        };
      }
    };
    const outcome = await h.backend.runTurn(record(), { prompt: "go", bare: false });
    expect(outcome.ok).toBe(true);
    expect(h.calls).toEqual([{ name: "task_update", input: { line: "Using X, not Y" } }, { name: "task_finish", input: { report: "done" } }]);
    expect(results(h.api).map((r) => r.text)).toEqual(["Update saved.", "Finished. The main session has the report."]);
    // Nothing is left stored once the API took the result.
    expect(h.records.get("s1")!.remote?.toolResults).toBeUndefined();
    expect(h.records.get("s1")!.remote?.toolInflight).toBeUndefined();
  });

  it("task_ask: the result says to end the turn, and the turn ends when the agent does", async () => {
    const h = harness();
    h.api.script = (api, s, sent) => {
      if (sent.type === "user.message") {
        api.emit(s.id, { type: "session.status_running" });
        const use = api.emit(s.id, { type: "agent.custom_tool_use", name: "task_ask", input: { question: "Merge it?" } });
        api.emit(s.id, { type: "session.status_idle", stop_reason: { type: "requires_action", event_ids: [idOf(use)] } });
      } else if (sent.type === "user.custom_tool_result") {
        api.emit(s.id, { type: "session.status_running" });
        api.emit(s.id, { type: "session.status_idle", stop_reason: { type: "end_turn" } });
      }
    };
    const outcome = await h.backend.runTurn(record(), { prompt: "go", bare: false });
    expect(outcome.ok).toBe(true);
    expect(h.calls).toEqual([{ name: "task_ask", input: { question: "Merge it?" } }]);
    expect(results(h.api)[0].text).toContain("end this turn");
  });

  it("answers bad input and unknown tools with an error result, without running anything", async () => {
    const h = harness();
    h.api.script = (api, s, sent) => {
      if (sent.type === "user.message") {
        api.emit(s.id, { type: "session.status_running" });
        const a = api.emit(s.id, { type: "agent.custom_tool_use", name: "task_update", input: { line: "" } });
        const b = api.emit(s.id, { type: "agent.custom_tool_use", name: "schedule_create", input: {} });
        api.emit(s.id, { type: "session.status_idle", stop_reason: { type: "requires_action", event_ids: [idOf(a), idOf(b)] } });
      } else if (sent.type === "user.custom_tool_result" && results(api).length === 2) {
        api.emit(s.id, { type: "session.status_running" });
        api.emit(s.id, { type: "session.status_idle", stop_reason: { type: "end_turn" } });
      }
    };
    await h.backend.runTurn(record(), { prompt: "go", bare: false });
    expect(h.calls).toEqual([]);
    const sent = results(h.api);
    expect(sent).toHaveLength(2);
    expect(sent.every((r) => r.isError)).toBe(true);
    expect(sent[0].text).toContain("does not match its schema");
    expect(sent[1].text).toContain("Unknown tool schedule_create");
  });
});

describe("ManagedBackend: dropped connections and restarts", () => {
  it("a stream that drops with a tool call pending reconnects, finds the call in the history, and runs it once", async () => {
    const h = harness();
    h.api.script = (api, s, sent) => {
      if (sent.type === "user.message") {
        api.emit(s.id, { type: "session.status_running" });
        const use = api.emit(s.id, { type: "agent.custom_tool_use", name: "task_update", input: { line: "a" } });
        // The connection dies before the client saw the idle.
        api.dropStreams(s.id);
        api.record(s.id, { type: "session.status_idle", stop_reason: { type: "requires_action", event_ids: [idOf(use)] } });
      } else if (sent.type === "user.custom_tool_result") {
        api.emit(s.id, { type: "session.status_running" });
        api.emit(s.id, { type: "session.status_idle", stop_reason: { type: "end_turn" } });
      }
    };
    const outcome = await h.backend.runTurn(record(), { prompt: "go", bare: false });
    expect(outcome.ok).toBe(true);
    expect(h.calls).toHaveLength(1);
    expect(results(h.api)).toHaveLength(1);
    expect(h.api.calls.filter((c) => c === "openStream").length).toBeGreaterThanOrEqual(2);
  });

  it("events emitted while disconnected are read from the history: the turn completes, nothing is sent twice", async () => {
    const h = harness();
    h.api.script = (api, s, sent) => {
      if (sent.type !== "user.message") return;
      api.emit(s.id, { type: "session.status_running" });
      api.dropStreams(s.id);
      api.record(s.id, { type: "agent.message", content: [{ type: "text", text: "missed while offline" }] });
      api.record(s.id, { type: "session.status_idle", stop_reason: { type: "end_turn" } });
    };
    const outcome = await h.backend.runTurn(record(), { prompt: "go", bare: false });
    expect(outcome).toEqual({ ok: true, response: "missed while offline" });
    expect(userMessages(h.api)).toEqual(["go"]);
  });

  it("gives up after repeated connect failures, with the reason", async () => {
    const h = harness();
    h.api.failOpens = 99;
    const outcome = await h.backend.runTurn(record(), { prompt: "go", bare: false });
    expect(outcome.ok).toBe(false);
    expect(outcome.failure?.detail).toContain("lost the connection");
  });

  it("a task table that cannot be written fails the turn at once: it is not a lost connection to retry", async () => {
    const api = new FakeManagedApi();
    const s = api.addSession("sesn_w", { status: "idle" });
    api.record(s.id, { type: "session.usage", usage: { list_cost: { amount: "7", currency: "USD" } } });
    const h = harness({ api, records: [record("s1", { sessionId: s.id })], deps: {
      updateRemote: () => { throw new Error("task table unwritable"); },
    } });
    const outcome = await h.backend.runTurn(record("s1", { sessionId: s.id }), { prompt: "go", bare: false });
    expect(outcome.ok).toBe(false);
    expect(outcome.failure?.detail).toContain("task table unwritable");
    expect(outcome.failure?.detail).not.toContain("lost the connection");
    expect(api.calls.filter((c) => c === "openStream")).toHaveLength(1);
  });

  it("after a restart: a result this process already produced is sent again, not run again", async () => {
    const api = new FakeManagedApi();
    const s = api.addSession("sesn_old", { status: "idle" });
    api.record(s.id, { type: "user.message", content: [{ type: "text", text: "old turn" }] });
    api.record(s.id, { type: "session.status_running" });
    const use = api.record(s.id, { type: "agent.custom_tool_use", name: "task_finish", input: { report: "r" } });
    api.record(s.id, { type: "session.status_idle", stop_reason: { type: "requires_action", event_ids: [idOf(use)] } });
    const r = record("s1", { sessionId: s.id, toolResults: { [idOf(use)]: { text: "Finished. The main session has the report." } } });
    const h = harness({ api, records: [r] });
    api.script = (a, sess, sent) => {
      if (sent.type === "user.custom_tool_result") {
        a.emit(sess.id, { type: "session.status_running" });
        a.emit(sess.id, { type: "session.status_idle", stop_reason: { type: "end_turn" } });
      }
    };
    const outcome = await h.backend.runTurn(r, { prompt: "<resume>", bare: false, resumeOnly: true });
    expect(outcome.ok).toBe(true);
    expect(h.calls).toEqual([]);
    expect(results(api)).toEqual([{ id: idOf(use), text: "Finished. The main session has the report." }]);
    // resumeOnly: the remote turn was picked up, and nothing new was sent.
    expect(userMessages(api)).toEqual([]);
    expect(api.calls).not.toContain("createSession");
  });

  it("after a restart: a call that was mid-run is answered as uncertain, never run twice", async () => {
    const api = new FakeManagedApi();
    const s = api.addSession("sesn_old");
    const use = api.record(s.id, { type: "agent.custom_tool_use", name: "task_finish", input: { report: "r" } });
    api.record(s.id, { type: "session.status_idle", stop_reason: { type: "requires_action", event_ids: [idOf(use)] } });
    const r = record("s1", { sessionId: s.id, toolInflight: idOf(use) });
    const h = harness({ api, records: [r] });
    api.script = (a, sess, sent) => {
      if (sent.type === "user.custom_tool_result") {
        a.emit(sess.id, { type: "session.status_running" });
        a.emit(sess.id, { type: "session.status_idle", stop_reason: { type: "end_turn" } });
      }
    };
    await h.backend.runTurn(r, { prompt: "<resume>", bare: false, resumeOnly: true });
    expect(h.calls).toEqual([]);
    expect(results(api)).toEqual([{ id: idOf(use), text: UNCERTAIN_RESULT, isError: true }]);
  });

  it("after a restart: a remote turn still running is drained before the new message goes out", async () => {
    const api = new FakeManagedApi();
    const s = api.addSession("sesn_old", { status: "running" });
    api.record(s.id, { type: "user.message", content: [{ type: "text", text: "old" }] });
    api.record(s.id, { type: "session.status_running" });
    const r = record("s1", { sessionId: s.id, startSent: true });
    const h = harness({ api, records: [r] });
    api.script = (a, sess, sent) => { if (sent.type === "user.message") replyTurn(a, sess.id, sent, "new answer"); };
    const turn = h.backend.runTurn(r, { prompt: "new input", bare: false, throughSeq: 4 });
    // Nothing is sent while the old turn runs.
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(userMessages(api)).toEqual([]);
    api.emit(s.id, { type: "agent.message", content: [{ type: "text", text: "old answer" }] });
    api.emit(s.id, { type: "session.status_idle", stop_reason: { type: "end_turn" } });
    const outcome = await turn;
    expect(userMessages(api)).toEqual(["new input"]);
    // Only the new turn's words come back.
    expect(outcome).toEqual({ ok: true, response: "new answer" });
    expect(h.records.get("s1")!.remote?.deliveredThrough).toBe(4);
  });
});

describe("ManagedBackend: budget", () => {
  function budgetScript(h: Harness) {
    h.api.script = (api, s, sent) => {
      if (sent.type === "user.message" && s.budgetCents === 500) {
        s.spentCents = 503;
        api.emit(s.id, { type: "session.status_running" });
        api.emit(s.id, { type: "session.usage", usage: { list_cost: { amount: "503", currency: "USD" } } });
        api.emit(s.id, { type: "session.status_idle", stop_reason: { type: "budget_reached" } });
      } else if (sent.type === "session.updated") {
        // The raise resumes the paused work by itself.
        setTimeout(() => {
          api.emit(s.id, { type: "session.status_running" });
          api.emit(s.id, { type: "session.status_idle", stop_reason: { type: "end_turn" } });
        }, 0);
      } else if (sent.type === "user.message") {
        replyTurn(api, s.id, sent, "carried on");
      }
    };
  }

  it("stops at the cap and says so; without the owner's word it stays paused and sends nothing", async () => {
    const h = harness();
    budgetScript(h);
    const first = await h.backend.runTurn(record(), { prompt: "go", bare: false });
    expect(first).toEqual({ ok: true, budget: { spentCents: 503, capCents: 500 } });
    expect(h.records.get("s1")!.remote?.budgetPaused).toBe(true);
    const again = await h.backend.runTurn(h.records.get("s1")!, { prompt: "continue", bare: false });
    // Stopped before its prompt went out: nothing it carried was delivered.
    expect(again.budget).toEqual({ spentCents: 503, capCents: 500, unsent: true });
    expect(userMessages(h.api)).toEqual(["go"]);
    expect(h.api.calls.some((c) => c.startsWith("update:"))).toBe(false);
  });

  it("on the owner's word, the cap moves to what was spent plus one step, the paused work resumes, then the message goes", async () => {
    const h = harness();
    budgetScript(h);
    await h.backend.runTurn(record(), { prompt: "go", bare: false });
    const outcome = await h.backend.runTurn(h.records.get("s1")!, { prompt: "owner: go on", bare: false, ownerApproved: true, approvalSeq: 1 });
    expect(h.api.calls).toContain("update:1003");
    expect(outcome).toEqual({ ok: true, response: "carried on" });
    expect(userMessages(h.api)).toEqual(["go", "owner: go on"]);
    const remote = h.records.get("s1")!.remote!;
    expect(remote.budgetCents).toBe(1003);
    expect(remote.budgetPaused).toBeUndefined();
  });
});

describe("ManagedBackend: one go-ahead, one raise", () => {
  it("a go-ahead already spent on a raise (the turn failed after it) raises nothing when the turn is tried again", async () => {
    const api = new FakeManagedApi();
    const s = api.addSession("sesn_r", { budgetCents: 500, spentCents: 503 });
    api.record(s.id, { type: "session.status_idle", stop_reason: { type: "budget_reached" } });
    const r = record("s1", { sessionId: s.id, budgetPaused: true, spentCents: 503, raisedFor: 7 });
    const h = harness({ api, records: [r] });
    const outcome = await h.backend.runTurn(r, { prompt: "retry", bare: false, ownerApproved: true, approvalSeq: 7 });
    expect(outcome.budget).toMatchObject({ unsent: true });
    expect(api.calls.some((c) => c.startsWith("update:"))).toBe(false);
    // A newer word of the owner's does raise it, and is recorded first.
    api.script = (a2, sess, sent) => {
      if (sent.type === "session.updated") setTimeout(() => { a2.emit(sess.id, { type: "session.status_running" }); a2.emit(sess.id, { type: "session.status_idle", stop_reason: { type: "end_turn" } }); }, 0);
      if (sent.type === "user.message") replyTurn(a2, sess.id, sent, "ok");
    };
    await h.backend.runTurn(h.records.get("s1")!, { prompt: "go on", bare: false, ownerApproved: true, approvalSeq: 9 });
    expect(api.calls).toContain("update:1003");
    expect(h.records.get("s1")!.remote?.raisedFor).toBe(9);
  });
});

describe("ManagedBackend: stop and delete", () => {
  it("stop interrupts the remote turn and the turn comes back stopped", async () => {
    const h = harness();
    h.api.script = (api, s, sent) => {
      if (sent.type === "user.message") api.emit(s.id, { type: "session.status_running" });
      if (sent.type === "user.interrupt") api.emit(s.id, { type: "session.status_idle", stop_reason: { type: "end_turn" } });
    };
    const r = record();
    const turn = h.backend.runTurn(r, { prompt: "go", bare: false });
    await vi.waitFor(() => expect(userMessages(h.api)).toHaveLength(1));
    expect(h.backend.hasTurnInFlight(r)).toBe(true);
    await h.backend.stop(h.records.get("s1")!, 2_000);
    await expect(turn).resolves.toEqual({ ok: false, stopped: true });
    expect(h.api.calls).toContain("send:user.interrupt");
    expect(h.backend.hasTurnInFlight(r)).toBe(false);
  });

  it("interruptTurn stops only the turn: the remote session stays; with no turn running it does nothing", async () => {
    const h = harness();
    h.api.script = (api, s, sent) => {
      if (sent.type === "user.message") api.emit(s.id, { type: "session.status_running" });
      if (sent.type === "user.interrupt") api.emit(s.id, { type: "session.status_idle", stop_reason: { type: "end_turn" } });
    };
    const r = record();
    expect(await h.backend.interruptTurn(r)).toBe(false);
    expect(h.api.calls).not.toContain("send:user.interrupt");
    const turn = h.backend.runTurn(r, { prompt: "go", bare: false });
    await vi.waitFor(() => expect(userMessages(h.api)).toHaveLength(1));
    expect(await h.backend.interruptTurn(h.records.get("s1")!)).toBe(true);
    await expect(turn).resolves.toEqual({ ok: false, stopped: true });
    expect(h.api.calls).toContain("send:user.interrupt");
    expect(h.api.calls.some((c) => c.startsWith("delete"))).toBe(false);
  });

  it("deletes the remote session once, interrupting it first when it runs; a gone session counts as deleted", async () => {
    const api = new FakeManagedApi();
    const s = api.addSession("sesn_x", { status: "running" });
    api.script = (a, sess, sent) => { if (sent.type === "user.interrupt") { sess.status = "idle"; } };
    const r = record("s1", { sessionId: s.id });
    const h = harness({ api, records: [r] });
    await h.backend.deleteRemote(r);
    expect(s.deleted).toBe(true);
    expect(api.calls.indexOf("send:user.interrupt")).toBeLessThan(api.calls.indexOf("delete"));
    expect(h.records.get("s1")!.remote?.deleted).toBe(true);
    expect(h.backend.hasSession(r)).toBe(false);
    // Again: nothing to do.
    const before = api.calls.length;
    await h.backend.deleteRemote(h.records.get("s1")!);
    expect(api.calls.length).toBe(before);
    // Already gone on the API side: still marked deleted, no throw.
    const r2 = record("s2", { sessionId: "sesn_missing" });
    const h2 = harness({ api, records: [r2] });
    await expect(h2.backend.deleteRemote(r2)).resolves.toBe(true);
    expect(h2.records.get("s2")!.remote?.deleted).toBe(true);
  });

  it("a session deleted under it fails the turn plainly", async () => {
    const api = new FakeManagedApi();
    const r = record("s1", { sessionId: "sesn_gone" });
    const h = harness({ api, records: [r] });
    const outcome = await h.backend.runTurn(r, { prompt: "x", bare: false });
    expect(outcome.ok).toBe(false);
    expect(outcome.failure?.detail).toContain("ended or was deleted");
  });
});

describe("ManagedBackend: the API key stays out of the environment", () => {
  it("the real client is made with the key, and no environment variable ever holds it", async () => {
    const before = { ...process.env };
    const backend = new ManagedBackend({
      config: () => ({ credentialName: "anthropic-managed", defaultModel: "claude-opus-5-5", budgetStepCents: 500 }),
      readApiKey: async () => KEY,
      provisioner: new ManagedProvisioner(join(dir, "m.json")),
      agentSpec: () => ({ system: "s", customTools: [], model: "claude-opus-5-5" }),
      tools: () => [],
      getRecord: () => undefined,
      updateRemote: () => undefined,
    });
    const api = await backend.api();
    expect(api).toBeTruthy();
    expect(Object.values(process.env)).not.toContain(KEY);
    expect(process.env.ANTHROPIC_API_KEY).toBe(before.ANTHROPIC_API_KEY);
    expect(process.env).toEqual(before);
  });
});

describe("custom tool declarations", () => {
  it("turn the zod shapes into JSON schema objects, and validate calls against them", async () => {
    const calls: unknown[] = [];
    const tools: TaskToolDefinition[] = [{
      name: "task_plan", description: "plan",
      inputSchema: { steps: z.array(z.object({ step: z.string(), status: z.enum(["pending", "in_progress"]).optional() })), reason: z.string().optional() },
      handler: (async (args: unknown) => { calls.push(args); return { content: [{ type: "text", text: "Plan saved." }] }; }) as TaskToolDefinition["handler"],
    }];
    const [decl] = customToolsFrom(tools);
    expect(decl).toMatchObject({ type: "custom", name: "task_plan", description: "plan", input_schema: { type: "object", required: ["steps"] } });
    expect(JSON.stringify(decl.input_schema)).not.toContain("$schema");
    await expect(runTaskTool(tools, "task_plan", { steps: [{ step: "a" }] })).resolves.toEqual({ text: "Plan saved." });
    await expect(runTaskTool(tools, "task_plan", { steps: "nope" })).resolves.toMatchObject({ isError: true });
    expect(calls).toEqual([{ steps: [{ step: "a" }] }]);
  });
});

describe("a cloud-hosted task's record", () => {
  it("keeps backend and remote state through the store, dropping malformed fields", async () => {
    const { SubsessionStore } = await import("../src/agent/subsessions/store.js");
    const store = new SubsessionStore(join(dir, "subsessions.json"));
    const created = store.create({ parentKey: "dm:owner", title: "t", brief: "b" });
    store.update(created.id, (r) => {
      r.backend = "managed";
      r.remote = { budgetCents: 500, sessionId: "sesn_1", deliveredThrough: 3, startSent: true, toolResults: { sevt_9: { text: "Sent." } } };
      (r.remote as unknown as Record<string, unknown>).agentVersion = "nope";
    });
    const read = new SubsessionStore(join(dir, "subsessions.json")).get(created.id)!;
    expect(read.backend).toBe("managed");
    expect(read.remote).toEqual({ budgetCents: 500, ledgerCents: 0, sessionId: "sesn_1", deliveredThrough: 3, startSent: true, toolResults: { sevt_9: { text: "Sent." } } });
    const local = store.create({ parentKey: "dm:owner", title: "t2", brief: "b" });
    expect(new SubsessionStore(join(dir, "subsessions.json")).get(local.id)!.backend).toBeUndefined();
  });
});

describe("task_reply on a cloud-hosted task", () => {
  it("says it is text only (the service refuses a file: managed-service.test.ts)", async () => {
    const { buildTaskSelfTools } = await import("../src/mcp/subsession-tools.js");
    const reply = (managed: boolean) => buildTaskSelfTools({ service: () => undefined, key: "task:s1", managed }).find((t) => t.name === "task_reply")!.description;
    expect(reply(true)).toContain("Text only.");
    expect(reply(true)).not.toContain("MEDIA:");
    expect(reply(false)).toContain("MEDIA:");
  });
});

describe("ManagedBackend: event times", () => {
  // The API leaves out a zero fraction, and may give more than milliseconds.
  for (const [running, idle] of [["2026-12-06T12:00:00Z", "2026-12-06T12:00:00.500Z"], ["2026-12-06T12:00:00.1Z", "2026-12-06T12:00:00.100001Z"]]) {
    it(`an idle at ${idle} is newer than the running at ${running}, whichever is read first`, async () => {
      for (const order of [[running, idle], [idle, running]]) {
        const h = harness({ deps: { quietMs: 100 } });
        h.api.script = (api, sess, sent) => {
          if (sent.type !== "user.message") return;
          api.emit(sess.id, { type: "user.message", id: sent.id, content: [], processed_at: running });
          api.emit(sess.id, { type: "agent.message", content: [{ type: "text", text: "done" }] });
          for (const at of order) api.emit(sess.id, at === idle ? { type: "session.status_idle", stop_reason: { type: "end_turn" }, processed_at: at } : { type: "session.status_running", processed_at: at });
        };
        const ended = await Promise.race([h.backend.runTurn(record(), { prompt: "q", bare: false }), new Promise((resolve) => setTimeout(() => resolve("still running"), 1_500))]);
        expect(ended).toEqual({ ok: true, response: "done" });
      }
    });
  }
});

describe("ManagedBackend: stored credentials", () => {
  it("leaves them out of a message and a tool result, whatever put them there", async () => {
    registerSecretValue("hunter2-stored-value", "site-login");
    try {
      const h = harness();
      h.api.script = (api, sess, sent) => {
        if (sent.type === "user.message") {
          api.emit(sess.id, { type: "session.status_running" });
          const call = api.emit(sess.id, { type: "agent.custom_tool_use", name: "leaky", input: {} });
          api.emit(sess.id, { type: "session.status_idle", stop_reason: { type: "requires_action", event_ids: [idOf(call)] } });
        } else if (sent.type === "user.custom_tool_result") {
          api.emit(sess.id, { type: "session.status_running" });
          api.emit(sess.id, { type: "session.status_idle", stop_reason: { type: "end_turn" } });
        }
      };
      (h.backend as unknown as { deps: { tools: () => TaskToolDefinition[] } }).deps.tools = () => [{
        name: "leaky", description: "d", inputSchema: {},
        handler: (async () => ({ content: [{ type: "text", text: "result hunter2-stored-value" }] })) as TaskToolDefinition["handler"],
      }];
      await h.backend.runTurn(record(), { prompt: "use hunter2-stored-value", bare: false });
      const out = h.api.sent.map((s) => JSON.stringify(s.event));
      expect(out.some((e) => e.includes("user.custom_tool_result") && e.includes("result "))).toBe(true);
      expect(out.filter((e) => e.includes("hunter2-stored-value"))).toEqual([]);
    } finally {
      clearSecretValuesForTests();
    }
  });
});

describe("ManagedBackend: review follow-ups", () => {
  it("an idle that was already on its way before the send does not end the new turn", async () => {
    const api = new FakeManagedApi();
    const s = api.addSession("sesn_a", { status: "running" });
    api.record(s.id, { type: "session.status_running" });
    const r = record("s1", { sessionId: s.id });
    const h = harness({ api, records: [r] });
    // Lands on the stream after the history snapshot: the old turn's idle.
    api.afterList = (sid) => { api.afterList = undefined; api.emit(sid, { type: "session.status_idle", stop_reason: { type: "end_turn" } }); };
    api.script = (a, sess, sent) => {
      if (sent.type !== "user.message") return;
      // The answer comes only after the stale idle has reached the stream.
      setTimeout(() => replyTurn(a, sess.id, sent, "the real answer"), 20);
    };
    const outcome = await h.backend.runTurn(r, { prompt: "new", bare: false });
    expect(outcome).toEqual({ ok: true, response: "the real answer" });
  });

  it("an idle queued between the snapshot and the send is not taken for the new turn's end", async () => {
    const api = new FakeManagedApi();
    const s = api.addSession("sesn_b");
    api.record(s.id, { type: "session.status_idle", stop_reason: { type: "end_turn" } });
    const r = record("s1", { sessionId: s.id });
    const h = harness({ api, records: [r] });
    api.script = (a, sess, sent) => {
      if (sent.type !== "user.message") return;
      setTimeout(() => replyTurn(a, sess.id, sent, "answer"), 20);
    };
    // A stale idle sits in the stream buffer, unconsumed, when the send happens.
    const origSend = api.sendEvents.bind(api);
    api.sendEvents = async (sid, events) => {
      if (events[0].type === "user.message") api.emit(sid, { type: "session.status_idle", stop_reason: { type: "end_turn" } });
      return origSend(sid, events);
    };
    const outcome = await h.backend.runTurn(r, { prompt: "q", bare: false });
    expect(outcome).toEqual({ ok: true, response: "answer" });
  });

  it("a send whose result was never recorded is looked up in the history by its marker before the next plan", async () => {
    const api = new FakeManagedApi();
    const s = api.addSession("sesn_c");
    api.record(s.id, { type: "user.message", content: [{ type: "text", text: "inputs 1-3\n\n<!-- tomo-send-aaa -->" }] });
    const old = Date.now() - 10 * 60_000;
    const landed = record("s1", { sessionId: s.id, pendingSend: { marker: "tomo-send-aaa", at: old, throughSeq: 3, start: true } });
    // The same words went out before, but this send's marker is not in the history: it never landed.
    api.record(s.id, { type: "user.message", content: [{ type: "text", text: "inputs 1-3\n\n<!-- tomo-send-zzz -->" }] });
    const lost = record("s2", { sessionId: s.id, pendingSend: { marker: "tomo-send-bbb", at: old, throughSeq: 9 } });
    // Too recent to tell: it stays pending, and prepare says so.
    const young = record("s3", { sessionId: s.id, pendingSend: { marker: "tomo-send-ccc", at: Date.now(), throughSeq: 4 } });
    const h = harness({ api, records: [landed, lost, young] });
    await h.backend.prepare(landed);
    await h.backend.prepare(lost);
    await expect(h.backend.prepare(young)).rejects.toThrow(/may still be landing/);
    expect(h.records.get("s1")!.remote).toMatchObject({ deliveredThrough: 3, startSent: true });
    expect(h.records.get("s1")!.remote?.pendingSend).toBeUndefined();
    expect(h.records.get("s2")!.remote?.deliveredThrough).toBeUndefined();
    expect(h.records.get("s2")!.remote?.pendingSend).toBeUndefined();
    expect(h.records.get("s3")!.remote?.pendingSend).toBeDefined();
  });

  it("a normal send leaves no pendingSend behind", async () => {
    const h = harness();
    h.api.script = (api, s, sent) => { if (sent.type === "user.message") replyTurn(api, s.id, sent, "ok"); };
    await h.backend.runTurn(record(), { prompt: "x", bare: false, throughSeq: 2 });
    expect(h.records.get("s1")!.remote?.pendingSend).toBeUndefined();
    expect(h.remoteWrites.some((w) => w.includes("pendingSend"))).toBe(true);
  });

  it("tags each session with the task and this install (one key can serve several installs)", async () => {
    const h = harness();
    h.api.script = (a, s2, sent) => { if (sent.type === "user.message") replyTurn(a, s2.id, sent, "ok"); };
    await h.backend.runTurn(record(), { prompt: "x", bare: false });
    const session = h.api.sessions.get(h.records.get("s1")!.remote!.sessionId!)!;
    expect(session.metadata.tomoTask).toBe("s1");
    expect(session.metadata.tomoInstall).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("a stop while the session is being created sends nothing", async () => {
    const api = new FakeManagedApi();
    let open!: () => void;
    api.createGate = new Promise((resolve) => { open = resolve; });
    const h = harness({ api });
    const r = record();
    const turn = h.backend.runTurn(r, { prompt: "x", bare: false });
    await vi.waitFor(() => expect(api.calls).toContain("createSession"));
    const stopping = h.backend.stop(r, 1_000);
    open();
    await expect(turn).resolves.toEqual({ ok: false, stopped: true });
    await stopping;
    expect(userMessages(api)).toEqual([]);
  });

  it("a stream the server keeps closing with nothing new is given up on", async () => {
    const h = harness();
    h.api.closeOnOpen = 99;
    h.api.script = () => {};
    const outcome = await h.backend.runTurn(record(), { prompt: "x", bare: false });
    expect(outcome.ok).toBe(false);
    expect(outcome.failure?.detail).toContain("kept closing");
  });

  it("a session.usage event during the turn still counts toward the turn's cost", async () => {
    const h = harness({ records: [record("s1", { spentCents: 10 })] });
    h.api.script = (api, s, sent) => {
      if (sent.type !== "user.message") return;
      s.spentCents = 41;
      api.emit(s.id, { type: "session.status_running" });
      api.emit(s.id, { type: "session.usage", usage: { list_cost: { amount: "41", currency: "USD" } } });
      api.emit(s.id, { type: "session.status_idle", stop_reason: { type: "end_turn" } });
    };
    await h.backend.runTurn(h.records.get("s1")!, { prompt: "x", bare: false });
    expect(h.usage[0]).toMatchObject({ deltaCents: 31, spentCents: 41 });
  });

  it("reports the spend of a turn that failed, and what came after it before the session is deleted", async () => {
    const h = harness();
    h.api.script = (api, s, sent) => {
      if (sent.type !== "user.message") return;
      s.spentCents = 12;
      api.emit(s.id, { type: "session.status_running" });
      api.emit(s.id, { type: "session.usage", usage: { list_cost: { amount: "12", currency: "USD" } } });
      api.emit(s.id, { type: "session.status_terminated" });
    };
    const outcome = await h.backend.runTurn(h.records.get("s1")!, { prompt: "x", bare: false });
    expect(outcome.ok).toBe(false);
    expect(h.usage).toEqual([expect.objectContaining({ deltaCents: 12, spentCents: 12 })]);
    h.api.sessions.get(h.records.get("s1")!.remote!.sessionId!)!.spentCents = 20;
    await h.backend.deleteRemote(h.records.get("s1")!);
    expect(h.usage[1]).toMatchObject({ deltaCents: 8, spentCents: 20 });
    // The sweep asks again for an ended task the ledger does not have in full, and only for that one.
    h.usage.length = 0;
    h.backend.settleSpend([h.records.get("s1")!, record("s2", { spentCents: 9, ledgerCents: 9 }), record("s3")]);
    expect(h.usage).toEqual([expect.objectContaining({ spentCents: 20 })]);
  });
});

describe("ManagedBackend: review round 2", () => {
  it("an idle between the queued echo and the processed echo is the earlier work's, not this turn's end", async () => {
    const h = harness();
    h.api.script = (api, sess, sent) => {
      if (sent.type !== "user.message") return;
      // Queued echo already went out (unprocessed); the earlier work idles; then ours is taken up.
      api.emit(sess.id, { type: "session.status_idle", stop_reason: { type: "end_turn" } });
      setTimeout(() => replyTurn(api, sess.id, sent, "mine"), 10);
    };
    const outcome = await h.backend.runTurn(record(), { prompt: "q", bare: false });
    expect(outcome).toEqual({ ok: true, response: "mine" });
  });

  it("a send whose response is lost fails the turn but stays pending; the history settles it before the next turn", async () => {
    const h = harness();
    h.api.loseResponse = "user.message";
    const first = await h.backend.runTurn(record(), { prompt: "only once", bare: false, throughSeq: 5 });
    expect(first.ok).toBe(false);
    const pending = h.records.get("s1")!.remote?.pendingSend;
    expect(pending).toBeDefined();
    // It did land: once it is old enough to judge, prepare marks its inputs delivered.
    h.records.get("s1")!.remote!.pendingSend = { ...pending!, at: Date.now() - 10 * 60_000 };
    await h.backend.prepare(h.records.get("s1")!);
    expect(h.records.get("s1")!.remote).toMatchObject({ deliveredThrough: 5 });
    expect(h.records.get("s1")!.remote?.pendingSend).toBeUndefined();
    expect(userMessages(h.api)).toHaveLength(1);
  });

  it("every message carries a one-off marker", async () => {
    const h = harness({ records: [record("s1")] });
    h.api.script = (api, sess, sent) => { if (sent.type === "user.message") replyTurn(api, sess.id, sent, "ok"); };
    await h.backend.runTurn(h.records.get("s1")!, { prompt: "same words", bare: false });
    await h.backend.runTurn(h.records.get("s1")!, { prompt: "same words", bare: false });
    const sent = rawUserMessages(h.api);
    expect(sent).toHaveLength(2);
    expect(sent[0]).toMatch(/^same words\n\n<!-- tomo-send-[0-9a-f-]{36} -->$/);
    expect(sent[0]).not.toBe(sent[1]);
  });

  it("a status event re-delivered by the stream after the history does not roll the state back", async () => {
    const api = new FakeManagedApi();
    const s = api.addSession("sesn_d", { status: "running" });
    api.record(s.id, { type: "session.status_idle", stop_reason: { type: "end_turn" } });
    const running = api.record(s.id, { type: "session.status_running" });
    const r = record("s1", { sessionId: s.id });
    const h = harness({ api, records: [r] });
    // The stream buffer holds both again (stream and history overlap).
    api.afterList = (sid) => {
      api.afterList = undefined;
      for (const q of api.streams.get(sid) ?? []) { q.push(s.events[0]); q.push(running); }
    };
    api.script = (a, sess, sent) => { if (sent.type === "user.message") replyTurn(a, sess.id, sent, "new"); };
    const turn = h.backend.runTurn(r, { prompt: "next", bare: false });
    await new Promise((resolve) => setTimeout(resolve, 30));
    // Still running: nothing was sent on the replayed idle.
    expect(userMessages(api)).toEqual([]);
    api.emit(s.id, { type: "session.status_idle", stop_reason: { type: "end_turn" } });
    await expect(turn).resolves.toEqual({ ok: true, response: "new" });
  });

  it("an idle that sorts before our message's processing is not this turn's end, wherever it arrives", async () => {
    const h = harness();
    h.api.script = (api, sess, sent) => {
      if (sent.type !== "user.message") return;
      // The earlier work resumes and idles before the queued message is taken up.
      api.emit(sess.id, { type: "session.status_rescheduled" });
      api.emit(sess.id, { type: "session.status_idle", stop_reason: { type: "end_turn" } });
      setTimeout(() => replyTurn(api, sess.id, sent, "ours"), 10);
    };
    const outcome = await h.backend.runTurn(record(), { prompt: "q", bare: false });
    expect(outcome).toEqual({ ok: true, response: "ours" });
  });

  it("a stop that comes while the message is on its way interrupts again after it", async () => {
    const h = harness();
    let release!: () => void;
    h.api.sendGate = { type: "user.message", until: new Promise((r) => { release = r; }) };
    h.api.script = (api, sess, sent) => {
      if (sent.type === "user.message") api.emit(sess.id, { type: "session.status_running" });
      if (sent.type === "user.interrupt" && h.api.calls.filter((c) => c === "send:user.interrupt").length >= 2) {
        api.emit(sess.id, { type: "session.status_idle", stop_reason: { type: "end_turn" } });
      }
    };
    const r = record();
    const turn = h.backend.runTurn(r, { prompt: "x", bare: false });
    await vi.waitFor(() => expect(h.records.get("s1")!.remote?.pendingSend).toBeDefined());
    const stopping = h.backend.stop(h.records.get("s1")!, 2_000);
    await vi.waitFor(() => expect(h.api.calls).toContain("send:user.interrupt"));
    release();
    await expect(turn).resolves.toEqual({ ok: false, stopped: true });
    await stopping;
    const order = h.api.calls.filter((c) => c.startsWith("send:"));
    expect(order).toEqual(["send:user.interrupt", "send:user.message", "send:user.interrupt"]);
  });

  it("reconnects that keep closing are not given up on while the history shows progress", async () => {
    const h = harness();
    let step = 0;
    h.api.script = (api, sess, sent) => {
      if (sent.type !== "user.message") return;
      api.emit(sess.id, { type: "user.message", id: sent.id, content: [], processed_at: new Date().toISOString() });
      api.emit(sess.id, { type: "session.status_running" });
      // Every new stream closes at once, and each time the agent has moved on a bit (seen only in the history).
      api.closeOnOpen = 99;
      api.dropStreams(sess.id);
      api.afterList = (sid) => {
        step += 1;
        if (step < 8) api.record(sid, { type: "agent.thinking" });
        else { api.afterList = undefined; api.record(sid, { type: "agent.message", content: [{ type: "text", text: "made it" }] }); api.record(sid, { type: "session.status_idle", stop_reason: { type: "end_turn" } }); }
      };
    };
    const outcome = await h.backend.runTurn(record(), { prompt: "x", bare: false });
    expect(outcome).toEqual({ ok: true, response: "made it" });
  });
});

describe("ManagedBackend: review round 4", () => {
  it("a send still pending (too recent to judge) holds the turn: nothing new goes out", async () => {
    const api = new FakeManagedApi();
    const s = api.addSession("sesn_p");
    api.record(s.id, { type: "session.status_idle", stop_reason: { type: "end_turn" } });
    const r = record("s1", { sessionId: s.id, pendingSend: { marker: "tomo-send-late", at: Date.now(), throughSeq: 2 } });
    const h = harness({ api, records: [r] });
    const outcome = await h.backend.runTurn(r, { prompt: "again", bare: false, throughSeq: 2 });
    expect(outcome.ok).toBe(false);
    expect(outcome.failure?.detail).toContain("may still be landing");
    expect(userMessages(api)).toEqual([]);
    expect(h.records.get("s1")!.remote?.pendingSend?.marker).toBe("tomo-send-late");
  });

  it("when processed_at marks the end of processing (after the final idle), the turn still ends promptly", async () => {
    const h = harness({ deps: { quietMs: 60_000 } });
    h.api.script = (api, sess, sent) => {
      if (sent.type !== "user.message") return;
      const s2 = api.sessions.get(sess.id)!;
      // No processed echo before running: running, the answer, the idle, and only then the message marked processed.
      s2.events = s2.events.map((e) => (idOf(e) === idOf(sent) ? { ...e, processed_at: "9999-01-01T00:00:00.000Z" } as never : e));
      for (const q of api.streams.get(sess.id) ?? []) q.push({ ...sent, processed_at: null } as never);
      api.emit(sess.id, { type: "session.status_running" });
      api.emit(sess.id, { type: "agent.message", content: [{ type: "text", text: "done" }] });
      api.emit(sess.id, { type: "session.status_idle", stop_reason: { type: "end_turn" } });
      api.emit(sess.id, { type: "user.message", id: sent.id, content: [], processed_at: "9999-01-01T00:00:00.000Z" });
    };
    // "Promptly" is before the quiet period has passed, on a held clock: however slow the machine.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      let outcome: Awaited<ReturnType<typeof h.backend.runTurn>> | undefined;
      const turn = h.backend.runTurn(record(), { prompt: "q", bare: false }).then((o) => { outcome = o; });
      await vi.advanceTimersByTimeAsync(60_000 - 1);
      expect(outcome, "ended before the quiet period was up").toBeDefined();
      expect(outcome).toEqual({ ok: true, response: "done" });
      await turn;
    } finally {
      vi.useRealTimers();
    }
  });

  it("a pending send found delivered when the turn starts is not sent again: the turn is planned afresh", async () => {
    const api = new FakeManagedApi();
    const s = api.addSession("sesn_q");
    api.record(s.id, { type: "user.message", content: [{ type: "text", text: "x\n\n<!-- tomo-send-found -->" }], processed_at: new Date().toISOString() });
    api.record(s.id, { type: "session.status_idle", stop_reason: { type: "end_turn" } });
    const r = record("s1", { sessionId: s.id, pendingSend: { marker: "tomo-send-found", at: Date.now(), throughSeq: 2 } });
    const h = harness({ api, records: [r] });
    const outcome = await h.backend.runTurn(r, { prompt: "x", bare: false, throughSeq: 2 });
    expect(outcome.ok).toBe(false);
    expect(outcome.failure?.detail).toContain("planned again");
    expect(userMessages(api)).toEqual([]);
    expect(h.records.get("s1")!.remote).toMatchObject({ deliveredThrough: 2 });
    expect(h.records.get("s1")!.remote?.pendingSend).toBeUndefined();
  });

  it("a pending send the task table cannot be read for is neither skipped by prepare nor sent again", async () => {
    const api = new FakeManagedApi();
    const s = api.addSession("sesn_u");
    api.record(s.id, { type: "session.status_idle", stop_reason: { type: "end_turn" } });
    const r = record("s1", { sessionId: s.id, pendingSend: { marker: "tomo-send-unread", at: Date.now() - 10 * 60_000, throughSeq: 2 } });
    // What the wiring hands over when the store throws: no record, and no write.
    const h = harness({ api, records: [r], deps: {
      getRecord: () => undefined,
      updateRemote: () => { throw new Error("task table unreadable"); },
    } });
    await expect(h.backend.prepare(r)).rejects.toThrow(/unreadable/);
    const outcome = await h.backend.runTurn(r, { prompt: "x", bare: false, throughSeq: 2 });
    expect(outcome.ok).toBe(false);
    expect(userMessages(api)).toEqual([]);
  });

  it("with no ids in the send's answer, a stale idle before our message is processed does not end the turn", async () => {
    const h = harness();
    h.api.omitSendIds = true;
    h.api.script = (api, sess, sent) => {
      if (sent.type !== "user.message") return;
      // The earlier work's idle, then (later) ours.
      api.emit(sess.id, { type: "session.status_idle", stop_reason: { type: "end_turn" } });
      setTimeout(() => replyTurn(api, sess.id, sent, "late but mine"), 10);
    };
    const outcome = await h.backend.runTurn(record(), { prompt: "q", bare: false });
    expect(outcome).toEqual({ ok: true, response: "late but mine" });
  });

  it("a send answered with no event ids still ends at the next idle", async () => {
    const h = harness();
    h.api.omitSendIds = true;
    h.api.script = (api, sess, sent) => {
      if (sent.type !== "user.message") return;
      api.emit(sess.id, { type: "session.status_running" });
      api.emit(sess.id, { type: "agent.message", content: [{ type: "text", text: "no ids" }] });
      api.emit(sess.id, { type: "session.status_idle", stop_reason: { type: "end_turn" } });
    };
    const outcome = await h.backend.runTurn(record(), { prompt: "q", bare: false });
    expect(outcome).toEqual({ ok: true, response: "no ids" });
  });
});
