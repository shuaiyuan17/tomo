import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, vi } from "vitest";
import { config } from "../../src/config.js";
import { LiveSession } from "../../src/agent/live-session.js";
import { LiveSessionManager } from "../../src/agent/live-session-manager.js";
import { STEER_MERGED, SteerDeclinedError, TurnInterruptedError } from "../../src/agent/sdk-result.js";
import { SHUTDOWN_NOT_PROCESSED } from "../../src/agent/block-transcript.js";
import type { ClaudeOpenRequest, ClaudeSessionRuntime } from "../../src/agent/claude-runtime.js";
import type { RunWithRetryRequest } from "../../src/agent/turn-runner.js";
import type { ReplyContext } from "../../src/agent/turn-request.js";
import type { StopOutcome } from "../../src/runtime/session.js";
import type { UsageSource } from "../../src/usage/ledger.js";
import { replyTo, scriptedSdk, type FakeTurn, type ScriptedSdk } from "./scripted-sdk.js";
import { traceHarness } from "./turn-trace.js";

/**
 * The real `LiveSessionManager` over the real `LiveSession`, on the scripted
 * SDK (scripted-sdk.ts). The test plays the TurnRunner: `send` / `steer` hand
 * the manager a `RunWithRetryRequest` whose callbacks record what the turn
 * did (blocks delivered, hand-off, shutdown, rewind) on a `TurnHandle`.
 *
 * The test file registers the module mocks first (see turn-harness-mocks.ts),
 * then imports this. Timers are fake (`useTurnClock`); `settle()` lets every
 * promise chain run to rest on real `setImmediate` turns, never real time.
 *
 * Gates, besides the script's own and the fake SDK's (`sdk.pull`,
 * `sdk.contextUsage`, `sdk.mcpStatus`, `sdk.interrupt`, `sdk.childExit`):
 * - `build.mcp`: `buildExternalMcpServers`, the session build's first await;
 * - `build.baseline`: `getUsageBaseline` on a resume, its second;
 * - `sink.block`: inside every request's `onBlock`, after the block counts as
 *   shipped and before it counts as delivered.
 */

type Outcome =
  | { kind: "resolved"; value: string }
  | { kind: "rejected"; error: Error };

/** One request handed to the manager, and everything its callbacks saw. */
interface TurnHandle {
  id: string;
  key: string;
  prompt: string;
  steer: boolean;
  /** Blocks `onBlock` was called with, in order (shipped: the call began). */
  shipped: string[];
  /** Blocks whose `onBlock` returned (delivered to the chat). */
  delivered: string[];
  abandoned: number;
  promptHandedOff: number;
  /** A web steer joined a running turn (`onJoined`), echoed or batched. */
  joined: boolean;
  /** Joined on the CLI's word that it took it (`onJoined`'s `echoed`), not assumed from a batch. */
  joinedEchoed: boolean;
  /** A web steer reached the SDK's input queue (`onHandedOff`). */
  steerHandedOff: boolean;
  /** The CLI folded this steer into the running turn (`onFolded`, any steer). */
  folded: boolean;
  shutdownInterrupted: boolean;
  flushedOnShutdown: number;
  rewound: boolean;
  /** Blocks handed to `onBlock` after the request had settled. */
  lateBlocks: string[];
  /** How many CLIs had been built when the request was dispatched. */
  dispatchedAt: number;
  replyContext: ReplyContext;
  outcome?: Outcome;
  done: Promise<Outcome>;
}

/** One Stop the test pressed through `h.stop()`, and what stood at that moment. */
interface StopRecord {
  key: string;
  /** What stopTurn answered (undefined until it does). */
  outcome?: StopOutcome;
  /** The answer was `stopped`. */
  ok?: boolean;
  /** The request the session held as its turn's owner when Stop was pressed. */
  target?: string;
  /** No CLI turn had taken the target's prompt yet. */
  beforePull: boolean;
  /** The target's message was still in Tomo's input queue (the SDK had not pulled it): Stop takes it back, with no interrupt. */
  queued: boolean;
  /** The target's latest CLI turn had already ended with a result (one resent after a refused login starts another). */
  afterResult: boolean;
  /** The CLI turn running when the interrupt was sent (0: none), once it was sent. */
  interruptedTurn?: number;
  /** Which of its CLI's interrupts was this Stop's (`FakeQuery.interrupts`): `interruptsEnded` says what it ended once answered, read when checked. */
  interruptIndex?: number;
  /** Stop asked the CLI to cancel the target's message (`cancelAsyncMessage`). */
  cancelAsked?: boolean;
  /** A cancel or interrupt this Stop sent was rejected unanswered as the query ended (`FakeQuery.lostControls`). */
  lost?: boolean;
  /** The CLI Stop was sent to (`FakeQuery.n`; -1: none built). */
  cli: number;
  /** The target's turn ended with a result after Stop was pressed and before it answered (its interrupt held meanwhile). */
  resultBeforeAnswer?: boolean;
}

/** The unowned-turn target of one turn no request started (a turn the CLI started itself), with `unowned: true`. */
interface UnownedHandle {
  id: string;
  key: string;
  shipped: string[];
  outcome?: Outcome;
}

/** One session the runtime opened: what the manager asked it to resume or create. */
interface OpenRecord { key: string; resumeId?: string; plannedId?: string }

