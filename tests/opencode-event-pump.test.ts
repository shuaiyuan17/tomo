// The event pump on the fake host: one reader, a queue per session, and what
// each session hears when the stream is lost.
import { afterEach, describe, expect, it } from "vitest";
import { EventPump, type PumpItem, type SessionEvents } from "../src/runtime/opencode/event-pump.js";
import { FakeOpencodeHost } from "./helpers/fake-opencode-host.js";

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
const settle = async () => { for (let i = 0; i < 5; i++) await tick(); };

/** Read `count` items, or fewer if the queue closes first. The queue stays open. */
async function take(events: SessionEvents, count: number): Promise<PumpItem[]> {
  const items: PumpItem[] = [];
  const iterator = events[Symbol.asyncIterator]();
  while (items.length < count) {
    const next = await iterator.next();
    if (next.done) break;
    items.push(next.value);
  }
  return items;
}
const types = (items: PumpItem[]) => items.map((item) => (item.kind === "event" ? item.event.type : item.kind === "lost" ? `lost: ${item.error.message}` : `unguarded: ${item.action}`));

let pump: EventPump | undefined;
afterEach(async () => {
  const stopping = pump?.stop();
  pump = undefined;
  await stopping;
});

function start(host: FakeOpencodeHost, options: ConstructorParameters<typeof EventPump>[1] = {}): EventPump {
  pump = new EventPump(host, { backoffMs: [0], ...options });
  pump.start();
  return pump;
}

