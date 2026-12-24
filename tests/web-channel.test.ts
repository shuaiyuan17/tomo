import { afterEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MODEL_RETRY_DELAYS_MS, OWNER_KEY_CHECK_MS, type WebSpaceAccess } from "../src/channels/web.js";
import { WebRequestJournal } from "../src/web/request-journal.js";
import { spaceSessionKey } from "../src/sessions/keys.js";
import type { Space } from "../src/spaces/store.js";
import { WebEvents } from "../src/web/events.js";
import { ownerSessionKeyReader, selectOwnerSessionKey } from "../src/web/data.js";
import { SessionStore } from "../src/sessions/store.js";
import { webSessionId } from "../src/web/owner.js";
import { MAX_BOARD_TASKS, MAX_SESSION_TASKS, MAX_SNAPSHOT_TASK_BYTES, SNAPSHOT_SUMMARY_LIMIT, TASK_RETENTION_MS } from "../src/web/tasks.js";
import type { OwnerConfig } from "../src/owner.js";
import { MAX_BUFFER_BYTES } from "../src/web/protocol.js";
import { TEST_OWNER, useWebChannels } from "./helpers/web-channel.js";

const owner = TEST_OWNER;
const webChannel = useWebChannels();
function setup(configured: OwnerConfig | null = owner, ownerKey?: () => string | undefined,
  taskOutput?: (key: string, id: string) => Promise<{ output: string; size: number } | undefined>,
  taskModel?: (key: string, id: string) => Promise<string | undefined>, now?: () => number) {
  return webChannel({ ownerKey, taskOutput, taskModel, now }, configured);
}
/** A session registry in a temp dir, removed after the test, and the owner-key reader over it. */
const registries: string[] = [];
afterEach(() => { for (const root of registries.splice(0)) rmSync(root, { recursive: true, force: true }); });
function tempRegistry() {
  const root = mkdtempSync(join(tmpdir(), "tomo-web-owner-key-")); registries.push(root);
  const sessionsDir = join(root, "sessions"), sdkSessionsDir = join(root, "sdk");
  return { sessionsDir, store: new SessionStore(sessionsDir, 20, sdkSessionsDir), read: ownerSessionKeyReader({ owner, sessionsDir, sdkSessionsDir }) };
}

describe("the owner", () => {
  it("selectOwnerSessionKey: canonical first, then a single legacy key, none when ambiguous", () => {
    const two: OwnerConfig = { name: "owner", telegram: ["test-owner"], imessage: ["owner@example.com"] };
    expect(selectOwnerSessionKey(undefined, ["dm:owner"])).toBeUndefined();
    expect(selectOwnerSessionKey(two, ["dm:owner", "telegram:test-owner"])).toBe("dm:owner");
    expect(selectOwnerSessionKey(two, ["telegram:test-owner", "telegram:-5"])).toBe("telegram:test-owner");
    expect(selectOwnerSessionKey(two, ["telegram:test-owner", "imessage:owner@example.com"])).toBeUndefined();
    expect(selectOwnerSessionKey(two, [])).toBe("dm:owner");
  });
  it("the web conversation id is derived from the owner's dm: key", () => {
    const { channel } = setup();
    expect(channel.ownerId).toBe(webSessionId("dm:owner"));
    expect(setup(null).channel.ownerId).toBeNull();
  });
});