interface SendOptions {
  key?: string;
  /** A web steer: it may join only an interactive turn, and counts as handed off once queued (TurnRunner's steerJoinHooks). */
  web?: boolean;
  interactive?: boolean;
  /** Whose turn it is (`ReplyContext.usage.source`, as its caller sets it): the owner's message by default. */
  from?: UsageSource;
  /** `silentDelivery`: its blocks are not the interactive reply (a background report's turn). */
  silent?: boolean;
  /** More of the request, as a caller would set it (a memory-change note, attachments). */
  request?: Pick<RunWithRetryRequest, "contextNote" | "images">;
}

type Deps = ConstructorParameters<typeof LiveSessionManager>[0];

/** The key most tests run on: the owner's DM. */
export const OWNER = "dm:owner";

export interface TurnHarness {
  manager: LiveSessionManager;
  sdk: ScriptedSdk;
  deps: Deps;
  handles: TurnHandle[];
  /** The unowned-turn targets the sessions claimed (only with `unowned: true`; else a turn no request started reaches none). */
  unowned: UnownedHandle[];
  /** The registry's SDK id per key, as the manager stored it. */
  links: Map<string, string>;
  /** Keys handleTurnComplete was called for, in order. */
  completions: string[];
  /** Sessions the runtime opened, and `prepareResume` calls (resume ids), in order. */
  opens: OpenRecord[];
  prepared: string[];
  stops: StopRecord[];
  /** Keys a task's stop-for-good marked (`stopTurnsForGood`, I2): their turns end stopped with no Stop's answer. */
  stoppedForGood: Set<string>;
  /** Each `updateStats` call (what `turn.stats` publishes), with the result object it read. */
  stats: Array<{ key: string; result: object }>;
  send(prompt: string, opts?: SendOptions): TurnHandle;
  steer(prompt: string, opts?: SendOptions): TurnHandle;
  /** Press Stop on the key's running turn (`stopTurn`), recording what it landed on. */
  stop(key?: string): Promise<boolean>;
  /** The LiveSession the manager holds for a key (undefined before the first build). */
  session(key?: string): LiveSession | undefined;
  settle(): Promise<void>;
}

/** Fake timers for everything but `setImmediate`, which `settle()` uses to let promise chains run. */
export function useTurnClock(): void {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
}

/**
 * A fresh SDK sessions dir for each test (compact triggers are looked for
 * there): call in `beforeEach`, and the returned cleanup in `afterEach`.
 */
export function freshSessionsDir(): () => void {
  const dir = mkdtempSync(join(tmpdir(), "tomo-turn-harness-"));
  config.sdkSessionsDir = dir;
  return () => { rmSync(dir, { recursive: true, force: true }); };
}

/** Let every queued promise chain run to rest: a few real macrotask turns, no time passes. */
async function settle(rounds = 12): Promise<void> {
  for (let i = 0; i < rounds; i++) await new Promise<void>((resolve) => { setImmediate(resolve); });
}

/**
 * A ClaudeSessionRuntime that opens the real LiveSession with the settings
 * ClaudeRuntime passes, and of sdkOptions' only what the fake reads: the
 * resume or planned id, replays when steering is on, and
 * CLAUDE_CODE_EAGER_FLUSH, which sdkOptions sets on every CLI (the session
 * probe pins it), unless `eagerFlush` is off.
 */
function scriptedRuntime(timeoutMs: number, steering: boolean, eagerFlush: boolean, opens: OpenRecord[], prepared: string[]): ClaudeSessionRuntime {
  return {
    name: "claude",
    prepareResume: ({ resumeId }) => { prepared.push(resumeId); scriptedSdk.event(`prepare:${resumeId}`); },
    open(request: ClaudeOpenRequest): LiveSession {
      request.onModel("test-model");
      scriptedSdk.event(`open:${request.key}:${request.resumeId ?? "-"}:${request.plannedId ?? "-"}`);
      opens.push({ key: request.key, ...(request.resumeId ? { resumeId: request.resumeId } : {}), ...(request.plannedId ? { plannedId: request.plannedId } : {}) });
      const options = {
        env: { TOMO_SESSION_KEY: request.key, ...(eagerFlush ? { CLAUDE_CODE_EAGER_FLUSH: "1" } : {}) },
        ...(request.resumeId ? { resume: request.resumeId } : request.plannedId ? { sessionId: request.plannedId } : {}),
        ...(steering ? { extraArgs: { "replay-user-messages": null } } : {}),
      };
      return new LiveSession(options as never, request.key, request.unownedTurnRequest, {
        timeoutMs,
        onInit: request.onInit,
        onMcpStatus: request.onMcpStatus,
        onInformational: request.onInformational,
        onToolResult: request.onToolResult,
        onMcpAuthError: request.onMcpAuthError,
        ...(request.resumeId ? { resumeFrom: { sdkSessionId: request.resumeId, baseline: request.resumeBaseline } } : {}),
      });
    },
  };
}

/**
 * `unowned`: a turn no request started (one the CLI started itself) goes to a
 * recorded unowned-turn target (`h.unowned`), as the owner's DM does in
 * production; without it such a turn has none, as a key with no delivery target.
 * `eagerFlush: false`: the CLIs run without CLAUDE_CODE_EAGER_FLUSH, and write
 * a turn's message only at its next model frame.
 */
