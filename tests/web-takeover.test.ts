import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());

import { WebChannel } from "../src/channels/web.js";
import { TakeoverService } from "../src/browser-takeover/service.js";
import { TakeoverLog, takeoverLogPath } from "../src/browser-takeover/log.js";
import { takeoverHoldDenial } from "../src/browser-takeover/hold.js";
import type { WebTakeoverTicket } from "../src/web/takeover-protocol.js";
import { API_HEADERS } from "./helpers/web-http.js";
import { startWebProcess, type WebProcess } from "./helpers/web-process.js";

// END TO END through the real web process and the real bridge script, with a
// fake `ego-browser nodejs`: the daemon's service opens a card, Take over
// starts the bridge, the stream needs the owner's cookie and a one-time ticket,
// input reaches the tab only from the current view, and the asking session is
// told how it ended. Frames never cross to the daemon.
const owner = { name: "owner", telegram: ["1001"], imessage: [] as string[] };
const FAKE = fileURLToPath(new URL("./fixtures/fake-ego-browser.mjs", import.meta.url));

let root: string;
let web: WebChannel;
let child: WebProcess;
let service: TakeoverService;
let delivered: Array<{ sessionKey: string; result: string; body: string }>;
let daemonSaw: string[];
/** ego-browser commands the fake process table shows. */
let running = 0;
const EGO_LOG = () => join(root, "ego.log");

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "tomo-web-takeover-"));
    delivered = [];
  daemonSaw = [];
  web = new WebChannel(owner, undefined, {
    takeovers: {
      current: () => service.views(),
      accept: (id, force) => service.accept(id, force),
      finish: (id, result, url, label) => service.finish(id, result, url, label),
    },
  });
  service = new TakeoverService({
    lookup: async (_space, tab) => ({ ok: true, url: "http://example.test/login", targetId: tab === "p1" ? "T1" : "T-gone", spaceId: "7" }),
    commandsRunning: async () => running,
    surfaceReady: () => web.takeoverSurfaceReady(),
    publish: (views) => web.publishTakeovers(views),
    ring: () => {},
    deliver: (sessionKey, result, body) => { delivered.push({ sessionKey, result, body }); },
    log: new TakeoverLog(takeoverLogPath(root)),
  });
  child = await startWebProcess(web, { tomoHome: root, owner, sessionsDir: join(root, "sessions"), sdkSessionsDir: join(root, "sdk") },
    { takeoverBridge: [process.execPath, FAKE, EGO_LOG()] });
  // Everything the daemon is sent by the web process.
  const supervisorChild = child.supervisor as unknown as { child?: { on(event: string, fn: (m: unknown) => void): void } };
  supervisorChild.child?.on("message", (m) => { daemonSaw.push(JSON.stringify(m)); });
  await child.bootstrap();
});
afterAll(async () => {
  await child?.stop();
  await web?.stop();
  rmSync(root, { recursive: true, force: true });
});

/** Reads the takeover stream until `until` matches what came so far. */
async function stream(id: string, ticket: string, until: (text: string) => boolean, headers = child.headers()) {
  const controller = new AbortController();
  const response = await fetch(`${child.base}/api/v1/takeovers/${id}/stream?ticket=${ticket}`, { headers, signal: controller.signal });
  if (response.status !== 200) { controller.abort(); return { status: response.status, text: await response.text().catch(() => ""), stop: () => {} }; }
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let text = "";
  const more = async (test: (t: string) => boolean) => {
    while (!test(text)) {
      const { done, value } = await reader.read();
      if (done) break;
      text += decoder.decode(value);
    }
    return text;
  };
  await more(until);
  return { status: 200, get text() { return text; }, more, stop: () => controller.abort() };
}
const events = (text: string) => [...text.matchAll(/^data: (.*)$/gm)].map((m) => JSON.parse(m[1]!) as Record<string, unknown>);
const viewerOf = (text: string) => events(text).find((e) => e.type === "viewer")!.viewer as string;

