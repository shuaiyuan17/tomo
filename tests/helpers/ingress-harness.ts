import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, normalize } from "node:path";
import { vi } from "vitest";
import * as sdkModule from "@anthropic-ai/claude-agent-sdk";
import { Agent } from "../../src/agent.js";
import type { AgentParts } from "../../src/agent/agent-parts.js";
import { DurableInbox } from "../../src/agent/durable-inbox.js";
import type { Channel, CommandHandler, IncomingMessage, MessageHandler, OutgoingMessage } from "../../src/channels/types.js";
import { closeSharedTomoDbs, openTomoDb, relaxDurabilityForTests, sharedTomoDb } from "../../src/db/index.js";
import { agentEnv, mockConfig } from "./agent-mocks.js";
import { agentInternals, resetConfig } from "./agent-harness.js";
import { scriptedSdk } from "./scripted-sdk.js";

/**
 * Crash and fault injection for the ingress and recovery path
 * (docs/ingress-recovery-invariants.md): the REAL Agent (dispatcher, inbox,
 * queue, turn runner, live sessions, replay) on a temp home, the scripted SDK
 * (scripted-sdk.ts) for the CLI, scripted channels whose custody (what the
 * provider still holds, what it was told was taken) outlives every process,
 * and a fake clock.
 *
 * A test file registers the module mocks, then imports this:
 *
 *   vi.mock("../src/config.js", async () => (await import("./helpers/agent-mocks.js")).configModuleMock());
 *   vi.mock("../src/workspace/index.js", async () => (await import("./helpers/agent-mocks.js")).workspaceModuleMock());
 *   vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());
 *   vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("./helpers/scripted-sdk.js")).scriptedSdkModuleMock());
 *
 * **A world** is one daemon process: an Agent built on the home, its channels,
 * its own SQLite connection (each world opens `tomo.db` under its own path
 * spelling, so `sharedTomoDb` gives it a connection of its own, as a new
 * process would have). **A kill** is that process's death, synchronous, at a
 * named point: its connection is closed (an open transaction rolls back), its
 * CLIs freeze (scripted-sdk `freeze()`: no frame, pull or transcript line
 * again), its channels go deaf and mute, its timers are dropped, and the parts
 * that write files throw from then on, so nothing the dead process still had
 * in flight reaches disk or a person. The next world reopens everything from
 * disk and runs the real recovery (`Agent.start`).
 *
 * **Points** are every place the path makes durable state or talks to the
 * outside, in the order a run reaches them: each durable inbox write (through
 * `DurableInbox`'s test seam `fault`, inside its transaction), each transcript
 * append and pending-notes write (wrapped on the world's `SessionStore`), each
 * channel acknowledgement (the provider told the message was taken), each
 * delivery to a person, and each prompt the CLI takes from Tomo (`pull`). A
 * run with no plan records them; a crash plan kills the world just before the
 * point with that index (a write inside a transaction rolls back with it); a
 * fault plan makes that one point fail and the world goes on.
 */

/** The instant every run starts at (with fake timers). */
const RUN_EPOCH = new Date("2026-12-25T23:00:00-08:00");

/** The owner, their handles, and the chats the scenarios use. */
export const OWNER_KEY = "dm:owner";
export const OWNER_IMSG = "+15550001111";
const OWNER_TG = "777";
const GROUP_TG = "-1001";
export const GROUP_KEY = `telegram:${GROUP_TG}`;
const STRANGER_IMSG = "+15559999999";

/** What a channel kind does with custody (src/channels): imsg redelivers what it was not told it took; Telegram confirms an update whatever the handler did. */
export type ChannelKind = "imessage" | "telegram";

export interface Msg {
  channel: ChannelKind;
  id: string;
  chatId: string;
  text: string;
  senderId?: string;
  senderName?: string;
  isGroup?: boolean;
  isMentioned?: boolean;
  images?: IncomingMessage["images"];
  documents?: IncomingMessage["documents"];
  /** Not the owner and not an allowlisted group: admission must refuse it, and nothing of it may be stored. */
  stranger?: true;
  /** The session key admission resolves it to. */
  key: string;
}

export function ownerMsg(id: string, text: string, channel: ChannelKind = "imessage"): Msg {
  const chatId = channel === "imessage" ? OWNER_IMSG : OWNER_TG;
  return { channel, id, chatId, text, senderId: chatId, senderName: "Owner", key: OWNER_KEY };
}

export function groupMsg(id: string, text: string, senderId = "888"): Msg {
  return { channel: "telegram", id, chatId: GROUP_TG, text, senderId, senderName: "Pat", isGroup: true, isMentioned: true, key: GROUP_KEY };
}