export function createTurnHarness(options: { deps?: Partial<Deps>; timeoutMs?: number; steering?: boolean; unowned?: boolean; eagerFlush?: boolean } = {}): TurnHarness {
  const sdk = scriptedSdk;
  sdk.sessionsDir = config.sdkSessionsDir;
  const links = new Map<string, string>();
  const completions: string[] = [];
  const handles: TurnHandle[] = [];
  const unowned: UnownedHandle[] = [];
  const opens: OpenRecord[] = [];
  const prepared: string[] = [];
  const stops: StopRecord[] = [];
  const stats: Array<{ key: string; result: object }> = [];
  const deps: Deps = {
    buildIdentityPrompt: () => "prompt",
    getSdkSessionId: (key: string) => links.get(key),
    setSdkSessionId: (key: string, id: string) => { sdk.event(`link:${key}:${id}`); links.set(key, id); },
    clearSdkSessionId: (key: string) => { sdk.event(`unlink:${key}`); links.delete(key); },
    getUsageBaseline: async () => { await sdk.gates.pass("build.baseline"); return undefined; },
    updateStats: (key, result) => { sdk.event(`stats:${key}`); stats.push({ key, result }); },
    getSessionMessages: () => [],
    getModelOverride: () => undefined,
    createInternalMcpServer: () => ({} as ReturnType<Deps["createInternalMcpServer"]>),
    buildExternalMcpServers: async () => { await sdk.gates.pass("build.mcp"); return {}; },
    buildGroupContext: () => undefined,
    isOwnAudienceTurn: () => true,
    scopedCallerKey: (key: string) => key,
    handleMcpElicitation: async () => ({ action: "decline" as const }),
    createUnownedTurnRequest: (key: string) => {
      if (!options.unowned) return undefined;
      const u: UnownedHandle = { id: `U${unowned.length + 1}`, key, shipped: [] };
      unowned.push(u);
      return {
        onBlock: (block: string) => { sdk.event(`${u.id}:block:${block}`); u.shipped.push(block); },
        resolve: (value: string) => { sdk.event(`${u.id}:resolve:${value}`); u.outcome ??= { kind: "resolved", value }; },
        reject: (error: Error) => { sdk.event(`${u.id}:reject:${error.message}`); u.outcome ??= { kind: "rejected", error }; },
      };
    },
    maybeNudgeCompact: () => {},
    handleTurnComplete: (key: string) => { sdk.event(`complete:${key}`); completions.push(key); },
    refreshExternalMcpToken: async () => "refreshed" as const,
    ...options.deps,
  };
  const manager = new LiveSessionManager(deps, scriptedRuntime(options.timeoutMs ?? 10 * 60_000, options.steering ?? true, options.eagerFlush ?? true, opens, prepared));
  const stoppedForGood = new Set<string>();
  const stopForGood = manager.stopTurnsForGood.bind(manager);
  manager.stopTurnsForGood = (key, ...rest) => { stoppedForGood.add(key); return stopForGood(key, ...rest); };
  const sessionOf = (key: string) => (manager as unknown as { liveSessions: Map<string, LiveSession> }).liveSessions.get(key);

  const run = (prompt: string, steer: boolean, opts: SendOptions = {}): TurnHandle => {
    const key = opts.key ?? OWNER;
    const id = `T${handles.length + 1}`;
    const replyContext: ReplyContext = { turnId: id, channel: opts.web ? "web" : "telegram", ...(opts.web ? { requestId: id } : {}), ...(opts.interactive ?? opts.web ? { interactive: true } : {}),
      usage: { source: opts.from ?? "owner" } };
    let settleDone!: (o: Outcome) => void;
    const h: TurnHandle = {
      id, key, prompt, steer, shipped: [], delivered: [], abandoned: 0, promptHandedOff: 0, joined: false, steerHandedOff: false, folded: false,
      joinedEchoed: false, shutdownInterrupted: false, flushedOnShutdown: 0, rewound: false, lateBlocks: [], dispatchedAt: sdk.queries.length, replyContext,
      done: new Promise<Outcome>((r) => { settleDone = r; }),
    };
    handles.push(h);
    const req: RunWithRetryRequest = {
      key,
      prompt,
      steer,
      replyContext,
      ...(opts.silent ? { silentDelivery: true } : {}),
      ...opts.request,
      onBlock: async (block: string) => {
        if (h.outcome) h.lateBlocks.push(block);
        sdk.event(`${id}:ship:${block}`);
        h.shipped.push(block);
        await sdk.gates.pass("sink.block");
        sdk.event(`${id}:delivered:${block}`);
        h.delivered.push(block);
      },
      onBlockAbandoned: () => { sdk.event(`${id}:abandoned`); h.abandoned++; },
      // TurnRunner's rule: shipped or joined, or (a web steer) handed off counts as shipped.
      hasShipped: () => h.shipped.length > 0 || h.joined || h.steerHandedOff,
      onPromptHandedOff: () => { sdk.event(`${id}:handoff`); h.promptHandedOff++; },
      flushOnShutdown: () => { sdk.event(`${id}:flush`); h.flushedOnShutdown++; return h.shipped.length > 0; },
      onShutdownInterrupted: () => { sdk.event(`${id}:shutdownInterrupted`); h.shutdownInterrupted = true; },
      onRewound: () => { sdk.event(`${id}:rewound`); h.rewound = true; },
      // Every steer records a fold (the manager calls it); as TurnRunner, only a web request (one with a requestId) gets the join hooks.
      ...(steer ? { onFolded: () => { sdk.event(`${id}:folded`); h.folded = true; } } : {}),
      ...(opts.web && steer ? {
        onJoined: (_parent, echoed) => { sdk.event(`${id}:joined`); h.joined = true; h.joinedEchoed = echoed; return false; },
        onHandedOff: () => { sdk.event(`${id}:steerHandedOff`); h.steerHandedOff = true; },
      } : {}),
    };
    void manager.runWithRetry(req).then(
      (value) => { sdk.event(`${id}:resolved:${value}`); h.outcome = { kind: "resolved", value }; settleDone(h.outcome); },
      (error: Error) => { sdk.event(`${id}:rejected:${error.name}:${error.message}`); h.outcome = { kind: "rejected", error }; settleDone(h.outcome); },
    );
    return h;
  };

  const stop = async (key = OWNER): Promise<boolean> => {
    // The owner as the session holds it: read from its private fields, so the
    // record says what Stop really landed on (a message parked behind a turn
    // the CLI started itself, or a send waiting behind one, before that turn).
    type Held = { replyContext?: ReplyContext; message?: unknown };
    const held = sessionOf(key) as unknown as { currentRequest?: Held | null; parked?: { req: Held } | null; waitingClaim?: { req: Held } | null; inputQueue: unknown[] } | undefined;
    const running = held?.currentRequest;
    // Only the owner's own turn, or a task's, is Stop's while it waits (LiveSession's stoppedByOwner).
    const owners = (r: Held | undefined) => r !== undefined && ["owner", "task"].includes(r.replyContext?.usage?.source ?? "");
    const parked = held?.parked?.req;
    const claim = held?.waitingClaim?.req;
    const current = owners(parked) ? parked : running && running.message === undefined && owners(claim) ? claim : running;
    const target = handles.find((t) => t.id === current?.replyContext?.turnId);
    const turns = target ? turnsOwnedBy(sdk, target) : [];
    const record: StopRecord = {
      key,
      ...(target ? { target: target.id } : {}),
      beforePull: target !== undefined && !sdk.inputsOn(key).some((i) => i.text === target.prompt && i.turn !== undefined),
      queued: target !== undefined && current?.message !== undefined && held!.inputQueue.includes(current.message),
      afterResult: turns.at(-1)?.end === "result" || turns.at(-1)?.end === "error-result",
      cli: -1,
    };
    const q = sdk.current(key);
    record.cli = q?.n ?? -1;
    stops.push(record);
    const before = q?.interrupts.length ?? 0;
    const cancelsBefore = q?.cancels.length ?? 0;
    const lostBefore = q?.lostControls ?? 0;
    sdk.event(`stop:${key}:pressed`);
    record.outcome = await manager.stopTurn(key);
    sdk.event(`stop:${key}:${record.outcome}`);
    const ended = target ? turnsOwnedBy(sdk, target).at(-1)?.end : undefined;
    if (!record.afterResult && (ended === "result" || ended === "error-result")) record.resultBeforeAnswer = true;
    record.ok = record.outcome === "stopped";
    if (q && q.interrupts.length > before) { record.interruptedTurn = q.interrupts[before]; record.interruptIndex = before; }
    if (q && q.cancels.length > cancelsBefore) record.cancelAsked = true;
    if (q && q.lostControls > lostBefore) record.lost = true;
    return record.ok === true;
  };

  const harness: TurnHarness = {
    manager, sdk, deps, handles, unowned, links, completions, opens, prepared, stops, stoppedForGood, stats,
    send: (prompt, opts) => run(prompt, false, opts),
    steer: (prompt, opts) => run(prompt, true, opts),
    stop,
    session: (key = OWNER) => sessionOf(key),
    settle: () => settle(),
  };
  traceHarness(harness, () => checkTrace(harness));
  return harness;
}