describe("WebChannel", () => {
  it("evicts settled receipts after capacity while keeping ingress and active outlets alive", async () => {
    const { channel, bus, handler } = setup();
    const active = randomUUID(); await channel.receive({ requestId: active, text: "still running" });
    let evicted = "";
    for (let i = 0; i < 4100; i++) {
      const requestId = randomUUID(); if (i === 0) evicted = requestId;
      await expect(channel.receive({ requestId, text: "settled" })).resolves.toMatchObject({ state: "queued" });
      bus.publish({ type: "turn.end", sessionKey: "dm:owner", requestId, source: "user", ok: true, durationMs: 1 });
    }
    expect(channel.request(evicted).state).toBe("unknown");
    expect(channel.request(active).state).toBe("queued");
    await expect(channel.send({ chatId: active, text: "still deliverable" })).resolves.toBeUndefined();
    expect(handler).toHaveBeenCalledTimes(4101);
  });
  it("a handed-off request a restart cut short: received once the model took it in, unknown until then", async () => {
    const { channel, bus } = setup();
    const cut = (requestId: string, ok = true) => bus.publish({ type: "turn.end", sessionKey: "dm:owner", requestId, source: "user", ok, uncertain: true, durationMs: 1 });
    const [read, joined, assumed, unconfirmed, failed] = [randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    for (const requestId of [read, joined, assumed, unconfirmed, failed]) {
      await channel.receive({ requestId, text: "steered" });
      bus.publish({ type: "turn.handoff", sessionKey: "dm:owner", requestId });
    }
    // Read: a frame of the turn it ran as consumed it. Joined: the CLI echoed it into the running turn.
    bus.publish({ type: "read", sessionKey: "dm:owner", uuids: ["u1"], requestIds: [read] });
    bus.publish({ type: "turn.join", sessionKey: "dm:owner", requestId: joined, turnId: "parent", echoed: true });
    bus.publish({ type: "turn.join", sessionKey: "dm:owner", requestId: failed, turnId: "parent", echoed: true });
    // Assumed batched behind a promoted steer, its own text never echoed: no proof the model has it.
    bus.publish({ type: "turn.join", sessionKey: "dm:owner", requestId: assumed, turnId: "parent" });
    cut(read); cut(joined); cut(assumed); cut(unconfirmed);
    // A turn that FAILED after taking it keeps its old answer: may have run.
    cut(failed, false);
    expect(channel.request(read).state).toBe("completed");
    expect(channel.request(joined).state).toBe("completed");
    expect(channel.request(assumed).state).toBe("unknown");
    expect(channel.request(unconfirmed).state).toBe("unknown");
    expect(channel.request(failed).state).toBe("unknown");
  });
  it("counts unsettled failed delivery against the active cap until the turn ends", async () => {
    const { channel, bus } = setup(); let first = "";
    for (let i = 0; i < 32; i++) {
      const requestId = randomUUID(); if (!first) first = requestId;
      await channel.receive({ requestId, text: "running" });
      await expect(channel.send({ chatId: requestId, text: "x".repeat(MAX_BUFFER_BYTES) })).rejects.toThrow();
    }
    await expect(channel.receive({ requestId: randomUUID(), text: "over cap" })).rejects.toMatchObject({ status: 429 });
    bus.publish({ type: "turn.end", sessionKey: "dm:owner", requestId: first, source: "user", ok: false, durationMs: 1 });
    await expect(channel.receive({ requestId: randomUUID(), text: "next" })).resolves.toMatchObject({ state: "queued" });
  });
  it("hands ordinary owner DM input to Agent and deduplicates both pending and completed receipts", async () => {
    const { channel, handler, bus } = setup();
    const input = { requestId: randomUUID(), text: "Hello" };
    await Promise.all([channel.receive(input), channel.receive(input)]);
    expect(handler).toHaveBeenCalledOnce();
    expect(handler).toHaveBeenCalledWith(expect.objectContaining({ id: input.requestId, chatId: "owner", isGroup: false, text: "Hello" }));
    bus.publish({ type: "turn.end", sessionKey: "dm:owner", source: "user", ok: true, durationMs: 1, requestId: input.requestId });
    expect((await channel.receive(input)).state).toBe("completed");
    await expect(channel.receive({ ...input, text: "different" })).rejects.toMatchObject({ status: 409 });
    expect(handler).toHaveBeenCalledOnce();
  });
  it("rejects group/unknown targets, and input with no owner configured, before handoff", async () => {
    const { channel, handler } = setup();
    for (const targetId of [webSessionId("telegram:-1"), "dm:owner", "../config.json"]) {
      await expect(channel.receive({ requestId: randomUUID(), text: "blocked", targetId })).rejects.toMatchObject({ status: 403 });
    }
    expect(handler).not.toHaveBeenCalled();
    const ambiguous = setup(null);
    await expect(ambiguous.channel.receive({ requestId: randomUUID(), text: "blocked" })).rejects.toMatchObject({ status: 409 });
    expect(ambiguous.handler).not.toHaveBeenCalled();
  });
  it("reports refusal and closes ingress while preserving an accepted handoff", async () => {
    const { channel, handler } = setup();
    handler.mockResolvedValueOnce(false);
    const requestId = randomUUID();
    await expect(channel.receive({ requestId, text: "refused" })).rejects.toMatchObject({ status: 503 });
    expect(channel.request(requestId).state).toBe("refused");
    channel.closeIngestion();
    await expect(channel.receive({ requestId: randomUUID(), text: "closed" })).rejects.toMatchObject({ status: 503 });
    expect(handler).toHaveBeenCalledOnce();
  });
  it("keeps per-request outlets and never attributes a late send to the next request", async () => {
    const { channel, bus, events } = setup();
    const first = randomUUID(); const second = randomUUID();
    await channel.receive({ requestId: first, text: "first" });
    await channel.send({ chatId: first, text: "first block" });
    bus.publish({ type: "turn.end", sessionKey: "dm:owner", source: "user", ok: true, durationMs: 1, requestId: first });
    await channel.receive({ requestId: second, text: "second" });
    await expect(channel.send({ chatId: first, text: "late" })).rejects.toThrow("unavailable");
    await channel.send({ chatId: second, text: "second block" });
    expect(events.filter((e) => e.type === "block").map((e) => [e.requestId, e.text])).toEqual([[first, "first block"], [second, "second block"]]);
  });
  it("takes back a superseded block by its text, newest first, and never reuses a block id", async () => {
    const { channel, events } = setup();
    const requestId = randomUUID(); const other = randomUUID();
    await channel.receive({ requestId, text: "q" });
    await channel.receive({ requestId: other, text: "q2" });
    await channel.send({ chatId: requestId, text: "keep" });
    await channel.send({ chatId: requestId, text: "draft" });
    await channel.send({ chatId: other, text: "draft" });
    const before = channel.snapshot().blocks.map((b) => b.id);
    await expect(channel.retractBlock(requestId, "draft\n", 1)).resolves.toBe(false);
    await expect(channel.retractBlock(requestId, "draft\n", 0)).resolves.toBe(true);
    await expect(channel.retractBlock(requestId, "draft", 0)).resolves.toBe(false);
    await expect(channel.retractBlock(requestId, "never sent", 0)).resolves.toBe(false);
    const retracted = events.filter((e) => e.type === "block-retract");
    expect(retracted).toEqual([{ type: "block-retract", sessionId: channel.ownerId, requestId, id: before[1] }]);
    expect(channel.snapshot().blocks.map((b) => [b.requestId, b.text])).toEqual([[requestId, "keep"], [other, "draft"]]);
    await channel.send({ chatId: requestId, text: "replacement" });
    const ids = channel.snapshot().blocks.map((b) => b.id);
    expect(new Set([...before, ...ids]).size).toBe(4);
  });
  it("bounds mailbox bytes and leaves failed delivery visible through turn completion", async () => {
    const { channel, bus } = setup();
    const requestId = randomUUID();
    await channel.receive({ requestId, text: "large reply" });
    for (let bytes = 0; bytes < MAX_BUFFER_BYTES - 192 * 1024 - MAX_SNAPSHOT_TASK_BYTES; bytes += 128 * 1024) await channel.send({ chatId: requestId, text: "x".repeat(128 * 1024) });
    await expect(channel.send({ chatId: requestId, text: "x".repeat(128 * 1024) })).rejects.toThrow("mailbox");
    bus.publish({ type: "turn.end", sessionKey: "dm:owner", source: "user", ok: true, durationMs: 1, requestId });
    expect(channel.request(requestId).state).toBe("failed");
    expect(channel.snapshot().blocks).toEqual([]);
    await expect(channel.send({ chatId: requestId, text: "late failed send" })).rejects.toThrow("unavailable");
  });
  it("a running call's title goes out for the owner's own conversation only", () => {
    const { bus, events } = setup();
    bus.publish({ type: "tool.start", sessionKey: "dm:owner", tool: "Bash", toolUseId: "t1", detail: "secret arguments", title: "Look in on the cat" });
    bus.publish({ type: "tool.start", sessionKey: "telegram:-1", tool: "Bash", toolUseId: "t2", title: "group words" });
    bus.publish({ type: "tool.start", sessionKey: "dm:owner", tool: "Read", toolUseId: "t3", agent: "Explore", title: "a subagent's" });
    bus.publish({ type: "tool.end", sessionKey: "dm:owner", tool: "Read", toolUseId: "t3", agent: "Explore", ok: true });
    bus.publish({ type: "tool.end", sessionKey: "dm:owner", tool: "Bash", toolUseId: "t1", ok: true });
    bus.publish({ type: "tool.pictures", sessionKey: "telegram:-1", toolUseId: "t2" });
    bus.publish({ type: "tool.pictures", sessionKey: "dm:peer", toolUseId: "t4" });
    expect(events).toEqual([
      { type: "tool", sessionId: webSessionId("dm:owner"), tool: "Bash", toolUseId: "t1", state: "started", title: "Look in on the cat" },
      { type: "tool", sessionId: webSessionId("telegram:-1"), tool: "Bash", toolUseId: "t2", state: "started" },
      { type: "tool", sessionId: webSessionId("dm:owner"), tool: "Bash", toolUseId: "t1", state: "completed" },
      { type: "tool-pictures", sessionId: webSessionId("telegram:-1"), toolUseId: "t2" },
    ]);
  });
  it("forwards only safe attributed activity and isolates observers/lifecycle failures", async () => {
    const { channel, bus, events } = setup();
    bus.publish({ type: "tool.start", tool: "Read", detail: "secret arguments" });
    bus.publish({ type: "tool.start", sessionKey: "dm:peer", tool: "Read", detail: "private" });
    bus.publish({ type: "tool.start", sessionKey: "dm:owner", tool: "Read", detail: "secret arguments" });
    bus.publish({ type: "tool.end", sessionKey: "telegram:-1", tool: "Search", ok: true });
    expect(events).toEqual([
      { type: "tool", sessionId: webSessionId("dm:owner"), tool: "Read", state: "started" },
      { type: "tool", sessionId: webSessionId("telegram:-1"), tool: "Search", state: "completed" },
    ]);
    channel.attach({ start: async () => { throw new Error("listen failed"); }, stop: async () => { throw new Error("stop failed"); } });
    await expect(channel.start()).resolves.toBeUndefined();
    await expect(channel.stop()).resolves.toBeUndefined();
  });
});

describe("web task panel feed", () => {
  const live = (taskId: string, description = `task ${taskId}`) =>
    ({ taskId, taskType: "local_agent", description, ambient: false, background: true, startedAt: 1 });
  it("forwards tasks only for sessions the browser can already read, as snapshot and per-session updates", () => {
    const { channel, bus, events } = setup();
    bus.publish({ type: "tasks", sessionKey: "dm:peer", tasks: [live("p", "another person's private work")] });
    bus.publish({ type: "tasks", sessionKey: "dm:owner", tasks: [live("a")] });
    bus.publish({ type: "tasks", sessionKey: "telegram:-1", tasks: [live("g")] });
    const updates = events.filter((e) => e.type === "tasks");
    expect(updates.map((e) => e.type === "tasks" && [e.sessionId, e.tasks.map((t) => t.taskId)])).toEqual([
      [webSessionId("dm:owner"), ["a"]], [webSessionId("telegram:-1"), ["g"]]]);
    expect(JSON.stringify(events)).not.toContain("private work");
    const snapshot = channel.snapshot();
    expect(snapshot.tasks.map((t) => [t.sessionId, t.taskId, t.state])).toEqual([
      [webSessionId("dm:owner"), "a", "running"], [webSessionId("telegram:-1"), "g", "running"]]);
    expect(JSON.stringify(snapshot)).not.toContain("private work");
    bus.publish({ type: "tasks", sessionKey: "dm:owner", tasks: [], ended: [{ taskId: "a", status: "completed" }] });
    expect(channel.snapshot().tasks.find((t) => t.taskId === "a")!.state).toBe("completed");
  });
  it("uses the catalog's owner-key rule: a hidden legacy DM never reaches the panel", () => {
    // Canonical key exists: a legacy telegram DM bound to the owner is hidden by the catalog, so its tasks are too.
    const canonical = setup(owner, () => "dm:owner");
    canonical.bus.publish({ type: "tasks", sessionKey: "telegram:test-owner", tasks: [live("legacy", "legacy secret")] });
    canonical.bus.publish({ type: "tasks", sessionKey: "dm:owner", tasks: [live("a")] });
    expect(canonical.channel.snapshot().tasks.map((t) => t.taskId)).toEqual(["a"]);
    expect(JSON.stringify(canonical.events)).not.toContain("legacy secret");
    // Several legacy keys match: the catalog shows no owner session, so no DM tasks at all.
    const ambiguous = setup(owner, () => undefined);
    ambiguous.bus.publish({ type: "tasks", sessionKey: "telegram:test-owner", tasks: [live("x", "ambiguous secret")] });
    ambiguous.bus.publish({ type: "tasks", sessionKey: "dm:owner", tasks: [live("y", "ambiguous secret")] });
    expect(ambiguous.channel.snapshot().tasks).toEqual([]);
    expect(JSON.stringify(ambiguous.events)).not.toContain("ambiguous secret");
    // The single legacy key the catalog does show is used; when the rule moves on, its tasks leave the snapshot.
    let current: string | undefined = "telegram:test-owner";
    const single = setup(owner, () => current);
    single.bus.publish({ type: "tasks", sessionKey: "telegram:test-owner", tasks: [live("l")] });
    expect(single.channel.snapshot().tasks.map((t) => t.taskId)).toEqual(["l"]);
    current = "dm:owner";
    expect(single.channel.snapshot().tasks).toEqual([]);
    single.bus.publish({ type: "tasks", sessionKey: "dm:owner", tasks: [live("c")] });
    expect(single.channel.snapshot().tasks.map((t) => t.taskId)).toEqual(["c"]);
  });
  it("clears the owner's tasks as soon as the owner-key rule changes, with no new event, and never re-sends them", () => {
    vi.useFakeTimers({ now: 0 });
    try {
      let current: string | undefined = "dm:owner";
      const { channel, bus, events } = setup(owner, () => current);
      bus.publish({ type: "tasks", sessionKey: "dm:owner", tasks: [live("a", "owner work")] });
      bus.publish({ type: "tasks", sessionKey: "dm:owner", tasks: [live("b", "owner work")] }); // a ends, retained
      const ownerUpdates = () => events.filter((e) => e.type === "tasks" && e.sessionId === channel.ownerId);
      current = undefined; // e.g. a second legacy key appeared: the catalog hides the owner session
      vi.advanceTimersByTime(OWNER_KEY_CHECK_MS);
      expect(ownerUpdates().at(-1)).toMatchObject({ tasks: [] });
      expect(channel.snapshot().tasks).toEqual([]);
      const count = ownerUpdates().length;
      vi.advanceTimersByTime(TASK_RETENTION_MS * 2);
      expect(ownerUpdates()).toHaveLength(count);
    } finally { vi.useRealTimers(); }
  });
  it("with the real registry reader, a legacy DM's tasks stop the moment the canonical key appears", async () => {
    const { store, read } = tempRegistry();
    store.setSdkSessionId("telegram:test-owner", "sdk-legacy");
    const { channel, bus, events } = setup(owner, read);
    bus.publish({ type: "tasks", sessionKey: "telegram:test-owner", tasks: [live("l", "legacy work")] });
    expect(channel.snapshot().tasks.map((t) => t.taskId)).toEqual(["l"]);
    // The registry gains the canonical key; the very next legacy event is refused — no cache window.
    store.setSdkSessionId("dm:owner", "sdk-owner");
    const before = events.length;
    bus.publish({ type: "tasks", sessionKey: "telegram:test-owner", tasks: [live("l", "legacy work"), live("m", "legacy secret")] });
    expect(JSON.stringify(events.slice(before))).not.toContain("legacy secret");
    expect(channel.snapshot().tasks).toEqual([]);
  });
  it("after the registry switches, sends triggered by other sessions, capacity or the timer never carry the old owner tasks", () => {
    const { store, read } = tempRegistry();
    vi.useFakeTimers({ now: 0, toFake: ["setTimeout", "setInterval", "clearTimeout", "clearInterval", "Date"] });
    try {
      store.setSdkSessionId("telegram:test-owner", "sdk-legacy");
      const { channel, bus, events } = setup(owner, read);
      bus.publish({ type: "tasks", sessionKey: "telegram:test-owner", tasks: [live("l1", "legacy secret"), live("l2", "legacy secret")] });
      bus.publish({ type: "tasks", sessionKey: "telegram:test-owner", tasks: [live("l2", "legacy secret")] }); // l1 ended, retained
      store.setSdkSessionId("dm:owner", "sdk-owner"); // the catalog now hides the legacy session
      const from = events.length;
      // 1. another session's event; 2. a capacity reallocation; 3. the retention timer.
      bus.publish({ type: "tasks", sessionKey: "telegram:-1", tasks: [live("g1")] });
      bus.publish({ type: "tasks", sessionKey: "telegram:-2", tasks: Array.from({ length: 64 }, (_, i) => live(`h${i}`)) });
      vi.advanceTimersByTime(TASK_RETENTION_MS + OWNER_KEY_CHECK_MS);
      const sent = JSON.stringify(events.slice(from));
      expect(sent).not.toContain("legacy secret");
      expect(events.slice(from).some((e) => e.type === "tasks" && e.sessionId === channel.ownerId && e.tasks.length === 0)).toBe(true);
      expect(JSON.stringify(channel.snapshot())).not.toContain("legacy secret");
    } finally { vi.useRealTimers(); }
  });
  it("stops re-checking the owner rule once no DM task is on the board, and starts again with the next one", () => {
    vi.useFakeTimers({ now: 0 });
    try {
      let reads = 0;
      const { bus } = setup(owner, () => { reads++; return "dm:owner"; });
      bus.publish({ type: "tasks", sessionKey: "dm:owner", tasks: [live("a")] });
      vi.advanceTimersByTime(3 * OWNER_KEY_CHECK_MS);
      expect(reads).toBeGreaterThanOrEqual(3); // ticking while a DM task is held

      bus.publish({ type: "tasks", sessionKey: "dm:owner", tasks: [], ended: [{ taskId: "a", status: "completed" }] });
      vi.advanceTimersByTime(TASK_RETENTION_MS + OWNER_KEY_CHECK_MS); // the ended task leaves the board
      const settled = reads;
      vi.advanceTimersByTime(60 * OWNER_KEY_CHECK_MS);
      expect(reads).toBe(settled); // idle: no reads at all

      bus.publish({ type: "tasks", sessionKey: "dm:owner", tasks: [live("b")] });
      const rearmed = reads;
      vi.advanceTimersByTime(2 * OWNER_KEY_CHECK_MS);
      expect(reads).toBeGreaterThan(rearmed);
    } finally { vi.useRealTimers(); }
  });
  it("the real registry reader parses the registry only when the file changed", () => {
    const { sessionsDir, store, read } = tempRegistry();
    const parse = vi.spyOn(SessionStore, "readSnapshot");
    try {
      store.setSdkSessionId("telegram:test-owner", "sdk-legacy");
      parse.mockClear();
      for (let i = 0; i < 5; i++) expect(read()).toBe("telegram:test-owner");
      expect(parse).toHaveBeenCalledTimes(1);

      store.setSdkSessionId("dm:owner", "sdk-owner");
      expect(read()).toBe("dm:owner");
      expect(parse).toHaveBeenCalledTimes(2);

      rmSync(SessionStore.registryFile(sessionsDir));
      read(); read(); // no file: nothing to key a cache on, read each time
      expect(parse).toHaveBeenCalledTimes(4);
    } finally { parse.mockRestore(); }
  });
  it("keeps recording a hidden DM's events, so it is correct when it becomes visible again", () => {
    vi.useFakeTimers({ now: 0 });
    try {
      let current: string | undefined = "telegram:test-owner";
      const { channel, bus } = setup(owner, () => current);
      bus.publish({ type: "tasks", sessionKey: "telegram:test-owner", tasks: [live("a"), live("b")] });
      current = undefined; // hidden (e.g. ambiguous)
      expect(channel.snapshot().tasks).toEqual([]);
      // While hidden: a ends with a report, b keeps running.
      bus.publish({ type: "tasks", sessionKey: "telegram:test-owner", tasks: [live("b")], ended: [{ taskId: "a", status: "failed" }] });
      current = "telegram:test-owner";
      expect(channel.snapshot().tasks.map((t) => [t.taskId, t.state])).toEqual([["b", "running"], ["a", "failed"]]);
      // Hidden past the retention window: the ended task is gone when it returns.
      current = undefined;
      vi.advanceTimersByTime(TASK_RETENTION_MS);
      current = "telegram:test-owner";
      expect(channel.snapshot().tasks.map((t) => t.taskId)).toEqual(["b"]);
    } finally { vi.useRealTimers(); }
  });
  it("one send routes every key by a single owner-rule read, so a switch mid-send never merges two DMs", () => {
    let current = "telegram:test-owner";
    let reads = 0;
    const { channel, bus, events } = setup(owner, () => { reads++; return current; });
    bus.publish({ type: "tasks", sessionKey: "telegram:test-owner", tasks: [live("legacy-task")] });
    current = "dm:owner";
    bus.publish({ type: "tasks", sessionKey: "dm:owner", tasks: [live("canonical-task")] });
    // From now on the rule flips on every read: a per-key read would route both DMs to the owner in one send.
    const flip = ["telegram:test-owner", "dm:owner"];
    const ownerKey = () => { reads++; return flip[reads % 2]; };
    (channel as unknown as { ownerKey: () => string }).ownerKey = ownerKey;
    for (let i = 0; i < 4; i++) {
      const before = events.length;
      bus.publish({ type: "tasks", sessionKey: "telegram:-1", tasks: [live(`g${i}`)] });
      for (const e of events.slice(before)) {
        if (e.type !== "tasks" || e.sessionId !== channel.ownerId) continue;
        const ids = e.tasks.map((t) => t.taskId);
        expect(ids.includes("legacy-task") && ids.includes("canonical-task")).toBe(false);
      }
      const ids = channel.snapshot().tasks.filter((t) => t.sessionId === channel.ownerId).map((t) => t.taskId);
      expect(ids.includes("legacy-task") && ids.includes("canonical-task")).toBe(false);
    }
  });
  it("opens only tasks the panel's gate shows, and reads output only for shell/monitor tasks", async () => {
    let current: string | undefined = "dm:owner";
    const reads: Array<[string, string]> = [];
    const { channel, bus } = setup(owner, () => current, async (key, id) => { reads.push([key, id]); return { output: "tail", size: 4 }; });
    bus.publish({ type: "tasks", sessionKey: "dm:owner", tasks: [live("a1"), { ...live("b1"), taskType: "local_bash" }] });
    bus.publish({ type: "tasks", sessionKey: "dm:peer", tasks: [live("p1")] });
    const ownerId = channel.ownerId!;
    expect(await channel.task(ownerId, "a1", false)).toEqual({ sessionKey: "dm:owner", taskType: "local_agent" });
    expect(await channel.task(ownerId, "b1", true)).toMatchObject({ output: { output: "tail", size: 4 } });
    expect(reads).toEqual([["dm:owner", "b1"]]);
    await expect(channel.task(ownerId, "a1", true)).rejects.toMatchObject({ status: 400, code: "no_task_output" });
    await expect(channel.task(ownerId, "p1", false)).rejects.toMatchObject({ status: 404 });
    await expect(channel.task(webSessionId("dm:peer"), "p1", false)).rejects.toMatchObject({ status: 404 });
    // Hidden by the owner rule: the same task can no longer be opened.
    current = undefined;
    await expect(channel.task(ownerId, "a1", false)).rejects.toMatchObject({ status: 404 });
  });
  it("looks up a subagent's model with bounded retries, also for a task that ended quickly, and caches it", async () => {
    vi.useFakeTimers({ now: 0 });
    try {
      const found: { model?: string } = {};
      const lookups: string[] = [];
      const { channel, bus } = setup(owner, undefined, undefined, async (_key, id) => { lookups.push(id); return found.model; }, () => Date.now());
      bus.publish({ type: "tasks", sessionKey: "dm:owner", tasks: [live("a1"), { ...live("b1"), taskType: "local_bash" }] });
      await vi.advanceTimersByTimeAsync(0);
      expect(lookups).toEqual(["a1"]);
      // The short task ends before its first assistant entry was found.
      await vi.advanceTimersByTimeAsync(500);
      bus.publish({ type: "tasks", sessionKey: "dm:owner", tasks: [], ended: [{ taskId: "a1", status: "completed" }] });
      found.model = "claude-opus-5-5";
      await vi.advanceTimersByTimeAsync(600); // the 1 s retry
      expect(lookups).toEqual(["a1", "a1"]);
      const a1 = channel.snapshot().tasks.find((t) => t.taskId === "a1")!;
      expect(a1).toMatchObject({ state: "completed", model: "claude-opus-5-5" });
      expect(channel.snapshot().tasks.find((t) => t.taskId === "b1")!.model).toBeUndefined();
      await vi.advanceTimersByTimeAsync(20_000);
      expect(lookups).toHaveLength(2);
    } finally { vi.useRealTimers(); }
  });
  it("a subagent resumed after it left the panel gets its badge again (2026-11-14)", async () => {
    vi.useFakeTimers({ now: 0 });
    try {
      const lookups: string[] = [];
      const { channel, bus } = setup(owner, undefined, undefined, async (_key, id) => { lookups.push(id); return "claude-opus-5-5"; }, () => Date.now());
      const run = (runId: string) => ({ ...live("a1"), runId });
      bus.publish({ type: "tasks", sessionKey: "dm:owner", tasks: [run("r1")] });
      await vi.advanceTimersByTimeAsync(0);
      expect(channel.snapshot().tasks.find((t) => t.taskId === "a1")?.model).toBe("claude-opus-5-5");
      bus.publish({ type: "tasks", sessionKey: "dm:owner", tasks: [], ended: [{ taskId: "a1", status: "completed" }] });
      // Quiet past the retention window: the next event is the resume itself,
      // which both lets the ended run go and brings the task back.
      await vi.advanceTimersByTimeAsync(TASK_RETENTION_MS * 2);
      // Resumed by a SendMessage: same task id, new run.
      bus.publish({ type: "tasks", sessionKey: "dm:owner", tasks: [run("r2")] });
      await vi.advanceTimersByTimeAsync(0);
      expect(lookups).toEqual(["a1", "a1"]);
      expect(channel.snapshot().tasks.find((t) => t.taskId === "a1")?.model).toBe("claude-opus-5-5");
    } finally { vi.useRealTimers(); }
  });
  it("a run whose lookups ran out is looked up afresh when the subagent is resumed while still on the panel", async () => {
    vi.useFakeTimers({ now: 0 });
    try {
      const found: { model?: string } = {};
      const lookups: string[] = [];
      const { channel, bus } = setup(owner, undefined, undefined, async (_key, id) => { lookups.push(id); return found.model; }, () => Date.now());
      const run = (runId: string) => ({ ...live("a1"), runId });
      bus.publish({ type: "tasks", sessionKey: "dm:owner", tasks: [run("r1")] });
      await vi.advanceTimersByTimeAsync(20_000);
      expect(lookups).toHaveLength(4); // first try + three retries, then given up for r1
      bus.publish({ type: "tasks", sessionKey: "dm:owner", tasks: [run("r1")] });
      await vi.advanceTimersByTimeAsync(20_000);
      expect(lookups).toHaveLength(4); // same run: still given up
      found.model = "claude-opus-5-5";
      bus.publish({ type: "tasks", sessionKey: "dm:owner", tasks: [run("r2")] });
      await vi.advanceTimersByTimeAsync(0);
      expect(lookups).toHaveLength(5);
      expect(channel.snapshot().tasks.find((t) => t.taskId === "a1")?.model).toBe("claude-opus-5-5");
    } finally { vi.useRealTimers(); }
  });
  it("gives up after three retries, and drops retries for a task that left the panel", async () => {
    vi.useFakeTimers({ now: 0 });
    try {
      const lookups: string[] = [];
      const { channel, bus } = setup(owner, undefined, undefined, async (_key, id) => { lookups.push(id); return undefined; }, () => Date.now());
      bus.publish({ type: "tasks", sessionKey: "dm:owner", tasks: [live("a1")] });
      await vi.advanceTimersByTimeAsync(MODEL_RETRY_DELAYS_MS.reduce((a, b) => a + b, 0) + 5_000);
      expect(lookups).toEqual(["a1", "a1", "a1", "a1"]);
      bus.publish({ type: "tasks", sessionKey: "dm:owner", tasks: [live("a2")] });
      await vi.advanceTimersByTimeAsync(MODEL_RETRY_DELAYS_MS[0]); // a2: the first try and the first retry
      expect(lookups.filter((id) => id === "a2")).toHaveLength(2);
      // a2 ends while its next retry is pending, and a full panel of running
      // shells pushes it off (the cap keeps running work before ended work).
      // Every retry delay together is shorter than TASK_RETENTION_MS, so only
      // leaving the panel can drop a retry before it fires.
      const shells = Array.from({ length: MAX_SESSION_TASKS }, (_, i) => ({ ...live(`b${i}`), taskType: "local_bash" }));
      bus.publish({ type: "tasks", sessionKey: "dm:owner", tasks: shells });
      expect(channel.snapshot().tasks.map((t) => t.taskId)).not.toContain("a2");
      await vi.advanceTimersByTimeAsync(MODEL_RETRY_DELAYS_MS.reduce((a, b) => a + b, 0) + 5_000);
      expect(lookups.filter((id) => id === "a2")).toHaveLength(2);
      expect(lookups.filter((id) => id === "a1")).toHaveLength(4);
    } finally { vi.useRealTimers(); }
  });
  it("redacts shell commands before any send, and serves the full command (redacted) from the live session", async () => {
    const commands = new Map([["toolu_1", "cd /repo && GITHUB_TOKEN=s3cr3t gh pr list --limit 5 && echo " + "x".repeat(400)]]);
    const { channel, bus, events } = webChannel({ toolCommand: (_key, id) => commands.get(id) });
    bus.publish({ type: "tasks", sessionKey: "dm:owner", tasks: [
      { ...live("b1", "GITHUB_TOKEN=s3cr3t gh pr list"), taskType: "local_bash", toolUseId: "toolu_1" },
      { ...live("b2", "API_KEY=zzz npm test"), taskType: "local_bash" },
      live("a1") ] });
    expect(JSON.stringify(events)).not.toContain("s3cr3t");
    expect(JSON.stringify(channel.snapshot())).not.toContain("s3cr3t");
    const full = await channel.task(channel.ownerId!, "b1", false, true);
    expect(full.command!.text).toContain("gh pr list --limit 5");
    expect(full.command!.text).not.toContain("s3cr3t");
    expect(full.command!.text.length).toBeGreaterThan(400);
    // No live command (e.g. after a restart): the redacted description, marked truncated.
    expect((await channel.task(channel.ownerId!, "b2", false, true)).command).toEqual({ text: "API_KEY=••• npm test", truncated: true });
    await expect(channel.task(channel.ownerId!, "a1", false, true)).rejects.toMatchObject({ status: 400 });
  });
  it("a full mailbox plus a full board still yields the complete task list on reconnect", async () => {
    const { channel, bus } = setup();
    const requestId = randomUUID();
    await channel.receive({ requestId, text: "large reply" });
    await expect((async () => { for (;;) await channel.send({ chatId: requestId, text: "x".repeat(64 * 1024) }); })()).rejects.toThrow("mailbox");
    // Worst case text: long, escaped (lone surrogates), across many groups.
    const nasty = "\ud800".repeat(500);
    for (let g = 0; g < 10; g++) {
      bus.publish({ type: "tasks", sessionKey: `telegram:-${g + 1}`, tasks: Array.from({ length: 30 }, (_, i) => ({
        ...live(`t${g}-${i}`, nasty), taskType: nasty, subagentType: nasty, lastTool: nasty, summary: nasty, parentTaskId: `t${g}-0` })) });
    }
    const snapshot = channel.snapshot();
    expect(snapshot.tasks).toHaveLength(MAX_BOARD_TASKS);
    // The reconnect snapshot keeps (a short) summary.
    expect(snapshot.tasks.every((t) => t.summary !== undefined && t.summary.length <= SNAPSHOT_SUMMARY_LIMIT + 1)).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(snapshot.tasks))).toBeLessThanOrEqual(MAX_SNAPSHOT_TASK_BYTES);
    // The frame the supervisor sends (with replay) still fits the IPC limit.
    expect(Buffer.byteLength(JSON.stringify({ snapshot, replay: null }))).toBeLessThan(MAX_BUFFER_BYTES - 1024);
  });
});

