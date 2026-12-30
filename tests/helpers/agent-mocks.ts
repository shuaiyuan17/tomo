import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { vi } from "vitest";
import { resolveOwner, type OwnerConfig } from "../../src/owner.js";

// Shared mock state + module factories for the Agent integration suites.
//
// This module must not (transitively) import a module the test files mock
// (config, workspace, the SDK, the logger): the vi.mock factories in each test
// file load it with a dynamic import, and such an import here would win the
// race against the module mocks. src/owner.ts reaches none of them.
//
// Each test file registers the module mocks itself (vi.mock is per-file):
//
//   vi.mock("../src/config.js", async () => (await import("./helpers/agent-mocks.js")).configModuleMock());
//   vi.mock("../src/workspace/index.js", async () => (await import("./helpers/agent-mocks.js")).workspaceModuleMock());
//   vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("./helpers/agent-mocks.js")).sdkModuleMock());
//   vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());
//
// Vitest isolates test files, so this state is fresh per file; the
// installAgentTestHooks() beforeEach (see agent-harness.ts) resets it per test.

// The mock SDK feeds events through a queue rather than an async generator, to
// avoid generator timing issues.

type MockTextBlock = { type: "text"; text: string };
type MockThinkingBlock = {
  type: "thinking";
  thinking: string;
  signature?: string;
};
type MockToolUseBlock = {
  type: "tool_use";
  id?: string;
  name: string;
  input?: Record<string, unknown>;
};
type MockResponseBlock = string | MockTextBlock | MockThinkingBlock | MockToolUseBlock;
export type MockResponse = string | MockResponseBlock[];

export interface MockQueryController {
  pushTaskNotificationTurn(response: MockResponse, notification?: string): void;
  /** Hand the session a raw SDK event (a retry, a rate-limit change, tool progress, …). */
  pushEvent(event: Record<string, unknown>): void;
  /** The CLI dies: the event stream throws `message` at its next read. */
  fail(message: string): void;
}

/** Mutable per-file mock-SDK state. Tests write these fields directly. */
export const mockSdk = {
  /** How many times a query was asked to interrupt its turn. */
  interrupts: 0,
  /** Task ids a query was asked to stop, and tool_use ids it was asked to move to the background. */
  stoppedTasks: [] as string[],
  backgroundedToolUses: [] as string[],
  /** What `backgroundTasks` answers (false: no foreground task matched); "throw" makes both task calls fail. */
  taskControlResult: true as boolean | "throw",
  /** Controls what the mock SDK returns for each user message. Returning a
   *  string emits a single text block; returning an array emits one assistant
   *  event per element (each becomes its own block, stitched into the same turn
   *  — the SDK only fires `result` once at the end). */
  responseFn: (() => "mock response") as (text: string) => MockResponse | Promise<MockResponse>,
  userContents: [] as Array<Array<{ type: string; text?: string }>>,
  /** When true, the mock pulls one extra pending user message mid-turn and
   *  echoes it back as a `user` event before the turn's result — simulating the
   *  CLI injecting a steered message at a tool boundary. Tests MUST guarantee
   *  the steered message is already pending before the turn unblocks; a
   *  timed-out race here would otherwise swallow a later message. */
  steerEcho: false,
  steerEchoCount: 1,
  /** Awaited once the steered message is taken and before it is echoed: calls the model made without having read it. */
  beforeSteerEcho: undefined as undefined | (() => Promise<void>),
  /** Awaited before the mock pulls each user message from the prompt stream: while it is pending, a message waits in Tomo's input queue. */
  beforePull: undefined as undefined | (() => Promise<void>),
  /** Context usage reported by the mock SDK's getContextUsage() after each turn. */
  contextUsage: { totalTokens: 5000, maxTokens: 200000 },
  /** When true, getContextUsage() rejects — the transient-failure path that
   *  makes LiveSession fall back to an approximation. */
  contextUsageFails: false,
  /** When set, the next query created fails its event stream with this error
   *  message (one-shot) — simulates SDK session errors like "No conversation
   *  found" that trip runWithRetry's reset-and-retry branch. */
  failNextQuery: null as string | null,
  /** Merged into the next turn's `result` event (one-shot) — e.g.
   *  `{ subtype: "error_during_execution", is_error: true, errors: [...] }` to
   *  simulate the CLI ending a turn on an error result. */
  nextResult: null as Record<string, unknown> | null,
  /** Stamp each turn's assistant frames with the consumed message's client uuid (`user_message_uuids`), like current CLIs do. */
  stampUserUuids: false,
  /** Where to write each turn's user and assistant records, as the CLI does (its name must be the session id a `result` gives); null: nowhere. */
  transcriptPath: null as string | null,
  queryControllers: [] as MockQueryController[],
  mcpServerSets: [] as Array<Record<string, unknown>>,
  /** What `mcpServerStatus()` answers; undefined: the method is absent (an older SDK). */
  mcpStatus: undefined as Array<{ name: string; status: string }> | undefined,
  /** Servers `reconnectMcpServer` was called with; `mcpReconnectFails` makes it reject. */
  mcpReconnects: [] as string[],
  mcpReconnectFails: false,
  /** Runs (and is awaited) inside each `reconnectMcpServer` call, before it settles. */
  onMcpReconnect: undefined as undefined | ((name: string) => Promise<void> | void),
  /** What `supportedCommands()` answers; undefined: the method is absent. */
  commands: undefined as unknown[] | undefined,
  /** Each `reloadSkills()` call, with how many prompts had reached the SDK by then; `reloadSkillsSupported: false` removes the method. */
  skillReloads: [] as Array<{ promptsBefore: number }>,
  reloadSkillsSupported: true,
  /** Every prompt the mock received, tagged with the session it ran on
   *  (from options.env.TOMO_SESSION_KEY). Lets a test assert WHICH session a
   *  turn ran on without depending on that turn delivering anything — which
   *  suppressed turns (continuity, restart notice) deliberately do not. */
  promptsBySession: [] as Array<{ sessionKey: string; text: string; systemPrompt: string }>,
  /** Options each live session was built with, keyed by session. Lets a test
   *  reach the SDK `hooks` the harness installed — see
   *  tests/summon-private-memory-hook.test.ts. */
  optionsBySession: [] as Array<{ sessionKey: string; options: Record<string, unknown> }>,
};

