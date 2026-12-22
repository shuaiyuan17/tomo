/**
 * What the measurements run against: the real stack (Agent with a scripted SDK, web channel, supervised web process)
 * on made-up data, the same every time, and a control port to make things happen. Started by run.mjs, until `/stop`.
 */
import { it, vi } from "vitest";
import { appendFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join, resolve } from "node:path";

vi.mock("../../src/config.js", async () => (await import("../helpers/agent-mocks.js")).configModuleMock());
vi.mock("../../src/workspace/index.js", async () => (await import("../helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("../helpers/agent-mocks.js")).sdkModuleMock());
vi.mock("../../src/logger.js", async () => (await import("../helpers/agent-mocks.js")).loggerModuleMock());

import { Agent, MockChannel, SessionStore, installAgentTestHooks, mockConfig, mockSdk, resetConfig } from "../helpers/agent-harness.js";
import { solidPng } from "../helpers/png.js";
import { seedCostLedger } from "../helpers/cost-fixture.js";
import { WebChannel } from "../../src/channels/web.js";
import { WebSupervisor } from "../../src/web/supervisor.js";
import { watchBus } from "../../src/watch/bus.js";

installAgentTestHooks();
const HOUR = 3_600_000, MESSAGES = 1_200, CALLS = 7, TASKS = 60, AT_WORK = 4;
let seed = 7;
const random = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
const pick = <T,>(list: readonly T[]) => list[Math.floor(random() * list.length)]!;
const PHRASES = ["the pump for the garden arrives on Wednesday", "all tests pass", "let us read the log first", "the migration only renames files", "this can wait until tomorrow morning",
  "the tomatoes need a bigger pot", "I compared the two options side by side", "the picture is attached", "the itinerary is ready", "把书架的排序改成按修改时间", "需要你确认一下颜色", "预算比上个月少了一成"];
const say = (count: number) => `${Array.from({ length: count }, () => pick(PHRASES)).join(", ")}.`;
const CODE = "```ts\nexport function sortShelf(items: Item[]): Item[] {\n  const pinned = items.filter((item) => item.pinned);\n  return [...pinned, ...items.filter((item) => !item.pinned)];\n}\n```";
const TABLE = "| Part | Before | After |\n| --- | --- | --- |\n| First paint | 820 ms | 410 ms |\n| Memory | 96 MB | 71 MB |";
function reply(): string {
  const kind = random();
  if (kind < 0.45) return say(3);
  if (kind < 0.75) return `${say(2)}\n\n- **${pick(PHRASES)}**: ${say(1)}\n- ${say(1)}\n- \`npm run build\` ${say(1)}\n\n${say(2)}`;
  return `## ${pick(PHRASES)}\n\n${say(3)}\n\n${kind < 0.88 ? TABLE : CODE}\n\n${say(2)}`;
}
/** Two questions, then three replies, and so on. */
const asked = (i: number) => i % 5 < 2;
let calls = 0;
function toolCall(at: number, done = true): string {
  const id = `call_${++calls}`;
  const [name, input] = pick([["Bash", { command: "npx vitest run tests/plot.test.ts" }], ["Read", { file_path: "/repo/src/beds.ts" }], ["Grep", { pattern: "sortShelf", path: "src" }],
    ["Edit", { file_path: "/repo/src/shelf.ts", old_string: "a".repeat(200), new_string: "b".repeat(260) }], ["WebFetch", { url: "https://example.com/page", prompt: "summary" }]] as const);
  const line = (type: string, ts: number, content: unknown) => `${JSON.stringify({ type, isSidechain: false, timestamp: new Date(ts).toISOString(), message: { role: type, content: [content] } })}\n`;
  const output = Array.from({ length: 5 + Math.floor(random() * 60) }, (_, i) => `src/bed-${i}.ts:${i * 7}: ${pick(PHRASES)}`).join("\n");
  return line("assistant", at, { type: "tool_use", id, name, input }) + (done ? line("user", at + 400, { type: "tool_result", tool_use_id: id, content: output }) : "");
}

it("serves until it is told to stop", async () => {
  const dir = process.env.PERF_DIR;
  if (!dir) throw new Error("Started by tests/perf/run.mjs.");
  watchBus.reset();
  resetConfig({ identities: [{ name: "owner", channels: { telegram: "test-owner" }, replyPolicy: "last-active" }], subsessions: { ...mockConfig.subsessions, enabled: true }, tomoHome: mockConfig.tomoHome });
  const now = Date.now();

  const store = new SessionStore(mockConfig.sessionsDir, 20, mockConfig.sdkSessionsDir, { dbPath: mockConfig.dbPath });
  store.setSdkSessionId("dm:owner", "sdk-perf");
  const messages: string[] = [], transcript: string[] = [];
  for (let i = 0; i < MESSAGES; i++) {
    const timestamp = now - 60_000 - (MESSAGES - 1 - i) * 144_000;
    if (!asked(i)) for (let k = 0; k < CALLS; k++) transcript.push(toolCall(timestamp - 20_000 + k * 1_500));
    messages.push(JSON.stringify({ role: asked(i) ? "user" : "assistant", content: asked(i) ? say(1) : reply(), channel: pick(["web", "telegram"]), timestamp, seq: i + 1 }));
  }
  store.append("dm:owner", { role: "user", content: "Hello.", channel: "web", timestamp: now - (MESSAGES + 1) * 144_000 });
  appendFileSync(join(mockConfig.sessionsDir, "dm_owner.jsonl"), `${messages.join("\n")}\n`);
  mkdirSync(mockConfig.sdkSessionsDir, { recursive: true });
  const transcriptFile = resolve(mockConfig.sdkSessionsDir, "sdk-perf.jsonl");
  writeFileSync(transcriptFile, transcript.join(""));

  for (const folder of ["topics", "projects", "work"]) {
    const at = resolve(mockConfig.workspaceDir, "memory", folder);
    mkdirSync(at, { recursive: true });
    for (let i = 0; i < 40; i++) writeFileSync(join(at, `note-${i}.md`), `---\ndescription: ${say(1)}\n---\n# Note ${i}\n\n${say(20)}\n`);
  }
  for (const folder of ["garden", "travel", "reports"]) {
    const at = resolve(mockConfig.workspaceDir, "shelf", folder);
    mkdirSync(at, { recursive: true });
    for (let i = 0; i < 40; i++) if (i % 3) writeFileSync(join(at, `note-${i}.md`), `# ${folder} ${i}\n\n${reply()}\n`); else writeFileSync(join(at, `picture-${i}.png`), solidPng(1280, 800, [80 + i, 140, 120]));
  }
  seedCostLedger(mockConfig.tomoHome);

  const agent = new Agent();
  const channel = new WebChannel(mockConfig.owner, undefined, { subsessions: agent.webSubsessions() });
  const supervisor = new WebSupervisor(channel, { ...mockConfig, owner: mockConfig.owner, port: 0, cronDbPath: mockConfig.dbPath, assetsDir: process.env.PERF_ASSETS, subsessionsViewed: () => agent.subsessionsViewed() });
  channel.attach(supervisor); agent.addChannel(channel); agent.addChannel(new MockChannel("telegram"));
  agent.onSubsessionsChanged(() => channel.publishSubsessionsChanged());
  await channel.start();
  const tasks = agent.subsessions!;
  tasks.recoverAtStartup();
  const table = (tasks as unknown as { store: { mutate: (change: (table: { tasks: Record<string, unknown>[] }) => void) => void } }).store;
  for (let i = 1; i <= TASKS; i++) {
    const spawned = tasks.spawn("dm:owner", { title: `Task ${i}: ${pick(PHRASES)}`, brief: say(10), quote: [say(1)] });
    if (!spawned.ok) throw new Error(`Task ${i} was refused: ${JSON.stringify(spawned)}`);
    const endedAt = now - (TASKS - i) * 40 * 60_000;
    table.mutate((all) => Object.assign(all.tasks.find((task) => task.id === `s${i}`)!, {
      updates: Array.from({ length: 15 }, (_, k) => ({ at: now - (15 - k) * 600_000, text: say(2) })),
      ...(i > TASKS - AT_WORK ? { status: "active", activeSince: now - HOUR, activeSeenAt: now } : { status: "finished", endedAt, lastActivityAt: endedAt }),
    }));
  }

  mockSdk.responseFn = (text) => text.includes("[held]") ? new Promise<string>(() => {}) : "ok";
  const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
  const tool = (done = true) => {
    const ts = Date.now();
    appendFileSync(transcriptFile, toolCall(ts, done));
    watchBus.publish({ type: "tool.start", ts, sessionKey: "dm:owner", tool: "Bash" });
    if (done) watchBus.publish({ type: "tool.end", ts, sessionKey: "dm:owner", tool: "Bash", ok: true });
  };
  let said = 0, ticks = 0, ticking: ReturnType<typeof setInterval> | undefined;
  /** Four of the SDK's own tasks, each with something new to say. */
  const tick = () => {
    ticks++;
    watchBus.publish({ type: "tasks", ts: Date.now(), sessionKey: "dm:owner", tasks: PHRASES.slice(0, AT_WORK).map((description, i) => ({ taskId: `a${i}`, taskType: "local_agent", subagentType: "Explore", description, ambient: false, background: true,
      startedAt: now - 95_000, summary: `step ${ticks}`, toolUses: ticks, totalTokens: ticks * 1_000 })) } as never);
  };
  await new Promise<void>((done) => {
    const server = createServer((req, res) => {
      const { pathname, searchParams } = new URL(req.url!, "http://sandbox");
      const number = (name: string) => Number(searchParams.get(name) ?? 0);
      const act = async () => {
        switch (pathname) {
          case "/say": // `n` messages, close together or `slow`, each with its calls
            for (let i = 0; i < number("n"); i++, said++) {
              for (let k = 0; k < CALLS; k++) tool();
              store.append("dm:owner", { role: asked(said) ? "user" : "assistant", content: asked(said) ? say(1) : reply(), channel: "telegram", timestamp: Date.now() });
              await sleep(number("slow") ? 1_500 : 150);
            }
            break;
          case "/call": tool(false); break; // one that does not end
          case "/tasks": clearInterval(ticking); if (number("on")) { tick(); ticking = setInterval(tick, 1_000); } break;
          case "/stop": server.close(); done(); break;
          default: res.statusCode = 404;
        }
        res.end();
      };
      act().catch((error: unknown) => { console.error(error); res.statusCode = 500; res.end(); });
    });
    server.listen(0, "127.0.0.1", () => {
      const about = { url: `http://127.0.0.1:${supervisor.status().port}`, token: readFileSync(resolve(mockConfig.tomoHome, "web-token"), "utf8").trim(), control: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
      // Whole or not there: run.mjs reads it as soon as it exists.
      writeFileSync(join(dir, "sandbox.tmp"), JSON.stringify(about));
      renameSync(join(dir, "sandbox.tmp"), join(dir, "sandbox.json"));
    });
  });
  clearInterval(ticking);
  await agent.stop();
});
