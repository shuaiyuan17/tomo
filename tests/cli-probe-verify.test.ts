// The login check of `tomo init` and /login (`verifyClaudeLogin`), with the REAL bundled CLI
// against a local stand-in for the API (docs/cli-contract.md): what each answer is taken for.
// Only the CLI's own "Not logged in" may count as having no login.
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { verifyClaudeLogin } from "../src/agent/claude-login.js";
import { checkClaudeRuntime } from "../src/cli/init-setup.js";
import { closeProbes, probeDirs, probeEnv } from "./helpers/cli-probe.js";

let server: Server | undefined;
afterEach(async () => {
  server?.closeAllConnections();
  server?.close();
  server = undefined;
  await closeProbes();
});

interface Refusal { status: number; type: string; message: string; headers?: Record<string, string> }

async function check(refusal: Refusal, login: boolean) {
  server = createServer((req, res) => {
    req.resume();
    const model = req.url?.includes("/v1/messages");
    res.writeHead(model ? refusal.status : 200, { "content-type": "application/json", ...(model ? { "x-should-retry": "false", ...refusal.headers } : {}) });
    res.end(model ? JSON.stringify({ type: "error", error: { type: refusal.type, message: refusal.message } }) : "{}");
  });
  await new Promise<void>((resolve) => { server!.listen(0, "127.0.0.1", resolve); });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const env = probeEnv(probeDirs(), { url } as never, { ANTHROPIC_API_KEY: undefined, ...(login ? { CLAUDE_CODE_OAUTH_TOKEN: "probe-not-a-token" } : {}) });
  return checkClaudeRuntime({ env: {}, verifyLogin: () => verifyClaudeLogin(env) });
}

const LIMIT_HEADERS = {
  "anthropic-ratelimit-unified-status": "rejected",
  "anthropic-ratelimit-unified-reset": String(Math.floor(Date.now() / 1000) + 7200),
  "anthropic-ratelimit-unified-representative-claim": "five_hour",
};

describe("the Claude login check, on the real CLI", { timeout: 60_000 }, () => {
  it("no login: not-logged-in", async () => {
    expect(await check({ status: 500, type: "api_error", message: "never asked" }, false)).toMatchObject({ kind: "not-logged-in" });
  });

  it.each([
    ["a used-up plan limit", { status: 429, type: "rate_limit_error", message: "This request would exceed your account's rate limit.", headers: LIMIT_HEADERS }, "hit your"],
    ["a short rate limit", { status: 429, type: "rate_limit_error", message: "Slow down" }, "limiting requests"],
    ["an overload", { status: 529, type: "overloaded_error", message: "Overloaded" }, "529"],
    ["a server error", { status: 500, type: "api_error", message: "Internal server error" }, "500"],
  ] as Array<[string, Refusal, string]>)("%s: unverified, the login may be fine", async (_what, refusal, words) => {
    const result = await check(refusal, true);
    expect(result).toMatchObject({ kind: "unverified", reason: "rate-limited" });
    expect((result as { detail: string }).detail).toContain(words);
    expect((result as { detail: string }).detail).not.toContain("stdin");
  });

  it("an expired token: refused, in the CLI's words", async () => {
    expect(await check({ status: 401, type: "authentication_error", message: "OAuth token has expired" }, true))
      .toMatchObject({ kind: "refused", detail: expect.stringContaining("OAuth token has expired") });
  });
});
