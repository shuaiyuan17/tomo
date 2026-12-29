import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TestRunner, expect, vi } from "vitest";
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

/**
 * Rounds of `settle` in which something still moved before `idle` calls the
 * run a runaway: far more than any journey needs to settle. A round spent only
 * waiting on a file request is not one of them: rounds spin at the event
 * loop's speed (4000 pass in about 150 ms with nothing to do), so counting
 * them would give a request a fraction of a second, which a loaded runner's
 * disk overshoots.
 */
export const IDLE_ROUNDS = 4000;
/** Real time `idle` and `until` may take outside a running test (no test timeout to stay inside). */
const IDLE_BUDGET_MS = 4_000;

/**
 * When `idle` and `until` give up, in `performance.now()` time: shortly before
 * the running test's own timeout, so their message (what still moved, what
 * I/O was out) is reported instead of vitest's bare timeout. How long the OS
 * takes over a request is the machine's load, so no tighter bound is the
 * harness's to set.
 */
function giveUpAt(): number {
  const test = TestRunner.getCurrentTest();
  const started = test?.result?.startTime;
  if (!test?.timeout || started === undefined) return performance.now() + IDLE_BUDGET_MS;
  // `startTime` is wall-clock ms read with vitest's own `Date.now` (the journeys fake `Date`, not `performance`).
  return started - performance.timeOrigin + test.timeout - Math.min(1_000, test.timeout / 4);
}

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

/**
 * The adapters' own durable steps and transport calls, where a run can kill
 * the process or fail the step (docs/channel-journeys.md, "Adapter points").
 * - `tg.call` / `im.call`: a request the channel sends (getUpdates, getMe,
 *   getFile, every send; watch.subscribe and unsubscribe, every send).
 *   Typing, read marks, chat actions and the command menu are not points:
 *   nothing durable rides on them.
 * - `tg.download`: a file download (Telegram's file URL).
 * - `tg.handover` / `im.handover`: the update or row is in hand, about to go
 *   to the agent; `tg.custody` / `im.custody`: the agent took it, the channel
 *   has not yet told its transport.
 * - `im.row`: imsg is about to stream a row to the process.
 * - `im.cursor`, `im.dedupe`: the watch cursor file, the GUID dedupe file,
 *   about to be written.
 * - `im.attachments`: a row's attachments about to be read.
 * - `tg.sent` / `im.sent`: a send answered, before the agent records it.
 */
export type AdapterPointKind =
  | "tg.call" | "tg.download" | "tg.handover" | "tg.custody" | "tg.sent"
  | "im.call" | "im.row" | "im.handover" | "im.custody" | "im.cursor" | "im.dedupe" | "im.attachments" | "im.sent";

export interface AdapterPoint { world: number; index: number; kind: AdapterPointKind; detail: string }

export const adapterPointLabel = (p: Pick<AdapterPoint, "world" | "index" | "kind" | "detail">): string => `w${p.world}#${p.index}:${p.kind}(${p.detail})`;

/**
 * What a run does at one point: `kill` the process just before it; `landed`
 * (a transport call only): the request reaches the provider and is carried
 * out, then the process dies before the answer; `fault`: the step fails once
 * (`adapterFaultOf` says how) and the process goes on.
 */
export type PointAction = "kill" | "landed" | "fault";

export interface PointPlan { world: number; index: number; action: PointAction }

/** The transport calls that are points (the rest carry nothing durable). */
const TG_POINT_METHODS = new Set(["getMe", "getUpdates", "getFile", "sendMessage", "sendPhoto", "sendDocument", "sendVoice", "sendSticker", "editMessageText", "editMessageCaption", "deleteMessage", "setMessageReaction"]);
const IM_POINT_METHODS = new Set(["watch.subscribe", "watch.unsubscribe", "send", "send.rich", "send.attachment", "send.sticker", "send.multipart"]);