export function resetMockSdk(): void {
  mockSdk.responseFn = () => "mock response";
  mockSdk.userContents = [];
  mockSdk.steerEcho = false;
  mockSdk.steerEchoCount = 1;
  mockSdk.beforeSteerEcho = undefined;
  mockSdk.beforePull = undefined;
  mockSdk.contextUsage = { totalTokens: 5000, maxTokens: 200000 };
  mockSdk.contextUsageFails = false;
  mockSdk.failNextQuery = null;
  mockSdk.nextResult = null;
  mockSdk.stampUserUuids = false;
  mockSdk.transcriptPath = null;
  mockSdk.queryControllers = [];
  mockSdk.interrupts = 0;
  mockSdk.stoppedTasks = [];
  mockSdk.backgroundedToolUses = [];
  mockSdk.taskControlResult = true;
  mockSdk.mcpServerSets = [];
  mockSdk.mcpStatus = undefined;
  mockSdk.mcpReconnects = [];
  mockSdk.mcpReconnectFails = false;
  mockSdk.onMcpReconnect = undefined;
  mockSdk.commands = undefined;
  mockSdk.skillReloads = [];
  mockSdk.reloadSkillsSupported = true;
  mockSdk.promptsBySession = [];
  mockSdk.optionsBySession = [];
}

/** Track in-flight mock queries so tests can assert no concurrency */
export const queryState = {
  inFlight: 0,
  maxConcurrent: 0,
  reset() { this.inFlight = 0; this.maxConcurrent = 0; },
};

function responseBlocks(responseValue: MockResponse): MockResponseBlock[] {
  return Array.isArray(responseValue) ? [...responseValue] : [responseValue];
}

function enqueueAssistantTurnEvents(
  eventQueue: unknown[],
  blocks: MockResponseBlock[],
  wakeConsumer: () => void,
  stamp?: string[],
): void {
  // For each block, emit one `assistant` event. Tomo runs the SDK with
  // `includePartialMessages` off, so no `stream_event` deltas reach it: each
  // completed block arrives whole. Only one `result` fires at the end of the
  // whole turn.
  for (const block of blocks) {
    const rawBlock: MockTextBlock | MockThinkingBlock | MockToolUseBlock =
      typeof block === "string" ? { type: "text", text: block } : block;
    const assistantBlock = rawBlock.type === "thinking"
      ? { type: rawBlock.type, thinking: rawBlock.thinking, signature: rawBlock.signature }
      : rawBlock;

    eventQueue.push({
      type: "assistant",
      message: { content: [assistantBlock] },
      ...(stamp?.length ? { user_message_uuids: stamp, user_message_uuid: stamp.at(-1) } : {}),
    });
  }

  const resultOverride = mockSdk.nextResult;
  mockSdk.nextResult = null;
  eventQueue.push({
    type: "result",
    subtype: "success",
    session_id: "mock-sdk-session-123",
    total_cost_usd: 0.001,
    num_turns: 1,
    duration_ms: 100,
    usage: {
      input_tokens: 100,
      output_tokens: 50,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
    },
    ...(resultOverride ?? {}),
  });

  wakeConsumer();
}