export function strangerMsg(id: string, text: string): Msg {
  return { channel: "imessage", id, chatId: STRANGER_IMSG, text, senderId: STRANGER_IMSG, senderName: "Stranger", stranger: true, key: `imessage:${STRANGER_IMSG}` };
}

function incoming(m: Msg): IncomingMessage {
  return {
    id: m.id,
    chatId: m.chatId,
    text: m.text,
    senderName: m.senderName ?? "Owner",
    ...(m.senderId ? { senderId: m.senderId } : {}),
    ...(m.isGroup ? { isGroup: true, chatTitle: "Pat's group" } : {}),
    ...(m.isMentioned ? { isMentioned: true } : {}),
    ...(m.images ? { images: m.images.map((i) => ({ ...i })) } : {}),
    ...(m.documents ? { documents: m.documents.map((d) => ({ ...d })) } : {}),
    timestamp: 1_800_000_000_000,
  };
}

/** The process this belongs to is dead: what it does from here reaches nothing. */
export class ProcessDied extends Error {
  constructor(what: string) {
    super(`process died: ${what}`);
    this.name = "ProcessDied";
  }
}

export type PointKind =
  | "inbox.accept" | "inbox.recorded" | "inbox.waiting" | "inbox.replay" | "inbox.start" | "inbox.selfRestart" | "inbox.replyGoingOut" | "inbox.done" | "inbox.cleanStop" | "inbox.wake"
  | "inbox.row" | "transcript" | "notes" | "ack" | "send" | "pull";

export interface Point { world: number; index: number; kind: PointKind; detail: string }

/** A point's label, stable across runs of one scenario. */
export const pointLabel = (p: Pick<Point, "world" | "index" | "kind" | "detail">): string => `w${p.world}#${p.index}:${p.kind}(${p.detail})`;

/** How an injected fault fails a point (`FaultPlan`). */
export type FaultKind = "ioerr" | "busy" | "full";

/** Kill world `world` before its point `at`, or before its first point of `kind`. */
export interface CrashPlan { world: number; at?: number; kind?: PointKind }
/** Fail the point at `at` (or the first of kind `on`), and the next `times - 1` points of the same kind in that world (a failure that persists). */
export interface FaultPlan { world: number; at?: number; on?: PointKind; kind: FaultKind; times?: number }

/** The provider's side of one channel: every message it was sent, and which it was told were taken. Outlives every world. */
class Source {
  readonly rows: Msg[] = [];
  readonly acked = new Set<string>();
  constructor(readonly name: ChannelKind) {}
  get redelivers(): boolean { return this.name === "imessage"; }
  unacked(): Msg[] { return this.rows.filter((m) => !this.acked.has(m.id)); }
}

export type TraceEvent =
  | { type: "boot"; world: number; replayed: string[]; rows: Array<[string, string]> }
  | { type: "kill"; world: number; at?: string }
  | { type: "stop"; world: number }
  | { type: "handoff"; world: number; id: string; outcome: "taken" | "refused" | "threw" }
  | { type: "ack"; world: number; id: string; durable: boolean }
  | { type: "deliver"; world: number; chatId: string; text: string }
  | { type: "fault"; world: number; point: string }
  /** `ids`: the messages on the key the cancel can account for (its open rows, and what the key's last turn took). */
  | { type: "ownerCancel"; world: number; key: string; what: string; ids: string[] };

/**
 * One world's channel: hands the provider's messages to the Agent and keeps
 * the custody outcome on the `Source`. imsg acknowledges (moves its cursor)
 * only after a hand-off that resolved true; Telegram's update is confirmed
 * whatever the handler did. Both deliver at `start()` every message the
 * provider was never told was taken.
 *
 * Not modelled (docs/ingress-recovery-invariants.md, "Harness fidelity"):
 * Telegram confirms at its next `getUpdates`, not at once, and confirms a
 * detached (voice) or chat-chained update before it reaches custody; imsg
 * gives up on a row that keeps failing for a reason other than storage only
 * after a time window too, where this gives up after three tries.
 */
class ScriptedChannel implements Channel {
  readonly name: ChannelKind;
  readonly redeliversUnacknowledged: boolean;
  private handler: MessageHandler | null = null;
  private commandHandler: CommandHandler | null = null;
  private ingesting = true;
  private deaf = false;
  /** imsg: a row whose hand-off failed for storage holds every later row until it is taken (`isStorageFailure`, imsg-rpc.ts). */
  private blocked = false;
  /** imsg: rows this process gave up on (its cursor moved past them). */
  private readonly givenUp = new Set<string>();
  private quiesceHold: Promise<void> | undefined;

  constructor(private readonly h: IngressHarness, private readonly world: World, private readonly source: Source) {
    this.name = source.name;
    this.redeliversUnacknowledged = source.redelivers;
  }