/** Which points a fault can be injected at, and how it fails there. */
export function adapterFaultOf(p: Pick<AdapterPoint, "kind" | "detail">): string | undefined {
  if (p.kind === "tg.call" && p.detail === "getMe") return "Telegram does not answer for two minutes from the identity call on";
  if (p.kind === "tg.call" && p.detail.startsWith("getUpdates")) return "a network error";
  if (p.kind === "tg.call" && p.detail.startsWith("send")) return "the answer lost after the send went out";
  if (p.kind === "im.call" && p.detail === "watch.subscribe") return "the child dies";
  if (p.kind === "im.call" && p.detail.startsWith("send")) return "the child dies after the send went out";
  if (p.kind === "im.row") return "its service not yet in chat.db";
  if (p.kind === "im.cursor" || p.kind === "im.dedupe") return "the write fails";
  return undefined;
}

/** Stub the global `fetch`: Telegram file URLs go to the fake, anything else fails (no network in tests). */
function stubFetch(api: FakeTelegramApi, client: () => number | undefined): void {
  vi.stubGlobal("fetch", (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    return api.fetchFile(url, client());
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

  /** Adapter points reached, in order, while `recordPoints` is on (tests/helpers/adapter-runner.ts). */
  readonly points: AdapterPoint[] = [];
  recordPoints = false;
  /** The points a run acts at (at most one per world), by world and index among that world's points. */
  plans: PointPlan[] = [];
  /**
   * Every hand-over to the agent waits one macrotask first: admission that
   * awaits I/O, as production's can (the credential and permission brokers
   * run before the inbox takes it). The transport may move on meanwhile, which
   * is the window a channel that does not wait for custody loses a message in.
   */
  slowHandover = false;
  /** The imsg cursor on disk at each kill, stop and boot, in order: it must never move back. */
  readonly cursorSeen: Array<{ world: number; at: string; cursor: number | undefined }> = [];
  /** At each kill: updates Telegram was told it may forget, and imsg rows at or below the cursor on disk, that the inbox does not hold. */
  readonly ackedUnheld: Array<{ world: number; ids: string[] }> = [];

  private disposed = false;
  /** Per world, what its death resolves: a boot still waiting on `start()`, or a stop on `stop()`, returns. */
  private readonly deaths = new Map<number, { promise: Promise<"died">; resolve: () => void }>();

  private deathOf(world: number): Promise<"died"> {
    let d = this.deaths.get(world);
    if (!d) {
      let resolve!: () => void;
      const promise = new Promise<"died">((r) => { resolve = () => r("died"); });
      this.deaths.set(world, d = { promise, resolve });
    }
    return d.promise;
  }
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
    stubFetch(this.telegram, () => { const w = this.worlds.at(-1); return w?.alive ? w.telegramClient : undefined; });
    this.telegram.onCall = (call) => {
      const world = this.clientWorld.get(call.client);
      if (world === undefined || (call.method !== "download" && !TG_POINT_METHODS.has(call.method))) return undefined;
      const kind = call.method === "download" ? "tg.download" : "tg.call";
      const detail = call.method === "getUpdates" ? `getUpdates@${String(call.payload.offset ?? 0)}` : call.method;
      return this.transportHook(world, kind, detail, (fault) => {
        if (detail === "getMe") return { unreachableForMs: 120_000 };
        if (detail.startsWith("getUpdates")) return { network: "before" as const };
        return fault ? { network: "lostResponse" as const } : undefined;
      });
    };
    this.imsg.onCall = (call) => {
      if (!IM_POINT_METHODS.has(call.method)) return undefined;
      return this.transportHook(call.world, "im.call", call.method, () => (call.method === "watch.subscribe" ? "die" : "sentThenDie"));
    };
    this.imsg.onRow = (row, world) => {
      const action = this.reach("im.row", String(row.id), world);
      if (action === "kill") this.kill(`before row ${String(row.id)}`);
      return action === "fault" ? { serviceLate: true } : undefined;
    };
    process.on("unhandledRejection", this.onRejection);
  }

  /**
   * A transport call as a point: killed before it leaves (`kill`), carried out
   * and then killed before the answer (`landed`), or failed (`fault`).
   */
  private transportHook<F>(world: number, kind: AdapterPointKind, detail: string, faultOf: (fault: true) => F | undefined): { after?: () => void; fault?: F } | undefined {
    const action = this.reach(kind, detail, world);
    if (action === "kill") { this.kill(`before ${kind}(${detail})`); return undefined; }
    if (action === "landed") return { after: () => { this.kill(`after ${kind}(${detail}) was carried out`); } };
    if (action === "fault") { const fault = faultOf(true); return fault === undefined ? undefined : { fault }; }
    return undefined;
  }

  /** Record a point reached by `world` (default: the current one); what the plan does there, if this is its point. */
  reach(kind: AdapterPointKind, detail: string, world = this.worlds.at(-1)?.n ?? 0): PointAction | undefined {
    const w = this.worlds.find((x) => x.n === world);
    if (!this.recordPoints || !w?.alive) return undefined;
    const index = this.points.filter((p) => p.world === world).length;
    const point = { world, index, kind, detail };
    this.points.push(point);
    const plan = this.plans.find((p) => p.world === world && p.index === index);
    if (!plan) return undefined;
    // A send's fault is the delivery policy's to answer for (docs/turn-dispatch-invariants.md): the checker reads `:send(` for it.
    if (plan.action === "fault") this.trace.push({ type: "fault", world, point: `${adapterPointLabel(point)}${/^send/.test(detail) ? `:send(${detail})` : ""}` });
    return plan.action;
  }

  get current(): World {
    const w = this.worlds.at(-1);
    if (!w) throw new Error("no process has been started");
    return w;
  }

  get agent(): Agent { return this.current.agent; }

  /** Start a daemon process on the home and settle. `untilStarted`: move time while the start waits on a timer. */
  async boot(opts: { untilStarted?: boolean } = {}): Promise<World> {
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
    for (const channel of [telegram, imessage]) this.wrapHandlers(channel, world);
    this.wrapAdapterSteps(world);
    const rows = diskStateOf(this.home, mockConfig.sessionsDir).rows;
    this.trace.push({ type: "boot", world: n, replayed: rows.filter((r) => r.status !== "done").map((r) => r.msgId), rows: rows.map((r) => [r.msgId, r.status]) });
    this.cursorSeen.push({ world: n, at: "boot", cursor: this.imsgCursor() });
    // A process killed while it starts never finishes starting: the boot returns then.
    const died = this.deathOf(n);
    let settled = false;
    const starting = agent.start().then(() => "started" as const).finally(() => { settled = true; });
    starting.catch(() => {});
    // A start that waits on a timer (an identity call that never answers): time moves until it settles.
    if (opts.untilStarted) {
      for (let i = 0; i < 600 && !settled && world.alive; i++) {
        await this.idle();
        if (!settled && world.alive) await vi.advanceTimersByTimeAsync(1_000);
      }
    }
    const outcome = await Promise.race([starting, died]).catch((err: unknown) => {
      if (!world.alive) return "died" as const;
      throw err;
    });
    if (outcome === "died") return world;
    await this.idle();
    return world;
  }

  private wrapHandlers(channel: TelegramChannel | ImsgChannel, world: World): void {
    const tg = channel === world.telegram;
    const c = channel as unknown as { handlers: Array<(m: IncomingMessage) => Promise<boolean>> };
    c.handlers = c.handlers.map((handler) => async (m: IncomingMessage) => {
      if (this.slowHandover) await new Promise<void>((resolve) => { setImmediate(resolve); });
      if (this.reach(tg ? "tg.handover" : "im.handover", m.id, world.n) === "kill") {
        this.kill(`before hand-over of ${m.id}`);
        return await new Promise<boolean>(() => {});
      }
      const took = await handler(m);
      if (this.killAfterCustody?.(m) || this.reach(tg ? "tg.custody" : "im.custody", m.id, world.n) === "kill") {
        this.killAfterCustody = undefined;
        this.kill(`after custody of ${m.id}`);
        return await new Promise<boolean>(() => {});
      }
      return took;
    });
  }

  /**
   * The channels' own durable steps as points: the imsg cursor and dedupe
   * writes, the attachment reads, and each send's answer. Instances are
   * patched (the Agent reads `channel.send` at each call), so the production
   * code is unchanged. A dead world writes nothing more (`kill`).
   */
  private wrapAdapterSteps(world: World): void {
    const im = world.imessage as unknown as {
      rpc: { persistCursor: () => void; cursorStorePath: string | null; lastRowId: number };
      messageGuidDedupe: { persist: () => void; filePath: string | null };
      loadRowAttachments: (raw: unknown[], ...rest: unknown[]) => Promise<unknown>;
      send: (m: unknown) => Promise<unknown>;
    };
    const failingWrite = (target: { [k: string]: unknown }, field: string, write: () => void) => {
      // One failed write: the path points under a regular file, so the directory cannot be made (ENOTDIR).
      const blocker = join(this.home, "write-blocker");
      writeFileSync(blocker, "");
      const was = target[field];
      target[field] = join(blocker, "x.json");
      try { write(); } finally { target[field] = was; }
    };
    const persistCursor = im.rpc.persistCursor.bind(im.rpc);
    im.rpc.persistCursor = () => {
      if (!world.alive) return;
      const action = this.reach("im.cursor", String(im.rpc.lastRowId), world.n);
      if (action === "kill") { this.kill(`before the cursor write (${im.rpc.lastRowId})`); return; }
      if (action === "fault") { failingWrite(im.rpc as unknown as { [k: string]: unknown }, "cursorStorePath", persistCursor); return; }
      persistCursor();
    };
    const persistDedupe = im.messageGuidDedupe.persist.bind(im.messageGuidDedupe);
    im.messageGuidDedupe.persist = () => {
      if (!world.alive) return;
      const action = this.reach("im.dedupe", "", world.n);
      if (action === "kill") { this.kill("before the dedupe write"); return; }
      if (action === "fault") { failingWrite(im.messageGuidDedupe as unknown as { [k: string]: unknown }, "filePath", persistDedupe); return; }
      persistDedupe();
    };
    const loadAttachments = im.loadRowAttachments.bind(world.imessage);
    im.loadRowAttachments = async (raw, ...rest) => {
      if (raw.length > 0 && this.reach("im.attachments", String(raw.length), world.n) === "kill") {
        this.kill("before the attachments are read");
        return await new Promise(() => {});
      }
      return await loadAttachments(raw, ...rest);
    };
    for (const [channel, kind] of [[world.telegram, "tg.sent"], [world.imessage, "im.sent"]] as const) {
      const ch = channel as unknown as { send: (m: { chatId: string }) => Promise<unknown> };
      const send = ch.send.bind(channel);
      ch.send = async (m) => {
        const receipt = await send(m);
        if (this.reach(kind, m.chatId, world.n) === "kill") {
          this.kill(`after a send was answered (${m.chatId})`);
          return await new Promise(() => {});
        }
        return receipt;
      };
    }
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
    this.noteAckedUnheld(w.n);
    closeDb(w);
    for (const name of POISONED_PARTS) poison((w.parts as Record<string, object>)[name]!, name);
    poison(w.agent, "agent");
    this.trace.push({ type: "kill", world: w.n, at });
    this.deaths.get(w.n)?.resolve();
    this.cursorSeen.push({ world: w.n, at: "kill", cursor: this.imsgCursor() });
  }

  /**
   * What the transports were told the process took that the inbox does not
   * hold, at the moment it died: Telegram updates below the confirmed offset,
   * imsg rows at or below the cursor on disk. Only a person's message counts
   * (a stranger's is refused before the inbox, Tomo's own rows are its own).
   */
  private noteAckedUnheld(world: number): void {
    const held = new Set(this.disk().rows.map((r) => r.msgId));
    const cursor = this.imsgCursor() ?? 0;
    const ids = this.sent.filter((m) => !m.stranger && !held.has(m.id) && (m.channel === "telegram"
      ? this.telegram.isConfirmed(Number(m.id))
      : (this.chatDb.rowIdOf(m.id) ?? Infinity) <= cursor)).map((m) => m.id);
    if (ids.length > 0) this.ackedUnheld.push({ world, ids });
  }

  /** A clean `tomo stop`. */
  async stop(): Promise<void> {
    const w = this.worlds.at(-1);
    if (!w?.alive) return;
    const stopping = w.agent.stop();
    stopping.catch(() => {});
    await this.idle();
    // Killed while it stops (an adapter point inside the stop): the kill has done the rest.
    if (await Promise.race([stopping.then(() => "stopped" as const), this.deathOf(w.n)]) === "died") return;
    w.alive = false;
    this.telegram.kill(w.telegramClient);
    this.imsg.kill(w.n);
    closeDb(w);
    this.trace.push({ type: "stop", world: w.n });
    this.cursorSeen.push({ world: w.n, at: "stop", cursor: this.imsgCursor() });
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
   * Settle until nothing more happens: no transport call, CLI event or trace event in two rounds, and no file system request out. Throws, naming what still moved, when that never comes:
   * - after `IDLE_ROUNDS` rounds in which something moved (Tomo answering its own messages, a retry loop);
   * - with only a request of the world's out and nothing else moving, shortly before the test's own timeout (`giveUpAt`): a request the OS never finishes, or one slower than the test allows.
   * Blind spot: "no request out" is what `process.getActiveResourcesInfo()` lists, an experimental API that does not list every `fs/promises` request on every Node version. Work that is only file I/O, with nothing else moving (a channel reading and saving an attachment before it hands the message on), can look idle: wait for its outcome with `until`.
   */
  async idle(): Promise<void> {
    let last = "";
    let still = 0;
    let moved = 0;
    let rounds = 0;
    const began = performance.now();
    const end = giveUpAt();
    for (;;) {
      if (this.disposed) throw new Error("journey harness disposed while the journey still ran (it timed out or failed earlier)");
      await this.settle();
      rounds++;
      const runaway = this.telegram.runaway ?? this.imsg.runaway;
      if (runaway) throw new Error(`never went idle: ${runaway} (${this.activity()})`);
      const sig = this.activity();
      if (sig !== last) { moved++; still = 0; }
      else if (this.ioOutstanding()) still = 0;
      else if (++still >= 2) return;
      last = sig;
      if (moved >= IDLE_ROUNDS) throw this.notIdle(`${IDLE_ROUNDS} rounds in which something moved`, last);
      if (performance.now() >= end) throw this.notIdle(`${rounds} rounds, ${Math.round(performance.now() - began)} ms of real time, the test's time nearly up`, last);
    }
  }

  private notIdle(why: string, activity: string): Error {
    const io = this.ioOverBaseline();
    return new Error(`never went idle (${why}): ${activity}${io.length > 0 ? `; I/O still out: ${io.map(([k, n]) => `${k}×${n}`).join(", ")}` : ""}`);
  }

  /** Settle until `ready()` holds, then until idle. Throws, naming `what`, when it does not hold shortly before the test's own timeout. */
  async until(what: string, ready: () => boolean): Promise<void> {
    const began = performance.now();
    const end = giveUpAt();
    while (!ready()) {
      if (this.disposed) throw new Error("journey harness disposed while the journey still ran (it timed out or failed earlier)");
      const runaway = this.telegram.runaway ?? this.imsg.runaway;
      if (runaway) throw new Error(`never saw ${what}: ${runaway} (${this.activity()})`);
      if (performance.now() >= end) throw new Error(`never saw ${what} in ${Math.round(performance.now() - began)} ms of real time, the test's time nearly up (${this.activity()})`);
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
    return this.ioOverBaseline().length > 0;
  }

  /** Requests and handles out beyond those open when the harness was made (timers and immediates aside), by kind, as counts over that baseline. */
  private ioOverBaseline(): Array<[string, number]> {
    return [...countResources()]
      .filter(([kind]) => kind !== "Immediate" && kind !== "Timeout")
      .map(([kind, n]): [string, number] => [kind, n - (this.baseline.get(kind) ?? 0)])
      .filter(([, over]) => over > 0);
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