/** The prompt stream, each pull held until `mockSdk.beforePull` settles (read when the query is created). */
async function* pullWhenAllowed(prompt: AsyncGenerator): AsyncGenerator<unknown> {
  try {
    for (;;) {
      await mockSdk.beforePull?.();
      const next = await prompt.next();
      if (next.done) return;
      yield next.value;
    }
  } finally {
    await prompt.return(undefined);
  }
}

/** Append a record to `mockSdk.transcriptPath`, a child of the last one there. */
function recordLine(line: Record<string, unknown>): void {
  const path = mockSdk.transcriptPath;
  if (!path) return;
  mkdirSync(dirname(path), { recursive: true });
  const last = existsSync(path) ? readFileSync(path, "utf8").trim().split("\n").at(-1) : undefined;
  appendFileSync(path, `${JSON.stringify({ parentUuid: last ? (JSON.parse(last) as { uuid: string }).uuid : null, ...line })}\n`);
}

function createMockQuery(prompt: AsyncGenerator, sessionKey = "", systemPrompt = "") {
  // One-shot failure injection: this query's event stream throws instead of
  // producing events.
  const failWith = mockSdk.failNextQuery;
  mockSdk.failNextQuery = null;

  const eventQueue: unknown[] = [];
  let waitResolve: (() => void) | null = null;
  let closed = false;
  const wakeConsumer = () => {
    if (waitResolve) {
      const r = waitResolve;
      waitResolve = null;
      r();
    }
  };

  let turnRunning = false;
  let interruptedTurn = false;
  let diedWith: string | null = null;
  mockSdk.queryControllers.push({
    pushEvent(event) { eventQueue.push(event); wakeConsumer(); },
    fail(message) { diedWith = message; wakeConsumer(); },
    pushTaskNotificationTurn(response, notification = "<task-notification>background task complete</task-notification>") {
      eventQueue.push({
        type: "user",
        message: { content: [{ type: "text", text: notification }] },
      });
      enqueueAssistantTurnEvents(eventQueue, responseBlocks(response), wakeConsumer);
    },
  });

  queryState.inFlight++;
  if (queryState.inFlight > queryState.maxConcurrent) {
    queryState.maxConcurrent = queryState.inFlight;
  }
  (async () => {
    try {
      for await (const userMsg of (mockSdk.beforePull ? pullWhenAllowed(prompt) : prompt)) {
        if (closed) break;

        let text = "";
        const content = (userMsg as { message?: { content?: Array<{ type: string; text?: string }> } })
          ?.message?.content;
        if (Array.isArray(content)) {
          mockSdk.userContents.push(content);
          for (const block of content) {
            if (block.type === "text") text += block.text;
          }
          mockSdk.promptsBySession.push({ sessionKey, text, systemPrompt });
        }

        const sentUuid = (userMsg as { uuid?: string }).uuid;
        recordLine({ type: "user", uuid: sentUuid, message: { role: "user", content } });
        turnRunning = true;
        const responseValue = await mockSdk.responseFn(text);
        turnRunning = false;
        // interrupt() already ended this turn with its own result.
        if (interruptedTurn) { interruptedTurn = false; continue; }
        let blocks = responseBlocks(responseValue);
        recordLine({ type: "assistant", uuid: `answer-to-${sentUuid}`, message: { role: "assistant", content: blocks } });

        for (let echo = 0; mockSdk.steerEcho && echo < mockSdk.steerEchoCount; echo++) {
          const extra = await Promise.race([
            prompt.next() as Promise<IteratorResult<unknown>>,
            new Promise<null>((r) => setTimeout(() => r(null), 25)),
          ]);
          if (extra && !extra.done) {
            const extraContent = (extra.value as { message?: { content?: Array<{ type: string; text?: string }> } })
              ?.message?.content ?? [];
            mockSdk.userContents.push(extraContent);
            await mockSdk.beforeSteerEcho?.();
            eventQueue.push({ type: "user", isReplay: true, uuid: (extra.value as { uuid?: string }).uuid, message: { content: extraContent } });
            wakeConsumer(); // The echo is seen as it happens, before the extra message's answer.
            let extraText = "";
            for (const b of extraContent) {
              if (b.type === "text") extraText += b.text ?? "";
            }
            const extraResp = await mockSdk.responseFn(extraText);
            blocks = blocks.concat(responseBlocks(extraResp));
          }
        }

        const uuid = (userMsg as { uuid?: string }).uuid;
        enqueueAssistantTurnEvents(eventQueue, blocks, wakeConsumer, mockSdk.stampUserUuids && uuid ? [uuid] : undefined);
      }
    } catch {
      // prompt generator closed
    } finally {
      queryState.inFlight--;
    }
  })();

  // Async iterable consumed by LiveSession.consumeEvents()
  const iterable = {
    [Symbol.asyncIterator]() {
      return {
        async next(): Promise<IteratorResult<unknown>> {
          if (failWith) throw new Error(failWith);
          while (eventQueue.length === 0 && !closed && diedWith === null) {
            await new Promise<void>((r) => { waitResolve = r; });
          }
          if (diedWith !== null && !closed) throw new Error(diedWith);
          if (eventQueue.length > 0) {
            return { done: false, value: eventQueue.shift()! };
          }
          return { done: true, value: undefined };
        },
        async return() {
          closed = true;
          return { done: true as const, value: undefined };
        },
      };
    },
    close() {
      closed = true;
      wakeConsumer();
    },
    /** Like the CLI: the running turn ends at once on an error-shaped result. */
    async interrupt() {
      mockSdk.interrupts++;
      if (!turnRunning) return;
      interruptedTurn = true;
      eventQueue.push({ type: "result", subtype: "error_during_execution", is_error: true, session_id: "mock-sdk-session-123",
        total_cost_usd: 0.001, num_turns: 1, duration_ms: 100, usage: { input_tokens: 1, output_tokens: 1 } });
      wakeConsumer();
    },
    async stopTask(taskId: string) {
      if (mockSdk.taskControlResult === "throw") throw new Error("task control unavailable");
      mockSdk.stoppedTasks.push(taskId);
    },
    async backgroundTasks(toolUseId?: string) {
      if (mockSdk.taskControlResult === "throw") throw new Error("background tasks are disabled");
      mockSdk.backgroundedToolUses.push(toolUseId ?? "*");
      return mockSdk.taskControlResult;
    },
    async getContextUsage() {
      if (mockSdk.contextUsageFails) throw new Error("context usage unavailable");
      const { totalTokens, maxTokens } = mockSdk.contextUsage;
      return {
        totalTokens,
        maxTokens,
        percentage: (totalTokens / maxTokens) * 100,
        categories: [{ name: "conversation", tokens: totalTokens }],
      };
    },
    async setMcpServers(servers: Record<string, unknown>) {
      mockSdk.mcpServerSets.push(servers);
      return { added: Object.keys(servers), removed: [], errors: {} };
    },
    get mcpServerStatus() {
      return mockSdk.mcpStatus ? async () => mockSdk.mcpStatus!.map((row) => ({ ...row })) : undefined;
    },
    get supportedCommands() {
      return mockSdk.commands ? async () => mockSdk.commands!.map((row) => (row && typeof row === "object" ? { ...row } : row)) : undefined;
    },
    get reloadSkills() {
      return mockSdk.reloadSkillsSupported ? async () => {
        mockSdk.skillReloads.push({ promptsBefore: mockSdk.promptsBySession.length });
        return { skills: [] };
      } : undefined;
    },
    async reconnectMcpServer(name: string) {
      mockSdk.mcpReconnects.push(name);
      await mockSdk.onMcpReconnect?.(name);
      if (mockSdk.mcpReconnectFails) throw new Error("reconnect refused");
      const row = mockSdk.mcpStatus?.find((r) => r.name === name);
      if (row) row.status = "connected";
    },
  };

  return iterable;
}

