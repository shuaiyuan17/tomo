import { afterAll, afterEach, beforeAll, beforeEach, expect } from "vitest";
import { chromium, webkit, expect as browserExpect, type Browser, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Agent, MockChannel, SessionStore, installAgentTestHooks, mockConfig } from "../helpers/agent-harness.js";
import { webPort } from "../helpers/e2e-web.js";
import { WebChannel } from "../../src/channels/web.js";
import { WebSupervisor } from "../../src/web/supervisor.js";
import { watchBus } from "../../src/watch/bus.js";
import { OutgoingMediaStore, outgoingMediaDir } from "../../src/web/outgoing-media.js";
import { uploadsDir } from "../../src/web/uploads.js";

/**
 * The world every chat suite (chat*.e2e.ts) runs in: the real Agent, web
 * channel and supervised web process, a Telegram provider beside them, one
 * Chromium per file, and per test a fresh page signed in to the owner's
 * conversation (a group with one message is on the list too).
 *
 * A test file registers the agent module mocks itself (agent-mocks.ts: vi.mock
 * is per file and hoisted above this import), then calls `useChatPage()` once
 * at its top level. The bindings below are live: the hooks assign them, and a
 * test reads the current test's.
 */
export let agent: Agent;
export let channel: WebChannel;
export let provider: MockChannel;
export let supervisor: WebSupervisor;
export let browser: Browser;
export let page: Page;
/** `http://127.0.0.1:<port>` of this test's web process. */
export let url: string;

export function useChatPage(): void {
  installAgentTestHooks();
  beforeAll(async () => { browser = await (process.env.CHAT_MOTION_BROWSER === "webkit" ? webkit : chromium).launch(); });
  afterAll(async () => { await browser?.close(); });
  beforeEach(async () => {
    watchBus.reset();
    mockConfig.identities = [{ name: "owner", channels: { telegram: "test-owner" }, replyPolicy: "last-active" }];
    const store = new SessionStore(mockConfig.sessionsDir, 20, mockConfig.sdkSessionsDir, { dbPath: mockConfig.dbPath });
    store.setChatTitle("telegram:-1", "Test group");
    store.append("telegram:-1", { role: "user", content: "A shared group note.", channel: "telegram", timestamp: Date.now() });
    agent = new Agent(); channel = new WebChannel(mockConfig.owner, undefined, { compact: (key, settled) => agent.requestOwnerCompact(key, settled), questions: agent.webQuestions(), subsessions: agent.webSubsessions(),
      outgoingMedia: new OutgoingMediaStore(outgoingMediaDir(mockConfig.tomoHome), { isPrivate: (path) => path.includes("/memory/private/") }),
      uploads: { dir: uploadsDir(mockConfig.tomoHome), workspaceDir: mockConfig.workspaceDir, fileDir: mockConfig.workspaceDir } }); provider = new MockChannel("telegram");
    supervisor = new WebSupervisor(channel, { ...mockConfig, owner: mockConfig.owner, port: 0, fileUploadsEnabled: true });
    channel.attach(supervisor); agent.addChannel(channel); agent.addChannel(provider);
    agent.onSubsessionsChanged(() => channel.publishSubsessionsChanged());
    await channel.start();
    expect((await webPort(supervisor))).toBeTypeOf("number");
    url = `http://127.0.0.1:${(await webPort(supervisor))}`;
    page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    await page.goto(`${url}/?t=${readFileSync(resolve(mockConfig.tomoHome, "web-token"), "utf8").trim()}`);
    await browserExpect(page.getByText("Connected", { exact: true })).toBeVisible();
    expect(new URL(page.url()).searchParams.has("t")).toBe(false);
  });
  // Every context a test opened (its page, and any other page it opened), so none outlives it.
  afterEach(async () => { await Promise.all(browser?.contexts().map((context) => context.close()) ?? []); await agent.stop(); });
}