describe("WebEvents (src/web/events.ts)", () => it("replays bounded events and reports gaps or another epoch", () => {
  const events = new WebEvents();
  events.publish({ type: "invalidate" });
  const cursor = events.cursor();
  events.subscribe(() => { throw new Error("broken observer"); });
  events.publish({ type: "typing", sessionId: "test", active: true });
  expect(events.after(cursor)?.map((v) => v.event.type)).toEqual(["typing"]);
  for (let i = 0; i < 1001; i++) events.publish({ type: "invalidate" });
  expect(events.after(cursor)).toBeNull();
  expect(events.after("previous-epoch:1")).toBeNull();
  expect(events.after(events.cursor())).toEqual([]);
}));

it("shares a serialized snapshot budget between queued text and completed blocks", async () => {
  // 16,000 control characters serialize to 96 kB each: the text budget, not
  // the 32-receipt cap, is what refuses the next one.
  const { channel } = setup(); const text = "\u0001".repeat(16_000); const ids: string[] = [];
  const fits = Math.floor((MAX_BUFFER_BYTES - 64 * 1024 - MAX_SNAPSHOT_TASK_BYTES) / Buffer.byteLength(JSON.stringify(text)));
  expect(fits).toBeLessThan(32);
  for (let i = 0; i < fits; i++) { const requestId = randomUUID(); ids.push(requestId); await channel.receive({ requestId, text }); }
  await expect(channel.receive({ requestId: randomUUID(), text })).rejects.toMatchObject({ status: 429 });
  await expect(channel.send({ chatId: ids[0], text: "x".repeat(200_000) })).rejects.toThrow("Web mailbox full");
  expect(Buffer.byteLength(JSON.stringify(channel.snapshot()))).toBeLessThan(MAX_BUFFER_BYTES);
  channel.settleMessage(ids[0], "refused");
  expect(channel.request(ids[0]).text).toBeUndefined();
  await expect(channel.receive({ requestId: randomUUID(), text })).resolves.toMatchObject({ state: "queued" });
});
it("releases accepted text after failed handoff and terminal settlement", async () => {
  const { channel, handler, bus } = setup(); handler.mockResolvedValue(false);
  const refused = randomUUID(); await expect(channel.receive({ requestId: refused, text: "Private draft" })).rejects.toThrow();
  expect(channel.request(refused).text).toBeUndefined();
  handler.mockResolvedValue(true); const completed = randomUUID(); await channel.receive({ requestId: completed, text: "Accepted draft" });
  bus.publish({ type: "turn.end", sessionKey: "dm:owner", requestId: completed, source: "user", ok: true, durationMs: 1 });
  expect(channel.request(completed).text).toBeUndefined();
});

