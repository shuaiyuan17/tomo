import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { query, type Query, type SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";

// LiveSession reads parts of the real SDK's Query that its types do not
// promise, each behind a feature check that degrades quietly when they are
// gone: `transport.process` (whenClosed() waits on the CLI child, which may
// still append to the transcript), `getTaskOutput`, `Symbol.asyncDispose`,
// `cancelAsyncMessage` (Stop takes a message out of the CLI's queue), and
// `command_lifecycle` frames on the message stream (the CLI's account of a
// message it dropped).
// The SDK is pinned exactly; on a bump this file says whether those reads still
// find what they expect. The REAL SDK builds the Query and spawns the child
// with its own spawner; only the CLI is a stand-in script, so no network and
// no model.

const dirs: string[] = [];
const queries: Query[] = [];
afterEach(() => {
  for (const q of queries.splice(0)) q.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

// Reads stdin and never answers; exits when the SDK closes its stdin.
const SILENT_CLI = "process.stdin.resume(); process.stdin.on('end', () => process.exit(0));\n";

// Answers every control request with success, `cancel_async_message` with
// `{ cancelled: true }`, and writes each request it got to requests.jsonl.
const ANSWERING_CLI = `
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const log = new URL("./requests.jsonl", import.meta.url);
createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.type !== "control_request") return;
  appendFileSync(log, JSON.stringify(msg.request) + "\\n");
  const response = msg.request.subtype === "cancel_async_message" ? { cancelled: true } : {};
  process.stdout.write(JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: msg.request_id, response } }) + "\\n");
});
process.stdin.on("end", () => process.exit(0));
`;

function startQuery(script = SILENT_CLI): Query & { dir: string } {
  const dir = mkdtempSync(join(tmpdir(), "tomo-sdk-shape-"));
  dirs.push(dir);
  const cli = join(dir, "cli.mjs");
  writeFileSync(cli, script);
  // A prompt stream that never yields: the session stays open, waiting.
  const prompt: AsyncIterable<SDKUserMessage> = { [Symbol.asyncIterator]: () => ({ next: () => new Promise<never>(() => {}) }) };
  const q = query({ prompt, options: { pathToClaudeCodeExecutable: cli, executable: "node", settingSources: [], cwd: dir } });
  queries.push(q);
  return Object.assign(q, { dir });
}

it("the Query holds its CLI child at transport.process, with exitCode and once('exit')", async () => {
  const q = startQuery();
  const child = (q as unknown as { transport?: { process?: { exitCode?: unknown; once?: unknown } } }).transport?.process;
  expect(child, "Query.transport.process is gone: LiveSession.whenClosed() would stop waiting for the CLI child").toBeDefined();
  expect(typeof child?.once, "transport.process has no once()").toBe("function");
  expect(child && "exitCode" in child, "transport.process has no exitCode").toBe(true);
  expect(child?.exitCode).toBeNull();

  const live = child as { exitCode: number | null; once(event: "exit", listener: () => void): unknown };
  const exited = new Promise<void>((resolve) => { live.once("exit", resolve); });
  q.close();
  await exited;
  expect(live.exitCode).not.toBeNull();
});

it("the Query has getTaskOutput and an async dispose", () => {
  const q = startQuery() as unknown as Record<PropertyKey, unknown>;
  expect(typeof q.getTaskOutput, "Query.getTaskOutput is gone: a task's output would read as unavailable").toBe("function");
  expect(typeof q[Symbol.asyncDispose], "Query[Symbol.asyncDispose] is gone").toBe("function");
});

it("the Query has cancelAsyncMessage: it sends cancel_async_message with the message's uuid and answers the response's cancelled", async () => {
  const q = startQuery(ANSWERING_CLI) as unknown as { cancelAsyncMessage?: (uuid: string) => Promise<boolean>; dir: string };
  expect(typeof q.cancelAsyncMessage, "Query.cancelAsyncMessage is gone: Stop would interrupt the turn ahead of a queued message instead").toBe("function");
  await expect(q.cancelAsyncMessage!("u-1")).resolves.toBe(true);
  const requests = readFileSync(join(q.dir, "requests.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
  expect(requests.find((r) => r.subtype === "cancel_async_message")).toEqual({ subtype: "cancel_async_message", message_uuid: "u-1" });
});

// After answering the first control request (initialize), says it dropped a queued command.
const LIFECYCLE_CLI = `
import { createInterface } from "node:readline";
let said = false;
createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.type !== "control_request") return;
  process.stdout.write(JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: msg.request_id, response: {} } }) + "\\n");
  if (said) return;
  said = true;
  process.stdout.write(JSON.stringify({ type: "command_lifecycle", command_uuid: "u-1", state: "cancelled", idle: true, uuid: "frame-1", session_id: "s-1" }) + "\\n");
});
process.stdin.on("end", () => process.exit(0));
`;

it("a command_lifecycle frame reaches the Query's iterator flat: type, command_uuid, state", async () => {
  const q = startQuery(LIFECYCLE_CLI);
  const frame = await Promise.race([
    (async () => {
      for await (const m of q) if ((m as { type?: string }).type === "command_lifecycle") return m as unknown as Record<string, unknown>;
      return undefined;
    })(),
    new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), 10_000)),
  ]);
  expect(frame, "command_lifecycle frames no longer reach the iterator: Stop would wait out the inactivity timeout on a message the CLI dropped").toBeDefined();
  expect(frame).toMatchObject({ type: "command_lifecycle", command_uuid: "u-1", state: "cancelled" });
});
