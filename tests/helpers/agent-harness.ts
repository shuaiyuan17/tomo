import { afterEach, beforeEach, vi } from "vitest";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { AdmissionPredicate, Channel, IncomingMessage, MessageReaction, OutgoingMessage, MessageHandler, CommandHandler, StopTypingOptions } from "../../src/channels/types.js";
import { agentEnv, mockConfig, mockSdk, mockWorkspace, queryState, resetMockSdk } from "./agent-mocks.js";
import { OwnerRouter } from "../../src/router.js";
import * as sdkMockModule from "@anthropic-ai/claude-agent-sdk";

// Shared Agent test harness: MockChannel, message/config helpers, and the
// per-test setup/teardown hooks. Import this AFTER registering the module
// mocks (see the header comment in agent-mocks.ts) — vi.mock calls are
// hoisted above imports, so a plain import order in the test file is fine.

// These resolve to the mocked modules registered by the importing test file.
export { Agent } from "../../src/agent.js";
export { SessionStore } from "../../src/sessions/store.js";
export * as sdkMock from "@anthropic-ai/claude-agent-sdk";
export { agentEnv, mockConfig, mockSdk, mockWorkspace, queryState } from "./agent-mocks.js";

import type { Agent as AgentType } from "../../src/agent.js";

export interface Delivery {
  chatId: string;
  text: string;
  photo?: string;
  sticker?: string;
}

export class MockChannel implements Channel {
  readonly name: string;
  private messageHandler: MessageHandler | null = null;
  private commandHandler: CommandHandler | null = null;
  /** Messages sent via channel.send() */
  sent: OutgoingMessage[] = [];
  /** All delivered messages (mirrors `sent`; kept for readability at call sites). */
  delivered: Delivery[] = [];
  typingStarts: string[] = [];
  typingStops: Array<{ chatId: string; options?: StopTypingOptions }> = [];
  renamed: Array<{ chatId: string; title: string }> = [];
  reacted: Array<{ chatId: string; messageId: string; reaction: MessageReaction; remove?: boolean }> = [];

  constructor(name: string) { this.name = name; }

  onMessage(handler: MessageHandler) { this.messageHandler = handler; }
  onCommand(handler: CommandHandler) { this.commandHandler = handler; }
  /** Whatever the Agent registered via onAdmission — exposed so tests can ask
   *  it the same question a real channel would before downloading. */
  admissionPredicate: AdmissionPredicate | null = null;
  onAdmission(predicate: AdmissionPredicate) { this.admissionPredicate = predicate; }

  async send(msg: OutgoingMessage) {
    // A torn-down channel is a DEAD channel — imsg's rpc child is killed, and
    // grammy's connection is closed. Throwing is what a send into that window
    // really does, and it is what turns into `[delivery failed]` in the
    // transcript, so tests that assert delivery during the shutdown drain are
    // only meaningful if this refuses.
    if (this.tornDown) throw new Error(`channel ${this.name} is torn down`);
    this.sent.push(msg);
    this.delivered.push({ chatId: msg.chatId, text: msg.text, photo: msg.photo, sticker: msg.sticker });
    // Opt-in: a provider id per send, as Telegram and iMessage return them.
    if (this.sendIds) return { messageIds: [`sent-${this.sent.length}`] };
    return undefined;
  }

  /** Return a provider id from send() (`sent-<n>`, n = its 1-based index in `sent`). Off by default. */
  sendIds = false;

  async setChatTitle(chatId: string, title: string) {
    this.renamed.push({ chatId, title });
  }

  async reactToMessage(chatId: string, messageId: string, reaction: MessageReaction, remove?: boolean) {
    this.reacted.push({ chatId, messageId, reaction, remove });
  }