// --- invariant checkers -----------------------------------------------------
//
// `checkTrace` reads the whole recorded trace and returns each violation as a
// code (`<kind>:<request or block>`). A finding the tests pin today has a code
// that names it and describes its shape exactly (`F4:…`); the same symptom
// reached another way gets the generic code, so an allowance for a known
// finding never hides a new bug. tests/turn-harness-checkers.test.ts holds a
// hand-built bad trace for every code.

/** The text of the first message a CLI turn was started with: its owner's prompt (none for a turn the CLI started). */
function ownerText(sdk: ScriptedSdk, key: string, turn: FakeTurn): string | undefined {
  const first = turn.inputs[0];
  return first === undefined ? undefined : sdk.inputsOn(key).find((i) => i.uuid === first)?.text;
}

/** CLI turns started with this request's prompt. */
function turnsOwnedBy(sdk: ScriptedSdk, t: TurnHandle): FakeTurn[] {
  return sdk.turnsOn(t.key).filter((turn) => ownerText(sdk, t.key, turn) === t.prompt);
}

/** CLI turns that took a message with exactly this text (started with it, folded it in, or echoed it). */
function turnsTaking(sdk: ScriptedSdk, key: string, text: string): FakeTurn[] {
  const uuids = sdk.inputsOn(key).filter((i) => i.text === text).map((i) => i.uuid);
  return sdk.turnsOn(key).filter((turn) => uuids.some((u) => turn.inputs.includes(u) || turn.echoed.includes(u) || turn.unechoed.includes(u)));
}

