import { describe, expect, it, vi } from "vitest";

vi.mock("../src/config.js", async () => (await import("./helpers/agent-mocks.js")).configModuleMock());
vi.mock("../src/workspace/index.js", async () => (await import("./helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("./helpers/agent-mocks.js")).sdkModuleMock());
vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());

import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { IncomingMessage } from "../src/channels/types.js";
import { Agent, MockChannel, drainQueue, installAgentTestHooks, makeMsg, mockConfig, mockSdk, peekPendingNotes, resetConfig, waitFor, agentInternals } from "./helpers/agent-harness.js";
import { SubsessionStore } from "../src/agent/subsessions/store.js";
import { PendingNotesQueue } from "../src/agent/pending-notes-queue.js";
import { formatTomoEvent } from "../src/tomo-event.js";
import { formatReplyContextMarker } from "../src/channels/text-utils.js";
import { ownerSaidLately } from "../src/sessions/owner-said.js";
import { DurableInbox, INBOX_STALE_NOT_PROCESSED } from "../src/agent/durable-inbox.js";
import { sharedTomoDb } from "../src/db/index.js";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";

installAgentTestHooks();

// Sub-sessions wired through the real Agent: a task's turns run on its own
// task: key, silently; its scope (parentKey) decides its privacy.

async function boot(enabled = true, channel: MockChannel = new MockChannel("telegram")): Promise<{ agent: Agent; channel: MockChannel }> {
  resetConfig({
    identities: [{ name: "alex", channels: { telegram: "12345" }, replyPolicy: "last-active" }],
    subsessions: { ...mockConfig.subsessions, enabled },
    tomoHome: mockConfig.tomoHome,
  });
  const agent = new Agent();
  agent.addChannel(channel);
  await agent.start();
  return { agent, channel };
}

/** The usage ledger's rows, every month file. */
function ledger(): Array<Record<string, unknown>> {
  const dir = join(mockConfig.tomoHome, "data", "usage");
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((f) => /^\d{4}-\d{2}\.ndjson$/.test(f))
    .flatMap((f) => readFileSync(join(dir, f), "utf-8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>));
}

const taskPrompts = (key: string) => mockSdk.promptsBySession.filter((p) => p.sessionKey === key);

describe("sub-sessions through the Agent", () => {
  it("is absent when disabled", async () => {
    const { agent } = await boot(false);
    expect(agent.subsessions).toBeUndefined();
    await agent.stop();
  });

  it("runs a task's turns on its own key, and nothing it writes reaches the chat", async () => {
    const { agent, channel } = await boot();
    mockSdk.responseFn = () => "Working on it, here is a long plain-text update nobody should see.";
    const spawned = agent.subsessions!.spawn("dm:alex", { title: "Fix it", brief: "Fix the flaky test." });
    expect(spawned.ok).toBe(true);
    await waitFor(() => expect(taskPrompts("task:s1").length).toBeGreaterThanOrEqual(3));
    expect(taskPrompts("task:s1")[0].text).toContain('<tomo-event type="subsession-start" name="s1"');
    // Three turns with no progress pause it; only the harness notice reaches the owner.
    await waitFor(() => expect(agent.subsessions!.get("s1")).toMatchObject({ status: "waiting", waitingOn: "owner" }));
    expect(channel.delivered.some((d) => d.text.includes("nobody should see"))).toBe(false);
    await agent.stop();
  });

  it("gives a task session no external MCP server and no claude.ai connector", async () => {
    resetConfig({
      identities: [{ name: "alex", channels: { telegram: "12345" }, replyPolicy: "last-active" }],
      subsessions: { ...mockConfig.subsessions, enabled: true },
      tomoHome: mockConfig.tomoHome,
      mcpServers: { linear: { server: { type: "http", url: "https://example.invalid/mcp" } } },
    } as never);
    const agent = new Agent();
    agent.addChannel(new MockChannel("telegram"));
    await agent.start();
    mockSdk.responseFn = () => new Promise(() => {});
    agent.subsessions!.spawn("dm:alex", { title: "Mine", brief: "b" });
    await waitFor(() => expect(mockSdk.optionsBySession.some((o) => o.sessionKey === "task:s1")).toBe(true));
    const options = mockSdk.optionsBySession.find((o) => o.sessionKey === "task:s1")!.options as {
      mcpServers: Record<string, unknown>; settings: { disableClaudeAiConnectors?: boolean };
    };
    expect(Object.keys(options.mcpServers)).toEqual(["tomo-internal"]);
    expect(options.settings.disableClaudeAiConnectors).toBe(true);
    await agent.stop();
  });

  // No turn cap, through the real wiring (LiveSessionManager builds the
  // options): neither the owner's DM nor a task gets the SDK's maxTurns, and
  // no PostToolBatch hook says anything about a turn budget however many tool
  // rounds run, even with a config that sets both retired keys.
  it("caps no session's turns and never injects a turn-budget reminder, even with the old keys set", async () => {
    resetConfig({
      identities: [{ name: "alex", channels: { telegram: "12345" }, replyPolicy: "last-active" }],
      subsessions: { ...mockConfig.subsessions, enabled: true, maxTurns: 200 },
      tomoHome: mockConfig.tomoHome,
      maxTurns: 50,
    } as never);
    const channel = new MockChannel("telegram");
    const agent = new Agent();
    agent.addChannel(channel);
    await agent.start();
    mockSdk.responseFn = () => new Promise(() => {});
    agent.subsessions!.spawn("dm:alex", { title: "Long", brief: "b" });
    void channel.simulateMessage(makeMsg({ chatId: "12345", text: "hi" }));
    await waitFor(() => expect(new Set(mockSdk.optionsBySession.map((o) => o.sessionKey))).toEqual(new Set(["task:s1", "dm:alex"])));
    type Hook = (input: object) => Promise<{ hookSpecificOutput?: { additionalContext?: string } } | undefined>;
    for (const { sessionKey, options } of mockSdk.optionsBySession) {
      expect(options, sessionKey).not.toHaveProperty("maxTurns");
      const batch = ((options.hooks as Record<string, { hooks: Hook[] }[]> | undefined)?.PostToolBatch ?? []).flatMap((e) => e.hooks);
      const said: string[] = [];
      for (let round = 0; round < 1000; round++) {
        for (const hook of batch) {
          const text = (await hook({}))?.hookSpecificOutput?.additionalContext;
          if (text) said.push(text);
        }
      }
      expect(said.filter((t) => /turn budget|turns used/i.test(t)), sessionKey).toEqual([]);
    }
    await agent.stop();
  });

  it("hands a message sent to a running task to that turn at its next tool batch, through the real wiring", async () => {
    const { agent } = await boot();
    mockSdk.responseFn = () => new Promise(() => {});
    agent.subsessions!.spawn("dm:alex", { title: "Long", brief: "b" });
    await waitFor(() => expect(taskPrompts("task:s1").length).toBe(1));
    type Hook = (input: { agent_id?: string }) => Promise<{ hookSpecificOutput?: { additionalContext?: string } } | undefined>;
    const options = mockSdk.optionsBySession.find((o) => o.sessionKey === "task:s1")!.options;
    const batch = ((options.hooks as Record<string, { hooks: Hook[] }[]> | undefined)?.PostToolBatch ?? []).flatMap((e) => e.hooks);
    const afterBatch = async () => (await Promise.all(batch.map((hook) => hook({})))).map((r) => r?.hookSpecificOutput?.additionalContext).filter(Boolean);
    expect(await afterBatch()).toEqual([]);
    expect(agent.subsessions!.relay("s1", "use the staging database").ok).toBe(true);
    const [joined, ...rest] = await afterBatch();
    expect(rest).toEqual([]);
    expect(joined).toContain('type="subsession-mid-turn"');
    expect(joined).toContain("| use the staging database");
    // Every envelope carries the nonce this session's own system prompt names.
    const nonce = /nonce="([0-9a-f]+)"/.exec(joined!)![1];
    expect([...joined!.matchAll(/<tomo-event\b[^>]*>/g)].every((m) => m[0].includes(`nonce="${nonce}"`))).toBe(true);
    expect(JSON.stringify(options)).toContain(`carries nonce=\\"${nonce}\\"`);
    // Kept in memory only: nothing under the data folder holds it.
    const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(join(dir, e.name)) : [join(dir, e.name)]));
    for (const file of files(join(mockConfig.tomoHome, "data"))) expect(readFileSync(file).includes(nonce), file).toBe(false);
    expect(agent.subsessions!.unread("s1")).toBeUndefined();
    expect(await afterBatch()).toEqual([]);
    // Not sent as a turn of its own: the session still has only the first prompt.
    expect(taskPrompts("task:s1")).toHaveLength(1);
    await agent.stop();
  });

  it("tells the web when the owner's word joins a finished task's running turn: from then on it is answering", async () => {
    const { agent } = await boot();
    mockSdk.responseFn = () => { agent.subsessions!.finish("task:s1", "done"); return "Done."; };
    agent.subsessions!.spawn("dm:alex", { title: "Long", brief: "b" });
    await waitFor(() => expect(agent.subsessions!.get("s1")).toMatchObject({ status: "finished", pendingInput: [] }));
    // A turn on the finished task, for a note that is not the owner's.
    mockSdk.responseFn = () => new Promise(() => {});
    expect(agent.subsessions!.relay("s1", "for your information").ok).toBe(true);
    await waitFor(() => expect(JSON.stringify(taskPrompts("task:s1"))).toContain("for your information"));
    const web = agent.webSubsessions()!;
    expect(web.message("s1", "and this?", randomUUID())).toMatchObject({ ok: true });
    expect(web.get("s1")).toMatchObject({ status: "finished" });
    expect(web.get("s1")).not.toHaveProperty("answering");
    const changed = vi.fn();
    agent.onSubsessionsChanged(changed);
    type Hook = (input: { agent_id?: string }) => Promise<unknown>;
    const options = mockSdk.optionsBySession.filter((o) => o.sessionKey === "task:s1").at(-1)!.options as { hooks?: Record<string, { hooks: Hook[] }[]> };
    for (const hook of (options.hooks?.PostToolBatch ?? []).flatMap((e) => e.hooks)) await hook({});
    expect(changed).toHaveBeenCalled();
    expect(web.get("s1")).toMatchObject({ status: "finished", answering: true });
    await agent.stop();
  });

  it("after a resume, in this process or after a restart, the prompt the model reads names the nonce mid-turn input carries", async () => {
    type Hook = (input: { agent_id?: string }) => Promise<{ hookSpecificOutput?: { additionalContext?: string } } | undefined>;
    const builds = () => mockSdk.optionsBySession.filter((o) => o.sessionKey === "task:s1").map((o) => o.options as { resume?: string; systemPrompt: unknown; hooks?: Record<string, { hooks: Hook[] }[]> });
    // As the SDK does: a conversation's prompt is recorded on its first request
    // and that record is sent on every resume, unless the prompt opts out.
    const promptRead = (): string => {
      const all = builds();
      const last = all.at(-1)!;
      const recorded = (p: unknown) => !(typeof p === "object" && p !== null && !Array.isArray(p) && (p as { snapshot?: boolean }).snapshot === false);
      return JSON.stringify(last.resume && recorded(last.systemPrompt) ? all[0].systemPrompt : last.systemPrompt);
    };
    const joinedNow = async (agent: Agent, words: string): Promise<string> => {
      expect(agent.subsessions!.relay("s1", words).ok).toBe(true);
      const batch = (builds().at(-1)!.hooks?.PostToolBatch ?? []).flatMap((e) => e.hooks);
      const out = (await Promise.all(batch.map((hook) => hook({})))).map((r) => r?.hookSpecificOutput?.additionalContext).filter(Boolean);
      expect(out).toHaveLength(1);
      expect(out[0]).toContain(`| ${words}`);
      return /nonce="([0-9a-f]+)"/.exec(out[0]!)![1];
    };

    const { agent } = await boot();
    // The first turn ends, so the conversation exists to resume; every later
    // turn stays in flight to take mid-turn input.
    let calls = 0;
    mockSdk.responseFn = () => (calls++ === 0 ? "started" : new Promise(() => {}));
    agent.subsessions!.spawn("dm:alex", { title: "Long", brief: "b" });
    await waitFor(() => expect(taskPrompts("task:s1")).toHaveLength(2));
    const first = await joinedNow(agent, "first");
    expect(promptRead()).toContain(`nonce=\\"${first}\\"`);

    // Closed and resumed in this process: a new build, a new nonce.
    agentInternals(agent).liveSessionManager.closeLiveSession("task:s1");
    await waitFor(() => expect(builds().length).toBeGreaterThanOrEqual(2));
    await waitFor(() => expect(taskPrompts("task:s1").length).toBeGreaterThanOrEqual(3));
    expect(builds().at(-1)!.resume).toBeTruthy();
    const second = await joinedNow(agent, "second");
    expect(second).not.toBe(first);
    expect(promptRead()).toContain(`nonce=\\"${second}\\"`);
    await agent.stop();

    // A restart: the task resumes its conversation in a new process.
    const before = builds().length;
    const again = new Agent();
    again.addChannel(new MockChannel("telegram"));
    await again.start();
    await waitFor(() => expect(builds().length).toBeGreaterThan(before));
    await waitFor(() => expect(again.subsessions!.get("s1")?.status).toBe("active"));
    expect(builds().at(-1)!.resume).toBeTruthy();
    const third = await joinedNow(again, "third");
    expect(promptRead()).toContain(`nonce=\\"${third}\\"`);
    expect(builds().every((b) => (b.systemPrompt as { snapshot?: boolean }).snapshot === false)).toBe(true);
    await again.stop();
  });

  it("follows the owning scope for privacy, failing closed for an unknown task", async () => {
    const { agent } = await boot();
    mockSdk.responseFn = () => new Promise(() => {});
    agent.subsessions!.spawn("dm:alex", { title: "Mine", brief: "b" });
    expect(agent.toolPorts.access.isPrivateMemoryBarred("task:s1")).toBe(false);
    expect(agent.toolPorts.access.isPrivateMemoryBarred("task:s99")).toBe(true);
    await agent.stop();
  });

  it("keeps the text a task sent to the owner out of a summoned group's turn on the owner's session", async () => {
    // Provider ids per send, as Telegram and iMessage return them.
    const channel = new MockChannel("telegram");
    channel.sendIds = true;
    const { agent } = await boot(true, channel);
    agentInternals(agent).router.summonGroup("telegram", "-100271");
    let release!: () => void;
    const gate = new Promise<string>((r) => { release = () => r("NO_REPLY"); });
    mockSdk.responseFn = () => gate;
    const spawned = agent.subsessions!.spawn("dm:alex", { title: "Deploy", brief: "b" });
    if (!spawned.ok) throw new Error(spawned.error);
    await waitFor(() => expect(taskPrompts("task:s1")).toHaveLength(1));
    // The real via-main path: a pinned note on dm:alex, nothing to the chat.
    expect(await agent.subsessions!.notify("task:s1", "the private deploy plan")).toMatchObject({ ok: true, via: "main" });
    expect(channel.delivered.some((d) => d.text.includes("the private deploy plan"))).toBe(false);
    // A note on dm:alex (queued, or already taken by the silent wake turn it asked for).
    const notes = agentInternals(agent).pendingNotesQueue;
    expect(notes.hasNote("dm:alex", (n) => n.includes("the private deploy plan"))).toBe(true);

    mockSdk.responseFn = () => "NO_REPLY";
    release();
    await expect(agent.handleCronMessage("Scheduled group task", "telegram:-100271", { waitForHandoff: true })).resolves.toBe(true);
    const groupTurn = mockSdk.promptsBySession.filter((p) => p.sessionKey === "dm:alex" && p.text.includes("Scheduled group task"));
    expect(groupTurn).toHaveLength(1);
    expect(groupTurn[0].text).not.toContain("the private deploy plan");

    // The owner's own turns get it.
    await channel.simulateMessage(makeMsg({ chatId: "12345", text: "how is it going?" }));
    await drainQueue(agent);
    const ownerTurns = mockSdk.promptsBySession.filter((p) => p.sessionKey === "dm:alex" && !p.text.includes("Scheduled group task"));
    expect(ownerTurns.some((p) => p.text.includes("how is it going?"))).toBe(true);
    expect(ownerTurns.some((p) => p.text.includes("the private deploy plan"))).toBe(true);
    await agent.stop();
  });

  it("writes a task's own turns as `task`, naming the task, and the owning session's report turn as `task-relay`", async () => {
    const { agent } = await boot();
    mockSdk.responseFn = (text) => {
      if (text.includes("subsession-start")) {
        agent.subsessions!.finish("task:s1", "All done.");
        return "NO_REPLY";
      }
      return "NO_REPLY";
    };
    agent.subsessions!.spawn("dm:alex", { title: "Fix it", brief: "b" });
    await waitFor(() => expect(mockSdk.promptsBySession.some((p) => p.sessionKey === "dm:alex" && p.text.includes('<tomo-event type="subsession-report"'))).toBe(true));
    const ledgerIdle = () => agentInternals(agent).usageLedger.idle();
    for (let i = 0; i < 100 && !ledger().some((r) => r.sessionKey === "dm:alex" && r.source === "task-relay"); i++) {
      await ledgerIdle();
      await new Promise((r) => setTimeout(r, 20));
    }
    const rows = ledger();
    expect(rows.filter((r) => r.sessionKey === "task:s1").length).toBeGreaterThan(0);
    for (const r of rows.filter((x) => x.sessionKey === "task:s1")) expect(r).toMatchObject({ source: "task", taskId: "s1", parentKey: "dm:alex" });
    expect(rows.filter((r) => r.sessionKey === "dm:alex" && "parentKey" in r)).toEqual([]);
    // The report rides the merged message wake, which is for the session's notes, not one task.
    expect(rows.some((r) => r.sessionKey === "dm:alex" && r.source === "task-relay")).toBe(true);
    await agent.stop();
  });

  it("with API-key auth the quota gate ignores a subscription reading left on disk", async () => {
    const dir = join(mockConfig.tomoHome, "data", "usage");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "limits.ndjson"), JSON.stringify({ v: 1, ts: new Date().toISOString(), source: "oauth-usage",
      windows: [{ window: "weekly_all", group: "weekly", scoped: false, percent: 95, resetsAt: new Date(Date.now() + 86_400_000).toISOString() }] }) + "\n");
    const auth = mockConfig.auth.method;
    mockConfig.auth.method = "api-key";
    try {
      const { agent } = await boot();
      mockSdk.responseFn = () => new Promise(() => {});
      agent.subsessions!.spawn("dm:alex", { title: "Fix it", brief: "b" });
      await waitFor(() => expect(taskPrompts("task:s1")).toHaveLength(1));
      await agent.stop();
    } finally {
      mockConfig.auth.method = auth;
    }
  });

  it("routes a cron fire on a task key to the task, not to a chat", async () => {
    const { agent, channel } = await boot();
    mockSdk.responseFn = () => new Promise(() => {});
    const spawned = agent.subsessions!.spawn("dm:alex", { title: "Mine", brief: "b" });
    if (!spawned.ok) throw new Error(spawned.error);
    // Not waiting on anything external: the fire is taken while it runs.
    expect(await agent.handleCronMessage("check CI", "task:s1")).toBe(true);
    expect(agent.subsessions!.get("s1")?.pendingInput.some((p) => p.text.includes("check CI"))).toBe(true);
    expect(channel.delivered).toHaveLength(0);
    expect(await agent.handleCronMessage("check CI", "task:s42")).toBe(false);
    await agent.stop();
  });

  describe("the owner addressing a task (/s, reply threads)", () => {
    const owner = (text: string, extra: Record<string, unknown> = {}) => makeMsg({ chatId: "12345", senderId: "12345", text, rawText: text, ...extra });
    const ownerPrompts = () => mockSdk.promptsBySession.filter((p) => p.sessionKey === "dm:alex");

    it("answers /s itself: no turn on the owner's session", async () => {
      const { agent, channel } = await boot();
      await channel.simulateMessage(owner("/s"));
      expect(channel.delivered.at(-1)?.text).toBe("No sub-sessions.");
      await channel.simulateMessage(owner("/s s1 stop"));
      expect(channel.delivered.at(-1)?.text).toBe("There's no sub-session s1.");
      await drainQueue(agent);
      expect(ownerPrompts()).toHaveLength(0);
      await agent.stop();
    });

    // Stopping waits for the task's turn to end, up to half a minute: never on the channel's own handler,
    // which holds every other chat's messages behind it (Telegram's polling loop, imsg's lane).
    it("/s <id> stop releases the channel at once, and answers when the task has stopped", async () => {
      const { agent, channel } = await boot();
      mockSdk.responseFn = (text) => (text.includes("subsession-") ? new Promise(() => {}) : "owner reply");
      agent.subsessions!.spawn("dm:alex", { title: "Fix it", brief: "b" });
      await waitFor(() => expect(taskPrompts("task:s1").length).toBeGreaterThan(0));
      const manager = agentInternals(agent).liveSessionManager;
      const inFlight = manager.hasTurnInFlight.bind(manager);
      let turnEnds = false;
      manager.hasTurnInFlight = (key) => (key === "task:s1" ? !turnEnds : inFlight(key));

      const handled = channel.simulateMessage(owner("/s s1 stop")).then(() => true);
      expect(await Promise.race([handled, new Promise<boolean>((r) => setTimeout(() => r(false), 1_000))])).toBe(true);
      expect(agent.subsessions!.get("s1")?.status).toBe("cancelled");

      turnEnds = true;
      await waitFor(() => expect(channel.delivered.at(-1)?.text).toMatch(/s1/));
      await agent.stop();
    });

    it("hands /s <id> <words> to the task, without the prefix and without an owner turn", async () => {
      const { agent, channel } = await boot();
      mockSdk.responseFn = (text) => (text.includes("subsession-") ? new Promise(() => {}) : "owner reply");
      agent.subsessions!.spawn("dm:alex", { title: "Fix it", brief: "b" });
      await channel.simulateMessage(owner("/s s1 stop the deploy and roll back"));
      await waitFor(() => expect(agent.subsessions!.get("s1")!.pendingInput.length).toBeGreaterThan(0));
      expect(agent.subsessions!.get("s1")?.status).toBe("active");
      const input = agent.subsessions!.get("s1")!.pendingInput.map((i) => i.text).join("\n");
      expect(input).toContain('type="subsession-owner-message"');
      expect(input).toContain("stop the deploy and roll back");
      expect(input).not.toContain("/s s1");
      expect(ownerPrompts()).toHaveLength(0);
      await agent.stop();
    });

    it("a message for a task that is gone reaches the owner's session, saying so", async () => {
      const { agent, channel } = await boot();
      mockSdk.responseFn = () => "ok";
      await channel.simulateMessage(owner("/s s4 are you done?"));
      await waitFor(() => expect(ownerPrompts().length).toBeGreaterThan(0));
      expect(ownerPrompts()[0].text).toContain("sent this to sub-session s4, which does not exist");
      expect(ownerPrompts()[0].text).toContain("are you done?");
      await agent.stop();
    });

    it("a message handed back from a task that is gone holds only what the owner typed, not the message it replies to", async () => {
      const { agent, channel } = await boot();
      mockSdk.responseFn = () => "ok";
      const typed = "/s s4 are you done?";
      await channel.simulateMessage(owner(typed, { text: `${formatReplyContextMarker("Turn steering off")} ${typed}` }));
      await waitFor(() => expect(ownerPrompts().length).toBeGreaterThan(0));
      expect(ownerPrompts()[0].text).toContain("Turn steering off");
      expect(ownerSaidLately(agentInternals(agent).sessions.get("dm:alex").messages).map((m) => m.text)).toEqual(["are you done?"]);
      await agent.stop();
    });

    it("replays an inbox record left by the retired direct mode (an owner reply caught in a task's send) to the owner's session, as a plain message", async () => {
      resetConfig({
        identities: [{ name: "alex", channels: { telegram: "12345" }, replyPolicy: "last-active" }],
        subsessions: { ...mockConfig.subsessions, enabled: true },
        inbox: true,
        tomoHome: mockConfig.tomoHome,
      });
      const store = new SubsessionStore(join(mockConfig.tomoHome, "data", "subsessions.json"));
      const t = store.create({ parentKey: "dm:alex", title: "Fix it", brief: "b" });
      store.transition(t.id, "start");
      store.transition(t.id, "ask", { reason: "asked" });
      // An owner reply left in the inbox by the last run, unmatched, sent while
      // s1 was sending. Nothing reads its taskSendsInFlight field (written only
      // under the retired ownerMessages "direct").
      const inbox = new DurableInbox({ dbPath: mockConfig.dbPath });
      inbox.accept("telegram", { ...owner("main", { id: "r3", replyToId: "provider-8" }), taskSendsInFlight: [t.id] } as IncomingMessage,
        { sessionKey: "dm:alex", replyTarget: { channelName: "telegram", chatId: "12345" }, identityName: "alex" });
      inbox.close();
      const ownerTexts: string[] = [];
      mockSdk.responseFn = (text) => {
        if (text.includes("subsession-start") || text.includes("subsession-resume")) return new Promise(() => {});
        ownerTexts.push(text);
        return "ok";
      };
      const agent = new Agent();
      agent.addChannel(new MockChannel("telegram"));
      await agent.start();
      await waitFor(() => expect(ownerTexts.some((x) => x.includes("main"))).toBe(true));
      expect(ownerTexts.find((x) => x.includes("main"))).not.toContain("may be answering it");
      expect(store.get(t.id)?.ownerMessageIds).toEqual([]);
      await agent.stop();
    });

    it("leaves /s alone when sub-sessions are off", async () => {
      const { agent, channel } = await boot(false);
      mockSdk.responseFn = () => "ok";
      await channel.simulateMessage(owner("/s s1 hi"));
      await waitFor(() => expect(ownerPrompts().length).toBeGreaterThan(0));
      expect(ownerPrompts()[0].text).toContain("/s s1 hi");
      await agent.stop();
    });
  });

  describe("a message to a task past the replay window", () => {
    const staleBoot = async (channelName = "telegram") => {
      resetConfig({
        identities: [{ name: "alex", channels: { telegram: "12345" }, replyPolicy: "last-active" }],
        subsessions: { ...mockConfig.subsessions, enabled: true },
        inbox: true,
        inboxReplayMaxAgeMinutes: 0,
        tomoHome: mockConfig.tomoHome,
      });
      const agent = new Agent();
      agent.addChannel(new MockChannel(channelName));
      await agent.start();
      return agent;
    };
    const leaveInInbox = (message = makeMsg({ id: "late", chatId: "12345", senderId: "12345", text: "use plan B" }), sessionKey = "task:s1") => {
      const inbox = new DurableInbox({ dbPath: mockConfig.dbPath });
      inbox.accept("telegram", message, { sessionKey, replyTarget: { channelName: "telegram", chatId: "12345" }, ...(sessionKey === "dm:alex" ? { identityName: "alex" } : {}) });
      inbox.close();
    };

    it("recorded in the owner's conversation, holds only what they typed, not the message it replies to", async () => {
      leaveInInbox(makeMsg({ id: "late", chatId: "12345", senderId: "12345", text: `${formatReplyContextMarker("Turn steering off")} use plan B` }));
      const agent = await staleBoot("imessage");
      const { messages } = agentInternals(agent).sessions.get("dm:alex");
      expect(messages.find((m) => m.role === "user")?.content).toMatch(/too old to deliver after the restart[^]*Turn steering off/);
      expect(ownerSaidLately(messages).map((m) => m.text)).toEqual(["use plan B"]);
      await agent.stop();
    });
    const pendingInbox = () => new DurableInbox({ dbPath: mockConfig.dbPath, readOnly: true }).pending();
    const transcript = (key: string) => {
      const file = join(mockConfig.sessionsDir, `${key.replace(/[^a-zA-Z0-9_-]/g, "_")}.jsonl`);
      return existsSync(file) ? readFileSync(file, "utf8") : "";
    };
    const waitingTask = () => {
      const store = new SubsessionStore(join(mockConfig.tomoHome, "data", "subsessions.json"));
      const t = store.create({ parentKey: "dm:alex", title: "Fix it", brief: "b" });
      store.transition(t.id, "start");
      store.transition(t.id, "ask", { reason: "asked", patch: (r) => { r.heldThrough = 0; } });
      return { store, t };
    };

    it("still reaches the task: it waits in the task's own queue, not answered late in a chat", async () => {
      waitingTask();
      mockSdk.responseFn = () => new Promise(() => {});
      leaveInInbox();
      const agent = await staleBoot();
      await waitFor(() => expect(taskPrompts("task:s1").map((p) => p.text).join("\n")).toContain("use plan B"));
      expect(transcript("dm:alex")).not.toContain(INBOX_STALE_NOT_PROCESSED);
      expect(pendingInbox()).toEqual([]);
      await agent.stop();
    });

    it("closes the inbox record in the task's own write: one transaction, no window for a crash", async () => {
      const { store, t } = waitingTask();
      const real = DurableInbox.prototype.markDoneOrThrow;
      let inside: boolean | undefined;
      const spy = vi.spyOn(DurableInbox.prototype, "markDoneOrThrow").mockImplementation(function (this: DurableInbox, ids) {
        // Inside the task's write, before it commits.
        inside ??= sharedTomoDb(mockConfig.dbPath).inWriteTransaction();
        return real.call(this, ids);
      });
      try {
        mockSdk.responseFn = () => new Promise(() => {});
        leaveInInbox();
        const agent = await staleBoot();
        await waitFor(() => expect(taskPrompts("task:s1").map((p) => p.text).join("\n")).toContain("use plan B"));
        expect(inside).toBe(true);
        expect(pendingInbox()).toEqual([]);
        expect(store.get(t.id)?.ownerMessageIds).toContain("telegram:late");
        await agent.stop();
      } finally {
        spy.mockRestore();
      }
    });

    it("an inbox that cannot be written does not keep the message from its task", async () => {
      waitingTask();
      const spy = vi.spyOn(DurableInbox.prototype, "markDoneOrThrow").mockImplementation(() => { throw new Error("SQLITE_IOERR"); });
      try {
        mockSdk.responseFn = () => new Promise(() => {});
        leaveInInbox();
        const agent = await staleBoot();
        await waitFor(() => expect(taskPrompts("task:s1").map((p) => p.text).join("\n")).toContain("use plan B"));
        // The record stays open (the next start finds the message on the task by its id).
        expect(pendingInbox().map((r) => r.message.id)).toEqual(["late"]);
        await agent.stop();
      } finally {
        spy.mockRestore();
      }
    });

    it("says nothing when the task already has it (only the inbox's done-write was lost)", async () => {
      const { store, t } = waitingTask();
      store.update(t.id, (r) => { r.ownerMessageIds.push("telegram:late"); });
      leaveInInbox();
      const agent = await staleBoot("imessage"); // its channel is gone: the stale path
      expect(peekPendingNotes(agent, "dm:alex").some((n) => n.includes("stale-task-message"))).toBe(false);
      expect(pendingInbox()).toEqual([]);
      await agent.stop();
    });

    it("its channel gone: recorded in the owner's conversation, and the owner's session told", async () => {
      waitingTask();
      leaveInInbox();
      const agent = await staleBoot("imessage");
      const mine = transcript("dm:alex");
      expect(mine).toContain("use plan B");
      expect(mine).toContain(INBOX_STALE_NOT_PROCESSED);
      expect(transcript("task:s1")).not.toContain("use plan B");
      const told = peekPendingNotes(agent, "dm:alex").find((n) => n.includes("stale-task-message"));
      expect(told).toContain("never got it");
      expect(told).toContain("use plan B");
      expect(pendingInbox()).toEqual([]);
      await agent.stop();
    });

    it("does not claim the task never got it when its record came from a backup", async () => {
      const { store, t } = waitingTask();
      store.update(t.id, (r) => { r.restored = true; });
      leaveInInbox();
      const agent = await staleBoot("imessage");
      const told = peekPendingNotes(agent, "dm:alex").find((n) => n.includes("stale-task-message"));
      expect(told).toContain("may never have got it");
      await agent.stop();
    });

    it("keeps the inbox record when the note to the owner's session cannot be written", async () => {
      waitingTask();
      leaveInInbox();
      const real = PendingNotesQueue.prototype.queueNote;
      const spy = vi.spyOn(PendingNotesQueue.prototype, "queueNote").mockImplementation(function (this: PendingNotesQueue, key: string, note: string) {
        return note.includes("stale-task-message") ? false : real.call(this, key, note);
      });
      try {
        const agent = await staleBoot("imessage");
        expect(pendingInbox().map((r) => r.message.id)).toEqual(["late"]);
        await agent.stop();
      } finally {
        spy.mockRestore();
      }
    });
  });

  it("recovers sub-sessions before any channel ingests, and runs no task turn until start() opens dispatch", async () => {
    resetConfig({
      identities: [{ name: "alex", channels: { telegram: "12345" }, replyPolicy: "last-active" }],
      subsessions: { ...mockConfig.subsessions, enabled: true },
      tomoHome: mockConfig.tomoHome,
    });
    // The last run left a task in the middle of a turn.
    const store = new SubsessionStore(join(mockConfig.tomoHome, "data", "subsessions.json"));
    const t = store.create({ parentKey: "dm:alex", title: "t", brief: "b" });
    store.transition(t.id, "start");
    mockSdk.responseFn = () => new Promise(() => {});
    const agent = new Agent();
    const channel = new MockChannel("telegram");
    const during: { available?: boolean; status?: string; relayed?: boolean; turns?: number } = {};
    // A channel that delivers input while it is still starting.
    channel.start = async () => {
      during.available = agent.subsessions!.available();
      during.status = agent.subsessions!.get("s1")?.status;
      during.relayed = agent.subsessions!.relay("s1", "early word").ok;
      await new Promise((r) => setImmediate(r));
      during.turns = taskPrompts("task:s1").length;
    };
    agent.addChannel(channel);
    await agent.start();
    expect(during).toEqual({ available: true, status: "queued", relayed: true, turns: 0 });
    await waitFor(() => expect(taskPrompts("task:s1")).toHaveLength(1));
    expect(taskPrompts("task:s1")[0].text).toContain("early word");
    expect(taskPrompts("task:s1")[0].text).toContain('type="subsession-resume"');
    await agent.stop();
  });

  it("keeps a task's report out of a summoned group's turn on the owner's session, for the owner's next turn", async () => {
    const { agent, channel } = await boot();
    agentInternals(agent).router.summonGroup("telegram", "-100271");
    mockSdk.responseFn = () => "NO_REPLY";
    await channel.simulateMessage(makeMsg({ chatId: "12345", text: "hi" }));
    await drainQueue(agent);
    mockSdk.promptsBySession = [];
    // A task finished: its report note waits on the owner's session (the
    // service's own dep, so the agent's wiring marks it).
    agent.subsessions!["deps"].queuePendingNote("dm:alex", formatTomoEvent("subsession-report", "Sub-session s1 finished. Its report:\nSECRET-REPORT", { name: "s1" }));
    // The summoned group's turn runs first, on dm:alex, with the group's audience.
    expect(await agent.handleCronMessage("Scheduled group task", "telegram:-100271", { waitForHandoff: true })).toBe(true);
    const groupTurn = mockSdk.promptsBySession.filter((p) => p.sessionKey === "dm:alex").map((p) => p.text).join("\n");
    expect(groupTurn).toContain("Scheduled group task");
    expect(groupTurn).not.toContain("SECRET-REPORT");
    // The owner's own next turn gets it.
    mockSdk.promptsBySession = [];
    await channel.simulateMessage(makeMsg({ chatId: "12345", text: "anything new?" }));
    await drainQueue(agent);
    const ownerTurn = mockSdk.promptsBySession.filter((p) => p.sessionKey === "dm:alex").map((p) => p.text).join("\n");
    expect(ownerTurn).toContain("SECRET-REPORT");
    await agent.stop();
  });

});