  startTyping(chatId: string) {
    this.typingStarts.push(chatId);
    return (options?: StopTypingOptions) => {
      this.typingStops.push({ chatId, options });
    };
  }
  /** Set by closeIngestion(); mirrors the real channels' ingestion gate. */
  stopped = false;
  /** Set by teardown(); past this point the channel cannot send. */
  tornDown = false;
  /** Messages parked mid-parse by `beginSlowMessage` (what quiesce waits on). */
  private inFlightParses = new Set<Promise<void>>();

  async start() {}

  closeIngestion(): void { this.stopped = true; }

  async quiesce(): Promise<void> {
    while (this.inFlightParses.size > 0) {
      await Promise.allSettled([...this.inFlightParses]);
    }
  }

  async teardown(): Promise<void> { this.tornDown = true; }

  async stop() {
    this.closeIngestion();
    await this.quiesce();
    await this.teardown();
  }

  /**
   * Deliver an inbound message, unless ingestion is closed — the real channels
   * refuse at exactly this point (telegram's `ingest` entry guard, imsg's
   * `handleWatchMessage` entry guard), and a mock that kept accepting would
   * hide the shutdown hole the agent's stop order exists to close.
   *
   * Returns whether the AGENT accepted custody (see MessageHandler), or false
   * when the entry guard declined it before the handler ever ran.
   */
  async simulateMessage(msg: IncomingMessage): Promise<boolean> {
    if (this.stopped) return false;
    return (await this.messageHandler?.(msg)) ?? false;
  }

  /**
   * Ingest a message and park it INSIDE the parse path — the state a real
   * channel is in when a row is mid-attachment-load or an update is
   * mid-download and shutdown lands.
   *
   * This is the case the entry guard cannot cover and `quiesce()` exists for.
   * The message is already past the guard, so a later refusal would lose it
   * outright; `quiesce()` must hold shutdown open until `release()` lets it
   * reach the batcher. A mock that could only refuse at the boundary never
   * exercises that path at all.
   *
   * `release()` resumes the parse; `accepted` resolves to the agent's answer.
   */
  beginSlowMessage(msg: IncomingMessage): { release: () => void; accepted: Promise<boolean> } {
    if (this.stopped) return { release: () => {}, accepted: Promise.resolve(false) };

    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let settle!: (accepted: boolean) => void;
    const accepted = new Promise<boolean>((resolve) => { settle = resolve; });

    const parse: Promise<void> = (async () => {
      await gate;
      settle((await this.messageHandler?.(msg)) ?? false);
    })().finally(() => { this.inFlightParses.delete(parse); });
    this.inFlightParses.add(parse);

    return { release, accepted };
  }
  async simulateCommand(cmd: string, chatId: string, sender: string, args?: string, senderId?: string) {
    await this.commandHandler?.(cmd, chatId, sender, args, senderId);
  }
  clearDelivered() {
    this.sent = [];
    this.delivered = [];
    this.typingStarts = [];
    this.typingStops = [];
    this.renamed = [];
    this.reacted = [];
  }
}

// Copy every field EXCEPT the `owner` accessor (spreading would freeze its
// derived value into a data property and then call the setter with it).
const { owner: _derivedOwner, ...DEFAULT_CONFIG_VALUES }: PropertyDescriptorMap = Object.getOwnPropertyDescriptors(mockConfig);
void _derivedOwner;
const DEFAULTS: Record<string, unknown> = Object.fromEntries(
  Object.entries(DEFAULT_CONFIG_VALUES).map(([key, descriptor]) => [key, descriptor.value]),
);

