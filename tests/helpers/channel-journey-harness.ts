import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, vi } from "vitest";
import * as sdkModule from "@anthropic-ai/claude-agent-sdk";
import { Agent } from "../../src/agent.js";
import type { AgentParts } from "../../src/agent/agent-parts.js";
import { TelegramChannel } from "../../src/channels/telegram.js";
import { ImsgChannel } from "../../src/channels/imessage-imsg.js";
import type { ImsgCapabilities } from "../../src/channels/imsg-rpc.js";
import type { IncomingMessage } from "../../src/channels/types.js";
import { closeSharedTomoDbs, relaxDurabilityForTests } from "../../src/db/index.js";
import { transcriptFileStem } from "../../src/sessions/transcript-names.js";
import { dmSessionKeyForIdentity, rawSessionKey } from "../../src/sessions/keys.js";
import { agentEnv, mockConfig } from "./agent-mocks.js";
import { agentInternals, resetConfig, useRealAdmission } from "./agent-harness.js";
import { scriptedSdk } from "./scripted-sdk.js";
import { CAPS_FULL, GROUP_GUID } from "./fake-imsg.js";
import { BOT_INFO, FakeTelegramApi, TelegramUpdates, type TelegramChat, type TelegramUser } from "./fake-telegram.js";
import { FakeChatDb, FakeImsgCli } from "./fake-chat-db.js";
import { POISONED_PARTS, ProcessDied, closeDb, countResources, diskStateOf, poison, type DiskState, type Msg, type TraceEvent, type TurnRecord } from "./ingress-harness.js";
import { checkIngress, type RunFacts } from "./ingress-checker.js";
import { INGRESS_FAKE_TIMERS } from "./ingress-runner.js";

/**
 * Channel journeys (docs/channel-journeys.md): the REAL Telegram and iMessage
 * channel classes wired into the REAL Agent (`Agent.addChannel`, the
 * dispatcher, the durable inbox, the router with admission as in production,
 * the turn runner and delivery) on a temp home, with fakes only at the
 * transports (`FakeTelegramApi`, `FakeChatDb` + `FakeImsgCli`) and the CLI
 * (`scripted-sdk.ts`), and a fake clock. Nothing below a channel's `onMessage`
 * or above its transport is replaced.
 *
 * A test file registers the module mocks, then imports this:
 *
 *   vi.mock("../src/config.js", async () => (await import("./helpers/agent-mocks.js")).configModuleMock());
 *   vi.mock("../src/workspace/index.js", async () => (await import("./helpers/agent-mocks.js")).workspaceModuleMock());
 *   vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());
 *   vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("./helpers/scripted-sdk.js")).scriptedSdkModuleMock());
 *
 * Mocked besides: the system prompt (workspace: its variant is marked in it,
 * `GROUP_PROMPT_MARK` / `SHARED_PROMPT_MARK`), the logger. Stubbed as in the
 * ingress harness: the tool-picture pruner's first sweep and the usage
 * ledger's row writes. The two channels are built with the options the daemon
 * gives them (src/cli/start.ts), except voice transcription and Shelf links.
 *
 * **A world** is one daemon process (`boot`): an Agent, its two channels, its
 * own database connection. **A kill** (`kill`) is its death, as in the ingress
 * harness: the connection closes, the CLIs freeze, the parts that write throw,
 * its timers go, and both transports stop answering it. The next `boot` is a
 * new process on the same home, against the same transports (Telegram's
 * unconfirmed updates, chat.db and imsg's cursor file are what survive).
 */

/** Rounds of `settle` before `idle` gives up: far more than any journey needs to settle. */
const IDLE_ROUNDS = 4000;
/** Real time `idle` may take, inside vitest's 5 s test timeout so its own message is the one reported (`performance` is not faked). */
const IDLE_BUDGET_MS = 4_000;

/** Harnesses not yet disposed: `disposeJourneys` (each test file's `afterEach`) ends them even when a timed-out test never reached its own clean-up. */
const live = new Set<JourneyHarness>();