describe("WebChannel read receipts", () => {
  it("a read event marks each named web request read once, without changing its state", async () => {
    const { channel, bus, events } = setup();
    const first = randomUUID(); const second = randomUUID();
    await channel.receive({ requestId: first, text: "one" });
    await channel.receive({ requestId: second, text: "two" });
    events.length = 0;
    bus.publish({ type: "read", sessionKey: "dm:owner", uuids: ["u1", "u2"], requestIds: [first, second] });
    bus.publish({ type: "read", sessionKey: "dm:owner", uuids: ["u1"], requestIds: [first] });
    const published = events.flatMap((e) => e.type === "request" ? [e.request] : []);
    expect(published.map((r) => [r.requestId, r.read, r.state])).toEqual([[first, true, "queued"], [second, true, "queued"]]);
    expect(channel.request(first)).toMatchObject({ read: true, state: "queued" });
  });
  it("ignores read events for unknown requests and other sessions", async () => {
    const { channel, bus, events } = setup();
    const id = randomUUID();
    await channel.receive({ requestId: id, text: "one" });
    events.length = 0;
    bus.publish({ type: "read", sessionKey: "telegram:-100123", uuids: ["u"], requestIds: [id] });
    bus.publish({ type: "read", sessionKey: "dm:owner", uuids: ["u"], requestIds: [randomUUID()] });
    expect(events).toEqual([]);
    expect(channel.request(id).read).toBeUndefined();
  });
});

