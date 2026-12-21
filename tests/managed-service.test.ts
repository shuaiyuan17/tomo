/**
 * A cloud-hosted task end to end: the real SubsessionService, the real
 * task_* tools (managed variant) and ManagedBackend, against the in-process
 * fake of the Managed Agents API.
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_SUBSESSIONS, type SubsessionConfig } from "../src/config/subsessions.js";
import { SubsessionService } from "../src/agent/subsessions/service.js";
import { SubsessionStore } from "../src/agent/subsessions/store.js";
import { ManagedBackend } from "../src/agent/managed/backend.js";
import { ManagedProvisioner } from "../src/agent/managed/provision.js";
import { customToolsFrom, type TaskToolDefinition } from "../src/agent/managed/tools.js";
import { buildTaskSelfTools } from "../src/mcp/subsession-tools.js";
import { buildTaskOwnerTools } from "../src/mcp/subsession-tools.js";
import { FakeManagedApi, type FakeSession } from "./helpers/fake-managed-api.js";
import type { ManagedEvent } from "../src/agent/managed/api.js";
import type { SubsessionServiceDeps } from "../src/agent/subsessions/service-types.js";
import type { RuntimeToolResult } from "../src/runtime/types.js";

let dir = "";
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "tomo-managed-svc-")); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

interface H {
  service: SubsessionService;
  store: SubsessionStore;
  api: FakeManagedApi;
  backend: ManagedBackend;
  /** The service's deps, by reference: a test may swap one. */
  deps: SubsessionServiceDeps;
  notes: Map<string, string[]>;
  notices: string[];
  localTurns: string[];
  enabled: boolean;
}

function harness(opts: { api?: FakeManagedApi; store?: SubsessionStore; cfg?: Partial<SubsessionConfig> } = {}): H {
  const store = opts.store ?? new SubsessionStore(join(dir, "subsessions.json"), { strictTransitions: true });
  const api = opts.api ?? new FakeManagedApi();
  const h = { store, api, notes: new Map<string, string[]>(), notices: [] as string[], localTurns: [] as string[], enabled: true } as H;
  const tools = (key: string) => buildTaskSelfTools({ service: () => h.service, key, managed: true }) as unknown as TaskToolDefinition[];
  h.backend = new ManagedBackend({
    config: () => ({ credentialName: "anthropic-managed", defaultModel: "claude-opus-5-5", budgetStepCents: 500 }),
    readApiKey: async () => "sk-ant-api03-test-key-0123456789abcdef",
    createApi: () => api,
    provisioner: new ManagedProvisioner(join(dir, "managed-agents.json")),
    agentSpec: () => ({ system: "sys", customTools: customToolsFrom(tools("task:s0")), model: "claude-opus-5-5" }),
    tools,
    getRecord: (id) => store.get(id),
    updateRemote: (id, patch) => store.update(id, (r) => { r.remote ??= { budgetCents: 0 }; patch(r.remote); })?.remote,
    noteToolUse: (key) => h.service.noteToolUse(key),
    quietMs: 2_000,
    reconnectDelayMs: 1,
  });
  h.deps = {
    store,
    config: () => ({ ...DEFAULT_SUBSESSIONS, enabled: true, ...opts.cfg }),
    runTaskTurn: async (key) => { h.localTurns.push(key); return { ok: true }; },
    noticeToScope: async (_to, text) => { h.notices.push(text); },
    noticeOwner: async (text) => { h.notices.push(text); },
    queuePendingNote: (key, note) => { h.notes.set(key, [...(h.notes.get(key) ?? []), note]); return true; },
    // One transaction: a companion write that throws keeps no note.
    queuePendingNoteWith: (key, note, also) => {
      try { also(); } catch { return false; }
      h.notes.set(key, [...(h.notes.get(key) ?? []), note]);
      return true;
    },
    persistPendingNotes: () => true,
    hasPendingNote: (key, pred) => (h.notes.get(key) ?? []).some(pred),
    wakeScope: () => {},
    contextUsage: () => undefined,
    cronJobCount: () => 0,
    removeCronJobs: () => {},
    stopSession: async () => {},
    registryReadable: () => true,
    hasSdkSession: () => false,
    ensureRegistryEntry: () => {},
    unlinkRegistryEntry: () => {},
    registryTaskKeys: () => [],
    isStopping: () => false,
    // The subscription's quota is nearly gone: a cloud task does not care.
    quotaReading: () => ({ window: "five_hour", percent: 99 }),
    managedBackend: () => (h.enabled ? h.backend : undefined),
    managedLimits: () => (h.enabled ? { budgetCents: 500 } : undefined),
    managedCleanup: () => h.backend,
  };
  h.service = new SubsessionService(h.deps);
  return h;
}