/** What the mocked buildSystemPrompt appends for the group prompt and for the dm: session's shared variant. */
export const GROUP_PROMPT_MARK = "\n[mock: group prompt]";
export const SHARED_PROMPT_MARK = "\n[mock: shared variant]";

export const mockWorkspace = {
  systemPrompt: "Test system prompt",
  /** What `promptContextSnapshot` answers: the MEMORY.md / roster lines a
   *  live session's prompt is built with. */
  promptContext: { memory: [] as string[], people: [] as string[] },
  /** The options of the last `buildSystemPrompt` call (the mock ignores them). */
  lastBuildOptions: undefined as { isGroup?: boolean; shared?: boolean; subsessions?: boolean } | undefined,
};

export const mockConfig = {
  auth: {
    method: "subscription" as "subscription" | "api-key",
    apiKey: null as string | null,
    apiKeySource: null as "environment" | "config" | null,
    error: null as string | null,
  },
  telegramToken: "test-token",
  /** config `locale`: null is unset, which is English. */
  locale: null as "en" | "zh-Hans" | null,
  model: "claude-sonnet-5[1m]",
  workspaceDir: "",
  sessionsDir: "",
  dbPath: "",
  sdkSessionsDir: "",
  historyLimit: 20,
  logsDir: "",
  tomoHome: "",
  continuity: false,
  continuityScript: null,
  city: null as string | null,
  agentName: null as string | null,
  /** Legacy-shaped input most tests still write. `owner` is derived from it
   *  through the PRODUCTION resolver (src/owner.ts), so these tests exercise
   *  the back-compat path an upgraded install takes. Assign `owner` directly
   *  to use the new shape instead; assigning `undefined` goes back to deriving. */
  identities: [] as Array<{ name: string; channels: Record<string, string>; replyPolicy: string }>,
  web: undefined as undefined | { ownerIdentity?: string },
  _ownerOverride: undefined as OwnerConfig | undefined,
  get owner(): OwnerConfig | undefined {
    if (this._ownerOverride !== undefined) return this._ownerOverride;
    return resolveOwner({ owner: undefined, identities: this.identities, webOwnerIdentity: this.web?.ownerIdentity }).owner;
  },
  set owner(value: OwnerConfig | undefined) {
    this._ownerOverride = value;
  },
  ownerSource: "identity" as string,
  ownerNotices: [] as Array<{ level: "info" | "warn"; message: string }>,
  imessageProvider: null as "imsg" | null,
  imessageInboundSettleMs: 0,
  imessageInboundMaxSettleMs: 0,
  imessageTypingStartDelayMs: 1200,
  imessagePassiveTypingStartDelayMs: 4000,
  plugins: [] as Array<{ ref: string; isPath?: boolean; skipMcpDiscovery?: boolean }>,
  sessionModelOverrides: {} as Record<string, string>,
  effort: null as string | null,
  sessionEffortOverrides: {} as Record<string, string>,
  channelAllowlists: {} as Record<string, string[]>,
  passiveGroups: {} as Record<string, string[]>,
  groupSecret: null as string | null,
  groupShellAllowlist: [] as string[],
  groupFullAccess: [] as string[],
  groupSandbox: { groups: {} },
  groupPolicies: {},
  groupPolicyStart: { withheld: [] as unknown[], raw: undefined as string | undefined },
  steering: true,
  /** config `proactiveDelivery`: "chat", as by default (tests/agent-doorbell.test.ts changes it). */
  proactiveDelivery: "chat" as "chat" | "app" | "app-only",
  /** Off by default here so the shutdown/recording suites keep
   *  pinning the in-memory path (which is also the fallback when a write to
   *  the inbox fails). tests/durable-inbox-agent.test.ts turns it on. */
  inbox: false,
  inboxReplayMaxAgeMinutes: 360,
  /** Off by default here; tests/interrupted-agents-agent.test.ts turns it on. */
  interruptedAgents: false,
  interruptedAgentsAutoResume: true,
  notifyOwnerOnSuppressedErrors: true,
  /** config `showThinking`: off, as by default. Listed so resetConfig puts it back. */
  showThinking: false,
  /** config `credentialBroker`: off, as by default (tests/agent-credentials.test.ts turns it on). */
  credentialBroker: { enabled: false },
  /** config `memory`: the store guard on, as by default. */
  memory: { storeGuard: "enforce" as "enforce" | "warn" | "off" },
  liveSessionTimeoutMs: 10 * 60 * 1000,
  liveSessionIdleTimeoutMs: 0,
  /** External MCP servers (src/mcp/external-config.ts shape); undefined = none configured. */
  mcpServers: undefined as undefined | Record<string, {
    server: { type: "http"; url: string };
    oauth?: { clientId?: string; scopes: string[]; tokenStoreKey: string };
  }>,
  /** Sub-sessions on, as by default (DEFAULT_SUBSESSIONS, src/config/subsessions.ts), so
   *  every agent test runs with them; tests/subsessions-agent.test.ts also turns them off. */
  subsessions: { enabled: true, maxRunning: 2, maxRunningPerProject: 2, maxOpen: 5, maxOpenPerProject: 3, maxContextTokens: null as number | null, defaultModel: null as string | null, mirror: "turn" as "turn" | "note", maxActiveHours: 24 },
  runtimes: { opencode: { enabled: false, models: [] as string[] } },
  lcm: {
    nudgeAtPct: 70,
    nudgeResetPct: 60,
    groupCompactStyle: "lcm" as "sdk" | "lcm",
    dailyFreshTail: 32,
    globalFreshTail: false,
  },
};