describe("cron change events", () => {
  it("tells the page to re-read /cron when a job fires or finishes, with no payload", () => {
    const { bus, events } = webChannel();
    bus.publish({ type: "cron.fired", jobId: "j", name: "Secret job name" });
    bus.publish({ type: "cron.done", jobId: "j", name: "Secret job name", ok: true });
    expect(events).toEqual([{ type: "cron" }, { type: "cron" }]);
  });
});

describe("WebChannel: what each watch event does", () => {
  it("keeps the last 50 compactions per session, for 256 sessions, and asks the page to reload", () => {
    const { channel, bus, events } = setup();
    const ownerId = webSessionId("dm:owner");
    for (let i = 0; i < 52; i++) bus.publish({ type: "compact", ts: i, sessionKey: "dm:owner", ...(i % 2 ? { preTokens: 1000 + i } : {}), ...(i % 3 ? {} : { postTokens: i }) });
    const kept = channel.contextEvents(ownerId);
    expect(kept).toHaveLength(50);
    expect(kept.slice(0, 3)).toEqual([{ timestamp: 2 }, { timestamp: 3, preTokens: 1003, postTokens: 3 }, { timestamp: 4 }]);
    expect(events.filter((e) => e.type === "invalidate" && e.sessionId === ownerId)).toHaveLength(52);
    for (let i = 0; i < 256; i++) bus.publish({ type: "compact", ts: i, sessionKey: `telegram:-${i + 1}` });
    expect(channel.contextEvents(ownerId)).toEqual([]);
    expect(channel.contextEvents(webSessionId("telegram:-1"))).toHaveLength(1);
    // A compaction with no session, and one of a sub-session, change nothing.
    bus.publish({ type: "compact", ts: 1 });
    bus.publish({ type: "compact", ts: 1, sessionKey: "task:s1" });
    expect(channel.contextEvents(webSessionId("task:s1"))).toEqual([]);
  });

  it("marks a request handed off and requeued only while it is unsettled; an unknown one changes nothing", async () => {
    const { channel, bus } = setup();
    const requestId = randomUUID();
    await channel.receive({ requestId, text: "hi" });
    bus.publish({ type: "turn.handoff", ts: 1, sessionKey: "dm:owner", requestId });
    expect(channel.request(requestId)).toMatchObject({ state: "running", handedOff: true });
    bus.publish({ type: "turn.requeue", ts: 1, sessionKey: "dm:owner", requestId });
    expect(channel.request(requestId).state).toBe("queued");
    bus.publish({ type: "turn.join", ts: 1, sessionKey: "dm:owner", requestId: randomUUID(), turnId: "t" });
    bus.publish({ type: "turn.end", ts: 1, sessionKey: "dm:owner", source: "user", ok: false, durationMs: 1 });
    expect(channel.request(requestId).state).toBe("queued");
    bus.publish({ type: "turn.end", ts: 1, sessionKey: "dm:owner", requestId, source: "user", ok: false, durationMs: 1 });
    expect(channel.request(requestId).state).toBe("failed");
    bus.publish({ type: "turn.handoff", ts: 1, sessionKey: "dm:owner", requestId });
    bus.publish({ type: "turn.requeue", ts: 1, sessionKey: "dm:owner", requestId });
    expect(channel.request(requestId)).toMatchObject({ state: "failed" });
    expect(channel.request(requestId).handedOff).toBe(true);
  });

  it("ignores events of no session or of no session the page shows", () => {
    const { bus, events } = setup();
    bus.publish({ type: "heartbeat", ts: 1 });
    bus.publish({ type: "transcript", ts: 1, sessionKey: "", role: "user", channel: "web", text: "x" });
    bus.publish({ type: "recall", ts: 1, sessionKey: "dm:owner", matched: 1, stopped: false });
    bus.publish({ type: "turn.stats", ts: 1, sessionKey: "dm:owner", costUsd: 0 } as never);
    expect(events).toEqual([{ type: "invalidate", sessionId: webSessionId("dm:owner") }]);
  });
});