/** The CLI turns that produced a delivered block: its text, or its text and the cut-off mark (`withCutOffMark`: a new line, then "…"). */
function producers(sdk: ScriptedSdk, block: string): Array<{ query: number; turn: number; owner?: string }> {
  return sdk.blocks.filter((b) => block === b.text || block.startsWith(`${b.text}\n…`));
}

/** The prompt of the message whose turn a block was produced in (none: a turn the CLI started itself, before any message of ours was folded in). */
function producedFor(sdk: ScriptedSdk, key: string, p: { owner?: string }): string | undefined {
  return p.owner === undefined ? undefined : sdk.inputsOn(key).find((i) => i.uuid === p.owner)?.text;
}

function turnByNumber(sdk: ScriptedSdk, n: number): FakeTurn | undefined {
  return sdk.queries.flatMap((q) => q.turns).find((t) => t.n === n);
}

const SESSION_ERROR_ENDS = new Set<FakeTurn["end"]>(["exit", "throws", "end", "closed"]);

/**
 * A CLI turn that may be followed by the same message again: ended by a
 * session error (R1), by a resume that found no conversation (R1), or by a
 * login refused before any work (R2's one resend).
 */
function endsInRetry(turn: FakeTurn): boolean {
  return SESSION_ERROR_ENDS.has(turn.end)
    || turn.errors.some((e) => e.includes("No conversation found"))
    || turn.errors.includes("authentication_failed");
}

/**
 * Whether the CLI wrote this message into the transcript of the conversation
 * `turn` ran in: a user line with its uuid, or a folded message's
 * `queued_command` attachment. Read independently of the code under test.
 */
function transcriptHolds(sdk: ScriptedSdk, turn: FakeTurn, uuid: string): boolean {
  const q = sdk.queries.find((query) => query.turns.includes(turn));
  if (!q || !sdk.sessionsDir) return false;
  let text: string;
  try { text = readFileSync(join(sdk.sessionsDir, `${q.sessionId}.jsonl`), "utf8"); } catch { return false; }
  return text.split("\n").some((line) => {
    if (!line) return false;
    const e = JSON.parse(line) as { type?: string; uuid?: string; attachment?: { type?: string; source_uuid?: string } };
    return e.type === "user" ? e.uuid === uuid : e.attachment?.type === "queued_command" && e.attachment.source_uuid === uuid;
  });
}

/**
 * R3 for a steer the CLI folded into `turn`, which then died: it is merged
 * into that turn's retry when the owner ran again in the same conversation
 * and the transcript holds the steer (then it must not run again), else it
 * runs once on its own.
 */
function foldMergesIntoRetry(sdk: ScriptedSdk, t: TurnHandle, turn: FakeTurn): boolean {
  const owner = ownerText(sdk, t.key, turn);
  const conversation = (x: FakeTurn) => sdk.queries.find((q) => q.turns.includes(x))?.sessionId;
  // Run again in the same conversation: a retry on a new one (its resume found none) does not hold the steer.
  const ownerRanAgain = owner !== undefined && sdk.turnsOn(t.key).some((later) => later.n > turn.n
    && ownerText(sdk, t.key, later) === owner && conversation(later) === conversation(turn));
  // The uuid that turn took: a run of its own later sends it under another.
  const uuids = sdk.inputsOn(t.key).filter((i) => i.text === t.prompt).map((i) => i.uuid)
    .filter((u) => turn.inputs.includes(u) || turn.echoed.includes(u) || turn.unechoed.includes(u));
  return ownerRanAgain && uuids.some((u) => transcriptHolds(sdk, turn, u));
}

/** The note's numbered entries: each call's tool name and its class, in the order listed. */
function noteEntries(note: string): Array<{ name: string; seen: boolean }> {
  const out: Array<{ name: string; seen: boolean }> = [];
  for (const line of note.split("\n")) {
    const m = /^\d+\. Tool (".*")$/.exec(line);
    if (m) out.push({ name: JSON.parse(m[1]!) as string, seen: false });
    else if (line.startsWith("   Result seen") && out.length > 0) out.at(-1)!.seen = true;
  }
  return out;
}

/** Calls a retry note lists at most (retry-note.ts `RETRY_NOTE_MAX_CALLS`), the latest ones. */
const NOTE_MAX_CALLS = 12;

/**
 * R1 (Q2 decided): a retry of a message whose earlier CLI turn died after starting a tool call while
 * it was this message's turn carries the retry note, listing those calls (the latest, past the cap) in
 * order, each in its class (a result frame went out, or not; an error result counts as seen); a retry whose dead turns
 * started none carries no note, and a message's first turn of its own never does. Read from the fake's record,
 * independently of the code under test.
 */