/** Per-test paths under the tmp dir (set by resetConfig in agent-harness.ts).
 *  activateGroupChat and the /login flow read/write these files directly. */
export const agentEnv = {
  tmpDir: "",
  configFilePath: "",
  configBackupPath: "",
  restartReasonFilePath: "",
};

export function configModuleMock() {
  return {
    config: mockConfig,
    get CONFIG_PATH() { return agentEnv.configFilePath; },
    get CONFIG_BACKUP_PATH() { return agentEnv.configBackupPath; },
    TOMO_HOME: "/tmp/tomo-mock",
    get RESTART_REASON_FILE() { return agentEnv.restartReasonFilePath; },
  };
}

export function workspaceModuleMock() {
  return {
    buildSystemPrompt: (opts?: { isGroup?: boolean; shared?: boolean; subsessions?: boolean; onContext?: (c: { memory: string[]; people: string[] }) => void }) => {
      mockWorkspace.lastBuildOptions = opts;
      opts?.onContext?.(mockWorkspace.promptContext);
      // Each variant is told apart in the prompt a session was built with
      // (mockSdk.promptsBySession[].systemPrompt), as the real ones are.
      return `${mockWorkspace.systemPrompt}${opts?.isGroup ? GROUP_PROMPT_MARK : opts?.shared ? SHARED_PROMPT_MARK : ""}`;
    },
    buildIdentityPrompt: () => mockWorkspace.systemPrompt,
    promptContextSnapshot: () => mockWorkspace.promptContext,
    setMemoryGroupLabels: () => {},
    PRIVATE_MEMORY_SUBDIR: "private",
    PRIVATE_MEMORY_DIR: "/tmp/tomo-mock/workspace/memory/private",
    MEMORY_DIR: "/tmp/tomo-mock/workspace/memory",
    HOME_SCENE_DIR: "/tmp/tomo-mock/workspace/home",
  };
}

