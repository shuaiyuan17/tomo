import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { createSdkMcpServer, tool, type SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import { FakeQuery, ScriptedSdk, type ScriptStep } from "./helpers/scripted-sdk.js";
import { mockSdk, sdkModuleMock } from "./helpers/agent-mocks.js";
import { closeProbes, fakeApi, openCli, probeDirs, probeEnv, waitFor, type ModelReply } from "./helpers/cli-probe.js";
import { CLI_CONTRACT } from "./helpers/cli-contract.js";

// The same scenario through the REAL CLI and through Tomo's two SDK fakes
// (tests/helpers/scripted-sdk.ts, the turn harness's; tests/helpers/
// agent-mocks.ts, the agent suites'), compared on what Tomo observes: the
// order and kind of frames, their stamps, and what is in the session file
// when. A difference the fakes are known to have is pinned here (KNOWN), so a
// fix to a fake, or a CLI that moves, flips its test; docs/cli-contract.md,
// "Fake parity", lists each with the tests that rest on the fake's version.

const cleanups: Array<() => void> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0)) fn();
  await closeProbes();
});

type Frame = Record<string, unknown> & { type: string; subtype?: string; message?: { content?: unknown } };

/** A frame as Tomo reads it, in one word: what it is, whether it names Tomo's message, its error kind. */
function sketch(frame: Frame): string | null {
  const blocks = Array.isArray(frame.message?.content) ? (frame.message.content as Array<{ type: string }>).map((block) => block.type).join(",") : "text";
  const stamped = Array.isArray(frame.user_message_uuids) && frame.user_message_uuids.length > 0 ? "+named" : "";
  switch (frame.type) {
    case "command_lifecycle": return `lifecycle:${String(frame.state)}`;
    case "system": return frame.subtype === "init" ? `init${stamped}` : null;
    case "assistant": return `assistant:${blocks}${frame.error ? `!${String(frame.error)}` : ""}${stamped}`;
    case "user": return frame.isReplay ? "echo" : `user:${blocks}`;
    case "result": return `result:${String(frame.subtype)}${frame.is_error ? "!" : ""}${stamped}`;
    default: return null;
  }
}
const sketches = (frames: Frame[]) => frames.map(sketch).filter((line): line is string => line !== null);

/** One turn on the real CLI: `replies` answer its model requests; `hold` keeps an MCP tool call running until interrupted. */
async function realTurn(replies: ModelReply[], opts: { hold?: boolean; interrupt?: boolean } = {}): Promise<Frame[]> {
  const api = await fakeApi();
  const dirs = probeDirs();
  let started!: () => void;
  const begun = new Promise<void>((resolve) => { started = resolve; });
  const step = tool("step", "A step.", { tag: z.string() }, async () => {
    started();
    if (opts.hold) await new Promise(() => {});
    return { content: [{ type: "text", text: "ok" }] };
  });
  const s = openCli(api, { dirs, env: probeEnv(dirs, api, { CLAUDE_CODE_MAX_RETRIES: "0" }), mcpServers: { t: createSdkMcpServer({ name: "t", version: "1", tools: [step] }) }, allowedTools: ["mcp__t__step"] });
  api.reply(...replies);
  s.send("hello");
  if (opts.interrupt) {
    await begun;
    await s.q.interrupt();
  }
  await s.frame("the result", (frame) => frame.type === "result");
  // The frames that follow a result (its lifecycle frame) come with it or just after: wait for the CLI to say the message is done.
  await waitFor("the message's last lifecycle frame", () => s.frames.some((frame) => (frame as Frame).type === "command_lifecycle" && ["completed", "cancelled"].includes(String((frame as Frame).state))), s.trace);
  return s.frames as Frame[];
}

/** The same turn on the turn harness's fake. */
async function scriptedTurn(steps: ScriptStep[], opts: { interrupt?: boolean; sessionsDir?: string; onInit?: (fake: FakeQuery) => void; releaseAtInit?: string; query?: ConstructorParameters<typeof FakeQuery>[3] } = {}): Promise<Frame[]> {
  const sdk = new ScriptedSdk();
  if (opts.sessionsDir) sdk.sessionsDir = opts.sessionsDir;
  sdk.script(steps);
  async function* prompt() {
    yield { type: "user", uuid: randomUUID(), message: { role: "user", content: [{ type: "text", text: "hello" }] } };
    await new Promise(() => {});
  }
  const fake = new FakeQuery(sdk, prompt() as never, "dm:owner", opts.query ?? {});
  sdk.queries.push(fake);
  cleanups.push(() => fake.close());
  const frames: Frame[] = [];
  const reader = fake[Symbol.asyncIterator]();
  for (;;) {
    let next: IteratorResult<Record<string, unknown>>;
    // A stream that fails (a refused resume) ends the turn as the SDK's error would.
    try { next = await reader.next(); } catch { break; }
    const { value: frame, done } = next;
    if (done) break;
    frames.push(frame as Frame);
    if (frame.type === "system" && frame.subtype === "init") {
      opts.onInit?.(fake);
      if (opts.releaseAtInit) sdk.gates.release(opts.releaseAtInit);
    }
    if (opts.interrupt && frame.type === "assistant") void fake.interrupt();
    if (frame.type === "command_lifecycle" && (frame.state === "completed" || frame.state === "cancelled")) break;
    // After an error result the fake may send nothing more: read what it sent with it, then stop.
    if (frame.type === "result" && frame.is_error && !opts.interrupt && fake.unreadFrames === 0) break;
  }
  return frames;
}