function retryNoteViolations(sdk: ScriptedSdk, t: TurnHandle): string[] {
  const owned = turnsOwnedBy(sdk, t);
  const inputs = sdk.inputsOn(t.key);
  const found: string[] = [];
  owned.forEach((turn, k) => {
    const input = inputs.find((i) => i.uuid === turn.inputs[0]);
    if (!input) return;
    if (k === 0) {
      if (input.note !== undefined) found.push(`retry-noted-first:${t.id}`);
      return;
    }
    const dead = owned.slice(0, k).filter((e) => SESSION_ERROR_ENDS.has(e.end));
    const calls = dead.flatMap((e) => (e.tools ?? []).filter((c) => c.owner === e.inputs[0]));
    if (calls.length === 0) {
      if (input.note !== undefined) found.push(`retry-noted-idle:${t.id}`);
      return;
    }
    if (input.note === undefined) { found.push(`retry-unnoted:${t.id}`); return; }
    const expected = calls.slice(-NOTE_MAX_CALLS).map((c) => ({ name: c.name, seen: c.answered }));
    if (JSON.stringify(noteEntries(input.note)) !== JSON.stringify(expected)) found.push(`retry-note-wrong:${t.id}`);
  });
  return found;
}

/** P2: the request that owned `turn` (which died) ended stopped, a Stop on it lost as its CLI died. */
function endedStoppedAsItDied(h: TurnHarness, t: TurnHandle, turn: FakeTurn): boolean {
  const owner = h.handles.find((x) => x.key === t.key && x.prompt === ownerText(h.sdk, t.key, turn));
  return owner !== undefined && owner.replyContext.stopped === true && h.stops.some((s) => s.lost && s.target === owner.id);
}

