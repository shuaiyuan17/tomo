/**
 * The UI gallery: a screenshot of every web UI surface and state, at four viewports and both
 * themes, for reviewing a change by eye. Run with `npm run web:gallery` (see docs/web-ui.md,
 * "Development and validation"); this file is not part of `npm test` or `npm run test:e2e`.
 *
 * Like the E2E tests it boots the real HTTP stack, child process, router, Agent and session store
 * with the deterministic SDK and transport doubles, seeds rich state, and drives Chromium. Shots
 * are named `<surface>-<state>-<viewport>-<theme>.png` and land in GALLERY_DIR. GALLERY_ONLY (a
 * comma-separated list of substrings) shoots only the names that contain one of them.
 *
 * Stability: the browser's clock is frozen at BASE and every seeded timestamp is relative to it,
 * the time zone and locale are fixed, and animations and the caret are off in each shot. What the
 * server computes from its own clock (a registry entry's last activity) still follows real time.
 *
 * A step that cannot be shot (a selector that no longer matches) does not stop the run: it is
 * recorded in `failures.json` beside the shots, and the wrapper script reports it and fails.
 */
import { afterAll, afterEach, it, vi } from "vitest";
import { chromium, expect as browserExpect, type Browser, type Page } from "@playwright/test";
import { copyFileSync, mkdirSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

vi.mock("../../src/config.js", async () => (await import("../helpers/agent-mocks.js")).configModuleMock());
vi.mock("../../src/workspace/index.js", async () => (await import("../helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("../helpers/agent-mocks.js")).sdkModuleMock());
vi.mock("../../src/logger.js", async () => (await import("../helpers/agent-mocks.js")).loggerModuleMock());

import { Agent, MockChannel, SessionStore, installAgentTestHooks, mockConfig, mockSdk } from "../helpers/agent-harness.js";
import { solidPng } from "../helpers/png.js";
import { seedCostLedger } from "../helpers/cost-fixture.js";
import { formatGroupLineHead, formatGroupTag } from "../../src/agent/inbound-markers.js";
import { WebChannel } from "../../src/channels/web.js";
import { formatReactionMarker } from "../../src/channels/text-utils.js";
import { WebSupervisor } from "../../src/web/supervisor.js";
import { watchBus } from "../../src/watch/bus.js";
import { CronStore } from "../../src/cron/store.js";
import { editJobs } from "../helpers/cron.js";
import { TodoStore } from "../../src/todos/store.js";
import { DEFAULT_TODOS } from "../../src/todos/limits.js";
import { HomeService } from "../../src/home/service.js";
import { OutgoingMediaStore, outgoingMediaDir } from "../../src/web/outgoing-media.js";
import { buildFilePath, formatFileMarker } from "../../src/channels/fileStore.js";
import { buildDocumentPath, formatDocumentMarker } from "../../src/channels/documentStore.js";
import { uploadsDir } from "../../src/web/uploads.js";
import type { WebPermissionRequest, WebPullRequest, WebSetting, WebSubsession } from "../../src/web/protocol.js";
import { machineFixture } from "../helpers/machine-fixture.js";
import { memoryChecksFixture, memoryFileFixture, memoryOverviewFixture, memoryPersonFixture } from "../helpers/memory-fixture.js";
import { mcpEntryFingerprints } from "../../src/mcp/external-config.js";

/** A sub-session API path as the page asks for it (`?groups=1&projects=1`, see `SUBSESSION_GROUPS`), for `page.route`. */
const subsessionsRoute = (path: string) => new RegExp(`/api/v1/subsessions${path.replaceAll("/", "\\/")}(\\?groups=1&projects=1)?$`);

const OUT = resolve(process.env.GALLERY_DIR || "test-results/gallery");
const ONLY = (process.env.GALLERY_ONLY ?? "").split(",").map((s) => s.trim()).filter(Boolean);
/** The browser's language (GALLERY_LOCALE, default en-US): `zh-CN` shoots the UI in Simplified Chinese. Steps find controls by their English names, so some fail under another language. */
const LOCALE = process.env.GALLERY_LOCALE || "en-US";
mkdirSync(OUT, { recursive: true });

/** The frozen "now" of every shot: Sat 14 Nov 2026, 10:30 in Los Angeles. */
const BASE = Date.UTC(2026, 10, 14, 18, 30, 0);
const TIME_ZONE = "America/Los_Angeles";

export const VIEWPORTS = {
  desktop: { width: 1440, height: 900 },
  laptop: { width: 1280, height: 720 },
  tablet: { width: 820, height: 1180 },
  phone: { width: 390, height: 844 },
} as const;
type Viewport = keyof typeof VIEWPORTS;
/** The height the full Tasks rail is shot at (tasks-full). */
const FULL_RAIL_HEIGHT = 1500;
type Theme = "light" | "dark";
const THEMES: readonly Theme[] = ["light", "dark"];
const touch = (vp: Viewport) => vp === "phone" || vp === "tablet";

const failures: { name: string; error: string }[] = [];
let shots = 0;
afterAll(() => {
  writeFileSync(join(OUT, "failures.json"), JSON.stringify(failures, null, 2));
  console.log(`gallery: ${shots} shots, ${failures.length} failed step(s) → ${OUT}`);
});

installAgentTestHooks();
let agent: Agent | undefined;
let home: HomeService | undefined;
let supervisor: WebSupervisor;
let browser: Browser | undefined;
let url: string;
let token: string;
afterEach(async () => { await browser?.close(); home?.stop(); await agent?.stop(); browser = undefined; home = undefined; agent = undefined; });

/** The permission cards the gallery shows (src/permissions/broker.ts); empty except during their steps. */
let permissionRequests: WebPermissionRequest[] = [];
const PERMISSION_READ: WebPermissionRequest = {
  id: "7a1c2a9e-0000-4000-8000-000000000001", code: "K7Q", group: "Weekend climbing crew — Yosemite trip planning 2027 (carpool, gear, permits)",
  path: "/Users/alex/Projects/trip-planner", access: "read", reason: "Read the itinerary script so I can add the carpool split to it",
  command: "cd /Users/alex/Projects/trip-planner && python3 scripts/itinerary.py --days 3 --export ./out/itinerary.md", expiresAt: BASE + 4 * 60_000 + 12_000,
};
const PERMISSION_WRITE: WebPermissionRequest = {
  id: "7a1c2a9e-0000-4000-8000-000000000002", code: "M4T", group: "Book club", path: "/Users/alex/Documents/Book club/2027 reading list.numbers",
  access: "write", reason: "Add next month's pick (Piranesi) to the shared reading list", expiresAt: BASE + 2 * 60_000 + 40_000,
};

const LONG_MD = `## Plan for the migration

Here's what I found after going through the **session store** and the \`transcriptFileStem\` helper. The short version: it's *safe*, but there are three edge cases worth knowing about.

### What changes

1. Keys drawn from \`[a-z0-9:-]\` keep their legacy stem
2. Everything else gets a 12-hex suffix:
   - \`dm:alex smith\` → \`dm_alex_smith.3f9a0c2b1d4e.jsonl\`
   - uppercase keys move too, because APFS folds case
     - nested third level item to check indentation
3. Archives follow the active file

> The migration only ever renames — it never rewrites a transcript. If two keys map to the same stem, the family is parked instead.

| Key | Legacy stem | New stem | Moves? |
| --- | --- | --- | :---: |
| \`dm:owner\` | \`dm_owner\` | \`dm_owner\` | No |
| \`imessage:any;-;alex.smith@x\` | \`imessage_any__alex_smith_x\` | \`imessage_any__alex_smith_x.9c1e0f7a2b3d\` | Yes |
| \`telegram:-100123\` | \`telegram_-100123\` | \`telegram_-100123\` | No |

\`\`\`ts
export function transcriptFileStem(key: string): string {
  const legacy = legacyTranscriptFileStem(key);
  if (/^[a-z0-9:-]+$/.test(key)) return legacy;
  return \`\${legacy}.\${createHash("sha256").update(key).digest("hex").slice(0, 12)}\`;
}
\`\`\`

And the shell side:

\`\`\`bash
ls ~/.tomo/sessions/*.jsonl | xargs -n1 basename | sort | uniq -c | sort -rn | head -20 && echo "a very long line that should scroll horizontally rather than wrap inside the code block"
\`\`\`

#### A smaller heading

A link to [the docs](https://example.com/docs/web-ui) and a bare long URL: https://example.com/a/very/long/path/that/goes/on/and/on/without/any/break/points/whatsoever/index.html?query=1&other=2

An unbroken string: aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa

---

- [x] Read the store
- [ ] Write the tests
- [ ] Ship it

A closing paragraph: the migration only renames files and never rewrites a record. If two keys map to the same file name, the whole family is parked rather than guessed at or merged.`;

/** Group chats, the owner's workspace memory and to-dos, and the scheduled jobs. */
function seedWorkspace(store: SessionStore): string {
  store.setChatTitle("telegram:-100111", "Weekend climbing crew — Yosemite trip planning 2027 (carpool, gear, permits)");
  store.append("telegram:-100111", { role: "user", content: "Who's bringing the second rope?", channel: "telegram", timestamp: BASE - 50_000 });
  store.append("telegram:-100111", { role: "assistant", content: "Sam said he would, and Priya has the spare **60 m** if his is still out for inspection.", channel: "telegram", timestamp: BASE - 45_000 });
  store.setChatTitle("telegram:-2", "Book club");
  store.append("telegram:-2", { role: "user", content: "Next month: Piranesi.", channel: "telegram", timestamp: BASE - 40_000 });
  store.setChatTitle("imessage:any;+;chat123", "Family 👪");
  store.append("imessage:any;+;chat123", { role: "user", content: "Dinner at 7?", channel: "imessage", timestamp: BASE - 30_000 });
  store.updateStats("telegram:-100111", { costUsd: 0.1, inputTokens: 100, outputTokens: 40, cacheReadTokens: 0, cacheCreationTokens: 0, contextUsed: 30_000, contextMax: 200_000 });

  const mem = resolve(mockConfig.workspaceDir, "memory");
  mkdirSync(resolve(mem, "topics"), { recursive: true });
  writeFileSync(resolve(mem, "MEMORY.md"), "# Memory\n\n- Prefers mornings\n- [Garden](topics/garden.md)\n");
  writeFileSync(resolve(mem, "topics", "garden.md"), "# Garden\n\nThree raised beds.\n");
  // The persona files for Memory's Core self (CONTINUITY.md left out: not created yet).
  writeFileSync(resolve(mockConfig.workspaceDir, "SOUL.md"), "# Soul\n\nCurious, warm and brief. Says so when unsure.\n\n## Values\n\n- Be useful before being clever\n- Keep what is private private\n");
  writeFileSync(resolve(mockConfig.workspaceDir, "AGENT.md"), "# How I work\n\n- Read before writing\n- Ask once, with a recommendation\n");
  writeFileSync(resolve(mockConfig.workspaceDir, "IDENTITY.md"), "Name: Tomo\nPronouns: they\n");
  // External MCP servers for the Study's MCP page (synthetic; their live state is the supervisor fixture below).
  writeFileSync(resolve(mockConfig.tomoHome, "config.json"), JSON.stringify({ mcpServers: {
    docs: { type: "http", url: "https://docs.example/mcp", headers: { Authorization: "Bearer synthetic" } },
    calendar: { type: "http", url: "https://calendar.example/mcp", oauth: { clientId: "synthetic" } },
    notes: { command: "notes-mcp", args: ["--stdio"], timeout: 30 },
    search: { url: "https://search.example/mcp" },
    weather: { cmd: "weather-mcp" },
  },
  // The Study's Groups page: one group with a policy, one still on the older settings, one with none.
  groupPolicies: { "telegram:-100111": { files: { write: ["~/Projects/trip"], read: ["~/Documents/topo"] }, mcpServers: ["calendar"], budget: { dailyUsd: 3 } } },
  groupSandbox: { groups: { "telegram:-2": { extraRead: ["~/Documents/books"] } } } }));

  // The Study's Todos tab: one item per section, one due, one out of snoozes, one of a group, and a short done log.
  const todos = new TodoStore(resolve(mockConfig.tomoHome, "data", "todos"), DEFAULT_TODOS);
  const day = 86_400_000; const now = Date.now();
  const todo = (daysAgo: number, input: Record<string, unknown>) => todos.add({ session: "dm:owner", source: "self", ...input } as Parameters<TodoStore["add"]>[0], now - daysAgo * day);
  const seeds = todo(20, { title: "Order seeds", next: "Place the order with the nursery", waiting_on: "me", review_in: "3d" });
  const shed = todo(16, { title: "Ask about the bike shed", next: "Wait for the reply", waiting_on: "external", review_in: "7d" });
  todos.resolve(seeds.id, { action: "done", by: "self", evidence: "https://example.com/orders/1042" }, now - 9 * day);
  todos.resolve(shed.id, { action: "drop", by: "owner", reason: "The shed is being removed." }, now - 3 * day);
  todo(9, { title: "Review the release PR", next: "Read the diff and approve or request changes", waiting_on: "owner", review_in: "7d", ref: "https://github.com/example/garden/pull/41" });
  todo(1, { title: "Build the trellis", next: "Pick between the south fence and the shed wall", waiting_on: "owner", review_in: "7d", ref: "memory/topics/garden.md", source: "owner" });
  const tap = todo(12, { title: "Call the plumber about the outdoor tap that has been leaking since the frost in early November", next: "Phone during business hours and book the earliest slot that works", waiting_on: "me", review_in: "2d" });
  for (const [daysAgo, reason] of [[10, "Their line was busy all afternoon."], [7, "Closed over the weekend."], [4, "Waiting for the callback they promised."]] as const) {
    todos.resolve(tap.id, { action: "snooze", by: "self", until: "3d", reason }, now - daysAgo * day);
  }
  todo(0.5, { title: "Pick December's book", next: "Post the poll with the three finalists", waiting_on: "me", review_in: "2d", session: "telegram:-2" });
  todo(2, { title: "Upstream fix for the calendar sync bug", next: "Watch the issue; upgrade once a release ships", waiting_on: "external", review_in: "14d", ref: "example/calendar-sync#1203" });

  // The jobs live in Tomo's database (cron_jobs), so the store opens its path.
  const cronPath = mockConfig.dbPath;
  const cron = new CronStore(cronPath);
  cron.add({ name: "Morning brief", schedule: { kind: "cron", expr: "30 8 * * *" }, message: "Send the morning brief: today's calendar, the weather for the walk to work, and anything that came in overnight and needs an answer before nine.\n\nKeep it to five lines. Skip the weather at weekends.", sessionKey: "dm:owner" });
  cron.add({ name: "Water the seedlings — check the soil moisture in all three beds first", schedule: { kind: "every", everyMs: 3 * 3_600_000 }, message: "Remind me to water", sessionKey: "dm:owner" });
  cron.add({ name: "Dentist reminder", schedule: { kind: "at", at: new Date(Date.now() + 2 * 3_600_000).toISOString() }, message: "Dentist at 4", sessionKey: "dm:owner", deleteAfterRun: true });
  cron.add({ name: "Book club poll", schedule: { kind: "cron", expr: "0 18 * * 5" }, message: "Post poll", sessionKey: "telegram:-2" });
  cron.add({ name: "Parked one-shot", schedule: { kind: "at", at: "1h" }, message: "Was interrupted", sessionKey: "dm:owner", deleteAfterRun: true });
  // Pin the times to BASE (the store computed them from the real clock), and park and pause two.
  editJobs(cronPath, (jobs) => {
    const byName = (name: string) => jobs.find((j) => j.name === name) ?? {};
    for (const job of jobs) { if (typeof job.createdAt === "number") job.createdAt = BASE - 7 * 86_400_000; }
    Object.assign(byName("Morning brief"), { nextRunAt: Date.UTC(2026, 10, 15, 16, 30), lastStatus: "ok", lastRunAt: BASE - 2 * 3_600_000 });
    Object.assign(byName("Water the seedlings — check the soil moisture in all three beds first"), { nextRunAt: BASE + 3 * 3_600_000, lastStatus: "error", lastRunAt: BASE - 26 * 3_600_000 });
    Object.assign(byName("Dentist reminder"), { nextRunAt: BASE + 2 * 3_600_000, schedule: { kind: "at", at: new Date(BASE + 2 * 3_600_000).toISOString() } });
    Object.assign(byName("Book club poll"), { enabled: false, nextRunAt: Date.UTC(2026, 10, 21, 2, 0) });
    Object.assign(byName("Parked one-shot"), { enabled: false, lastStatus: "interrupted", lastRunAt: BASE - 3_600_000, interruptedAt: BASE - 3_600_000, nextRunAt: null });
  });
  // The Study's Cost tab: ten weeks of ledger and a quota sample (the server's own clock decides "today").
  seedCostLedger(mockConfig.tomoHome);
  return cronPath;
}

/** A valid one-page PDF showing `text` (Helvetica, no other resources). */
function onePagePdf(text: string): Buffer {
  const stream = `BT /F1 28 Tf 72 700 Td (${text.replace(/[()\\]/g, "\\$&")}) Tj ET`;
  const objects = ["<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`, "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"];
  let out = "%PDF-1.4\n";
  const offsets = objects.map((body, i) => { const at = out.length; out += `${i + 1} 0 obj\n${body}\nendobj\n`; return at; });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, "latin1");
}

const TRIP_MD = `# Kyoto, three days

A short plan — **trains booked**, rooms still open.

## Days

| Day | Where | Notes |
|---|---|---|
| 1 | Arashiyama | Bamboo grove early, before 8 |
| 2 | Fushimi Inari | Hike to the top, lunch at the base |
| 3 | Nishiki market | Knives for Mom |

## To do

- [x] Shinkansen tickets
- [ ] Ryokan for night 2
- [ ] Pocket wifi

> Leave a free afternoon; it always fills up.

\`\`\`sh
open https://example.com/kyoto-map
\`\`\`
`;

/** The owner's conversation: channels, an image, a reply quote, long markdown, and the SDK's tool calls and a subagent. */
function seedConversation(store: SessionStore): void {
  store.setSdkSessionId("dm:owner", "sdk-rich");
  const dir = resolve(mockConfig.workspaceDir, "memory", "incoming-images", "2026-11-13");
  mkdirSync(dir, { recursive: true });
  const image = resolve(dir, "123533_telegram_test-owner_abcd1234.png");
  writeFileSync(image, solidPng(640, 400));
  const day1 = BASE - 26 * 3_600_000;
  const add = (role: "user" | "assistant", content: string, channel: string, timestamp: number) => store.append("dm:owner", { role, channel, content, timestamp });
  add("user", "Hey, can you look at the transcript migration and tell me if it's safe to ship?", "web", day1);
  add("assistant", "Sure — give me a minute to read through it.", "telegram", day1 + 60_000);
  // A Telegram reaction on it: a pill on the message and one quiet line, not a bubble.
  add("user", formatReactionMarker("love", "Sure — give me a minute to read through it."), "telegram", day1 + 90_000);
  add("assistant", "NO_REPLY", "telegram", day1 + 91_000);
  add("user", `[Sent an image, saved to: ${image}] this is what I see in Finder`, "telegram", day1 + 120_000);
  // Three pictures in one message: the full-size view pages through them (image-view steps).
  const pictures = ([[640, 400, [0xd9, 0x77, 0x57]], [480, 480, [0x5b, 0x8d, 0xd9]], [400, 560, [0x6a, 0xb0, 0x7a]]] as const).map(([w, h, rgb], i) => {
    const path = resolve(dir, `123534_telegram_test-owner_page${i}.png`);
    writeFileSync(path, solidPng(w, h, rgb));
    return path;
  });
  add("user", `[Sent 3 images, saved to: ${pictures.join(", ")}] three angles`, "telegram", day1 + 125_000);
  // Files from Telegram: a Markdown plan and a long log, each opened in place (file-preview steps).
  const saveFile = (filename: string, text: string) => {
    const path = buildFilePath(mockConfig.workspaceDir, "text/plain", { sessionKey: "telegram_test-owner", filename, timestamp: new Date(day1) }).fullPath;
    mkdirSync(resolve(path, ".."), { recursive: true });
    writeFileSync(path, text);
    return { filename, mimeType: filename.endsWith(".md") ? "text/markdown" : "text/plain", byteSize: Buffer.byteLength(text), status: "saved" as const, savedPath: path };
  };
  const logLines = Array.from({ length: 12_000 }, (_, i) => `2026-11-13T09:${String(Math.floor(i / 200) % 60).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}Z INFO worker-${i % 4} handled request ${i} in ${(i * 7) % 300} ms`);
  add("user", `${formatFileMarker([saveFile("trip-plan.md", TRIP_MD), saveFile("server.log", logLines.join("\n"))])} plan and the log from last night`, "telegram", day1 + 150_000);
  const pdf = buildDocumentPath(mockConfig.workspaceDir, "application/pdf", { sessionKey: "telegram_test-owner", guid: "pdf00001", filename: "q3-report", timestamp: new Date(day1) }).fullPath;
  mkdirSync(resolve(pdf, ".."), { recursive: true });
  writeFileSync(pdf, onePagePdf("Q3 report: revenue up 12%"));
  add("user", `${formatDocumentMarker(1, [pdf])} and the report`, "telegram", day1 + 160_000);
  add("assistant", "Picked up the stale #383 and split it into 3 PRs, the first is merged", "imessage", day1 + 180_000);
  add("user", '[replying to: "Picked up the stale #383 and split it into 3 PRs, the first…"] nice!! and the second?', "imessage", day1 + 240_000);
  add("assistant", "The second is in review; the third waits on it.", "imessage", day1 + 245_000);
  // An iMessage Tomo only liked (react_to_message in the SDK transcript below): a 👍 on its bubble, no "No reply".
  add("user", "ok", "imessage", day1 + 250_000);
  add("assistant", "NO_REPLY", "imessage", day1 + 252_000);
  const q = BASE - 40 * 60_000;
  add("user", "Walk me through the plan in detail please, with a table of the keys and some code.", "web", q);
  add("assistant", LONG_MD, "web", q + 50_000);
  add("user", "Perfect. One more: a very long message from me to see how my own bubble wraps when it goes on for several lines, including a URL https://example.com/owner/project/pull/513/files#diff-0123456789abcdef0123456789abcdef and `inline code` too.\nSecond line\nThird line", "web", q + 120_000);
  add("assistant", "Short answer: yes.", "web", q + 125_000);
  add("user", formatReactionMarker("like", "Short answer: yes."), "web", q + 130_000);
  add("assistant", "NO_REPLY", "web", q + 131_000);
  // A turn of Tomo's own tools (tomo-internal): rows as sentences, cards (see ACTIVITY below).
  add("user", "Can you have someone design the activity cards, tell the book club, and remind me tomorrow morning?", "web", q + 200_000);
  add("assistant", "Done: s2 is on the design, the book club has the note, and there's a reminder for 8:30 tomorrow.", "web", q + 260_000);
  // A second turn: memory writes (one card) after a read and a search (lines).
  add("user", "Remember the Kyoto trip moved to June, and file the old packing list.", "web", q + 270_000);
  add("assistant", "Updated: Kyoto is June now, and the packing list is archived.", "web", q + 290_000);
  // A group summoned into the conversation: someone's line on the left under their name, the
  // owner's own on the right, another agent's on the left too; each says which group.
  const summoned = (senderName: string, canonical: string, text: string, timestamp: number, owner = false) => store.append("dm:owner", {
    role: "user", channel: "imessage", senderName, timestamp,
    content: `${formatGroupTag("Climbing crew")} ${formatGroupLineHead(senderName, canonical)}${text}`,
    groupOrigin: { title: "Climbing crew", canonical, ...(owner ? { owner: true as const } : {}) },
  });
  summoned("+15550101", "Sam", "what's for lunch? linner?", q + 300_000);
  summoned("+15550100", "Owner", "linner is lunch + dinner", q + 310_000, true);
  summoned("+15550102", "claw", '[replying to: "linner is lunch + dinner"] Exactly: one meal at 3 pm, so it counts 😄', q + 320_000);
  store.updateStats("dm:owner", { costUsd: 0.4, inputTokens: 1000, outputTokens: 400, cacheReadTokens: 0, cacheCreationTokens: 0, contextUsed: 128_400, contextMax: 200_000,
    // The SDK's real shape: what counts (sums to contextUsed), deferred tool schemas, the reserve and the free rest.
    contextBreakdown: [{ name: "System prompt", tokens: 9_200 }, { name: "System tools", tokens: 14_400 }, { name: "MCP tools", tokens: 3_400 },
      { name: "MCP tools (deferred)", tokens: 59_000 }, { name: "System tools (deferred)", tokens: 15_500 }, { name: "Custom agents", tokens: 500 },
      { name: "Memory files", tokens: 100 }, { name: "Skills", tokens: 3_800 }, { name: "Messages", tokens: 97_000 },
      { name: "Compact buffer", tokens: 3_000 }, { name: "Free space", tokens: 68_600 }] });

  const line = (type: string, ms: number, content: unknown[]) => JSON.stringify({ type, isSidechain: false, timestamp: new Date(ms).toISOString(), message: { role: type, content } }) + "\n";
  mkdirSync(mockConfig.sdkSessionsDir, { recursive: true });
  // Rollup blocks (Study · Context): one per level, as `tomo lcm` writes them.
  const rollup = (blockTag: string | undefined, ms: number, events: number, text: string) => JSON.stringify({ type: "user", isSidechain: false, isCompactSummary: true,
    ...(blockTag ? { blockTag } : {}), timestamp: new Date(ms).toISOString(), message: { role: "user", content: `[${blockTag ? `${blockTag} — ` : ""}${events} events summarized]\n\n${text}` } }) + "\n";
  const DAY = 86_400_000;
  let body = rollup(undefined, BASE - 200 * DAY, 912, "Earlier conversation, compacted before rollups existed.")
    + rollup("yearly 2025", BASE - 300 * DAY, 4, "Set up the workspace, the first channels and the memory layout.")
    + rollup("monthly 2026-10", BASE - 13 * DAY, 5, "**October**: shipped the web UI's Study, moved cron to its own store, and settled the release cadence.\n\n- Study pages: memory, context, cron\n- Weekly release on Fridays")
    + rollup("weekly 2026-W45", BASE - 6 * DAY, 7, "Transcript rotation landed in three PRs; the session picker was reworked.")
    + rollup("daily 2026-11-12", BASE - 2 * DAY + 3_600_000, 184, "Reviewed the rename paths with a subagent, fixed a clobber on rotation, and wrote the tests.\n\n- `moveWithoutClobber` now guards every rename\n- 412 tests pass")
    + rollup("daily 2026-11-13", BASE - DAY + 3_600_000, 236, "Planned the transcript key migration and drafted the table of keys.");
  body += line("assistant", day1 + 251_000, [{ type: "tool_use", id: "rx", name: "mcp__tomo-internal__react_to_message", input: { target: "dm:owner", reaction: "like" } }]);
  body += line("user", day1 + 251_100, [{ type: "tool_result", tool_use_id: "rx", content: `OK. Reaction sent.\nTarget: ${JSON.stringify({ channel: "imessage", at: day1 + 250_000, text: "ok" })}` }]);
  body += line("user", q + 100, [{ type: "text", text: "Walk me through" }]);
  const tools: [string, unknown, string, boolean?][] = [
    ["Read", { file_path: "/Users/owner/code/tomo/src/sessions/transcript-names.ts" }, "export function transcriptFileStem(key: string) {\n  ...\n}"],
    ["Grep", { pattern: "transcriptFileStem", path: "src" }, "src/sessions/store.ts:12\nsrc/sessions/transcript-names.ts:40"],
    ["Bash", { command: "cd /Users/owner/code/tomo && npx vitest run tests/session-store.test.ts --reporter=dot 2>&1 | tail -20" }, "Tests  412 passed (412)"],
    ["Bash", { command: "git log --oneline -5" }, "fatal: not a git repository", true],
    ["Edit", { file_path: "/Users/owner/code/tomo/src/sessions/store.ts", old_string: "a", new_string: "b" }, "ok"],
    ["WebFetch", { url: "https://nodejs.org/api/fs.html#fslinkexistingpath-newpath-callback", prompt: "link semantics" }, "Creates a new link..."],
    ["TodoWrite", { todos: [{ content: "Read store", status: "completed" }, { content: "Write tests", status: "in_progress" }] }, "ok"],
    ["Task", { description: "Audit the rename paths", subagent_type: "Explore", prompt: "x" }, "All rename paths go through moveWithoutClobber."],
  ];
  tools.forEach(([name, input, out, isError], k) => {
    body += line("assistant", q + 1000 + k * 1000, [{ type: "tool_use", id: `c${k}`, name, input }]);
    body += line("user", q + 1100 + k * 1000, [{ type: "tool_result", tool_use_id: `c${k}`, content: out, ...(isError ? { is_error: true } : {}) }]);
  });
  body += line("assistant", q + 121_000, [{ type: "tool_use", id: "s1", name: "Read", input: { file_path: "/Users/owner/code/tomo/README.md" } }]);
  body += line("user", q + 121_100, [{ type: "tool_result", tool_use_id: "s1", content: "# Tomo" }]);
  ACTIVITY.forEach(([name, input, out, isError], k) => {
    body += line("assistant", q + 201_000 + k * 3000, [{ type: "tool_use", id: `i${k}`, name: `mcp__tomo-internal__${name}`, input }]);
    body += line("user", q + 201_000 + k * 3000 + (name === "recall_conversation" ? 2400 : 200),
      [{ type: "tool_result", tool_use_id: `i${k}`, content: out, ...(isError ? { is_error: true } : {}) }]);
  });
  MEMORY_TURN.forEach(([name, input, out, isError], k) => {
    body += line("assistant", q + 271_000 + k * 2000, [{ type: "tool_use", id: `mt${k}`, name: `mcp__tomo-internal__${name}`, input }]);
    body += line("user", q + 271_000 + k * 2000 + 150, [{ type: "tool_result", tool_use_id: `mt${k}`, content: out, ...(isError ? { is_error: true } : {}) }]);
  });
  writeFileSync(resolve(mockConfig.sdkSessionsDir, "sdk-rich.jsonl"), body);

  const subagents = resolve(mockConfig.sdkSessionsDir, "sdk-rich", "subagents");
  mkdirSync(subagents, { recursive: true });
  const sub = (type: string, content: unknown[]) => JSON.stringify({ type, message: { model: "claude-opus-5-5", content } }) + "\n";
  writeFileSync(resolve(subagents, "agent-a1.jsonl"),
    sub("user", [{ type: "text", text: "Audit every rename path in src/sessions and report which ones can clobber a live transcript." }]) +
    sub("assistant", [{ type: "text", text: "Checking the **rename paths** now. I'll start with `store.ts`." }]) +
    sub("assistant", [{ type: "tool_use", id: "t1", name: "Read", input: { file_path: "/repo/src/sessions/store.ts" } }]) +
    sub("user", [{ type: "tool_result", tool_use_id: "t1", content: "export class SessionStore {}" }]) +
    sub("assistant", [{ type: "tool_use", id: "t2", name: "Grep", input: { pattern: "renameSync" } }]) +
    sub("user", [{ type: "tool_result", tool_use_id: "t2", content: "src/sessions/transcript-rotation.ts:88" }]) +
    sub("assistant", [{ type: "text", text: "All rename paths go through `moveWithoutClobber`:\n\n- rotation\n- migration\n\n```ts\nmoveWithoutClobber(from, to)\n```" }]));
}

/** One turn of Tomo's own tools: what the owner asked for above, as the transcript holds it. */
/** The memory turn: a search and a read (lines), then four writes, one refused (a single card). */
const MEMORY_TURN: [string, Record<string, unknown>, string, boolean?][] = [
  ["memory_search", { query: "kyoto" }, "travel.md:4: Kyoto in May\ntravel.md:9: Kyoto packing list"],
  ["memory_read", { path: "travel.md" }, "travel.md (version 3f2a91c0, 12 lines)\n\n---\ndescription: Trips\n---\n…"],
  ["memory_str_replace", { path: "travel.md", old: "Kyoto in May", new: "Kyoto in June" }, "travel.md changed since you read it: read it again.", true],
  ["memory_str_replace", { path: "travel.md", old: "Kyoto in May", new: "Kyoto in June" }, "Saved travel.md (version 8c1d22e4)."],
  ["memory_move", { from: "packing.md", to: "archive/packing-2025.md" }, "Moved packing.md to archive/packing-2025.md (version 51b0aa9e)."],
  ["memory_append", { path: "private/journal/2026-11-27.md", content: "Kyoto moved to June.\nPacking list archived.\n", create: true },
    "Saved private/journal/2026-11-27.md (version 0d9e7712)."],
];

const ACTIVITY: [string, Record<string, unknown>, string, boolean?][] = [
  ["recall_conversation", { query: "activity cards" }, "3 message(s), oldest first. Searched back to 2026-10-15.\n\n…"],
  ["task_spawn", { title: "Web UI: activity cards for internal tool calls", model: "fable",
    brief: "Goal: design cards for Tomo's internal tool calls in the web UI, so the chat shows what Tomo did instead of raw JSON.\n\nRead web/src/tool-calls.tsx first." },
  "Started s2 (active). Its messages show as [s2 · Web UI: activity cards for internal tool calls]."],
  ["task_status", { id: "s2" }, "s2: Web UI: activity cards for internal tool calls\nStatus: active\nCreated 0m ago, last activity 0m ago"],
  ["task_message", { id: "s2", text: "The owner picked option A: keep ordinary tools as they are. Only Tomo's own tools get cards." },
    "Passed to s2 with the owner's message."],
  ["send_message", { target: "telegram:-2", mode: "direct", message: "Reminder: Piranesi for next month. Poll for December goes out Friday." }, "OK (direct)."],
  ["todo_add", { title: "Review the activity cards design", next: "Read s2's report", waiting_on: "owner", review_in: "2026-11-13" },
    "todo_add failed: review_in \"2026-11-13\" is not in the future.", true],
  ["todo_add", { title: "Review the activity cards design", next: "Read s2's report", waiting_on: "owner", review_in: "3d" },
    "Added t-41 Review the activity cards design · next: Read s2's report · waiting on owner · review Nov 17"],
  ["todo_resolve", { id: "t-38", action: "done", evidence: "PR 689" }, "Done: t-38 Ship the activity sentences · waiting on me · review Nov 14"],
  ["schedule_create", { name: "Design review reminder", schedule: "2026-11-15T08:30", message: "Remind the owner to look at s2's design", once: true },
    JSON.stringify({ id: "c7f2a91e", name: "Design review reminder", enabled: true, lifecycle: "once", schedule: { kind: "at", at: "2026-11-15T16:30:00.000Z" }, nextRunAt: "2026-11-15T16:30:00.000Z" })],
  ["request_permission", { path: "~/Documents/design-notes", access: "read", reason: "To read last month's notes on the chat layout" },
    JSON.stringify({ status: "pending", id: "p1", code: "4821", path: "~/Documents/design-notes", expires_at: 1 })],
  ["request_credential", { name: "figma-token", purpose: "Export the frames for the design review" },
    JSON.stringify({ status: "pending", secret_ref: "r1", asked_on: "telegram", expires_at: 1 })],
  ["pet_feed", {}, JSON.stringify({ event: "fed", hunger: 80, happiness: 72, mood: "happy", diary: "ate contentedly." })],
  ["react_to_message", { target: "dm:owner", reaction: "love" }, "OK. Reaction sent."],
];

function publishTasks(): void {
  // Two compactions since "the daemon started" (Study · Context).
  watchBus.publish({ type: "compact", ts: BASE - 26 * 3_600_000, sessionKey: "dm:owner", preTokens: 171_300, postTokens: 46_900 });
  watchBus.publish({ type: "compact", ts: BASE - 3 * 3_600_000, sessionKey: "dm:owner", preTokens: 182_600, postTokens: 96_200 });
  watchBus.publish({ type: "tasks", sessionKey: "dm:owner", tasks: [
    { taskId: "a1", taskType: "local_agent", subagentType: "Explore", description: "Audit the rename paths and find every place a live transcript could be clobbered", ambient: false, background: true, startedAt: BASE - 95_000, summary: "Reading src/sessions/store.ts" },
    // Nested under the subagent: a command it described in words (shown whole), and a command line.
    { taskId: "a3", taskType: "local_bash", description: "Rerun the codex review of #539 via stdin", parentTaskId: "a1", ambient: false, background: true, startedAt: BASE - 40_000 },
    { taskId: "a4", taskType: "local_bash", description: "git log --oneline -5", parentTaskId: "a1", ambient: false, background: true, startedAt: BASE - 30_000 },
    { taskId: "a2", taskType: "local_bash", description: "npm test", ambient: false, background: true, startedAt: BASE - 20_000 },
  ] });
  watchBus.publish({ type: "tasks", sessionKey: "telegram:-100111", tasks: [
    { taskId: "b1", taskType: "local_agent", subagentType: "general-purpose", description: "Compare campsite availability", ambient: false, background: true, startedAt: BASE - 300_000 },
  ] });
  // What the sub-session s1 has going by itself: shown in its opened view, not in the rail's list.
  watchBus.publish({ type: "tasks", sessionKey: "task:s1", tasks: [
    { taskId: "c1", taskType: "local_agent", subagentType: "Explore", description: "Collect the merged PRs since 1.8", ambient: false, background: true, startedAt: BASE - 140_000, summary: "Reading the merge log", toolUses: 9, lastTool: "Bash" },
    { taskId: "c2", taskType: "local_bash", description: "gh pr list --state merged --limit 200", parentTaskId: "c1", ambient: false, background: true, startedAt: BASE - 25_000 },
    { taskId: "c3", taskType: "local_bash", description: "npm run build", ambient: false, background: true, startedAt: BASE - 50_000 },
  ] });
}

/**
 * A full Tasks rail: every state a row can be in, at once. Tasks of the owner conversation (a
 * subagent with a long title and nested commands, a foreground command, finished and failed
 * ones, a fold of finished commands) and of a group with a long name.
 */
function publishFullTasks(): void {
  // Ended tasks get the daemon's real clock as their end, so their start is real too (the row shows the difference).
  const real = Date.now();
  watchBus.publish({ type: "tasks", sessionKey: "dm:owner", tasks: [
    { taskId: "a1", taskType: "local_agent", subagentType: "Explore", description: "Audit the rename paths and find every place a live transcript could be clobbered", ambient: false, background: true, startedAt: BASE - 95_000, summary: "Reading src/sessions/store.ts" },
    { taskId: "a3", taskType: "local_bash", description: "Rerun the codex review of #539 via stdin", parentTaskId: "a1", ambient: false, background: true, startedAt: BASE - 40_000 },
    { taskId: "a4", taskType: "local_bash", description: "git log --oneline -5", parentTaskId: "a1", ambient: false, background: true, startedAt: BASE - 30_000 },
    { taskId: "a5", taskType: "local_bash", description: "git status --short", parentTaskId: "a1", ambient: false, background: true, startedAt: real - 4_000, status: "completed" },
    { taskId: "a6", taskType: "local_bash", description: "rg -n moveWithoutClobber src", parentTaskId: "a1", ambient: false, background: true, startedAt: real - 6_000, status: "completed" },
    { taskId: "a2", taskType: "local_bash", description: "npm test", ambient: false, background: false, startedAt: BASE - 20_000 },
    { taskId: "a7", taskType: "local_agent", subagentType: "general-purpose", description: "Summarise yesterday's merged pull requests for the changelog", ambient: false, background: true, startedAt: real - 192_000, status: "completed" },
    { taskId: "a8", taskType: "local_agent", subagentType: "web-fetch", description: "Fetch the font subset tables", ambient: false, background: true, startedAt: real - 42_000, status: "failed" },
    { taskId: "a9", taskType: "local_bash", description: "npm run test:e2e -- tasks-panel", ambient: false, background: true, startedAt: real - 75_000, status: "stopped" },
  ] });
  watchBus.publish({ type: "tasks", sessionKey: "telegram:-100111", tasks: [
    { taskId: "b1", taskType: "local_agent", subagentType: "general-purpose", description: "Compare campsite availability", ambient: false, background: true, startedAt: BASE - 300_000 },
  ] });
}

/** The sub-sessions of the full rail: one in each state the rail tells apart, and two ended before today. */
function fullSubsessions(): { available: true; tasks: WebSubsession[] } {
  const at = (minutesAgo: number) => BASE - minutesAgo * 60_000;
  const sub = (id: string, title: string, rest: Partial<WebSubsession>): WebSubsession =>
    ({ id, title, status: "active", working: false, createdAt: at(90), lastActivityAt: at(2), activeMs: 600_000, revision: 1, writable: true, ...rest });
  const pr = (number: number, rest: Partial<WebPullRequest>): WebPullRequest => ({ url: `https://github.com/acme/app/pull/${number}`, provider: "github", number, ...rest });
  return { available: true, tasks: [
    sub("s9", "Tasks rail: titles on their own line, one row style, a mark for every state", { working: true, step: "Shooting the before and after gallery", model: "claude-fable-5-2", context: { used: 173_000, max: 400_000 }, pullRequests: [
      pr(728, { state: "open", ci: "passed", title: "Tasks rail: a mark for every state, and one row style", additions: 412, deletions: 38 }),
      pr(729, { state: "open", ci: "running", title: "Gallery: a full rail", additions: 596, deletions: 121 }),
      pr(730, { state: "draft", title: "Docs: the rail's rows", additions: 184, deletions: 9 })] }),
    sub("s8", "Release 1.9: bump, changelog, dependency refresh", { status: "finished", ownerAction: "Review and merge the release PR #731, then publish", reportSeq: 1, endedAt: at(12), lastActivityAt: at(12), model: "claude-sonnet-5", pullRequests: [pr(731, { state: "open", ci: "failed", title: "Release 1.9", additions: 88, deletions: 12 })] }),
    sub("s7", "Kyoto in June: flights and the ryokan", { status: "waiting", waitingOn: "owner", lastActivityAt: at(3 * 60), step: "Pick the outbound flight" }),
    sub("s6", "Nightly memory audit", { status: "waiting", waitingOn: "external", background: true, step: "Rebuilding the search index" }),
    sub("s5", "Watch CI on #729", { pullRequests: [{ ...pr(1709, {}), provider: "gitlab", url: "https://gitlab.com/acme/app/-/merge_requests/1709" }], status: "waiting", waitingOn: "external", lastActivityAt: at(26 * 60), step: "Check back when the run ends" }),
    sub("s4", "Draft the release notes", { status: "queued", lastActivityAt: at(0), model: "claude-sonnet-5" }),
    sub("s3", "Rename the session stems", { status: "finished", pullRequests: [pr(701, { state: "merged" }), pr(702, { state: "closed" }), pr(703, { state: "merged" }), pr(704, { state: "merged" }), pr(705, { state: "merged" })], endedAt: at(40), lastActivityAt: at(40) }),
    sub("s2", "Import the legacy todo file", { status: "failed", endedAt: at(55), lastActivityAt: at(55), writable: false }),
    sub("s1", "Old spike: FLIP for task cards", { status: "cancelled", endedAt: at(26 * 60), lastActivityAt: at(26 * 60), writable: false }),
    sub("s0", "Old spike: blur on new messages", { status: "finished", endedAt: at(27 * 60), lastActivityAt: at(27 * 60) }),
  ] };
}

const usage = () => ({ state: "ok", plan: "max", fetchedAt: BASE, updatedAt: BASE - 60_000, nextRefreshAt: BASE + 30_000, expiresAt: BASE + 1_800_000, serverNow: BASE,
  windows: [
    { id: "five_hour", label: "5-hour", group: "session", scoped: false, percent: 42, resetsAt: BASE + 2 * 3_600_000 + 14 * 60_000, active: true, elevated: false },
    { id: "seven_day", label: "7-day", group: "weekly", scoped: false, percent: 86, resetsAt: BASE + 3 * 86_400_000, active: true, elevated: false },
    { id: "seven_day_opus", label: "Opus", group: "weekly", scoped: true, percent: 12, resetsAt: BASE + 3 * 86_400_000, active: true, elevated: false },
  ] });

/** Seeds the state and boots the real stack (web channel, supervised child, Agent, Home) and Chromium. */
async function boot(options: { conversation: boolean }): Promise<void> {
  watchBus.reset();
  mockConfig.identities = [{ name: "owner", channels: { telegram: "test-owner" }, replyPolicy: "last-active" }];
  const store = new SessionStore(mockConfig.sessionsDir, 20, mockConfig.sdkSessionsDir, { dbPath: mockConfig.dbPath });
  const cronDbPath = seedWorkspace(store);
  if (options.conversation) seedConversation(store);
  const theAgent = agent = new Agent();
  const theHome = home = new HomeService({ workspaceDir: mockConfig.workspaceDir, lastGoodPath: join(mockConfig.tomoHome, "data", "home", "last-good.json"), debounceMs: 20, pollMs: 100 });
  const channel = new WebChannel(mockConfig.owner, undefined, {
    compact: (key, settled) => theAgent.requestOwnerCompact(key, settled),
    stop: (key) => theAgent.stopTurn(key),
    models: { view: (key) => theAgent.webModelView(key), switch: (key, model, from) => theAgent.switchModelFromWeb(key, model, from) },
    voice: { view: async () => ({ language: "en-US", locales: ["en-US", "en-GB", "zh-CN", "ja-JP"] }), set: async (language) => ({ ok: true, changed: true, settings: { language, locales: ["en-US", "en-GB", "zh-CN", "ja-JP"] } }) },
    home: { view: () => theHome.web(), snapshot: (input) => theHome.deliverSnapshot(input) },
    permissions: { current: () => permissionRequests, revoke: () => "unknown",
      decide: (id, decision) => {
        if (!permissionRequests.some((r) => r.id === id)) return { ok: false, status: 409, code: "permission_unknown" };
        permissionRequests = permissionRequests.filter((r) => r.id !== id);
        channel.publishPermissionRequests(permissionRequests);
        return decision === "always" ? { ok: true, outcome: "allowed_always", grantId: "G-7KQ4MT" } : { ok: true, outcome: decision === "once" ? "allowed_once" : "denied" };
      } },
    outgoingMedia: new OutgoingMediaStore(outgoingMediaDir(mockConfig.tomoHome), { isPrivate: (path) => path.includes("/memory/private/") }),
    uploads: { dir: uploadsDir(mockConfig.tomoHome), workspaceDir: mockConfig.workspaceDir },
    subsessions: theAgent.webSubsessions(),
  });
  supervisor = new WebSupervisor(channel, { ...mockConfig, owner: mockConfig.owner, port: 0, cronDbPath,
    // What the owner's live session reports: one failed, one waiting on sign-in, the in-process server fine.
    // Plus a plugin's server, and the config the daemon started with (before `search` and `weather` were added; `notes` changed since).
    mcpStatus: async () => [{ key: "dm:owner", connections: [
      { name: "docs", status: "failed", error: "Streamable HTTP error: Error POSTing to endpoint (HTTP 401): unauthorized" }, { name: "calendar", status: "needs-auth" },
      { name: "notes", status: "connected", tools: [
        { name: "search_notes", description: "Find notes by text or tag.", readOnly: true },
        { name: "create_note", description: "Write a new note into the inbox folder." },
        { name: "delete_note", description: "Delete a note by id.", destructive: true }] },
      { name: "plugin:deploy-tools:status", status: "connected", source: "plugin", tools: [{ name: "deploy_status", description: "Show the last deploys.", readOnly: true }] },
      { name: "tomo-internal", status: "connected" }] }],
    mcpLoaded: () => ({ fingerprints: {
      ...mcpEntryFingerprints({ docs: { type: "http", url: "https://docs.example/mcp", headers: { Authorization: "Bearer synthetic" } },
        calendar: { type: "http", url: "https://calendar.example/mcp", oauth: { clientId: "synthetic" } } }),
      notes: "0".repeat(32), archive: "1".repeat(32) }, missingEnv: {} }),
    mcpOAuth: () => [{ name: "calendar", oauth: "login-required" }],
    mcpReconnect: async () => "reconnected",
    mcpLogin: { start: async () => ({ url: "about:blank#authorize", reused: false }), complete: async () => ({ status: "completed", server: "calendar" }) },
    groupPolicyPage: theAgent.groupPolicyPage,
    // The Config page's Settings: one waiting for a restart, one set by an environment variable. Writes nothing.
    settings: { view: () => ({ ok: true, settings: gallerySettings }), save: (key, value) => ({ ok: true, setting: { ...gallerySettings.find((setting) => setting.key === key)!, value } }) },
    // Writes nothing: the gallery's config.json stays as seeded.
    mcpEdit: (edit) => edit.op === "add" ? { ok: true, names: Object.keys(edit.servers) } : { ok: true, names: [edit.name] },

    // The owner's live session's skills: one of the owner's own, the bundled ones, one from a plugin.
    skills: async () => ({ truncated: false, skills: [
      { name: "weekly-review", description: "Walk through the week's calendar, todos and notes, and draft a short review.", plugin: null },
      { name: "grocery-run", description: "Build a shopping list from the meal plan and what is already in the pantry, grouped by aisle.", plugin: null },
      { name: "trip-planner", description: "Plan a trip end to end: flights, a place to stay, a day-by-day outline, and what to book first. Checks the calendar for clashes, keeps a packing list in memory, and sets reminders for check-in and departure.", plugin: null },
      { name: "receipt-filing", description: "File receipts from mail into the expenses folder.", plugin: null },
      { name: "standup-notes", description: "Turn yesterday's commits and notes into a three-line standup.", plugin: null },
      { name: "tomo-system", description: "Check system status, debug issues, view session stats, manage sessions and cron jobs.", plugin: null },
      { name: "tomo-lcm", description: "Context management: prune tool results, roll up history, search past conversations.", plugin: null },
      { name: "tomo-home", description: "Your home: a small low-poly room the owner opens in the web UI.", plugin: null },
      { name: "demo-plugin:plug-skill", description: "A skill a plugin brought in.", plugin: "demo-plugin" },
      { name: "demo-plugin:deploy-check", description: "Check the last deploy and roll back if the health check fails.", plugin: "demo-plugin" }] }) });
  channel.attach(supervisor); theAgent.addChannel(channel); theAgent.addChannel(new MockChannel("telegram"));
  theAgent.onSubsessionsChanged(() => channel.publishSubsessionsChanged());
  theHome.attachWeb({ publish: (event) => channel.events.publish(event), available: () => supervisor.status().state === "running", mayShowTask: (key) => channel.mayShowTask(key) });
  await channel.start();
  theHome.start();
  url = `http://127.0.0.1:${supervisor.status().port}`;
  token = readFileSync(resolve(mockConfig.tomoHome, "web-token"), "utf8").trim();
  browser = await chromium.launch({ args: ["--use-gl=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist"] });
  publishTasks();
  mockSdk.responseFn = () => "ok";
  if (options.conversation) {
    // One sub-session of the owner's, for the sub-session chat in the Tasks rail. The table is read but
    // dispatch never opens (no agent.start()): the task stays queued and runs no turn into the shots.
    theAgent.subsessions?.recoverAtStartup();
    theAgent.subsessions?.spawn("dm:owner", { title: "Draft the release notes", brief: "Draft the 1.9 release notes from the merged PRs.", quote: ["start the 1.9 notes"] });
    // Its context window as an opened task's header shows it: a reading, and one compaction the SDK made on its own.
    (theAgent.subsessions as unknown as { store: { update: (id: string, fn: (r: { lastContextTokens?: number; lastContextMax?: number }) => void) => unknown } } | undefined)
      ?.store.update("s1", (r) => { r.lastContextTokens = 222_000; r.lastContextMax = 1_000_000; });
    theAgent.subsessions?.noteAutoCompaction("task:s1", { before: 368_000, after: 42_000 });
    // s2: the task the activity cards' turn started (ACTIVITY).
    theAgent.subsessions?.spawn("dm:owner", { title: "Web UI: activity cards for internal tool calls", brief: "Design the activity cards.", model: "fable" });
  }
}

interface PageOptions { noWebgl?: boolean; signedIn?: boolean; hash?: string }

/** A fresh browser context at the viewport and theme, with the clock frozen and usage stubbed. */
async function open(vp: Viewport, theme: Theme, options: PageOptions = {}): Promise<Page> {
  const page = await browser!.newPage({ viewport: VIEWPORTS[vp], deviceScaleFactor: 2, hasTouch: touch(vp), colorScheme: theme,
    timezoneId: TIME_ZONE, locale: LOCALE, reducedMotion: "reduce" });
  // A step whose control is gone should fail fast, not hold the pass for Playwright's 30 s.
  page.setDefaultTimeout(8_000);
  await page.clock.setFixedTime(BASE);
  await page.addInitScript(([t, noWebgl]) => {
    try { localStorage.setItem("tomo-theme", t as string); } catch { /* Storage can be unavailable. */ }
    if (noWebgl) {
      const original = HTMLCanvasElement.prototype.getContext;
      HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, kind: string, ...rest: unknown[]) {
        return kind.startsWith("webgl") || kind === "experimental-webgl" ? null : (original as (...args: unknown[]) => unknown).call(this, kind, ...rest);
      } as typeof original;
    }
  }, [theme, options.noWebgl ?? false] as const);
  await page.route("**/api/v1/usage*", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(usage()) }));
  // The screen window is offered only where the daemon can capture one; show it everywhere here.
  await page.route("**/api/v1/bootstrap", async (route) => {
    try {
      const response = await route.fetch({ headers: { ...await route.request().allHeaders(), "sec-fetch-site": "same-origin" } });
      const json = await response.json() as { capabilities?: Record<string, unknown> };
      json.capabilities = { ...json.capabilities, screen: true };
      await route.fulfill({ response, body: JSON.stringify(json) });
    } catch {
      // The server is gone (the disconnected shots): fail the request as the browser would.
      await route.abort("connectionrefused").catch(() => undefined);
    }
  });
  if (options.signedIn === false) { await page.goto(`${url}/${options.hash ?? ""}`); return page; }
  await page.goto(`${url}/?t=${token}${options.hash ?? ""}`);
  await browserExpect(page.locator('[data-connection="live"]')).toBeAttached();
  await page.waitForTimeout(400);
  return page;
}

/** Back to a clean page of the same context (the session cookie is kept). */
async function reset(page: Page, hash = ""): Promise<void> {
  await page.goto(`${url}/${hash}`);
  await browserExpect(page.locator('[data-connection="live"]')).toBeAttached();
  await page.waitForTimeout(400);
}

const want = (name: string) => ONLY.length === 0 || ONLY.some((o) => name.includes(o));

interface SnapOptions {
  fullPage?: boolean;
  /** Keep the pointer where the step left it (a hover shot); otherwise it is parked in the corner. */
  keepPointer?: boolean;
  /** Shoot this page instead of the step's own (a second browser context). */
  target?: Page;
}
type Snap = (options?: SnapOptions) => Promise<void>;

const gallerySettings: WebSetting[] = [
  { key: "proactiveDelivery", value: "app", running: "app", apply: "live", pending: false, options: [{ value: "chat" }, { value: "app" }, { value: "app-only" }] },
  { key: "model", value: "claude-opus-5-6", running: "claude-opus-5-6", apply: "restart", pending: false, options: [{ value: "claude-opus-5-6", label: "Opus 5.6" }, { value: "claude-sonnet-5-2", label: "Sonnet 5.2" }] },
  { key: "effort", value: null, running: null, apply: "restart", pending: false, options: [{ value: "low" }, { value: "medium" }, { value: "high" }] },
  { key: "locale", value: null, running: null, apply: "restart", pending: false, options: [{ value: "en" }, { value: "zh-Hans" }] },
  { key: "showThinking", value: true, running: false, apply: "restart", pending: true },
  { key: "steering", value: true, running: true, apply: "restart", pending: false },
  { key: "notifyOwnerOnSuppressedErrors", value: true, running: true, apply: "live", pending: false },
  { key: "continuity", value: false, running: false, apply: "restart", pending: false },
  { key: "city", value: "Lisbon", running: "Lisbon", apply: "restart", env: "TOMO_CITY", pending: false },
];

/**
 * One gallery step. Runs only when the shot's name passes the filter; a failure (a selector that
 * no longer matches) is recorded in failures.json instead of ending the pass.
 */
async function step(page: Page, vp: Viewport, theme: Theme, surface: string, state: string, act: (snap: Snap) => Promise<void>): Promise<void> {
  const name = `${surface}-${state}-${vp}-${theme}`;
  if (!want(name)) return;
  let shot = false;
  const snap: Snap = async (options = {}) => {
    const target = options.target ?? page;
    if (!options.keepPointer) await target.mouse.move(0, 0).catch(() => undefined);
    await target.waitForTimeout(350);
    await target.screenshot({ path: join(OUT, `${name}.png`), fullPage: options.fullPage, animations: "disabled", caret: "hide" });
    shot = true; shots++;
  };
  try { await resetChrome(page); await act(snap); if (!shot) throw new Error("step took no shot"); } catch (error) {
    failures.push({ name, error: error instanceof Error ? error.message.split("\n")[0] : String(error) });
    console.warn(`gallery: ${name} failed: ${String(error).split("\n")[0]}`);
  }
}

/** Opens the Tasks rail unless it is already open (the page remembers it across reloads). */
async function openTasks(page: Page): Promise<void> {
  const item = page.getByText(/^Audit the rename paths/).filter({ visible: true });
  if (await item.count() === 0) await page.locator('button[aria-controls="tasks-rail"]').click();
  await item.first().waitFor();
}

/**
 * Every step starts from the same chrome: no menu, dialog or phone drawer (Escape), no screen
 * window and no Tasks rail. The page remembers the last two across reloads, so a step that left
 * one open would otherwise put it on top of every later shot of the pass.
 */
async function resetChrome(page: Page): Promise<void> {
  if (page.isClosed()) return;
  for (let i = 0; i < 2; i++) await page.keyboard.press("Escape");
  const screen = page.locator("#screen-window");
  if (await screen.isVisible()) {
    await page.getByRole("button", { name: "Close screen" }).click();
    await screen.waitFor({ state: "hidden" });
  }
  // Best effort: on a phone the rail's close button cannot always be clicked, and a step that needs
  // the rail closed or open (openTasks) checks for itself, so a rail left open must not fail the step.
  const closeTasks = page.locator("[data-tasks-close]").filter({ visible: true });
  if (await closeTasks.count() > 0) {
    await closeTasks.first().click({ timeout: 2000 }).catch(() => undefined);
    await page.getByText(/^Audit the rename paths/).filter({ visible: true }).first().waitFor({ state: "hidden", timeout: 2000 }).catch(() => undefined);
  }
  // Closing hands focus back to the trigger; a focus shot sets its own focus.
  await page.evaluate(() => { (document.activeElement as HTMLElement | null)?.blur(); });
}
const history = (page: Page) => page.getByLabel("Conversation history");
const openToolGroup = async (page: Page) => {
  const group = history(page).getByRole("button", { name: /Read a file|tool calls/ }).first();
  await group.click({ timeout: 5000 });
  return group;
};

async function conversationSteps(page: Page, vp: Viewport, theme: Theme): Promise<void> {
  const s = (surface: string, state: string, act: (snap: Snap) => Promise<void>) => step(page, vp, theme, surface, state, act);
  await s("conversation", "rich", async (snap) => { await snap(); });
  await s("conversation", "full", async (snap) => {
    await page.evaluate(() => {
      const el = document.querySelector<HTMLElement>("[aria-label='Conversation history']")!;
      const shell = document.querySelector<HTMLElement>("[data-app-shell]");
      if (shell) shell.style.height = "auto";
      el.style.overflow = "visible"; el.style.flex = "none";
    });
    await snap({ fullPage: true });
    await reset(page);
  });
  await s("conversation", "top", async (snap) => {
    await reset(page);
    await history(page).evaluate((el) => { el.scrollTop = 0; });
    await page.waitForTimeout(400);
    await snap();
  });
  await s("tools", "open", async (snap) => {
    await reset(page);
    const group = await openToolGroup(page);
    for (const name of [/vitest/, /git log/]) await history(page).getByRole("button", { name }).first().click({ timeout: 3000 });
    await page.waitForTimeout(300);
    await group.evaluate((el) => el.scrollIntoView({ block: "start" }));
    await snap();
  });
  await s("activity", "open", async (snap) => {
    await reset(page);
    const card = history(page).locator("[data-activity-card=task_spawn]").first();
    await card.evaluate((el) => el.scrollIntoView({ block: "start" }));
    await page.waitForTimeout(300);
    await snap();
  });
  await s("activity", "raw", async (snap) => {
    await reset(page);
    const card = history(page).locator("[data-activity-card=task_spawn]").first();
    await card.getByRole("button", { name: "Raw data" }).click({ timeout: 5000 });
    await card.evaluate((el) => el.scrollIntoView({ block: "start" }));
    await page.waitForTimeout(300);
    await snap();
  });
  await s("activity", "more", async (snap) => {
    await reset(page);
    const card = history(page).locator("[data-activity-card=todo_add]").first();
    await card.evaluate((el) => el.scrollIntoView({ block: "start" }));
    await page.waitForTimeout(300);
    await snap();
  });
  await s("activity", "memory", async (snap) => {
    await reset(page);
    const card = history(page).locator("[data-activity-card=memory_str_replace]").first();
    await card.evaluate((el) => el.scrollIntoView({ block: "center" }));
    await page.waitForTimeout(300);
    await snap();
  });
  await s("tools", "closed", async (snap) => {
    await reset(page);
    await history(page).getByRole("button", { name: /Read a file|tool calls/ }).first().evaluate((el) => el.scrollIntoView({ block: "center" }));
    await snap();
  });
  if (!touch(vp)) {
    await s("conversation", "hover", async (snap) => {
      await reset(page);
      const bubble = page.locator(".own-bubble").last();
      await bubble.scrollIntoViewIfNeeded();
      await bubble.hover({ timeout: 3000 });
      await snap({ keepPointer: true });
    });
    await s("conversation", "hover-code", async (snap) => {
      await reset(page);
      const code = page.locator("[data-slot=code-block]").first();
      await code.scrollIntoViewIfNeeded();
      await code.hover({ timeout: 3000 });
      await snap({ keepPointer: true });
    });
  }
}

/** A file the owner sent, opened in place: Markdown rendered, a long log cut with a note. */
async function filePreviewSteps(page: Page, vp: Viewport, theme: Theme): Promise<void> {
  const s = (surface: string, state: string, act: (snap: Snap) => Promise<void>) => step(page, vp, theme, surface, state, act);
  await s("file-preview", "cards", async (snap) => {
    await reset(page);
    await history(page).getByRole("button", { name: "Preview trip-plan.md" }).evaluate((el) => el.scrollIntoView({ block: "center" }));
    await page.waitForTimeout(300);
    await snap();
  });
  for (const [state, name] of [["markdown", "trip-plan.md"], ["long-text", "server.log"]] as const) {
    await s("file-preview", state, async (snap) => {
      await reset(page);
      const card = history(page).getByRole("button", { name: `Preview ${name}` });
      await card.evaluate((el) => el.scrollIntoView({ block: "center" }));
      await card.click({ timeout: 3000 });
      await page.getByRole("dialog", { name: `Preview ${name}` }).locator("h1, pre").first().waitFor();
      await page.waitForTimeout(300);
      await snap();
      await page.keyboard.press("Escape");
      await page.waitForTimeout(250);
    });
  }
}

/** Several pictures in one message, the second opened full size: the position and both side buttons. */
async function imageViewSteps(page: Page, vp: Viewport, theme: Theme): Promise<void> {
  await step(page, vp, theme, "image-view", "pages", async (snap) => {
    await reset(page);
    const second = history(page).getByRole("button", { name: "Open image" }).nth(2);
    await second.evaluate((el) => el.scrollIntoView({ block: "center" }));
    await second.click({ timeout: 3000 });
    await page.locator("[data-lightbox-position]").waitFor();
    await page.waitForTimeout(300);
    await snap();
    await page.keyboard.press("Escape");
    await page.waitForTimeout(250);
  });
}

/** A message's actions (reply, react, copy): the reaction picker open, and the composer replying. */
async function messageActionSteps(page: Page, vp: Viewport, theme: Theme): Promise<void> {
  const s = (surface: string, state: string, act: (snap: Snap) => Promise<void>) => step(page, vp, theme, surface, state, act);
  const lastReply = () => history(page).locator("article.message.assistant").filter({ hasText: "Short answer" }).last();
  await s("message", "react", async (snap) => {
    await reset(page);
    const article = lastReply();
    await article.scrollIntoViewIfNeeded();
    await article.hover({ timeout: 3000 });
    await article.getByRole("button", { name: "React" }).click({ timeout: 3000 });
    await page.getByRole("button", { name: "Ha ha" }).waitFor();
    await snap({ keepPointer: true });
  });
  await s("composer", "replying", async (snap) => {
    await reset(page);
    const article = lastReply();
    await article.scrollIntoViewIfNeeded();
    await article.hover({ timeout: 3000 });
    await article.getByRole("button", { name: "Reply" }).click({ timeout: 3000 });
    await page.getByRole("group", { name: "Replying" }).waitFor();
    await snap();
  });
}

/** The permission cards above the composer: one read request with its trigger folded, then two cards with it open. */
async function permissionSteps(page: Page, vp: Viewport, theme: Theme): Promise<void> {
  const s = (surface: string, state: string, act: (snap: Snap) => Promise<void>) => step(page, vp, theme, surface, state, act);
  try {
    await s("permission", "card", async (snap) => {
      permissionRequests = [PERMISSION_READ];
      await reset(page);
      await page.getByTestId("permission-card").first().waitFor();
      await snap();
    });
    await s("permission", "two-open", async (snap) => {
      permissionRequests = [PERMISSION_WRITE, PERMISSION_READ];
      await reset(page);
      await page.getByRole("button", { name: "Triggering call" }).click();
      await page.waitForTimeout(300);
      await snap();
    });
    await s("permission", "granted", async (snap) => {
      permissionRequests = [PERMISSION_READ];
      await reset(page);
      await page.getByRole("button", { name: "Always allow" }).click();
      await page.getByTestId("permission-granted").waitFor();
      await snap();
      await page.getByRole("button", { name: "Close" }).filter({ visible: true }).last().click();
    });
  } finally { permissionRequests = []; }
}

/** Composer states. Run last: a sent message joins the transcript every later shot would show. */
async function composerSteps(page: Page, vp: Viewport, theme: Theme): Promise<void> {
  const s = (surface: string, state: string, act: (snap: Snap) => Promise<void>) => step(page, vp, theme, surface, state, act);
  await s("composer", "focus", async (snap) => {
    await reset(page);
    const input = page.locator("textarea#message");
    await input.fill("x");
    await input.focus(); await page.keyboard.press("Tab");
    await snap();
  });
  await s("composer", "refused", async (snap) => {
    await reset(page);
    await page.route("**/api/v1/messages", (route) => route.fulfill({ status: 413, contentType: "application/json", body: '{"error":"body_too_large"}' }));
    try {
      await page.locator("textarea#message").fill("Keep this draft");
      await page.getByRole("button", { name: "Send", exact: true }).click();
      await page.waitForTimeout(500);
      await snap();
    } finally { await page.unroute("**/api/v1/messages"); }
  });
  await s("composer", "uncertain", async (snap) => {
    await reset(page);
    await page.route("**/api/v1/messages", (route) => route.abort("connectionfailed"));
    try {
      await page.locator("textarea#message").fill("Did this one arrive?");
      await page.getByRole("button", { name: "Send", exact: true }).click();
      await page.waitForTimeout(800);
      await snap();
    } finally { await page.unroute("**/api/v1/messages"); }
  });
  await s("composer", "working", async (snap) => {
    await reset(page);
    let release: (() => void) | undefined;
    mockSdk.responseFn = () => new Promise((r) => { release = () => r("Done now."); });
    try {
      const input = page.locator("textarea#message");
      await input.fill("Kick it off");
      await input.press("Enter");
      await page.waitForTimeout(600);
      await input.fill("A draft typed while Tomo is working on the last one, long enough to wrap onto a second line in the composer, with a little more text to be sure.");
      await page.setInputFiles("input[type=file]", { name: "pic.png", mimeType: "image/png", buffer: solidPng(200, 120) });
      await page.waitForTimeout(600);
      await snap();
    } finally { release?.(); mockSdk.responseFn = () => "ok"; await page.waitForTimeout(600); }
  });
}

async function chromeSteps(page: Page, vp: Viewport, theme: Theme): Promise<void> {
  const s = (surface: string, state: string, act: (snap: Snap) => Promise<void>) => step(page, vp, theme, surface, state, act);
  const phone = vp === "phone";
  if (phone) {
    await s("drawer", "open", async (snap) => {
      await reset(page);
      await page.locator('button[aria-controls="sidebar"]').click();
      await snap();
    });
    await s("drawer", "sessions", async (snap) => {
      await reset(page);
      await page.locator('button[aria-controls="sidebar"]').click();
      await page.locator('button[aria-labelledby="session-label session-value"]').click();
      await snap();
    });
  } else {
    await s("sessions", "menu", async (snap) => {
      await reset(page);
      await page.locator('button[aria-labelledby="session-label session-value"]').click();
      await page.getByRole("menuitemradio").nth(1).hover();
      await snap({ keepPointer: true });
    });
  }
  await s("tasks", "open", async (snap) => {
    await reset(page);
    await openTasks(page);
    await snap();
  });
  await s("tasks", "subsession", async (snap) => {
    await reset(page);
    await openTasks(page);
    await page.locator('[data-subsession-row="s1"]').filter({ visible: true }).first().getByRole("button").first().click();
    await page.locator('[data-subsession="s1"]').filter({ visible: true }).first().waitFor();
    await page.waitForTimeout(600);
    await snap();
  });
  await s("tasks", "subagent", async (snap) => {
    await reset(page);
    await openTasks(page);
    await page.getByText(/^Audit the rename paths/).filter({ visible: true }).first().click();
    await page.waitForTimeout(800);
    await page.getByLabel("Subagent transcript").getByRole("button", { name: /Read a file|tool calls/ }).first().click({ timeout: 3000 }).catch(() => undefined);
    await snap();
  });
  if (!phone) {
    await s("context", "compact", async (snap) => {
      await reset(page);
      watchBus.publish({ type: "tasks", sessionKey: "dm:owner", tasks: [] });
      try {
        await page.waitForTimeout(300);
        await page.getByRole("button", { name: /^Context window/ }).click({ timeout: 5000 });
        await page.getByRole("button", { name: "Compact context" }).waitFor();
        await snap();
        await page.keyboard.press("Escape");
      } finally { publishTasks(); }
    });
    await s("sidebar", "focus", async (snap) => {
      await reset(page);
      for (let i = 0; i < 3; i++) await page.keyboard.press("Tab");
      await snap();
    });
  }
  await s("screen", "open", async (snap) => {
    await reset(page);
    await page.locator('button[aria-controls="screen-window"]').click({ timeout: 5000 });
    await page.waitForTimeout(1200);
    await snap();
    // Close it again (the page remembers it); resetChrome() would too, but a step cleans up after itself.
    await page.getByRole("button", { name: "Close screen" }).click();
    await page.locator("#screen-window").waitFor({ state: "hidden" });
  });
  // In a context of its own: the chosen conversation is remembered, and every later shot is of the owner's.
  await s("group", "readonly", async (snap) => {
    const group = await open(vp, theme);
    try {
      if (phone) await group.locator('button[aria-controls="sidebar"]').click();
      await group.locator('button[aria-labelledby="session-label session-value"]').click();
      await group.getByRole("menuitemradio", { name: /climbing/ }).click();
      if (phone) await group.keyboard.press("Escape");
      await group.waitForTimeout(600);
      await snap({ target: group });
    } finally { await group.close(); }
  });
  for (const tab of ["todos", "memory", "context", "model", "cost", "cron", "mcp", "skills", "groups", "config"]) {
    await s("study", tab, async (snap) => {
      await page.goto(`${url}/#study/${tab}`);
      await page.waitForTimeout(900);
      if (tab === "cost") await page.locator('[data-testid="day-cost"]').waitFor();
      if (tab === "cron") await page.getByText("Dentist reminder", { exact: true }).filter({ visible: true }).first().waitFor();
      if (tab === "groups") await page.getByTestId("group-editor").waitFor();
      if (tab === "config") await page.getByRole("region", { name: "Settings" }).waitFor();
      await snap();
    });
  }
  await s("study", "skills-open", async (snap) => {
    await reset(page, "#study/skills");
    await page.locator('[data-skill="trip-planner"]').click();
    await page.locator("[data-skill-dialog]").waitFor();
    await page.waitForTimeout(400);
    await snap();
    await page.keyboard.press("Escape");
    await page.locator("[data-skill-dialog]").waitFor({ state: "detached" });
  });
  // Where the index has no room beside the page, it is the menu behind the page's name.
  if (vp === "tablet" || vp === "phone") await s("study", "pages-menu", async (snap) => {
    await reset(page, "#study/todos");
    await page.locator("[data-study-pages]").click();
    await page.locator('[data-study-page="memory"]').waitFor();
    await page.waitForTimeout(300);
    await snap();
    await page.keyboard.press("Escape");
  });
  // The saved config.json under the settings: its folds and the table of the first ones.
  await s("study", "config-saved", async (snap) => {
    await page.goto(`${url}/#study/config`);
    // The panel's own scroll: scrollIntoView would move the page under it too.
    await page.getByRole("region", { name: "Saved config.json" }).evaluate((el) => { const panel = el.closest("[role=tabpanel]")!; panel.scrollTop += el.getBoundingClientRect().top - panel.getBoundingClientRect().top - 8; });
    await page.waitForTimeout(300);
    await snap();
  });
  await s("study", "todos-menu", async (snap) => {
    await reset(page, "#study/todos");
    await page.locator("[data-todo-more]").first().click();
    await page.locator("[data-todo-ask]").waitFor();
    await snap();
    await page.keyboard.press("Escape");
  });
  await s("study", "todos-done", async (snap) => {
    await reset(page, "#study/todos");
    await page.locator("[data-todo-done]").first().click();
    await page.locator("[data-toast]").waitFor();
    await snap();
    await page.locator("[data-toast]").getByRole("button").click();
    await page.locator("[data-toast]").filter({ hasText: "Open again" }).waitFor();
  });
  await s("study", "todos-chat", async (snap) => {
    await reset(page, "#study/todos");
    await page.locator("[data-todo-more]").first().click();
    await page.locator("[data-todo-ask]").click();
    await page.getByTestId("ask-strip").getByRole("group").waitFor();
    await snap();
    await page.keyboard.press("Escape");
  });
  // A persona file as it is read, then open in the editor: the whole file, and what saving does under it.
  await s("study", "memory-self", async (snap) => {
    await page.goto(`${url}/#study/memory/~self~SOUL.md`);
    await page.locator("[data-memory-self-view]").waitFor();
    await snap();
  });
  await s("study", "memory-self-edit", async (snap) => {
    await page.goto(`${url}/#study/memory/~self~SOUL.md`);
    await page.locator("[data-memory-self-edit]").click();
    await page.locator("[data-memory-self-note]").waitFor();
    await snap();
  });
  // A rollup block opened to read: its period, what it is, and its summary.
  await s("study", "context-rollup", async (snap) => {
    await page.goto(`${url}/#study/context`);
    await page.locator("[data-rollup]").first().click();
    await page.locator("[data-rollup-dialog]").waitFor();
    await page.waitForTimeout(300);
    await snap();
    await page.keyboard.press("Escape");
  });
  // A window filling up, known only as an estimate: the state's colour, and the rows shown as the earlier reading they are.
  await s("study", "context-estimate", async (snap) => {
    await page.goto(`${url}/#study/todos`);
    const [answer] = await Promise.all([page.waitForResponse((response) => /\/sessions\/[^/]+\/context$/.test(response.url())), page.goto(`${url}/#study/context`)]);
    const reading = await answer.json();
    await page.route("**/api/v1/sessions/*/context", (route) => route.fulfill({ json: { ...reading, used: 172_000, estimated: true } }));
    try {
      await page.getByRole("button", { name: "Refresh" }).click();
      await page.locator("[data-stale-breakdown]").waitFor();
      await snap();
    } finally { await page.unroute("**/api/v1/sessions/*/context"); }
  });
  // A listed model in use and another one picked: the current one's mark, and the switch waiting to be confirmed.
  await s("study", "model-confirm", async (snap) => {
    await page.goto(`${url}/#study/todos`);
    const [answer] = await Promise.all([page.waitForResponse((response) => response.url().includes("/api/v1/models?")), page.goto(`${url}/#study/model`)]);
    const view = await answer.json();
    await page.route("**/api/v1/models?*", (route) => route.fulfill({ json: { ...view, model: { id: view.options[0].id, label: view.options[0].label }, overridden: true } }));
    try {
      await page.getByRole("button", { name: "Refresh" }).click();
      await page.locator("#study [aria-current=true]").waitFor();
      await page.getByRole("button", { name: /^Haiku/ }).click();
      await page.getByRole("button", { name: "Switch model" }).waitFor();
      await snap();
      await page.keyboard.press("Escape");
    } finally { await page.unroute("**/api/v1/models?*"); }
  });
  // A group's model: read-only here, so the list marks the current one and offers no choice. The gallery's agent
  // has no model for the fixture group, so the owner's view stands in, as the server gives a group's.
  await s("study", "model-group", async (snap) => {
    await page.goto(`${url}/#study/todos`);
    const [answer] = await Promise.all([page.waitForResponse((response) => response.url().includes("/api/v1/models?")), page.goto(`${url}/#study/model`)]);
    const view = await answer.json();
    const group = await open(vp, theme);
    try {
      await group.route("**/api/v1/models?*", (route) => route.fulfill({ json: { ...view, sessionId: new URL(route.request().url()).searchParams.get("session"),
        model: { id: view.options[1].id, label: view.options[1].label }, writable: false } }));
      if (phone) await group.locator('button[aria-controls="sidebar"]').click();
      await group.locator('button[aria-labelledby="session-label session-value"]').click();
      await group.getByRole("menuitemradio", { name: /climbing/ }).click();
      if (phone) await group.keyboard.press("Escape");
      await group.goto(`${url}/#study/model`);
      await group.getByRole("region", { name: /^Model · / }).waitFor();
      await snap({ target: group });
    } finally { await group.close(); }
  });
  // Memory with something in every section, a file with the loop's marks, a people record and the findings:
  // stood in for, so the seeded workspace (and every other surface reading it) stays as it is.
  const memoryRoutes = async () => {
    await page.route("**/api/v1/memory/overview", (route) => route.fulfill({ json: memoryOverviewFixture(BASE) }));
    await page.route("**/api/v1/memory/checks", (route) => route.fulfill({ json: memoryChecksFixture(BASE) }));
    await page.route("**/api/v1/memory/file?*", (route) => route.fulfill({ json: route.request().url().includes("people") ? memoryPersonFixture(BASE) : memoryFileFixture(BASE) }));
  };
  // Loaded afresh: a page already on Memory keeps the overview it read.
  const memoryOpen = async (hash: string) => { await page.goto(`${url}/${hash}`); await page.reload(); await browserExpect(page.locator('[data-connection="live"]')).toBeAttached(); };
  const memoryUnroute = async () => { for (const path of ["overview", "checks", "file?*"]) await page.unroute(`**/api/v1/memory/${path}`); await page.setViewportSize(VIEWPORTS[vp]); };
  await s("study", "memory-full", async (snap) => {
    await memoryRoutes();
    await page.setViewportSize({ width: VIEWPORTS[vp].width, height: phone ? 3300 : vp === "tablet" ? 2100 : 1900 });
    try {
      await memoryOpen("#study/memory");
      await page.locator("[data-memory-home]").waitFor();
      await snap();
    } finally { await memoryUnroute(); }
  });
  for (const [state, hash, ready] of [["memory-file", "coffee.md", '[data-memory-file="coffee.md"] .memory-line-check'], ["memory-person", "people%2Fmika.md", "[data-memory-person-fields]"],
    ["memory-findings", "~checks", "[data-memory-checks]"]] as const) {
    await s("study", state, async (snap) => {
      await memoryRoutes();
      if (state === "memory-file") await page.setViewportSize({ width: VIEWPORTS[vp].width, height: phone ? 1500 : 1100 });
      try {
        await memoryOpen(`#study/memory/${hash}`);
        await page.locator(ready).waitFor();
        await snap();
      } finally { await memoryUnroute(); }
    });
  }
  // The machine's own figures are stood in for: the real ones would differ in every run. Tall enough for the whole page.
  await s("study", "machine", async (snap) => {
    await page.route("**/api/v1/machine", (route) => route.fulfill({ json: machineFixture(BASE) }));
    await page.setViewportSize({ width: VIEWPORTS[vp].width, height: phone ? 1560 : 1180 });
    try {
      await page.goto(`${url}/#study/machine`);
      await page.getByTestId("machine-tomo").waitFor();
      await snap();
    } finally { await page.unroute("**/api/v1/machine"); await page.setViewportSize(VIEWPORTS[vp]); }
  });
  // A group's spend over the period and today, against its daily budget.
  await s("study", "cost-groups", async (snap) => {
    await page.goto(`${url}/#study/cost`);
    await page.locator('[data-testid="day-cost"]').waitFor();
    await page.getByRole("region", { name: "Groups", exact: true }).evaluate((el) => el.scrollIntoView({ block: "center" }));
    await page.waitForTimeout(300);
    await snap();
  });
  // A group on the older settings: shown as it is, with the offer to move it.
  await s("study", "groups-older", async (snap) => {
    await page.goto(`${url}/#study/groups`);
    const inList = page.getByRole("navigation", { name: "Groups" }).getByRole("button", { name: /Book club/ });
    await page.getByTestId("group-editor").waitFor();
    if (await inList.isVisible()) await inList.click();
    else { await page.getByRole("button", { name: /^Group:/ }).click(); await page.getByRole("menuitemradio", { name: /Book club/ }).click(); }
    await page.getByRole("button", { name: "Move…" }).waitFor();
    await snap();
  });
  // A folder being typed in, not added yet.
  await s("study", "groups-add-folder", async (snap) => {
    await page.goto(`${url}/#study/groups`);
    const editor = page.getByTestId("group-editor");
    await editor.getByRole("button", { name: "Add folder", exact: true }).click();
    await editor.getByRole("textbox", { name: /^Folders/ }).fill("~/Projects/garden");
    await page.waitForTimeout(300);
    await snap();
    await editor.getByRole("textbox", { name: /^Folders/ }).press("Escape");
  });
  // The servers a group may be given, and the field for one by name.
  await s("study", "groups-add-server", async (snap) => {
    await page.goto(`${url}/#study/groups`);
    await page.getByTestId("group-editor").getByRole("button", { name: "Add server" }).click();
    await page.getByRole("textbox", { name: "Or type a name" }).waitFor();
    await snap();
  });
  // A wider level asks first, with what it opens.
  await s("study", "groups-confirm", async (snap) => {
    await page.goto(`${url}/#study/groups`);
    const editor = page.getByTestId("group-editor");
    await editor.getByRole("radio", { name: "This Mac" }).click();
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await page.getByRole("alertdialog").waitFor();
    await snap();
    await page.getByRole("alertdialog").getByRole("button", { name: "Cancel" }).click();
    await page.getByRole("button", { name: "Cancel" }).filter({ visible: true }).first().click();
  });
  // A past day picked from the calendar, with a column's tooltip; then its costliest turns beside its models, one opened.
  const costDay = async () => {
    const yesterday = new Date(); yesterday.setDate(yesterday.getDate() - 1);
    const date = `${yesterday.getFullYear()}-${String(yesterday.getMonth() + 1).padStart(2, "0")}-${String(yesterday.getDate()).padStart(2, "0")}`;
    await page.goto(`${url}/#study/cost/${date}`);
    await page.locator(`[data-day="${date}"][aria-pressed="true"]`).waitFor();
    await page.locator('[data-testid="day-cost"]').waitFor();
  };
  await s("study", "cost-day", async (snap) => {
    await costDay();
    await page.locator("[data-col]").nth(11).focus();
    await page.getByRole("tooltip").waitFor();
    await page.waitForTimeout(400);
    await snap();
  });
  await s("study", "cost-day-lists", async (snap) => {
    await costDay();
    await page.getByRole("list", { name: "Cost by model" }).first().getByRole("button").first().click();
    await page.getByRole("list", { name: "Costliest turns" }).evaluate((el) => el.scrollIntoView({ block: "center" }));
    await page.waitForTimeout(400);
    await snap();
  });
  // The last 30 days, a model opened to who started its turns, its turns and tokens.
  await s("study", "cost-month", async (snap) => {
    await page.goto(`${url}/#study/cost`);
    await page.locator('[data-testid="day-cost"]').waitFor();
    const who = page.getByRole("region", { name: "Who started it" });
    await who.getByRole("radio", { name: "30 days" }).click();
    await page.getByRole("region", { name: "By model" }).getByText("last 30 days").waitFor();
    await page.getByRole("region", { name: "By model" }).getByRole("button").first().click();
    await who.evaluate((el) => { el.scrollIntoView({ block: "start" }); el.closest("[role=tabpanel]")?.scrollBy(0, -28); });
    await page.waitForTimeout(400);
    await snap();
  });
  await s("study", "groups-conflict", async (snap) => {
    await page.goto(`${url}/#study/groups`);
    const editor = page.getByTestId("group-editor");
    await editor.getByRole("button", { name: "More" }).click();
    await editor.getByRole("switch", { name: "Services on this Mac" }).click();
    await editor.locator("[data-note=memoryLocalhost]").evaluate((el) => el.scrollIntoView({ block: "center" }));
    await snap();
    await page.getByRole("button", { name: "Cancel" }).filter({ visible: true }).first().click();
  });
  // Everything under "More": Tomo's own tools down to answering, shared memory down to one folder, not saved yet.
  await s("study", "groups-more", async (snap) => {
    await page.goto(`${url}/#study/groups`);
    const editor = page.getByTestId("group-editor");
    // Left open by the shot before, when it was.
    const more = editor.getByRole("button", { name: "More" });
    if (await more.getAttribute("aria-expanded") !== "true") await more.click();
    await editor.getByRole("button", { name: /^Tomo's own tools:/ }).click();
    await page.getByRole("menuitemradio", { name: "Only answering" }).click();
    await editor.getByRole("button", { name: /^Shared memory:/ }).click();
    await page.getByRole("menuitemradio", { name: "Chosen folders" }).click();
    await editor.getByRole("button", { name: "Add folder: Shared memory" }).click();
    await editor.getByRole("textbox", { name: /^Shared memory/ }).fill("work");
    await editor.getByRole("textbox", { name: /^Shared memory/ }).press("Enter");
    await editor.locator("[data-setting$=-tools]").evaluate((el) => el.scrollIntoView({ block: "center" }));
    await page.waitForTimeout(400);
    await snap();
    await page.getByRole("button", { name: "Cancel" }).filter({ visible: true }).first().click();
  });
  // A group at "This Mac" with background tasks turned on, not saved yet.
  await s("study", "groups-tasks", async (snap) => {
    await page.goto(`${url}/#study/groups`);
    const editor = page.getByTestId("group-editor");
    await editor.getByRole("radio", { name: "This Mac" }).click();
    await editor.getByRole("switch", { name: "Background tasks" }).click();
    await page.waitForTimeout(400);
    await snap();
    await page.getByRole("button", { name: "Cancel" }).filter({ visible: true }).first().click();
  });
  // The end of the list: the broken entry, and the servers only a live session reports (a plugin's among them).
  await s("study", "mcp-end", async (snap) => {
    await page.goto(`${url}/#study/mcp`);
    await page.getByText("from plugin deploy-tools").filter({ visible: true }).first().waitFor();
    await page.getByRole("tabpanel").filter({ visible: true }).first().evaluate((el) => { el.scrollTop = el.scrollHeight; });
    await page.waitForTimeout(300);
    await snap();
  });
  await s("study", "mcp-tools", async (snap) => {
    await page.goto(`${url}/#study/mcp`);
    await page.getByRole("button", { name: "3 tools" }).filter({ visible: true }).first().click();
    await page.locator("[data-mcp-tools-dialog]").waitFor();
    await page.waitForTimeout(400);
    await snap();
    await page.keyboard.press("Escape");
  });
  await s("study", "mcp-signin", async (snap) => {
    await page.goto(`${url}/#study/mcp`);
    const signIn = page.getByRole("button", { name: "Sign in" }).filter({ visible: true }).first();
    await signIn.waitFor();
    const popup = page.context().waitForEvent("page");
    await signIn.click();
    await (await popup).close();
    await page.getByText("Finish signing in in the new tab", { exact: false }).filter({ visible: true }).first().scrollIntoViewIfNeeded();
    await page.waitForTimeout(300);
    await snap();
  });
  await s("study", "mcp-add", async (snap) => {
    await page.goto(`${url}/#study/mcp`);
    await page.getByRole("button", { name: "Add a server" }).filter({ visible: true }).first().click();
    await page.locator("#mcp-paste").filter({ visible: true }).first().fill('{\n  "mcpServers": {\n    "memory": {\n      "command": "npx",\n      "args": ["-y", "@modelcontextprotocol/server-memory"]\n    }\n  }\n}');
    await page.waitForTimeout(300);
    await snap();
    await page.getByRole("button", { name: "Cancel" }).filter({ visible: true }).first().click();
  });
  await s("study", "mcp-add-form", async (snap) => {
    await page.goto(`${url}/#study/mcp`);
    await page.getByRole("button", { name: "Add a server" }).filter({ visible: true }).first().click();
    await page.getByRole("tab", { name: "Fill in" }).filter({ visible: true }).first().click();
    await page.locator("#mcp-form-name").filter({ visible: true }).first().fill("calendar-2");
    await page.locator("#mcp-form-target").filter({ visible: true }).first().fill("https://calendar.example/mcp");
    await page.getByRole("switch").filter({ visible: true }).first().click();
    await page.waitForTimeout(300);
    await snap();
    await page.getByRole("button", { name: "Cancel" }).filter({ visible: true }).first().click();
  });
  await s("study", "mcp-remove", async (snap) => {
    await page.goto(`${url}/#study/mcp`);
    await page.getByRole("button", { name: "More for docs" }).filter({ visible: true }).first().click();
    await page.getByRole("menuitem", { name: "Remove" }).click();
    await page.waitForTimeout(400);
    await snap();
    await page.keyboard.press("Escape");
  });
  await s("study", "cron-edit", async (snap) => {
    await page.goto(`${url}/#study/cron`);
    await page.getByText("Dentist reminder", { exact: true }).filter({ visible: true }).first().waitFor();
    await page.getByRole("button", { name: "More for Morning brief" }).filter({ visible: true }).first().click();
    await page.getByRole("menuitem", { name: "Edit" }).click();
    await page.getByTestId("cron-editor").filter({ visible: true }).first().waitFor();
    await page.waitForTimeout(400);
    await snap();
    await page.keyboard.press("Escape");
  });
  await s("study", "cron-new", async (snap) => {
    await page.goto(`${url}/#study/cron`);
    await page.getByText("Dentist reminder", { exact: true }).filter({ visible: true }).first().waitFor();
    await page.getByRole("button", { name: "New job" }).filter({ visible: true }).first().click();
    const form = page.getByRole("form", { name: "New job" }).filter({ visible: true }).first();
    await form.getByLabel("Name").fill("Stretch");
    await form.getByLabel("Message").fill("Time to stand up and stretch");
    await page.waitForTimeout(400);
    await snap();
    await page.keyboard.press("Escape");
  });
  // A job linked to (`#study/cron/<jobId>`, as the Tasks rail's Scheduled list does): scrolled to, its row tinted for a moment.
  await s("study", "cron-linked", async (snap) => {
    await page.goto(`${url}/#study/cron`);
    const row = page.locator("li[id^=cron-job-]").filter({ hasText: "Book club poll" }).filter({ visible: true }).first();
    await row.waitFor();
    const id = (await row.getAttribute("id"))!.slice("cron-job-".length);
    await page.goto(`${url}/#study/cron/${id}`);
    await page.locator("li[aria-current=true]").filter({ visible: true }).first().waitFor();
    await page.waitForTimeout(500);
    await snap();
  });
  await s("study", "cron-confirm", async (snap) => {
    await page.goto(`${url}/#study/cron`);
    // The jobs arrive after the page; wait for them rather than for a fixed time.
    await page.getByText("Dentist reminder", { exact: true }).filter({ visible: true }).first().waitFor();
    await page.waitForTimeout(300);
    await page.getByRole("button", { name: /^(Pause|Delete)/ }).filter({ visible: true }).first().click();
    await snap();
    await page.keyboard.press("Escape");
  });
  // The scheduled jobs list sits under the running tasks in the Tasks rail (an overlay on a phone).
  await s("scheduled", "list", async (snap) => {
    await reset(page);
    await openTasks(page);
    await page.locator("#rail-group-scheduled").first().evaluate((el) => el.scrollIntoView({ block: "start" }));
    await page.waitForTimeout(300);
    await snap();
  });
  await s("home", "room", async (snap) => {
    await page.goto(`${url}/#home`);
    await page.waitForTimeout(4000);
    await snap();
  });
  if (phone) {
    await s("home", "drawer", async (snap) => {
      await page.goto(`${url}/#home`);
      await page.waitForTimeout(2000);
      await page.locator('button[aria-controls="sidebar"]').click();
      await snap();
      await page.keyboard.press("Escape");
    });
  }
}

/** The Shelf's samples (tests/fixtures/shelf), a few hours to days old at BASE, plus a picture and two downloads-only files. */
function seedShelf(): void {
  const dir = join(mockConfig.workspaceDir, "shelf");
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const fixtures = resolve("tests/fixtures/shelf");
  for (const name of readdirSync(fixtures)) copyFileSync(join(fixtures, name), join(dir, name));
  writeFileSync(join(dir, "sunset-palette.png"), solidPng(64, 40, [199, 105, 79]));
  writeFileSync(join(dir, "coastline.png"), solidPng(64, 40, [79, 139, 171]));
  writeFileSync(join(dir, "Q4 budget.xlsx"), "PK");
  writeFileSync(join(dir, "kyoto-trip.pptx"), "PK");
  const ages: Record<string, number> = { "pour-over-calculator.html": 0.4, "weekly-notes.md": 3, "how-the-shelf-works.html": 20, "winter-reading-list.pdf": 30, "sunset-palette.png": 50, "coastline.png": 60, "kyoto-trip.pptx": 80, "Q4 budget.xlsx": 200 };
  for (const [name, hours] of Object.entries(ages)) { const at = (BASE - hours * 3_600_000) / 1000; utimesSync(join(dir, name), at, at); }
  // Two folders: one with a few things of different kinds (so its chips show), one empty.
  mkdirSync(join(dir, "Kyoto trip"));
  writeFileSync(join(dir, "Kyoto trip", "itinerary.md"), "# Kyoto itinerary\n\n- Day 1: Fushimi Inari\n");
  writeFileSync(join(dir, "Kyoto trip", "fare-splitter.html"), "<!doctype html><title>Fare splitter</title><p>Fare splitter</p>");
  writeFileSync(join(dir, "Kyoto trip", "rail-pass.pdf"), "%PDF-1.4\n%%EOF\n");
  const inFolder: Record<string, number> = { "itinerary.md": 2, "fare-splitter.html": 6, "rail-pass.pdf": 30 };
  for (const [name, hours] of Object.entries(inFolder)) { const at = (BASE - hours * 3_600_000) / 1000; utimesSync(join(dir, "Kyoto trip", name), at, at); }
  mkdirSync(join(dir, "Drafts"));
  // A morning's screenshots in one folder: one row in Today, not six.
  mkdirSync(join(dir, "Screenshots"));
  for (let i = 0; i < 6; i++) {
    const name = join(dir, "Screenshots", `screen-${i + 1}.png`);
    writeFileSync(name, solidPng(64, 40, [120 + i * 20, 110, 100]));
    const at = (BASE - (1 + i * 2 / 60) * 3_600_000) / 1000; utimesSync(name, at, at);
  }
  // A few more folders, so the tags wrap on a phone.
  for (const [folder, hours] of [["Reading notes", 40], ["Home renovation", 70], ["Year in review", 300]] as const) {
    mkdirSync(join(dir, folder));
    writeFileSync(join(dir, folder, "notes.md"), `# ${folder}\n`);
    const at = (BASE - hours * 3_600_000) / 1000; utimesSync(join(dir, folder, "notes.md"), at, at);
  }
}

async function shelfSteps(page: Page, vp: Viewport, theme: Theme): Promise<void> {
  const s = (surface: string, state: string, act: (snap: Snap) => Promise<void>) => step(page, vp, theme, surface, state, act);
  seedShelf();
  await s("shelf", "list", async (snap) => {
    await reset(page, "#shelf");
    await page.locator("[data-shelf-item]").first().waitFor();
    await snap();
  });
  const menu = () => page.locator("[data-shelf-menu]").click();
  await s("shelf", "menu", async (snap) => {
    await reset(page, "#shelf");
    await menu();
    await page.getByRole("menu").waitFor();
    await snap();
    await page.keyboard.press("Escape");
  });
  await s("shelf", "filtered", async (snap) => {
    await reset(page, "#shelf");
    await menu();
    await page.locator("[data-shelf-type=docs]").click();
    await page.locator("[data-shelf-filter=docs]").waitFor();
    await snap();
    await page.locator("[data-shelf-filter]").click();
  });
  await s("shelf", "grid", async (snap) => {
    await reset(page, "#shelf");
    await menu();
    await page.getByRole("menuitemradio", { name: "Grid" }).click();
    await page.locator('[data-testid="shelf"][data-view="grid"]').waitFor();
    await snap();
    await menu();
    await page.getByRole("menuitemradio", { name: "List" }).click();
  });
  await s("shelf", "search", async (snap) => {
    await reset(page, "#shelf");
    await page.locator("[data-shelf-search-open]").click();
    await page.locator("[data-shelf-search]").fill("kyoto");
    await page.locator('[data-shelf-section="results"]').waitFor();
    await snap();
    await page.locator("[data-shelf-search-close]").click();
  });
  await s("shelf", "pinned", async (snap) => {
    const pins = join(mockConfig.workspaceDir, "shelf", ".pins.json");
    writeFileSync(pins, JSON.stringify({ v: 1, pins: ["Reading notes/", "winter-reading-list.pdf", "Kyoto trip/itinerary.md"] }));
    // From a page already on #shelf, going to it again only changes the hash: reload so the list is read with the pins.
    await reset(page, "#shelf");
    await page.reload();
    await page.locator('[data-shelf-section="pinned"]').waitFor();
    await snap();
    rmSync(pins);
  });
  await s("shelf", "item-menu", async (snap) => {
    await reset(page, "#shelf");
    await page.locator('[data-shelf-item="weekly-notes.md"]').click({ button: "right" });
    await page.locator("[data-shelf-delete]").waitFor();
    await snap();
    await page.keyboard.press("Escape");
  });
  await s("shelf", "ask", async (snap) => {
    await reset(page, "#shelf");
    await page.locator('[data-shelf-item="weekly-notes.md"]').click({ button: "right" });
    await page.locator("[data-shelf-ask]").click();
    await page.getByTestId("ask-strip").getByRole("group").waitFor();
    await snap();
    await page.keyboard.press("Escape");
  });
  await s("shelf", "picture", async (snap) => {
    await reset(page, "#shelf/sunset-palette.png");
    // Wide, the pane shows it and a click opens the viewer; narrow, the address opens the viewer.
    const inPane = page.getByTestId("shelf-pane").locator("[data-shelf-picture]");
    await page.locator('[data-shelf-picture], [data-lightbox] img[data-current]').first().waitFor();
    if (await inPane.isVisible()) await inPane.click();
    await page.locator('[data-lightbox][data-state="open"] img[data-current]').waitFor();
    await snap();
    await page.keyboard.press("Escape");
  });
  await s("shelf", "delete", async (snap) => {
    await reset(page, "#shelf");
    await page.locator('[data-shelf-item="weekly-notes.md"]').click({ button: "right" });
    await page.locator("[data-shelf-delete]").click();
    await page.locator("[data-shelf-delete-dialog]").waitFor();
    await snap();
    await page.locator("[data-shelf-delete-dialog]").getByRole("button", { name: "Cancel" }).click();
  });
  await s("shelf", "toast", async (snap) => {
    await reset(page, "#shelf");
    await page.locator('[data-shelf-item="weekly-notes.md"]').click({ button: "right" });
    await page.locator("[data-shelf-delete]").click();
    await page.locator("[data-shelf-delete-confirm]").click();
    await page.locator("[data-toast]").waitFor();
    await snap();
    await page.locator("[data-toast]").getByRole("button").click();
    await page.locator('[data-shelf-item="weekly-notes.md"]').waitFor();
  });
  await s("shelf", "folder", async (snap) => {
    await reset(page, "#shelf");
    await page.locator('[data-shelf-folder="Kyoto trip"]').click();
    await page.locator('[data-shelf-item="itinerary.md"]').waitFor();
    await snap();
  });
  await s("shelf", "page", async (snap) => {
    await reset(page, "#shelf/pour-over-calculator.html");
    await page.frameLocator('[data-testid="shelf-frame"]').getByText("Pour-over calculator").waitFor();
    await snap();
  });
  await s("shelf", "deck", async (snap) => {
    await reset(page, "#shelf/how-the-shelf-works.html");
    const frame = page.frameLocator('[data-testid="shelf-frame"]');
    await frame.getByText("How the Shelf works").first().waitFor();
    await page.getByTestId("shelf-frame").click();
    await snap();
  });
  await s("shelf", "note", async (snap) => {
    await reset(page, "#shelf/weekly-notes.md");
    await page.locator("[data-preview-markdown] h1").waitFor();
    await snap();
  });
  await s("shelf", "empty", async (snap) => {
    rmSync(join(mockConfig.workspaceDir, "shelf"), { recursive: true, force: true });
    try {
      await reset(page, "#shelf");
      // A hash-only goto does not reload the page; the list is read on load.
      await page.reload();
      await page.getByText("Nothing here yet", { exact: false }).first().waitFor();
      await snap();
    } finally { seedShelf(); }
  });
  await s("shelf", "selected", async (snap) => {
    await reset(page, "#shelf");
    // After the empty shelf the address is the same, so only a reload reads the list again.
    await page.reload();
    const rows = page.locator("[data-shelf-item]");
    await rows.first().waitFor();
    if (vp === "phone") {
      // Touch: Select in a row's menu, then taps.
      await rows.nth(0).click({ button: "right" });
      await page.locator("[data-shelf-select]").click();
      await rows.nth(2).click();
    } else {
      for (const i of [0, 2, 3]) await rows.nth(i).click({ modifiers: ["ControlOrMeta"] });
    }
    await page.locator("[data-shelf-selection]").waitFor();
    await page.waitForTimeout(250);
    await snap();
    await page.keyboard.press("Escape");
  });
  await s("shelf", "chat", async (snap) => {
    await reset(page, "#shelf");
    await page.evaluate(() => { localStorage.setItem("tomo-shelf-chat-open", "1"); });
    await page.reload();
    // Narrow, the conversation is a dialog over the Shelf.
    await page.locator('#conversation[data-state="open"]').waitFor();
    await page.waitForTimeout(400);
    await snap();
    await page.evaluate(() => { localStorage.setItem("tomo-shelf-chat-open", "0"); });
  });
  if (vp === "desktop" || vp === "laptop") {
    await s("shelf", "chat-swapped", async (snap) => {
      await reset(page, "#shelf");
      await page.evaluate(() => { localStorage.setItem("tomo-shelf-chat-open", "1"); localStorage.setItem("tomo-shelf-chat-main", "1"); });
      await page.reload();
      await page.locator("[data-side] [data-shelf-item]").first().waitFor();
      await page.waitForTimeout(400);
      await snap();
      await page.evaluate(() => { localStorage.setItem("tomo-shelf-chat-open", "0"); localStorage.setItem("tomo-shelf-chat-main", "0"); });
    });
  }
  if (vp === "phone") {
    await s("shelf", "drawer", async (snap) => {
      await reset(page, "#shelf");
      await page.locator('button[aria-controls="sidebar"]').click();
      await snap();
      await page.keyboard.press("Escape");
    });
  }
}

for (const vp of Object.keys(VIEWPORTS) as Viewport[]) for (const theme of THEMES) {
  it(`${vp} ${theme}`, async () => {
    await boot({ conversation: true });
    const page = await open(vp, theme);
    await conversationSteps(page, vp, theme);
    await filePreviewSteps(page, vp, theme);
    await imageViewSteps(page, vp, theme);
    await messageActionSteps(page, vp, theme);
    await permissionSteps(page, vp, theme);
    await chromeSteps(page, vp, theme);
    await shelfSteps(page, vp, theme);
    await composerSteps(page, vp, theme);
    // Last: its ended tasks stay on the board for a minute, and no later step of this page opens the rail.
    await step(page, vp, theme, "tasks", "full", async (snap) => {
      await page.route(subsessionsRoute(""), (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(fullSubsessions()) }));
      publishFullTasks();
      try {
        // Taller than the viewport's own height, so the whole list is in the shot.
        await page.setViewportSize({ width: VIEWPORTS[vp].width, height: FULL_RAIL_HEIGHT });
        await reset(page);
        await openTasks(page);
        await page.locator('[data-subsession-row="s9"]').filter({ visible: true }).first().waitFor();
        await page.getByRole("button", { name: /earlier/ }).filter({ visible: true }).first().click();
        await snap();
      } finally { await page.unroute(subsessionsRoute("")); publishTasks(); await page.setViewportSize(VIEWPORTS[vp]); }
    });
    await step(page, vp, theme, "tasks", "pullrequests", async (snap) => {
      const list = fullSubsessions();
      const detail = { ...list.tasks[0], brief: "One row style for the whole rail.", conversation: [], compactions: [{ at: BASE - 30 * 60_000, by: "auto", before: 366_000, after: 15_000 }] };
      await page.route(subsessionsRoute(""), (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(list) }));
      await page.route(subsessionsRoute("/s9"), (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(detail) }));
      try {
        await reset(page);
        await openTasks(page);
        await page.locator('[data-subsession-row="s9"]').filter({ visible: true }).first().getByRole("button").first().click();
        await page.getByTestId("subsession-pull-requests").filter({ visible: true }).first().waitFor();
        await page.waitForTimeout(600);
        await snap();
      } finally { await page.unroute(subsessionsRoute("/s9")); await page.unroute(subsessionsRoute("")); }
    });
    await page.close();
    await step(page, vp, theme, "home", "nowebgl", async (snap) => {
      const noGl = await open(vp, theme, { noWebgl: true, hash: "#home" });
      try { await noGl.waitForTimeout(2500); await snap({ target: noGl }); } finally { await noGl.close(); }
    });
    await step(page, vp, theme, "locked", "default", async (snap) => {
      const anonymous = await open(vp, theme, { signedIn: false });
      try { await anonymous.waitForTimeout(800); await snap({ target: anonymous }); } finally { await anonymous.close(); }
    });
  });
}

it("empty chat", async () => {
  await boot({ conversation: false });
  for (const vp of Object.keys(VIEWPORTS) as Viewport[]) for (const theme of THEMES) {
    if (!want(`chat-empty-${vp}-${theme}`)) continue;
    const page = await open(vp, theme);
    await step(page, vp, theme, "chat", "empty", async (snap) => { await snap(); });
    await page.close();
  }
});

it("disconnected", async () => {
  await boot({ conversation: true });
  const pages: [Page, Viewport, Theme][] = [];
  for (const vp of Object.keys(VIEWPORTS) as Viewport[]) for (const theme of THEMES) {
    if (want(`connection-disconnected-${vp}-${theme}`)) pages.push([await open(vp, theme), vp, theme]);
  }
  if (pages.length === 0) return;
  await supervisor.stop();
  await pages[0][0].waitForTimeout(1500);
  for (const [page, vp, theme] of pages) await step(page, vp, theme, "connection", "disconnected", async (snap) => { await snap(); });
});