/** Dispose of every harness still live. Each journey test file calls it in `afterEach`. */
export function disposeJourneys(): void {
  for (const h of [...live]) h.dispose();
}

/** Far from any real date, so nothing can lean on the machine's clock. */
const JOURNEY_EPOCH = new Date("2034-03-15T09:30:00Z");

export const OWNER = {
  name: "owner",
  telegram: { id: 777, is_bot: false, first_name: "Olive", username: "olive_owner" } satisfies TelegramUser,
  /** As the owner typed it into the config: normalised before it is compared. */
  imessageConfigured: "+1 (555) 000-1111",
  imessage: "+15550001111",
} as const;
export const OWNER_KEY = dmSessionKeyForIdentity(OWNER.name);

export const TG = {
  ownerChat: { id: OWNER.telegram.id, type: "private", first_name: "Olive" } satisfies TelegramChat,
  stranger: { id: 4242, is_bot: false, first_name: "Mallory" } satisfies TelegramUser,
  strangerChat: { id: 4242, type: "private", first_name: "Mallory" } satisfies TelegramChat,
  friend: { id: 888, is_bot: false, first_name: "Pat" } satisfies TelegramUser,
  group: { id: -1001234567890, type: "supergroup", title: "Climbing crew" } satisfies TelegramChat,
  otherGroup: { id: -1009999999999, type: "supergroup", title: "Not allowlisted" } satisfies TelegramChat,
} as const;

export const IM = {
  ownerDm: `any;-;${OWNER.imessage}`,
  stranger: "+15559990000",
  strangerDm: "any;-;+15559990000",
  friend: "+15558880000",
  group: GROUP_GUID,
  otherGroup: "any;+;0000000000000000000000000000dead",
} as const;

const GROUP_KEYS = {
  telegram: rawSessionKey("telegram", String(TG.group.id)),
  imessage: rawSessionKey("imessage", IM.group),
} as const;

export type ChannelName = "telegram" | "imessage";

/** One landed message, either transport, in one shape. */
export interface Landed { channel: ChannelName; chatId: string; text: string; kind: string; replyTo?: string; file?: string; world: number; /** The provider's id for it (Telegram message_id, iMessage GUID). */ id: string }

export interface JourneyOptions {
  config?: Partial<typeof mockConfig>;
  /** What the imsg capability probe answers (default: the bridge with typing and read receipts). */
  imsgCaps?: ImsgCapabilities;
}

export interface World {
  n: number;
  agent: Agent;
  parts: AgentParts;
  dbPath: string;
  alive: boolean;
  telegram: TelegramChannel;
  imessage: ImsgChannel;
  telegramClient: number;
  queryFrom: number;
}

/** Stub the global `fetch`: Telegram file URLs go to the fake, anything else fails (no network in tests). */
function stubFetch(api: FakeTelegramApi): void {
  vi.stubGlobal("fetch", (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    return api.fetchFile(url);
  });
}

export class JourneyHarness {
  readonly home: string;
  readonly telegram = new FakeTelegramApi();
  readonly tg = new TelegramUpdates(this.telegram);
  readonly chatDb: FakeChatDb;
  readonly imsg: FakeImsgCli;
  readonly worlds: World[] = [];
  readonly trace: TraceEvent[] = [];
  /** Every message a person sent, as the ingress checker reads them. */
  readonly sent: Msg[] = [];
  private readonly rejections: unknown[] = [];
  private readonly onRejection = (reason: unknown) => { this.rejections.push(reason); };
  private readonly callsFrom = vi.mocked(sdkModule.query).mock.calls.length;
  private readonly clientWorld = new Map<number, number>();
  private readonly baseline = countResources();
  private readonly imsgCaps: ImsgCapabilities;
  /**
   * One shot: the process dies right after the agent took custody of the
   * message this matches, before the channel acknowledges it to its transport
   * (Telegram's next offset, the imsg cursor): the window a restart must
   * cover without losing or doubling the message.
   */
  killAfterCustody: ((m: IncomingMessage) => boolean) | undefined;

