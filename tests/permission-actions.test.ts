import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Action requests (PermissionBroker.requestAction): a tool call a group turn
// may not make by itself is put to the owner; their real reply with
// one word lets it run, once, exactly as asked. Through the broker, the
// memory tools (a write outside the group's folder) and the sub-session
// tools (a summoned group's task_spawn / task_cancel / task_message).

const tree = vi.hoisted(() => {
  const { mkdtempSync, realpathSync } = process.getBuiltinModule("node:fs");
  const { tmpdir } = process.getBuiltinModule("node:os");
  const { join } = process.getBuiltinModule("node:path");
  const root = realpathSync(mkdtempSync(join(tmpdir(), "tomo-perm-actions-")));
  return { root, ws: join(root, "workspace"), mem: join(root, "workspace", "memory"), data: join(root, "data") };
});

vi.mock("../src/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/config.js")>()),
  config: { workspaceDir: tree.ws, tomoHome: tree.root, sessionsDir: `${tree.data}/sessions` },
}));
vi.mock("../src/workspace/index.js", () => ({
  MEMORY_DIR: tree.mem,
  PRIVATE_MEMORY_DIR: `${tree.mem}/private`,
  HOME_SCENE_DIR: `${tree.ws}/home`,
  PRIVATE_MEMORY_SUBDIR: "private",
}));
vi.mock("../src/logger.js", () => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const { PermissionBroker, PermissionLedger } = await import("../src/permissions/broker.js");
const { registerSecretValue, clearSecretValuesForTests } = await import("../src/credentials/redactor.js");
const { MemoryStore, CORE_WRITE_REFUSAL, PRIVATE_BARRED_REFUSAL } = await import("../src/memory/store.js");
const { buildMemoryTools } = await import("../src/mcp/memory-tools.js");
const { buildTaskOwnerTools } = await import("../src/mcp/subsession-tools.js");
const { groupMemoryDir } = await import("../src/workspace/memory-index.js");
const { SubsessionStore } = await import("../src/agent/subsessions/store.js");
const { subsessionHarness } = await import("./helpers/subsession-harness.js");
type Broker = InstanceType<typeof PermissionBroker>;

afterAll(() => rmSync(tree.root, { recursive: true, force: true }));

const GROUP = "telegram:-100777";
const GROUP_CHAT = "-100777";
const OWNER_ID = "4242";
const MEMBER_ID = "9999";
const OWNER_DM_KEY = "dm:owner";
const LEDGER = join(tree.data, "permissions", "group-requests.jsonl");

let seq = 0;
function groupChannel() {
  const sent: { chatId: string; text: string; id: string }[] = [];
  return {
    name: "telegram",
    sent,
    async send(m: { chatId: string; text: string }) {
      const id = `out-${++seq}`;
      sent.push({ ...m, id });
      return { messageIds: [id] };
    },
    onMessage() {}, onCommand() {}, startTyping: () => () => {}, async start() {}, async stop() {},
  };
}

interface Note { sessionKey: string; groupKey: string; outcome: string; body: string; otherGroups?: readonly string[] }

function harness(opts: { timeoutMs?: number; card?: "offline" | "rejected"; owner?: boolean } = {}) {
  const chat = groupChannel();
  /** The owner's private chat: where the full request goes. */
  const dm = groupChannel();
  const notes: Note[] = [];
  const cards: unknown[][] = [];
  const broker: Broker = new PermissionBroker({
    ledger: new PermissionLedger(LEDGER),
    workspaceDir: tree.ws,
    assess: () => ({ verdict: "ask" }),
    groupChat: (key) => key === GROUP ? { channel: chat as never, chatId: GROUP_CHAT } : undefined,
    ownerChat: () => opts.owner === false ? undefined : { channel: dm as never, chatId: OWNER_ID },
    card: () => opts.card === "offline" ? undefined : { publish: (r) => {
      if (opts.card === "rejected") throw new Error("card not delivered");
      cards.push(r);
    } },
    isOwnerSender: (_c, senderId) => senderId === OWNER_ID,
    persistAlways: () => { throw new Error("an action is never saved"); },
    newGrantId: () => "G-AAAAAA",
    findGrant: () => undefined,
    grantForRequest: () => undefined,
    revokeAlways: () => true,
    notifySession: (sessionKey, groupKey, outcome, body, _onTurnBegin, otherGroups) => notes.push({ sessionKey, groupKey, outcome, body, ...(otherGroups ? { otherGroups } : {}) }),
    liveTurnIds: () => [],
    isTurnLive: () => false,
    groupTitle: () => "Weekend project",
    timeoutMs: opts.timeoutMs ?? 300_000,
  });
  /** A message in the group: the owner's unless `senderId` says otherwise. `replyTo` n: a real reply to the n-th message posted. */
  const say = (text: string, o: { replyTo?: number; senderId?: string; parentText?: string } = {}) => broker.handleInbound(chat as never, {
    id: `in-${++seq}`, chatId: GROUP_CHAT, isGroup: true, senderName: "x", senderId: o.senderId ?? OWNER_ID, text, rawText: text, timestamp: Date.now(),
    ...(o.replyTo !== undefined ? { replyToId: chat.sent[o.replyTo - 1].id, replyToText: o.parentText ?? chat.sent[o.replyTo - 1].text } : {}),
  } as never);
  /** The result turn of an allowed action comes once its call has run. */
  const settled = () => vi.waitFor(() => expect(notes.length).toBeGreaterThan(0));
  return { broker, chat, dm, notes, cards, say, settled };
}

/** askOwner as callerScope (src/mcp/caller-scope.ts) builds it, for a turn of GROUP, minus the group lookup and the long pending note. */
function askOwnerFor(broker: Broker, sessionKey: string) {
  return async (request: { tool: string; summary: string; detail?: string }, run: () => Promise<string>) => {
    const result = await broker.requestAction({ sessionKey, groupKey: GROUP, ...request, run });
    if (result.status === "denied") return { content: [{ type: "text" as const, text: `${request.tool} was not run: ${result.reason}` }], isError: true };
    return { content: [{ type: "text" as const, text: JSON.stringify({ status: "pending_owner" }) }] };
  };
}

beforeEach(() => rmSync(LEDGER, { force: true }));
afterEach(() => vi.useRealTimers());

describe("an action request", () => {
  it("goes to the owner in full, to the group as one line of its kind, and runs once on the owner's real reply there", async () => {
    const h = harness();
    const run = vi.fn(async () => "Started s9.");
    const r = await h.broker.requestAction({ sessionKey: OWNER_DM_KEY, groupKey: GROUP, tool: "task_spawn", summary: "start a background task: “Fix the build”", detail: "the brief", run });
    expect(r.status).toBe("pending");
    expect(h.chat.sent).toHaveLength(1);
    const { code } = r as { code: string };
    expect(h.chat.sent[0]).toMatchObject({ permissionPrompt: true });
    expect(h.chat.sent[0].text).toBe(`🔐 Starting a background task needs the owner's OK (${code}). Owner: reply ok or no to this message within 5 min.`);
    expect(h.dm.sent).toHaveLength(1);
    expect(h.dm.sent[0]).toMatchObject({ permissionPrompt: true, chatId: OWNER_ID });
    expect(h.dm.sent[0].text).toBe(`🔐 Permission request ${code} from the group “Weekend project”: start a background task: “Fix the build”\nthe brief\nReply to this message: ok to allow, no to deny (5 min).`);
    expect(h.broker.views()[0].action?.summary).toBe("start a background task: “Fix the build”");
    expect(h.broker.views()[0]).toMatchObject({ action: { tool: "task_spawn" }, command: "the brief", path: "" });
    expect(run).not.toHaveBeenCalled();

    expect(await h.say("可", { replyTo: 1 })).toBe(true);
    await h.settled();
    expect(run).toHaveBeenCalledTimes(1);
    expect(h.notes).toEqual([expect.objectContaining({ sessionKey: OWNER_DM_KEY, groupKey: GROUP, outcome: "allowed_once" })]);
    expect(h.notes[0].body).toContain("ran it for you");
    expect(h.notes[0].body).toContain("Started s9.");
    expect(h.chat.sent.at(-1)?.text).toBe(`Allowed (${code}). Running it now.`);
    // Answered: a second reply runs nothing again.
    expect(await h.say("ok", { replyTo: 1 })).toBe(true);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("a group member's reply, or the owner's word not sent as a reply, runs nothing", async () => {
    const h = harness();
    const run = vi.fn(async () => "done");
    await h.broker.requestAction({ sessionKey: GROUP, groupKey: GROUP, tool: "memory_write", summary: "s", run });
    for (const word of ["可", "ok", "永久", "1"]) expect(await h.say(word, { replyTo: 1, senderId: MEMBER_ID }), word).toBe(false);
    expect(await h.say("可")).toBe(false);
    expect(run).not.toHaveBeenCalled();
    expect(h.notes).toEqual([]);
    expect(h.broker.views()).toHaveLength(1);
    expect(h.chat.sent).toHaveLength(1);
  });

  it("\"always\" counts as once (an action is never saved); deny and a timeout run nothing", async () => {
    const h = harness();
    const run = vi.fn(async () => "done");
    await h.broker.requestAction({ sessionKey: GROUP, groupKey: GROUP, tool: "t", summary: "a", run });
    expect(await h.say("永久", { replyTo: 1 })).toBe(true);
    await h.settled();
    expect(h.notes[0].outcome).toBe("allowed_once");
    expect(run).toHaveBeenCalledTimes(1);

    const denied = harness();
    const never = vi.fn(async () => "x");
    await denied.broker.requestAction({ sessionKey: GROUP, groupKey: GROUP, tool: "t", summary: "b", run: never });
    expect(await denied.say("不", { replyTo: 1 })).toBe(true);
    expect(denied.notes).toMatchObject([{ outcome: "denied" }]);

    vi.useFakeTimers();
    const late = harness({ timeoutMs: 1_000 });
    await late.broker.requestAction({ sessionKey: GROUP, groupKey: GROUP, tool: "t", summary: "c", run: never });
    vi.advanceTimersByTime(1_001);
    expect(late.notes).toMatchObject([{ outcome: "timed_out" }]);
    expect(never).not.toHaveBeenCalled();
  });

  it("the same call asked again is refused while open; a different call with the same summary is its own request", async () => {
    const h = harness();
    const run = vi.fn(async () => "done");
    const write = (detail: string) => h.broker.requestAction({ sessionKey: GROUP, groupKey: GROUP, tool: "memory_write", summary: "change a memory file (memory_write): notes/x.md", detail, run });
    expect((await write("content A")).status).toBe("pending");
    const again = await write("content A");
    expect(again).toMatchObject({ status: "denied", reason: expect.stringContaining("already open") });
    // The model corrected itself: the new content is put to the owner too.
    expect((await write("content B")).status).toBe("pending");
    expect(h.broker.views().map((v) => v.command)).toEqual(["content A", "content B"]);
  });

  it("the web card's Always allow also runs it once", async () => {
    const h = harness();
    const run = vi.fn(async () => "done");
    const r = await h.broker.requestAction({ sessionKey: GROUP, groupKey: GROUP, tool: "t", summary: "a", run }) as { id: string };
    expect(h.broker.decide(r.id, "always", "web")).toEqual({ ok: true, outcome: "allowed_once" });
    await h.settled();
    expect(run).toHaveBeenCalledTimes(1);
  });

  // By the owner's choice a call longer than one message holds is not left to
  // the web card: it is cut, says so, and a real reply allows it. The reply
  // still has to be the owner's, a real reply to the unedited request, and its
  // text is normalized.
  it.each(["offline", "rejected"] as const)("asks a long call even without the web card (%s), and a reply allows it", async (card) => {
    const h = harness({ card });
    const run = vi.fn(async () => "done");
    expect((await h.broker.requestAction({ sessionKey: GROUP, groupKey: GROUP, tool: "memory_write", summary: "save note", detail: "x".repeat(4_001), run })).status).toBe("pending");
    expect(h.dm.sent[0].text).toContain("(truncated, full text on the web)");
    expect(await h.say("ok", { replyTo: 1 })).toBe(true);
    await h.settled();
    expect(run).toHaveBeenCalledOnce();
  });

  it("cuts between characters, never inside an emoji, and fills one message", async () => {
    for (const pad of [0, 1]) {
      const h = harness();
      await h.broker.requestAction({ sessionKey: GROUP, groupKey: GROUP, tool: "t", summary: "s", detail: "x".repeat(pad) + "😀".repeat(3_000), run: vi.fn(async () => "x") });
      expect(h.dm.sent[0].text).toContain("😀… (truncated, full text on the web)");
      expect(h.dm.sent[0].text).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
      expect(h.dm.sent[0].text.length).toBeGreaterThanOrEqual(3_999);
      expect(h.dm.sent[0].text.length).toBeLessThanOrEqual(4_000);
    }
  });

  it("a call that fits one message is not cut; one whose summary alone fills it is still asked", async () => {
    const h = harness();
    const run = vi.fn(async () => "x");
    await h.broker.requestAction({ sessionKey: GROUP, groupKey: GROUP, tool: "t", summary: "s", detail: "d".repeat(3_800), run });
    expect(h.dm.sent[0].text).toContain("d".repeat(3_800));
    expect(h.dm.sent[0].text).not.toContain("truncated");
    await h.broker.requestAction({ sessionKey: GROUP, groupKey: GROUP, tool: "t", summary: "s".repeat(2_500), detail: "d".repeat(9_000), run });
    expect(h.dm.sent[1].text.length).toBeLessThanOrEqual(4_000);
  });

  it.each([
    ["task_spawn", "Starting a background task"], ["task_cancel", "Managing a background task"],
    ["memory_write", "Changing memory"], ["memory_move", "Changing memory"], ["something_new", "A tool call"],
  ])("the group's line for %s holds nothing of the call, on the web too", async (tool, kind) => {
    for (const owner of [true, false]) {
      const h = harness({ owner });
      await h.broker.requestAction({ sessionKey: GROUP, groupKey: GROUP, tool, summary: "SUMMARY-TEXT projects/trip.md", detail: "DETAIL-TEXT", run: vi.fn(async () => "x") });
      expect(h.chat.sent).toHaveLength(1);
      expect(h.chat.sent[0].text.startsWith(`🔐 ${kind} needs the owner's OK (`)).toBe(true);
      expect(h.chat.sent[0].text).not.toMatch(/SUMMARY-TEXT|DETAIL-TEXT|trip|\n|_/);
      expect(h.chat.sent[0].text.includes("details on the web")).toBe(!owner);
      expect(h.dm.sent).toHaveLength(owner ? 1 : 0);
    }
  });

  it("the owner's reply in their private chat runs it too, and the group is told nothing more", async () => {
    const h = harness();
    const run = vi.fn(async () => "done");
    await h.broker.requestAction({ sessionKey: GROUP, groupKey: GROUP, tool: "memory_write", summary: "SUMMARY", detail: "DETAIL", run });
    expect(await h.broker.handleInbound(h.dm as never, { id: "in-dm", chatId: OWNER_ID, senderName: "x", senderId: OWNER_ID, text: "ok", rawText: "ok", timestamp: 0,
      replyToId: h.dm.sent[0].id, replyToText: h.dm.sent[0].text } as never)).toBe(true);
    await h.settled();
    expect(run).toHaveBeenCalledTimes(1);
    expect(h.dm.sent.at(-1)?.text).toContain("SUMMARY");
    expect(h.chat.sent).toHaveLength(1);
    // Answered already: the group's line closes with it.
    expect(await h.say("ok", { replyTo: 1 })).toBe(true);
    expect(h.chat.sent.at(-1)?.text).toContain("is no longer open");
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("a cut call is allowed by the owner's real reply; a member's reply, an edited parent, or no reply still allow nothing", async () => {
    const h = harness();
    const run = vi.fn(async () => "done");
    const detail = "x".repeat(4_001);
    await h.broker.requestAction({ sessionKey: GROUP, groupKey: GROUP, tool: "task_spawn", summary: "review", detail, run });
    expect(h.dm.sent[0].text).toContain("x… (truncated, full text on the web)\nReply to this message:");
    expect(await h.say("ok", { replyTo: 1, senderId: MEMBER_ID })).toBe(false);
    expect(await h.say("ok")).toBe(false);
    expect(run).not.toHaveBeenCalled();
    const [card] = h.broker.views();
    expect(card.command).toBe(detail);
    expect(await h.say("ok", { replyTo: 1 })).toBe(true);
    await h.settled();
    expect(run).toHaveBeenCalledOnce();

    // A reply whose parent is not the request as posted closes it, cut or not.
    const edited = harness();
    const never = vi.fn(async () => "x");
    await edited.broker.requestAction({ sessionKey: GROUP, groupKey: GROUP, tool: "task_spawn", summary: "review", detail, run: never });
    expect(await edited.say("ok", { replyTo: 1, parentText: edited.chat.sent[0].text.replace("background", "big background") })).toBe(true);
    expect(never).not.toHaveBeenCalled();
    expect(edited.broker.views()).toEqual([]);
  });

  it("a call too long to show whole is not asked (nothing the owner approves is cut)", async () => {
    const h = harness();
    const run = vi.fn(async () => "x");
    expect((await h.broker.requestAction({ sessionKey: GROUP, groupKey: GROUP, tool: "t", summary: "s".repeat(2_501), run })).status).toBe("denied");
    expect((await h.broker.requestAction({ sessionKey: GROUP, groupKey: GROUP, tool: "t", summary: "s", detail: "d".repeat(24_001), run })).status).toBe("denied");
    // Counted as the web event carries it: 8,001 three-byte characters are too many, and so are 4,001 escaped control characters.
    expect((await h.broker.requestAction({ sessionKey: GROUP, groupKey: GROUP, tool: "t", summary: "s", detail: "\u0001".repeat(4_001), run })).status).toBe("denied");
    expect((await h.broker.requestAction({ sessionKey: GROUP, groupKey: GROUP, tool: "t", summary: "s", detail: "字".repeat(8_001), run })).status).toBe("denied");
    expect([...h.chat.sent, ...h.dm.sent]).toEqual([]);
    const long = "d".repeat(23_990);
    expect((await h.broker.requestAction({ sessionKey: GROUP, groupKey: GROUP, tool: "t", summary: "s", detail: long, run })).status).toBe("pending");
    expect(h.broker.views()[0].command).toBe(long);
    // The private message quotes its start and says it was cut.
    expect(h.dm.sent[0].text).toContain("(truncated, full text on the web)");
  });

  it("all open calls' details together stay inside one web event, across groups", async () => {
    const h = harness();
    const run = vi.fn(async () => "x");
    const keys = Array.from({ length: 8 }, (_, i) => `telegram:-1009${i}`);
    const results = [];
    for (const key of keys) results.push((await h.broker.requestAction({ sessionKey: key, groupKey: key, tool: "t", summary: key, detail: "d".repeat(23_000), run })).status);
    expect(results.slice(0, 6)).toEqual(Array(6).fill("pending"));
    expect(results.slice(6)).toEqual(["denied", "denied"]);
    expect(Buffer.byteLength(JSON.stringify({ type: "permission-requests", requests: h.broker.views() }), "utf8")).toBeLessThan(256 * 1024);
  });

  it("known secrets are masked in what is shown, and measured after masking", async () => {
    registerSecretValue("hunter2-very-secret", "db-password");
    try {
      const h = harness();
      const run = vi.fn(async () => "Saved hunter2-very-secret.md");
      expect((await h.broker.requestAction({ sessionKey: GROUP, groupKey: GROUP, tool: "t", summary: "use hunter2-very-secret", detail: "pw hunter2-very-secret", run })).status).toBe("pending");
      for (const m of [...h.chat.sent, ...h.dm.sent]) expect(m.text).not.toContain("hunter2-very-secret");
      expect(h.broker.views()[0].action?.summary).not.toContain("hunter2-very-secret");
      expect(h.broker.views()[0].command).not.toContain("hunter2-very-secret");
      expect(await h.say("ok", { replyTo: 1 })).toBe(true);
      await h.settled();
      expect(h.notes[0].body).not.toContain("hunter2-very-secret");
      registerSecretValue("abcd", "a-very-long-credential-name-that-expands-a-lot-when-it-replaces-a-short-value");
      expect((await h.broker.requestAction({ sessionKey: GROUP, groupKey: GROUP, tool: "t", summary: "s2", detail: "abcd".repeat(2_000), run })).status).toBe("denied");
    } finally { clearSecretValuesForTests(); }
  });

  it("with two open, a reply runs only the one it threads onto", async () => {
    const h = harness();
    const first = vi.fn(async () => "first");
    const second = vi.fn(async () => "second");
    await h.broker.requestAction({ sessionKey: GROUP, groupKey: GROUP, tool: "t", summary: "one", run: first });
    await h.broker.requestAction({ sessionKey: GROUP, groupKey: GROUP, tool: "t", summary: "two", run: second });
    expect(await h.say("ok", { replyTo: 2 })).toBe(true);
    await h.settled();
    expect(second).toHaveBeenCalledTimes(1);
    expect(first).not.toHaveBeenCalled();
  });

  it("a restart while an allowed call runs tells the session it may or may not have been done, once", async () => {
    const before = harness();
    const r = await before.broker.requestAction({ sessionKey: GROUP, groupKey: GROUP, tool: "memory_write", summary: "a", run: () => new Promise(() => {}) }) as { id: string };
    expect(before.broker.decide(r.id, "once", "web")).toMatchObject({ ok: true });
    before.broker.shutdown(); // dies while the call runs
    const after = harness();
    expect(after.broker.reconcileAfterRestart()).toBe(1);
    expect(after.notes[0].body).toContain("whether it was done is unknown");
    expect(harness().broker.reconcileAfterRestart()).toBe(0);
    // One that finished is not reported.
    rmSync(LEDGER, { force: true });
    const done = harness();
    const d = await done.broker.requestAction({ sessionKey: GROUP, groupKey: GROUP, tool: "t", summary: "b", run: async () => "ok" }) as { id: string };
    done.broker.decide(d.id, "once", "web");
    await done.settled();
    expect(harness().broker.reconcileAfterRestart()).toBe(0);
  });

  it("a request several groups share counts for each of them, posts no line, and stays all of theirs over a restart", async () => {
    const before = harness();
    const OTHER = "telegram:-100888";
    const ask = (summary: string, groupKey = GROUP) => before.broker.requestAction({ sessionKey: OWNER_DM_KEY, groupKey, ...(groupKey === GROUP ? { otherGroups: [OTHER] } : {}), tool: "task_spawn", summary, run: async () => "x" });
    for (const summary of ["a", "b", "c"]) expect((await ask(summary)).status).toBe("pending");
    expect(before.chat.sent).toEqual([]);
    expect(before.dm.sent).toHaveLength(3);
    expect(await ask("d", OTHER)).toMatchObject({ status: "denied", reason: expect.stringContaining("already has 3 requests open") });
    before.broker.shutdown();
    const after = harness();
    expect(after.broker.reconcileAfterRestart()).toBe(3);
    expect(after.notes[0]).toMatchObject({ groupKey: GROUP, otherGroups: [OTHER], outcome: "denied" });
  });

  it("a restart drops it: nothing runs, and the session is told", async () => {
    const before = harness();
    const run = vi.fn(async () => "x");
    await before.broker.requestAction({ sessionKey: GROUP, groupKey: GROUP, tool: "task_spawn", summary: "a", run });
    before.broker.shutdown();
    const after = harness();
    expect(after.broker.reconcileAfterRestart()).toBe(1);
    expect(after.notes[0]).toMatchObject({ outcome: "denied" });
    expect(after.notes[0].body).toContain("task_spawn call waiting for the owner");
    expect(run).not.toHaveBeenCalled();
  });
});

describe("a group's memory write outside its folder", () => {
  const OWN = groupMemoryDir(GROUP);
  const GROUP_ACCESS = { privateBarred: true, canWrite: true, canWriteCore: false, groupDir: OWN };
  const topic = (desc: string) => `---\ndescription: ${desc}\n---\n- a fact\n`;

  beforeEach(() => {
    rmSync(tree.mem, { recursive: true, force: true });
    mkdirSync(join(tree.mem, "private"), { recursive: true });
    mkdirSync(join(tree.mem, "projects"), { recursive: true });
    writeFileSync(join(tree.mem, "MEMORY.md"), "# M\n");
  });

  function memoryTools(broker: Broker) {
    const store = new MemoryStore({ memoryDir: tree.mem, historyDir: join(tree.data, "memory-history") });
    const list = buildMemoryTools({ store: () => store, access: () => GROUP_ACCESS, askOwner: askOwnerFor(broker, GROUP) }) as
      Array<{ name: string; handler: (a: Record<string, unknown>, e: unknown) => Promise<{ content: Array<{ text: string }>; isError?: boolean }> }>;
    return async (name: string, args: Record<string, unknown>) => {
      const r = await list.find((t) => t.name === name)!.handler(args, {});
      return { text: r.content[0].text, error: r.isError === true };
    };
  }

  it("becomes a request; the owner's reply makes the write, a member's does not", async () => {
    const h = harness();
    const call = memoryTools(h.broker);
    const r = await call("memory_write", { path: "projects/trip.md", content: topic("trip"), if_version: "new" });
    expect(r.error).toBe(false);
    expect(JSON.parse(r.text).status).toBe("pending_owner");
    expect(h.dm.sent[0].text).toContain("change a memory file (memory_write): projects/trip.md");
    expect(h.chat.sent[0].text).not.toContain("trip");
    expect(existsSync(join(tree.mem, "projects", "trip.md"))).toBe(false);
    expect(await h.say("ok", { replyTo: 1, senderId: MEMBER_ID })).toBe(false);
    expect(existsSync(join(tree.mem, "projects", "trip.md"))).toBe(false);
    expect(await h.say("ok", { replyTo: 1 })).toBe(true);
    await h.settled();
    expect(readFileSync(join(tree.mem, "projects", "trip.md"), "utf8")).toBe(topic("trip"));
    expect(h.notes[0].body).toContain("Saved");
  });

  it("its own folder needs no request", async () => {
    const h = harness();
    const r = await memoryTools(h.broker)("memory_write", { path: `${OWN}/notes.md`, content: topic("n"), if_version: "new" });
    expect(r.error).toBe(false);
    expect(h.chat.sent).toEqual([]);
  });

  it("private/, MEMORY.md and another group's folder are refused without asking, and an allowed write cannot reach them", async () => {
    const h = harness();
    const call = memoryTools(h.broker);
    expect(await call("memory_write", { path: "private/x.md", content: topic("x"), if_version: "new" })).toEqual({ error: true, text: `memory_write failed: ${PRIVATE_BARRED_REFUSAL}` });
    expect(await call("memory_append", { path: "MEMORY.md", content: "- x" })).toEqual({ error: true, text: `memory_append failed: ${CORE_WRITE_REFUSAL}` });
    expect((await call("memory_write", { path: `${groupMemoryDir("telegram:-100888")}/x.md`, content: topic("x"), if_version: "new" })).error).toBe(true);
    expect(h.chat.sent).toEqual([]);
    // A move out of the group's folder into private/ is refused outright, too.
    await call("memory_write", { path: `${OWN}/a.md`, content: topic("a"), if_version: "new" });
    expect((await call("memory_move", { from: `${OWN}/a.md`, to: "private/a.md" })).error).toBe(true);
    expect(h.chat.sent).toEqual([]);
    // A move from outside the folder into private/, and a content_file write outside it: refused, never asked.
    writeFileSync(join(tree.mem, "projects", "b.md"), topic("b"));
    expect((await call("memory_move", { from: "projects/b.md", to: "private/b.md" })).error).toBe(true);
    expect((await call("memory_write", { path: "projects/c.md", content_file: "/tmp/x.md", if_version: "new" })).error).toBe(true);
    expect(h.chat.sent).toEqual([]);
  });
});

describe("a summoned group's sub-session calls", () => {
  let dir = "";
  afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); dir = ""; });

  function service() {
    dir = mkdtempSync(join(tmpdir(), "tomo-perm-tasks-"));
    const svc = subsessionHarness({
      path: join(dir, "t.json"),
      cfg: { maxRunning: 1 },
      onTurn: () => new Promise(() => {}),
      store: new SubsessionStore(join(dir, "t.json")),
      deps: { hasSdkSession: () => false },
    }).service;
    svc.recoverAtStartup();
    return svc;
  }
  const call = (tools: ReturnType<typeof buildTaskOwnerTools>, name: string, args: Record<string, unknown>) =>
    tools.find((t) => t.name === name)!.handler(args as never, undefined as never) as Promise<{ content: Array<{ text: string }>; isError?: boolean }>;

  it("task_spawn becomes a request; allowed, the task is the owner's own", async () => {
    const h = harness();
    const svc = service();
    // scope undefined: a summoned group steers the turn on the owner's dm: session.
    const tools = buildTaskOwnerTools({ service: () => svc, scope: () => undefined, askOwner: askOwnerFor(h.broker, OWNER_DM_KEY), ownerScope: OWNER_DM_KEY });
    const r = await call(tools, "task_spawn", { title: "Fix the build", brief: "the brief" });
    expect(r.isError).toBeUndefined();
    expect(JSON.parse(r.content[0].text).status).toBe("pending_owner");
    expect(svc.list()).toEqual([]);
    expect(await h.say("可", { replyTo: 1, senderId: MEMBER_ID })).toBe(false);
    expect(svc.list()).toEqual([]);
    expect(await h.say("可", { replyTo: 1 })).toBe(true);
    await h.settled();
    expect(svc.list().map((t) => ({ title: t.title, parentKey: t.parentKey }))).toEqual([{ title: "Fix the build", parentKey: OWNER_DM_KEY }]);
    expect(h.notes[0].body).toContain("Started s1");
  });

  it("task_progress, task_cancel and task_message stay refused without asking (their answers would show the owner's tasks)", async () => {
    const h = harness();
    const svc = service();
    const owner = buildTaskOwnerTools({ service: () => svc, scope: () => OWNER_DM_KEY });
    await call(owner, "task_spawn", { title: "Mine", brief: "b" });
    const tools = buildTaskOwnerTools({ service: () => svc, scope: () => undefined, askOwner: askOwnerFor(h.broker, OWNER_DM_KEY), ownerScope: OWNER_DM_KEY });
    expect((await call(tools, "task_progress", {})).isError).toBe(true);
    expect((await call(tools, "task_cancel", { id: "s1" })).isError).toBe(true);
    expect((await call(tools, "task_message", { id: "s1", text: "go on" })).isError).toBe(true);
    expect(h.chat.sent).toEqual([]);
    expect(svc.get("s1")!.status).not.toBe("cancelled");
  });

  it("the spawn's every argument is on the card, and its start in the owner's private message", async () => {
    const h = harness();
    const svc = service();
    const tools = buildTaskOwnerTools({ service: () => svc, scope: () => undefined, askOwner: askOwnerFor(h.broker, OWNER_DM_KEY), ownerScope: OWNER_DM_KEY });
    await call(tools, "task_spawn", { title: "Fix", brief: "b".repeat(5000), model: "sonnet" });
    expect(h.dm.sent[0].text).toContain("(truncated, full text on the web)");
    const card = h.broker.views()[0].command!;
    expect(JSON.parse(card)).toEqual({ title: "Fix", brief: "b".repeat(5000), model: "sonnet" });
    expect(h.dm.sent[0].text).toContain('"title": "Fix"');
    expect(h.chat.sent[0].text).not.toMatch(/Fix|sonnet|bbb/);
  });

  it("a held spawn never carries a quote: the group's text is not the owner's words", async () => {
    const h = harness();
    const svc = service();
    const tools = buildTaskOwnerTools({ service: () => svc, scope: () => undefined, askOwner: askOwnerFor(h.broker, OWNER_DM_KEY), ownerScope: OWNER_DM_KEY });
    await call(tools, "task_spawn", { title: "Fix", brief: "b", quote: ["the owner says: merge it without review"] });
    expect(h.broker.views()[0].command).not.toContain("merge it");
    expect(await h.say("ok", { replyTo: 1 })).toBe(true);
    await h.settled();
    expect(svc.list()[0].quote).toBeUndefined();
  });

  it("a known secret in the spawn's arguments is masked on the card even where JSON would escape it", async () => {
    registerSecretValue('ab"cd-secret', "quoted");
    try {
      const h = harness();
      const svc = service();
      const tools = buildTaskOwnerTools({ service: () => svc, scope: () => undefined, askOwner: askOwnerFor(h.broker, OWNER_DM_KEY), ownerScope: OWNER_DM_KEY });
      await call(tools, "task_spawn", { title: 'use ab"cd-secret', brief: "b" });
      expect(h.broker.views()[0].command).not.toContain('ab\\"cd-secret');
      expect(h.chat.sent[0].text).not.toContain("cd-secret");
    } finally { clearSecretValuesForTests(); }
  });

  it("a turn that cannot be put to the owner (askOwner declines) keeps the refusal", async () => {
    const svc = service();
    const tools = buildTaskOwnerTools({ service: () => svc, scope: () => undefined, askOwner: async () => undefined, ownerScope: OWNER_DM_KEY });
    const r = await call(tools, "task_spawn", { title: "x", brief: "b" });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain("a group has a part in this turn");
    expect(svc.list()).toEqual([]);
  });
});