export function resetConfig(overrides: Partial<typeof mockConfig> = {}) {
  Object.assign(mockConfig, {
    ...DEFAULTS,
    _ownerOverride: undefined,
    sessionsDir: join(agentEnv.tmpDir, "sessions"),
    dbPath: join(agentEnv.tmpDir, "data", "tomo.db"),
    sdkSessionsDir: join(agentEnv.tmpDir, "sdk-sessions"),
    workspaceDir: join(agentEnv.tmpDir, "workspace"),
    logsDir: join(agentEnv.tmpDir, "logs"),
    tomoHome: agentEnv.tmpDir,
    identities: [],
    channelAllowlists: {},
    sessionModelOverrides: {},
    runtimes: { opencode: { enabled: false, models: [] } },
    // Fresh per reset: an "Always allow" writes into the live object.
    groupSandbox: { groups: {} },
    groupFullAccess: [],
    // Fresh per reset too, so a test that mutates it in place cannot leak.
    credentialBroker: { enabled: false },
    memory: { storeGuard: "enforce" },
    effort: null,
    sessionEffortOverrides: {},
    groupSecret: null,
    ...overrides,
  });
  agentEnv.configFilePath = join(agentEnv.tmpDir, "config.json");
  agentEnv.configBackupPath = join(agentEnv.tmpDir, "config.json.bak");
  agentEnv.restartReasonFilePath = join(agentEnv.tmpDir, ".restart-reason");
}