const CALL: ModelReply = { calls: [{ name: "mcp__t__step", input: { tag: "a" } }] };
const LIMIT: ModelReply = { status: 429, headers: { "retry-after": "0" }, body: { type: "error", error: { type: "rate_limit_error", message: "rate limited" } } };

/** Differences between a fake and the real CLI, pinned: each test asserts the difference is still there. */
const KNOWN = {
  /** scripted-sdk: after a turn that ended on an error result, the real CLI reports the message `cancelled`; the fake reports nothing. */
  scriptedNoLifecycleAfterErrorResult: true,
  /** scripted-sdk: an interrupt during a tool call is "[Request interrupted by user for tool use]" after a tool_result for the call on the real CLI; the fake sends neither the result nor that wording. */
  scriptedInterruptWording: true,
  /** agent-mocks: no init, no command_lifecycle, no stamps on frames or results by default (stampUserUuids). */
  agentMocksNoInitLifecycleStamps: true,
};

describe("the turn harness's fake (scripted-sdk) against the real CLI", { timeout: 60_000 }, () => {
  it("a text turn: the same frames, init and frames naming the message", async () => {
    const real = sketches(await realTurn([{ text: "hi" }]));
    const fake = sketches(await scriptedTurn([{ text: "hi" }, { result: "success" }]));
    expect(real).toEqual(["lifecycle:queued", "lifecycle:started", "init+named", "assistant:text+named", "result:success+named", "lifecycle:completed"]);
    expect(fake).toEqual(real);
  });

  it("a tool turn: the same frames; only the first assistant frame names the message", async () => {
    const real = sketches(await realTurn([CALL, { text: "done" }]));
    const fake = sketches(await scriptedTurn([{ tool: "mcp__t__step" }, { toolResult: "ok" }, { text: "done" }, { result: "success" }]));
    expect(real).toEqual(["lifecycle:queued", "lifecycle:started", "init+named", "assistant:tool_use+named", "user:tool_result", "assistant:text", "result:success+named", "lifecycle:completed"]);
    expect(fake).toEqual(real);
  });

  it("an API error: the error frame and a `success` result flagged is_error alike; the lifecycle frame after it is not", async () => {
    const real = sketches(await realTurn([LIMIT]));
    const fake = sketches(await scriptedTurn([{ apiError: "rate_limit", text: "API Error: Request rejected (429) · rate limited" }, { result: "success", isError: true }]));
    expect(real).toEqual(["lifecycle:queued", "lifecycle:started", "init+named", "assistant:text!rate_limit+named", "result:success!+named", "lifecycle:cancelled"]);
    expect(fake.filter((line) => line !== "lifecycle:cancelled")).toEqual(real.filter((line) => line !== "lifecycle:cancelled"));
    expect(!fake.includes("lifecycle:cancelled")).toBe(KNOWN.scriptedNoLifecycleAfterErrorResult);
  });

  it("an interrupt during a tool call: error_during_execution alike; the call's result and the CLI's wording are the fake's own", async () => {
    const realFrames = await realTurn([CALL], { hold: true, interrupt: true });
    const fakeFrames = await scriptedTurn([{ tool: "mcp__t__step" }, { hang: true }], { interrupt: true });
    const real = sketches(realFrames);
    const fake = sketches(fakeFrames);
    expect(real).toEqual(["lifecycle:queued", "lifecycle:started", "init+named", "assistant:tool_use+named", "user:tool_result", "user:text", "result:error_during_execution!+named", "lifecycle:cancelled"]);
    const texts = (frames: Frame[]) => frames.filter((frame) => frame.type === "user").map((frame) => JSON.stringify(frame.message?.content));
    expect(texts(realFrames).some((text) => text.includes(CLI_CONTRACT.prose.interruptedForToolUse))).toBe(true);
    const same = fake.join(" ") === real.join(" ") && texts(fakeFrames).some((text) => text.includes(CLI_CONTRACT.prose.interruptedForToolUse));
    expect(!same).toBe(KNOWN.scriptedInterruptWording);
    expect(fake).toEqual(["lifecycle:queued", "lifecycle:started", "init+named", "assistant:tool_use+named", "user:text", "result:error_during_execution!+named", "lifecycle:cancelled"]);
  });

  it("the session file at init, with eager flush (Tomo's env) and without: the real CLI's and the fake's hold the turn's message alike", async () => {
    const api = await fakeApi();
    for (const eager of [true, false]) {
      const sessionsDir = mkdtempSync(join(homedir(), "fake-sessions-"));
      cleanups.push(() => rmSync(sessionsDir, { recursive: true, force: true }));
      const env: Record<string, string> = eager ? { CLAUDE_CODE_EAGER_FLUSH: "1" } : {};
      let realAtInit = { exists: false, holdsMessage: !eager };
      // Read as init arrives. With eager flush the message is there by then:
      // one read. Without it that is about 100 ms before the CLI's flush timer
      // fires (docs/cli-contract.md, Findings): a run the timer won is run
      // again, up to five times.
      for (let run = 1; run <= (eager ? 1 : 5) && realAtInit.holdsMessage !== eager; run++) {
        const dirs = probeDirs();
        const s = openCli(api, { dirs, sessionId: randomUUID(), env: probeEnv(dirs, api, env) });
        s.send("hello");
        await s.frame("init", (frame) => frame.type === "system" && frame.subtype === "init");
        realAtInit = { exists: existsSync(s.sessionFile()), holdsMessage: s.records().some((record) => record.type === "user") };
        await api.answer({ text: "hi" });
        await s.frame("the result", (frame: SDKMessage) => frame.type === "result");
      }
      expect(realAtInit, `eager flush ${eager}`).toEqual({ exists: true, holdsMessage: eager });

      let fakeAtInit = { exists: false, holdsMessage: !eager };
      // Held after init: the fake plays its steps in one burst, so its next model frame would come before init is read.
      await scriptedTurn([{ gate: "read" }, { text: "hi" }, { result: "success" }], {
        sessionsDir,
        query: { env },
        releaseAtInit: "read",
        onInit: (fake) => {
          const file = join(sessionsDir, `${fake.sessionId}.jsonl`);
          fakeAtInit = { exists: existsSync(file), holdsMessage: existsSync(file) && readFileSync(file, "utf-8").includes("\"type\":\"user\"") };
        },
      });
      expect(fakeAtInit, `eager flush ${eager}`).toEqual(realAtInit);
    }
  });

  it("a resume of a conversation never written down: one unstamped error result, no init, no lifecycle, alike", async () => {
    const api = await fakeApi();
    const missing = randomUUID();
    const s = openCli(api, { resume: missing });
    s.send("hello");
    await s.frame("the result", (frame: SDKMessage) => frame.type === "result");
    await waitFor("the stream to end", () => s.ended() !== undefined, s.trace);
    const real = sketches(s.frames as Frame[]);
    expect(real).toEqual(["result:error_during_execution!"]);

    const sessionsDir = mkdtempSync(join(homedir(), "fake-sessions-"));
    cleanups.push(() => rmSync(sessionsDir, { recursive: true, force: true }));
    const fakeFrames = await scriptedTurn([{ text: "never" }, { result: "success" }], { sessionsDir, query: { resume: missing } });
    expect(sketches(fakeFrames)).toEqual(real);
    const pick = (frame: Frame | undefined) => ({ subtype: frame?.subtype, num_turns: frame?.num_turns, errors: frame?.errors, startup_failure_reason: frame?.startup_failure_reason });
    expect(pick(fakeFrames[0])).toEqual(pick(s.frames[0] as Frame));
  });
});

