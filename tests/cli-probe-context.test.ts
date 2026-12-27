import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { createSdkMcpServer, tool, type SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import { isUsageLimitError } from "../src/agent/api-errors.js";
import { readContextView } from "../src/agent/context-view.js";
import { PendingNotesQueue } from "../src/agent/pending-notes-queue.js";
import { sdkSignalOf } from "../src/agent/sdk-signals.js";
import { RejectedWindows, usageLimitResetAt } from "../src/agent/usage-limit-reset.js";
import { sdkSessionsDirForWorkspace } from "../src/runtime-paths.js";
import { getSdkSessionPath } from "../src/sessions/store.js";
import { formatTomoEvent } from "../src/tomo-event.js";
import { closeProbes, fakeApi, openCli, probeDirs, probeEnv, waitFor, type ModelReply, type ProbeSession } from "./helpers/cli-probe.js";

// What src/agent/context-view.ts takes from the REAL CLI: after a turn that
// failed, its prompt is in the next model request exactly when the transcript
// has it on its active chain, in the same process and in one that resumes
// (docs/cli-contract.md, "Session file and resume"; NC1 in
// docs/turn-dispatch-invariants.md). The CLI the pinned SDK ships, against a
// local model stand-in: no model, no network, no login (tests/helpers/cli-probe.ts).

afterEach(closeProbes);

/** A subscription's login (its limit comes as a rate_limit event and the plan's line); each failure final, no compaction of the CLI's own. */
const ENV = {
  ANTHROPIC_API_KEY: undefined, CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-probe-not-a-token",
  CLAUDE_CODE_MAX_RETRIES: "0", DISABLE_AUTO_COMPACT: "1", ENABLE_TOOL_SEARCH: "false", TZ: "America/Los_Angeles",
};

const refuse = (status: number, type: string, message: string, headers: Record<string, string> = {}): ModelReply =>
  ({ status, headers: { "x-should-retry": "false", ...headers }, body: { type: "error", error: { type, message } } });
/** The five-hour window used up, resetting in an hour, as the API says it on a subscription. */
const limit = (): ModelReply => {
  const reset = String(Math.floor(Date.now() / 1000) + 3600);
  return refuse(429, "rate_limit_error", "over the limit", {
    "anthropic-ratelimit-unified-status": "rejected", "anthropic-ratelimit-unified-reset": reset,
    "anthropic-ratelimit-unified-representative-claim": "five_hour", "anthropic-ratelimit-unified-5h-reset": reset,
    "anthropic-ratelimit-unified-5h-utilization": "1.0", "anthropic-ratelimit-unified-overage-status": "rejected",
  });
};
const OK: ModelReply = { text: "reply" };
const call = (...tags: string[]): ModelReply => ({ calls: tags.map((tag) => ({ name: "mcp__t__step", input: { tag } })) });

/** A fresh MCP tool for one CLI: a call tagged `hold` runs until the CLI dies; `begun` resolves at the first call. */
function stepTool() {
  let started!: () => void;
  const begun = new Promise<void>((resolve) => { started = resolve; });
  const step = tool("step", "A step.", { tag: z.string() }, async ({ tag }) => {
    started();
    if (tag === "hold") await new Promise(() => {});
    return { content: [{ type: "text", text: "ok" }] };
  });
  return { begun, options: { mcpServers: { t: createSdkMcpServer({ name: "t", version: "1", tools: [step] }) }, allowedTools: ["mcp__t__step"] } };
}

/** One conversation of the real CLI, which a test may start, kill and resume, in one set of probe dirs. */
async function conversation(extra: Record<string, string> = {}) {
  const api = await fakeApi();
  const dirs = probeDirs();
  const env = probeEnv(dirs, api, { ...ENV, ...extra });
  const sessionId = randomUUID();
  // Where Tomo looks for it (agent-parts.ts hands the same path to the notes queue).
  const file = getSdkSessionPath(sessionId, sdkSessionsDirForWorkspace(dirs.cwd, dirs.home));
  const view = () => readContextView(file);
  /** A CLI on the conversation: new, or resuming it (at `resumeSessionAt`, when given). */
  function start(resume: boolean, resumeSessionAt?: string) {
    const step = stepTool();
    const s = openCli(api, { dirs, env, ...step.options, ...(resume ? { resume: sessionId } : { sessionId }), ...(resumeSessionAt ? { resumeSessionAt } : {}) });
    return { s, step };
  }
  /**
   * One turn to its result, the model answering with `replies`, the last of
   * them again to any request after (the CLI tries some failures again in
   * another form): its uuid, whether it worked, and what the result says.
   */
  async function turn(s: ProbeSession, text: string, ...replies: ModelReply[]): Promise<{ uuid: string; ok: boolean; said: string }> {
    const n = s.results().length;
    api.reply(...replies);
    const uuid = s.send(text);
    const last = replies.at(-1);
    await waitFor(`the result of ${text.slice(0, 40)}`, () => {
      if (last && api.waiting > 0) api.reply(last);
      return s.results().length > n || s.ended() !== undefined;
    }, s.trace);
    const result = s.results()[n];
    if (!result) throw new Error(`no result for ${text.slice(0, 40)}: ${s.trace()}`);
    return { uuid, ok: !result.is_error, said: "result" in result ? result.result : "" };
  }
  /** The transcript shows `uuid`'s prompt (the CLI writes on a timer: waited for, bounded). */
  const shows = async (uuid: string, text: string) => {
    await waitFor("the prompt on the transcript's chain", () => view()?.promptText(uuid) === text, () => String(view()?.promptText(uuid)));
  };
  const lastRequest = () => api.requests.at(-1)!.text;
  return { api, file, view, start, turn, shows, lastRequest, sessionId };
}

const NOTE = "THE-NOTE";

describe("a failed turn's prompt and the next model request", { timeout: 60_000 }, () => {
  it.each<[string, () => ModelReply[], string]>([
    ["the subscription's limit", () => [limit()], "hit your"],
    ["the limit, after a tool ran", () => [call("a"), limit()], "hit your"],
    ["a server error", () => [refuse(500, "api_error", "Internal server error")], "500"],
    ["a refused request", () => [refuse(400, "invalid_request_error", "something is wrong")], "400"],
    ["the API calling the prompt too long", () => [refuse(400, "invalid_request_error", "prompt is too long: 212345 tokens > 200000 maximum")], "too long"],
    ["a dropped connection", () => [{ drop: true }], "API Error"],
    ["a connection lost in the middle of the reply", () => [{ text: "repl", cut: true }], "API Error"],
  ])("%s: on the chain, and shown, in the same process and in one that resumes", async (_name, replies, says) => {
    const c = await conversation();
    let { s } = c.start(false);
    expect((await c.turn(s, "OPENING", OK)).ok).toBe(true);
    const failed = await c.turn(s, NOTE, ...replies());
    expect(failed.ok).toBe(false);
    expect(failed.said).toContain(says);
    await c.shows(failed.uuid, NOTE);
    expect((await c.turn(s, "NEXT", OK)).ok).toBe(true);
    expect(c.lastRequest()).toContain(NOTE);
    await s.kill();
    ({ s } = c.start(true));
    expect((await c.turn(s, "RESUMED", OK)).ok).toBe(true);
    expect(c.lastRequest()).toContain(NOTE);
    expect(c.view()?.promptText(failed.uuid)).toBe(NOTE);
  });

  it("the CLI's own \"Prompt is too long\", with no request made: on the chain, and shown once the context fits", async () => {
    const c = await conversation();
    let { s } = c.start(false);
    await c.turn(s, "OPENING", { text: "reply", inputTokens: 199_000 });
    const refused = await c.turn(s, NOTE);
    expect(refused).toMatchObject({ ok: false, said: "Prompt is too long" });
    expect(c.api.requests).toHaveLength(1);
    await c.shows(refused.uuid, NOTE);
    await s.kill();
    // The size the CLI goes by is the last reply's.
    writeFileSync(c.file, readFileSync(c.file, "utf8").replaceAll("199000", "10"));
    ({ s } = c.start(true));
    expect((await c.turn(s, "RESUMED", OK)).ok).toBe(true);
    expect(c.lastRequest()).toContain(NOTE);
  });

  it("an interrupt with the model request open: as the transcript says", async () => {
    const c = await conversation();
    const { s } = c.start(false);
    await c.turn(s, "OPENING", OK);
    const uuid = s.send(NOTE);
    await c.api.request(2);
    await s.q.interrupt();
    await waitFor("the interrupted turn's result", () => s.results().length === 2, s.trace);
    await c.turn(s, "NEXT", OK);
    expect(c.lastRequest().includes(NOTE)).toBe(c.view()?.promptText(uuid) !== undefined);
  });

  it.each<[string, Record<string, string>]>([
    ["as its request reaches the model", {}],
    ["as its request reaches the model, with eager flush", { CLAUDE_CODE_EAGER_FLUSH: "1" }],
    ["while a tool runs", {}],
  ])("a CLI killed %s: as the transcript says", async (when, extra) => {
    const c = await conversation(extra);
    const first = c.start(false);
    await c.turn(first.s, "OPENING", OK);
    const uuid = first.s.send(NOTE);
    await c.api.request(2);
    if (when === "while a tool runs") {
      await c.api.answer(call("hold"));
      await first.step.begun;
      await c.shows(uuid, NOTE);
    }
    await first.s.kill();
    // Its open request goes with it, before the next CLI asks.
    await waitFor("the killed CLI's request dropped", () => c.api.waiting === 0, () => c.api.describe());
    const written = c.view()?.promptText(uuid) !== undefined;
    // With eager flush the prompt is on disk before the model is asked (cli-probe-session).
    if (extra.CLAUDE_CODE_EAGER_FLUSH) expect(written).toBe(true);
    const { s } = c.start(true);
    expect((await c.turn(s, "RESUMED", OK)).ok).toBe(true);
    expect(c.lastRequest().includes(NOTE)).toBe(written);
  });

  it("a resume that finds no conversation: no request, no record", async () => {
    const c = await conversation();
    const { s } = c.start(true);
    s.send(NOTE);
    await s.frame("the refusal", (frame) => frame.type === "result" && frame.is_error);
    expect(c.api.requests).toEqual([]);
    expect(c.view()).toBeUndefined();
  });

  it("after a /compact: off the chain, another state, and not shown", async () => {
    const c = await conversation();
    const { s } = c.start(false);
    await c.turn(s, "OPENING", OK);
    const { uuid } = await c.turn(s, NOTE, limit());
    await c.shows(uuid, NOTE);
    const before = c.view()!.compactions;
    await c.turn(s, "/compact", { text: "<summary>A short summary.</summary>" });
    await c.turn(s, "NEXT", OK);
    await waitFor("the compaction in the session file", () => c.view()?.compactions !== before, s.trace);
    expect(c.view()!.promptText(uuid)).toBeUndefined();
    expect(c.lastRequest()).not.toContain(NOTE);
  });

  it("a branch the conversation left, before or after the live one in the file: no note is said to be shown", async () => {
    const c = await conversation();
    type Rec = { uuid?: string; type: string; parentUuid?: string | null };
    const read = () => readFileSync(c.file, "utf8").trim().split("\n").map((line) => JSON.parse(line) as Rec);
    let { s } = c.start(false);
    await c.turn(s, "OPENING", OK);
    await waitFor("the reply in the session file", () => read().some((r) => r.type === "assistant"), s.trace);
    const fork = read().filter((r) => r.type === "assistant").at(-1)!.uuid!;
    const { uuid } = await c.turn(s, NOTE, limit());
    await c.shows(uuid, NOTE);
    await s.kill();
    const onLeft = new Set(read().map((r) => r.uuid).slice(read().findIndex((r) => r.uuid === fork) + 1).filter(Boolean));
    ({ s } = c.start(true, fork));
    await c.turn(s, "OTHER", OK);
    expect(c.lastRequest()).not.toContain(NOTE);
    await s.kill();
    expect(c.view()?.promptText(uuid)).toBeUndefined();
    // The left branch last in the file: the CLI still does not resume it.
    const lines = read(), left = lines.filter((r) => onLeft.has(r.uuid));
    expect(left.some((r) => r.uuid === uuid)).toBe(true);
    const at = lines.indexOf(lines.filter((r) => r.uuid !== undefined).at(-1)!) + 1;
    writeFileSync(c.file, [...lines.slice(0, at).filter((r) => !left.includes(r)), ...left, ...lines.slice(at)].map((r) => `${JSON.stringify(r)}\n`).join(""));
    expect(c.view()?.promptText(uuid)).toBeUndefined();
    ({ s } = c.start(true));
    await c.turn(s, "RESUMED", OK);
    expect(c.lastRequest()).toContain("OTHER");
    expect(c.lastRequest()).not.toContain(NOTE);
  });

  it("two tool calls side by side are no branch: on the chain, and shown", async () => {
    const c = await conversation();
    const { s } = c.start(false);
    await c.turn(s, "OPENING", OK);
    const { uuid, ok } = await c.turn(s, NOTE, call("a", "b"), OK);
    expect(ok).toBe(true);
    expect(c.lastRequest().split('"type":"tool_result"')).toHaveLength(3);
    await c.shows(uuid, NOTE);
    await c.turn(s, "NEXT", OK);
    expect(c.lastRequest()).toContain(NOTE);
  });
});

describe("the usage limit, failure after failure", { timeout: 60_000 }, () => {
  it("the rejection comes once, with the first failure; each failure says rate_limit; the live session's record keeps the reset for all of them", async () => {
    const c = await conversation();
    const { s } = c.start(false);
    await c.turn(s, "OPENING", OK);
    const windows = new RejectedWindows();
    let seen = 0;
    /** What LiveSession.publishSignal feeds its record, from the frames since the last call. */
    const feed = () => {
      for (const frame of s.frames.slice(seen)) {
        const signal = sdkSignalOf(frame);
        if (signal?.kind === "rate_limit") windows.observe(signal);
      }
      seen = s.frames.length;
    };
    feed();
    // One reply for all three: the CLI reports a window's rejection again when
    // its reset time changes, and `limit()` names the reset to the second.
    const hit = limit();
    for (let i = 0; i < 3; i++) {
      const { said } = await c.turn(s, NOTE, hit);
      // Each failure's words name it, to the minute.
      expect(isUsageLimitError(said)).toBe(true);
      expect(Math.abs(usageLimitResetAt(said, Date.now())! - (Date.now() + 3_600_000))).toBeLessThan(2 * 60_000);
      feed();
      expect(windows.longest("claude-sonnet-4-6", Date.now())).toMatchObject({ window: "five_hour" });
    }
    await c.turn(s, "NEXT", OK);
    feed();
    windows.turnWorked();
    expect(windows.longest("claude-sonnet-4-6", Date.now())).toBeUndefined();
    const said = s.frames.flatMap((e: SDKMessage) => (e.type === "rate_limit_event" ? [e.rate_limit_info.status] : e.type === "assistant" && e.error ? [e.error] : []));
    expect(said).toEqual(["allowed", "rejected", "rate_limit", "rate_limit", "rate_limit", "allowed"]);
  });

  it("many failed turns with notes: each note is in the conversation once, and the first turn that works is shown them all", async () => {
    const c = await conversation();
    const { s } = c.start(false);
    await c.turn(s, "OPENING", OK);
    const stored = new Map<string, string[]>();
    const queue = new PendingNotesQueue({ getPendingNotes: (k) => stored.get(k) ?? [], setPendingNotes: (k, n) => { stored.set(k, n); } },
      { sessionId: () => c.sessionId, view: () => c.view() });
    const body = (n: number) => `BODY-${n}.`;
    const turn = async (reply: ModelReply) => {
      const prefix = queue.drain("dm:owner");
      const done = await c.turn(s, `${prefix}CHECK`, reply);
      const sent = { uuid: done.uuid, sessionId: () => c.sessionId };
      if (done.ok) queue.settle("dm:owner", prefix, sent);
      else queue.restoreInterrupted("dm:owner", prefix, sent);
    };
    for (let n = 0; n < 5; n++) {
      queue.queueNote("dm:owner", formatTomoEvent("subsession-message", body(n), { name: `s${n}` }));
      for (let i = 0; i < 4; i++) await turn(limit());
    }
    expect(queue.peekNotes("dm:owner")).toHaveLength(5);
    await turn(OK);
    expect(queue.peekNotes("dm:owner")).toEqual([]);
    const shown = c.lastRequest();
    const file = readFileSync(c.file, "utf8").split("\n").filter((line) => line.startsWith("{") && (JSON.parse(line) as { type: string }).type === "user").join("\n");
    for (let n = 0; n < 5; n++) {
      expect(shown.split(body(n))).toHaveLength(2);
      expect(file.split(body(n))).toHaveLength(2);
    }
  });
});
