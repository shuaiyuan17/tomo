import { describe, expect, it } from "vitest";
import { awaitingOwner, dismissAfterAcceptedSend, draftAfterSend, historyBadge, isResendOf, latestRequest, MAX_KEPT_REQUESTS, pendingLabel, pendingUserMessages, pressedContent, putRequest, samePressed, readReceipt, recordedReplyIds, resendAfterDraftChange, streamOutcome, trimRequests } from "../web/src/pending.js";
import { readReceiptLabel } from "../web/src/read-receipt.js";
import type { HistoryMessage, HistoryPage, WebRequest } from "../src/web/protocol.js";

const message = (id: string, extra: Partial<HistoryMessage>): HistoryMessage =>
  ({ id, role: "user", content: id, channel: "web", timestamp: 0, ...extra });
const page = (...messages: HistoryMessage[]): HistoryPage => ({ messages, nextCursor: null });
const request = (requestId: string, extra: Partial<WebRequest> = {}): WebRequest =>
  ({ requestId, state: "queued", sessionId: "owner", text: `text of ${requestId}`, ...extra });

describe("pending owner bubbles", () => {
  it("keeps an interrupted message's bubble (its excerpt) until the transcript shows it", () => {
    expect(pendingUserMessages([request("i", { state: "interrupted" })], page(), "owner").map((r) => r.requestId)).toEqual(["i"]);
  });
  it("shows a queued message the transcript does not record yet, until it does", () => {
    const requests = [request("a"), request("b", { state: "running" })];
    expect(pendingUserMessages(requests, page(), "owner").map((r) => r.requestId)).toEqual(["a", "b"]);
    expect(pendingUserMessages(requests, page(message("m1", { requestId: "a" })), "owner").map((r) => r.requestId)).toEqual(["b"]);
  });

  it("hides refused, text-less (settled) and other-session requests", () => {
    const requests = [request("r", { state: "refused" }), request("s", { text: undefined, state: "completed" }), request("g", { sessionId: "group" })];
    expect(pendingUserMessages(requests, page(), "owner")).toEqual([]);
  });

  it("a recorded reply covers its own request and every request that joined its turn", () => {
    const ids = recordedReplyIds(page(message("u", { requestId: "x" }), message("r", { role: "assistant", requestId: "first", turnId: "turn-1" })));
    expect([...ids].sort()).toEqual(["first", "turn-1"]);
  });

  it("badges every recorded bubble whose own request was interrupted or uncertain, by requestId", () => {
    const requests = [request("a", { state: "interrupted", text: undefined }), request("b", { state: "completed", text: undefined }),
      request("c", { state: "unknown", text: undefined }), request("d", { state: "interrupted", text: undefined })];
    expect(["a", "b", "c", "d", undefined].map((id) => historyBadge(id, requests))).toEqual(["Interrupted", undefined, "Outcome unknown", "Interrupted", undefined]);
    expect(historyBadge("zzz", requests)).toBeUndefined();
  });
  it("only an interrupted request that still has its text can be resent or dismissed", () => {
    expect(awaitingOwner(request("i", { state: "interrupted" }))).toBe(true);
    expect(awaitingOwner(request("i", { state: "interrupted", text: undefined }))).toBe(false);
    expect(awaitingOwner(request("q"))).toBe(false);
  });
  it("labels a joined request by the join, others by state", () => {
    expect(pendingLabel(request("j", { joined: true, state: "running" }))).toBe("Joined the running turn");
    expect(pendingLabel(request("q"))).toBe("Queued");
    expect(pendingLabel(request("i", { state: "interrupted" }))).toMatch(/Interrupted by a restart/);
    expect(pendingLabel(request("u", { state: "unknown" }))).toMatch(/may have run/);
  });

  it("a pending reaction is a pending message (it has no text)", () => {
    const pending: WebRequest = { requestId: "p", state: "queued", sessionId: "s", text: "", reply: { text: "x", reaction: "like" } };
    expect(pendingUserMessages([pending], { messages: [], nextCursor: null }, "s")).toHaveLength(1);
  });
});

describe("request list bounds", () => {
  it("trims settled requests but never one in flight or awaiting the owner", () => {
    const awaiting = Array.from({ length: 70 }, (_, i) => request(`i${i}`, { state: "interrupted" }));
    const settled = Array.from({ length: 300 }, (_, i) => request(`s${i}`, { state: "completed", text: undefined }));
    const live = [request("q"), request("r", { state: "running" })];
    const kept = trimRequests([...awaiting, ...settled, ...live]);
    expect(awaiting.every((r) => kept.includes(r))).toBe(true);
    expect(live.every((r) => kept.includes(r))).toBe(true);
    expect(kept.filter((r) => r.state === "completed")).toEqual(settled.slice(-MAX_KEPT_REQUESTS));
  });
});