export function sdkModuleMock() {
  return {
    query: vi.fn(({ prompt, options }: { prompt: AsyncGenerator; options?: { env?: Record<string, string> } }) => {
      mockSdk.optionsBySession.push({
        sessionKey: options?.env?.TOMO_SESSION_KEY ?? "",
        options: (options ?? {}) as Record<string, unknown>,
      });
      const given = (options as { systemPrompt?: string | string[] | { prompt: string | string[] } } | undefined)?.systemPrompt;
      const systemPrompt = typeof given === "object" && !Array.isArray(given) ? given.prompt : given;
      return createMockQuery(prompt, options?.env?.TOMO_SESSION_KEY ?? "",
        Array.isArray(systemPrompt) ? systemPrompt.join("\n") : systemPrompt ?? "");
    }),
    // `tools` is kept (the real SDK hides them inside `instance`) so a test can
    // build the tomo-internal server for a session and call its handlers
    // directly — see tests/summon-private-tools.test.ts.
    createSdkMcpServer: vi.fn((opts: { name: string; tools?: unknown[] }) => ({
      type: "sdk", name: opts.name, instance: {}, tools: opts.tools ?? [],
    })),
    tool: vi.fn((name: string, description: string, inputSchema: unknown, handler: unknown) => ({
      name, description, inputSchema, handler,
    })),
  };
}

export function loggerModuleMock() {
  return {
    log: {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
    },
  };
}
