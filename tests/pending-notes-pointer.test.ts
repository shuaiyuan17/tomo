import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());

import type { ContextView, SentPrompt } from "../src/agent/context-view.js";
import { INTERRUPTED_NOTE_MARKER, PendingNotesQueue, type DurablePendingNotesStore } from "../src/agent/pending-notes-queue.js";
import { formatTomoEvent, markOwnerAudience } from "../src/tomo-event.js";

// A note a failed turn carried is not carried in full again while the
// conversation shows it, and is whenever that is not sure. The conversation is
// a table here; that the real CLI's transcript says what the next turn is
// shown is tests/claude-cli-context-contract.test.ts.

const KEY = "dm:owner";
const note = (n: number) => formatTomoEvent("subsession-message", `BODY-${n}.`, { name: `s${n}:notify:x` });
const count = (text: string, part: string) => text.split(part).length - 1;

class Store implements DurablePendingNotesStore {
  notes = new Map<string, string[]>();
  getPendingNotes(key: string): string[] { return [...(this.notes.get(key) ?? [])]; }
  setPendingNotes(key: string, notes: string[]): void { this.notes.set(key, [...notes]); }
}

/** The Claude side: which session the key resumes, and the prompts each one's transcript shows. */
class Conversations {
  current: string | undefined = "A";
  shown = new Map<string, { prompts: Map<string, string>; compactions: string }>([["A", { prompts: new Map(), compactions: "" }]]);
  private uuids = 0;
  sessionId = (): string | undefined => this.current;
  view = (id: string): ContextView | undefined => {
    const s = this.shown.get(id);
    return s && { compactions: s.compactions, promptText: (uuid) => s.prompts.get(uuid) };
  };
  /** The SDK took `prompt` for session `id`. `written`: its record reached the transcript. */
  send(prompt: string, { id = this.current, written = true, firstResult = true }: { id?: string; written?: boolean; firstResult?: boolean } = {}): SentPrompt {
    const uuid = `u${++this.uuids}`;
    if (written && id !== undefined) this.shown.get(id)?.prompts.set(uuid, prompt);
    return { uuid, sessionId: () => (firstResult ? id ?? null : null) };
  }
}

let store: Store;
let chat: Conversations;
let queue: PendingNotesQueue;
beforeEach(() => {
  store = new Store();
  chat = new Conversations();
  queue = new PendingNotesQueue(store, chat);
});

/** One turn on the key: what it was given in front of its prompt. */
function turn(ok: boolean, how: Parameters<Conversations["send"]>[1] = {}): string {
  const prefix = queue.drain(KEY);
  const sent = chat.send(`${prefix}prompt`, how);
  if (ok) queue.settle(KEY, prefix, sent);
  else queue.restoreInterrupted(KEY, prefix, sent);
  return prefix;
}
const isPointer = (prefix: string) => prefix.includes('<tomo-event type="pending-notes"') && !prefix.includes("BODY-");

