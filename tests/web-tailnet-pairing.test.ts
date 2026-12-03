import { afterEach, expect, it, vi } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebData } from "../src/web/data.js";
import { decodeHeaderValue, ownerLogin, pairingOptions, type TailnetPairingOptions } from "../src/web/tailnet-pairing.js";
import { parseWebConfig } from "../src/web/config.js";
import { startWebService, WEB_TEST_TOKEN, type Headers, type WebService } from "./helpers/web-http.js";

const externalOrigin = "https://test-node.test-tailnet.ts.net";
const host = new URL(externalOrigin).host;
const OWNER = "owner@example.com";
/** `tailscale status --json` of a Mac owned by OWNER (trimmed to what is read). */
const macStatus = (extra: Record<string, unknown> = {}) => JSON.stringify({
  Self: { UserID: 7, DNSName: "test-node.test-tailnet.ts.net.", ...extra },
  User: { 7: { ID: 7, LoginName: OWNER }, 9: { ID: 9, LoginName: "friend@example.com" } },
});

let root = "";
let web: WebService | undefined;
afterEach(async () => { await web?.close(); web = undefined; if (root) rmSync(root, { recursive: true, force: true }); });

async function start(tailnetPairing: TailnetPairingOptions, onPaired = vi.fn()) {
  root = mkdtempSync(join(tmpdir(), "tomo-web-pair-"));
  const assetsDir = join(root, "assets"); mkdirSync(assetsDir, { recursive: true });
  writeFileSync(join(assetsDir, "index.html"), "<!doctype html>");
  const owner = { name: "owner", telegram: ["test-owner"], imessage: [] as string[] };
  web = await startWebService({ externalOrigin, assetsDir, tailnetPairing, onPaired,
    rpc: async (input) => { if (input.method === "snapshot") return { snapshot: {} }; throw new Error("unexpected rpc"); },
    data: new WebData({ sessionsDir: join(root, "sessions"), sdkSessionsDir: join(root, "sdk"), owner, cronDbPath: join(root, "jobs.json") }) });
  return { web, onPaired };
}

/** A request as Serve forwards it from a tailnet device: no cookie, the Serve Host and Origin. */
const viaServe = (method: string, headers: Headers = {}) => web!.call("/api/v1/pair", { method,
  headers: { cookie: undefined, host, ...(method === "POST" ? { origin: externalOrigin } : {}), ...headers } });

it("gives the token to the owner's own device, through Serve, and says so in the log", async () => {
  const { onPaired } = await start({ enabled: true, status: async () => macStatus() });
  const found = await viaServe("GET");
  expect(found.status).toBe(200);
  expect(found.json()).toEqual({ service: "tomo", pairing: true });
  const paired = await viaServe("POST", { "tailscale-user-login": "Owner@Example.com" });
  expect(paired.status).toBe(200);
  expect(paired.json()).toEqual({ accessToken: WEB_TEST_TOKEN });
  expect(onPaired).toHaveBeenCalledOnce();
});

it("is on unless web.tailnetPairing is false; off, it says so without the token", async () => {
  expect(pairingOptions({}).enabled).toBe(true);
  expect(pairingOptions({ tailnetPairing: false }).enabled).toBe(false);
  expect(pairingOptions({ tailnetOwner: "owner@example.com" })).toEqual({ enabled: true, owner: "owner@example.com" });
  const { onPaired } = await start({ enabled: false, status: async () => macStatus() });
  expect((await viaServe("GET")).json()).toEqual({ service: "tomo", pairing: false });
  const refused = await viaServe("POST", { "tailscale-user-login": OWNER });
  expect(refused.status).toBe(403);
  expect(refused.json()).toEqual({ error: "tailnet_pairing_off" });
  expect(refused.text).not.toContain(WEB_TEST_TOKEN);
  expect(onPaired).not.toHaveBeenCalled();
});

it("refuses everyone but the owner's login: another user, a shared-in or tagged device, Funnel, loopback", async () => {
  const { onPaired } = await start({ enabled: true, status: async () => macStatus() });
  const cases: Array<[Headers, string]> = [
    [{ "tailscale-user-login": "friend@example.com" }, "tailnet_identity_refused"], // another user, or a device shared in
    [{}, "tailnet_identity_required"], // a tagged device: Serve sets no identity
    [{ "tailscale-user-login": OWNER, "tailscale-funnel-request": "?1" }, "tailnet_identity_required"],
  ];
  for (const [headers, error] of cases) {
    const response = await viaServe("POST", headers);
    expect(response.status).toBe(403);
    expect(response.json()).toEqual({ error });
  }
  // Not through Serve (the loopback origin): the header means nothing there.
  const local = await web!.call("/api/v1/pair", { method: "POST", headers: { cookie: undefined, origin: web!.base, "tailscale-user-login": OWNER } });
  expect(local.status).toBe(403);
  expect(local.json()).toEqual({ error: "tailnet_pairing_unavailable" });
  expect((await web!.call("/api/v1/pair", { headers: { cookie: undefined } })).json()).toEqual({ service: "tomo", pairing: false });
  // Two logins: ambiguous, refused.
  const doubled = await web!.call("/api/v1/pair", { method: "POST", headers: { cookie: undefined, host, origin: externalOrigin, "tailscale-user-login": [OWNER, OWNER] as unknown as string } });
  expect(doubled.status).toBe(403);
  expect(onPaired).not.toHaveBeenCalled();
});

