import { expect, vi } from "vitest";
import { LiveSession } from "../../src/agent/live-session.js";
import { LiveSessionManager } from "../../src/agent/live-session-manager.js";
import { STEER_MERGED, SteerDeclinedError } from "../../src/agent/sdk-result.js";
import type { ClaudeOpenRequest, ClaudeSessionRuntime } from "../../src/agent/claude-runtime.js";
import type { RunWithRetryRequest } from "../../src/agent/turn-runner.js";
import type { ReplyContext } from "../../src/agent/turn-request.js";
import { replyTo, scriptedSdk, type ScriptedSdk } from "./scripted-sdk.js";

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

export type Outcome =
  | { kind: "resolved"; value: string }
  | { kind: "rejected"; error: Error };

/** One request handed to the manager, and everything its callbacks saw. */
export interface TurnHandle {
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
  /** A web steer reached the SDK's input queue (`onHandedOff`). */
  steerHandedOff: boolean;
  shutdownInterrupted: boolean;
  flushedOnShutdown: number;
  rewound: boolean;
  replyContext: ReplyContext;
  outcome?: Outcome;
  done: Promise<Outcome>;
}

export interface SendOptions {
  key?: string;
  /** A web steer: it may join only an interactive turn, and counts as handed off once queued (TurnRunner's steerJoinHooks). */
  web?: boolean;
  interactive?: boolean;
}

type Deps = ConstructorParameters<typeof LiveSessionManager>[0];

/** The key most tests run on: the owner's DM. */
export const OWNER = "dm:owner";

export interface TurnHarness {
  manager: LiveSessionManager;
  sdk: ScriptedSdk;
  deps: Deps;
  handles: TurnHandle[];
  /** The registry's SDK id per key, as the manager stored it. */
  links: Map<string, string>;
  /** Keys handleTurnComplete was called for, in order. */
  completions: string[];
  send(prompt: string, opts?: SendOptions): TurnHandle;
  steer(prompt: string, opts?: SendOptions): TurnHandle;
  /** The LiveSession the manager holds for a key (undefined before the first build). */
  session(key?: string): LiveSession | undefined;
  settle(): Promise<void>;
}

/** Fake timers for everything but `setImmediate`, which `settle()` uses to let promise chains run. */
export function useTurnClock(): void {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
}

/** Let every queued promise chain run to rest: a few real macrotask turns, no time passes. */
export async function settle(rounds = 12): Promise<void> {
  for (let i = 0; i < rounds; i++) await new Promise<void>((resolve) => { setImmediate(resolve); });
}