describe("the conversation's latest request", () => {
  const old = request("old", { state: "interrupted", text: undefined, timestamp: 1_000 });
  const own = message("m1", { requestId: "old", timestamp: 1_000 });
  const latest = (requests: WebRequest[], ...messages: HistoryMessage[]) => latestRequest(requests, page(...messages), "owner")?.requestId;

  it("stays the last one sent when an older one is updated", () => {
    const done = request("new", { state: "completed", text: undefined, timestamp: 2_000 });
    const requests = putRequest([request("old", { state: "interrupted", timestamp: 1_000 }), done], old);
    expect(requests).toEqual([old, done]);
    expect(latest(requests)).toBe("new");
  });
  it("adds one not listed yet at the end, and still trims", () => {
    const settled = Array.from({ length: MAX_KEPT_REQUESTS }, (_, i) => request(`s${i}`, { state: "completed", text: undefined }));
    expect(putRequest(settled, request("new", { state: "completed" })).map((r) => r.requestId)).toEqual([...settled.slice(1).map((r) => r.requestId), "new"]);
  });
  it("is an interrupted one until the owner writes again, from any channel", () => {
    expect(latest([old], own)).toBe("old");
    expect(latest([old], own, message("m2", { requestId: "new", timestamp: 2_000 }))).toBeUndefined();
    expect(latest([old], own, message("m2", { channel: "imessage", timestamp: 2_000 }))).toBeUndefined();
    expect(latest([old], own, message("m2", { channel: "telegram", timestamp: 2_000, group: { sender: "Owner", owner: true, text: "hi" } }))).toBeUndefined();
  });
  it("is still the interrupted one after a reply, someone else's group message, or what came before it", () => {
    expect(latest([old], message("m0", { requestId: "earlier", timestamp: 500 }), own, message("r", { role: "assistant", timestamp: 2_000 }),
      message("g", { channel: "telegram", timestamp: 3_000, group: { sender: "Sam", text: "hi" } }))).toBe("old");
    // Not recorded at all: nothing else would say it went unanswered.
    expect(latest([request("lost", { state: "interrupted", timestamp: 1_000 })])).toBe("lost");
  });
  it("is not one dealt with that lies before the loaded history; one still waiting on the owner is", () => {
    const loaded: HistoryPage = { messages: [message("r", { role: "assistant", timestamp: 5_000 })], nextCursor: "older" };
    const find = (interrupted: WebRequest, history: HistoryPage) => latestRequest([interrupted], history, "owner")?.requestId;
    expect(find(old, loaded)).toBeUndefined();
    expect(find(old, { ...loaded, messages: [own, ...loaded.messages] })).toBe("old");
    expect(find(old, { ...loaded, nextCursor: null })).toBe("old");
    expect(find(request("old", { state: "interrupted", timestamp: 1_000 }), loaded)).toBe("old");
  });
  it("is another state's request whatever the history holds, and never another conversation's", () => {
    const later = message("m2", { timestamp: 9_000 });
    for (const state of ["queued", "running", "completed", "failed", "refused", "unknown"] as const) expect(latest([request("r", { state, timestamp: 1_000 })], later)).toBe("r");
    expect(latest([request("g", { sessionId: "group" })])).toBeUndefined();
  });
});

describe("resending an interrupted message", () => {
  const resend = { requestId: "old", original: "Please book the restaurant for Friday at seven for four people" };
  it("dismisses the original only after the same message, or an edit of it, is accepted", () => {
    expect(dismissAfterAcceptedSend(resend, resend.original)).toBe("old");
    expect(dismissAfterAcceptedSend(resend, "Please book the restaurant for Saturday at seven for four people")).toBe("old");
    expect(dismissAfterAcceptedSend(resend, "What's the weather tomorrow?")).toBeNull();
    expect(dismissAfterAcceptedSend(null, resend.original)).toBeNull();
  });
  it("is cancelled when the draft is cleared, kept while it is edited", () => {
    expect(resendAfterDraftChange(resend, "   ")).toBeNull();
    expect(resendAfterDraftChange(resend, "Please book")).toBe(resend);
  });
  it("compares characters for short or unspaced text", () => {
    expect(isResendOf("book-dinner-friday-7pm", "book-dinner-saturday-7pm")).toBe(true);
    expect(isResendOf("book-dinner-friday-7pm", "weather?")).toBe(false);
  });
});