  private disposed = false;
  /** Every code a journey's `check()` returned. */
  private readonly asserted = new Set<string>();
  private unlinkedReplies = false;

  constructor(opts: JourneyOptions = {}) {
    live.add(this);
    if (!vi.isFakeTimers()) vi.useFakeTimers(INGRESS_FAKE_TIMERS);
    vi.setSystemTime(JOURNEY_EPOCH);
    this.home = mkdtempSync(join(tmpdir(), "tomo-journey-"));
    agentEnv.tmpDir = this.home;
    resetConfig({
      inbox: true,
      steering: true,
      imessageProvider: "imsg",
      imessageInboundSettleMs: 0,
      imessageTypingStartDelayMs: 0,
      imessagePassiveTypingStartDelayMs: 0,
      identities: [{ name: OWNER.name, channels: { telegram: String(OWNER.telegram.id), imessage: OWNER.imessageConfigured }, replyPolicy: "last-active" }],
      channelAllowlists: { telegram: [String(TG.group.id)], imessage: [IM.group] },
      ...opts.config,
    });
    useRealAdmission();
    mkdirSync(mockConfig.sdkSessionsDir, { recursive: true });
    mkdirSync(join(this.home, "data"), { recursive: true });
    mkdirSync(mockConfig.workspaceDir, { recursive: true });
    this.chatDb = new FakeChatDb(this.home);
    this.imsg = new FakeImsgCli(this.chatDb);
    this.imsgCaps = opts.imsgCaps ?? CAPS_FULL;
    scriptedSdk.reset();
    scriptedSdk.sessionsDir = mockConfig.sdkSessionsDir;
    stubFetch(this.telegram);
    process.on("unhandledRejection", this.onRejection);
  }

  get current(): World {
    const w = this.worlds.at(-1);
    if (!w) throw new Error("no process has been started");
    return w;
  }

  get agent(): Agent { return this.current.agent; }

  /** Start a daemon process on the home and settle. */
  async boot(): Promise<World> {
    const n = this.worlds.length + 1;
    // Its own spelling of the path: its own connection, as a new process has.
    const dbPath = `${join(this.home, "data")}/${"./".repeat(n)}tomo.db`;
    mockConfig.dbPath = dbPath;
    const agent = new Agent();
    const parts = agentInternals(agent);
    parts.toolImages.start = () => {};
    (parts.usageLedger as unknown as { writeOne: () => Promise<void> }).writeOne = async () => {};
    const ws = mockConfig.workspaceDir;
    const telegram = new TelegramChannel(this.telegram.token, { imageStoreBaseDir: ws, fileStoreBaseDir: ws });
    const telegramClient = this.telegram.install(telegram);
    this.clientWorld.set(telegramClient, n);
    this.imsg.world = n;
    const imessageDir = join(this.home, "data", "imessage");
    const imessage = new ImsgChannel({
      cliPath: "imsg",
      dbPath: this.chatDb.path,
      imageStoreBaseDir: ws,
      fileStoreBaseDir: ws,
      dedupeStorePath: join(imessageDir, "seen-message-guids.json"),
      cursorStorePath: join(imessageDir, "imsg-watch-cursor.json"),
      ownerHandles: () => mockConfig.owner?.imessage ?? [],
      checksStatePath: join(imessageDir, "checks.json"),
      spawnFn: this.imsg.spawn as never,
      probeCapabilities: async () => this.imsgCaps,
    });
    const world: World = { n, agent, parts, dbPath, alive: true, telegram, imessage, telegramClient, queryFrom: scriptedSdk.queries.length };
    this.worlds.push(world);
    agent.addChannel(telegram);
    agent.addChannel(imessage);
    for (const channel of [telegram, imessage]) this.wrapHandlers(channel);
    const rows = diskStateOf(this.home, mockConfig.sessionsDir).rows;
    this.trace.push({ type: "boot", world: n, replayed: rows.filter((r) => r.status !== "done").map((r) => r.msgId), rows: rows.map((r) => [r.msgId, r.status]) });
    await agent.start();
    await this.idle();
    return world;
  }