it("keeps the API's own gates: a cross-site page cannot ask", async () => {
  await start({ enabled: true, status: async () => macStatus() });
  for (const headers of [{ "x-tomo-request": undefined }, { "sec-fetch-site": "cross-site" }, { origin: "https://evil.example" }] as Headers[]) {
    const response = await viaServe("POST", { "tailscale-user-login": OWNER, ...headers });
    expect(response.status).toBe(403);
    expect(response.text).not.toContain(WEB_TEST_TOKEN);
  }
});

it("does not pair when it cannot tell who the owner is: a tagged Mac, or no Tailscale CLI", async () => {
  await start({ enabled: true, status: async () => macStatus({ Tags: ["tag:server"] }) });
  expect((await viaServe("POST", { "tailscale-user-login": OWNER })).json()).toEqual({ error: "tailnet_owner_unknown" });
  await web!.close(); web = undefined; rmSync(root, { recursive: true, force: true });
  await start({ enabled: true, status: async () => { throw new Error("no tailscale"); } });
  expect((await viaServe("POST", { "tailscale-user-login": OWNER })).json()).toEqual({ error: "tailnet_owner_unknown" });
});

it("takes the owner's login from web.tailnetOwner instead, without asking Tailscale", async () => {
  const status = vi.fn(async () => macStatus({ Tags: ["tag:server"] }));
  await start({ enabled: true, owner: " Owner@example.com ", status });
  expect((await viaServe("POST", { "tailscale-user-login": OWNER })).status).toBe(200);
  expect(status).not.toHaveBeenCalled();
});

it("asks Tailscale for the owner once in a while, not on every request", async () => {
  let now = 1_000_000;
  const status = vi.fn(async () => macStatus());
  await start({ enabled: true, status, now: () => now });
  for (let i = 0; i < 3; i++) await viaServe("POST", { "tailscale-user-login": OWNER });
  expect(status).toHaveBeenCalledOnce();
  now += 6 * 60_000;
  await viaServe("POST", { "tailscale-user-login": OWNER });
  expect(status).toHaveBeenCalledTimes(2);
});

it("asks Tailscale once for a burst of requests, however many", async () => {
  let answer: (value: string) => void = () => {};
  const status = vi.fn(() => new Promise<string>((resolve) => { answer = resolve; }));
  await start({ enabled: true, status });
  const burst = Array.from({ length: 6 }, () => viaServe("POST", { "tailscale-user-login": "friend@example.com" }));
  await vi.waitFor(() => expect(status).toHaveBeenCalled());
  answer(macStatus());
  const responses = await Promise.all(burst);
  expect(responses.every((response) => response.status === 403)).toBe(true);
  expect(status).toHaveBeenCalledOnce();
});

it("reads the owner from a Mac's status, and Serve's encoded logins", () => {
  expect(ownerLogin(JSON.parse(macStatus()))).toBe(OWNER);
  expect(ownerLogin(JSON.parse(macStatus({ Tags: ["tag:x"] })))).toBeNull();
  expect(ownerLogin({ Self: { UserID: 3 }, User: {} })).toBeNull();
  expect(ownerLogin(null)).toBeNull();
  expect(decodeHeaderValue("=?utf-8?q?j=C3=B6rg@example.com?=")).toBe("jörg@example.com");
  expect(decodeHeaderValue("owner@example.com")).toBe("owner@example.com");
  expect(decodeHeaderValue("=?utf-8?q?=C3?=")).toBeUndefined();
  // A literal percent is not an escape: another login must not decode to the owner's.
  expect(decodeHeaderValue("=?utf-8?q?j=C3=B6rg%2Ea@example.com?=")).toBe("jörg%2Ea@example.com");
  // A long login, split into several encoded words.
  expect(decodeHeaderValue("=?utf-8?q?j=C3=B6rg-with-a-?= =?utf-8?q?long-name@example.com?=")).toBe("jörg-with-a-long-name@example.com");
  expect(decodeHeaderValue("=?utf-8?q?ok?= trailing")).toBeUndefined();
});

it("takes web.tailnetPairing and web.tailnetOwner from the config", () => {
  expect(parseWebConfig(undefined).tailnetPairing).toBeUndefined();
  expect(parseWebConfig({ tailnetPairing: true, tailnetOwner: "owner@example.com" })).toMatchObject({ enabled: true, tailnetPairing: true, tailnetOwner: "owner@example.com" });
  expect(parseWebConfig({ tailnetPairing: "yes" }).enabled).toBe(false);
});
