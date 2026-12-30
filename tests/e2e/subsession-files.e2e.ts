/** The files a sub-session's report carries: opened from its page, and shown as expired once the store dropped them. */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { chromium, expect as browserExpect, type Browser, type Page } from "@playwright/test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

vi.mock("../../src/config.js", async () => (await import("../helpers/agent-mocks.js")).configModuleMock());
vi.mock("../../src/workspace/index.js", async () => (await import("../helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("../helpers/agent-mocks.js")).sdkModuleMock());
vi.mock("../../src/logger.js", async () => (await import("../helpers/agent-mocks.js")).loggerModuleMock());

import { Agent, MockChannel, installAgentTestHooks, mockConfig, mockSdk, resetConfig } from "../helpers/agent-harness.js";
import { webPort } from "../helpers/e2e-web.js";
import { WebChannel } from "../../src/channels/web.js";
import { WebSupervisor } from "../../src/web/supervisor.js";
import { OutgoingMediaStore, outgoingMediaDir } from "../../src/web/outgoing-media.js";
import { settledBox } from "../helpers/e2e-box.js";
import { watchBus } from "../../src/watch/bus.js";

installAgentTestHooks();
let agent: Agent;
let channel: WebChannel;
let browser: Browser;
let page: Page;
let dir: string;
beforeEach(async () => {
  watchBus.reset();
  dir = mkdtempSync(join(tmpdir(), "tomo-e2e-files-"));
  resetConfig({ identities: [{ name: "owner", channels: { telegram: "test-owner" }, replyPolicy: "last-active" }],
    subsessions: { ...mockConfig.subsessions, enabled: true }, tomoHome: mockConfig.tomoHome });
  mkdirSync(mockConfig.workspaceDir, { recursive: true });
  agent = new Agent();
  channel = new WebChannel(mockConfig.owner, undefined, { subsessions: agent.webSubsessions() });
  const supervisor = new WebSupervisor(channel, { ...mockConfig, owner: mockConfig.owner, port: 0, subsessionsViewed: () => agent.subsessionsViewed() });
  channel.attach(supervisor); agent.addChannel(channel); agent.addChannel(new MockChannel("telegram"));
  agent.onSubsessionsChanged(() => channel.publishSubsessionsChanged());
  await agent.start();
  // A task's turn never ends here: the test finishes the task itself.
  mockSdk.responseFn = () => new Promise(() => {});
  await channel.start();
  browser = await chromium.launch(); page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  // This headless browser has no PDF viewer; every desktop browser has one by default.
  await page.addInitScript(() => { Object.defineProperty(Navigator.prototype, "pdfViewerEnabled", { get: () => true }); });
  await page.goto(`http://127.0.0.1:${(await webPort(supervisor))}/?t=${readFileSync(resolve(mockConfig.tomoHome, "web-token"), "utf8").trim()}`);
  await browserExpect(page.getByText("Connected", { exact: true })).toBeVisible();
});
afterEach(async () => { await browser?.close(); await agent.stop(); rmSync(dir, { recursive: true, force: true }); });

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
const PDF = "%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Kids [] /Count 0 >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n";
const made = (name: string, bytes: string | Buffer) => { const path = join(dir, name); writeFileSync(path, bytes); return path; };
const rail = () => page.getByRole("complementary", { name: "Tasks" });

it("opens a report's files: a picture in the viewer, text and a PDF in the preview, the rest as a download; an earlier report's too", async () => {
  const service = agent.subsessions!;
  expect(service.spawn("dm:owner", { title: "Compare the two plans", brief: "b" }).ok).toBe(true);
  await browserExpect.poll(() => service.get("s1")?.status).toBe("active");
  expect(service.finish("task:s1", "First pass.", undefined, [{ path: made("first.md", "# First\n") }]).ok).toBe(true);
  expect(service.reopen("task:s1").ok).toBe(true);
  const files = [
    { path: made("chart.png", PNG) },
    { path: made("summary.md", "# Summary\n\nPlan **B** is cheaper.\n"), title: "What came of it" },
    { path: made("report.pdf", PDF) },
    { path: made("数据.zip", "zipped") },
  ];
  expect(service.finish("task:s1", "Plan B is cheaper.", undefined, files).ok).toBe(true);
  // What opens is the copy made when the task finished.
  rmSync(dir, { recursive: true, force: true });

  await page.getByRole("button", { name: /^Tasks/ }).click();
  await rail().locator('[data-subsession-row="s1"]').getByRole("button").click();
  const shown = rail().getByRole("region", { name: "Report 2", exact: true }).getByTestId("subsession-attachments");
  await browserExpect(shown.locator("[data-file-card]")).toHaveCount(3);

  await shown.getByRole("button", { name: "Open image" }).click();
  await browserExpect(page.locator("[data-lightbox] img[data-current]")).toHaveJSProperty("naturalWidth", 1);
  await page.keyboard.press("Escape");
  await browserExpect(page.locator("[data-lightbox]")).toHaveCount(0);

  const preview = page.locator("[data-file-preview]");
  const summary = shown.getByRole("group", { name: /^File What came of it/ });
  await browserExpect(summary).toContainText("summary.md");
  await summary.getByRole("button", { name: "Preview summary.md" }).click();
  // Over the whole page, not inside the rail.
  expect(await settledBox(preview)).toEqual({ x: 0, y: 0, width: 1440, height: 900 });
  await browserExpect(preview.locator("[data-preview-markdown] strong")).toHaveText("B");
  await preview.getByRole("button", { name: "Close preview" }).click();
  await browserExpect(preview).toHaveCount(0);

  const served = page.waitForResponse((r) => /\/attachments\/[a-f0-9]{32}\/pdf\?groups=1&projects=1$/.test(r.url()) && r.request().resourceType() === "document");
  await shown.getByRole("button", { name: "Preview report.pdf" }).click();
  await browserExpect(preview.locator("iframe[data-preview-pdf]")).toBeVisible();
  const response = await served;
  expect([response.status(), (await response.allHeaders())["content-type"]]).toEqual([200, "application/pdf"]);
  await preview.getByRole("button", { name: "Close preview" }).click();
  await browserExpect(preview).toHaveCount(0);

  const download = page.waitForEvent("download", (d) => d.suggestedFilename() === "数据.zip");
  await shown.locator("[data-file-card]").filter({ hasText: "数据.zip" }).getByRole("button", { name: "Download 数据.zip" }).last().click();
  expect(readFileSync((await (await download).path())!, "utf8")).toBe("zipped");

  // The report it replaced keeps its own file: it opens at the foot of the page.
  await rail().getByRole("button", { name: "1 earlier report" }).click();
  await rail().getByRole("button", { name: /^Report 1/ }).click();
  await rail().getByTestId("subsession-earlier-report").getByRole("button", { name: "Preview first.md" }).click();
  await browserExpect(preview.locator("[data-preview-markdown] h1")).toHaveText("First");
});

it("at phone width, where the rail is a layer of its own, Escape closes what was opened over it and leaves the task", async () => {
  await page.setViewportSize({ width: 390, height: 844 });
  const service = agent.subsessions!;
  expect(service.spawn("dm:owner", { title: "Compare the two plans", brief: "b" }).ok).toBe(true);
  await browserExpect.poll(() => service.get("s1")?.status).toBe("active");
  expect(service.finish("task:s1", "Done.", undefined, [{ path: made("chart.png", PNG) }, { path: made("notes.txt", "noted") }]).ok).toBe(true);
  await page.getByRole("button", { name: /^Tasks/ }).click();
  await page.locator('[data-subsession-row="s1"]').getByRole("button").click();
  const shown = page.getByTestId("subsession-attachments");
  for (const [button, overlay] of [["Open image", "[data-lightbox]"], ["Preview notes.txt", "[data-file-preview]"]] as const) {
    await shown.getByRole("button", { name: button }).click();
    const close = page.locator(overlay).getByRole("button", { name: /^Close/ });
    await browserExpect(close).toBeFocused();
    // Tab stays in it too.
    await page.keyboard.press("Tab");
    expect(await page.locator(overlay).evaluate((el) => el.contains(document.activeElement))).toBe(true);
    await page.keyboard.press("Escape");
    await browserExpect(page.locator(overlay)).toHaveCount(0);
    await browserExpect(shown.getByRole("button", { name: button })).toBeFocused();
  }
});

it("a file the store no longer has is a card that says so and opens nothing", async () => {
  const service = agent.subsessions!;
  expect(service.spawn("dm:owner", { title: "Compare the two plans", brief: "b" }).ok).toBe(true);
  await browserExpect.poll(() => service.get("s1")?.status).toBe("active");
  const files = [{ path: made("chart.png", PNG) }, { path: made("summary.md", "# Summary\n"), title: "What came of it" }, { path: made("kept.txt", "kept") }];
  expect(service.finish("task:s1", "Plan B is cheaper.", undefined, files).ok).toBe(true);
  const [picture, summary] = service.get("s1")!.attachments!;
  new OutgoingMediaStore(outgoingMediaDir(mockConfig.tomoHome)).discard("task:s1", [picture!.id, summary!.id]);

  const refused: string[] = [];
  page.on("response", (r) => { if (r.status() === 404) refused.push(r.url()); });
  await page.getByRole("button", { name: /^Tasks/ }).click();
  await rail().locator('[data-subsession-row="s1"]').getByRole("button").click();
  const shown = rail().getByTestId("subsession-attachments");
  for (const name of ["File chart.png, expired", "File What came of it, expired"]) {
    const card = shown.getByRole("group", { name, exact: true });
    await browserExpect(card).toContainText("Expired");
    await browserExpect(card.getByRole("button")).toHaveCount(0);
  }
  await browserExpect(shown.locator("img")).toHaveCount(0);
  await browserExpect(shown.getByRole("button", { name: "Preview kept.txt" })).toBeVisible();
  expect(refused).toEqual([]);
});