/** As the agent, call a custom tool; returns the event's id. */
function emitToolUse(api: FakeManagedApi, sessionId: string, name: string, input: unknown): string {
  const event = api.emit(sessionId, { type: "agent.custom_tool_use", name, input });
  if (event.type !== "agent.custom_tool_use") throw new Error(`emitted ${event.type}`);
  return event.id;
}

/** The text of a tool result's first block. */
const firstText = (result: RuntimeToolResult): string => {
  const block = result.content[0];
  if (block?.type !== "text") throw new Error("the result has no text block first");
  return block.text;
};

/** The agent: on its start message, plan, then finish with a report. */
function finishingAgent(report: string) {
  return (api: FakeManagedApi, s: FakeSession, sent: ManagedEvent) => {
    if (sent.type === "user.message") {
      api.emit(s.id, { type: "session.status_running" });
      const plan = emitToolUse(api, s.id, "task_plan", { steps: [{ step: "Read the README", status: "in_progress" }] });
      api.emit(s.id, { type: "session.status_idle", stop_reason: { type: "requires_action", event_ids: [plan] } });
    } else if (sent.type === "user.custom_tool_result") {
      const answered = (sent as { custom_tool_use_id: string }).custom_tool_use_id;
      const finished = s.events.some((e) => e.type === "agent.custom_tool_use" && e.name === "task_finish" && e.id === answered);
      api.emit(s.id, { type: "session.status_running" });
      if (finished) {
        api.emit(s.id, { type: "session.status_idle", stop_reason: { type: "end_turn" } });
      } else {
        const fin = emitToolUse(api, s.id, "task_finish", { report });
        api.emit(s.id, { type: "session.status_idle", stop_reason: { type: "requires_action", event_ids: [fin] } });
      }
    }
  };
}

const messages = (api: FakeManagedApi) => api.sent.filter((s) => s.event.type === "user.message").map((s) => (s.event as { content: Array<{ text: string }> }).content[0].text);

describe("cloud tasks: spawn", () => {
  it("is refused while the backend is off, for a brief with a secret, and over the budget cap", () => {
    const h = harness();
    h.service.start();
    h.enabled = false;
    expect(h.service.spawn("dm:owner", { title: "t", brief: "b", backend: "managed" })).toMatchObject({ ok: false, error: expect.stringContaining("Cloud tasks are off") });
    h.enabled = true;
    expect(h.service.spawn("dm:owner", { title: "t", brief: "use sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123", backend: "managed" }))
      .toMatchObject({ ok: false, error: expect.stringContaining("an Anthropic API key") });
    expect(h.service.spawn("dm:owner", { title: "t", brief: "b", quote: ["token ghp_abcdefghijklmnopqrstuvwxyz0123456789"], backend: "managed" }))
      .toMatchObject({ ok: false, error: expect.stringContaining("a GitHub token") });
    expect(h.service.spawn("dm:owner", { title: "t", brief: "b", backend: "managed", budgetCents: 501 }))
      .toMatchObject({ ok: false, error: expect.stringContaining("at most $5.00") });
    expect(h.store.list()).toHaveLength(0);
  });

  it("is the owner's, and an owner's equal group's: any other group gets local tasks only", () => {
    const h = harness();
    h.service.start();
    expect(h.service.spawn("telegram:-100271", { title: "t", brief: "b", backend: "managed" }))
      .toMatchObject({ ok: false, error: expect.stringContaining("owner's own conversation") });
    expect(h.store.list()).toHaveLength(0);
    h.deps.ownerEquivalentScope = (k) => k === "telegram:-100271";
    expect(h.service.spawn("telegram:-100271", { title: "t", brief: "b", backend: "managed" })).toMatchObject({ ok: true });
  });

  it("task_spawn with backend managed needs a ready backend; whether the owner asked for it is the main session's call", async () => {
    const h = harness();
    h.service.start();
    const owner: Array<{ text: string; at: number; channel: string }> = [];
    let ready: string | undefined = "there is no Anthropic API key in the keychain";
    const spawnTool = buildTaskOwnerTools({ service: () => h.service, scope: () => "dm:owner", ownerMessages: () => owner, managedReady: async () => ready })
      .find((t) => t.name === "task_spawn")!;
    const call = (args: Record<string, unknown>) => spawnTool.handler({ title: "t", brief: "b", ...args } as never, {});
    // No message of theirs in the turn: nothing in the code holds it back (the rule is a convention).
    expect(firstText(await call({ backend: "managed" }))).toContain("no Anthropic API key");
    expect(firstText(await call({ budget_usd: 1 }))).toContain("only for backend");
    ready = undefined;
    h.api.script = finishingAgent("done");
    const ok = await call({ backend: "managed", budget_usd: 1 });
    expect(ok.isError).toBeFalsy();
    expect(firstText(ok)).toContain("spend cap of $1.00");
    expect(h.store.get("s1")).toMatchObject({ backend: "managed", remote: { budgetCents: 100 } });
  });
});