  private wrapHandlers(channel: TelegramChannel | ImsgChannel): void {
    const c = channel as unknown as { handlers: Array<(m: IncomingMessage) => Promise<boolean>> };
    c.handlers = c.handlers.map((handler) => async (m: IncomingMessage) => {
      const took = await handler(m);
      if (this.killAfterCustody?.(m)) {
        this.killAfterCustody = undefined;
        this.kill(`after custody of ${m.id}`);
        return await new Promise<boolean>(() => {});
      }
      return took;
    });
  }

  /** The current process dies now: nothing it still has in flight reaches disk or a person. */
  kill(at = "kill"): void {
    const w = this.worlds.at(-1);
    if (!w?.alive) return;
    w.alive = false;
    this.telegram.kill(w.telegramClient);
    this.imsg.kill(w.n);
    for (const q of scriptedSdk.queries.slice(w.queryFrom)) q.freeze();
    scriptedSdk.gates = new (scriptedSdk.gates.constructor as new () => typeof scriptedSdk.gates)();
    scriptedSdk.dropScripts();
    const clock = Date.now();
    vi.clearAllTimers();
    vi.setSystemTime(clock);
    closeDb(w);
    for (const name of POISONED_PARTS) poison((w.parts as Record<string, object>)[name]!, name);
    poison(w.agent, "agent");
    this.trace.push({ type: "kill", world: w.n, at });
  }

  /** A clean `tomo stop`. */
  async stop(): Promise<void> {
    const w = this.worlds.at(-1);
    if (!w?.alive) return;
    const stopping = w.agent.stop();
    await this.idle();
    await stopping;
    w.alive = false;
    this.telegram.kill(w.telegramClient);
    this.imsg.kill(w.n);
    closeDb(w);
    this.trace.push({ type: "stop", world: w.n });
  }

  /** Time passes (fake timers fire), then everything settles. */
  async advance(ms: number): Promise<void> {
    await vi.advanceTimersByTimeAsync(ms);
    await this.idle();
  }

  private async settle(rounds = 3): Promise<void> {
    for (let i = 0; i < rounds; i++) await new Promise<void>((resolve) => { setImmediate(resolve); });
  }

  /**
   * Settle until nothing more happens: no transport call, CLI event or trace event in two rounds, and no file system request out. Throws, naming what still moved, when that never comes.
   * Blind spot: "no request out" is what `process.getActiveResourcesInfo()` lists, an experimental API that does not list every `fs/promises` request on every Node version. Work that is only file I/O, with nothing else moving (a channel reading and saving an attachment before it hands the message on), can look idle: wait for its outcome with `until`.
   */
  async idle(): Promise<void> {
    let last = "";
    let still = 0;
    const deadline = performance.now() + IDLE_BUDGET_MS;
    for (let i = 0; i < IDLE_ROUNDS && performance.now() < deadline; i++) {
      if (this.disposed) throw new Error("journey harness disposed while the journey still ran (it timed out or failed earlier)");
      await this.settle();
      const runaway = this.telegram.runaway ?? this.imsg.runaway;
      if (runaway) throw new Error(`never went idle: ${runaway} (${this.activity()})`);
      const sig = this.activity();
      const busy = this.ioOutstanding();
      still = sig === last && !busy ? still + 1 : 0;
      if (still >= 2) return;
      last = sig;
    }
    // A run that never settles (Tomo answering its own messages, a retry loop) fails here, with what it was doing, instead of hanging the test run.
    const io = [...countResources()].filter(([kind, n]) => kind !== "Immediate" && kind !== "Timeout" && n > (this.baseline.get(kind) ?? 0));
    throw new Error(`never went idle (${IDLE_ROUNDS} rounds or ${IDLE_BUDGET_MS} ms of real time): ${last}${io.length > 0 ? `; I/O still out: ${io.map(([k, n]) => `${k}×${n}`).join(", ")}` : ""}`);
  }

