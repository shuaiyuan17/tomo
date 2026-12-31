import { expect, it, vi } from "vitest";

vi.mock("../src/config.js", async () => (await import("./helpers/agent-mocks.js")).configModuleMock());
vi.mock("../src/workspace/index.js", async () => (await import("./helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("./helpers/agent-mocks.js")).sdkModuleMock());
vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());
vi.mock("../src/credentials/store.js", async (original) => ({
  ...await original<typeof import("../src/credentials/store.js")>(),
  KeychainBackend: class { async get() { return `https://relay.example.test#tpk_${"k".repeat(43)}`; } async put() {} },
}));

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { Agent, MockChannel, SessionStore, installAgentTestHooks, mockConfig, mockSdk, resetConfig } from "./helpers/agent-harness.js";
import { WebChannel } from "../src/channels/web.js";
import { WebData } from "../src/web/data.js";
import { answerRpc } from "../src/web/supervisor-rpc.js";
import type { WebSupervisorOptions } from "../src/web/supervisor.js";
import { uploadsDir } from "../src/web/uploads.js";
import { webSessionId } from "../src/web/owner.js";
import { MachineMonitor } from "../src/machine/monitor.js";
import { HomeService } from "../src/home/service.js";
import { UsageCache } from "../src/web/usage.js";
import { fetchUsage } from "../src/agent/usage.js";
import { createTomoInternalMcpServer } from "../src/mcp/internal-server.js";
import { OWN_THREAD_CALL } from "../src/runtime/types.js";
import { WEB_DECISION_STATES } from "../src/web/decision-protocol.js";
import { watchBus } from "../src/watch/bus.js";
import { formatGroupLineHead, formatGroupTag } from "../src/agent/inbound-markers.js";
import type { HistoryMessage, RequestState, WebSession, WebSubsessionStatus, WebTask } from "../src/web/protocol.js";
import { SpaceStore } from "../src/spaces/store.js";
import type { WebAttachmentKinds } from "../src/web/space-protocol.js";
import { WebRequestJournal } from "../src/web/request-journal.js";
import { openTomoDb } from "../src/db/index.js";
import { seedTodos } from "./helpers/web-todos-fixture.js";
import { seedCostLedger, seedCostSpaces } from "./helpers/cost-fixture.js";
import { ONE_PIXEL_PNG } from "./helpers/png.js";
import { API_HEADERS, startWebService, WEB_TEST_TOKEN, type WebService } from "./helpers/web-http.js";

/**
 * The contract with the web API's clients outside this repository (Tomo for
 * iOS): the shape of every response they decode, taken from REAL responses of
 * the web process's handlers, over a seeded home and a real Agent (mocked
 * model), and pinned in tests/fixtures/web-api-shapes.json. The comparison is
 * on shape (field names, JSON types, whether a field can be absent, the closed
 * sets of values the code declares), never on values.
 *
 * A change is additive (a new route, event type, field, or enum value: a
 * client ignores what it does not know) or breaking (a field gone or renamed,
 * a type changed, a field that could be absent and now cannot or the
 * reverse, an enum value gone). Both fail until the fixture is regenerated
 * (`npm run api:shapes -- --update`); a breaking one is written only when an
 * entry in the fixture's `breaking` list names it (the path, which covers
 * what is under it) with a reason: the client release that no longer needs
 * it. docs/regression-confidence.md says when that may be.
 *
 * TOMO_API_SHAPES_OUT=<dir> also writes every recorded example and the shapes
 * there (`npm run api:shapes -- --out <dir>`), for a client's own tests.
 */

installAgentTestHooks();

const FIXTURE = new URL("./fixtures/web-api-shapes.json", import.meta.url);
const OWNER_KEY = "dm:owner";
const GROUP_KEY = "telegram:-100";
const OWNER_ID = webSessionId(OWNER_KEY);
const GROUP_ID = webSessionId(GROUP_KEY);
const HOUR = 3_600_000;
/** The Cost page's clock, and its ledger's: which of the report's parts are there depends on the day. */
const COST_NOW = Date.UTC(2026, 10, 18, 12);
const INTERRUPTED = "7c1e0d9a-0000-4000-8000-000000000001";

// ---------------------------------------------------------------- shapes

/**
 * A response is walked into one line per path: `<endpoint> <path>: <JSON types>`, with
 * ` (optional)` when some recorded object at its parent lacked it, and one line
 * `<endpoint> <path> = <value>` per value of a closed set the code declares. Lines only
 * ever get added by an additive change, so the weakened-tests guard (which lists a
 * fixture that lost or changed lines) flags exactly the breaking ones.
 * `$` is the body, `.name` a field, `[]` an array's items, `{}` a map's values,
 * `<kind=x>` the variant of a union told apart by that field.
 */
interface Rules {
  /** Objects keyed by ids (session ids, request ids): their values are one shape. */
  maps?: readonly string[];
  /** Unions: at this path, the variant is named by this string field. */
  variants?: Readonly<Record<string, string>>;
  /** Documents of their own format that clients read as opaque JSON (the home's scene): their type only. */
  opaque?: readonly string[];
  /** Closed sets of string values, as the code declares them. */
  enums?: Readonly<Record<string, readonly string[]>>;
}

interface Facts { types: Set<string>; present: number; parent?: string; values: Set<string> }
interface Walk { facts: Map<string, Facts>; objects: Map<string, number> }

const FIELD = /^[A-Za-z_$][\w$-]*$/;
const jsonType = (value: unknown): string => value === null ? "null" : Array.isArray(value) ? "array" : typeof value;

function walk(value: unknown, path: string, rules: Rules, into: Walk, parent?: string): void {
  const facts = into.facts.get(path) ?? { types: new Set<string>(), present: 0, ...(parent ? { parent } : {}), values: new Set<string>() };
  into.facts.set(path, facts);
  facts.present++;
  facts.types.add(jsonType(value));
  if (typeof value === "string") facts.values.add(value);
  if (rules.opaque?.includes(path)) return;
  if (Array.isArray(value)) { for (const item of value) walk(item, `${path}[]`, rules, into); return; }
  if (value === null || typeof value !== "object") return;
  const record = value as Record<string, unknown>;
  if (rules.maps?.includes(path)) { for (const item of Object.values(record)) walk(item, `${path}{}`, rules, into); return; }
  const by = rules.variants?.[path];
  const at = by && typeof record[by] === "string" ? `${path}<${by}=${record[by] as string}>` : path;
  if (at !== path) into.facts.set(at, { types: new Set(["variant"]), present: 0, values: new Set() });
  into.objects.set(at, (into.objects.get(at) ?? 0) + 1);
  for (const [key, item] of Object.entries(record)) {
    if (!FIELD.test(key)) throw new Error(`${path}: the field ${JSON.stringify(key)} looks like an id; list ${path} in maps`);
    walk(item, `${at}.${key}`, rules, into, at);
  }
}

/** The lines of one endpoint, from every response recorded for it. */
function shapeLines(endpoint: string, samples: readonly unknown[], rules: Rules = {}): string[] {
  const into: Walk = { facts: new Map(), objects: new Map() };
  for (const sample of samples) walk(sample, "$", rules, into);
  const lines: string[] = [];
  for (const [path, facts] of into.facts) {
    const optional = facts.parent !== undefined && facts.present < (into.objects.get(facts.parent) ?? 0);
    lines.push(`${endpoint} ${path}: ${[...facts.types].sort().join("|")}${optional ? " (optional)" : ""}`);
  }
  for (const [path, values] of Object.entries(rules.enums ?? {})) {
    const facts = into.facts.get(path);
    if (!facts) throw new Error(`${endpoint}: no response had ${path}, which an enum names`);
    const unknown = [...facts.values].filter((value) => !values.includes(value));
    if (unknown.length) throw new Error(`${endpoint} ${path}: ${unknown.join(", ")} is not in the closed set the code declares`);
    for (const value of values) lines.push(`${endpoint} ${path} = ${JSON.stringify(value)}`);
  }
  return lines;
}

const LINE = /^(\S+ \S+) (\S+)(?:: (.+)| = (.+))$/;
interface Diff { additive: string[]; breaking: Array<{ path: string; line: string }> }

/** What changed from `pinned` to `actual`, by kind. */
function classify(pinned: readonly string[], actual: readonly string[]): Diff {
  const index = (lines: readonly string[]) => {
    const types = new Map<string, string>(); const values = new Set<string>();
    for (const line of lines) {
      const m = LINE.exec(line);
      if (!m) throw new Error(`not a shape line: ${line}`);
      if (m[3] !== undefined) types.set(`${m[1]} ${m[2]}`, line); else values.add(line);
    }
    return { types, values };
  };
  const before = index(pinned), after = index(actual);
  const diff: Diff = { additive: [], breaking: [] };
  for (const [path, line] of before.types) {
    const now = after.types.get(path);
    if (now === undefined) diff.breaking.push({ path, line: `removed: ${line}` });
    else if (now !== line) diff.breaking.push({ path, line: `changed: ${line} -> ${now.slice(path.length + 2)}` });
  }
  for (const [path, line] of after.types) if (!before.types.has(path)) diff.additive.push(`added: ${line}`);
  for (const line of before.values) if (!after.values.has(line)) diff.breaking.push({ path: LINE.exec(line)!.slice(1, 3).join(" "), line: `enum value removed: ${line}` });
  for (const line of after.values) if (!before.values.has(line)) diff.additive.push(`enum value added: ${line}`);
  return diff;
}

/** `marker` (an endpoint and a path) covers `path` and everything under it. */
const covers = (marker: string, path: string) => path === marker || (path.startsWith(marker) && /^[.[{<]/.test(path.slice(marker.length)));

interface Fixture { breaking: Array<{ path: string; reason: string; lines?: string[] }>; shapes: string[] }
/** Last in the list, so a line added anywhere is only an added line in the file. */
const END = "end of shapes";

// ---------------------------------------------------------------- closed sets the code declares

/** Every value of a string union, checked by `satisfies` against the type (tsc fails on one missing or extra). */
const all = <T extends string>(set: Record<T, true>): T[] => (Object.keys(set) as T[]).sort();
const ATTACHMENT_KINDS = all({ none: true, images: true, all: true } satisfies Record<WebAttachmentKinds, true>);
const SESSION_KINDS = all({ dm: true, group: true, space: true } satisfies Record<WebSession["kind"], true>);
const REQUEST_STATES = all({ queued: true, running: true, completed: true, refused: true, failed: true, unknown: true, interrupted: true } satisfies Record<RequestState, true>);
const ROLES = all({ user: true, assistant: true, tool_summary: true } satisfies Record<HistoryMessage["role"], true>);
const TASK_STATES = all({ running: true, completed: true, failed: true, stopped: true, ended: true } satisfies Record<WebTask["state"], true>);
const SUBSESSION_STATUSES = all({ queued: true, active: true, waiting: true, finished: true, cancelled: true, failed: true } satisfies Record<WebSubsessionStatus, true>);

/** Per endpoint: what its responses' paths are, beyond plain JSON. */
const RULES: Record<string, Rules> = {
  "GET /api/v1/bootstrap": { maps: ["$.reactions", "$.suggestions"], enums: { "$.sessions[].kind": SESSION_KINDS, "$.sessions[].attachments": ATTACHMENT_KINDS } },
  "POST /api/v1/decisions/:id/answer": { enums: { "$.decision.state": WEB_DECISION_STATES } },
  "GET /api/v1/sessions": { enums: { "$.sessions[].kind": SESSION_KINDS, "$.sessions[].attachments": ATTACHMENT_KINDS } },
  "GET /api/v1/sessions/:id/messages": { maps: ["$.messages[].pictureSizes"], enums: { "$.messages[].role": ROLES } },
  "GET /api/v1/messages/:id": { enums: { "$.state": REQUEST_STATES } },
  "POST /api/v1/messages": { enums: { "$.state": REQUEST_STATES } },
  "GET /api/v1/subsessions": { enums: { "$.tasks[].status": SUBSESSION_STATUSES } },
  "event snapshot": { maps: ["$.reactions", "$.suggestions"] },
  "event bootstrap": { maps: ["$.reactions", "$.suggestions"], enums: { "$.sessions[].kind": SESSION_KINDS, "$.sessions[].attachments": ATTACHMENT_KINDS } },
  "GET /api/v1/home": { opaque: ["$.scene"] },
  "event update": { variants: { $: "type", "$<type=turn>.status": "kind" }, enums: { "$<type=tasks>.tasks[].state": TASK_STATES } },
  "GET /api/v1/sessions/:id/tools": { variants: { "$.items[]": "kind" } },
  "GET /api/v1/cron": { variants: { "$.jobs[].schedule": "kind" } },
};

// ---------------------------------------------------------------- the seeded home

function seedHome(now: number): void {
  const store = new SessionStore(mockConfig.sessionsDir, 20, mockConfig.sdkSessionsDir, { dbPath: mockConfig.dbPath });
  const at = (hoursAgo: number) => now - hoursAgo * HOUR;
  store.append(OWNER_KEY, { role: "user", channel: "imessage", senderName: "Owner", content: "Good morning", timestamp: at(30) });
  store.append(OWNER_KEY, { role: "tool_summary", channel: "imessage", content: "Used Read, Bash", toolsUsed: ["Read", "Bash"], toolCallCount: 3, timestamp: at(29.9) });
  store.append(OWNER_KEY, { role: "assistant", channel: "imessage", content: "Morning! Standup at 10.", timestamp: at(29.8) });
  const head = `${formatGroupTag("Book club")} ${formatGroupLineHead("Sam")}`;
  store.append(OWNER_KEY, { role: "user", channel: "telegram", senderName: "Sam", content: `${head}Who brings the cake?`, timestamp: at(20),
    groupOrigin: { title: "Book club", chat: GROUP_KEY } });
  const requestId = randomUUID();
  store.append(OWNER_KEY, { role: "user", channel: "web", content: "Is the release branch green?", requestId, timestamp: at(2) });
  store.append(OWNER_KEY, { role: "assistant", channel: "web", content: "It is green.", requestId, turnId: requestId, timestamp: at(1.9) });
  store.setSdkSessionId(OWNER_KEY, "sdk-owner-1");
  store.updateStats(OWNER_KEY, { costUsd: 0.12, inputTokens: 1200, outputTokens: 300, cacheReadTokens: 9000, cacheCreationTokens: 400, contextUsed: 42_000, contextMax: 200_000,
    contextBreakdown: [{ name: "Messages", tokens: 30_000 }, { name: "System prompt", tokens: 12_000 }] });
  store.ensureEntry(GROUP_KEY);
  store.setChatTitle(GROUP_KEY, "Book club");
  store.append(GROUP_KEY, { role: "user", channel: "telegram", senderName: "Sam", content: "Who brings the cake?", timestamp: at(20) });
  store.append(GROUP_KEY, { role: "assistant", channel: "telegram", content: "Mika said she would.", timestamp: at(19.9) });

  // The owner's SDK transcript: tool calls for /tools, the window for /context.
  mkdirSync(mockConfig.sdkSessionsDir, { recursive: true });
  const line = (type: string, ms: number, content: unknown) =>
    JSON.stringify({ type, uuid: randomUUID(), timestamp: new Date(ms).toISOString(), isSidechain: false, message: { role: type, content } });
  writeFileSync(join(mockConfig.sdkSessionsDir, "sdk-owner-1.jsonl"), [
    line("user", at(2), "Is the release branch green?"),
    line("assistant", at(1.99), [{ type: "tool_use", id: "toolu_1", name: "Bash", input: { command: "gh run list --branch release", description: "List runs" } }]),
    line("user", at(1.98), [{ type: "tool_result", tool_use_id: "toolu_1", content: "completed success" }]),
    line("assistant", at(1.95), [{ type: "text", text: "It is green." }]),
  ].join("\n") + "\n");

  const workspace = mockConfig.workspaceDir;
  const memory = join(workspace, "memory");
  for (const dir of ["people", "topics"]) mkdirSync(join(memory, dir), { recursive: true });
  writeFileSync(join(memory, "MEMORY.md"), "# Memory\n\nLives in Seattle. Pour-over first thing.\n");
  // The owner's own record, whose zone the Cost page's days are counted in (not this machine's).
  writeFileSync(join(memory, "people", "owner.md"), "---\nname: Owner\ntimezone: Pacific/Auckland\n---\nThe owner.\n");
  writeFileSync(join(memory, "people", "sam.md"), "---\nname: Sam Okafor\naliases: [Sammy]\ntimezone: Europe/London\n---\nClimbing crew.\n");
  writeFileSync(join(memory, "topics", "coffee.md"), "---\ndescription: Beans and grinders\n---\nLight roasts.\n");
  const shelf = join(workspace, "shelf");
  mkdirSync(join(shelf, "Kyoto trip"), { recursive: true });
  writeFileSync(join(shelf, "notes.md"), "# Notes\n");
  writeFileSync(join(shelf, "Kyoto trip", "itinerary.md"), "# Day 1\n");
  seedTodos(join(mockConfig.tomoHome, "data", "todos"));
  seedCostLedger(mockConfig.tomoHome, { now: COST_NOW, days: 20 });
  for (const key of seedCostSpaces(mockConfig.tomoHome, { now: COST_NOW })) {
    store.ensureEntry(key);
    store.append(key, { role: "user", channel: "web", content: "Hello", timestamp: at(3) });
    store.append(key, { role: "assistant", channel: "web", content: "Hi.", timestamp: at(2.9) });
  }
  // A web message the last run took and never settled: interrupted at this start, for the owner to dismiss.
  mkdirSync(join(mockConfig.tomoHome, "data", "web"), { recursive: true });
  writeFileSync(join(mockConfig.tomoHome, "data", "web", "requests.jsonl"),
    JSON.stringify({ op: "recv", id: INTERRUPTED, digest: "0".repeat(64), ts: at(3), text: "Book the table" }) + "\n");
  writeFileSync(join(mockConfig.tomoHome, "config.json"), JSON.stringify({
    model: "claude-sonnet-5",
    mcpServers: { notes: { type: "stdio", command: "notes-mcp", args: ["--read-only"] }, docs: { type: "http", url: "https://docs.example.test/mcp", headers: { Authorization: "Bearer fake-test-value" } } },
  }, null, 2));
}

// ---------------------------------------------------------------- reading the event stream

function openStream(web: WebService, query: string): { text: () => string; stop: () => void } {
  const controller = new AbortController();
  let text = "";
  void fetch(`${web.base}/api/v1/events${query}`, { headers: { ...API_HEADERS, cookie: web.cookie }, signal: controller.signal }).then(async (response) => {
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      text += decoder.decode(value, { stream: true });
    }
  }).catch(() => {});
  return { text: () => text, stop: () => controller.abort() };
}

/** The complete frames of an SSE text: `event:` and the JSON of `data:`. */
function frames(text: string): Array<{ event: string; data: unknown }> {
  return text.split("\n\n").slice(0, -1).flatMap((frame) => {
    const lines = frame.split("\n");
    const event = lines.find((line) => line.startsWith("event: "))?.slice(7);
    const data = lines.filter((line) => line.startsWith("data: ")).map((line) => line.slice(6)).join("\n");
    return event && data ? [{ event, data: JSON.parse(data) as unknown }] : [];
  });
}

// ---------------------------------------------------------------- the test

// One test drives a seeded home through every pinned route: 1.5 s on CI, 2.1 s here, with waits
// of up to 10 s each on a turn's end and a stream's frames. The limit is over those waits, so a
// slow turn fails on the wait that names it.
it("the web API's responses keep the shapes pinned in tests/fixtures/web-api-shapes.json", { timeout: 60_000 }, async () => {
  const now = Date.now();
  resetConfig({ subsessions: { ...mockConfig.subsessions, enabled: true, maxRunning: 3 }, tomoHome: mockConfig.tomoHome });
  (mockConfig as unknown as { push: { relay: string } }).push = { relay: "https://relay.example.test" };
  mockConfig.owner = { name: "owner", displayName: "Owner", telegram: ["test-owner"], imessage: [] };
  seedHome(now);
  watchBus.reset();

  // Turns wait here while the test holds them: what a sample shows is the test's choice, never the clock's.
  let gate: Promise<void> = Promise.resolve();
  const hold = (): (() => void) => {
    let open!: () => void;
    gate = new Promise<void>((resolve) => { open = resolve; });
    return () => { open(); gate = Promise.resolve(); };
  };
  mockSdk.responseFn = async () => { await gate; return "mock response"; };

  const agent = new Agent();
  const home = new HomeService({ workspaceDir: mockConfig.workspaceDir, lastGoodPath: join(mockConfig.tomoHome, "data", "home", "last-good.json"), pollMs: 10, debounceMs: 0 });
  const usage = new UsageCache(() => fetchUsage({ loadCredentials: async () => ({ claudeAiOauth: { accessToken: "fake-test-token", expiresAt: now + HOUR, subscriptionType: "max_20x" } }),
    fetchImpl: async () => new Response(JSON.stringify({ five_hour: { utilization: 31.5, resets_at: new Date(now + 2 * HOUR).toISOString() }, seven_day: { utilization: 12, resets_at: new Date(now + 50 * HOUR).toISOString() } }), { status: 200 }) }));
  const channel = new WebChannel(mockConfig.owner, undefined, {
    uploads: { dir: uploadsDir(mockConfig.tomoHome), workspaceDir: mockConfig.workspaceDir, fileDir: mockConfig.workspaceDir },
    shelfWorkspace: mockConfig.workspaceDir,
    journal: new WebRequestJournal(join(mockConfig.tomoHome, "data", "web", "requests.jsonl")),
    compact: (key, settled) => agent.requestOwnerCompact(key, settled),
    stop: (key) => agent.stopTurn(key),
    toolCommand: (key, toolUseId) => agent.readToolCommand(key, toolUseId),
    usage: (refresh) => usage.get(refresh),
    models: { view: (key) => agent.webModelView(key), switch: (key, model, from) => agent.switchModelFromWeb(key, model, from) },
    push: agent.push,
    home: { view: () => home.web(), snapshot: (input) => home.deliverSnapshot(input) },
    subsessions: agent.webSubsessions(),
    questions: agent.webQuestions(),
  });
  agent.addChannel(channel);
  agent.addChannel(new MockChannel("telegram"));
  agent.onSubsessionsChanged(() => channel.publishSubsessionsChanged());
  home.attachWeb({ publish: (event) => channel.events.publish(event), available: () => true, mayShowTask: (key) => channel.mayShowTask(key) });
  await agent.start();
  home.start();
  // The memory loop's marks: a write and an open check on a topic.
  const db = openTomoDb(mockConfig.dbPath);
  db.run("INSERT INTO memory_writes (at, origin, tool, path, removed, added) VALUES (?, 'turn', 'memory_write', 'topics/coffee.md', '', 'Light roasts.')", now - HOUR);
  db.run(`INSERT INTO memory_checks (created_at, write_ids, first_write_at, path, lines, lens, verdict, reason, evidence, status)
    VALUES (?, '[1]', ?, 'topics/coffee.md', 'Light roasts.', 'temporal', 'fail', 'reason', 'evidence', 'open')`, now - HOUR, now - HOUR);
  db.close();

  const options: WebSupervisorOptions = {
    owner: mockConfig.owner, sessionsDir: mockConfig.sessionsDir, sdkSessionsDir: mockConfig.sdkSessionsDir, tomoHome: mockConfig.tomoHome,
    workspaceDir: mockConfig.workspaceDir, cronDbPath: mockConfig.dbPath, port: 0, uploadsEnabled: true, fileUploadsEnabled: true,
    mcpStatus: async () => [{ key: OWNER_KEY, connections: [{ name: "notes", status: "connected", tools: [{ name: "search", description: "Search the notes", readOnly: true }] },
      { name: "docs", status: "failed", error: "connection refused" }] }],
    mcpOAuth: () => [{ name: "docs", oauth: "login-required" }], subsessionsViewed: () => agent.subsessionsViewed(),
  };
  const assetsDir = join(mockConfig.tomoHome, "web-assets");
  mkdirSync(assetsDir, { recursive: true });
  writeFileSync(join(assetsDir, "index.html"), "<!doctype html><title>Tomo</title>");
  const machine = new MachineMonitor({
    source: {
      platform: "macos", cpuTimes: async () => ({ busy: 400, total: 1000, cores: 8 }), load: () => [1.5, 1.2, 0.9], uptimeSeconds: () => 86_400,
      memory: async () => ({ totalBytes: 16 * 1024 ** 3, usedBytes: 9 * 1024 ** 3 }), strain: async () => ({ swap: { totalBytes: 2 * 1024 ** 3, usedBytes: 1024 ** 3 }, pressure: "normal" }),
      processes: async () => [{ pid: 1, ppid: 0, name: "launchd", cpuMs: 10, rssBytes: 1e6 }],
      volume: async () => ({ device: "1", mountName: "", totalBytes: 5e11, usedBytes: 2e11, freeBytes: 3e11 }),
    },
    daemonPid: 2, webPid: 3, paths: [{ role: "data", path: mockConfig.tomoHome }], wait: async () => {},
  });
  const web: WebService = await startWebService({
    now: () => COST_NOW, data: new WebData(options), machine, assetsDir, uploadsDir: uploadsDir(mockConfig.tomoHome), uploadKinds: { images: true, files: true },
    externalOrigin: "https://tomo.example-tailnet.ts.net", tailnetPairing: { enabled: true, owner: "owner@example.test" },
    subscribe: (fn) => channel.events.subscribe(fn), rpc: (input) => answerRpc(channel, options, input) as Promise<unknown>,
  });

  const samples = new Map<string, unknown[]>();
  const keep = (endpoint: string, value: unknown) => { samples.set(endpoint, [...samples.get(endpoint) ?? [], value]); return value; };
  const read = async <T = Record<string, unknown>>(endpoint: string, path: string): Promise<T> => {
    const response = await web.get(path);
    expect(response.status, `${endpoint}: ${response.text}`).toBe(200);
    return keep(endpoint, response.json()) as T;
  };
  const write = async <T = Record<string, unknown>>(endpoint: string, method: string, path: string, body: unknown, status = 200): Promise<T> => {
    const response = await web.send(method, path, body);
    expect(response.status, `${endpoint}: ${response.text}`).toBe(status);
    return keep(endpoint, response.json()) as T;
  };

  try {
    // Pairing, as a device on the tailnet asks through Serve (no login yet).
    const serve = { cookie: undefined, host: "tomo.example-tailnet.ts.net" };
    keep("GET /api/v1/pair", (await web.call("/api/v1/pair", { headers: serve })).json());
    const paired = await web.call("/api/v1/pair", { method: "POST", headers: { ...serve, origin: "https://tomo.example-tailnet.ts.net", "tailscale-user-login": "owner@example.test" } });
    expect(paired.status, paired.text).toBe(200);
    keep("POST /api/v1/pair", paired.json());

    // The event stream, open before anything happens, read whole at the end.
    const stream = openStream(web, "");
    await read("GET /api/v1/bootstrap", `/api/v1/bootstrap?t=${WEB_TEST_TOKEN}`);
    await read("GET /api/v1/sessions", "/api/v1/sessions");
    await read("GET /api/v1/sessions/:id/messages", `/api/v1/sessions/${OWNER_ID}/messages`);
    await read("GET /api/v1/sessions/:id/messages", `/api/v1/sessions/${GROUP_ID}/messages`);
    await read("GET /api/v1/sessions/:id/tools", `/api/v1/sessions/${OWNER_ID}/tools?from=0`);
    await read("GET /api/v1/sessions/:id/context", `/api/v1/sessions/${OWNER_ID}/context`);

    // Chat: an upload, a message with it, its receipt as it settles, Tomo's reaction, a dismissed interrupted one, Stop.
    const staged = async () => {
      const response = await web.call(`/api/v1/uploads?targetId=${OWNER_ID}`, { method: "POST", headers: { ...web.mutationHeaders(), "content-type": "application/octet-stream" }, body: ONE_PIXEL_PNG });
      expect(response.status, response.text).toBe(201);
      return keep("POST /api/v1/uploads", response.json()) as { uploadId: string };
    };
    const picture = await staged();
    await write("DELETE /api/v1/uploads/:id", "DELETE", `/api/v1/uploads/${(await staged()).uploadId}`, {});
    // One after the other: a message sent during a turn may join it, which its receipt says.
    // Its turn is held until the answer is back: a turn settled first takes the text off the receipt the answer shows.
    const send = async (input: Record<string, unknown>) => {
      const requestId = randomUUID();
      const open = hold();
      await write("POST /api/v1/messages", "POST", "/api/v1/messages", { requestId, targetId: OWNER_ID, ...input }, 202);
      open();
      await vi.waitFor(async () => expect((await web.get(`/api/v1/messages/${requestId}`)).json()).toMatchObject({ state: "completed" }), { timeout: 10_000, interval: 20 });
      await read("GET /api/v1/messages/:id", `/api/v1/messages/${requestId}`);
      return requestId;
    };
    const requestId = await send({ text: "Here is the photo", images: [picture.uploadId] });
    await send({ text: "And thanks" });
    await read("GET /api/v1/messages/:id", `/api/v1/messages/${INTERRUPTED}`);
    await channel.reactToMessage("owner", requestId, "like");
    await write("POST /api/v1/messages/:id/dismiss", "POST", `/api/v1/messages/${INTERRUPTED}/dismiss`, {});
    await write("POST /api/v1/stop", "POST", "/api/v1/stop", {});

    // What the live session reports on the bus: tool calls, background tasks, a suggestion.
    const ts = Date.now();
    watchBus.publish({ type: "tool.start", ts, sessionKey: OWNER_KEY, tool: "Bash", toolUseId: "toolu_9", title: "Run the tests" });
    watchBus.publish({ type: "tool.end", ts, sessionKey: OWNER_KEY, tool: "Bash", toolUseId: "toolu_9", ok: true });
    watchBus.publish({ type: "tasks", ts, sessionKey: OWNER_KEY, tasks: [
      { taskId: "bash1", taskType: "local_bash", description: "npm test", toolUseId: "toolu_9", ambient: false, background: true, startedAt: ts },
      { taskId: "agent1", taskType: "local_agent", subagentType: "Explore", description: "Find the flaky test", ambient: false, background: true, startedAt: ts },
    ] });
    watchBus.publish({ type: "tasks", ts, sessionKey: OWNER_KEY, tasks: [{ taskId: "bash1", taskType: "local_bash", description: "npm test", toolUseId: "toolu_9", ambient: false, background: true, startedAt: ts }],
      ended: [{ taskId: "agent1", status: "completed" }] });
    watchBus.publish({ type: "sdk", ts, sessionKey: OWNER_KEY, signal: { kind: "suggestion", text: "Run it again" } });
    for (const signal of [{ kind: "tool_progress", toolUseId: "toolu_9", tool: "Bash", elapsedSeconds: 12 }, { kind: "retry", attempt: 1, maxRetries: 3, delayMs: 2000, error: "overloaded" },
      { kind: "error", error: "overloaded" }] as const) watchBus.publish({ type: "sdk", ts, sessionKey: OWNER_KEY, signal });
    await vi.waitFor(() => expect(channel.snapshot().tasks.length).toBeGreaterThan(0), { timeout: 5_000, interval: 20 });
    await read("GET /api/v1/sessions/:id/tasks/:taskId/command", `/api/v1/sessions/${OWNER_ID}/tasks/bash1/command`);

    // Questions with options, put to the owner in the app: one is open as the stream below starts.
    const askOwner = async (args: Record<string, unknown>) => {
      const tools = (createTomoInternalMcpServer(agent.toolPorts, OWNER_KEY) as unknown as { tools: Array<{ name: string; handler: (args: unknown, extra: unknown) => Promise<{ isError?: boolean; content: unknown }> }> }).tools;
      const asked = await tools.find((tool) => tool.name === "ask_owner")!.handler(args, OWN_THREAD_CALL);
      expect(asked.isError, JSON.stringify(asked.content)).not.toBe(true);
      return channel.decisionsFor().at(-1)!.id;
    };
    const choices = [{ label: "Merge now" }, { label: "Wait for the docs", detail: "tomorrow at the earliest" }];
    await askOwner({ question: "Which day?", options: choices, recommended: 1 });

    // The stream as a first login opens it, while the suggestion stands (the next turn takes it back).
    const first = openStream(web, "?bootstrap=1");
    await vi.waitFor(() => expect(first.text()).toContain("event: bootstrap"), { timeout: 5_000, interval: 20 });
    first.stop();

    // The home's status at two moments chosen on purpose, as the room reads it and as it is pushed: a turn
    // open with a tool, a subagent and a retry; then all quiet. Every field that only one of them has is
    // then optional whatever other moments the stream happens to catch.
    const pushed = (match: (status: Record<string, unknown>) => boolean) => vi.waitFor(() => expect(frames(stream.text()).some(({ event, data }) => {
      const update = data as { type?: string; status?: Record<string, unknown> };
      return event === "update" && update.type === "home-status" && !!update.status && match(update.status);
    })).toBe(true), { timeout: 5_000, interval: 20 });
    const busy = (status: Record<string, unknown>) => status.working === true && !!status.by && !!status.tool && !!status.trouble
      && (status.subagents as unknown[]).length > 0 && status.idleSince === undefined;
    const quiet = (status: Record<string, unknown>) => status.working === false && typeof status.idleSince === "number" && status.by === undefined
      && status.tool === undefined && status.trouble === undefined && (status.subagents as unknown[]).length === 0;
    const heldId = randomUUID();
    const release = hold();
    await write("POST /api/v1/messages", "POST", "/api/v1/messages", { requestId: heldId, targetId: OWNER_ID, text: "Hold on" }, 202);
    await vi.waitFor(() => expect(home.status().working).toBe(true), { timeout: 5_000, interval: 20 });
    const later = Date.now();
    const bash = { taskId: "bash1", taskType: "local_bash", description: "npm test", toolUseId: "toolu_9", ambient: false, background: true, startedAt: ts };
    watchBus.publish({ type: "tool.start", ts: later, sessionKey: OWNER_KEY, tool: "Read", toolUseId: "toolu_10", title: "Read the notes" });
    watchBus.publish({ type: "tasks", ts: later, sessionKey: OWNER_KEY, tasks: [bash,
      { taskId: "agent2", taskType: "local_agent", subagentType: "Explore", description: "Find the slow test", ambient: false, background: true, startedAt: later }] });
    watchBus.publish({ type: "sdk", ts: later, sessionKey: OWNER_KEY, signal: { kind: "retry", attempt: 1, maxRetries: 3, delayMs: 2000, error: "overloaded" } });
    await pushed(busy);
    expect(busy((await read<{ status: Record<string, unknown> }>("GET /api/v1/home", "/api/v1/home")).status)).toBe(true);
    watchBus.publish({ type: "tool.end", ts: later, sessionKey: OWNER_KEY, tool: "Read", toolUseId: "toolu_10", ok: true });
    watchBus.publish({ type: "tasks", ts: later, sessionKey: OWNER_KEY, tasks: [bash], ended: [{ taskId: "agent2", status: "completed" }] });
    release();
    await vi.waitFor(async () => expect((await web.get(`/api/v1/messages/${heldId}`)).json()).toMatchObject({ state: "completed" }), { timeout: 10_000, interval: 20 });
    // A tool call after a retry means the retry worked: the trouble goes.
    watchBus.publish({ type: "tool.start", ts: later, sessionKey: OWNER_KEY, tool: "Read", toolUseId: "toolu_11", title: "Read the notes" });
    watchBus.publish({ type: "tool.end", ts: later, sessionKey: OWNER_KEY, tool: "Read", toolUseId: "toolu_11", ok: true });
    await vi.waitFor(() => expect(quiet(home.status() as unknown as Record<string, unknown>)).toBe(true), { timeout: 5_000, interval: 20 });
    await pushed(quiet);
    expect(quiet((await read<{ status: Record<string, unknown> }>("GET /api/v1/home", "/api/v1/home")).status)).toBe(true);

    // Sub-sessions: one waiting on the owner, one finished with a report, one cancelled (no context reading).
    const service = agent.subsessions!;
    expect(service.spawn(OWNER_KEY, { title: "Bump the dependencies", brief: "Bump them and open a PR.", quote: ["bump the deps"] }).ok).toBe(true);
    expect(service.spawn(OWNER_KEY, { title: "Ship the changelog", brief: "Write it and open a PR." }).ok).toBe(true);
    // Each first turn over before anything is read: a turn's end records the context reading the list shows.
    await vi.waitFor(() => expect([service.get("s1")?.lastTurnAt, service.get("s2")?.lastTurnAt]).not.toContain(undefined), { timeout: 10_000, interval: 20 });
    expect(service.spawn(OWNER_KEY, { title: "Retire the old docs", brief: "Remove the old docs site." }).ok).toBe(true);
    await vi.waitFor(() => expect(service.get("s3")?.lastTurnAt).toBeDefined(), { timeout: 10_000, interval: 20 });
    await service.cancel("s3", "Not needed after all");
    expect(service.get("s3")?.status).toBe("cancelled");
    service.postUpdate("task:s1", "Found a breaking change");
    service.setPlan("task:s1", [{ step: "Open the PR", status: "in_progress" }], [{ step: "Read the release notes", result: "one breaking change" }]);
    expect((await service.ask("task:s1", "Open a draft PR?")).ok).toBe(true);
    expect(service.finish("task:s2", "Changelog is in PR #731.", "Review and merge PR #731").ok).toBe(true);
    await read("GET /api/v1/subsessions", "/api/v1/subsessions?groups=1");
    await read("GET /api/v1/subsessions", "/api/v1/subsessions");
    await read("GET /api/v1/subsessions/:id", "/api/v1/subsessions/s1?groups=1");
    const finished = await read<{ reportSeq: number }>("GET /api/v1/subsessions/:id", "/api/v1/subsessions/s2?groups=1");
    await read("GET /api/v1/subsessions/:id", "/api/v1/subsessions/s3?groups=1");
    await write("POST /api/v1/subsessions/:id/messages", "POST", "/api/v1/subsessions/s1/messages?groups=1", { requestId: randomUUID(), text: "Yes, a draft" });
    await write("POST /api/v1/subsessions/:id/done", "POST", "/api/v1/subsessions/s2/done?groups=1", { report: finished.reportSeq });

    // The questions: a task's one picked, one of Tomo's own answered in words before a late pick, one open.
    expect(service.spawn(OWNER_KEY, { title: "Cut the release", brief: "Cut it." }).ok).toBe(true);
    await vi.waitFor(() => expect(service.get("s4")?.lastTurnAt).toBeDefined(), { timeout: 10_000, interval: 20 });
    expect((await service.ask("task:s4", "Merge it?", { options: choices })).ok).toBe(true);
    const ofTask = await askOwner({ task: "s4" });
    await write("POST /api/v1/decisions/:id/answer", "POST", `/api/v1/decisions/${ofTask}/answer`, { requestId: randomUUID(), option: 1 });
    await read("GET /api/v1/subsessions/:id", "/api/v1/subsessions/s4?groups=1");
    // Asked again, with one recommended, and picked on the task's own page.
    expect((await service.ask("task:s4", "Merge it now?", { options: choices, recommended: 0 })).ok).toBe(true);
    const onPage = await read<{ decision: { id: number } }>("GET /api/v1/subsessions/:id", "/api/v1/subsessions/s4?groups=1");
    await write("POST /api/v1/decisions/:id/answer", "POST", `/api/v1/decisions/${onPage.decision.id}/answer`, { requestId: randomUUID(), option: 1, to: "task" });
    const inWords = await askOwner({ question: "Which venue?", options: choices, recommended: 1 });
    await send({ text: "Neither, keep looking" });
    await write("POST /api/v1/decisions/:id/answer", "POST", `/api/v1/decisions/${inWords}/answer`, { requestId: randomUUID(), option: 0 });
    await askOwner({ question: "Which caterer?", options: choices });
    await read("GET /api/v1/sessions/:id/messages", `/api/v1/sessions/${OWNER_ID}/messages`);

    // Home and Now: the room once its file is broken (the last good scene, with the problem).
    writeFileSync(join(mockConfig.workspaceDir, "home", "scene.json"), "{ not json");
    await vi.waitFor(() => expect(home.web().problems).toBeDefined(), { timeout: 5_000, interval: 20 });
    await read("GET /api/v1/home", "/api/v1/home");
    await read("GET /api/v1/usage", "/api/v1/usage");
    await read("GET /api/v1/todos", "/api/v1/todos");
    const phone = { token: "ab".repeat(32), env: "production", kid: "0123456789abcdef", key: Buffer.alloc(32, 7).toString("base64") };
    await write("PUT /api/v1/push/device", "PUT", "/api/v1/push/device", phone);
    await write("DELETE /api/v1/push/device", "DELETE", "/api/v1/push/device", { token: phone.token });

    // The Shelf: the list, a delete and its undo, a pin.
    const listing = await read<{ items: Array<{ name: string; updatedAt: number }> }>("GET /api/v1/shelf", "/api/v1/shelf");
    const notes = listing.items.find((item) => item.name === "notes.md")!;
    const deleted = await write<{ trashed: { id: string } }>("DELETE /api/v1/shelf/file", "DELETE", "/api/v1/shelf/file", { name: "notes.md", updatedAt: notes.updatedAt, confirm: true });
    await write("POST /api/v1/shelf/restore", "POST", "/api/v1/shelf/restore", { id: deleted.trashed.id });
    await write("PUT /api/v1/shelf/pin", "PUT", "/api/v1/shelf/pin", { path: "Kyoto trip/itinerary.md", pinned: true });
    // With a project of the folder's name, for this read alone: its files say where they were made.
    const spaces = new SpaceStore(mockConfig.tomoHome);
    const project = spaces.create("Kyoto trip", undefined, "", true);
    await read("GET /api/v1/shelf", "/api/v1/shelf");
    spaces.remove(project.id);

    // The Study.
    const model = await read<{ model: { id: string } }>("GET /api/v1/models", `/api/v1/models?session=${OWNER_ID}`);
    await write("POST /api/v1/models", "POST", "/api/v1/models", { sessionId: OWNER_ID, model: model.model.id, from: model.model.id, confirm: true });
    await read("GET /api/v1/config", "/api/v1/config");
    await read("GET /api/v1/mcp", "/api/v1/mcp");
    await read("GET /api/v1/machine", "/api/v1/machine");
    await read("GET /api/v1/cost", "/api/v1/cost?top=50");
    await read("GET /api/v1/memory/tree", "/api/v1/memory/tree");
    await read("GET /api/v1/memory/file", "/api/v1/memory/file?path=topics/coffee.md");
    await read("GET /api/v1/memory/file", "/api/v1/memory/file?path=people/sam.md");
    await read("GET /api/v1/memory/search", "/api/v1/memory/search?q=Seattle");
    await read("GET /api/v1/memory/overview", "/api/v1/memory/overview");
    await read("GET /api/v1/memory/folder", "/api/v1/memory/folder?path=topics");
    await read("GET /api/v1/memory/checks", "/api/v1/memory/checks");
    for (const schedule of [{ kind: "every", everyMs: HOUR }, { kind: "cron", expr: "0 9 * * 1-5", tz: "America/Los_Angeles" }, { kind: "at", local: "2099-01-02T09:30", tz: "UTC" }]) {
      const created = await web.send("POST", "/api/v1/cron", { confirm: true, name: `Job ${schedule.kind}`, message: "Check the plants", schedule });
      expect(created.status, created.text).toBe(200);
    }
    const jobs = await read<{ jobs: Array<{ id: string; revision: string }> }>("GET /api/v1/cron", "/api/v1/cron");
    await write("PATCH /api/v1/cron/:id", "PATCH", `/api/v1/cron/${jobs.jobs[0].id}`, { revision: jobs.jobs[0].revision, confirm: true, enabled: false });
    const after = await read<{ jobs: Array<{ id: string; revision: string }> }>("GET /api/v1/cron", "/api/v1/cron");
    await write("DELETE /api/v1/cron/:id", "DELETE", `/api/v1/cron/${after.jobs[0].id}`, { revision: after.jobs[0].revision, confirm: true });

    await vi.waitFor(() => expect(stream.text()).toContain("\"type\":\"subsessions\""), { timeout: 5_000, interval: 20 });
    await vi.waitFor(() => expect(stream.text()).toContain("\"type\":\"home\""), { timeout: 5_000, interval: 20 });
    stream.stop();
    for (const frame of [...frames(stream.text()), ...frames(first.text())]) keep(`event ${frame.event}`, frame.data);
  } finally {
    await web.close();
    home.stop();
    await agent.stop();
  }

  const out = process.env.TOMO_API_SHAPES_OUT;
  if (out) {
    mkdirSync(out, { recursive: true });
    writeFileSync(join(out, "web-api-examples.json"), JSON.stringify(Object.fromEntries([...samples].sort(([a], [b]) => a.localeCompare(b))), null, 2) + "\n");
  }
  const actual = [...[...samples].flatMap(([endpoint, values]) => shapeLines(endpoint, values, RULES[endpoint])).sort(), END];
  if (out) writeFileSync(join(out, "web-api-shapes.json"), JSON.stringify(actual.slice(0, -1), null, 2) + "\n");
  let fixture: Fixture = { breaking: [], shapes: [END] };
  try { fixture = JSON.parse(readFileSync(FIXTURE, "utf8")) as Fixture; } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  const diff = classify(fixture.shapes.filter((line) => line !== END), actual.slice(0, -1));
  const pending = fixture.breaking.filter((entry) => !entry.lines);
  const unmarked = diff.breaking.filter((change) => !pending.some((entry) => covers(entry.path, change.path)));
  if (process.env.TOMO_API_SHAPES_UPDATE === "1" && unmarked.length === 0) {
    const breaking = fixture.breaking.map((entry) => entry.lines ? entry
      : { ...entry, lines: diff.breaking.filter((change) => covers(entry.path, change.path)).map((change) => change.line) });
    writeFileSync(FIXTURE, JSON.stringify({ breaking, shapes: actual } satisfies Fixture, null, 2) + "\n");
    fixture = { breaking, shapes: actual };
  }
  expect(unmarked.map((change) => change.line), "Breaking changes to what clients outside this repo decode. Release the client that no longer needs the old shape first, "
    + "then add { path, reason } to `breaking` in tests/fixtures/web-api-shapes.json and run `npm run api:shapes -- --update` (docs/regression-confidence.md)").toEqual([]);
  expect(classify(fixture.shapes.filter((line) => line !== END), actual.slice(0, -1)).additive, "New shapes: run `npm run api:shapes -- --update` to pin them").toEqual([]);
  expect(fixture.shapes, "The pinned shapes differ from the real responses: run `npm run api:shapes -- --update`").toEqual(actual);
  for (const entry of fixture.breaking) {
    expect(entry.lines, `breaking entry for ${entry.path} names nothing that changed`).not.toEqual([]);
    expect(entry.reason.trim().length > 12 && !/^(yes|ok|done|n\/a)\.?$/i.test(entry.reason.trim()), `breaking entry for ${entry.path}: give the reason (the client release that no longer needs it)`).toBe(true);
  }
});