describe("EventPump", () => {
  it("subscribes once, and is attached when the stream's first event has been read", async () => {
    const host = new FakeOpencodeHost();
    const started = start(host);
    started.start();
    await started.whenAttached();
    expect(host.calls.filter(([path]) => path === "events.subscribe")).toHaveLength(1);
  });

  it("routes each event to the session it names, in order, and to nobody else", async () => {
    const host = new FakeOpencodeHost();
    const unrouted: string[] = [];
    const started = start(host, { onUnrouted: (event) => unrouted.push(event.type) });
    await started.whenAttached();
    const a = started.open("ses_a");
    const b = started.open("ses_b");
    host.emit("session.text.ended", { sessionID: "ses_a", text: "one" });
    host.emit("session.text.ended", { sessionID: "ses_b", text: "two" });
    host.emit("session.execution.started", { sessionID: "ses_child" });
    host.emit("models-dev.refreshed");
    host.emit("session.execution.succeeded", { sessionID: "ses_a" });

    const got = await take(a, 2);
    expect(got.map((item) => item.kind === "event" && [item.event.type, item.event.data?.text])).toEqual([["session.text.ended", "one"], ["session.execution.succeeded", undefined]]);
    expect(types(await take(b, 1))).toEqual(["session.text.ended"]);
    expect(unrouted).toEqual(["session.execution.started", "models-dev.refreshed"]);
  });

  it("keeps routing while one session's consumer is not reading", async () => {
    const host = new FakeOpencodeHost();
    const started = start(host);
    await started.whenAttached();
    const blocked = started.open("ses_blocked");
    const live = started.open("ses_live");
    // Far past the 4,096 events at which the host drops a reader that lags.
    for (let i = 0; i < 5_000; i++) host.emit("session.text.delta", { sessionID: "ses_blocked", delta: String(i) });
    host.emit("session.execution.succeeded", { sessionID: "ses_live" });

    expect(types(await take(live, 1))).toEqual(["session.execution.succeeded"]);
    // Nothing of the blocked session was dropped while it was not reading.
    const late = await take(blocked, 5_000);
    expect(late).toHaveLength(5_000);
    expect(late.at(-1)).toMatchObject({ kind: "event", event: { data: { delta: "4999" } } });
  });

  it("tells every open session, after the events it already had, when the stream ends, and subscribes again", async () => {
    const host = new FakeOpencodeHost();
    const lost: string[] = [];
    const started = start(host, { onStreamLost: (error) => lost.push(error.message) });
    await started.whenAttached();
    const a = started.open("ses_a");
    const b = started.open("ses_b");
    host.emit("session.step.started", { sessionID: "ses_a" });
    host.endStream();
    await settle();

    expect(types(await take(a, 2))).toEqual(["session.step.started", "lost: The OpenCode event stream ended"]);
    expect(types(await take(b, 1))).toEqual(["lost: The OpenCode event stream ended"]);
    expect(lost).toEqual(["The OpenCode event stream ended"]);

    // The new subscription serves the same queues.
    await started.whenAttached();
    expect(host.streams).toHaveLength(2);
    host.emit("session.execution.started", { sessionID: "ses_a" });
    expect(types(await take(a, 1))).toEqual(["session.execution.started"]);
  });

  it("tells them with the stream's own error when it fails, and is not attached until it is back", async () => {
    const host = new FakeOpencodeHost();
    let release: () => void = () => {};
    const started = start(host, { sleep: () => new Promise<void>((resolve) => { release = resolve; }) });
    await started.whenAttached();
    const a = started.open("ses_a");
    host.failStream(new Error("subscriber lagged"));
    expect(types(await take(a, 1))).toEqual(["lost: subscriber lagged"]);

    let attached = false;
    void started.whenAttached().then(() => { attached = true; });
    await settle();
    expect(attached).toBe(false);
    expect(host.streams).toHaveLength(1);
    release();
    await started.whenAttached();
    expect(host.streams).toHaveLength(2);
  });

  it("a session opened after the loss hears nothing of it", async () => {
    const host = new FakeOpencodeHost();
    const started = start(host);
    await started.whenAttached();
    host.endStream();
    await settle();
    await started.whenAttached();
    const fresh = started.open("ses_new");
    host.emit("session.execution.started", { sessionID: "ses_new" });
    expect(types(await take(fresh, 1))).toEqual(["session.execution.started"]);
  });

  it("waits longer each time subscribing keeps failing, and starts over once it is attached", async () => {
    const host = new FakeOpencodeHost();
    const pauses: number[] = [];
    host.subscribeError = new Error("host is starting");
    // Four failures in a row: the last pause is repeated once the list runs out.
    let clock = 0;
    const started = start(host, { backoffMs: [10, 20, 30], stableMs: 1_000, now: () => clock, sleep: async (ms) => {
      pauses.push(ms);
      if (pauses.length < 4) host.subscribeError = new Error("host is starting");
    } });
    await started.whenAttached();
    expect(pauses).toEqual([10, 20, 30, 30]);
    // The stream held for a while before it ended, so the pause is the first again.
    clock += 1_000;
    host.endStream();
    await settle();
    await started.whenAttached();
    expect(pauses).toEqual([10, 20, 30, 30, 10]);
  });

  it("counts a stream that connects and ends at once as one more failure: the pauses keep growing", async () => {
    // From the review of this change: such a stream used to start the pauses over each time, and loop at the first one.
    const host = new FakeOpencodeHost();
    const pauses: number[] = [];
    let clock = 0;
    const started = start(host, { backoffMs: [10, 20, 30], stableMs: 1_000, now: () => clock, sleep: async (ms) => { pauses.push(ms); } });
    for (let round = 0; round < 4; round++) {
      await started.whenAttached();
      clock += 999;
      host.endStream();
      await settle();
    }
    expect(pauses).toEqual([10, 20, 30, 30]);
  });

  it("does not spin on an empty list of pauses: it takes the default one", async () => {
    const host = new FakeOpencodeHost();
    const pauses: number[] = [];
    const started = start(host, { backoffMs: [], sleep: async (ms) => { pauses.push(ms); } });
    await started.whenAttached();
    host.endStream();
    await settle();
    await started.whenAttached();
    expect(pauses).toEqual([250]);
  });

  it("tells an idle queue of a lost stream once, however often the stream is lost again", async () => {
    // From the review: 238 `lost` items piled up in 300 ms in a queue nobody was reading.
    const host = new FakeOpencodeHost();
    const started = start(host);
    await started.whenAttached();
    const idle = started.open("ses_idle");
    for (let round = 0; round < 20; round++) {
      host.endStream();
      await settle();
      await started.whenAttached();
    }
    host.emit("session.execution.started", { sessionID: "ses_idle" });
    host.endStream();
    await settle();
    expect(types(await take(idle, 3))).toEqual(["lost: The OpenCode event stream ended", "session.execution.started", "lost: The OpenCode event stream ended"]);
  });

  it("tells a reader of every loss it has not heard of yet: one it already took does not hide the next", async () => {
    // From the review: an idle session took the first `lost` and ignored it; a
    // second loss, after a turn was prompted, was dropped and the turn hung.
    const host = new FakeOpencodeHost();
    const started = start(host);
    await started.whenAttached();
    const queue = started.open("ses_reader");
    const first = take(queue, 1);
    host.endStream();
    expect(types(await first)).toEqual(["lost: The OpenCode event stream ended"]);
    await started.whenAttached();
    const second = take(queue, 1);
    host.endStream();
    await settle();
    // Closed so that a missing item ends the read instead of leaving it waiting.
    queue.close();
    expect(types(await second)).toEqual(["lost: The OpenCode event stream ended"]);
  });

  it("refuses to open a queue while it is not attached: before it started, and between two subscriptions", async () => {
    // From the review: a queue opened in the pause after a loss heard nothing of it, and a turn prompted then lost its end.
    const host = new FakeOpencodeHost();
    pump = new EventPump(host, { sleep: (_ms, signal) => new Promise<void>((resolve) => { signal.addEventListener("abort", () => resolve(), { once: true }); }) });
    expect(() => pump!.open("ses_early")).toThrow("not attached");
    pump.start();
    await pump.whenAttached();
    pump.open("ses_a");
    host.endStream();
    await settle();
    expect(() => pump!.open("ses_b")).toThrow("not attached");
  });

  it("holds at most `maxQueued` unread items: past that the backlog is dropped and the reader is told", async () => {
    const host = new FakeOpencodeHost();
    const started = start(host, { maxQueued: 100 });
    await started.whenAttached();
    const slow = started.open("ses_slow");
    for (let i = 0; i < 250; i++) host.emit("session.text.delta", { sessionID: "ses_slow", delta: String(i) });
    host.emit("session.execution.succeeded", { sessionID: "ses_slow" });
    await settle();
    const got: PumpItem[] = [];
    for await (const item of slow) {
      got.push(item);
      if (item.kind === "event" && item.event.type === "session.execution.succeeded") break;
    }
    // Each time 100 are waiting, they go for one `lost` at the head of what follows.
    expect(got.length).toBeLessThanOrEqual(100);
    expect(got[0]).toMatchObject({ kind: "lost" });
    expect(types([got[0]!])[0]).toContain("More than 100 events");
    expect(got.at(-1)).toMatchObject({ kind: "event", event: { type: "session.execution.succeeded" } });
    expect(got.filter((item) => item.kind === "lost")).toHaveLength(1);
  });

  it("rejects a second read while one is waiting, and leaves the first one to get its item", async () => {
    // From the review: the second read used to take the place of the first, which then never returned.
    const host = new FakeOpencodeHost();
    const started = start(host);
    await started.whenAttached();
    const iterator = started.open("ses_a")[Symbol.asyncIterator]();
    const first = iterator.next();
    await expect(iterator.next()).rejects.toThrow("one place");
    host.emit("session.text.ended", { sessionID: "ses_a" });
    expect((await first).value).toMatchObject({ kind: "event", event: { type: "session.text.ended" } });
  });

  it("rejects a permission question, whoever asks, and tells the session it is unguarded", async () => {
    const host = new FakeOpencodeHost();
    const started = start(host);
    await started.whenAttached();
    const a = started.open("ses_a");
    host.asked = [{ id: "per_1", sessionID: "ses_a", action: "shell" }, { id: "per_2", sessionID: "ses_child", action: "read" }];
    host.emit("permission.asked", { id: "per_1", sessionID: "ses_a", action: "shell" });
    host.emit("permission.asked", { id: "per_2", sessionID: "ses_child", action: "read" });
    host.emit("session.execution.interrupted", { sessionID: "ses_a" });
    expect(types(await take(a, 2))).toEqual(["unguarded: shell", "session.execution.interrupted"]);
    await settle();
    expect(host.calls.filter(([path]) => path === "permission.reply").map(([, input]) => input)).toEqual([
      { sessionID: "ses_a", requestID: "per_1", decision: "reject" },
      { sessionID: "ses_child", requestID: "per_2", decision: "reject" },
    ]);
    expect(host.asked).toEqual([]);
  });

  it("answers a question once when both the stream and the scan after a reattach report it", async () => {
    const host = new FakeOpencodeHost();
    const started = start(host);
    await started.whenAttached();
    const a = started.open("ses_a");
    host.endStream();
    await settle();
    await started.whenAttached();
    // Still waiting when the scan runs, and the stream reports it as well.
    host.asked = [{ id: "per_1", sessionID: "ses_a", action: "shell" }];
    host.replyHold = new Promise<void>(() => {});
    host.emit("permission.asked", { id: "per_1", sessionID: "ses_a", action: "shell" });
    host.endStream();
    await settle();
    await started.whenAttached();
    await settle();
    host.emit("session.text.ended", { sessionID: "ses_a" });
    expect(types(await take(a, 4))).toEqual(["lost: The OpenCode event stream ended", "unguarded: shell", "lost: The OpenCode event stream ended", "session.text.ended"]);
    expect(host.calls.filter(([path]) => path === "permission.reply")).toHaveLength(1);
  });

  it("tries a few times more to reject a question whose rejection failed, and again after the next reattach", async () => {
    const host = new FakeOpencodeHost();
    const pauses: number[] = [];
    let release: () => void = () => {};
    const started = start(host, { sleep: (ms) => new Promise<void>((resolve) => { pauses.push(ms); release = resolve; }) });
    await started.whenAttached();
    started.open("ses_a");
    host.asked = [{ id: "per_1", sessionID: "ses_a", action: "shell" }];
    host.replyError = new Error("the host was busy");
    host.emit("permission.asked", { id: "per_1", sessionID: "ses_a", action: "shell" });
    const replies = () => host.calls.filter(([path]) => path === "permission.reply").length;
    for (let tries = 1; tries <= 3; tries++) {
      await settle();
      expect(replies()).toBe(tries);
      expect(pauses).toHaveLength(tries);
      release();
    }
    // Three more tries, each after a longer pause, then it is left for the next reattach.
    await settle();
    expect(replies()).toBe(4);
    expect(pauses).toEqual([1_000, 2_000, 3_000]);
    expect(host.asked).toHaveLength(1);

    host.replyError = undefined;
    host.endStream();
    await settle();
    release();
    await started.whenAttached();
    await settle();
    expect(host.asked).toEqual([]);
    expect(replies()).toBe(5);
  });

  it("forgets a question's failed tries once it is answered, so a later one still gets its own", async () => {
    // From the review: every question that had failed once stayed in the table for good, and after 1,000 of
    // them a new failure got no timed retry at all.
    const host = new FakeOpencodeHost();
    const pauses: number[] = [];
    const failed = new Set<string>();
    host.replyFails = (id) => id === "per_last" || (!failed.has(id) && failed.add(id).size > 0);
    const started = start(host, { sleep: async (ms) => { pauses.push(ms); } });
    await started.whenAttached();
    // More than the table holds, each failing once and then answered by the retry.
    for (let i = 0; i < 1_100; i++) {
      host.asked = [{ id: `per_${i}`, sessionID: "ses_a", action: "shell" }];
      host.emit("permission.asked", { id: `per_${i}`, sessionID: "ses_a", action: "shell" });
      await settle();
      expect(host.asked, `per_${i}`).toEqual([]);
    }
    expect(pauses).toHaveLength(1_100);
    pauses.length = 0;
    host.asked = [{ id: "per_last", sessionID: "ses_a", action: "shell" }];
    host.emit("permission.asked", { id: "per_last", sessionID: "ses_a", action: "shell" });
    await settle();
    await settle();
    expect(pauses).toEqual([1_000, 2_000, 3_000]);
    expect(host.calls.filter(([path, input]) => path === "permission.reply" && (input as { requestID: string }).requestID === "per_last")).toHaveLength(4);
  }, 30_000);

  it("frees a full table as soon as its questions are answered, without waiting to look again", async () => {
    const host = new FakeOpencodeHost();
    const failed = new Set<string>();
    host.replyFails = (id) => id === "per_last" || (!failed.has(id) && failed.add(id).size > 0);
    const releases: Array<() => void> = [];
    const started = start(host, { sleep: () => new Promise<void>((resolve) => { releases.push(resolve); }) });
    await started.whenAttached();
    // As many as the table holds, all waiting at once, each failing once.
    host.asked = Array.from({ length: 1_000 }, (_, i) => ({ id: `per_${i}`, sessionID: "ses_a", action: "shell" }));
    for (const request of host.asked) host.emit("permission.asked", request);
    await settle();
    expect(releases).toHaveLength(1_000);
    // One look answers them all; no other look follows it.
    releases[0]!();
    await settle();
    expect(host.asked).toEqual([]);
    host.asked = [{ id: "per_last", sessionID: "ses_a", action: "shell" }];
    host.emit("permission.asked", { id: "per_last", sessionID: "ses_a", action: "shell" });
    await settle();
    expect(releases).toHaveLength(1_001);
  }, 30_000);

  it("forgets the failed tries of a question that is no longer waiting when it looks again", async () => {
    const host = new FakeOpencodeHost();
    const pauses: number[] = [];
    host.replyFails = () => true;
    let release: () => void = () => {};
    const started = start(host, { sleep: (ms) => new Promise<void>((resolve) => { pauses.push(ms); release = resolve; }) });
    await started.whenAttached();
    host.asked = [{ id: "per_1", sessionID: "ses_a", action: "shell" }];
    host.emit("permission.asked", { id: "per_1", sessionID: "ses_a", action: "shell" });
    await settle();
    expect(pauses).toEqual([1_000]);
    // Its turn was interrupted: the question is gone, and the scan finds that out.
    host.asked = [];
    release();
    await settle();
    // Asked again under the same id, it starts from the first pause, not the second.
    host.asked = [{ id: "per_1", sessionID: "ses_a", action: "shell" }];
    host.emit("permission.asked", { id: "per_1", sessionID: "ses_a", action: "shell" });
    await settle();
    expect(pauses).toEqual([1_000, 1_000]);
    release();
  });

  it("leaves a question whose tries are used up alone when it looks again for others, until a reattach", async () => {
    // From the review: every look made for another failed question tried this one once more, without end.
    const host = new FakeOpencodeHost();
    let releases: Array<() => void> = [];
    host.replyFails = () => true;
    const started = start(host, { sleep: () => new Promise<void>((resolve) => { releases.push(resolve); }) });
    await started.whenAttached();
    const drain = async () => {
      for (let round = 0; round < 50 && releases.length > 0; round++) {
        const due = releases;
        releases = [];
        for (const release of due) release();
        await settle();
      }
    };
    const replies = (id: string) => host.calls.filter(([path, input]) => path === "permission.reply" && (input as { requestID: string }).requestID === id).length;
    host.asked = [{ id: "per_a", sessionID: "ses_a", action: "shell" }];
    host.emit("permission.asked", { id: "per_a", sessionID: "ses_a", action: "shell" });
    await settle();
    await drain();
    expect(replies("per_a")).toBe(4);

    for (let i = 0; i < 5; i++) {
      host.asked = [...host.asked, { id: `per_b${i}`, sessionID: "ses_a", action: "shell" }];
      host.emit("permission.asked", { id: `per_b${i}`, sessionID: "ses_a", action: "shell" });
      await settle();
      await drain();
      expect(replies(`per_b${i}`)).toBe(4);
    }
    expect(replies("per_a")).toBe(4);

    host.endStream();
    await settle();
    await drain();
    await started.whenAttached();
    await settle();
    expect(replies("per_a")).toBe(5);
  });

  it("leaves a question that got no place in a full table alone when it looks again for others, until a reattach", async () => {
    // From the review: with no count of its own, such a question was tried again by every timed look.
    const host = new FakeOpencodeHost();
    let releases: Array<() => void> = [];
    host.replyFails = () => true;
    const started = start(host, { sleep: () => new Promise<void>((resolve) => { releases.push(resolve); }) });
    await started.whenAttached();
    const replies = (id: string) => host.calls.filter(([path, input]) => path === "permission.reply" && (input as { requestID: string }).requestID === id).length;
    // As many as the table holds, all waiting, each failed once.
    host.asked = Array.from({ length: 1_000 }, (_, i) => ({ id: `per_${i}`, sessionID: "ses_a", action: "shell" }));
    for (const request of host.asked) host.emit("permission.asked", request);
    await settle();
    expect(releases).toHaveLength(1_000);
    // One more fails: no place for it, and no pause of its own.
    host.asked = [...host.asked, { id: "per_extra", sessionID: "ses_a", action: "shell" }];
    host.emit("permission.asked", { id: "per_extra", sessionID: "ses_a", action: "shell" });
    await settle();
    expect(releases).toHaveLength(1_000);
    expect(replies("per_extra")).toBe(1);

    // Another question's pause ends: that look tries the ones with a count, not this one.
    releases[0]!();
    await settle();
    expect(replies("per_0")).toBe(2);
    expect(replies("per_999")).toBe(2);
    expect(replies("per_extra")).toBe(1);

    host.endStream();
    await settle();
    for (let round = 0; round < 5 && replies("per_extra") < 2; round++) {
      const due = releases;
      releases = [];
      for (const release of due) release();
      await settle();
    }
    expect(replies("per_extra")).toBe(2);
  }, 30_000);

  it("keeps the failed tries of a question that is newer than the list a look was given", async () => {
    const host = new FakeOpencodeHost();
    const pauses: number[] = [];
    const releases: Array<() => void> = [];
    host.replyFails = () => true;
    const started = start(host, { sleep: (ms) => new Promise<void>((resolve) => { pauses.push(ms); releases.push(resolve); }) });
    await started.whenAttached();
    host.asked = [{ id: "per_1", sessionID: "ses_a", action: "shell" }];
    host.emit("permission.asked", { id: "per_1", sessionID: "ses_a", action: "shell" });
    await settle();
    // A look takes its list, and the host is slow to hand it over.
    let handOver: () => void = () => {};
    host.listHold = new Promise<void>((resolve) => { handOver = resolve; });
    releases[0]!();
    await settle();
    // Meanwhile a second question is asked and its rejection fails: the list does not have it.
    host.asked = [...host.asked, { id: "per_2", sessionID: "ses_a", action: "shell" }];
    host.emit("permission.asked", { id: "per_2", sessionID: "ses_a", action: "shell" });
    await settle();
    host.listHold = undefined;
    handOver();
    await settle();
    expect(pauses).toEqual([1_000, 1_000, 2_000]);
    // The second question's next failure is its second, not its first again.
    releases[1]!();
    await settle();
    expect(pauses).toEqual([1_000, 1_000, 2_000, 3_000, 2_000]);
  });

  it("rejects it on a later try when the host has recovered, with no reattach, and tells the session once", async () => {
    const host = new FakeOpencodeHost();
    const started = start(host, { sleep: async () => { host.replyError = undefined; } });
    await started.whenAttached();
    const a = started.open("ses_a");
    host.asked = [{ id: "per_1", sessionID: "ses_a", action: "shell" }];
    host.replyError = new Error("the host was busy");
    host.emit("permission.asked", { id: "per_1", sessionID: "ses_a", action: "shell" });
    await settle();
    await settle();
    expect(host.asked).toEqual([]);
    host.emit("session.execution.interrupted", { sessionID: "ses_a" });
    expect(types(await take(a, 2))).toEqual(["unguarded: shell", "session.execution.interrupted"]);
  });

  it("still tells the session when the rejection itself fails, and keeps reading", async () => {
    const host = new FakeOpencodeHost();
    host.replyError = new Error("no such request");
    const started = start(host);
    await started.whenAttached();
    const a = started.open("ses_a");
    host.emit("permission.asked", { id: "per_1", sessionID: "ses_a", action: "edit" });
    host.emit("session.text.ended", { sessionID: "ses_a" });
    expect(types(await take(a, 2))).toEqual(["unguarded: edit", "session.text.ended"]);
  });

  it("rejects the questions that were asked while it was not attached, once it is back", async () => {
    const host = new FakeOpencodeHost();
    const started = start(host);
    await started.whenAttached();
    const a = started.open("ses_a");
    host.endStream();
    // One for a session that listens, one for a session that stopped listening when it heard of the loss.
    const gone = started.open("ses_gone");
    host.asked = [{ id: "per_9", sessionID: "ses_a", action: "shell" }, { id: "per_10", sessionID: "ses_gone", action: "read" }];
    await settle();
    gone.close();
    await started.whenAttached();
    await settle();
    expect(types(await take(a, 2))).toEqual(["lost: The OpenCode event stream ended", "unguarded: shell"]);
    expect(host.calls.filter(([path]) => path === "permission.reply").map(([, input]) => input)).toEqual([
      { sessionID: "ses_a", requestID: "per_9", decision: "reject" },
      { sessionID: "ses_gone", requestID: "per_10", decision: "reject" },
    ]);
  });

  it("fails whoever waits to be attached when it is stopped, then and afterwards", async () => {
    const host = new FakeOpencodeHost();
    let sleeping: () => void = () => {};
    const started = start(host, { sleep: (_ms, signal) => new Promise<void>((resolve) => {
      sleeping();
      signal.addEventListener("abort", () => resolve(), { once: true });
    }) });
    await started.whenAttached();
    const inBackoff = new Promise<void>((resolve) => { sleeping = resolve; });
    host.endStream();
    await inBackoff;
    const waiting = started.whenAttached();
    await started.stop();
    await expect(waiting).rejects.toThrow("was stopped");
    await expect(started.whenAttached()).rejects.toThrow("was stopped");
  });

  it("refuses to open a queue after the stop", async () => {
    const host = new FakeOpencodeHost();
    const started = start(host);
    await started.whenAttached();
    await started.stop();
    expect(() => started.open("ses_late")).toThrow("was stopped");
  });

  it("leaves no listener on its stop signal behind for an event it has read", async () => {
    const host = new FakeOpencodeHost();
    const added: string[] = [];
    const removed: string[] = [];
    const add = AbortSignal.prototype.addEventListener;
    const remove = AbortSignal.prototype.removeEventListener;
    AbortSignal.prototype.addEventListener = function (this: AbortSignal, ...args: Parameters<typeof add>) { added.push(args[0]); return add.apply(this, args); } as typeof add;
    AbortSignal.prototype.removeEventListener = function (this: AbortSignal, ...args: Parameters<typeof remove>) { removed.push(args[0]); return remove.apply(this, args); } as typeof remove;
    try {
      const started = start(host);
      await started.whenAttached();
      const a = started.open("ses_a");
      for (let i = 0; i < 50; i++) host.emit("session.text.delta", { sessionID: "ses_a" });
      await take(a, 50);
      await settle();
      // Only the read that is waiting now still listens.
      expect(added.length).toBeGreaterThanOrEqual(50);
      expect(added.length - removed.length).toBeLessThanOrEqual(1);
    } finally {
      AbortSignal.prototype.addEventListener = add;
      AbortSignal.prototype.removeEventListener = remove;
    }
  });

  it("closes a session's queue on close(), and a second open() replaces the first", async () => {
    const host = new FakeOpencodeHost();
    const started = start(host);
    await started.whenAttached();
    const first = started.open("ses_a");
    const second = started.open("ses_a");
    host.emit("session.text.ended", { sessionID: "ses_a" });
    expect(await take(first, 1)).toEqual([]);
    expect(types(await take(second, 1))).toEqual(["session.text.ended"]);
    // Closed: what was queued and not read is dropped, later events of the session are nobody's, and the iteration ends.
    host.emit("session.text.ended", { sessionID: "ses_a", text: "unread" });
    await settle();
    second.close();
    host.emit("session.text.ended", { sessionID: "ses_a" });
    await settle();
    expect(await take(second, 1)).toEqual([]);
  });

  it("ends a `for await` over a queue when the loop is left, closing the queue", async () => {
    const host = new FakeOpencodeHost();
    const unrouted: string[] = [];
    const started = start(host, { onUnrouted: (event) => unrouted.push(event.type) });
    await started.whenAttached();
    const events = started.open("ses_a");
    host.emit("session.execution.succeeded", { sessionID: "ses_a" });
    for await (const item of events) {
      expect(item.kind).toBe("event");
      break;
    }
    host.emit("session.synthetic", { sessionID: "ses_a" });
    await settle();
    expect(unrouted).toEqual(["session.synthetic"]);
  });

  it("stops without waiting for a read that never returns, and ends every queue", async () => {
    const host = new FakeOpencodeHost();
    const started = start(host);
    await started.whenAttached();
    const a = started.open("ses_a");
    const reading = take(a, 1);
    // The fake's read, like the real one, does not end when the signal aborts.
    await started.stop();
    expect(await reading).toEqual([]);
    await settle();
    expect(host.streams[0]!.returned).toBe(true);
    expect(host.streams).toHaveLength(1);
  });
});