describe("cloud tasks: what it says and is told", () => {
  /** A task that has started and idles, for calls made on it from outside a turn. */
  async function started(cfg: Partial<SubsessionConfig> = {}, text = "") {
    const h = harness({ cfg });
    h.api.script = (api, s, sent) => {
      if (sent.type !== "user.message") return;
      api.emit(s.id, { type: "session.status_running" });
      if (text && s.events.filter((e) => e.type === "user.message").length > 1) api.emit(s.id, { type: "agent.message", content: [{ type: "text", text }] });
      api.emit(s.id, { type: "session.status_idle", stop_reason: { type: "end_turn" } });
    };
    h.service.start();
    h.service.spawn("dm:owner", { title: "t", brief: "b", backend: "managed" });
    await vi.waitFor(() => expect(h.store.get("s1")?.status).toBe("waiting"), { timeout: 3_000 });
    return h;
  }
  const said = (h: H) => (h.notes.get("dm:owner") ?? []).join("\n");

  it("its words carry no file or sticker of this machine", async () => {
    const h = await started({}, "Social media: none\nMEDIA:/tmp/a.png\nSTICKER:abc");
    for (const tag of ["MEDIA:/tmp/a.png", "  MEDIA: \"/tmp/a b.png\"", "STICKER:abc", "MEDIA:"]) {
      expect(await h.service.reply("task:s1", `here\n${tag}`)).toMatchObject({ ok: false, error: expect.stringContaining("can't be sent from the cloud") });
      expect(await h.service.ask("task:s1", `this one?\n${tag}`)).toMatchObject({ ok: false, error: expect.stringContaining("can't be sent from the cloud") });
    }
    expect(said(h)).not.toContain("/tmp/a");
    // A turn's plain text, sent because it called no tool: the words go, the tags don't.
    h.service.ownerMessage("dm:owner", "s1", "anything?");
    await vi.waitFor(() => expect(said(h)).toContain("/tmp/a.png"), { timeout: 3_000 });
    // Prose that only looks like a tag is not one, and goes as written.
    expect(said(h)).toContain("Social media: none");
    expect(said(h)).not.toMatch(/^[ \t]*(MEDIA|STICKER):/m);
  });


  it("nor does its report", async () => {
    const h = harness();
    h.api.script = finishingAgent("Done.\nMEDIA:/tmp/a.png");
    h.service.start();
    h.service.spawn("dm:owner", { title: "t", brief: "b", backend: "managed" });
    await vi.waitFor(() => expect(h.store.get("s1")?.reportDelivered).toBe(true), { timeout: 3_000 });
    expect(h.store.get("s1")!.report).toBe("Done.\nMEDIA - /tmp/a.png");
  });

  it("a message that holds a secret is not given to it, from the owner or the main session, whatever it waits on", async () => {
    const h = await started();
    const token = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";
    const before = h.store.get("s1")!;
    expect(h.service.ownerMessage("dm:owner", "s1", `use ${token}`)).toEqual({ ok: false, reason: "secret" });
    expect(h.service.relay("s1", `use ${token}`)).toMatchObject({ ok: false, kept: "secret", refused: expect.stringContaining("a GitHub token") });
    expect(h.service.relay("s1", "see their message", [{ text: token, at: Date.now(), channel: "telegram" }])).toMatchObject({ ok: false, kept: "secret" });
    expect(h.store.get("s1")).toEqual(before);
    const tool = buildTaskOwnerTools({ service: () => h.service, scope: () => "dm:owner" }).find((t) => t.name === "task_message")!;
    const told = firstText(await tool.handler({ id: "s1", text: token } as never, {}));
    expect(told).toContain("Take it out and send it again");
    expect(told).not.toContain("Wait for it to catch up");
    // Nor anything while the stored credentials are not known (it can't be checked for them).
    const deps = h.deps;
    deps.managedSecretsKnown = () => false;
    expect(h.service.ownerMessage("dm:owner", "s1", "plain words")).toEqual({ ok: false, reason: "unchecked" });
    expect(h.service.relay("s1", "plain words")).toMatchObject({ ok: false, kept: "unchecked" });
    expect(h.store.get("s1")).toEqual(before);
    deps.managedSecretsKnown = () => true;
    // Without it, the message goes.
    expect(h.service.ownerMessage("dm:owner", "s1", "use the public API").ok).toBe(true);
    await vi.waitFor(() => expect(messages(h.api).join("\n")).toContain("use the public API"), { timeout: 3_000 });
    expect(messages(h.api).join("\n")).not.toContain(token);
  });
});