/** A ClaudeSessionRuntime that opens the real LiveSession with the settings ClaudeRuntime passes, minus sdkOptions. */
function scriptedRuntime(timeoutMs: number): ClaudeSessionRuntime {
  return {
    name: "claude",
    prepareResume: () => {},
    open(request: ClaudeOpenRequest): LiveSession {
      request.onModel("test-model");
      return new LiveSession({ env: { TOMO_SESSION_KEY: request.key } } as never, request.key, request.unownedTurnRequest, {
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

export function createTurnHarness(options: { deps?: Partial<Deps>; timeoutMs?: number } = {}): TurnHarness {
  const sdk = scriptedSdk;
  const links = new Map<string, string>();
  const completions: string[] = [];
  const handles: TurnHandle[] = [];
  const deps: Deps = {
    buildIdentityPrompt: () => "prompt",
    getSdkSessionId: (key: string) => links.get(key),
    setSdkSessionId: (key: string, id: string) => { links.set(key, id); },
    clearSdkSessionId: (key: string) => { links.delete(key); },
    getUsageBaseline: async () => { await sdk.gates.pass("build.baseline"); return undefined; },
    updateStats: () => {},
    getSessionMessages: () => [],
    getModelOverride: () => undefined,
    createInternalMcpServer: () => ({} as ReturnType<Deps["createInternalMcpServer"]>),
    buildExternalMcpServers: async () => { await sdk.gates.pass("build.mcp"); return {}; },
    buildGroupContext: () => undefined,
    isOwnAudienceTurn: () => true,
    scopedCallerKey: (key: string) => key,
    handleMcpElicitation: async () => ({ action: "decline" as const }),
    createUnownedTurnRequest: () => undefined,
    maybeNudgeCompact: () => {},
    handleTurnComplete: (key: string) => { completions.push(key); },
    refreshExternalMcpToken: async () => "refreshed" as const,
    ...options.deps,
  };
  const manager = new LiveSessionManager(deps, scriptedRuntime(options.timeoutMs ?? 10 * 60_000));

  const run = (prompt: string, steer: boolean, opts: SendOptions = {}): TurnHandle => {
    const key = opts.key ?? OWNER;
    const id = `T${handles.length + 1}`;
    const replyContext: ReplyContext = { turnId: id, channel: opts.web ? "web" : "telegram", ...(opts.web ? { requestId: id } : {}), ...(opts.interactive ?? opts.web ? { interactive: true } : {}) };
    let settleDone!: (o: Outcome) => void;
    const h: TurnHandle = {
      id, key, prompt, steer, shipped: [], delivered: [], abandoned: 0, promptHandedOff: 0, joined: false, steerHandedOff: false,
      shutdownInterrupted: false, flushedOnShutdown: 0, rewound: false, replyContext,
      done: new Promise<Outcome>((r) => { settleDone = r; }),
    };
    handles.push(h);
    const req: RunWithRetryRequest = {
      key,
      prompt,
      steer,
      replyContext,
      onBlock: async (block: string) => {
        h.shipped.push(block);
        await sdk.gates.pass("sink.block");
        h.delivered.push(block);
      },
      onBlockAbandoned: () => { h.abandoned++; },
      // TurnRunner's rule: shipped, joined or (a web steer) handed off counts as shipped.
      hasShipped: () => h.shipped.length > 0 || h.joined || h.steerHandedOff,
      onPromptHandedOff: () => { h.promptHandedOff++; },
      flushOnShutdown: () => { h.flushedOnShutdown++; return h.shipped.length > 0; },
      onShutdownInterrupted: () => { h.shutdownInterrupted = true; },
      onRewound: () => { h.rewound = true; },
      // As TurnRunner: only a web request (one with a requestId) gets the join hooks.
      ...(opts.web && steer ? {
        onJoined: () => { h.joined = true; return false; },
        onHandedOff: () => { h.steerHandedOff = true; },
      } : {}),
    };
    void manager.runWithRetry(req).then(
      (value) => { h.outcome = { kind: "resolved", value }; settleDone(h.outcome); },
      (error: Error) => { h.outcome = { kind: "rejected", error }; settleDone(h.outcome); },
    );
    return h;
  };

  return {
    manager, sdk, deps, handles, links, completions,
    send: (prompt, opts) => run(prompt, false, opts),
    steer: (prompt, opts) => run(prompt, true, opts),
    session: (key = OWNER) => (manager as unknown as { liveSessions: Map<string, LiveSession> }).liveSessions.get(key),
    settle: () => settle(),
  };
}

// --- invariant checkers -----------------------------------------------------

/** Every handle has settled: nothing accepted is left hanging. */
export function expectAllSettled(h: TurnHarness): void {
  const open = h.handles.filter((t) => t.outcome === undefined).map((t) => t.id);
  expect(open, "requests still pending (never answered, never refused)").toEqual([]);
}

/**
 * At-most-once delivery: no request is handed the same block twice, and a
 * block (script texts are unique per test) reaches one request only.
 */
export function expectDeliveredAtMostOnce(h: TurnHarness): void {
  const owners = new Map<string, string>();
  for (const t of h.handles) {
    const seen = new Set<string>();
    for (const b of t.shipped) {
      expect(seen.has(b), `${t.id} was handed "${b}" twice`).toBe(false);
      seen.add(b);
      const other = owners.get(b);
      expect(other === undefined || other === t.id, `"${b}" reached ${other} and ${t.id}`).toBe(true);
      owners.set(b, t.id);
    }
  }
}

/**
 * One owner per result: a request that resolved with a default reply
 * (`re:<prompt>`) resolved with the reply to its own prompt, or to a batch
 * that carried it; never another request's.
 */
export function expectRepliesOwned(h: TurnHarness): void {
  for (const t of h.handles) {
    if (t.outcome?.kind !== "resolved" || !t.outcome.value.startsWith("re:")) continue;
    const answered = t.outcome.value.slice(3).split("\n");
    expect(answered, `${t.id} (prompt "${t.prompt}") resolved with "${t.outcome.value}"`).toContain(t.prompt);
  }
}

/**
 * No accepted message silently lost: every request ended in one of the ways a
 * caller can act on, and a steer that resolved merged was taken by the CLI.
 */
export function expectNoneLost(h: TurnHarness): void {
  expectAllSettled(h);
  for (const t of h.handles) {
    if (t.outcome?.kind === "resolved" && t.outcome.value === STEER_MERGED && t.steer) {
      const taken = h.sdk.inputsOn(t.key).some((i) => i.text.includes(t.prompt) && i.turn !== undefined);
      expect(taken, `${t.id} resolved merged but no CLI turn took it`).toBe(true);
    }
    if (t.outcome?.kind === "rejected" && t.outcome.error instanceof SteerDeclinedError) {
      expect(t.steer, `${t.id}: only a steer is declined`).toBe(true);
    }
  }
}

/** The key can run a plain turn now, on a live session, and its reply is its own. */
export async function expectSessionUsable(h: TurnHarness, key = OWNER): Promise<void> {
  const probe = h.send(`probe-${h.handles.length + 1}`, { key });
  await h.settle();
  expect(probe.outcome, `${probe.id}: the next turn did not run`).toEqual({ kind: "resolved", value: replyTo(probe.prompt) });
  expect(h.manager.isBusy(key)).toBe(false);
}

/** No CLI ran two turns of one key at once (work is serialised per key, inside the session). */
export function expectSerialisedPerKey(h: TurnHarness): void {
  expect(h.sdk.maxConcurrentTurnsPerKey).toBeLessThanOrEqual(1);
}

/** No timer is left running once every turn is idle (the inactivity timer, a stop's or close's wait). */
export function expectNoTimersLeft(): void {
  expect(vi.getTimerCount(), "timers still armed").toBe(0);
}

/** Collects unhandled rejections for the duration of a test. */
export function trackUnhandledRejections(): { errors: unknown[]; stop: () => void } {
  const errors: unknown[] = [];
  const onRejection = (reason: unknown) => { errors.push(reason); };
  process.on("unhandledRejection", onRejection);
  return { errors, stop: () => { process.off("unhandledRejection", onRejection); } };
}