  onMessage(handler: MessageHandler): void { this.handler = handler; }
  onCommand(handler: CommandHandler): void { this.commandHandler = handler; }
  startTyping(): () => void { return () => {}; }

  async start(): Promise<void> {
    for (const m of this.source.unacked()) if (!this.source.acked.has(m.id)) await this.deliver(m);
  }

  closeIngestion(): void { this.ingesting = false; }
  /** Set by a test: the channel's quiesce rejects, as a channel that cannot settle its in-flight hand-offs does. */
  failQuiesce = false;
  async quiesce(): Promise<void> {
    await this.quiesceHold;
    if (this.failQuiesce) throw new Error("quiesce failed (injected)");
  }
  /** Hold `quiesce()` (a stop waits here) until the returned release is called. */
  holdQuiesce(): () => void {
    let release!: () => void;
    this.quiesceHold = new Promise<void>((resolve) => { release = resolve; });
    return () => { this.quiesceHold = undefined; release(); };
  }
  async teardown(): Promise<void> {}
  async stop(): Promise<void> { this.closeIngestion(); }

  /** The process died: nothing reaches the provider or a person from here. */
  freeze(): void { this.deaf = true; this.ingesting = false; }

  async send(msg: OutgoingMessage): Promise<void> {
    if (this.deaf) return new Promise<void>(() => {});
    if (this.h.point(this.world, "send", short(msg.text ?? "")) === "fault") throw new Error("send failed (injected)");
    this.h.trace.push({ type: "deliver", world: this.world.n, chatId: msg.chatId, text: msg.text ?? "" });
  }

  /**
   * Hand `m` over. imsg's failed hand-off halts its watch at that row and
   * resubscribes from it (`recoverFromGap`), so the row is tried again
   * before any later one; modelled as two immediate retries. A row that
   * failed for storage is never given up on: it blocks the rows after it,
   * and each later delivery tries the backlog again from it, in order.
   */
  async deliver(m: Msg, inFlight = false): Promise<void> {
    if (!this.blocked) {
      await this.deliverOne(m, inFlight);
      return;
    }
    for (const row of this.source.unacked()) {
      if (this.givenUp.has(row.id) || this.source.acked.has(row.id)) continue;
      await this.deliverOne(row, inFlight);
      if (this.blocked) return;
    }
  }

  private async deliverOne(m: Msg, inFlight: boolean): Promise<void> {
    let storage = false;
    for (let attempt = 0; attempt < (this.source.redelivers ? 3 : 1); attempt++) {
      if (this.deaf || (!this.ingesting && !inFlight) || !this.handler) return;
      let outcome: "taken" | "refused" | "threw";
      try {
        outcome = (await this.handler(incoming(m))) ? "taken" : "refused";
      } catch (err) {
        if (err instanceof ProcessDied || this.deaf) return;
        outcome = "threw";
        storage = isStorageFailure(err);
      }
      if (this.deaf) return;
      this.h.trace.push({ type: "handoff", world: this.world.n, id: m.id, outcome });
      if (outcome === "taken" || !this.source.redelivers) this.ack(m);
      if (outcome !== "threw") {
        this.blocked = false;
        return;
      }
    }
    if (!this.source.redelivers) return;
    if (storage) this.blocked = true;
    else this.givenUp.add(m.id);
  }

  private ack(m: Msg): void {
    if (this.source.acked.has(m.id)) return;
    try {
      if (this.h.point(this.world, "ack", m.id) === "fault") return;
    } catch (err) {
      if (err instanceof ProcessDied) return;
      throw err;
    }
    this.source.acked.add(m.id);
    this.h.trace.push({ type: "ack", world: this.world.n, id: m.id, durable: this.h.rowExists(this.world, m) });
  }

  async command(name: string, chatId: string, senderId: string): Promise<void> {
    if (this.deaf) return;
    await this.commandHandler?.(name, chatId, "Owner", undefined, senderId);
  }
}

/** What imsg counts as a storage failure, which it never gives up on (`isStorageFailure` in imsg-rpc.ts). */
function isStorageFailure(err: unknown): boolean {
  const { name, errcode } = (err ?? {}) as { name?: unknown; errcode?: unknown };
  return name === "InboxPersistError" || (typeof errcode === "number" && [5, 6, 7, 8, 10, 11, 13, 14, 26].includes(errcode & 0xff));
}

const short = (s: string): string => (s.length > 40 ? `${s.slice(0, 40)}…` : s).replace(/\n/g, " ");

/** One daemon process. */
export interface World {
  n: number;
  agent: Agent;
  parts: AgentParts;
  /** This world's spelling of the database path: its own connection. */
  dbPath: string;
  alive: boolean;
  channels: Map<ChannelKind, ScriptedChannel>;
  /** The CLIs it built: `scriptedSdk.queries` from this index on (to the next world's). */
  queryFrom: number;
}