  /** Settle until `ready()` holds, then until idle. Throws, naming `what`, when it does not hold within the real-time budget. */
  async until(what: string, ready: () => boolean): Promise<void> {
    const deadline = performance.now() + IDLE_BUDGET_MS;
    while (!ready()) {
      if (this.disposed) throw new Error("journey harness disposed while the journey still ran (it timed out or failed earlier)");
      const runaway = this.telegram.runaway ?? this.imsg.runaway;
      if (runaway) throw new Error(`never saw ${what}: ${runaway} (${this.activity()})`);
      if (performance.now() > deadline) throw new Error(`never saw ${what} in ${IDLE_BUDGET_MS} ms of real time (${this.activity()})`);
      await this.settle(1);
    }
    await this.idle();
  }

  private activity(): string {
    return [
      `${this.telegram.calls.length} Telegram calls`, `${this.imsg.calls.length} imsg calls`, `${scriptedSdk.events.length} CLI events`,
      `${scriptedSdk.queries.length} CLIs`, `${this.telegram.delivered.length + this.imsg.delivered.length} deliveries`, `${this.trace.length} trace events`,
    ].join(", ");
  }

  private ioOutstanding(): boolean {
    for (const [kind, n] of countResources()) {
      if (kind === "Immediate" || kind === "Timeout") continue;
      if (n > (this.baseline.get(kind) ?? 0)) return true;
    }
    return false;
  }

  /* ---------------- People write ---------------- */

  private note(m: Msg): Msg {
    this.sent.push(m);
    return m;
  }

  /** The owner writes in their Telegram DM. */
  telegramOwner(text: string, extra: Record<string, unknown> = {}): Msg {
    const u = this.tg.text(TG.ownerChat, OWNER.telegram, text, extra);
    return this.note({ channel: "telegram", id: String((u.message as { message_id: number }).message_id), chatId: String(TG.ownerChat.id), text, senderId: String(OWNER.telegram.id), senderName: "Olive", key: OWNER_KEY });
  }

  telegramStranger(text: string): Msg {
    const u = this.tg.text(TG.strangerChat, TG.stranger, text);
    return this.note({ channel: "telegram", id: String((u.message as { message_id: number }).message_id), chatId: String(TG.strangerChat.id), text, senderId: String(TG.stranger.id), senderName: "Mallory", stranger: true, key: rawSessionKey("telegram", String(TG.strangerChat.id)) });
  }

  /** Someone writes in a Telegram group; `mention` addresses the bot by @username. */
  telegramGroup(text: string, opts: { mention?: boolean; from?: TelegramUser; chat?: TelegramChat } = {}): Msg {
    const chat = opts.chat ?? TG.group;
    const from = opts.from ?? TG.friend;
    const body = opts.mention ? `@${BOT_INFO.username} ${text}` : text;
    const u = this.tg.text(chat, from, body);
    const allowlisted = chat.id === TG.group.id;
    return this.note({
      channel: "telegram", id: String((u.message as { message_id: number }).message_id), chatId: String(chat.id), text, senderId: String(from.id), senderName: from.first_name,
      isGroup: true, ...(opts.mention ? { isMentioned: true } : {}), ...(allowlisted ? {} : { stranger: true as const }), key: rawSessionKey("telegram", String(chat.id)),
    });
  }

  /** The owner writes in their iMessage DM (over iMessage unless `service` says otherwise). */
  imsgOwner(text: string, opts: { service?: string; attachments?: Parameters<FakeImsgCli["receive"]>[0]["attachments"]; chatGuid?: string } = {}): Msg {
    const chatGuid = opts.chatGuid ?? IM.ownerDm;
    const { guid } = this.imsg.receive({ chatGuid, sender: OWNER.imessage, senderName: "Olive", text, service: opts.service ?? "iMessage", ...(opts.attachments ? { attachments: opts.attachments } : {}) });
    const verified = (opts.service ?? "iMessage").startsWith("iMessage");
    return this.note({ channel: "imessage", id: guid, chatId: chatGuid, text, senderId: OWNER.imessage, senderName: "Olive", key: OWNER_KEY, ...(verified ? {} : { stranger: true as const }) });
  }

