// What a Gemini turn on the REAL pinned @opencode/sdk ends with when Google refuses it,
// with a local server answering in Google's place, as Google words each refusal. It holds
// the error types Tomo reads (`provider.auth`, `provider.quota`, …) to the package's own.
//
// Skipped when the package is not installed, like the other contract tests and under the
// same switches (see opencode-session-contract.test.ts).
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { geminiRefusalText } from "../src/agent/api-errors.js";
import { ALLOW } from "../src/runtime/tool-gate.js";
import { hasGoogleKey, OpencodeRuntime, opencodeHostStarter, openLoginHost } from "../src/runtime/opencode/index.js";
import { sleep } from "../src/sleep.js";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const RUNTIME_DIR = process.env.TOMO_OPENCODE_RUNTIME_DIR || join(REPO_ROOT, "contrib", "opencode-runtime");
const installed = existsSync(join(RUNTIME_DIR, "node_modules", "@opencode", "sdk", "package.json"));

it("the pinned runtime is installed where CI says it must be", () => {
  if (process.env.TOMO_OPENCODE_CONTRACT === "required") expect(installed, `${RUNTIME_DIR} has no @opencode/sdk`).toBe(true);
});

describe.skipIf(!installed)("a Gemini turn Google refuses, on the pinned @opencode/sdk", () => {
  const KEY = "fake-gemini-key-for-tests";
  let server: Server;
  let answer: { status: number; body: unknown };
  const keysSeen: unknown[] = [];
  let tmp = "";
  let runtime: OpencodeRuntime;

  beforeAll(async () => {
    server = createServer((req, res) => {
      keysSeen.push(req.headers["x-goog-api-key"]);
      req.resume().on("end", () => { res.writeHead(answer.status, { "content-type": "application/json" }).end(JSON.stringify(answer.body)); });
    });
    await new Promise<void>((resolve) => { server.listen(0, "127.0.0.1", resolve); });
    const baseURL = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1beta`;
    const cache = join(REPO_ROOT, "node_modules", ".cache");
    mkdirSync(cache, { recursive: true });
    tmp = mkdtempSync(join(cache, "tomo-opencode-gemini-contract-"));
    const workspaceDir = join(tmp, "workspace");
    mkdirSync(workspaceDir);
    const dirs = { runtimeDir: RUNTIME_DIR, dataDir: join(tmp, "data"), stateDir: join(tmp, "state") };
    const { host, directory } = await openLoginHost(dirs);
    await hasGoogleKey(host, directory, { sleep, now: Date.now });
    await host.integration.connect.key({ location: { directory }, integrationID: "google", key: KEY });
    await host.close();
    runtime = new OpencodeRuntime({
      workspaceDir, catalog: () => [], readyTimeoutMs: 60_000,
      startHost: opencodeHostStarter({ ...dirs, providers: { google: { settings: { baseURL } } }, fetchModels: false }),
    });
  }, 120_000);

  afterAll(async () => {
    await runtime?.shutdown();
    server?.close();
    if (tmp) rmSync(tmp, { recursive: true, force: true });
  });

  const refused = (status: number, message: string, state: string, reason?: string, quotaId?: string) =>
    ({ status, body: { error: { code: status, message, status: state, ...(reason ? { details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason, domain: "googleapis.com" }] } : {}),
      ...(quotaId ? { details: [{ "@type": "type.googleapis.com/google.rpc.QuotaFailure", violations: [{ quotaId }] }] } : {}) } } });

  // A plain "Resource has been exhausted" is left out: OpenCode retries that one for over a minute first.
  it.each([
    ["key", "authentication_failed", refused(400, "API key not valid. Please pass a valid API key.", "INVALID_ARGUMENT", "API_KEY_INVALID")],
    ["key", "authentication_failed", refused(403, "Your API key was reported as leaked. Please use another API key.", "PERMISSION_DENIED")],
    ["permission", "authentication_failed", refused(403, "Generative Language API has not been used in project 123 before or it is disabled.", "PERMISSION_DENIED", "SERVICE_DISABLED")],
    ["quota", "billing_error", refused(429, "You exceeded your current quota, please check your plan and billing details.\n* Quota exceeded for metric: generativelanguage.googleapis.com/generate_content_free_tier_requests, limit: 0", "RESOURCE_EXHAUSTED")],
    ["quota", "rate_limit", refused(429, "You exceeded your current quota, please check your plan and billing details.\n* Quota exceeded for metric: generativelanguage.googleapis.com/generate_content_free_tier_requests, limit: 10\nPlease retry in 30s.", "RESOURCE_EXHAUSTED", undefined, "GenerateRequestsPerMinutePerProjectPerModel-FreeTier")],
  ] as const)("ends on the %s message, as %s", async (refusal, kind, response) => {
    answer = response;
    const prepared = await runtime.prepare({
      key: "dm:contract", resumeId: undefined, model: { providerID: "google", id: "gemini-flash-latest" },
      systemPrompt: () => ["You are Tomo."], builtinTools: [], tools: [], gates: () => [{ name: "contract", gate: () => ALLOW }],
      barred: () => false, shellEnv: () => ({}), redactOutput: false, outsideWorkspace: false,
    });
    const session = runtime.open({ prepared, timeoutMs: 60_000, showThinking: false, prepareBlock: () => null, onToolResult: () => {}, recordUsage: () => {} });
    await expect(session.send({ text: "hi" })).rejects.toMatchObject({ message: geminiRefusalText(refusal), apiError: { kind } });
    expect(keysSeen.at(-1)).toBe(KEY);
    session.close();
    await session.whenClosed();
  }, 60_000);
});
