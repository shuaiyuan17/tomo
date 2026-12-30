import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { chromium, expect as browserExpect, webkit, type Browser, type Page } from "@playwright/test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

vi.mock("../../src/config.js", async () => (await import("../helpers/agent-mocks.js")).configModuleMock());
vi.mock("../../src/workspace/index.js", async () => (await import("../helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("../helpers/agent-mocks.js")).sdkModuleMock());
vi.mock("../../src/logger.js", async () => (await import("../helpers/agent-mocks.js")).loggerModuleMock());

import { Agent, MockChannel, installAgentTestHooks, mockConfig } from "../helpers/agent-harness.js";
import { webPort } from "../helpers/e2e-web.js";
import { flatPng, makeCubeGlb, pngHeader } from "../helpers/glb.js";
import { WebChannel } from "../../src/channels/web.js";
import { WebSupervisor } from "../../src/web/supervisor.js";
import { watchBus } from "../../src/watch/bus.js";
import { HomeService } from "../../src/home/service.js";
import { STARTER_SCENE } from "../../src/home/starter.js";

/**
 * 3D models in the home END TO END, on the built bundle: the real page, the
 * real server, the real store (as home-real.e2e.ts). A room without a model
 * fetches no model code; a room with one fetches the reader's chunk and the
 * file, and draws it; a model that cannot be used is left out and the room
 * stays. HOME_MODELS_BROWSER=webkit runs it in the engine Safari uses.
 */
installAgentTestHooks();
let agent: Agent;
let channel: WebChannel;
let home: HomeService;
let browser: Browser;
let page: Page;
let homeDir: string;
const requested: string[] = [];
beforeAll(async () => {
  browser = process.env.HOME_MODELS_BROWSER === "webkit" ? await webkit.launch()
    : await chromium.launch({ args: ["--use-gl=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist"] });
});
afterAll(async () => { await browser?.close(); });
beforeEach(async () => {
  watchBus.reset();
  requested.length = 0;
  mockConfig.identities = [{ name: "owner", channels: { telegram: "test-owner" }, replyPolicy: "last-active" }];
  agent = new Agent();
  homeDir = join(mockConfig.workspaceDir, "home");
  home = new HomeService({ workspaceDir: mockConfig.workspaceDir, lastGoodPath: join(mockConfig.tomoHome, "data", "home", "last-good.json"), debounceMs: 20, pollMs: 100 });
  channel = new WebChannel(mockConfig.owner, undefined, { home: { view: () => home.web(), snapshot: (input) => home.deliverSnapshot(input) } });
  const supervisor = new WebSupervisor(channel, { ...mockConfig, owner: mockConfig.owner, port: 0 });
  channel.attach(supervisor); agent.addChannel(channel); agent.addChannel(new MockChannel("telegram"));
  home.attachWeb({ publish: (event) => channel.events.publish(event), available: () => supervisor.status().state === "running", mayShowTask: (key) => channel.mayShowTask(key) });
  await channel.start();
  home.start();
  page = await browser.newPage({ viewport: { width: 1280, height: 820 } });
  page.on("request", (request) => requested.push(new URL(request.url()).pathname));
  await page.goto(`http://127.0.0.1:${(await webPort(supervisor))}/?t=${readFileSync(resolve(mockConfig.tomoHome, "web-token"), "utf8").trim()}#home`);
});
afterEach(async () => { home.stop(); await Promise.all(browser?.contexts().map((context) => context.close()) ?? []); await agent.stop(); });

const ROOM_TEST_TIMEOUT_MS = 90_000;
const MODEL_CODE = /^\/assets\/models-[\w-]+\.js$/;
const modelCode = () => requested.filter((path) => MODEL_CODE.test(path));
const modelFiles = () => requested.filter((path) => path.startsWith("/api/v1/home/models/"));

/** Pixels of the page that are the cube's own magenta, which nothing else in the room is. */
async function magenta(reader: Page): Promise<number> {
  const shot = (await page.screenshot()).toString("base64");
  return reader.evaluate(async (data) => {
    const image = new Image(); image.src = `data:image/png;base64,${data}`; await image.decode();
    const canvas = document.createElement("canvas"); canvas.width = image.width; canvas.height = image.height;
    const context = canvas.getContext("2d")!; context.drawImage(image, 0, 0);
    const { data: px } = context.getImageData(0, 0, canvas.width, canvas.height);
    let count = 0;
    for (let i = 0; i < px.length; i += 4) if (px[i]! > 170 && px[i + 2]! > 170 && px[i + 1]! < 90) count++;
    return count;
  }, shot);
}

it("a room without models fetches no model code; one with a model fetches it and draws the model; a bad model is left out and the room stays; a hung picture is drawn", async () => {
  const reader = await browser.newPage();
  const view = page.getByTestId("home-view");

  // 1. The starter room: drawn, and nothing of models was asked for.
  await browserExpect(view).toHaveAttribute("data-state", "ready");
  await browserExpect(page.getByText("This is the starter room")).toBeVisible();
  expect(requested.some((path) => /^\/assets\/three-[\w-]+\.js$/.test(path))).toBe(true);
  expect(modelCode()).toEqual([]);
  expect(modelFiles()).toEqual([]);
  expect(await magenta(reader)).toBe(0);

  // 2. A room of Tomo's own with no model: still nothing.
  mkdirSync(join(homeDir, "assets"), { recursive: true });
  const mine = { ...structuredClone(STARTER_SCENE), name: "Before any model" };
  writeFileSync(join(homeDir, "scene.json"), JSON.stringify(mine));
  await browserExpect(page.getByText("Before any model")).toBeVisible();
  expect(modelCode()).toEqual([]);

  // 3. One good model and two that cannot be used (cut off; an image at an address).
  const cube = makeCubeGlb(1, [1, 0, 1]);
  writeFileSync(join(homeDir, "assets", "cube.glb"), cube);
  writeFileSync(join(homeDir, "assets", "cut.glb"), cube.subarray(0, cube.length - 20));
  writeFileSync(join(homeDir, "assets", "outside.glb"), makeCubeGlb(1, [1, 0, 1], (doc) => { doc.images = [{ uri: "https://example.invalid/skin.png" }]; }));
  const served = page.waitForResponse((response) => new URL(response.url()).pathname === "/api/v1/home/models/cube.glb");
  writeFileSync(join(homeDir, "scene.json"), JSON.stringify({ ...mine, name: "With a model", objects: [...mine.objects,
    { id: "cube", model: "cube.glb", at: [0, 0, 1], turn: [0, 30, 0], scale: 0.8 },
    { id: "cut", model: "cut.glb", at: [1, 0, 1] }, { id: "outside", model: "outside.glb", at: [-1, 0, 1] }] }));
  const response = await served;
  expect(response.status()).toBe(200);
  expect(response.headers()["content-type"]).toBe("model/gltf-binary");
  await browserExpect(page.getByText("With a model")).toBeVisible();
  await browserExpect.poll(() => magenta(reader), { timeout: 20_000 }).toBeGreaterThan(1_500);
  expect(modelCode()).toHaveLength(1);
  // The two bad ones: never asked for, nothing fetched from outside, no problem shown, the room still drawn.
  expect(modelFiles()).toEqual(["/api/v1/home/models/cube.glb"]);
  expect(requested.filter((path) => path.includes("skin.png"))).toEqual([]);
  await browserExpect(page.getByText(/latest change has a problem/)).toHaveCount(0);
  await browserExpect(view).toHaveAttribute("data-state", "ready");
  const web = home.web();
  expect(Object.keys(web.models ?? {})).toEqual(["cube.glb"]);
  expect(web.problems).toBeUndefined();
  expect(await page.evaluate(() => fetch("/api/v1/home/models/cut.glb", { headers: { "x-tomo-request": "1" } }).then((r) => r.status))).toBe(404);

  // 4. The model taken out of the room again: it is gone from the picture, the room is not.
  writeFileSync(join(homeDir, "scene.json"), JSON.stringify({ ...mine, name: "Without it again" }));
  await browserExpect(page.getByText("Without it again")).toBeVisible();
  await browserExpect.poll(() => magenta(reader), { timeout: 20_000 }).toBe(0);
  await browserExpect(view).toHaveAttribute("data-state", "ready");

  // 5. A hung picture, a real PNG: read by the page's own request, its header looked at, then drawn from those bytes.
  writeFileSync(join(homeDir, "assets", "flat.png"), flatPng(64, [255, 0, 255]));
  // One whose header says 16,000 by 16,000 is not served at all.
  writeFileSync(join(homeDir, "assets", "huge.png"), pngHeader(16_000, 16_000));
  writeFileSync(join(homeDir, "scene.json"), JSON.stringify({ ...mine, name: "With a picture", objects: [...mine.objects, { picture: "flat.png", size: [1.6, 1.2, 0.03], at: [0, 1.2, -2.9] }] }));
  await browserExpect(page.getByText("With a picture")).toBeVisible();
  await browserExpect.poll(() => magenta(reader), { timeout: 20_000 }).toBeGreaterThan(1_500);
  expect(requested.filter((path) => path === "/api/v1/home/assets/flat.png")).toHaveLength(1);
  expect(await page.evaluate(() => fetch("/api/v1/home/assets/huge.png").then((r) => r.status))).toBe(404);
  await browserExpect(page.getByText(/latest change has a problem/)).toHaveCount(0);
}, ROOM_TEST_TIMEOUT_MS);