/** Parts that write files or the database on their own, made to throw once their process is dead. Each is built per Agent (checked at boot). */
export const POISONED_PARTS = ["sessions", "inboxCustody", "inboundQueue", "inboundDispatcher", "inboxReplay", "interruptedWakes", "inboundTurns", "turnRunner", "liveSessionManager", "sessionQueue", "pendingNotesQueue", "deferredTurns", "backgroundTurns", "inboundTranscript"] as const;

export function poison(obj: object, label: string): void {
  const seen = new Set<string>();
  for (let p: object | null = obj; p && p !== Object.prototype; p = Object.getPrototypeOf(p) as object | null) {
    for (const name of Object.getOwnPropertyNames(p)) {
      if (name === "constructor" || seen.has(name)) continue;
      seen.add(name);
      const d = Object.getOwnPropertyDescriptor(p, name);
      if (!d || typeof d.value !== "function") continue;
      try {
        Object.defineProperty(obj, name, { value: () => { throw new ProcessDied(`${label}.${name}`); }, configurable: true, writable: true });
      } catch { /* a frozen member: left as it is */ }
    }
  }
}

export interface HarnessOptions {
  /** Config overrides on top of the harness's (inbox on, steering on, no settle window). */
  config?: Partial<typeof mockConfig>;
  crash?: CrashPlan[];
  fault?: FaultPlan;
  /** Called with each world once it is built, before `Agent.start`: a test reaches into it here (a read that fails). */
  onBoot?: (world: World) => void;
  /** Labels a dry run recorded, by `<world>#<index>`: a crash run that reaches another label there is not deterministic. */
  expected?: ReadonlyMap<string, string>;
}

/**
 * One run: a temp home, the provider's sources, the worlds built on it in
 * turn, and everything they did (`points`, `trace`).
 */
export class IngressHarness {
  readonly home: string;
  readonly points: Point[] = [];
  readonly trace: TraceEvent[] = [];
  readonly worlds: World[] = [];
  readonly sources = new Map<ChannelKind, Source>();
  /** Every message the scenario sent, in send order. */
  readonly sent: Msg[] = [];
  /** A crash run reached another point than the dry run did at the same index. */
  readonly divergence: string[] = [];
  private readonly counts = new Map<number, number>();
  private faultKind: { kind: PointKind; left: number } | undefined;
  private faultArmed = false;
  private readonly opts: HarnessOptions;
  private readonly rejections: unknown[] = [];
  private readonly onRejection = (reason: unknown) => { this.rejections.push(reason); };
  private readonly pending: Array<Promise<unknown>> = [];
  /** `query()` calls made before this run (the mock's record spans the file). */
  private readonly callsFrom = vi.mocked(sdkModule.query).mock.calls.length;

  constructor(opts: HarnessOptions = {}) {
    this.opts = opts;
    this.home = mkdtempSync(join(tmpdir(), "tomo-ingress-"));
    // Every run starts at the same instant: a prompt's time stamp is part of the points' labels.
    if (vi.isFakeTimers()) vi.setSystemTime(RUN_EPOCH);
    agentEnv.tmpDir = this.home;
    resetConfig({
      inbox: true,
      steering: true,
      imessageInboundSettleMs: 0,
      identities: [{ name: "owner", channels: { imessage: OWNER_IMSG, telegram: OWNER_TG }, replyPolicy: "last-active" }],
      channelAllowlists: { telegram: [GROUP_TG] },
      ...opts.config,
    });
    mkdirSync(mockConfig.sdkSessionsDir, { recursive: true });
    mkdirSync(join(this.home, "data"), { recursive: true });
    for (const name of ["imessage", "telegram"] as const) this.sources.set(name, new Source(name));
    scriptedSdk.reset();
    scriptedSdk.sessionsDir = mockConfig.sdkSessionsDir;
    const event = scriptedSdk.event.bind(scriptedSdk);
    scriptedSdk.event = (what: string) => {
      const pull = /^sdk(\d+):pull:([\s\S]*)$/.exec(what);
      if (pull) {
        const q = scriptedSdk.queries[Number(pull[1])];
        const world = q ? this.worldOfQuery(Number(pull[1])) : undefined;
        if (world?.alive && this.point(world, "pull", short(pull[2]!)) === "fault") q?.crash(1);
      }
      event(what);
    };
    process.on("unhandledRejection", this.onRejection);
  }

  get current(): World | undefined { return this.worlds.at(-1); }
  get dead(): boolean { return this.current?.alive !== true; }

  worldOfQuery(index: number): World | undefined {
    return [...this.worlds].reverse().find((w) => index >= w.queryFrom);
  }

