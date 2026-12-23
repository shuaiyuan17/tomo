import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

// request_permission (src/permissions/broker.ts) end to end: the tool's input,
// the owner's three answers, the in-group reply rules, the config writer, and the
// grant reaching the guard's next call, executed under a REAL sandbox-exec.
//
//   <root>/tomo-home/config.json                 — the config the writer edits
//   <root>/tomo-home/workspace/                  — the workspace inside it
//   <root>/external/project/file.txt             — outside every default allow
//
// Like tests/group-sandbox.test.ts, the fixture is not under the temp dirs
// every group turn is granted, so "outside" really is outside.

const fx = await vi.hoisted(async () => {
  const fs = await import("node:fs");
  const path = await import("node:path");
  const base = path.join(process.cwd(), "node_modules", ".cache");
  fs.mkdirSync(base, { recursive: true });
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(base, "tomo-perm-req-")));
  const tomoHome = path.join(root, "tomo-home");
  return { root, tomoHome, ws: path.join(tomoHome, "workspace"), external: path.join(root, "external", "project") };
});

const live = vi.hoisted(() => ({
  config: {
    workspaceDir: "", tomoHome: "", sessionsDir: "",
    groupSandbox: { groups: {} as Record<string, { extraRead: string[]; extraWrite: string[]; unsandboxed: boolean }> },
    groupShellAllowlist: [] as string[],
  },
}));
live.config.workspaceDir = fx.ws;
live.config.tomoHome = fx.tomoHome;
live.config.sessionsDir = join(fx.tomoHome, "data", "sessions");

// `existsSync` answers from `sandboxPresence` first, so the tests that only read
// the profile TEXT (never run it) can pretend sandbox-exec is installed and run
// on Linux too (tests/helpers/sandbox-exec.ts). Otherwise the real module.
vi.mock("node:fs", async (importOriginal) =>
  (await import("./helpers/sandbox-exec.js")).fsWithSandboxPresence(await importOriginal()));