  imsgStranger(text: string): Msg {
    const { guid } = this.imsg.receive({ chatGuid: IM.strangerDm, sender: IM.stranger, senderName: "Mallory", text });
    return this.note({ channel: "imessage", id: guid, chatId: IM.strangerDm, text, senderId: IM.stranger, senderName: "Mallory", stranger: true, key: rawSessionKey("imessage", IM.strangerDm) });
  }

  /** Someone writes in an iMessage group (iMessage has no mentions: every group message addresses Tomo). */
  imsgGroup(text: string, opts: { sender?: string; service?: string; chatGuid?: string } = {}): Msg {
    const chatGuid = opts.chatGuid ?? IM.group;
    const sender = opts.sender ?? IM.friend;
    const { guid } = this.imsg.receive({ chatGuid, sender, senderName: sender === OWNER.imessage ? "Olive" : "Pat", text, service: opts.service ?? "iMessage", chatName: "Climbing crew" });
    const allowlisted = chatGuid === IM.group;
    return this.note({ channel: "imessage", id: guid, chatId: chatGuid, text, senderId: sender, senderName: "Pat", isGroup: true, isMentioned: true, ...(allowlisted ? {} : { stranger: true as const }), key: rawSessionKey("imessage", chatGuid) });
  }

  /* ---------------- What came out ---------------- */

  /** Every message that landed on either transport, in order per transport (Telegram first). */
  landed(): Landed[] {
    return [
      ...this.telegram.delivered.map((d) => ({ channel: "telegram" as const, id: String(d.messageId), chatId: d.chatId, text: d.text ?? "", kind: d.kind, world: this.clientWorld.get(d.client) ?? 0, ...(d.replyTo !== undefined ? { replyTo: String(d.replyTo) } : {}), ...(d.file ? { file: d.file } : {}) })),
      ...this.imsg.delivered.map((d) => ({ channel: "imessage" as const, id: d.guid, chatId: d.chatGuid, text: d.text ?? "", kind: d.file ? "file" : "text", world: d.world, ...(d.replyTo ? { replyTo: d.replyTo } : {}), ...(d.file ? { file: d.file } : {}) })),
    ];
  }

  /** The texts that landed in one chat. */
  textsIn(channel: ChannelName, chatId: string): string[] {
    return this.landed().filter((l) => l.channel === channel && l.chatId === chatId).map((l) => l.text);
  }

  /** The transcript of a session, as written (role and content). */
  transcript(key: string): Array<{ role: string; content: string }> {
    return diskStateOf(this.home, mockConfig.sessionsDir).transcripts.get(transcriptFileStem(key)) ?? [];
  }

  /** Every prompt a CLI took on `key`, oldest first. */
  prompts(key: string): string[] {
    return scriptedSdk.inputsOn(key).map((i) => i.text);
  }

  /** The system prompt each CLI on `key` was built with. */
  systemPrompts(key: string): string[] {
    return this.turns().filter((t) => t.key === key).map((t) => t.systemPrompt);
  }

  disk(): DiskState {
    return diskStateOf(this.home, mockConfig.sessionsDir);
  }

  /** The imsg watch cursor on disk (the last chat.db ROWID handled), or undefined. */
  imsgCursor(): number | undefined {
    const file = join(this.home, "data", "imessage", "imsg-watch-cursor.json");
    if (!existsSync(file)) return undefined;
    return (JSON.parse(readFileSync(file, "utf8")) as { lastRowId?: number }).lastRowId;
  }

  groupKey(channel: ChannelName): string { return GROUP_KEYS[channel]; }