/** Every violation in the recorded trace, as codes. */
export function checkTrace(h: TurnHarness): string[] {
  const { sdk } = h;
  const found = new Set<string>();
  const add = (code: string) => { found.add(code); };
  // B2: whose a block is, as the CLI turn stood when it was produced.
  const owned = (t: TurnHandle, p: { owner?: string }) => producedFor(sdk, t.key, p) === t.prompt;

  // A result's stats are published once: again would count its cost twice.
  const published = new Set<object>();
  for (const { key, result } of h.stats) {
    if (published.has(result)) add(`stats-repeated:${key}`);
    published.add(result);
  }

  for (const t of h.handles) {
    if (!t.outcome) { add(`pending:${t.id}`); continue; }
    // B1: at most once per request.
    if (new Set(t.shipped).size !== t.shipped.length) add(`twice:${t.id}`);
    for (const b of t.lateBlocks) add(`late-block:${t.id}:${b}`);
    // B2: every block a request gets came from a CLI turn it owns.
    for (const b of t.shipped) {
      const from = producers(sdk, b);
      if (from.length > 0 && !from.some((p) => owned(t, p))) add(`foreign-block:${t.id}:${b}`);
    }
    // B2: the reply text a request resolves with is made of its own turns' blocks.
    if (t.outcome.kind === "resolved") {
      for (const line of new Set([t.outcome.value, ...t.outcome.value.split("\n")])) {
        const from = producers(sdk, line);
        if (from.length > 0 && !from.some((p) => owned(t, p))) add(`foreign-reply:${t.id}`);
      }
    }
    if (t.outcome.kind === "resolved" && t.outcome.value === STEER_MERGED) {
      const took = turnsTaking(sdk, t.key, t.prompt);
      if (!t.steer) add(`merged-not-steer:${t.id}`);
      else if (took.length === 0) add(`merged-untaken:${t.id}`);
      // R3: merged into a turn that died, so only into its retry, which must resume a conversation holding it,
      // or (P2) into that turn when it ended stopped, its CLI dying with a Stop pending.
      else if (took.every((turn) => SESSION_ERROR_ENDS.has(turn.end))
        && !took.some((turn) => foldMergesIntoRetry(sdk, t, turn) || endedStoppedAsItDied(h, t, turn))) add(`merged-lost:${t.id}`);
    }
    if (t.outcome.kind === "rejected" && t.outcome.error instanceof SteerDeclinedError && !t.steer) add(`declined-not-steer:${t.id}`);

    // A message reaches the model in one CLI turn, or again only when a
    // session error ended every earlier one before anything shipped (R1),
    // each of them its own; or a steer folded into another request's turn
    // that died runs once on its own, unless that turn's retry holds it (R3).
    const taking = turnsTaking(sdk, t.key, t.prompt);
    if (taking.length > 1) {
      const earlier = taking.slice(0, -1);
      const retried = earlier.every(endsInRetry)
        && !t.shipped.some((b) => producers(sdk, b).some((p) => earlier.some((e) => e.n === p.turn)));
      const ownedEarlier = earlier.every((turn) => ownerText(sdk, t.key, turn) === t.prompt);
      const foldRerun = t.steer && t.folded && earlier.length === 1 && SESSION_ERROR_ENDS.has(earlier[0]!.end)
        && ownerText(sdk, t.key, taking.at(-1)!) === t.prompt && !foldMergesIntoRetry(sdk, t, earlier[0]!);
      if (!(retried && ownedEarlier) && !foldRerun) add(`${t.steer ? "steer-rerun" : "rerun"}:${t.id}`);
    }
    // R3: a chat steer folded into a turn that died is answered, merged or on its own, never failed with that death.
    if (t.steer && t.folded && !t.steerHandedOff && !t.joined && t.outcome.kind === "rejected" && taking.length === 1
      && SESSION_ERROR_ENDS.has(taking[0]!.end) && /process (?:exited|terminated by signal)/.test(t.outcome.error.message)) {
      add(`folded-unanswered:${t.id}`);
    }
    // R1: a CLI killed by a signal before anything shipped is retried like
    // any other exit. Not retried: the one CLI turn that took it ran on the
    // CLI it was dispatched to (the newest then, or the first one built); a
    // retry runs on a later one.
    if (t.outcome.kind === "rejected" && /terminated by signal/.test(t.outcome.error.message) && t.shipped.length === 0 && !t.steerHandedOff && !t.folded
      && taking.length === 1 && sdk.queries.find((q) => q.turns.includes(taking[0]!))?.n === Math.max(t.dispatchedAt - 1, 0)) {
      add(`unretried:${t.id}`);
    }
    for (const code of retryNoteViolations(sdk, t)) add(code);
    // X1: reported cut short by shutdown though no CLI took the prompt.
    if (t.shutdownInterrupted && t.promptHandedOff === 0) add(`cut-short-untaken:${t.id}`);
    // X1: refused by shutdown though a CLI took the prompt (it may have acted).
    if (t.outcome.kind === "resolved" && t.outcome.value === SHUTDOWN_NOT_PROCESSED && t.promptHandedOff > 0) add(`refused-taken:${t.id}`);
  }

  // B2: an unowned-turn target gets only what a turn the CLI started itself
  // said before any message of ours was folded into it, and resolves with nothing else.
  for (const u of h.unowned) {
    const foreign = (from: Array<{ query: number; turn: number; owner?: string }>, code: string) => {
      if (from.length === 0 || from.some((p) => producedFor(sdk, u.key, p) === undefined)) return;
      add(code);
    };
    for (const b of u.shipped) foreign(producers(sdk, b), `foreign-block:${u.id}:${b}`);
    if (u.outcome?.kind === "resolved") {
      for (const line of new Set([u.outcome.value, ...u.outcome.value.split("\n")])) foreign(producers(sdk, line), `foreign-reply:${u.id}`);
    }
  }

  // B2: a block reaches one request.
  const owners = new Map<string, string>();
  for (const t of h.handles) for (const b of t.shipped) {
    const other = owners.get(b);
    if (other !== undefined && other !== t.id) add(`two-owners:${b}`);
    owners.set(b, t.id);
  }

  // S1: one turn at a time per key; plain turns reach the CLI in dispatch order.
  if (sdk.maxConcurrentTurnsPerKey > 1) add("concurrent-turns");
  for (const key of new Set(h.handles.map((t) => t.key))) {
    const inputs = sdk.inputsOn(key);
    const firstTake = (t: TurnHandle) => inputs.findIndex((i) => i.text === t.prompt);
    const sends = h.handles.filter((t) => t.key === key && !t.steer && firstTake(t) >= 0);
    for (let a = 0; a < sends.length; a++) for (let b = a + 1; b < sends.length; b++) {
      const [x, y] = [sends[a]!, sends[b]!];
      if (firstTake(y) >= firstTake(x)) continue;
      // F4: two turns first taken by one CLI that was built after both were
      // dispatched (both waited on its build), resumed in reverse.
      const ix = inputs[firstTake(x)]!;
      const iy = inputs[firstTake(y)]!;
      const q = sdk.queries.find((c) => c.inputs.includes(ix));
      const sameBuild = q !== undefined && q.inputs.includes(iy) && q.n >= x.dispatchedAt && q.n >= y.dispatchedAt;
      add(sameBuild ? `F4:build-order:${x.id}` : `order:${x.id}:${y.id}`);
    }
  }

  // P1: a request that ended not run (taken back, or cancelled in the CLI's
  // queue) was taken by no CLI turn, on this CLI or an earlier attempt's.
  for (const t of h.handles) if (t.replyContext.notRun && turnsTaking(sdk, t.key, t.prompt).length > 0) add(`notrun-ran:${t.id}`);

  // P1: a Stop that answered true ends its target stopped (or failed).
  for (const s of h.stops) {
    if (!s.ok || !s.target) continue;
    const t = h.handles.find((x) => x.id === s.target)!;
    // Another ending came first: shutdown cut the turn short, or a rewind took it.
    if (t.shutdownInterrupted || t.rewound) continue;
    const resolvedUnstopped = t.outcome?.kind === "resolved" && t.replyContext.stopped !== true;
    // Its interrupt ended another request's CLI turn, as the CLI stood when it answered (after the
    // result, the CLI may be running the next one). F17 is the one known exception: sent while the
    // target's own turn ran, which then finished on its own, it ended the next turn.
    const ended = s.interruptIndex === undefined ? undefined : sdk.queries[s.cli]?.interruptsEnded[s.interruptIndex];
    const hit = ended ? turnByNumber(sdk, ended) : undefined;
    if (hit && ownerText(sdk, t.key, hit) !== t.prompt) {
      const sentOn = s.interruptedTurn ? turnByNumber(sdk, s.interruptedTurn) : undefined;
      const f17 = sentOn !== undefined && sentOn.end === "result" && ownerText(sdk, t.key, sentOn) === t.prompt;
      add(f17 ? `F17:stray-interrupt:${t.id}` : `stop-hit-other:${t.id}`);
    }
    // A prompt still in Tomo's queue is taken back: no interrupt, which could only reach another turn.
    if (s.queued && s.interruptedTurn !== undefined) add(`stop-withdrawn-interrupt:${t.id}`);
    if (s.afterResult) {
      // Pressed after the result there is nothing left to stop: it answers false.
      add(`stop-after-result:${t.id}`);
    } else if (s.beforePull) {
      // Pressed before any CLI turn took the prompt: it ends stopped, and no
      // CLI turn runs it to its end (not on this CLI, not on a retry's).
      if (resolvedUnstopped) add(`stop-unmarked:${t.id}`);
      else if (turnsOwnedBy(sdk, t).some((turn) => turn.end === "result")) add(`stop-ran:${t.id}`);
    } else if (resolvedUnstopped) {
      add(`stop-unmarked:${t.id}`);
    }
  }

  // P1: a turn marked stopped had a Stop on it that answered `stopped` (or a
  // task's stop-for-good, I2), or ended not run because the CLI dropped its
  // message (after a Stop asked about it, whatever that Stop answered).
  for (const t of h.handles) {
    if (t.replyContext.stopped !== true || t.rewound || t.shutdownInterrupted || h.stoppedForGood.has(t.key)) continue;
    if (t.replyContext.notRun === true && sdk.inputsOn(t.key).some((i) => i.text === t.prompt && i.cancelled)) continue;
    const on = h.stops.filter((s) => s.target === t.id);
    // A Stop still waiting for its answer may yet say `stopped`.
    if (on.some((s) => s.ok || s.outcome === undefined)) continue;
    add(`stop-marked-unanswered:${t.id}`);
  }
  // P1, P2: a Stop that said `stopped` ended its turn stopped; it never fails
  // with an error of its own. Only one of Tomo's closes (the hard stop, /rewind,
  // shutdown, /new: `TurnInterruptedError`) fails it in its own way.
  for (const t of h.handles) {
    if (t.outcome?.kind !== "rejected" || t.rewound || t.shutdownInterrupted || t.outcome.error instanceof TurnInterruptedError) continue;
    if (h.stops.some((s) => s.ok && s.target === t.id)) add(`stop-said-failed:${t.id}`);
  }

  // P2: a Stop whose cancel or interrupt the CLI never answered, its query
  // ending under it, ends its target: no later CLI runs that message.
  for (const s of h.stops) {
    if (!s.lost || !s.target) continue;
    const t = h.handles.find((x) => x.id === s.target)!;
    if (turnsTaking(sdk, t.key, t.prompt).some((turn) => (sdk.queries.find((q) => q.turns.includes(turn))?.n ?? -1) > s.cli)) add(`stop-rerun:${t.id}`);
  }
  return [...found].sort();
}