describe("read receipts", () => {
  it("queued → sent → read, in the order a message lives through them", () => {
    let r = request("a");
    expect(readReceipt("a", [r])).toBe("queued");
    r = { ...r, state: "running", handedOff: true };
    expect(readReceipt("a", [r])).toBe("sent");
    r = { ...r, read: true };
    expect(readReceipt("a", [r])).toBe("read");
    expect(readReceipt("a", [{ ...r, state: "completed" }])).toBe("read");
  });
  it("a joined message is sent, not queued; an old SDK leaves a completed message at sent", () => {
    expect(readReceipt("a", [request("a", { joined: true })])).toBe("sent");
    expect(readReceipt("a", [request("a", { state: "completed" })])).toBe("sent");
  });
  it("history this page has no request for counts as read; no request id, no receipt", () => {
    expect(readReceipt("gone", [request("a")])).toBe("read");
    expect(readReceipt(undefined, [])).toBeUndefined();
  });
  it("a request that did not end cleanly shows no receipt (its badge speaks)", () => {
    for (const state of ["failed", "refused", "unknown", "interrupted"] as const) expect(readReceipt("a", [request("a", { state })])).toBeUndefined();
  });
  it("labels name the agent", () => {
    expect(readReceiptLabel("read", "Claw")).toBe("Read by Claw");
    expect(readReceiptLabel("sent", "Claw")).toBe("Sent");
  });
});

describe("draftAfterSend", () => {
  it("clears exactly what was sent", () => {
    expect(draftAfterSend("你好 hello", "你好 hello")).toBe("");
    expect(draftAfterSend("  你好 hello\n", "你好 hello")).toBe("");
  });
  it("keeps what was typed after the send", () => {
    expect(draftAfterSend("first 第二", "first")).toBe("第二");
    expect(draftAfterSend("first\nnext line", "first")).toBe("next line");
  });
  it("keeps a draft that no longer starts with the sent text, and an empty send changes nothing", () => {
    expect(draftAfterSend("edited first", "first")).toBe("edited first");
    expect(draftAfterSend("kept", "  ")).toBe("kept");
  });
  it("blank space sent along with attachments leaves too", () => {
    expect(draftAfterSend("  \n", "")).toBe("");
  });
});

describe("streamOutcome", () => {
  it("a request the stream shows as taken clears the draft and answers the question", () => {
    for (const state of ["queued", "running", "completed", "failed"] as const) expect(streamOutcome({ requestId: "a", state })).toEqual({ cleared: true, resolved: true });
  });
  it("refused and interrupted keep the draft; unknown and unseen leave it open", () => {
    expect(streamOutcome({ requestId: "a", state: "refused" })).toEqual({ cleared: false, resolved: true });
    expect(streamOutcome({ requestId: "a", state: "interrupted" })).toEqual({ cleared: false, resolved: true });
    expect(streamOutcome({ requestId: "a", state: "unknown" })).toEqual({ cleared: false, resolved: false });
    expect(streamOutcome(undefined)).toEqual({ cleared: false, resolved: false });
  });
});

describe("whether a held send still stands for the same message", () => {
  const base = { text: "hello", keys: ["a1"], replyTo: null, asking: null, resending: null };
  const same = (a: Parameters<typeof pressedContent>, b: Parameters<typeof pressedContent>) => samePressed(pressedContent(...a), pressedContent(...b));
  it("any change is a change: the text, an attachment, what it answers or asks about", () => {
    expect(same([base, null], [{ ...base }, null])).toBe(true);
    for (const change of [{ text: "hello " }, { keys: [] }, { keys: ["a1", "a2"] }, { replyTo: {} }, { asking: {} }]) expect(same([base, null], [{ ...base, ...change }, null])).toBe(false);
  });
  it("the message before it leaving the composer is not one", () => {
    const replyTo = {}, sentAs = { requestId: "r", original: "one", token: 1 };
    const before = { text: "one", sentKeys: ["a1"], sentAs, replyTo };
    expect(same([{ text: "one two", keys: ["a1", "a2"], replyTo, asking: null, resending: sentAs }, before], [{ ...base, text: "two", keys: ["a2"] }, null])).toBe(true);
  });
  it("a resend's images coming back are not one; missing, removed, or no longer a resend are", () => {
    const resending = { requestId: "r", original: "hello", fileKeys: ["f"], restoring: true, expected: 2, token: 1 };
    const pressed = { ...base, keys: ["f"], resending }, back = { ...resending, restoring: false, imageKeys: ["i"] };
    expect(same([pressed, null], [{ ...pressed, keys: ["f", "i"], resending: back }, null])).toBe(true);
    expect(same([pressed, null], [{ ...pressed, resending: { ...back, imageKeys: [] } }, null])).toBe(false);
    expect(same([pressed, null], [{ ...pressed, resending: back }, null])).toBe(false);
    expect(same([pressed, null], [{ ...pressed, resending: null }, null])).toBe(false);
  });
});