describe("a note a failed turn carried", () => {
  it("is in the conversation once however many turns fail after it, and all are consumed by the first that works", () => {
    for (let n = 0; n < 12; n++) {
      queue.queueNote(KEY, note(n));
      for (let i = 0; i < 25; i++) turn(false);
    }
    const all = [...chat.shown.get("A")!.prompts.values()].join("\n");
    for (let n = 0; n < 12; n++) expect(count(all, `BODY-${n}.`)).toBe(1);
    // Unread until a turn works, and whole on disk.
    expect(queue.peekNotes(KEY)).toHaveLength(12);
    expect(store.getPendingNotes(KEY).every((n) => n.includes("BODY-"))).toBe(true);
    const last = turn(true);
    expect(isPointer(last)).toBe(true);
    for (let n = 0; n < 12; n++) expect(last).toContain(`subsession-message s${n}:notify:x`);
    expect(last.length).toBeLessThan(1500);
    expect(queue.peekNotes(KEY)).toEqual([]);
    expect(store.getPendingNotes(KEY)).toEqual([]);
    expect(turn(true)).toBe("");
  });

  it("comes with a new one in full, and an error note is pointed to likewise", () => {
    queue.queueNote(KEY, note(1));
    queue.queueError(KEY, "Error: first");
    turn(false);
    queue.queueNote(KEY, note(2));
    queue.queueError(KEY, "Error: second");
    const prefix = turn(false);
    expect([count(prefix, "BODY-1"), count(prefix, "BODY-2"), count(prefix, "first"), count(prefix, "second")]).toEqual([0, 1, 0, 1]);
    expect(prefix).toMatch(/s1:notify:x [^;"]+; 1 Tomo error \(the newest in the "errors" notes\)\. Read/);
    const third = turn(true);
    expect(isPointer(third)).toBe(true);
    expect(third).not.toContain("second");
    expect(third).toContain("2 Tomo errors (");
    expect(turn(true)).toBe("");
  });

  it("is named, each of 43: the turn that reads the pointer consumes them all", () => {
    for (let n = 0; n < 43; n++) queue.queueNote(KEY, note(n));
    turn(false);
    const last = turn(true);
    expect(isPointer(last)).toBe(true);
    for (let n = 0; n < 43; n++) expect(count(last, `subsession-message s${n}:notify:x `)).toBe(1);
    expect(queue.peekNotes(KEY)).toEqual([]);
  });

  it("is told from others like it: by its time, and without an envelope by how it begins", () => {
    queue.queueNote(KEY, formatTomoEvent("inbox", "BODY-1.", { name: "replay", ts: new Date(0) }));
    queue.queueNote(KEY, formatTomoEvent("inbox", "BODY-2.", { name: "replay", ts: new Date(86_400_000) }));
    queue.queueNote(KEY, `[System: the job\n"tidy" ended] ${"x".repeat(200)}`);
    turn(false);
    const names = [...turn(false).matchAll(/inbox replay [^;]+/g)].map(String);
    expect(new Set(names).size).toBe(2);
    expect(turn(true)).toContain('the note that begins "[System: the job "tidy" ended] xxx');
  });

  it("is still held from a turn that is not the owner's, which is not told of it", () => {
    queue.queueNote(KEY, markOwnerAudience(note(1)));
    turn(false);
    expect(queue.drain(KEY, { holdOwnerAudience: true })).toBe("");
    expect(isPointer(turn(true))).toBe(true);
  });

  it("two pointers in flight at once are told apart", () => {
    queue.queueNote(KEY, note(1));
    turn(false);
    const a = queue.drain(KEY);
    queue.queueNote(KEY, note(1));
    const b0 = queue.drain(KEY);
    queue.restoreInterrupted(KEY, b0, chat.send(b0));
    const b = queue.drain(KEY);
    expect(isPointer(a) && isPointer(b)).toBe(true);
    expect(a).not.toBe(b);
    queue.settle(KEY, b, chat.send(b));
    // Still in flight: the other batch.
    expect(store.getPendingNotes(KEY)).toHaveLength(1);
    queue.settle(KEY, a, chat.send(a));
    expect(store.getPendingNotes(KEY)).toEqual([]);
  });
});

describe("carried in full again, as an interrupted note, when the next turn may not be shown it", () => {
  const full = (prefix: string) => {
    expect(count(prefix, "BODY-1.")).toBe(1);
    expect(prefix).toContain(INTERRUPTED_NOTE_MARKER);
    expect(prefix).not.toContain('type="pending-notes"');
  };
  beforeEach(() => { queue.queueNote(KEY, note(1)); });

  it.each<[string, Parameters<Conversations["send"]>[1], () => void]>([
    ["its prompt never reached the transcript (the CLI was killed before it wrote it)", { written: false }, () => {}],
    ["the key resumes another session (/new and the turn after it, /rewind, a resume that found nothing)", {}, () => { chat.current = "B"; chat.shown.set("B", { prompts: new Map(chat.shown.get("A")!.prompts), compactions: "" }); }],
    ["the key has no session (/new)", {}, () => { chat.current = undefined; }],
    ["a compaction ran in between, though the prompt is still there", {}, () => { chat.shown.get("A")!.compactions = "sum"; }],
    ["the prompt left the active chain", {}, () => { chat.shown.get("A")!.prompts.clear(); }],
    ["the record no longer has the note's words", {}, () => { const p = chat.shown.get("A")!.prompts; for (const k of p.keys()) p.set(k, "[cut]"); }],
    ["the transcript cannot be read", {}, () => { chat.shown.delete("A"); }],
    ["Tomo restarted", {}, () => { queue = new PendingNotesQueue(store, chat); }],
  ])("%s", (_name, how, then) => {
    turn(false, how);
    then();
    full(turn(false));
  });

  it("the runtime names no prompt", () => {
    const prefix = queue.drain(KEY);
    queue.restoreInterrupted(KEY, prefix);
    full(turn(true));
  });

  it("the prompt was never handed over: as it was, with no mark", () => {
    const prefix = queue.drain(KEY);
    queue.restore(KEY, prefix);
    expect(turn(true)).toBe(`${note(1)}\n\n`);
  });

  it("a session killed before its first result is looked up as the one the key resumes", () => {
    turn(false, { firstResult: false });
    expect(isPointer(turn(true))).toBe(true);
  });
});

it("only an error comes back: the notes the turn did carry are off the disk", () => {
  queue.queueError(KEY, "Error: first");
  turn(false);
  queue.queueNote(KEY, note(1));
  const prefix = queue.drain(KEY);
  queue.settle(KEY, prefix, undefined);
  expect(store.getPendingNotes(KEY)).toEqual([]);
  expect(turn(true)).toContain("first");
});

describe("a turn that answered on a pointer", () => {
  beforeEach(() => {
    queue.queueNote(KEY, note(1));
    queue.queueError(KEY, "Error: first");
    turn(false);
    queue.queueNote(KEY, note(2));
  });

  it.each<[string, (prefix: string) => SentPrompt | undefined]>([
    ["another session than the one that shows it (its resume failed, and it ran on a new one)", (prefix) => { chat.shown.set("B", { prompts: new Map(), compactions: "" }); return chat.send(prefix, { id: "B" }); }],
    ["another runtime", () => undefined],
    ["the same session, compacted on the way", (prefix) => { chat.shown.get("A")!.compactions = "cut"; return chat.send(prefix); }],
  ])("on %s has not read it: it comes back in full, the notes carried in full do not", (_name, send) => {
    const prefix = queue.drain(KEY);
    queue.settle(KEY, prefix, send(prefix));
    expect(queue.peekNotes(KEY)).toHaveLength(1);
    expect(store.getPendingNotes(KEY)).toEqual(queue.peekNotes(KEY));
    const next = turn(true);
    expect([count(next, "BODY-1."), count(next, "BODY-2."), count(next, "first")]).toEqual([1, 0, 1]);
    expect(turn(true)).toBe("");
  });
});