/**
 * At-most-once delivery to the right owner: no request gets a block twice,
 * after it settled, from a turn it does not own, or one another request got.
 */
export function expectDeliveredAtMostOnce(h: TurnHarness): void {
  expect(checkTrace(h).filter((c) => /^(twice|late-block|foreign-block|two-owners):/.test(c))).toEqual([]);
}

/** One owner per reply: a request resolves with text from its own CLI turns only. */
export function expectRepliesOwned(h: TurnHarness): void {
  expect(checkTrace(h).filter((c) => /^(foreign-reply|merged-not-steer):/.test(c))).toEqual([]);
}

/**
 * No accepted message lost or run twice: every request ended in a way a
 * caller can act on, a steer that resolved merged was taken by the CLI, and
 * no message reached the model twice but by the retry R1 allows.
 */
export function expectNoneLost(h: TurnHarness): void {
  expect(checkTrace(h).filter((c) => /^(pending|merged-untaken|declined-not-steer|rerun|steer-rerun):/.test(c))).toEqual([]);
}

/** The key can run a plain turn now, on a live session, and its reply is its own. */
export async function expectSessionUsable(h: TurnHarness, key = OWNER): Promise<void> {
  const probe = h.send(`probe-${h.handles.length + 1}`, { key });
  await h.settle();
  expect(probe.outcome, `${probe.id}: the next turn did not run`).toEqual({ kind: "resolved", value: replyTo(probe.prompt) });
  expect(h.manager.isBusy(key)).toBe(false);
}

/** No CLI ran two turns of one key at once, and plain turns reached the CLI in dispatch order. */
export function expectSerialisedPerKey(h: TurnHarness): void {
  expect(checkTrace(h).filter((c) => /^(concurrent-turns|order:)/.test(c))).toEqual([]);
}

/** No timer is left running once every turn is idle (the inactivity timer, a stop's or close's wait). */
export function expectNoTimersLeft(): void {
  expect(vi.getTimerCount(), "timers still armed").toBe(0);
}

/**
 * The message on an assertion that pins a finding's current behaviour: when a
 * fix makes it fail, it says what to do.
 */
export function pinned(finding: string): string {
  return `${finding} (current behaviour, docs/turn-dispatch-invariants.md "Findings"): fixed? update the doc and flip this test`;
}

/** Collects unhandled rejections for the duration of a test. */
export function trackUnhandledRejections(): { errors: unknown[]; stop: () => void } {
  const errors: unknown[] = [];
  const onRejection = (reason: unknown) => { errors.push(reason); };
  process.on("unhandledRejection", onRejection);
  return { errors, stop: () => { process.off("unhandledRejection", onRejection); } };
}