describe("the agent suites' fake (agent-mocks) against the real CLI", { timeout: 60_000 }, () => {
  it("a text turn: the same assistant text and a success result; no init, lifecycle or stamps", async () => {
    const real = sketches(await realTurn([{ text: "hi" }]));
    mockSdk.responseFn = () => "hi";
    async function* prompt() {
      yield { type: "user", message: { role: "user", content: [{ type: "text", text: "hello" }] } };
      await new Promise(() => {});
    }
    const q = sdkModuleMock().query({ prompt: prompt() as never, options: {} }) as unknown as AsyncIterable<Frame> & { close(): void };
    cleanups.push(() => q.close());
    const frames: Frame[] = [];
    for await (const frame of q) {
      frames.push(frame);
      if (frame.type === "result") break;
    }
    const fake = sketches(frames);
    expect(fake.filter((line) => line.startsWith("assistant") || line.startsWith("result")).map((line) => line.replace("+named", "")))
      .toEqual(real.filter((line) => line.startsWith("assistant") || line.startsWith("result")).map((line) => line.replace("+named", "")));
    const missing = !fake.some((line) => line.startsWith("init") || line.startsWith("lifecycle") || line.endsWith("+named"));
    expect(missing).toBe(KNOWN.agentMocksNoInitLifecycleStamps);
  });
});