describe("cloud tasks: a run", () => {
  it("runs on the remote session, its task_* calls land in the service, and the report is delivered", async () => {
    const h = harness();
    h.api.script = finishingAgent("The README says hello.");
    h.service.start();
    const r = h.service.spawn("dm:owner", { title: "Read a README", brief: "Read the README of a public repo.", backend: "managed" });
    expect(r.ok).toBe(true);
    // "finished" lands before the report's delivery is recorded, and both (from task_finish, inside
    // the turn) before the turn's result records its start as delivered; wait for all three.
    await vi.waitFor(() => expect(h.store.get("s1")).toMatchObject({ status: "finished", reportDelivered: true, startDelivered: true }), { timeout: 3_000 });
    const done = h.store.get("s1")!;
    expect(done).toMatchObject({ report: "The README says hello.", reportDelivered: true, startDelivered: true });
    expect(done.doneSteps ?? []).toEqual([]);
    expect(done.remote).toMatchObject({ startSent: true, budgetCents: 500 });
    expect(done.remote?.sessionId).toMatch(/^sesn_/);
    expect(h.notes.get("dm:owner")!.some((n) => n.includes("The README says hello."))).toBe(true);
    // One message: the start event (no local turn ever ran).
    expect(messages(h.api)).toHaveLength(1);
    expect(messages(h.api)[0]).toContain('type="subsession-start"');
    expect(h.localTurns).toEqual([]);
    // The subscription quota at 99% did not pause it.
    expect(done.transitions.some((t) => t.event === "stuck")).toBe(false);
  });

  it("stops at its spend cap and waits for the owner; the main session's note does not raise it, the owner's word does", async () => {
    const h = harness();
    h.api.script = (api, s, sent) => {
      if (sent.type === "user.message" && s.budgetCents === 500) {
        s.spentCents = 502;
        api.emit(s.id, { type: "session.status_running" });
        api.emit(s.id, { type: "session.usage", usage: { list_cost: { amount: "502", currency: "USD" } } });
        api.emit(s.id, { type: "session.status_idle", stop_reason: { type: "budget_reached" } });
      } else if (sent.type === "session.updated") {
        setTimeout(() => {
          api.emit(s.id, { type: "session.status_running" });
          api.emit(s.id, { type: "session.status_idle", stop_reason: { type: "end_turn" } });
        }, 0);
      } else if (sent.type === "user.message" || sent.type === "user.custom_tool_result") {
        finishingAgent("finished after the raise")(api, s, sent);
      }
    };
    h.service.start();
    h.service.spawn("dm:owner", { title: "Big job", brief: "b", backend: "managed" });
    await vi.waitFor(() => expect(h.store.get("s1")?.status).toBe("waiting"), { timeout: 3_000 });
    expect(h.store.get("s1")).toMatchObject({ waitingOn: "owner", pausedBy: { kind: "budget" }, remote: { budgetPaused: true, spentCents: 502 } });
    expect(h.notices.some((n) => n.includes("spend cap") && n.includes("$5.02"))).toBe(true);
    // The owning session's own note: kept, the task stays paused, no raise.
    const relayed = h.service.relay("s1", "go on, it's fine");
    expect(relayed).toMatchObject({ ok: true, held: "paused" });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(h.api.calls.some((c) => c.startsWith("update:"))).toBe(false);
    expect(h.store.get("s1")?.status).toBe("waiting");
    // The owner's own word: the cap goes to spent + one step, and it carries on.
    const said = h.service.ownerMessage("dm:owner", "s1", "ok, another $5");
    expect(said.ok).toBe(true);
    await vi.waitFor(() => expect(h.store.get("s1")?.status).toBe("finished"), { timeout: 3_000 });
    expect(h.api.calls).toContain("update:1002");
    expect(h.store.get("s1")).toMatchObject({ report: "finished after the raise", remote: { budgetCents: 1002 } });
    // The owner's message went out with the main session's note it was held with.
    expect(messages(h.api).at(-1)).toContain("ok, another $5");
  });

  /** At $5 the agent runs until `reach()`, which ends its work at the cap; a raise lets it finish. */
  function runsToTheCap(h: H) {
    h.api.script = (api, s, sent) => {
      if (sent.type === "session.updated") {
        setTimeout(() => {
          api.emit(s.id, { type: "session.status_running" });
          api.emit(s.id, { type: "session.status_idle", stop_reason: { type: "end_turn" } });
        }, 0);
      } else if (sent.type === "user.message" && s.budgetCents === 500) {
        api.emit(s.id, { type: "session.status_running" });
      } else if (sent.type === "user.message" || sent.type === "user.custom_tool_result") {
        finishingAgent("done")(api, s, sent);
      }
    };
    return () => {
      const s = h.api.sessions.get(h.store.get("s1")!.remote!.sessionId!)!;
      s.spentCents = 502;
      h.api.emit(s.id, { type: "session.status_idle", stop_reason: { type: "budget_reached" } });
    };
  }
  const raised = (h: H) => h.api.calls.some((c) => c.startsWith("update:"));
  const capNotices = (h: H) => h.notices.filter((n) => n.includes("spend cap")).length;

  it("the owner's message sent while the turn ran up to the cap does not raise it: it stops, tells them, and their next word does", async () => {
    const h = harness();
    const reach = runsToTheCap(h);
    h.service.start();
    h.service.spawn("dm:owner", { title: "t", brief: "b", backend: "managed" });
    await vi.waitFor(() => expect([...h.api.sessions.values()][0]?.status).toBe("running"), { timeout: 3_000 });
    h.service.ownerMessage("dm:owner", "s1", "also check the docs");
    reach();
    await vi.waitFor(() => expect(h.store.get("s1")?.pausedBy?.kind).toBe("budget"), { timeout: 3_000 });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(raised(h)).toBe(false);
    expect(capNotices(h)).toBe(1);
    h.service.ownerMessage("dm:owner", "s1", "go on");
    await vi.waitFor(() => expect(h.store.get("s1")?.status).toBe("finished"), { timeout: 3_000 });
    expect(messages(h.api).at(-1)).toContain("also check the docs");
    expect(messages(h.api).at(-1)).toContain("go on");
    expect(h.api.calls.filter((c) => c.startsWith("update:"))).toEqual(["update:1002"]);
  });

  it("a cap first found by the turn that carries the owner's message stops and tells them before any raise", async () => {
    const h = harness();
    h.api.script = (api, s, sent) => { if (sent.type === "user.message" || sent.type === "user.custom_tool_result") finishingAgent("done")(api, s, sent); };
    h.service.start();
    h.service.spawn("dm:owner", { title: "t", brief: "b", backend: "managed" });
    await vi.waitFor(() => expect(h.store.get("s1")?.status).toBe("finished"), { timeout: 3_000 });
    await vi.waitFor(() => expect([...h.api.sessions.values()][0].events.at(-1)).toMatchObject({ stop_reason: { type: "end_turn" } }), { timeout: 3_000 });
    await vi.waitFor(() => expect(h.store.get("s1")?.pendingInput).toEqual([]), { timeout: 3_000 });
    await new Promise((resolve) => setTimeout(resolve, 50));
    // It reached the cap with no turn of Tomo's watching.
    runsToTheCap(h)();
    h.service.ownerMessage("dm:owner", "s1", "one more thing");
    await vi.waitFor(() => expect(capNotices(h)).toBe(1), { timeout: 3_000 });
    expect(raised(h)).toBe(false);
    h.service.ownerMessage("dm:owner", "s1", "go on");
    await vi.waitFor(() => expect(raised(h)).toBe(true), { timeout: 3_000 });
  });

  it("the owner's words relayed after the stop but written before it do not raise the cap", async () => {
    const h = harness();
    const reach = runsToTheCap(h);
    h.service.start();
    h.service.spawn("dm:owner", { title: "t", brief: "b", backend: "managed" });
    await vi.waitFor(() => expect([...h.api.sessions.values()][0]?.status).toBe("running"), { timeout: 3_000 });
    reach();
    await vi.waitFor(() => expect(h.store.get("s1")?.pausedBy?.kind).toBe("budget"), { timeout: 3_000 });
    h.service.relay("s1", "from the owner", [{ text: "check the docs too", at: Date.now() - 60_000, channel: "imessage" }]);
    await vi.waitFor(() => expect(capNotices(h)).toBe(2), { timeout: 3_000 });
    expect(raised(h)).toBe(false);
    expect(h.store.get("s1")?.pausedBy?.kind).toBe("budget");
    // The same for a message of theirs to the task that arrives late.
    h.service.ownerMessage("dm:owner", "s1", "and the tests", { saidAt: Date.now() - 60_000 });
    await vi.waitFor(() => expect(capNotices(h)).toBe(3), { timeout: 3_000 });
    expect(raised(h)).toBe(false);
    h.service.relay("s1", "the owner says go", [{ text: "go on", at: Date.now(), channel: "imessage" }]);
    await vi.waitFor(() => expect(h.store.get("s1")?.status).toBe("finished"), { timeout: 3_000 });
    expect(raised(h)).toBe(true);
  });

  it("a cap notice that could not be sent: the owner's next word gets the notice, and the one after raises the cap", async () => {
    const h = harness();
    const reach = runsToTheCap(h);
    const deps = h.deps;
    const send = deps.noticeToScope;
    deps.noticeToScope = async () => { deps.noticeToScope = send; throw new Error("offline"); };
    h.service.start();
    h.service.spawn("dm:owner", { title: "t", brief: "b", backend: "managed" });
    await vi.waitFor(() => expect([...h.api.sessions.values()][0]?.status).toBe("running"), { timeout: 3_000 });
    reach();
    await vi.waitFor(() => expect(h.store.get("s1")?.pausedBy?.kind).toBe("budget"), { timeout: 3_000 });
    expect(capNotices(h)).toBe(0);
    h.service.ownerMessage("dm:owner", "s1", "how is it going?");
    await vi.waitFor(() => expect(capNotices(h)).toBe(1), { timeout: 3_000 });
    expect(raised(h)).toBe(false);
    h.service.ownerMessage("dm:owner", "s1", "go on");
    await vi.waitFor(() => expect(h.store.get("s1")?.status).toBe("finished"), { timeout: 3_000 });
    expect(raised(h)).toBe(true);
  });

  it("a turn that asks the owner and then reaches the cap tells them, and their answer lets it go on", async () => {
    const h = harness();
    h.service.start();
    const reach = runsToTheCap(h);
    const after = h.api.script!;
    h.api.script = (api, s, sent) => {
      if (s.budgetCents === 500 && sent.type === "user.message") {
        api.emit(s.id, { type: "session.status_running" });
        const ask = emitToolUse(api, s.id, "task_ask", { question: "A or B?" });
        api.emit(s.id, { type: "session.status_idle", stop_reason: { type: "requires_action", event_ids: [ask] } });
      } else if (s.budgetCents === 500 && sent.type === "user.custom_tool_result") {
        api.emit(s.id, { type: "session.status_running" });
        reach();
      } else after(api, s, sent);
    };
    h.service.spawn("dm:owner", { title: "t", brief: "b", backend: "managed" });
    await vi.waitFor(() => expect(capNotices(h)).toBe(1), { timeout: 3_000 });
    expect(h.store.get("s1")).toMatchObject({ status: "waiting", waitingOn: "owner", askViaMain: { text: "A or B?" } });
    expect(raised(h)).toBe(false);
    h.service.ownerMessage("dm:owner", "s1", "A");
    await vi.waitFor(() => expect(h.store.get("s1")?.status).toBe("finished"), { timeout: 3_000 });
    expect(raised(h)).toBe(true);
  });

  it("a cancel interrupts the remote turn and deletes the remote session", async () => {
    const h = harness();
    h.api.script = (api, s, sent) => {
      if (sent.type === "user.message") api.emit(s.id, { type: "session.status_running" });
      if (sent.type === "user.interrupt") { s.status = "idle"; api.emit(s.id, { type: "session.status_idle", stop_reason: { type: "end_turn" } }); }
    };
    h.service.start();
    h.service.spawn("dm:owner", { title: "t", brief: "b", backend: "managed" });
    await vi.waitFor(() => expect(messages(h.api)).toHaveLength(1), { timeout: 3_000 });
    const sessionId = h.store.get("s1")!.remote!.sessionId!;
    await h.service.cancel("s1", "not needed");
    await vi.waitFor(() => expect(h.store.get("s1")?.remote?.deleted).toBe(true), { timeout: 3_000 });
    expect(h.api.sessions.get(sessionId)?.deleted).toBe(true);
    expect(h.store.get("s1")?.status).toBe("cancelled");
  });

  it("with the switch turned off, cancelling a cloud task still deletes its remote session", async () => {
    const h = harness();
    h.api.script = (api, s, sent) => {
      if (sent.type === "user.message") { api.emit(s.id, { type: "session.status_running" }); api.emit(s.id, { type: "session.status_idle", stop_reason: { type: "end_turn" } }); }
    };
    h.service.start();
    h.service.spawn("dm:owner", { title: "t", brief: "b", backend: "managed" });
    await vi.waitFor(() => expect(h.store.get("s1")?.remote?.startSent).toBe(true), { timeout: 3_000 });
    h.enabled = false;
    await h.service.cancel("s1", "switch is off now");
    await vi.waitFor(() => expect(h.store.get("s1")?.remote?.deleted).toBe(true), { timeout: 3_000 });
  });

  it("an owner go-ahead whose raise is used up by the earlier work before their message goes out keeps the message, paused again", async () => {
    const h = harness();
    let raises = 0;
    h.api.script = (api, s, sent) => {
      if (sent.type === "user.message" && raises === 0) {
        s.spentCents = 502;
        api.emit(s.id, { type: "session.status_running" });
        api.emit(s.id, { type: "session.status_idle", stop_reason: { type: "budget_reached" } });
      } else if (sent.type === "session.updated") {
        raises += 1;
        setTimeout(() => {
          api.emit(s.id, { type: "session.status_running" });
          if (raises === 1) { s.spentCents = 1003; api.emit(s.id, { type: "session.status_idle", stop_reason: { type: "budget_reached" } }); }
          else api.emit(s.id, { type: "session.status_idle", stop_reason: { type: "end_turn" } });
        }, 0);
      } else if (sent.type === "user.message" || sent.type === "user.custom_tool_result") {
        finishingAgent("done at last")(api, s, sent);
      }
    };
    h.service.start();
    h.service.spawn("dm:owner", { title: "t", brief: "b", backend: "managed" });
    await vi.waitFor(() => expect(h.store.get("s1")?.pausedBy?.kind).toBe("budget"), { timeout: 3_000 });
    h.service.ownerMessage("dm:owner", "s1", "first go-ahead");
    // The raise went to the earlier work, which hit the new cap: paused again, the message not consumed.
    await vi.waitFor(() => expect(raises).toBe(1), { timeout: 3_000 });
    await vi.waitFor(() => expect(h.store.get("s1")?.pausedBy?.kind).toBe("budget"), { timeout: 3_000 });
    expect(h.store.get("s1")!.pendingInput.some((i) => i.text.includes("first go-ahead"))).toBe(true);
    expect(messages(h.api)).toHaveLength(1);
    h.service.ownerMessage("dm:owner", "s1", "second go-ahead");
    await vi.waitFor(() => expect(h.store.get("s1")?.status).toBe("finished"), { timeout: 3_000 });
    const last = messages(h.api).at(-1)!;
    expect(last).toContain("first go-ahead");
    expect(last).toContain("second go-ahead");
    expect(raises).toBe(2);
  });

  it("a finished task answering at its cap holds what it was sent, and one go-ahead raises the cap once", async () => {
    const h = harness();
    let raises = 0;
    let userMessages = 0;
    h.api.script = (api, s, sent) => {
      if (sent.type === "user.message") userMessages += 1;
      if (sent.type === "user.message" && userMessages === 1) return finishingAgent("first report")(api, s, sent);
      if (sent.type === "user.custom_tool_result") return finishingAgent("first report")(api, s, sent);
      if (sent.type === "user.message") {
        s.spentCents = 600;
        api.emit(s.id, { type: "session.status_running" });
        api.emit(s.id, { type: "session.status_idle", stop_reason: { type: "budget_reached" } });
      } else if (sent.type === "session.updated") {
        raises += 1;
        // The resumed work spends the whole raise before the new message goes out.
        setTimeout(() => {
          s.spentCents = 1200;
          api.emit(s.id, { type: "session.status_running" });
          api.emit(s.id, { type: "session.status_idle", stop_reason: { type: "budget_reached" } });
        }, 0);
      }
    };
    h.service.start();
    h.service.spawn("dm:owner", { title: "t", brief: "b", backend: "managed" });
    await vi.waitFor(() => expect(h.store.get("s1")?.status).toBe("finished"), { timeout: 3_000 });
    h.service.ownerMessage("dm:owner", "s1", "one more thing");
    await vi.waitFor(() => expect(h.notices.some((n) => n.includes("spend cap"))).toBe(true), { timeout: 3_000 });
    h.service.ownerMessage("dm:owner", "s1", "ok, go on");
    await vi.waitFor(() => expect(raises).toBe(1), { timeout: 3_000 });
    await new Promise((resolve) => setTimeout(resolve, 200));
    // One raise for one go-ahead, no loop; it stays finished with both messages held.
    expect(raises).toBe(1);
    const r = h.store.get("s1")!;
    expect(r.status).toBe("finished");
    expect(r.pendingInput.some((i) => i.text.includes("ok, go on"))).toBe(true);
    expect(r.heldThrough).toBeGreaterThanOrEqual(r.pendingInput.at(-1)!.seq);
    // A note from the main session alone wakes it, but the held go-ahead does not raise the cap again.
    h.service.relay("s1", "carry on");
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(raises).toBe(1);
  });

  it("refuses a cloud spawn while the credential list is not loaded (the brief can't be checked for them)", () => {
    const h = harness();
    h.service.start();
    h.deps.managedSecretsKnown = () => false;
    expect(h.service.spawn("dm:owner", { title: "t", brief: "b", backend: "managed" })).toMatchObject({ ok: false, error: expect.stringContaining("can't check the text against the credentials") });
  });

  it("after a restart, a remote turn that went on without Tomo is picked up, and nothing is sent again", async () => {
    const api = new FakeManagedApi();
    const store = new SubsessionStore(join(dir, "subsessions.json"), { strictTransitions: true });
    // First life: the task starts; its remote turn keeps running when the process dies.
    const first = harness({ api, store });
    api.script = (a, s, sent) => { if (sent.type === "user.message") a.emit(s.id, { type: "session.status_running" }); };
    first.service.start();
    first.service.spawn("dm:owner", { title: "t", brief: "b", backend: "managed" });
    await vi.waitFor(() => expect(store.get("s1")?.remote?.startSent).toBe(true), { timeout: 3_000 });
    first.service.stop?.();
    // Second life, on the same table and remote session.
    const second = harness({ api, store: new SubsessionStore(join(dir, "subsessions.json"), { strictTransitions: true }) });
    api.script = finishingAgent("finished while Tomo was away");
    second.service.start();
    // The remote turn goes on: it calls task_finish, which the new process answers.
    const sessionId = store.get("s1")!.remote!.sessionId!;
    const fin = emitToolUse(api, sessionId, "task_finish", { report: "finished while Tomo was away" });
    api.emit(sessionId, { type: "session.status_idle", stop_reason: { type: "requires_action", event_ids: [fin] } });
    await vi.waitFor(() => expect(second.store.get("s1")?.status).toBe("finished"), { timeout: 3_000 });
    expect(second.store.get("s1")?.report).toBe("finished while Tomo was away");
    // Only the first life's start message ever went out.
    expect(messages(api)).toHaveLength(1);
  });
});

describe("the API key stays out of the environment", () => {
  it("no source file of the managed backend reads or writes process.env", () => {
    const root = join(__dirname, "..", "src", "agent", "managed");
    for (const file of readdirSync(root)) {
      // Code only: comments may name it (to say why it is never used).
      const code = readFileSync(join(root, file), "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
      expect(code, file).not.toMatch(/process\.env/);
    }
  });
});
