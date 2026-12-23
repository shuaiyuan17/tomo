import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";

const relayKey = vi.hoisted(() => ({ value: null as string | null }));
vi.mock("../src/config.js", async () => (await import("./helpers/agent-mocks.js")).configModuleMock());
vi.mock("../src/workspace/index.js", async () => (await import("./helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("./helpers/agent-mocks.js")).sdkModuleMock());
vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());
vi.mock("../src/credentials/store.js", async (original) => ({
  ...await original<typeof import("../src/credentials/store.js")>(),
  KeychainBackend: class { async get() { return relayKey.value; } async put() {} },
}));

import { WebChannel } from "../src/channels/web.js";
import { ownerSessionKeyReader } from "../src/web/data.js";
import { Agent, MockChannel, agentEnv, installAgentTestHooks, mockConfig, mockSdk, ownerIdentity, resetConfig, seedSession, waitFor } from "./helpers/agent-harness.js";
import { fakePhone, startFakeRelay } from "./helpers/push-relay.js";
import { startWebProcess, type WebProcess } from "./helpers/web-process.js";

installAgentTestHooks();

let cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const step of cleanup.reverse()) await step(); cleanup = []; });

async function start(configured: boolean) {
  const relay = await startFakeRelay();
  cleanup.push(relay.close);
  relayKey.value = `${relay.address}#${relay.key}`;
  resetConfig({ identities: [ownerIdentity("shuai", { telegram: "12345" })], push: { relay: configured ? relay.address : null } } as never);
  const agent = new Agent();
  cleanup.push(() => agent.stop());
  const tg = new MockChannel("telegram");
  agent.addChannel(tg);
  const paths = { owner: mockConfig.owner, sessionsDir: mockConfig.sessionsDir, sdkSessionsDir: mockConfig.sdkSessionsDir };
  const web = new WebChannel(mockConfig.owner, undefined, { push: agent.push, ownerKey: ownerSessionKeyReader(paths) });
  agent.addChannel(web);
  await seedSession(agent, tg);
  const page = await startWebProcess(web, { ...paths, tomoHome: agentEnv.tmpDir, workspaceDir: agentEnv.tmpDir } as never);
  cleanup.push(() => page.stop());
  return { relay, agent, tg, page, boot: await page.bootstrap() };
}

const device = async (page: WebProcess, method: "PUT" | "DELETE", body: object) => {
  const response = await fetch(`${page.base}/api/v1/push/device`, { method, headers: page.headers(), body: JSON.stringify(body) });
  return { status: response.status, body: await response.json() as unknown };
};

const PAGE = "00000000-0000-4000-8000-000000000001";

it("a phone registers with Tomo, is written to from the app, and shows what Tomo sent it through the relay", async () => {
  const { relay, agent, tg, page, boot } = await start(true);
  expect(boot.push).toEqual({ available: true });

  const phone = fakePhone();
  relay.phones.push(phone);
  for (const bad of [{ ...phone, key: "c2hvcnQ=" }, { ...phone, token: "zz" }, { ...phone, env: "test" }, { ...phone, extra: 1 }]) {
    await expect(device(page, "PUT", bad)).resolves.toEqual({ status: 400, body: { error: "invalid_device" } });
  }
  await expect(device(page, "PUT", phone)).resolves.toEqual({ status: 200, body: { ok: true } });

  mockSdk.responseFn = () => "Reply to the **app**";
  const say = (text: string, headers: Record<string, string>) => page.post("/api/v1/messages", { requestId: crypto.randomUUID(), text }, headers);
  expect((await say("hello", { "x-tomo-client": "ios/1.0" })).status).toBe(202);
  await waitFor(() => expect(relay.pushes).toHaveLength(1), 10_000);
  expect(relay.pushes[0]).toMatchObject({ kind: "message", token: phone.token, note: { v: 1, body: "Reply to the app" } });

  await agent.toolPorts.send.sendToSession("owner", "News for the phone");
  await waitFor(() => expect(relay.pushes).toHaveLength(2));
  expect(relay.pushes[1]!.note!.body).toBe("News for the phone");

  // Sent while Tomo still answers in the app: in that conversation at once, and on the phone.
  let shownDuringTurn = "";
  mockSdk.responseFn = async () => {
    await agent.toolPorts.send.sendToSession("owner", "Halfway there", "dm:shuai");
    shownDuringTurn = await (await fetch(`${page.base}/api/v1/sessions/${boot.ownerId}/messages`, { headers: page.headers() })).text();
    return "All done";
  };
  expect((await say("work on it", { "x-tomo-client": "ios/1.0" })).status).toBe(202);
  await waitFor(() => expect(relay.pushes.slice(2).map((push) => push.note!.body)).toEqual(["Halfway there", "All done"]), 10_000);
  expect(shownDuringTurn).toContain("Halfway there");
  expect(tg.sent).toEqual([]);
  relay.pushes.splice(2);
  mockSdk.responseFn = () => "Reply to the page";

  // From the web UI, with somebody at it: in the conversation only.
  expect((await say("hello from the page", {})).status).toBe(202);
  await waitFor(() => expect(agent.push.presence.active()).toBe(false));
  const present = await page.post("/api/v1/presence", { page: PAGE, active: true });
  expect(present).toEqual({ status: 204, body: "" });
  await waitFor(() => expect(JSON.stringify(readTranscripts())).toContain("hello from the page"), 10_000);
  // The same browser's other tab, left behind, does not speak for this one.
  expect((await page.post("/api/v1/presence", { page: crypto.randomUUID(), active: false })).status).toBe(204);
  await agent.toolPorts.send.sendToSession("owner", "Seen on the page");
  expect((await page.post("/api/v1/presence", { page: PAGE, active: false })).status).toBe(204);
  await agent.toolPorts.send.sendToSession("owner", "And away again");
  await waitFor(() => expect(relay.pushes).toHaveLength(3));
  expect(relay.pushes[2]!.note!.body).toBe("And away again");
  expect(tg.sent).toEqual([]);

  // The phone is gone: Tomo forgets it, and the chat hears everything again.
  relay.answer = () => 410;
  await agent.toolPorts.send.sendToSession("owner", "To the chat");
  await waitFor(() => expect(tg.sent.map((m) => m.text)).toEqual(["To the chat"]));
  await agent.toolPorts.send.sendToSession("owner", "Also to the chat");
  expect(tg.sent.map((m) => m.text)).toEqual(["To the chat", "Also to the chat"]);
  expect(relay.pushes).toHaveLength(4);
  await expect(device(page, "DELETE", { token: phone.token })).resolves.toEqual({ status: 200, body: { ok: true } });
}, 60_000);

it("without a relay the app is told so, and cannot register", async () => {
  const { page, boot, tg, agent } = await start(false);
  expect(boot).not.toHaveProperty("push");
  await expect(device(page, "PUT", fakePhone())).resolves.toEqual({ status: 409, body: { error: "push_unavailable" } });
  await expect(device(page, "DELETE", { token: fakePhone().token })).resolves.toEqual({ status: 409, body: { error: "push_unavailable" } });
  expect((await page.post("/api/v1/presence", { page: PAGE, active: true })).status).toBe(204);
  await agent.toolPorts.send.sendToSession("owner", "To the chat");
  expect(tg.sent.map((m) => m.text)).toEqual(["To the chat"]);
}, 60_000);

function readTranscripts(): string[] {
  return readdirSync(mockConfig.sessionsDir).filter((name) => name.endsWith(".jsonl")).map((name) => readFileSync(join(mockConfig.sessionsDir, name), "utf8"));
}
