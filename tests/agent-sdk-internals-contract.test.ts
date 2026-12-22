import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { query, type Query, type SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";

// LiveSession reads parts of the real SDK's Query that its types do not
// promise, each behind a feature check that degrades quietly when they are
// gone: `transport.process` (whenClosed() waits on the CLI child, which may
// still append to the transcript), `getTaskOutput`, `Symbol.asyncDispose`.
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

function startQuery(): Query {
  const dir = mkdtempSync(join(tmpdir(), "tomo-sdk-shape-"));
  dirs.push(dir);
  const cli = join(dir, "cli.mjs");
  // Reads stdin and never answers; exits when the SDK closes its stdin.
  writeFileSync(cli, "process.stdin.resume(); process.stdin.on('end', () => process.exit(0));\n");
  // A prompt stream that never yields: the session stays open, waiting.
  const prompt: AsyncIterable<SDKUserMessage> = { [Symbol.asyncIterator]: () => ({ next: () => new Promise<never>(() => {}) }) };
  const q = query({ prompt, options: { pathToClaudeCodeExecutable: cli, executable: "node", settingSources: [], cwd: dir } });
  queries.push(q);
  return q;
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
