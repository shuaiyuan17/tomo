import { afterEach, beforeEach, expect, it } from "vitest";
import { request } from "node:http";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { WebSupervisor } from "../src/web/supervisor.js";
import { WebChannel } from "../src/channels/web.js";
import { webAssetsFixture } from "./helpers/web-process.js";

/**
 * Pairing through the real web process, as the daemon forks it: with its
 * pared-down environment, and the owner looked up by running a `tailscale`.
 */
const externalOrigin = "https://test-node.test-tailnet.ts.net";
const OWNER = "owner@example.com";
const owner = { name: "owner", telegram: ["test-owner"], imessage: [] as string[] };

let root: string;
let channel: WebChannel;
let supervisor: WebSupervisor | undefined;
const path = process.env.PATH;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "tomo-web-pair-process-"));
  channel = new WebChannel(owner); channel.onMessage(async () => true);
});
afterEach(async () => {
  await supervisor?.stop(); supervisor = undefined;
  await channel.stop();
  process.env.PATH = path;
  rmSync(root, { recursive: true, force: true });
});

/**
 * A `tailscale` like the Mac app's own binary: it answers as the CLI only
 * when SHLVL is set, and otherwise tries (and fails) to start its GUI, saying
 * so on stdout with exit status 0. Run through `env node`, not a shell, so
 * nothing sets SHLVL on the way.
 */
function fakeMacTailscale(): string {
  const bin = join(root, "bin"); mkdirSync(bin);
  const script = join(bin, "tailscale");
  const status = { Self: { UserID: 7 }, User: { 7: { ID: 7, LoginName: OWNER } } };
  writeFileSync(script, `#!/usr/bin/env node
if (!process.env.SHLVL) { console.log("The Tailscale GUI failed to start: The operation couldn’t be completed. (Tailscale.CLIError error 3.)\\n"); process.exit(0); }
process.stdout.write(${JSON.stringify(JSON.stringify(status))});
`);
  chmodSync(script, 0o755);
  return bin;
}

function pair(port: number, login: string): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path: "/api/v1/pair", method: "POST", headers: {
      host: new URL(externalOrigin).host, origin: externalOrigin, "x-tomo-request": "1", "sec-fetch-site": "same-origin",
      "tailscale-user-login": login, "content-length": "0",
    } }, (res) => {
      let text = ""; res.setEncoding("utf8"); res.on("data", (part) => { text += part; });
      res.on("end", () => resolve({ status: res.statusCode!, text }));
    });
    req.on("error", reject); req.end();
  });
}

it.skipIf(process.platform === "win32")("pairs the owner when the only CLI is the Mac app's binary, and logs each refusal without the token", async () => {
  process.env.PATH = `${fakeMacTailscale()}${delimiter}${path}`;
  const diagnostic: Array<[string, string | undefined]> = [];
  supervisor = new WebSupervisor(channel, {
    tomoHome: root, owner, sessionsDir: join(root, "sessions"), sdkSessionsDir: join(root, "sdk"), port: 0, assetsDir: webAssetsFixture(root),
    externalOrigin, diagnostic: (text, level) => diagnostic.push([text, level]),
  });
  await supervisor.start();
  const port = supervisor.status().port!;
  const token = readFileSync(join(root, "web-token"), "utf8").trim();

  const paired = await pair(port, OWNER);
  expect(paired.status).toBe(200);
  expect(JSON.parse(paired.text)).toEqual({ accessToken: token });

  const refused = await pair(port, "friend@example.com");
  expect(refused.status).toBe(403);
  expect(JSON.parse(refused.text)).toEqual({ error: "tailnet_identity_refused" });
  await expect.poll(() => diagnostic.find(([text]) => text.startsWith("Tailnet pairing refused"))).toEqual([
    "Tailnet pairing refused: tailnet_identity_refused (not this machine's owner) for Tailscale login friend@example.com.", "warn"]);
  // A second refusal like it within the minute is not logged again, nor one that differs only in invisible characters.
  await pair(port, "friend@example.com");
  await pair(port, "=?utf-8?q?friend=E2=80=8B@example.com?=");
  await new Promise((resolve) => setTimeout(resolve, 200));
  expect(diagnostic.filter(([text]) => text.startsWith("Tailnet pairing refused"))).toHaveLength(1);
  expect(diagnostic.filter(([text]) => text.startsWith("Tailnet pairing refused")).some(([text]) => text.includes(token))).toBe(false);
});