export function makeMsg(overrides: Partial<IncomingMessage> = {}): IncomingMessage {
  return {
    id: `msg-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    chatId: "12345",
    senderName: "TestUser",
    text: "Hello",
    timestamp: Date.now(),
    ...overrides,
  };
}

/** The Agent members tests reach past `private`, typed as the Agent declares them (an indexed access type reads a private member). */
interface AgentInternals {
  liveSessionManager: AgentType["liveSessionManager"];
  sessions: AgentType["sessions"];
  router: AgentType["router"];
  turnScope: AgentType["turnScope"];
  ownerNotices: AgentType["ownerNotices"];
  sessionAccess: AgentType["sessionAccess"];
  inboundTurns: AgentType["inboundTurns"];
  backgroundTurns: AgentType["backgroundTurns"];
  commands: AgentType["commands"];
  sessionQueue: AgentType["sessionQueue"];
  pendingNotesQueue: AgentType["pendingNotesQueue"];
  turnRunner: AgentType["turnRunner"];
  inboundQueue: AgentType["inboundQueue"];
  doorbell: AgentType["doorbell"];
  deliveryRouting: AgentType["deliveryRouting"];
  mcpOAuthManager: AgentType["mcpOAuthManager"];
  usageLedger: AgentType["usageLedger"];
  forceCompactor: AgentType["forceCompactor"];
  subsessionWiring: AgentType["subsessionWiring"];
  drainPendingNotes: AgentType["drainPendingNotes"];
  handleToolResult: AgentType["handleToolResult"];
}

/** The agent's parts, private to it. The one cast lives here, so a test that reaches inside keeps the real types. */
export function agentInternals(agent: AgentType): AgentInternals {
  return agent as unknown as AgentInternals;
}

/** The agent's mutable state: what its setters, `start()` and `stop()` write, and its parts read when called. */
interface AgentStateView {
  stopping: AgentType["stopping"];
  channels: AgentType["channels"];
}

/** The agent's state, writable by a test. */
export function agentState(agent: AgentType): AgentStateView {
  return agent as unknown as AgentStateView;
}

/** Wait for the agent's internal message queues to drain (tasks may enqueue
 *  more work; SessionQueue.drain re-checks until settled). */
export async function drainQueue(agent: AgentType): Promise<void> {
  await agentInternals(agent).sessionQueue.drain();
}

/** Run one plain owner turn on `chatId` so the session and its reply target
 *  exist (what a cron or background turn delivers to), then forget what that
 *  turn delivered. The test's own `responseFn` is put back afterwards. */
export async function seedSession(agent: AgentType, channel: MockChannel, chatId = "12345"): Promise<void> {
  const responseFn = mockSdk.responseFn;
  mockSdk.responseFn = () => "seeded";
  await channel.simulateMessage(makeMsg({ chatId, text: "Hi" }));
  await drainQueue(agent);
  channel.clearDelivered();
  mockSdk.responseFn = responseFn;
}

/** The legacy-shaped owner binding most suites write into `identities`. */
export function ownerIdentity(name: string, channels: Record<string, string>) {
  return { name, channels, replyPolicy: "last-active" };
}

/** How many SDK `query()` calls (live sessions built) there have been. */
export function queryCallCount(): number {
  return vi.mocked(sdkMockModule.query).mock.calls.length;
}

/** The `options` the most recent SDK `query()` call was built with. */
export function lastQueryOptions(): Record<string, unknown> & { env?: Record<string, string | undefined> } {
  const options = vi.mocked(sdkMockModule.query).mock.calls.at(-1)?.[0]?.options;
  if (!options) throw new Error("no SDK query() has been made yet");
  return options;
}

export function peekPendingNotes(agent: AgentType, sessionKey: string): string[] {
  return agentInternals(agent).pendingNotesQueue.peekNotes(sessionKey);
}

// The ceiling only matters when the assertion never passes: a passing wait returns
// on the first poll that succeeds (~30ms locally for the slowest steering test).
// A loaded CI runner can take over 250ms for one delivery after a gate release,
// so the ceiling sits well above CI's tail instead of near local timings.
export async function waitFor(assertion: () => void, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() <= deadline) {
    try {
      assertion();
      return;
    } catch (err) {
      lastError = err;
      await new Promise((r) => setTimeout(r, 1));
    }
  }
  if (lastError) throw lastError;
  assertion();
}

export async function expectNoChangeFor(assertion: () => void, durationMs = 20): Promise<void> {
  const deadline = Date.now() + durationMs;
  while (Date.now() <= deadline) {
    assertion();
    await new Promise((r) => setTimeout(r, 1));
  }
  assertion();
}

/**
 * Admission fails closed in production: a DM must come from a configured
 * owner binding, a group must be activated. Most Agent tests are about
 * routing, batching, delivery or tooling, and send from arbitrary chat ids
 * ("12345", "-100…", iMessage GUIDs) on channels with no allowlist. Rather than
 * thread an owner binding through every one of them, the harness keeps those
 * tests on an open-channel rule BY DEFAULT: a channel with no explicit
 * allowlist admits every chat; a channel with one uses the real router logic.
 *
 * Any test that is about admission must call `useRealAdmission()` (see
 * tests/agent-admission.test.ts and the allowlist suite in
 * agent-routing.test.ts). That runs the production `isAllowed` unchanged.
 */
const admissionState: { real: boolean; restore: (() => void) | null } = { real: false, restore: null };

export function useRealAdmission(): void {
  admissionState.real = true;
}

function installAdmissionSeam(): void {
  const original = OwnerRouter.prototype.isAllowed;
  const spy = vi.spyOn(OwnerRouter.prototype, "isAllowed");
  admissionState.restore = () => spy.mockRestore();
  spy.mockImplementation(function (this: OwnerRouter, channelName: string, chatId: string) {
    if (admissionState.real || channelName === "web" || this.hasAllowlist(channelName)) {
      return original.call(this, channelName, chatId);
    }
    return true;
  });
}

/** Register the per-test tmp dir + mock-state reset hooks. Call once at the
 *  top level of each Agent test file. */
export function installAgentTestHooks(): void {
  beforeEach(() => {
    admissionState.real = false;
    installAdmissionSeam();
    agentEnv.tmpDir = join(tmpdir(), `tomo-int-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
    mkdirSync(agentEnv.tmpDir, { recursive: true });
    resetConfig();
    mockWorkspace.systemPrompt = "Test system prompt";
    mockWorkspace.promptContext = { memory: [], people: [] };
    resetMockSdk();
    queryState.reset();
  });

  afterEach(() => {
    admissionState.restore?.();
    admissionState.restore = null;
    vi.useRealTimers();
    rmSync(agentEnv.tmpDir, { recursive: true, force: true });
  });
}