describe("WebChannel: refusals at receive", () => {
  it("refuses a malformed message, and a hand-off that throws", async () => {
    const { channel, handler } = setup();
    await expect(channel.receive({ requestId: "not-a-uuid", text: "x" } as never)).rejects.toMatchObject({ status: 400, code: "invalid_message" });
    handler.mockRejectedValueOnce(new Error("agent down"));
    const requestId = randomUUID();
    await expect(channel.receive({ requestId, text: "x" })).rejects.toMatchObject({ status: 503, code: "handoff_failed" });
    expect(channel.request(requestId).state).toBe("unknown");
    handler.mockResolvedValueOnce(false);
    const refused = randomUUID();
    await expect(channel.receive({ requestId: refused, text: "x" })).rejects.toMatchObject({ status: 503, code: "ingress_refused" });
    expect(channel.request(refused).state).toBe("refused");
  });
});

describe("WebChannel: receive's refusals, each ahead of the next", () => {
  const message = (extra: Record<string, unknown> = {}) => ({ requestId: randomUUID(), text: "x", ...extra });
  const space: Space = { id: "c1", title: "Drafts", createdAt: 1 };
  const spaces = { list: () => [space] } as unknown as WebSpaceAccess;
  const spaceTarget = webSessionId(spaceSessionKey(space.id));
  /** A journal path that is a folder: it cannot be read, so the channel refuses custody. */
  function unreadableJournal(): WebRequestJournal {
    const root = mkdtempSync(join(tmpdir(), "tomo-web-refusals-")); registries.push(root);
    const dir = join(root, "journal"); mkdirSync(dir);
    return new WebRequestJournal(dir);
  }

  it("invalid_message, ahead of ingress_closed", async () => {
    const { channel } = setup();
    await channel.stop();
    await expect(channel.receive({ requestId: "not-a-uuid", text: "x" } as never)).rejects.toMatchObject({ status: 400, code: "invalid_message" });
    await expect(channel.receive(message())).rejects.toMatchObject({ status: 503, code: "ingress_closed" });
  });

  it("ingress_closed, ahead of owner_setup_required", async () => {
    const { channel } = setup(null);
    await expect(channel.receive(message())).rejects.toMatchObject({ status: 409, code: "owner_setup_required" });
    await channel.stop();
    await expect(channel.receive(message())).rejects.toMatchObject({ status: 503, code: "ingress_closed" });
  });

  it("owner_setup_required, ahead of a target that is not a space", async () => {
    const { channel } = setup(null);
    await expect(channel.receive(message({ targetId: webSessionId("telegram:-100") }))).rejects.toMatchObject({ status: 409, code: "owner_setup_required" });
  });

  it("owner_dm_only for a target that is not a space, ahead of space_attachments", async () => {
    const { channel } = webChannel({ spaces });
    await expect(channel.receive(message({ targetId: webSessionId("telegram:-100"), refiled: ["a.png"] }))).rejects.toMatchObject({ status: 403, code: "owner_dm_only" });
  });

  it("space_attachments, ahead of journal_unavailable", async () => {
    const { channel, handler } = webChannel({ spaces, journal: unreadableJournal() });
    await expect(channel.receive(message({ targetId: spaceTarget, refiled: ["a.png"] }))).rejects.toMatchObject({ status: 400, code: "space_attachments" });
    await expect(channel.receive(message({ targetId: spaceTarget }))).rejects.toMatchObject({ status: 503, code: "journal_unavailable" });
    expect(handler).not.toHaveBeenCalled();
  });

  it("interrupted_backlog once 64 interrupted messages await the owner; a resend of one is answered from its receipt first", async () => {
    const root = mkdtempSync(join(tmpdir(), "tomo-web-refusals-")); registries.push(root);
    const path = join(root, "requests.jsonl");
    const ids: string[] = [];
    // Two runs that each stop with 32 messages taken and none settled: 64 interrupted at the next start.
    for (let run = 0; run < 2; run++) {
      const { channel } = webChannel({ journal: new WebRequestJournal(path) });
      for (let i = 0; i < 32; i++) { const requestId = randomUUID(); ids.push(requestId); await channel.receive({ requestId, text: `m${run}-${i}` }); }
    }
    const { channel, handler } = webChannel({ journal: new WebRequestJournal(path) });
    await expect(channel.receive(message())).rejects.toMatchObject({ status: 503, code: "interrupted_backlog" });
    await expect(channel.receive({ requestId: ids[0]!, text: "m0-0" })).resolves.toMatchObject({ requestId: ids[0], state: "interrupted" });
    expect(handler).not.toHaveBeenCalled();
  });

  it("request_limit when the message would overfill the snapshot's mailbox", async () => {
    const { channel } = setup();
    const active = randomUUID();
    await channel.receive({ requestId: active, text: "running" });
    const mailbox = MAX_BUFFER_BYTES - 64 * 1024 - MAX_SNAPSHOT_TASK_BYTES;
    // Blocks of up to 200 KB (one event's limit is 256 KB) until 10 KB of the mailbox is left.
    for (let left = mailbox - 10_000; left > 0; left -= 200_000) await channel.send({ chatId: active, text: "z".repeat(Math.min(200_000, left) - 300) });
    await expect(channel.receive(message({ text: "y".repeat(16_000) }))).rejects.toMatchObject({ status: 429, code: "request_limit" });
    await expect(channel.receive(message())).resolves.toMatchObject({ state: "queued" });
  });

  it("request_limit at 32 messages not yet settled; one settling makes room", async () => {
    const { channel, bus } = setup();
    const ids: string[] = [];
    for (let i = 0; i < 32; i++) { const requestId = randomUUID(); ids.push(requestId); await channel.receive({ requestId, text: `m${i}` }); }
    await expect(channel.receive(message())).rejects.toMatchObject({ status: 429, code: "request_limit" });
    // A resend of one it holds is answered from its receipt, ahead of the limit.
    await expect(channel.receive({ requestId: ids[0]!, text: "m0" })).resolves.toMatchObject({ requestId: ids[0], state: "queued" });
    await expect(channel.receive({ requestId: ids[0]!, text: "other" })).rejects.toMatchObject({ status: 409, code: "request_id_conflict" });
    bus.publish({ type: "turn.end", sessionKey: "dm:owner", requestId: ids[0]!, source: "user", ok: true, durationMs: 1 });
    await expect(channel.receive(message())).resolves.toMatchObject({ state: "queued" });
  });
});