  /**
   * A point is reached in `world`. Throws `ProcessDied` when the crash plan
   * says this is where the process dies (the world is killed first) and for
   * any point a dead world still reaches; answers "fault" when the fault
   * plan fails this point.
   */
  point(world: World, kind: PointKind, detail: string): "ok" | "fault" {
    if (!world.alive) throw new ProcessDied(`${kind} reached after death`);
    const index = this.counts.get(world.n) ?? 0;
    this.counts.set(world.n, index + 1);
    const p: Point = { world: world.n, index, kind, detail };
    this.points.push(p);
    const expected = this.opts.expected?.get(`${world.n}#${index}`);
    if (expected !== undefined && expected !== pointLabel(p)) this.divergence.push(`${pointLabel(p)} where the dry run had ${expected}`);
    if (this.opts.crash?.some((c) => c.world === world.n && (c.at === index || (c.at === undefined && c.kind === kind)))) {
      this.kill(pointLabel(p));
      throw new ProcessDied(pointLabel(p));
    }
    const f = this.opts.fault;
    if (f && f.world === world.n && !this.faultArmed && (f.at === undefined ? f.on === kind : f.at === index)) {
      this.faultArmed = true;
      this.faultKind = { kind, left: f.times ?? 1 };
    }
    if (this.faultKind && this.faultKind.kind === kind && this.faultKind.left > 0 && f?.world === world.n) {
      this.faultKind.left--;
      this.trace.push({ type: "fault", world: world.n, point: pointLabel(p) });
      return "fault";
    }
    return "ok";
  }

  /** A durable write's point: a fault fails it as SQLite or the disk would. */
  private writePoint(world: World, kind: PointKind, detail: string): void {
    if (this.point(world, kind, detail) === "ok") return;
    const kindOf = this.opts.fault?.kind ?? "ioerr";
    if (kind === "transcript" || kind === "notes") throw Object.assign(new Error("no space left on device (injected)"), { code: "ENOSPC" });
    const errcode = kindOf === "busy" ? 5 : kindOf === "full" ? 13 : 10;
    const text = kindOf === "busy" ? "database is locked" : kindOf === "full" ? "database or disk is full" : "disk I/O error";
    throw Object.assign(new Error(`${text} (injected)`), { code: "ERR_SQLITE_ERROR", errcode });
  }

  /** Is there an inbox row for `m` on disk, read through this world's connection? */
  rowExists(world: World, m: Msg): boolean {
    try {
      return sharedTomoDb(world.dbPath).get("SELECT 1 AS one FROM inbox WHERE id = ?", DurableInbox.idFor(m.channel, m.chatId, m.id)) !== undefined;
    } catch {
      return false;
    }
  }

  /** Start a new process on the home: reopen everything from disk and run recovery (`Agent.start`). */
  async boot(): Promise<World> {
    const n = this.worlds.length + 1;
    const dbPath = `${join(this.home, "data")}/${"./".repeat(n)}tomo.db`;
    mockConfig.dbPath = dbPath;
    const agent = new Agent();
    const parts = agentInternals(agent);
    const previous = this.worlds.at(-1);
    if (previous) {
      for (const name of POISONED_PARTS) {
        if ((parts as Record<string, unknown>)[name] === (previous.parts as Record<string, unknown>)[name]) throw new Error(`part ${name} is shared between processes; the harness cannot kill it`);
      }
    }
    const world: World = { n, agent, parts, dbPath, alive: true, channels: new Map(), queryFrom: scriptedSdk.queries.length };
    // Not ingress code, and each costs a run time on every boot or turn: the
    // tool-picture pruner's first sweep, and the usage ledger's row writes.
    parts.toolImages.start = () => {};
    (parts.usageLedger as unknown as { writeOne: () => Promise<void> }).writeOne = async () => {};
    this.worlds.push(world);
    // The same inbox the daemon opened (`openInbox`), with its writes made points. None opened
    // (the database could not be opened): none here either, as in the daemon.
    const custody = parts.inboxCustody as unknown as { inbox: DurableInbox | undefined };
    if (custody.inbox) {
      custody.inbox.close();
      custody.inbox = new DurableInbox({
        dbPath,
        legacyPath: join(this.home, "data", "inbox.jsonl"),
        fault: (write, ids) => {
          this.writePoint(world, `inbox.${write}`, ids.map(idOfRow).join(","));
          multiRow = ids.length > 1;
        },
      });
      // A write of several rows is several statements: a point after each (`inbox.row`), so a
      // crash or a failing statement can land between them. Inside its transaction either rolls
      // back the rows before it.
      let multiRow = false;
      const db = sharedTomoDb(dbPath);
      const run = db.run.bind(db);
      db.run = (sql, ...params) => {
        const changes = run(sql, ...params);
        const id = params.find((p): p is string => typeof p === "string" && p.startsWith("[\""));
        if (multiRow && /^\s*(UPDATE|INSERT INTO) inbox\b/.test(sql) && id !== undefined) this.writePoint(world, "inbox.row", idOfRow(id));
        return changes;
      };
    }
    const sessions = parts.sessions;
    const append = sessions.append.bind(sessions);
    sessions.append = (key, rec) => {
      this.writePoint(world, "transcript", `${key}:${rec.role}:${short(typeof rec.content === "string" ? rec.content : "")}`);
      append(key, rec);
    };
    const setNotes = sessions.setPendingNotes.bind(sessions);
    sessions.setPendingNotes = (key, notes) => { this.writePoint(world, "notes", `${key}:${notes.length}`); setNotes(key, notes); };
    const setNotesWith = sessions.setPendingNotesWith.bind(sessions);
    sessions.setPendingNotesWith = (key, notes, also) => { this.writePoint(world, "notes", `${key}:${notes.length}`); setNotesWith(key, notes, also); };
    for (const source of this.sources.values()) {
      const ch = new ScriptedChannel(this, world, source);
      world.channels.set(source.name, ch);
      agent.addChannel(ch);
    }
    this.opts.onBoot?.(world);
    const onDisk = readRows(dbPath);
    const replayed = onDisk.filter((r) => r.status !== "done").map((r) => r.msgId);
    this.trace.push({ type: "boot", world: n, replayed, rows: onDisk.map((r) => [r.msgId, r.status]) });
    try {
      await agent.start();
    } catch (err) {
      if (!(err instanceof ProcessDied) && world.alive) {
        // The daemon exits on a failed start.
        this.kill("start failed");
        throw err;
      }
    }
    await this.quiesce();
    return world;
  }