  /** What the CLIs ran, as the ingress checker reads it. */
  turns(): TurnRecord[] {
    const calls = vi.mocked(sdkModule.query).mock.calls;
    const out: TurnRecord[] = [];
    scriptedSdk.queries.forEach((q, i) => {
      const world = [...this.worlds].reverse().find((w) => i >= w.queryFrom)?.n ?? 0;
      const options = calls[this.callsFrom + i]?.[0]?.options as { systemPrompt?: string | string[] | { prompt?: string | string[] } } | undefined;
      const sp = options?.systemPrompt;
      const raw = typeof sp === "object" && !Array.isArray(sp) ? sp?.prompt : sp;
      const systemPrompt = Array.isArray(raw) ? raw.join("\n") : raw ?? "";
      for (const t of q.turns) {
        const prompts = t.inputs.map((u) => q.inputs.find((x) => x.uuid === u)?.text ?? "");
        out.push({ n: t.n, world, key: q.key, query: i, prompts, end: t.end, systemPrompt });
      }
    });
    return out.sort((a, b) => a.n - b.n);
  }

  /** The run as the ingress checker reads it: what people sent, what the CLIs ran, what landed, what is on disk. */
  facts(): RunFacts {
    const deliveries: TraceEvent[] = this.landed().map((l) => ({ type: "deliver", world: l.world, chatId: l.chatId, text: l.text }));
    return {
      sent: this.sent,
      turns: this.turns(),
      trace: [...this.trace, ...deliveries],
      disk: this.disk(),
      divergence: [],
      rejections: this.rejections.filter((r) => !(r instanceof ProcessDied) && !/process died/.test(String((r as Error)?.message ?? r))),
    };
  }

  /** The ingress checker's violations over the whole run (docs/ingress-recovery-invariants.md). */
  check(opts: { final?: boolean } = { final: true }): string[] {
    const codes = checkIngress(this.facts(), opts);
    for (const code of codes) this.asserted.add(code);
    return codes;
  }

  /**
   * The journey asserts itself what each message got back: replies in its own
   * words, which the ingress checker cannot tie to a message (it reads
   * `re:<prompt>`), or no reply on purpose (NO_REPLY, a message not
   * addressed, a paused group). Its `lost:` codes are then not counted at the
   * end (`unaccounted`); every other code still is. `why` is for the reader.
   */
  repliesAssertedByJourney(why: string): void {
    this.unlinkedReplies = why.length > 0;
  }

  /**
   * What the checker finds at the end that no assertion of the journey took
   * up: a code the journey's own `check()` returned counts as taken up (it
   * asserted on it). Run for every journey by `withJourney`, so an unhandled
   * rejection or a doubled delivery is never left unseen.
   */
  unaccounted(): string[] {
    const taken = new Set(this.asserted);
    return checkIngress(this.facts(), { final: true }).filter((c) => !taken.has(c) && !(this.unlinkedReplies && c.startsWith("lost:")));
  }

  /** Idempotent. Kills every process still up (so a journey still running, a timed-out one, stops at its next step), then frees the home. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    live.delete(this);
    process.off("unhandledRejection", this.onRejection);
    for (const q of scriptedSdk.queries) q.freeze();
    for (const w of this.worlds) {
      if (!w.alive) continue;
      w.alive = false;
      this.telegram.kill(w.telegramClient);
      this.imsg.kill(w.n);
      // The parts too, as `kill` does: a channel still reading an attachment holds its handler, and would carry a dead journey's turn into the next test's record.
      for (const name of POISONED_PARTS) poison((w.parts as Record<string, object>)[name]!, name);
      poison(w.agent, "agent");
    }
    this.telegram.releaseDownloads();
    vi.clearAllTimers();
    vi.unstubAllGlobals();
    closeSharedTomoDbs();
    this.chatDb.close();
    rmSync(this.home, { recursive: true, force: true });
  }
}

/** Run `fn` on a fresh harness, booted, then hold the run to the ingress checker (`unaccounted`), and dispose of it whatever happens. */
export async function withJourney<T>(fn: (h: JourneyHarness) => Promise<T>, opts: JourneyOptions = {}): Promise<T> {
  const h = new JourneyHarness(opts);
  try {
    await h.boot();
    const result = await fn(h);
    expect(h.unaccounted(), "ingress violations no assertion of the journey took up (docs/ingress-recovery-invariants.md codes)").toEqual([]);
    return result;
  } finally {
    h.dispose();
  }
}

relaxDurabilityForTests();