describe("browser takeover through the web process", () => {
  it("accept, stream behind the owner and a one-time ticket, input from the current view only, give back", async () => {
    const asked = await service.request({ sessionKey: "dm:owner", requester: { kind: "owner" }, space: "shop", tab: "p1", reason: "solve the CAPTCHA" });
    if (asked.status !== "pending") throw new Error(JSON.stringify(asked));
    const id = asked.id;
    expect((await child.bootstrap()).takeovers).toEqual([expect.objectContaining({ id, site: "example.test", space: "shop", state: "pending" })]);

    // No bridge, so nothing to see, before Take over.
    expect((await child.post(`/api/v1/takeovers/${id}/token`, {})).status).toBe(404);

    const accepted = await child.post(`/api/v1/takeovers/${id}/accept`, {});
    expect(accepted.status).toBe(200);
    // Live: every conversation's ego-browser commands are refused until it ends.
    expect(takeoverHoldDenial()).not.toBeNull();
    const { token } = JSON.parse(accepted.body) as WebTakeoverTicket;

    // Without the owner's cookie: refused, and the ticket is not spent.
    const anonymous = await fetch(`${child.base}/api/v1/takeovers/${id}/stream?ticket=${token}`, { headers: API_HEADERS });
    expect(anonymous.status).toBe(401);
    const first = await stream(id, token, (t) => t.includes("event: frame"));
    expect(first.status).toBe(200);
    expect(events(first.text)[0]).toMatchObject({ type: "viewer", site: "example.test" });
    // Spent.
    expect((await stream(id, token, () => true)).status).toBe(403);

    const viewer = viewerOf(first.text);
    const input = (key: string, list: unknown[]) => child.post(`/api/v1/takeovers/${id}/input`, { viewer: key, nav: 0, events: list });
    expect((await input(viewer, [{ t: "text", text: "typed-secret-7c1" }])).status).toBe(204);

    // Another device: a fresh ticket replaces the first view, whose input is refused.
    const again = JSON.parse((await child.post(`/api/v1/takeovers/${id}/token`, {})).body) as WebTakeoverTicket;
    const second = await stream(id, again.token, (t) => t.includes("event: viewer"));
    await first.more!((t) => t.includes("event: replaced"));
    expect((await input(viewer, [{ t: "text", text: "late" }])).status).toBe(409);
    expect((await input(viewerOf(second.text), [{ t: "release" }])).status).toBe(204);

    const done = await child.post(`/api/v1/takeovers/${id}/finish`, { result: "done" });
    expect(done.status).toBe(200);
    await second.more!((t) => t.includes("event: ended"));
    await vi.waitFor(() => expect(delivered).toHaveLength(1));
    expect(delivered[0]).toMatchObject({ sessionKey: "dm:owner", result: "done", body: expect.stringContaining("The tab is now on http://example.test.") });
    expect(service.views()).toEqual([]);
    first.stop(); second.stop();
    expect(takeoverHoldDenial()).toBeNull();

    const ego = readFileSync(EGO_LOG(), "utf8");
    expect(ego).toContain("typed-secret-7c1");
    expect(ego).not.toContain("\"late\"");
    // Nothing typed, and no picture, ever went to the daemon or into its log.
    expect(daemonSaw.some((m) => m.includes("takeover-finish"))).toBe(true);
    expect(daemonSaw.join("\n")).not.toContain("typed-secret-7c1");
    expect(daemonSaw.join("\n")).not.toContain("/9j/");
    expect(readFileSync(takeoverLogPath(root), "utf8")).not.toContain("typed-secret-7c1");
  });

  it("Can't do it from the card, before taking over, is told as declined", async () => {
    delivered.length = 0;
    const asked = await service.request({ sessionKey: "task:s3", requester: { kind: "task", taskId: "s3" }, space: "shop", tab: "p1", reason: "2FA" });
    if (asked.status !== "pending") throw new Error(JSON.stringify(asked));
    expect((await child.post(`/api/v1/takeovers/${asked.id}/finish`, { result: "done" })).status).toBe(409);
    expect((await child.post(`/api/v1/takeovers/${asked.id}/finish`, { result: "failed" })).status).toBe(200);
    expect(delivered).toEqual([expect.objectContaining({ sessionKey: "task:s3", result: "failed", body: expect.stringContaining("declined") })]);
  });

  it("a tab that is no longer the one asked about is refused, said on the card, and the next request can open", async () => {
    delivered.length = 0;
    const asked = await service.request({ sessionKey: "dm:owner", requester: { kind: "owner" }, space: "shop", tab: "p5", reason: "x" });
    if (asked.status !== "pending") throw new Error(JSON.stringify(asked));
    const accepted = await child.post(`/api/v1/takeovers/${asked.id}/accept`, {});
    expect(accepted.status).toBe(409);
    expect(JSON.parse(accepted.body)).toMatchObject({ error: "takeover_changed" });
    await vi.waitFor(() => expect(delivered).toEqual([expect.objectContaining({ result: "failed", body: expect.stringContaining("no longer the tab you asked about") })]));
    expect(service.views()).toEqual([]);
  });

  it("does not start over a running browser command unless the owner starts anyway", async () => {
    delivered.length = 0;
    const asked = await service.request({ sessionKey: "dm:owner", requester: { kind: "owner" }, space: "shop", tab: "p1", reason: "x" });
    if (asked.status !== "pending") throw new Error(JSON.stringify(asked));
    running = 1;
    const refused = await child.post(`/api/v1/takeovers/${asked.id}/accept`, {});
    expect(refused.status).toBe(409);
    expect(JSON.parse(refused.body)).toMatchObject({ error: "takeover_browser_busy" });
    expect(takeoverHoldDenial()).toBeNull();
    expect((await child.post(`/api/v1/takeovers/${asked.id}/accept`, { force: false })).status).toBe(400);
    expect((await child.post(`/api/v1/takeovers/${asked.id}/accept`, { force: true })).status).toBe(200);
    expect(takeoverHoldDenial()).not.toBeNull();
    running = 0;
    expect((await child.post(`/api/v1/takeovers/${asked.id}/finish`, { result: "failed" })).status).toBe(200);
    await vi.waitFor(() => expect(delivered).toEqual([expect.objectContaining({ result: "failed" })]));
    expect(takeoverHoldDenial()).toBeNull();
  });
});