  /** The current process dies now. */
  kill(at?: string): void {
    const w = this.current;
    if (!w?.alive) return;
    w.alive = false;
    for (const q of scriptedSdk.queries.slice(w.queryFrom)) q.freeze();
    scriptedSdk.gates = new (scriptedSdk.gates.constructor as new () => typeof scriptedSdk.gates)();
    // Scripts were the dead process's turns: the next process's turns answer plainly.
    scriptedSdk.dropScripts();
    // Dropping the dead process's timers also puts a faked clock back at the
    // real time it was installed at; the next process must wake at the run's
    // own time, or how old a message is would depend on when the test ran.
    const clock = Date.now();
    vi.clearAllTimers();
    if (vi.isFakeTimers()) vi.setSystemTime(clock);
    for (const ch of w.channels.values()) ch.freeze();
    closeDb(w);
    for (const name of POISONED_PARTS) poison((w.parts as Record<string, object>)[name]!, name);
    poison(w.agent, "agent");
    this.trace.push({ type: "kill", world: w.n, ...(at ? { at } : {}) });
  }

  /** A clean `tomo stop` of the current process. */
  async stop(): Promise<void> {
    const w = this.current;
    if (!w?.alive) return;
    const stopping = w.agent.stop().catch((err: unknown) => { if (!(err instanceof ProcessDied)) throw err; });
    await this.quiesce();
    await stopping;
    if (!w.alive) return;
    w.alive = false;
    for (const ch of w.channels.values()) ch.freeze();
    closeDb(w);
    this.trace.push({ type: "stop", world: w.n });
  }

  /** The person sends `m`: the provider has it from now on, and a live process's channel hands it over. Settles after. */
  async send(m: Msg): Promise<void> {
    this.sent.push(m);
    this.sources.get(m.channel)!.rows.push(m);
    const ch = this.current?.alive ? this.current.channels.get(m.channel) : undefined;
    if (ch) await ch.deliver(m);
    await this.quiesce();
  }

  /**
   * A hand-off the channel began before its ingestion closed, landing now
   * (during `Agent.stop`): the agent must refuse it or keep it.
   */
  async sendInFlight(m: Msg): Promise<void> {
    this.sent.push(m);
    this.sources.get(m.channel)!.rows.push(m);
    const ch = this.current?.alive ? this.current.channels.get(m.channel) : undefined;
    if (ch) await ch.deliver(m, true);
    await this.quiesce();
  }

  /** The provider sends again everything it was not told was taken (imsg's gap recovery, Telegram's unconfirmed updates). */
  async redeliver(channel: ChannelKind): Promise<void> {
    const ch = this.current?.alive ? this.current.channels.get(channel) : undefined;
    if (!ch) return;
    const source = this.sources.get(channel)!;
    for (const m of source.unacked()) if (!source.acked.has(m.id)) await ch.deliver(m);
    await this.quiesce();
  }