vi.mock("../src/config.js", () => ({ config: live.config }));
vi.mock("../src/workspace/index.js", () => ({
  MEMORY_DIR: join(fx.ws, "memory"),
  PRIVATE_MEMORY_DIR: join(fx.ws, "memory", "private"),
  HOME_SCENE_DIR: join(fx.ws, "home"),
  PRIVATE_MEMORY_SUBDIR: "private",
}));
vi.mock("../src/logger.js", () => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const { log } = await import("../src/logger.js");
const { registerSecretValue, clearSecretValuesForTests } = await import("../src/credentials/redactor.js");
const { PermissionBroker, PermissionLedger, permissionGroupText, permissionOwnerText, parseApprovalWord } = await import("../src/permissions/broker.js");
const { persistGroupGrant, revokeGroupGrant, newGrantId, findGrant, grantForRequest } = await import("../src/permissions/config-grants.js");
const { buildPermissionTools, permissionToolSchema, PERMISSION_NOT_SANDBOXED } = await import("../src/mcp/permission-tools.js");
const { assessGroupPermission, privateMemoryGuardHooks } = await import("../src/agent/private-memory-guard.js");
const { resolveGroupPolicy } = await import("../src/permissions/group-policy.js");
const { TurnAudienceRegistry } = await import("../src/agent/audience.js");
const { SANDBOX_EXEC_PATH, SANDBOX_SHELL_PATH, shellSingleQuote } = await import("../src/agent/bash-sandbox.js");
type Broker = InstanceType<typeof PermissionBroker>;
const { sandboxPresence, sandboxRunsHere } = await import("./helpers/sandbox-exec.js");
/** Only tests that EXECUTE the wrapped command gate on this. A test that reads
 *  the profile TEXT calls `pretendSandbox()` instead: without sandbox-exec the
 *  guard withholds the shell and there is no text to read. */
const sandboxRuns = sandboxRunsHere(SANDBOX_EXEC_PATH, SANDBOX_SHELL_PATH);
const pretendSandbox = () => sandboxPresence.pretend(SANDBOX_EXEC_PATH, SANDBOX_SHELL_PATH);
type Outcome = "allowed_once" | "allowed_always" | "denied" | "timed_out";

const GROUP = "telegram:-100777";
const OTHER_GROUP = "telegram:-100888";
const OWNER_ID = "4242";
const OWNER_CHAT = "4242";
const GROUP_CHAT = "-100777";
const MEMBER_ID = "9999";
const CONFIG = join(fx.tomoHome, "config.json");
const BACKUP = join(fx.tomoHome, "config.json.bak");
const LEDGER = join(fx.tomoHome, "data", "permissions", "group-requests.jsonl");
const EXTERNAL = join(fx.external, "file.txt");
const PRIVATE = join(fx.ws, "memory", "private", "note.txt");

mkdirSync(fx.external, { recursive: true });
writeFileSync(EXTERNAL, "EXTERNAL-CONTENT\n");
mkdirSync(join(fx.ws, "memory", "private"), { recursive: true });
writeFileSync(PRIVATE, "PRIVATE\n");
mkdirSync(join(fx.ws, "home"), { recursive: true });
afterAll(() => rmSync(fx.root, { recursive: true, force: true }));

let outgoingSeq = 0;
/** A chat channel double: records what it sent (with provider ids, unless `ids: false`), remembers it as recent messages. */
function chatChannel(name = "telegram", opts: { ids?: boolean } = {}) {
  const sent: { chatId: string; text: string; id: string }[] = [];
  return {
    name,
    sent,
    async send(m: { chatId: string; text: string }) {
      const id = `${m.chatId}/out-${++outgoingSeq}`; // unique across harnesses, like a provider's ids
      sent.push({ ...m, id });
      return opts.ids === false ? undefined : { messageIds: [id] };
    },
    recentMessages: (chatId: string) => sent.filter((m) => m.chatId === chatId).map((m) => ({ id: m.id, text: m.text, timestamp: 0, fromMe: true })),
    onMessage() {}, onCommand() {}, startTyping: () => () => {}, async start() {}, async stop() {},
  };
}

interface Harness {
  broker: Broker;
  /** The channel the group and the owner's DM are both on: the full request and `revoke` are in the DM, the one line in the group. */
  dm: ReturnType<typeof chatChannel>;
  turns: InstanceType<typeof TurnAudienceRegistry>;
  notes: { sessionKey: string; outcome: Outcome; body: string; onTurnBegin?: (turnId: number) => void }[];
  /** Begins the turn that carries the latest answer, as BackgroundTurns.processCronMessage does (and reports its id). */
  answerTurn(): number;
  cards: unknown[][];
  now: { t: number };
}

function harness(opts: { timeoutMs?: number; chat?: boolean; owner?: boolean; ownerOn?: { channel: ReturnType<typeof chatChannel>; chatId: string }; ids?: boolean; card?: boolean } = {}): Harness {
  const dm = chatChannel("telegram", { ids: opts.ids });
  const turns = new TurnAudienceRegistry();
  const notes: Harness["notes"] = [];
  const cards: unknown[][] = [];
  const now = { t: 1_000_000 };
  const target = { configPath: CONFIG, backupPath: BACKUP, live: live.config };
  const broker: Broker = new PermissionBroker({
    ledger: new PermissionLedger(LEDGER),
    workspaceDir: fx.ws,
    assess: (groupKey, sessionKey, path, access) => assessGroupPermission(accessOn(broker, sessionKey, groupKey), path, access, groupKey),
    groupChat: (groupKey) => opts.chat === false ? undefined : { channel: dm as never, chatId: groupKey.slice("telegram:".length) },
    ownerChat: () => opts.owner === false ? undefined : (opts.ownerOn ?? { channel: dm, chatId: OWNER_CHAT }) as never,
    card: () => opts.card === false ? undefined : { publish: (requests) => cards.push(requests) },
    isOwnerSender: (_channel, senderId) => senderId === OWNER_ID,
    persistAlways: (groupKey, access, path, grant) => persistGroupGrant(groupKey, access, path, target, grant),
    newGrantId: () => newGrantId(live.config),
    findGrant: (grantId) => {
      const found = findGrant(live.config, grantId);
      return found ? { groupKey: found.groupKey, path: found.grant.path } : undefined;
    },
    grantForRequest: (requestId) => grantForRequest(live.config, requestId)?.grantId,
    revokeAlways: (groupKey, path) => revokeGroupGrant(groupKey, path, target),
    notifySession: (sessionKey, _groupKey, outcome, body, onTurnBegin) => notes.push({ sessionKey, outcome, body, onTurnBegin }),
    liveTurnIds: (key) => turns.liveTurnIds(key),
    isTurnLive: (id) => turns.isLive(id),
    groupTitle: (key) => key === GROUP ? "Weekend project" : undefined,
    now: () => now.t,
    timeoutMs: opts.timeoutMs ?? 300_000,
  });
  const answerTurn = () => {
    const note = notes.at(-1)!;
    const id = turns.begin(note.sessionKey, [GROUP]);
    note.onTurnBegin?.(id);
    return id;
  };
  return { broker, dm, turns, notes, cards, now, answerTurn };
}

/** What the guard applies on `sessionKey`: config (legacy folded in) plus live Allow-once grants when `once` — SessionAccess.barredGroupAccess. */
function accessOn(broker: Broker, sessionKey: string, groupKey: string, opts: { once: boolean } = { once: true }) {
  const access = resolveGroupPolicy(groupKey, live.config).barred;
  return opts.once ? broker.withOnceGrants(access, groupKey, sessionKey) : access;
}

const unsandboxed = resolveGroupPolicy(GROUP, { groupShellAllowlist: [GROUP] }).barred;

/** The `once` flag the guard asked the config with, per call (platform-neutral: no profile needed). */
const onceAsked: { tool: string; once: boolean }[] = [];

/** The guard as a group session's live session installs it. */
function guard(broker: Broker, sessionKey = GROUP) {
  let tool = "";
  const hooks = privateMemoryGuardHooks(sessionKey, () => "group-session", () => [], (groupKey, opts) => { onceAsked.push({ tool, once: opts.once }); return accessOn(broker, sessionKey, groupKey, opts); }, () => sessionKey,
    (text) => broker.noteCall(sessionKey, text));
  const hook = hooks.PreToolUse[0].hooks[0] as (input: { tool_name: string; tool_input: unknown; agent_id?: string }) => Promise<{
    hookSpecificOutput?: { permissionDecision?: string; updatedInput?: { command?: string } };
  }>;
  return (input: { tool_name: string; tool_input: unknown; agent_id?: string }) => { tool = input.tool_name; return hook(input); };
}

async function readAllowed(broker: Broker, path = EXTERNAL): Promise<boolean> {
  const r = await guard(broker)({ tool_name: "Read", tool_input: { file_path: path } });
  return r.hookSpecificOutput?.permissionDecision !== "deny";
}

function ownerDm(text: string, extra: Record<string, unknown> = {}) {
  return { id: `in-${Math.random()}`, chatId: OWNER_CHAT, senderName: "Owner", senderId: OWNER_ID, text, rawText: text, timestamp: Date.now(), ...extra };
}

/** A message in the group: by the owner unless `senderId` says otherwise; a real reply when `replyToId` is set. */
function inGroup(text: string, extra: Record<string, unknown> = {}) {
  return { ...ownerDm(text), chatId: GROUP_CHAT, isGroup: true, ...extra };
}

/** What was posted in the group, and what the owner got privately. */
const groupSent = (h: Harness) => h.dm.sent.filter((m) => m.chatId === GROUP_CHAT);
const ownerSent = (h: Harness) => h.dm.sent.filter((m) => m.chatId === OWNER_CHAT);

/** The provider id of the message posted in the group for the n-th request (1-based). */
function posted(h: Harness, n = 1): string {
  return groupSent(h)[n - 1].id;
}

/** The owner's real reply (the app's Reply) to request `n`'s message. */
function reply(h: Harness, text: string, n = 1, extra: Record<string, unknown> = {}) {
  return h.broker.handleInbound(h.dm as never, inGroup(text, { replyToId: posted(h, n), replyToText: h.dm.sent.find((m) => m.id === posted(h, n))!.text, text: `[replying to: "…"] ${text}`, ...extra }) as never);
}

/** The owner's real reply, in their private chat, to the full request `n`. */
function replyDm(h: Harness, text: string, n = 1, extra: Record<string, unknown> = {}) {
  const full = ownerSent(h).filter((m) => m.text.includes("🔐"))[n - 1];
  return h.broker.handleInbound(h.dm as never, ownerDm(text, { replyToId: full.id, replyToText: full.text, ...extra }) as never);
}

async function ask(h: Harness, path = fx.external, access: "read" | "write" = "read") {
  const result = await h.broker.request({ sessionKey: GROUP, groupKey: GROUP, path, access, reason: "read the project's README for the build steps" });
  expect(result.status).toBe("pending");
  return result as Extract<typeof result, { status: "pending" }>;
}

function resetConfig() {
  live.config.groupSandbox.groups = {};
  live.config.groupShellAllowlist = [];
  writeFileSync(CONFIG, `${JSON.stringify({ model: "x", groupSandbox: { groups: {} } }, null, 2)}\n`);
  rmSync(BACKUP, { force: true });
}

beforeEach(() => {
  resetConfig();
  sandboxPresence.reset();
});
afterEach(() => vi.useRealTimers());

describe("the tool's input", () => {
  const schema = z.object(permissionToolSchema);

  it("accepts a path, read or write, and a one-line reason", () => {
    expect(schema.safeParse({ path: "/srv/project", access: "read", reason: "build" }).success).toBe(true);
    expect(schema.safeParse({ path: "~/src/app", access: "write", reason: "fix the test" }).success).toBe(true);
  });

  it.each([
    ["an empty path", { path: "  ", access: "read", reason: "x" }],
    ["a NUL in the path", { path: "/srv/a\0b", access: "read", reason: "x" }],
    ["an unknown access", { path: "/srv/project", access: "execute", reason: "x" }],
    ["no reason", { path: "/srv/project", access: "read", reason: "" }],
    ["an overlong reason", { path: "/srv/project", access: "read", reason: "x".repeat(301) }],
    ["an overlong path", { path: `/${"a".repeat(1100)}`, access: "read", reason: "x" }],
  ])("rejects %s", (_what, input) => {
    expect(schema.safeParse(input).success).toBe(false);
  });

  it("refuses on a turn that is not sandboxed, and on one no single group owns", async () => {
    const h = harness();
    const [owner] = buildPermissionTools({ broker: h.broker, sessionKey: "dm:owner", scope: () => ({ refusal: PERMISSION_NOT_SANDBOXED }) });
    const r = await (owner as unknown as { handler: (a: unknown) => Promise<{ isError?: boolean; content: { text: string }[] }> })
      .handler({ path: fx.external, access: "read", reason: "x" });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain("not sandboxed");
    expect(h.broker.views()).toEqual([]);
  });

  it("refuses a path that cannot be resolved, or that is never granted, without asking", async () => {
    const h = harness();
    expect((await h.broker.request({ sessionKey: GROUP, groupKey: GROUP, path: "/srv/../etc", access: "read", reason: "x" })).status).toBe("denied");
    for (const path of [PRIVATE, CONFIG, join(fx.ws, "secrets"), "/", "~"]) {
      const r = await h.broker.request({ sessionKey: GROUP, groupKey: GROUP, path, access: "read", reason: "x" });
      expect(r.status, path).toBe("denied");
    }
    const scene = await h.broker.request({ sessionKey: GROUP, groupKey: GROUP, path: join(fx.ws, "home"), access: "write", reason: "x" });
    expect(scene.status).toBe("denied");
    expect(h.dm.sent).toEqual([]);
  });

  it("answers already_allowed for what the group can already reach", async () => {
    const h = harness();
    expect(await h.broker.request({ sessionKey: GROUP, groupKey: GROUP, path: join(fx.ws, "notes"), access: "write", reason: "x" }))
      .toMatchObject({ status: "already_allowed" });
  });

  it("never grants another group's memory folder, which the guard refuses, and still reads the group's own", async () => {
    const h = harness();
    const other = join(fx.ws, "memory", "groups", "telegram_-100888");
    mkdirSync(other, { recursive: true });
    writeFileSync(join(other, "notes.md"), "OTHER GROUP\n");
    try {
      // The guard refuses the read itself...
      expect(await readAllowed(h.broker, join(other, "notes.md"))).toBe(false);
      // ...so request_permission must not say it is already allowed.
      for (const path of [other, join(other, "notes.md"), join(fx.ws, "memory", "groups", "telegram_-100999", "x.md")]) {
        const r = await h.broker.request({ sessionKey: GROUP, groupKey: GROUP, path, access: "read", reason: "x" });
        expect(r.status, path).toBe("denied");
      }
      expect(h.dm.sent).toEqual([]);
      // The group's own folder is within its reach.
      const ownDir = join(fx.ws, "memory", "groups", "telegram_-100777");
      // Before the group saved anything, too.
      expect(await h.broker.request({ sessionKey: GROUP, groupKey: GROUP, path: ownDir, access: "read", reason: "x" }))
        .toMatchObject({ status: "already_allowed" });
      mkdirSync(ownDir, { recursive: true });
      for (const path of [join(ownDir, "notes.md"), ownDir]) {
        expect(await h.broker.request({ sessionKey: GROUP, groupKey: GROUP, path, access: "read", reason: "x" }), path)
          .toMatchObject({ status: "already_allowed" });
      }
      // Not when it is a link to another group's.
      rmSync(ownDir, { recursive: true, force: true });
      symlinkSync(other, ownDir);
      expect(await h.broker.request({ sessionKey: GROUP, groupKey: GROUP, path: ownDir, access: "read", reason: "x" }))
        .toMatchObject({ status: "denied" });
      expect(assessGroupPermission(unsandboxed, ownDir, "read", GROUP).verdict).toBe("never");
      // Named by its real location (the broker resolves what it is asked), with memory/ reached through a link.
      rmSync(ownDir);
      mkdirSync(ownDir);
      const memory = join(fx.ws, "memory");
      const moved = join(fx.ws, "memory-moved");
      renameSync(memory, moved);
      symlinkSync(moved, memory);
      try {
        // Loaded afresh: where memory/ really is is looked up once per process.
        vi.resetModules();
        const { assessGroupPermission } = await import("../src/agent/private-memory-guard.js");
        expect(assessGroupPermission(unsandboxed, join(moved, "groups", "telegram_-100777"), "read", GROUP).verdict).toBe("allowed");
        expect(assessGroupPermission(unsandboxed, ownDir, "read", GROUP).verdict).toBe("allowed");
        expect(assessGroupPermission(unsandboxed, join(moved, "groups", "telegram_-100888"), "read", GROUP).verdict).toBe("never");
      } finally {
        rmSync(memory);
        renameSync(moved, memory);
      }
    } finally {
      rmSync(join(fx.ws, "memory", "groups"), { recursive: true, force: true });
    }
  });
});

describe("who an Allow once reaches", () => {
  it("not a subagent's call, only the main agent's", async () => {
    const h = harness();
    const { id } = await ask(h);
    h.broker.decide(id, "once", "web");
    const answer = h.answerTurn();
    const sub = await guard(h.broker)({ tool_name: "Read", tool_input: { file_path: EXTERNAL }, agent_id: "agent-1" });
    expect(sub.hookSpecificOutput?.permissionDecision).toBe("deny");
    expect(await readAllowed(h.broker)).toBe(true);
    h.turns.end(GROUP, answer);
  });

  it("never a Bash call, foreground or background, main agent or not; the file tools do get it", async () => {
    const h = harness();
    const { id } = await ask(h, fx.external, "write");
    h.broker.decide(id, "once", "web");
    const answer = h.answerTurn();
    onceAsked.length = 0;
    for (const tool_input of [{ command: "true" }, { command: "setsid sleep 600 &", run_in_background: true }]) {
      await guard(h.broker)({ tool_name: "Bash", tool_input });
    }
    const bashAsked = onceAsked.filter((a) => a.tool === "Bash");
    expect(bashAsked.length).toBeGreaterThan(0);
    expect(bashAsked.every((a) => a.once === false)).toBe(true);
    // What a once:false caller gets has no trace of the grant.
    const shellView = accessOn(h.broker, GROUP, GROUP, { once: false });
    expect([...shellView.files.read, ...shellView.files.write]).not.toContain(fx.external);
    expect(accessOn(h.broker, GROUP, GROUP).files.write).toContain(fx.external);
    expect(await readAllowed(h.broker)).toBe(true);
    const write = await guard(h.broker)({ tool_name: "Write", tool_input: { file_path: join(fx.external, "new.txt"), content: "x" } });
    expect(write.hookSpecificOutput?.permissionDecision).not.toBe("deny");
    h.turns.end(GROUP, answer);
  });

  it("…and the Bash profile text has no trace of it", async () => {
    pretendSandbox();
    const h = harness();
    const { id } = await ask(h, fx.external, "write");
    h.broker.decide(id, "once", "web");
    const answer = h.answerTurn();
    for (const tool_input of [{ command: "true" }, { command: "setsid sleep 600 &", run_in_background: true }]) {
      const r = await guard(h.broker)({ tool_name: "Bash", tool_input });
      expect(r.hookSpecificOutput?.updatedInput?.command).toBeDefined();
      expect(r.hookSpecificOutput?.updatedInput?.command).not.toContain(`(subpath "${fx.external}")`);
    }
    h.turns.end(GROUP, answer);
  });

  it("an Always allow reaches both (it is config)", async () => {
    const h = harness();
    const { id } = await ask(h);
    h.broker.decide(id, "always", "web");
    expect(accessOn(h.broker, GROUP, GROUP, { once: false }).files.read).toContain(fx.external);
    pretendSandbox();
    const bg = await guard(h.broker)({ tool_name: "Bash", tool_input: { command: "true", run_in_background: true }, agent_id: "agent-1" });
    expect(bg.hookSpecificOutput?.updatedInput?.command).toContain(`(subpath "${fx.external}")`);
  });
});

describe("asking the owner", () => {
  it("sends the owner the full request privately, and the group one line that says nothing of it", async () => {
    const h = harness();
    // The trigger: a file-tool call the policy refused (a sandboxed Bash command is noted the same way on macOS).
    await guard(h.broker)({ tool_name: "Read", tool_input: { file_path: EXTERNAL } });
    const pending = await ask(h);
    expect(pending.code).toMatch(/^[A-HJ-NP-Z][2-9][A-HJ-NP-Z]$/);
    expect(pending.note).toBeUndefined();
    expect(h.dm.sent.map((m) => m.chatId)).toEqual([OWNER_CHAT, GROUP_CHAT]);
    expect(h.dm.sent[1].text).toBe(`🔐 Reading a file or folder needs the owner's OK (${pending.code}). Owner: reply ok (once), always or no to this message within 5 min.`);
    const lines = h.dm.sent[0].text.split("\n");
    expect(lines).toHaveLength(3);
    expect(lines[0]).toBe(`🔐 Permission request ${pending.code} from the group “Weekend project”: read ${fx.external}`);
    expect(lines[1]).toBe("Agent's reason: read the project's README for the build steps");
    expect(lines[2]).toBe("Reply to this message: ok to allow once, always to always allow, no to deny (5 min).");
    const view = h.broker.views()[0];
    expect(view).toMatchObject({ group: "Weekend project", path: fx.external, access: "read", command: `Read ${EXTERNAL}` });
    expect(h.cards.at(-1)).toEqual([view]);
    const ledger = readFileSync(LEDGER, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(ledger.at(-3)).toMatchObject({ event: "requested", code: pending.code, path: fx.external, access: "read" });
    expect(ledger.at(-2)).toMatchObject({ event: "posted", id: pending.id, channel: "telegram", chatId: OWNER_CHAT, ids: [h.dm.sent[0].id] });
    expect(ledger.at(-1)).toMatchObject({ event: "posted", id: pending.id, channel: "telegram", chatId: GROUP_CHAT, ids: [h.dm.sent[1].id] });
  });

  it("nothing the request holds reaches the group, whatever is answered and wherever", async () => {
    const secrets = ["README", fx.external, "Weekend project"];
    for (const [word, where] of [["ok", "group"], ["always", "group"], ["no", "group"], ["ok", "private"], ["always", "private"], ["no", "private"]] as const) {
      resetConfig();
      const h = harness();
      await ask(h, fx.external, "write");
      expect(await (where === "group" ? reply(h, word) : replyDm(h, word)), `${word} ${where}`).toBe(true);
      expect(h.broker.views()).toEqual([]);
      // The receipt goes where the answer was given; the group never hears more than the code.
      expect(h.dm.sent.at(-1)?.chatId).toBe(where === "group" ? GROUP_CHAT : OWNER_CHAT);
      for (const { text } of groupSent(h)) {
        expect(text.split("\n")).toHaveLength(1);
        for (const secret of secrets) expect(text).not.toContain(secret);
      }
    }
  });

  it("the first answer counts and closes the other message", async () => {
    const h = harness();
    const { code } = await ask(h);
    expect(await replyDm(h, "no")).toBe(true);
    expect(await reply(h, "ok")).toBe(true);
    expect(h.dm.sent.at(-1)).toMatchObject({ chatId: GROUP_CHAT, text: expect.stringContaining(`${code} is no longer open`) });
    expect(h.notes.map((n) => n.outcome)).toEqual(["denied"]);

    const other = harness();
    await ask(other);
    expect(await reply(other, "ok")).toBe(true);
    expect(await replyDm(other, "always")).toBe(true);
    expect(other.notes.map((n) => n.outcome)).toEqual(["allowed_once"]);
    expect(live.config.groupSandbox.groups[GROUP]).toBeUndefined();
  });

  it("a reply that is not a chat answer passes on: another channel, no text, a reaction, an attachment, a long text", async () => {
    const h = harness();
    await ask(h);
    const web = { ...chatChannel("web"), sent: h.dm.sent };
    expect(await h.broker.handleInbound(web as never, inGroup("ok", { replyToId: posted(h) }) as never)).toBe(false);
    expect(await reply(h, "ok", 1, { rawText: undefined })).toBe(false);
    expect(await reply(h, "ok", 1, { isReaction: true })).toBe(false);
    expect(await reply(h, "ok", 1, { attachmentCount: 1 })).toBe(false);
    expect(await reply(h, "ok", 1, { images: [{}] })).toBe(false);
    expect(await reply(h, "ok", 1, { documents: [{}] })).toBe(false);
    expect(await reply(h, "ok ".padEnd(25, "k"))).toBe(false);
    expect(h.broker.views()).toHaveLength(1);
    expect(h.notes).toEqual([]);
  });

  it("in the private chat too: only the owner, only a real reply, only to the unedited message", async () => {
    const h = harness();
    await ask(h);
    expect(await replyDm(h, "ok", 1, { senderId: MEMBER_ID })).toBe(false);
    expect(await h.broker.handleInbound(h.dm as never, ownerDm("ok") as never)).toBe(false);
    // The private message's id, cited from the group, names nothing there.
    expect(await h.broker.handleInbound(h.dm as never, inGroup("ok", { replyToId: ownerSent(h)[0].id, replyToText: ownerSent(h)[0].text }) as never)).toBe(false);
    expect(h.broker.views()).toHaveLength(1);
    expect(await replyDm(h, "ok", 1, { replyToEdited: true })).toBe(true);
    expect(h.notes.at(-1)?.outcome).toBe("denied");
    // Denied for both.
    expect(await reply(h, "ok")).toBe(true);
    expect(h.notes).toHaveLength(1);
    expect(h.broker.isPermissionPrompt("telegram", OWNER_CHAT, ownerSent(h)[0].id)).toBe(true);
  });

  it("answered privately or on the card before the group's line goes out: no line", async () => {
    const h = harness();
    const send = h.dm.send.bind(h.dm);
    h.dm.send = async (m) => { const out = await send(m); if (m.chatId === OWNER_CHAT) h.broker.decide(h.broker.views()[0].id, "deny", "web"); return out; };
    const r = await h.broker.request({ sessionKey: GROUP, groupKey: GROUP, path: fx.external, access: "read", reason: "x" });
    expect((r as { note?: string }).note).toContain("already ended");
    expect(groupSent(h)).toEqual([]);
  });

  it("no private chat with the owner: the group's line goes out only when the web card has the request, and points there", async () => {
    const h = harness({ owner: false });
    const { code } = await ask(h);
    expect(h.dm.sent.map((m) => m.chatId)).toEqual([GROUP_CHAT]);
    expect(h.dm.sent[0].text).toContain(`(${code}, details on the web)`);
    expect(h.dm.sent[0].text).not.toContain(fx.external);
    expect(await reply(h, "ok")).toBe(true);
    expect(h.notes.at(-1)?.outcome).toBe("allowed_once");

    // Nowhere the owner could read it: nothing is posted, nothing is asked.
    const nowhere = harness({ owner: false, card: false });
    const refused = await nowhere.broker.request({ sessionKey: GROUP, groupKey: GROUP, path: fx.external, access: "read", reason: "x" });
    expect(refused).toMatchObject({ status: "denied", reason: expect.stringContaining("could not be reached privately") });
    expect(nowhere.dm.sent).toEqual([]);

    // The same when the private message could not be sent.
    const failing = harness({ card: false });
    const send = failing.dm.send.bind(failing.dm);
    failing.dm.send = async (m) => { if (m.chatId === OWNER_CHAT) throw new Error("blocked"); return send(m); };
    expect((await failing.broker.request({ sessionKey: GROUP, groupKey: GROUP, path: fx.external, access: "read", reason: "x" })).status).toBe("denied");
    expect(failing.dm.sent).toEqual([]);
    expect(failing.broker.views()).toEqual([]);
  });

  it("iMessage: sent to the owner's handle, answered from the chat's GUID; the quoted row must be known unedited", async () => {
    const im = chatChannel("imessage");
    const h = harness({ ownerOn: { channel: im, chatId: "+1 (555) 555-0123" } });
    const fromGuid = (extra: Record<string, unknown> = {}) => h.broker.handleInbound(im as never,
      ownerDm("ok", { chatId: "any;-;+15555550123", replyToId: im.sent.at(-1)!.id, replyToText: im.sent.at(-1)!.text, replyToEdited: false, ...extra }) as never);
    await ask(h);
    expect(h.broker.isPermissionPrompt("imessage", "any;-;+15555550123", im.sent[0].id)).toBe(true);
    expect(await fromGuid({ chatId: "any;-;+15555550999" })).toBe(false);
    expect(await fromGuid()).toBe(true);
    expect(h.notes.at(-1)?.outcome).toBe("allowed_once");
    await ask(h, join(fx.root, "b"));
    expect(await fromGuid({ replyToEdited: undefined })).toBe(true);
    expect(h.notes.at(-1)?.outcome).toBe("denied");
  });

  it("allows up to three open requests per group, one per path", async () => {
    const h = harness();
    await ask(h);
    // The same path again, read or write: one open request per path (its grants are one config entry).
    for (const access of ["read", "write"] as const) {
      const again = await h.broker.request({ sessionKey: GROUP, groupKey: GROUP, path: fx.external, access, reason: "x" });
      expect(again).toMatchObject({ status: "denied" });
      expect((again as { reason: string }).reason).toContain("already open");
    }
    for (const name of ["b", "c"]) expect((await h.broker.request({ sessionKey: GROUP, groupKey: GROUP, path: join(fx.root, name), access: "read", reason: "x" })).status).toBe("pending");
    const fourth = await h.broker.request({ sessionKey: GROUP, groupKey: GROUP, path: join(fx.root, "d"), access: "read", reason: "x" });
    expect((fourth as { reason: string }).reason).toContain("3 requests open");
    const other = await h.broker.request({ sessionKey: OTHER_GROUP, groupKey: OTHER_GROUP, path: fx.external, access: "read", reason: "x" });
    expect(other.status).toBe("pending");
    expect(h.broker.views()).toHaveLength(4);
  });

  it("a request posted without a message id waits on the web card only; without the card it is not made", async () => {
    const h = harness({ ids: false });
    const pending = await ask(h);
    expect(pending.note).toContain("web UI");
    // The message went out, but no reply can be matched to it.
    expect(await h.broker.handleInbound(h.dm as never, inGroup("ok", { replyToId: h.dm.sent[0].id }) as never)).toBe(false);
    expect(h.broker.decide(pending.id, "once", "web")).toMatchObject({ ok: true });
    rmSync(LEDGER, { force: true });
    const none = harness({ ids: false, card: false });
    const refused = await none.broker.request({ sessionKey: GROUP, groupKey: GROUP, path: fx.external, access: "read", reason: "x" });
    expect(refused).toMatchObject({ status: "denied" });
    expect(none.broker.views()).toEqual([]);
    // What went out is closed in both chats, and the session is not told that nothing was posted.
    expect((refused as { reason: string }).reason).not.toContain("not posted");
    for (const sent of [ownerSent(none), groupSent(none)]) {
      expect(sent).toHaveLength(2);
      expect(sent[1].text).toContain("is closed and nothing was done");
      expect(sent[1].text).not.toContain(fx.external);
    }
    // Ended in the ledger: the next start does not report it as lost to a restart.
    expect(readFileSync(LEDGER, "utf8").trim().split("\n").map((l) => JSON.parse(l)).at(-1)).toMatchObject({ event: "decided", outcome: "denied", reason: "not_delivered" });
    expect(harness().broker.reconcileAfterRestart()).toBe(0);
    // No group chat: the owner still gets it privately.
    const noGroup = harness({ chat: false, card: false });
    await ask(noGroup);
    expect(await replyDm(noGroup, "ok")).toBe(true);
  });
});

describe("the three answers", () => {
  it("a queued answer cannot bind an expired one-time grant, even with no intervening lookups", async () => {
    const h = harness({ timeoutMs: 1_000 });
    const { id } = await ask(h);
    expect(h.broker.decide(id, "once", "web")).toMatchObject({ ok: true });
    h.now.t += 1_000;
    const answer = h.answerTurn();
    expect(await readAllowed(h.broker)).toBe(false);
    h.turns.end(GROUP, answer);
  });

  it("Allow once applies in the turn that carries the answer, and in no other", async () => {
    const h = harness();
    const asking = h.turns.begin(GROUP, [GROUP]);
    const { id } = await ask(h);
    expect(await readAllowed(h.broker)).toBe(false);
    expect(h.broker.decide(id, "once", "web")).toEqual({ ok: true, outcome: "allowed_once" });
    // The asking turn, still running when the owner answered, does not get it.
    expect(await readAllowed(h.broker)).toBe(false);
    expect(h.notes.at(-1)).toMatchObject({ sessionKey: GROUP, outcome: "allowed_once" });
    h.turns.end(GROUP, asking);
    const answer = h.answerTurn();
    expect(await readAllowed(h.broker)).toBe(true);
    h.turns.end(GROUP, answer);
    const later = h.turns.begin(GROUP, [GROUP]);
    expect(await readAllowed(h.broker)).toBe(false);
    h.turns.end(GROUP, later);
    expect(live.config.groupSandbox.groups[GROUP]).toBeUndefined();
    expect(JSON.parse(readFileSync(CONFIG, "utf8")).groupSandbox.groups).toEqual({});
  });

  it("Allow once is not usable while another turn runs beside the answer turn", async () => {
    const h = harness();
    const { id } = await ask(h);
    h.broker.decide(id, "once", "web");
    const answer = h.answerTurn();
    const concurrent = h.turns.begin(GROUP, [GROUP]);
    expect(await readAllowed(h.broker)).toBe(false);
    h.turns.end(GROUP, concurrent);
    expect(await readAllowed(h.broker)).toBe(true);
    h.turns.end(GROUP, answer);
  });

  it("Allow once does not pass to the next turn, even if the answer turn never used it", async () => {
    const h = harness();
    const { id } = await ask(h);
    h.broker.decide(id, "once", "web");
    const unrelated = h.turns.begin(GROUP, [GROUP]); // begun after the answer, but not the answer's turn
    expect(await readAllowed(h.broker)).toBe(false);
    h.turns.end(GROUP, unrelated);
    h.turns.end(GROUP, h.answerTurn()); // the answer turn: no file call at all
    const later = h.turns.begin(GROUP, [GROUP]);
    expect(await readAllowed(h.broker)).toBe(false);
    h.turns.end(GROUP, later);
  });

  it("Allow once does not reach a turn of another group running at the same time", async () => {
    const h = harness();
    const other = h.turns.begin(OTHER_GROUP, [OTHER_GROUP]);
    const { id } = await ask(h);
    h.broker.decide(id, "once", "web");
    const answer = h.answerTurn();
    const otherGuard = privateMemoryGuardHooks(OTHER_GROUP, () => "group-session", () => [], (groupKey, opts) => accessOn(h.broker, OTHER_GROUP, groupKey, opts), () => OTHER_GROUP)
      .PreToolUse[0].hooks[0] as (input: { tool_name: string; tool_input: unknown }) => Promise<{ hookSpecificOutput?: { permissionDecision?: string } }>;
    expect((await otherGuard({ tool_name: "Read", tool_input: { file_path: EXTERNAL } })).hookSpecificOutput?.permissionDecision).toBe("deny");
    expect(await readAllowed(h.broker)).toBe(true);
    h.turns.end(GROUP, answer); h.turns.end(OTHER_GROUP, other);
  });

  it("Always allow is written to config (with a backup) and the next call's profile includes it", async () => {
    const h = harness();
    const before = readFileSync(CONFIG, "utf8");
    const { id } = await ask(h, fx.external, "write");
    const decided = h.broker.decide(id, "always", "web") as { ok: true; outcome: string; grantId: string };
    expect(decided).toMatchObject({ ok: true, outcome: "allowed_always", grantId: expect.stringMatching(/^G-[A-HJ-NP-Z2-9]{6}$/) });
    const written = JSON.parse(readFileSync(CONFIG, "utf8"));
    expect(written.model).toBe("x");
    expect(written.groupSandbox.groups[GROUP]).toEqual({ extraRead: [], extraWrite: [fx.external], unsandboxed: false,
      grants: { [decided.grantId]: { path: fx.external, access: "write", requestId: id } } });
    expect(readFileSync(BACKUP, "utf8")).toBe(before);
    expect(live.config.groupSandbox.groups[GROUP].extraWrite).toEqual([fx.external]);
    expect(accessOn(h.broker, GROUP, GROUP, { once: false }).files.write).toEqual([fx.external]);
    pretendSandbox();
    const r = await guard(h.broker)({ tool_name: "Bash", tool_input: { command: "true" } });
    expect(r.hookSpecificOutput?.updatedInput?.command).toContain(`(allow file-read* file-write* (subpath "${fx.external}"))`);
    expect(await readAllowed(h.broker)).toBe(true);
    expect(h.notes.at(-1)?.outcome).toBe("allowed_always");
  });

  it("Always allow keeps a legacy allowlisted group unsandboxed", () => {
    live.config.groupShellAllowlist = [GROUP];
    writeFileSync(CONFIG, JSON.stringify({ groupShellAllowlist: [GROUP] }));
    expect(persistGroupGrant(GROUP, "read", fx.external, { configPath: CONFIG, backupPath: BACKUP, live: live.config })).toBe(true);
    expect(JSON.parse(readFileSync(CONFIG, "utf8")).groupSandbox.groups[GROUP].unsandboxed).toBe(true);
    expect(live.config.groupSandbox.groups[GROUP].unsandboxed).toBe(true);
  });

  it("Deny grants nothing", async () => {
    const h = harness();
    const turn = h.turns.begin(GROUP, [GROUP]);
    const { id } = await ask(h);
    expect(h.broker.decide(id, "deny", "web")).toEqual({ ok: true, outcome: "denied" });
    expect(await readAllowed(h.broker)).toBe(false);
    expect(h.notes.at(-1)?.outcome).toBe("denied");
    expect(h.broker.views()).toEqual([]);
    expect(h.broker.decide(id, "once", "web")).toMatchObject({ ok: false, status: 410 });
    h.turns.end(GROUP, turn);
  });

  it("a request nobody answers times out as a denial", async () => {
    vi.useFakeTimers();
    const h = harness({ timeoutMs: 60_000 });
    const turn = h.turns.begin(GROUP, [GROUP]);
    const { id, code } = await ask(h);
    vi.advanceTimersByTime(60_001);
    expect(h.notes.at(-1)?.outcome).toBe("timed_out");
    expect(h.broker.views()).toEqual([]);
    expect(h.cards.at(-1)).toEqual([]);
    expect(h.broker.decide(id, "once", "web")).toMatchObject({ ok: false, status: 410 });
    expect(await readAllowed(h.broker)).toBe(false);
    // A late reply is told, and goes no further.
    expect(await reply(h, "ok")).toBe(true);
    expect(h.dm.sent.at(-1)).toMatchObject({ chatId: GROUP_CHAT });
    expect(h.dm.sent.at(-1)?.text).toContain(`${code} is no longer open`);
    expect(await readAllowed(h.broker)).toBe(false);
    h.turns.end(GROUP, turn);
  });

  it("revoking an Always allow takes effect on the next call", async () => {
    const h = harness();
    const { id } = await ask(h);
    h.broker.decide(id, "always", "web");
    expect(await readAllowed(h.broker)).toBe(true);
    expect(h.broker.revoke(GROUP, fx.external)).toBe(true);
    expect(await readAllowed(h.broker)).toBe(false);
    expect(JSON.parse(readFileSync(CONFIG, "utf8")).groupSandbox.groups[GROUP].extraRead).toEqual([]);
    expect(readFileSync(LEDGER, "utf8")).toContain('"event":"revoked"');
  });
});

describe("revoking, and a restart", () => {
  it("Always allow gets a durable grant id, shown in the group, and `revoke <grant id>` takes it back (the owner's DM only)", async () => {
    const h = harness();
    const { code } = await ask(h);
    expect(await reply(h, "always")).toBe(true);
    expect(h.dm.sent.at(-1)?.chatId).toBe(GROUP_CHAT);
    const grantId = /revoke (G-[A-Z0-9]{6})/.exec(h.dm.sent.at(-1)!.text)![1];
    const stored = JSON.parse(readFileSync(CONFIG, "utf8")).groupSandbox.groups[GROUP];
    expect(stored.grants[grantId]).toMatchObject({ path: fx.external, access: "read" });
    expect(await readAllowed(h.broker)).toBe(true);
    const groupMessage = { ...ownerDm(`revoke ${grantId}`), chatId: "-100777", isGroup: true };
    expect(await h.broker.handleInbound(chatChannel() as never, groupMessage as never)).toBe(false);
    expect(await h.broker.handleInbound(h.dm as never, { ...ownerDm(`revoke ${grantId}`), senderId: "9999" } as never)).toBe(false);
    // The request code is not a revoke handle.
    expect(await h.broker.handleInbound(h.dm as never, ownerDm(`revoke ${code}`) as never)).toBe(false);
    expect(await readAllowed(h.broker)).toBe(true);
    expect(await h.broker.handleInbound(h.dm as never, ownerDm(`revoke ${grantId.toLowerCase()}`) as never)).toBe(true);
    expect(h.dm.sent.at(-1)?.text).toContain(`Revoked ${grantId}`);
    expect(await readAllowed(h.broker)).toBe(false);
    const after = JSON.parse(readFileSync(CONFIG, "utf8")).groupSandbox.groups[GROUP];
    expect(after.extraRead).toEqual([]);
    expect(after.grants).toEqual({});
    expect(readFileSync(LEDGER, "utf8").trim().split("\n").map((l) => JSON.parse(l)).at(-1)).toMatchObject({ event: "revoked", groupKey: GROUP, grantId, via: "telegram" });
  });

  it("a grant id names exactly one grant, even when request codes repeat", async () => {
    const h = harness();
    const first = await ask(h);
    const a = h.broker.decide(first.id, "always", "web") as { grantId: string };
    const other = await h.broker.request({ sessionKey: OTHER_GROUP, groupKey: OTHER_GROUP, path: fx.external, access: "read", reason: "x" });
    const b = h.broker.decide((other as { id: string }).id, "always", "web") as { grantId: string };
    expect(a.grantId).not.toBe(b.grantId);
    // Pretend both requests had the same code (codes are short and may repeat across restarts): revoke still hits one.
    expect(h.broker.revokeGrant(b.grantId, "web")).toMatchObject({ groupKey: OTHER_GROUP, ok: true });
    expect(live.config.groupSandbox.groups[GROUP].extraRead).toEqual([fx.external]);
    expect(live.config.groupSandbox.groups[OTHER_GROUP].extraRead).toEqual([]);
    expect(h.broker.revokeGrant("G-ZZZZZZ", "web")).toBeNull();
    expect(await h.broker.handleInbound(h.dm as never, ownerDm("revoke G-ZZZZZZ") as never)).toBe(true);
    expect(h.dm.sent.at(-1)?.text).toContain("nothing was revoked");
  });

  it("an Always allow saved to config before a crash is recovered as allowed, not denied", async () => {
    rmSync(LEDGER, { force: true });
    const before = harness();
    const { id } = await ask(before);
    // The config write happened; the process died before the ledger line.
    expect(persistGroupGrant(GROUP, "read", fx.external, { configPath: CONFIG, backupPath: BACKUP, live: live.config }, { id: "G-ABCDEF", requestId: id })).toBe(true);
    before.broker.shutdown();
    const after = harness();
    expect(after.broker.reconcileAfterRestart()).toBe(1);
    expect(after.notes).toMatchObject([{ sessionKey: GROUP, outcome: "allowed_always" }]);
    const ledger = readFileSync(LEDGER, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(ledger.at(-1)).toMatchObject({ event: "decided", id, outcome: "allowed_always", grantId: "G-ABCDEF", reason: "recovered_after_restart" });
    expect(await readAllowed(after.broker)).toBe(true);
  });

  it("a request the last run left open is recorded as denied (restart), its session told, and a late reply closed", async () => {
    rmSync(LEDGER, { force: true });
    const before = harness();
    const { code } = await ask(before);
    before.broker.shutdown(); // the process dies with the request open
    const after = harness();
    expect(after.broker.reconcileAfterRestart()).toBe(1);
    expect(after.notes).toMatchObject([{ sessionKey: GROUP, outcome: "denied" }]);
    expect(after.notes[0].body).toContain("restarted");
    expect(after.cards.at(-1)).toEqual([]);
    const ledger = readFileSync(LEDGER, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(ledger.at(-1)).toMatchObject({ event: "decided", code, outcome: "denied", reason: "restart" });
    // The owner replies to the message the last run posted: told it is closed (the ledger kept its id).
    expect(await after.broker.handleInbound(after.dm as never, inGroup("ok", { replyToId: groupSent(before)[0].id }) as never)).toBe(true);
    expect(after.dm.sent.at(-1)).toMatchObject({ chatId: GROUP_CHAT });
    expect(after.dm.sent.at(-1)?.text).toContain(`${code} is no longer open`);
    // Once is enough: a second start finds nothing left open …
    const again = harness();
    expect(again.broker.reconcileAfterRestart()).toBe(0);
    // … and still knows the message, so a reply to it is told, not passed on.
    expect(await again.broker.handleInbound(again.dm as never, inGroup("ok", { replyToId: groupSent(before)[0].id }) as never)).toBe(true);
    expect(again.dm.sent.at(-1)?.text).toContain(`${code} is no longer open`);
    // And the group may ask again.
    expect((await after.broker.request({ sessionKey: GROUP, groupKey: GROUP, path: fx.external, access: "read", reason: "x" })).status).toBe("pending");
  });
});

describe("who can answer", () => {
  it("the owner's real reply to the request with one simple word counts", async () => {
    for (const [word, outcome] of [["可", "allowed_once"], ["OK", "allowed_once"], ["允许。", "allowed_once"], ["永久", "allowed_always"], ["always", "allowed_always"], ["不", "denied"], ["no", "denied"], ["3", "denied"]] as const) {
      resetConfig();
      const h = harness();
      const { code } = await ask(h);
      expect(await reply(h, word), word).toBe(true);
      expect(h.notes.at(-1)?.outcome, word).toBe(outcome);
      expect(h.broker.views(), word).toEqual([]);
      // The confirmation goes to the group, where the answer was given.
      expect(h.dm.sent.at(-1)?.chatId).toBe(GROUP_CHAT);
      expect(h.dm.sent.at(-1)?.text).toContain(code);
      expect(h.dm.sent.at(-1)).toMatchObject({ plainText: true });
    }
  });

  it("the same word in the group, not threaded onto the request, does not count and passes on as an ordinary message", async () => {
    const h = harness();
    const { id } = await ask(h);
    for (const text of ["可", "ok", "永久", "不"]) {
      expect(await h.broker.handleInbound(h.dm as never, inGroup(text) as never), text).toBe(false);
    }
    // A reply to some other message does not count either.
    expect(await h.broker.handleInbound(h.dm as never, inGroup("ok", { replyToId: "-100777/some-other-message" }) as never)).toBe(false);
    expect(h.broker.views().map((v) => v.id)).toEqual([id]);
    expect(h.notes).toEqual([]);
    expect(groupSent(h)).toHaveLength(1);
  });

  it("a group member's reply to the request does not count, and the harness says nothing", async () => {
    const h = harness();
    const { id } = await ask(h);
    for (const word of ["可", "ok", "永久", "always", "1"]) {
      expect(await reply(h, word, 1, { senderId: MEMBER_ID }), word).toBe(false);
    }
    // No sender at all (an unidentified row) is not the owner either.
    expect(await reply(h, "ok", 1, { senderId: undefined })).toBe(false);
    expect(h.broker.views().map((v) => v.id)).toEqual([id]);
    expect(h.notes).toEqual([]);
    expect(groupSent(h)).toHaveLength(1);
  });

  it("with two requests open, a reply answers only the one it threads onto", async () => {
    const h = harness();
    const first = await ask(h);
    const second = await h.broker.request({ sessionKey: GROUP, groupKey: GROUP, path: join(fx.root, "second"), access: "write", reason: "x" });
    expect(second.status).toBe("pending");
    expect(await reply(h, "不", 2)).toBe(true);
    expect(h.notes).toHaveLength(1);
    expect(h.notes[0].body).toContain(join(fx.root, "second"));
    expect(h.notes[0].outcome).toBe("denied");
    expect(h.broker.views().map((v) => v.id)).toEqual([first.id]);
    expect(await reply(h, "永久", 1)).toBe(true);
    expect(h.notes.at(-1)).toMatchObject({ outcome: "allowed_always" });
    expect(live.config.groupSandbox.groups[GROUP].extraRead).toEqual([fx.external]);
    expect(live.config.groupSandbox.groups[GROUP].extraWrite).toEqual([]);
  });

  it("a reply that is not one simple word is an ordinary message", async () => {
    const h = harness();
    await ask(h);
    for (const text of ["ok but why", "what is this for?", "可以吗", "1 please"]) {
      expect(await reply(h, text), text).toBe(false);
    }
    expect(h.broker.views()).toHaveLength(1);
  });

  it("the request's id cited from another chat (the owner's DM, another group) does not count", async () => {
    const h = harness();
    await ask(h);
    expect(await h.broker.handleInbound(h.dm as never, ownerDm("ok", { replyToId: posted(h) }) as never)).toBe(false);
    expect(await h.broker.handleInbound(h.dm as never, inGroup("ok", { chatId: "-100888", replyToId: posted(h) }) as never)).toBe(false);
    expect(await h.broker.handleInbound(chatChannel("imessage") as never, inGroup("ok", { replyToId: posted(h) }) as never)).toBe(false);
    expect(h.broker.views()).toHaveLength(1);
  });

  it("a reply with an attachment is never an answer, even captioned with the word", async () => {
    const h = harness();
    await ask(h);
    expect(await reply(h, "ok", 1, { attachmentCount: 1 })).toBe(false);
    expect(await reply(h, "ok", 1, { images: [{ data: "x", mediaType: "image/png" }] })).toBe(false);
    expect(h.broker.views()).toHaveLength(1);
  });

  it("a non-owner's mismatched or edited quote only logs; the card stays actionable", async () => {
    const h = harness();
    const { id } = await ask(h);
    const card = h.cards.at(-1);
    for (const replyToEdited of [false, true]) {
      expect(await reply(h, "ok", 1, { senderId: "9999", replyToText: "different description", replyToEdited })).toBe(false);
    }
    expect(log.warn).toHaveBeenCalledWith(expect.objectContaining({
      source: "non-owner", diff: expect.objectContaining({ received: '"different description"' }),
    }), expect.any(String));
    expect(h.cards.at(-1)).toBe(card);
    expect(h.notes).toEqual([]);
    expect(groupSent(h)).toHaveLength(1);
    expect(h.broker.decide(id, "once", "web")).toMatchObject({ ok: true });
  });

  it("an early non-owner quote cannot poison the in-flight send's observations", async () => {
    const h = harness();
    const send = h.dm.send.bind(h.dm);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    h.dm.send = async (m) => { const out = await send(m); if (m.chatId === GROUP_CHAT) await gate; return out; };
    const pending = ask(h);
    await vi.waitFor(() => expect(groupSent(h)).toHaveLength(1));
    expect(await reply(h, "ok", 1, { senderId: "9999", replyToText: "different" })).toBe(false);
    release();
    await pending;
    expect(await reply(h, "ok")).toBe(true);
    expect(h.notes.at(-1)?.outcome).toBe("allowed_once");
  });

  it("normalizes transport whitespace, controls and Unicode on both sides, including own echoes and the ring", async () => {
    const h = harness();
    const path = join(fx.external, "café  notes");
    await ask(h, path);
    const echo = " \t" + h.dm.sent[0].text.normalize("NFD")
      .replaceAll("\n", "\r\n").replace("  notes", "\t notes").replace("Permission", "Per\u0000mis\u200bsion") + "  ";
    h.broker.observePrompt("telegram", OWNER_CHAT, ownerSent(h)[0].id, echo);
    expect(h.broker.views()[0].path).toBe(path);
    h.dm.sent[0].text = echo;
    expect(await replyDm(h, "ok", 1, { replyToText: echo })).toBe(true);
    expect(h.notes.at(-1)?.outcome).toBe("allowed_once");
    expect(h.notes.at(-1)?.body).toContain(path);
  });

  it("logs an escaped, pre-normalization mismatch span after credential scrubbing", async () => {
    const h = harness();
    await ask(h);
    const secret = "fixture-sensitive-value";
    registerSecretValue(secret, "fixture");
    try {
      const changed = h.dm.sent[0].text.replace("README", "guide\r\n" + secret + "\u001b");
      await replyDm(h, "ok", 1, { replyToText: changed });
      expect(h.notes.at(-1)?.outcome).toBe("denied");
      expect(log.warn).toHaveBeenCalledWith(expect.objectContaining({
        source: "owner", diff: expect.objectContaining({ expected: '"README"', received: '"guide\\r\\n[REDACTED secret://fixture]\\u001b"' }),
      }), expect.any(String));
      expect(h.dm.sent.at(-1)).toMatchObject({ plainText: true });
    } finally {
      clearSecretValuesForTests();
    }
  });

  it.each([
    { replyToText: "a corrected description" },
    { replyToEdited: true },
    { replyToText: undefined },
  ])("does not grant from an altered or unverifiable provider parent: %o", async (parent) => {
    const h = harness();
    const { id } = await ask(h);
    expect(await reply(h, "ok", 1, parent)).toBe(true);
    expect(h.notes.at(-1)?.outcome).toBe("denied");
    expect(h.broker.decide(id, "once", "web")).toMatchObject({ ok: false, status: 410 });
  });

  it("an observed change closes both surfaces and the id remains protected after restart", async () => {
    const h = harness();
    const { id } = await ask(h);
    h.broker.observePrompt("telegram", GROUP_CHAT, posted(h), groupSent(h)[0].text);
    expect(h.broker.views()).toHaveLength(1);
    h.broker.observePrompt("telegram", GROUP_CHAT, posted(h), "different text");
    expect(h.notes.at(-1)?.outcome).toBe("denied");
    expect(h.broker.decide(id, "once", "web")).toMatchObject({ ok: false, status: 410 });
    expect(harness().broker.isPermissionPrompt("telegram", GROUP_CHAT, posted(h))).toBe(true);
  });

  it("a cached mismatch vetoes a card approval even without a live edit event", async () => {
    const h = harness();
    for (const message of [0, 1]) {
      const { id } = await ask(h);
      h.dm.sent.slice(-2)[message].text = "updated text";
      expect(h.broker.decide(id, "once", "web")).toMatchObject({ ok: false, status: 410 });
      expect(h.notes.at(-1)?.outcome).toBe("denied");
    }
  });

  it("a reply that overtakes the send's own answer still finds its request", async () => {
    const h = harness();
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const send = h.dm.send.bind(h.dm);
    h.dm.send = async (m) => { const out = await send(m); if (m.chatId === GROUP_CHAT) await gate; return out; };
    const asking = h.broker.request({ sessionKey: GROUP, groupKey: GROUP, path: fx.external, access: "read", reason: "x" });
    await vi.waitFor(() => expect(groupSent(h)).toHaveLength(1));
    const answering = reply(h, "ok");
    release();
    expect((await asking).status).toBe("pending");
    expect(await answering).toBe(true);
    expect(h.notes.at(-1)?.outcome).toBe("allowed_once");
  });

  it("a request answered on the card while its post is still going out says so", async () => {
    const h = harness();
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const send = h.dm.send.bind(h.dm);
    h.dm.send = async (m) => { const out = await send(m); await gate; return out; };
    const asking = h.broker.request({ sessionKey: GROUP, groupKey: GROUP, path: fx.external, access: "read", reason: "x" });
    await vi.waitFor(() => expect(h.broker.views()).toHaveLength(1));
    expect(h.broker.decide(h.broker.views()[0].id, "deny", "web")).toMatchObject({ ok: true });
    release();
    expect((await asking as { note?: string }).note).toContain("already ended");
  });

  it("parseApprovalWord takes one word, case and trailing punctuation aside", () => {
    expect(parseApprovalWord(" Ok! ")).toBe("once");
    expect(parseApprovalWord("可")).toBe("once");
    expect(parseApprovalWord("/allow")).toBe("once");
    expect(parseApprovalWord("永久允许")).toBe("always");
    expect(parseApprovalWord("拒绝。")).toBe("deny");
    for (const text of ["", "okk", "ok ok", "allow it", "allow always", "sure thing", "可 以 吗"]) expect(parseApprovalWord(text), text).toBeUndefined();
  });

  describe("under config locale zh-Hans", () => {
    afterEach(() => { (live.config as { locale?: string | null }).locale = null; });

    it("the messages and the confirmation are Chinese; the words are the same in any language", async () => {
      (live.config as { locale?: string | null }).locale = "zh-Hans";
      expect(permissionGroupText({ code: "K7Q", access: "write" }, 5))
        .toBe("🔐 想修改文件，等主人同意（K7Q）。主人回复这条消息：ok 允许一次，always 总是允许，no 拒绝（5 分钟内有效）。");
      expect(permissionGroupText({ code: "K7Q", access: "read", tool: "task_spawn", onWeb: true }, 5))
        .toBe("🔐 想开一个后台任务，等主人同意（K7Q，详情见网页）。主人回复这条消息：ok 允许，no 拒绝（5 分钟内有效）。");
      expect(permissionOwnerText({ id: "x", code: "K7Q", group: "G", path: "/p", access: "write", reason: "r", expiresAt: 0 }, 5))
        .toBe("🔐 群“G”的权限请求 K7Q：读写 /p\nagent 给的理由：r\n回复这条消息：ok 允许一次，always 总是允许，no 拒绝（5 分钟内有效）。");
      const long = permissionOwnerText({ id: "x", code: "K7Q", group: "G", path: "", access: "read", reason: "", expiresAt: 0,
        action: { tool: "task_spawn", summary: "开一个后台任务：“修构建”" }, command: "y".repeat(5_000) }, 5);
      expect(long.startsWith("🔐 群“G”的权限请求 K7Q：开一个后台任务：“修构建”\nyyy")).toBe(true);
      expect(long).toContain("y… （已截断，完整内容见网页）\n回复这条消息：ok 允许，no 拒绝（5 分钟内有效）。");
      expect(long).toHaveLength(4_000);
      const h = harness();
      const { code } = await ask(h);
      expect(h.dm.sent[0].text.startsWith("🔐 群“Weekend project”的权限请求")).toBe(true);
      expect(await reply(h, "no")).toBe(true);
      expect(h.dm.sent.at(-1)?.text).toBe(`已拒绝（${code}）。`);
      // What the requesting agent is told stays English: it is model-facing.
      expect(h.notes.at(-1)?.outcome).toBe("denied");
    });
  });
});

// The kernel: the grant reaches the sandbox profile of the next Bash call.


describe.runIf(sandboxRuns)("under a real sandbox-exec", () => {
  async function cat(broker: Broker) {
    const r = await guard(broker)({ tool_name: "Bash", tool_input: { command: `cat ${shellSingleQuote(EXTERNAL)}` } });
    const wrapped = r.hookSpecificOutput?.updatedInput?.command;
    expect(typeof wrapped).toBe("string");
    const run = spawnSync("/bin/zsh", ["-lc", wrapped!], { encoding: "utf8", cwd: fx.ws });
    return { code: run.status ?? -1, out: `${run.stdout}${run.stderr}` };
  }

  it("after Allow once the shell still cannot read the target, while Read can (in the answer turn only)", async () => {
    const h = harness();
    const turn = h.turns.begin(GROUP, [GROUP]);
    expect((await cat(h.broker)).out).not.toContain("EXTERNAL-CONTENT");
    const { id } = await ask(h);
    h.broker.decide(id, "once", "web");
    h.turns.end(GROUP, turn);
    const answer = h.answerTurn();
    const shell = await cat(h.broker);
    expect(shell.code).not.toBe(0);
    expect(shell.out).not.toContain("EXTERNAL-CONTENT");
    expect(await readAllowed(h.broker)).toBe(true);
    h.turns.end(GROUP, answer);
    const later = h.turns.begin(GROUP, [GROUP]);
    expect(await readAllowed(h.broker)).toBe(false);
    h.turns.end(GROUP, later);
  });

  it("after Always allow the target is readable; after revoke it is not", async () => {
    const h = harness();
    const { id } = await ask(h);
    h.broker.decide(id, "always", "web");
    expect(await cat(h.broker)).toMatchObject({ code: 0, out: "EXTERNAL-CONTENT\n" });
    h.broker.revoke(GROUP, fx.external);
    const after = await cat(h.broker);
    expect(after.code).not.toBe(0);
    expect(after.out).not.toContain("EXTERNAL-CONTENT");
  });
});