  /** The provider sends `m` again although it was told it was taken (Telegram after a lost offset, imsg after a cursor reset). */
  async duplicate(m: Msg): Promise<void> {
    const ch = this.current?.alive ? this.current.channels.get(m.channel) : undefined;
    if (ch) await ch.deliver(m);
    await this.quiesce();
  }

  /** A cron job's fire into the agent (the scheduler's call), left running. */
  cron(key: string, text: string): void {
    const w = this.current;
    if (!w?.alive) return;
    this.pending.push(w.agent.handleCronMessage(text, key).catch(() => false));
  }

  /** What a cancel on `key` now can account for: messages with an open inbox row, and those the key's last turn took. */
  private cancellable(w: World, key: string): string[] {
    const onKey = this.sent.filter((m) => m.key === key);
    const open = new Set(readRows(w.dbPath).filter((r) => r.status !== "done").map((r) => r.msgId));
    const last = this.turns().filter((t) => t.key === key).at(-1);
    const took = (m: Msg) => last?.prompts.some((p) => p.includes(m.text)) === true;
    return onKey.filter((m) => open.has(m.id) || took(m)).map((m) => m.id);
  }

  /** The owner presses Stop on `key`. */
  stopTurn(key: string): void {
    const w = this.current;
    if (!w?.alive) return;
    this.trace.push({ type: "ownerCancel", world: w.n, key, what: "stop", ids: this.cancellable(w, key) });
    this.pending.push(w.agent.stopTurn(key).catch(() => undefined));
  }

  /** The owner sends `/new` from their iMessage DM. */
  newSession(): void {
    const w = this.current;
    if (!w?.alive) return;
    this.trace.push({ type: "ownerCancel", world: w.n, key: OWNER_KEY, what: "new", ids: this.cancellable(w, OWNER_KEY) });
    this.pending.push(w.channels.get("imessage")!.command("new", OWNER_IMSG, OWNER_IMSG).catch(() => undefined));
  }

  /** The owner sends `/rewind` (one turn back) from their iMessage DM. */
  rewind(): void {
    const w = this.current;
    if (!w?.alive) return;
    this.trace.push({ type: "ownerCancel", world: w.n, key: OWNER_KEY, what: "rewind", ids: this.cancellable(w, OWNER_KEY) });
    this.pending.push(w.channels.get("imessage")!.command("rewind", OWNER_IMSG, OWNER_IMSG).catch(() => undefined));
  }

  /** `Agent.beginShutdown` alone: the signal handler's first, synchronous step. */
  beginShutdown(): void {
    if (this.current?.alive) this.current.agent.beginShutdown();
  }

  /** Graceful shutdown started and left running (`Agent.stop`), for a race. */
  startStop(): void {
    const w = this.current;
    if (!w?.alive) return;
    this.pending.push(w.agent.stop().then(() => {
      if (!w.alive) return;
      w.alive = false;
      for (const ch of w.channels.values()) ch.freeze();
      closeDb(w);
      this.trace.push({ type: "stop", world: w.n });
    }, () => undefined));
  }

  /** Time passes for the live process (its timers fire), then it settles. */
  async advance(ms: number): Promise<void> {
    await vi.advanceTimersByTimeAsync(ms);
    await this.quiesce();
  }

  /** Let every promise chain run to rest: real macrotask turns, no time passes. */
  async settle(rounds = 10): Promise<void> {
    for (let i = 0; i < rounds; i++) await new Promise<void>((resolve) => { setImmediate(resolve); });
  }

  /**
   * Settle until nothing more happens: no point, trace event or SDK event in
   * two rounds, and no file system request of the process still out (an
   * async fs call outlasts a few event-loop turns on a loaded machine, and a
   * run that stopped waiting for it would not be deterministic).
   */
  async quiesce(): Promise<void> {
    let last = "";
    let still = 0;
    for (let i = 0; i < 4000 && still < 2; i++) {
      await this.settle(3);
      const sig = `${this.points.length}/${this.trace.length}/${scriptedSdk.events.length}`;
      const busy = this.ioOutstanding();
      still = sig === last && !busy ? still + 1 : 0;
      last = sig;
    }
  }

  /** Kinds of libuv request or handle open when the run began, by count: more of any now is I/O of the run's still out. */
  private readonly baseline = countResources();

  private ioOutstanding(): boolean {
    for (const [kind, n] of countResources()) {
      if (kind === "Immediate" || kind === "Timeout") continue;
      if (n > (this.baseline.get(kind) ?? 0)) return true;
    }
    return false;
  }

  /** Unhandled rejections that were not a dead process's. */
  liveRejections(): unknown[] {
    return this.rejections.filter((r) => !(r instanceof ProcessDied) && !/process died/.test(String((r as Error)?.message ?? r)));
  }

  /** Drop the home and every connection. Call once, when the run is over. */
  dispose(): void {
    process.off("unhandledRejection", this.onRejection);
    // A CLI still open writes into the home about to go.
    for (const q of scriptedSdk.queries) q.freeze();
    closeSharedTomoDbs();
    rmSync(this.home, { recursive: true, force: true });
  }

  /** What is on disk now (read with a connection of its own). */
  disk(): DiskState {
    return diskStateOf(this.home, mockConfig.sessionsDir);
  }

  /** What the CLIs ran: every turn, the world whose CLI ran it, its session key, the prompt each message it took carried. */
  turns(): TurnRecord[] {
    const calls = vi.mocked(sdkModule.query).mock.calls;
    const out: TurnRecord[] = [];
    scriptedSdk.queries.forEach((q, i) => {
      const world = this.worldOfQuery(i)?.n ?? 0;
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
}

export interface TurnRecord {
  /** The CLI turn's number, in the order turns started across every CLI. */
  n: number;
  world: number;
  key: string;
  query: number;
  /** The prompt of each message the turn took (the first started it). */
  prompts: string[];
  end?: string;
  systemPrompt: string;
}

interface Row { id: string; msgId: string; status: string; record: string | null }

export interface DiskState {
  rows: Row[];
  notes: Array<{ key: string; note: string }>;
  /** By transcript file stem. */
  transcripts: Map<string, Array<{ role: string; content: string }>>;
}

/** What is on disk under `home` now: inbox rows, pending notes, transcripts (read with a connection of its own). */
export function diskStateOf(home: string, sessionsDir: string): DiskState {
  const dbPath = join(home, "data", "tomo.db");
  const rows = readRows(dbPath);
  const notes: Array<{ key: string; note: string }> = [];
  if (existsSync(dbPath)) {
    try {
      const db = openTomoDb(dbPath, { readOnly: true });
      try {
        for (const r of db.all<{ session_key: string; note: string }>("SELECT session_key, note FROM pending_notes ORDER BY session_key, position")) notes.push({ key: r.session_key, note: r.note });
      } finally { db.close(); }
    } catch { /* unreadable: no notes to show */ }
  }
  const transcripts = new Map<string, Array<{ role: string; content: string }>>();
  if (existsSync(sessionsDir)) {
    for (const f of readdirSync(sessionsDir)) {
      if (!f.endsWith(".jsonl") || f.startsWith("_")) continue;
      const lines = readFileSync(join(sessionsDir, f), "utf8").split("\n").filter(Boolean);
      transcripts.set(f.slice(0, -".jsonl".length), lines.flatMap((l) => {
        try {
          const r = JSON.parse(l) as { role?: string; content?: unknown };
          return [{ role: String(r.role), content: typeof r.content === "string" ? r.content : JSON.stringify(r.content) }];
        } catch { return []; }
      }));
    }
  }
  return { rows, notes, transcripts };
}

/**
 * Close the process's connection and make it throw `ProcessDied` from then
 * on, so a dead process's late write is told apart from a live one's
 * "database is not open" (which `liveRejections` reports).
 */
export function closeDb(w: Pick<World, "dbPath">): void {
  let db: ReturnType<typeof sharedTomoDb>;
  try { db = sharedTomoDb(w.dbPath); } catch { return; }
  db.close();
  for (let p: object | null = db; p && p !== Object.prototype; p = Object.getPrototypeOf(p) as object | null) {
    for (const name of Object.getOwnPropertyNames(p)) {
      if (name === "constructor" || name === "close" || typeof (db as unknown as Record<string, unknown>)[name] !== "function") continue;
      Object.defineProperty(db, name, { value: () => { throw new ProcessDied(`db.${name}`); }, configurable: true, writable: true });
    }
  }
}

export function countResources(): Map<string, number> {
  const out = new Map<string, number>();
  for (const r of process.getActiveResourcesInfo()) out.set(r, (out.get(r) ?? 0) + 1);
  return out;
}

/** The provider message id inside an inbox row id (`DurableInbox.idFor`). */
function idOfRow(id: string): string {
  try {
    const parts = JSON.parse(id) as string[];
    return parts[2] ?? id;
  } catch { return id; }
}

function readRows(dbPath: string): Row[] {
  const file = normalize(dbPath);
  if (!existsSync(file)) return [];
  let db: ReturnType<typeof openTomoDb>;
  try {
    db = openTomoDb(file, { readOnly: true });
  } catch {
    return [];
  }
  try {
    return db.all<{ id: string; status: string; record: string | null }>("SELECT id, status, record FROM inbox ORDER BY seq").map((r) => ({ ...r, msgId: idOfRow(r.id) }));
  } catch {
    return [];
  } finally { db.close(); }
}

relaxDurabilityForTests();
