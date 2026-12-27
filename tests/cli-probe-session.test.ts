import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createSdkMcpServer, tool, type SDKMessage, type SDKResultMessage } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import { sdkSessionsDirForWorkspace } from "../src/runtime-paths.js";
import { transcriptHoldsMessage } from "../src/agent/folded-steer.js";
import { SdkResultError } from "../src/agent/sdk-result.js";
import { classifyAttemptError } from "../src/agent/turn-attempts.js";
import { transcriptHoldsConversation } from "../src/agent/session-link-store.js";
import { getSdkSessionPath } from "../src/sessions/store.js";
import { closeProbes, fakeApi, openCli, probeDirs, probeEnv, waitFor, type ApiRequest, type ProbeSession } from "./helpers/cli-probe.js";
import { CLI_CONTRACT, contractDiff } from "./helpers/cli-contract.js";

// What Tomo takes from the session file the REAL CLI writes, and from what a
// resume sends the model: docs/cli-contract.md, "Session file and resume".
// The CLI the pinned SDK ships, against a local model stand-in: no model, no
// network, no login (tests/helpers/cli-probe.ts).

afterEach(closeProbes);

/** An MCP tool whose calls wait until the test lets them end; `started` resolves at the first call. */
function heldTool() {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let started!: () => void;
  const begun = new Promise<void>((resolve) => { started = resolve; });
  const onCall: Array<() => Promise<void> | void> = [];
  const step = tool("step", "A step.", { tag: z.string() }, async () => {
    started();
    for (const fn of onCall) await fn();
    await gate;
    return { content: [{ type: "text", text: "ok" }] };
  });
  return { release, begun, onCall, server: () => ({ t: createSdkMcpServer({ name: "t", version: "1", tools: [step] }) }) };
}

const CALL = { calls: [{ name: "mcp__t__step", input: { tag: "a" } }] };
const isResult = (frame: SDKMessage) => frame.type === "result";
const isInit = (frame: SDKMessage) => frame.type === "system" && "subtype" in frame && frame.subtype === "init";
/** What the model was sent, as text and tool blocks, without the CLI's reminders. */
const conversation = (request: ApiRequest): string[] => request.body.messages.flatMap((message) => typeof message.content === "string"
  ? [message.content]
  : message.content.map((block) => block.type === "text" ? String(block.text) : block.type === "tool_result" ? `result:${JSON.stringify(block.content)}` : String(block.type)))
  .map((text) => text.trim())
  .filter((text) => !text.startsWith("<system-reminder>"));
const userTexts = (session: ProbeSession) => session.records().filter((record) => record.type === "user")
  .map((record) => JSON.stringify((record.message as { content: unknown }).content));

describe("the session file", { timeout: 60_000 }, () => {
  it("is where Tomo looks, holds a turn's message under the uuid Tomo sent it with, and has the record shapes Tomo reads", async () => {
    const api = await fakeApi();
    const held = heldTool();
    held.release();
    const s = openCli(api, { mcpServers: held.server(), allowedTools: ["mcp__t__step"] });
    const uuid = s.send("OPENING");
    await api.answer(CALL);
    await api.answer({ text: "done" });
    await s.frame("the result", isResult);
    // Written on a timer (below): wait for the last record, not for a clock.
    await waitForRecord(s, (record) => record.type === "assistant" && JSON.stringify(record.message).includes("done"));

    expect(dirname(s.sessionFile())).toBe(sdkSessionsDirForWorkspace(s.dirs.cwd, s.dirs.home));
    expect(transcriptHoldsMessage(s.sessionFile(), uuid)).toBe(true);
    const records = s.records();
    const conversationRecords = records.filter((record) => record.type === "user" || record.type === "assistant");
    // The parentUuid chain Tomo's LCM rewrite and relink follow.
    for (const [i, record] of conversationRecords.entries()) {
      expect(record, `record ${i}`).toMatchObject({ isSidechain: false, sessionId: s.sessionId(), uuid: expect.any(String), timestamp: expect.any(String) });
      if (i > 0) expect(records.some((other) => other.uuid === record.parentUuid), `record ${i}'s parent is in the file`).toBe(true);
    }
    expect(conversationRecords[0]).toMatchObject({ type: "user", uuid, parentUuid: null, message: { role: "user", content: [{ type: "text", text: "OPENING" }] } });
    const call = conversationRecords.find((record) => JSON.stringify(record.message).includes("\"tool_use\""));
    expect(call).toMatchObject({ type: "assistant", message: { role: "assistant", model: "claude-sonnet-4-6", content: [{ type: "tool_use", id: "toolu_probe_1_0", name: "mcp__t__step", input: { tag: "a" } }] } });
    const answer = conversationRecords.find((record) => JSON.stringify(record.message).includes("\"tool_result\""));
    expect(answer).toMatchObject({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "toolu_probe_1_0" }] }, toolUseResult: [{ type: "text", text: "ok" }] });

    // Every kind of line the CLI writes, against the kinds this file was
    // last reviewed for: Tomo's readers skip a kind they do not know and its
    // rewriters keep it, but a new kind may carry what one of them must see.
    const kinds = [...new Set(records.map((record) => record.type === "attachment" ? `attachment:${String((record.attachment as { type?: string }).type)}` : String(record.type)))].sort();
    const unknown = contractDiff(kinds, CLI_CONTRACT.sessionRecordKinds);
    expect(unknown.added, `New kinds of session-file line on this CLI. Check src/web/sdk-transcript.ts, src/lcm/ and src/sessions/repair.ts read past them, then add them to sessionRecordKinds in tests/fixtures/cli-contract.json`).toEqual([]);
  });

  it("holds a message steered into a running turn as a queued_command attachment under its uuid", async () => {
    const api = await fakeApi();
    const held = heldTool();
    let steered = "";
    const s: ProbeSession = openCli(api, { mcpServers: held.server(), allowedTools: ["mcp__t__step"], extraArgs: { "replay-user-messages": null } });
    held.onCall.push(async () => {
      steered = s.send("STEERED", { priority: "next" });
      await s.read();
    });
    s.send("OPENING");
    await api.answer(CALL);
    await held.begun;
    held.release();
    const next = await api.request(2);
    expect(s.frames.some((frame) => frame.type === "user" && "isReplay" in frame && frame.uuid === steered), "the steered message was echoed before the next request").toBe(true);
    // Inside the call's result, as a reminder that the user wrote while the model worked.
    expect(next.text.includes(JSON.stringify("The user sent a new message while you were working:\nSTEERED").slice(1, -1)), "the steered message, in the next request").toBe(true);
    await api.answer({ text: "done" });
    await s.frame("the result", isResult);
    await waitForRecord(s, (record) => record.type === "attachment" && (record.attachment as { source_uuid?: string }).source_uuid === steered);
    expect(transcriptHoldsMessage(s.sessionFile(), steered)).toBe(true);
  });
});

describe("the window in which a killed CLI loses the turn", { timeout: 60_000 }, () => {
  it("with CLAUDE_CODE_EAGER_FLUSH, which Tomo sets, the turn's message is in the file when init is read, and before the model is asked", async () => {
    const api = await fakeApi();
    const dirs = probeDirs();
    const s = openCli(api, { dirs, sessionId: randomUUID(), env: probeEnv(dirs, api, { CLAUDE_CODE_EAGER_FLUSH: "1" }) });
    s.send("OPENING");
    await s.frame("init", isInit);
    // What linkAtInit finds: 25 runs out of 25 on an M-series Mac, read as init arrived.
    expect(userTexts(s)).toEqual([JSON.stringify([{ type: "text", text: "OPENING" }])]);
    await api.request(1);
    // The request is held: nothing the CLI writes after it can be what is seen here.
    expect(userTexts(s)).toEqual([JSON.stringify([{ type: "text", text: "OPENING" }])]);
    expect(PINNED.eagerFlushInTomoEnv).toBe(true);
  });

  it("with eager flush, a new conversation killed at its init: the file holds it, and a resume of it runs", async () => {
    const api = await fakeApi();
    const dirs = probeDirs();
    const env = probeEnv(dirs, api, { CLAUDE_CODE_EAGER_FLUSH: "1" });
    const planned = randomUUID();
    const s = openCli(api, { dirs, env, sessionId: planned });
    s.send("FIRST");
    await s.frame("init", isInit);
    await s.kill("SIGKILL");
    expect(transcriptHoldsConversation(getSdkSessionPath(planned, sdkSessionsDirForWorkspace(dirs.cwd, dirs.home)))).toBe("yes");
    const r = openCli(api, { dirs, env, resume: planned });
    r.send("FIRST");
    const resumed = await api.request(api.requests.length + 1);
    await api.answer({ text: "done" });
    await r.frame("the result", isResult);
    expect(r.sessionId()).toBe(planned);
    // The dead attempt's message, the CLI's stand-in answer, and the retry's: what R1 accepts for a resumed retry.
    expect(conversation(resumed)).toEqual(["FIRST", CLI_CONTRACT.prose.noResponseRequested, "FIRST"]);
  });

  it("with eager flush, a tool call and its result are still written on the timer: not in the file while the call runs", async () => {
    const api = await fakeApi();
    // A run whose flush timer won the race proves nothing and is run again.
    for (let run = 1; ; run++) {
      const dirs = probeDirs();
      let atCall: string[] = [];
      const held = heldTool();
      held.release();
      const s = openCli(api, { dirs, sessionId: randomUUID(), env: probeEnv(dirs, api, { CLAUDE_CODE_EAGER_FLUSH: "1" }), mcpServers: held.server(), allowedTools: ["mcp__t__step"] });
      held.onCall.push(() => { atCall = s.records().map((record) => String(record.type)); });
      s.send("FIRST");
      await api.answer(CALL);
      await api.answer({ text: "done" });
      await s.frame("the result", isResult);
      const flushed = atCall.includes("assistant");
      if (flushed && run < 5) continue;
      expect(atCall).toContain("user");
      expect(flushed, "the tool call was in the file while it ran in five runs").toBe(false);
      return;
    }
  });

  it("stopped with SIGTERM while its first tool call runs (no eager flush): the CLI writes the turn before it exits", async () => {
    const api = await fakeApi();
    const dirs = probeDirs();
    const held = heldTool();
    const s = openCli(api, { dirs, mcpServers: held.server(), allowedTools: ["mcp__t__step"] });
    s.send("FIRST");
    await api.answer(CALL);
    await held.begun;
    await s.kill("SIGTERM");
    const kinds = s.records().filter((record) => record.type === "user" || record.type === "assistant").map((record) => {
      const content = (record.message as { content: unknown }).content;
      return Array.isArray(content) ? (content as Array<{ type: string }>).map((block) => block.type).join(",") : "text";
    });
    expect(kinds).toEqual(["text", "tool_use"]);
  });

  it("killed while its first tool call runs (eager flush): a resume keeps the id and sends the prompt, the call, a synthesized result saying its outcome is unknown, and a stand-in answer", async () => {
    const api = await fakeApi();
    const dirs = probeDirs();
    const env = probeEnv(dirs, api, { CLAUDE_CODE_EAGER_FLUSH: "1" });
    const held = heldTool();
    const s = openCli(api, { dirs, env, mcpServers: held.server(), allowedTools: ["mcp__t__step"] });
    s.send("FIRST");
    await api.answer(CALL);
    await held.begun;
    const id = s.sessionId();
    await s.kill("SIGKILL");
    // The dead attempt's prompt stays in the file: a retry that sends it again shows it twice.
    expect(userTexts(s)).toEqual([JSON.stringify([{ type: "text", text: "FIRST" }])]);

    const again = heldTool();
    again.release();
    const r = openCli(api, { dirs, env, resume: id, mcpServers: again.server(), allowedTools: ["mcp__t__step"] });
    r.send("SECOND");
    const resumed = await api.request(2);
    await api.answer({ text: "done" });
    await r.frame("the result", isResult);
    expect(r.sessionId()).toBe(id);
    expect(conversation(resumed)).toEqual([
      "FIRST",
      "tool_use",
      `result:${JSON.stringify(CLI_CONTRACT.prose.interruptedToolResult)}`,
      CLI_CONTRACT.prose.noResponseRequested,
      "SECOND",
    ]);
  });

  it("a new conversation killed before its first flush (no eager flush): the file Tomo links at init holds no conversation; the CLI refuses to resume it and to start a new one under its id; a new conversation runs", async () => {
    const api = await fakeApi();
    // The kill races the CLI's flush timer (about 90 ms after the request): a
    // run the flush won proves nothing and is run again, never asserted.
    for (let run = 1; ; run++) {
      const dirs = probeDirs();
      const env = probeEnv(dirs, api);
      const planned = randomUUID();
      const s = openCli(api, { dirs, env, sessionId: planned });
      s.send("FIRST");
      await s.frame("init", isInit);
      // What linkAtInit (session-link-store.ts) checks before it stores the link.
      const linkedAtInit = existsSync(getSdkSessionPath(planned, sdkSessionsDirForWorkspace(dirs.cwd, dirs.home)));
      await api.request(api.requests.length + 1);
      const flushed = userTexts(s).length > 0;
      await s.kill("SIGKILL");
      if (flushed && run < 5) continue;
      expect(flushed, "the CLI flushed before the kill in five runs: the window is shorter than this probe can reach").toBe(false);
      expect(linkedAtInit).toBe(true);
      expect(s.records().filter((record) => record.type === "user" || record.type === "assistant")).toEqual([]);
      // What the retry's build reads (SessionLinkStore.nothingToResume).
      const file = getSdkSessionPath(planned, sdkSessionsDirForWorkspace(dirs.cwd, dirs.home));
      expect(transcriptHoldsConversation(file)).toBe("no");

      const r = openCli(api, { dirs, env, resume: planned });
      r.send("FIRST");
      const result = await r.frame("the result", isResult) as Extract<SDKResultMessage, { errors: string[] }> & { startup_failure_reason?: string };
      expect(result).toMatchObject({ subtype: "error_during_execution", num_turns: 0, errors: [`No conversation found with session ID: ${planned}`] });
      expect(result.startup_failure_reason).toBe("resume_target_not_found");
      // Tomo's reading of that result: a first attempt resets and retries on a
      // new conversation; on the retry it is an error result, so the retry of a
      // turn whose CLI died must not resume such a conversation.
      const failure = new SdkResultError("x", result.subtype, result.errors, result.num_turns);
      const facts = { interrupted: false, stopping: false, quotaRetry: false };
      expect(classifyAttemptError(failure, { ...facts, retry: false }).kind).toBe("session-error");
      expect(classifyAttemptError(failure, { ...facts, retry: true }).kind).toBe("error-result");

      // Nor can it start a new one under the dead id: the CLI exits before init.
      const same = openCli(api, { dirs, env, sessionId: planned });
      same.send("FIRST");
      await waitFor("the CLI to end", () => same.ended() !== undefined, same.trace);
      expect(String(same.ended()?.error)).toContain("exited with code 1");
      expect(same.frames).toEqual([]);

      // What it does instead (live-session-manager.ts createLiveSession): a new conversation, the message once.
      // The killed CLIs' requests are still held: answered first, so the next answer is the new CLI's.
      while (api.waiting > 0) await api.answer({ text: "late" });
      const fresh = openCli(api, { dirs, env, sessionId: randomUUID() });
      fresh.send("FIRST");
      const request = await api.request(api.requests.length + 1);
      await api.answer({ text: "done" });
      await fresh.frame("the result", isResult);
      expect(conversation(request)).toEqual(["FIRST"]);
      expect(fresh.results()[0]).toMatchObject({ subtype: "success" });
      return;
    }
  });

  it("a file with no user or assistant record: resumed when it holds an attachment, refused when it holds only the CLI's bookkeeping; Tomo's predicate agrees on each", async () => {
    const api = await fakeApi();
    const dirs = probeDirs();
    const env = probeEnv(dirs, api, { CLAUDE_CODE_EAGER_FLUSH: "1" });
    const s = openCli(api, { dirs, env, sessionId: randomUUID() });
    s.send("FIRST");
    await api.answer({ text: "done" });
    await s.frame("the result", isResult);
    const id = s.sessionId()!;
    await s.kill();
    const lines = readFileSync(s.sessionFile(), "utf8").split("\n").filter(Boolean);
    const kind = (line: string) => { const record = JSON.parse(line) as { type?: string; attachment?: { type?: string } }; return record.type === "attachment" ? `attachment/${record.attachment?.type}` : String(record.type); };
    const bookkeeping = (k: string) => !k.startsWith("attachment/") && k !== "user" && k !== "assistant";
    const variants: Array<[string, (k: string) => boolean]> = [
      ["the turn's bookkeeping records", bookkeeping],
      ["the turn's attachments", (k) => k.startsWith("attachment/")],
      ["one date attachment", (k) => k === "attachment/date"],
    ];
    const seen: Record<string, { resumed: boolean; predicate: string }> = {};
    for (const [label, keep] of variants) {
      const other = randomUUID();
      const file = join(dirname(s.sessionFile()), `${other}.jsonl`);
      const kept = lines.filter((line) => keep(kind(line)));
      expect(kept.length, label).toBeGreaterThan(0);
      writeFileSync(file, `${kept.map((line) => line.split(id).join(other)).join("\n")}\n`);
      // Read before the resume, which writes its own turn into the file.
      const predicate = transcriptHoldsConversation(file);
      const r = openCli(api, { dirs, env, resume: other });
      r.send("SECOND");
      const resumed = await Promise.race([r.frame("the result", isResult).then(() => false), api.request(api.requests.length + 1).then(() => true)]);
      seen[label] = { resumed, predicate };
      while (api.waiting > 0) await api.answer({ text: "done" });
      await r.kill();
    }
    expect(seen).toEqual({
      "the turn's bookkeeping records": { resumed: false, predicate: "no" },
      "the turn's attachments": { resumed: true, predicate: "yes" },
      "one date attachment": { resumed: true, predicate: "yes" },
    });
    // Each bookkeeping kind of a real turn is one the predicate knows: an unknown kind would count as a conversation.
    const unknown = [...new Set(lines.map(kind).filter(bookkeeping))].filter((k) => transcriptHoldsConversation(writeOne(dirs.cwd, `{"type":"${k}"}`)) !== "no");
    expect(unknown).toEqual([]);
  });

  it("a resume of a conversation the CLI never wrote ends at once: 'No conversation found', zero turns, a typed startup_failure_reason", async () => {
    const api = await fakeApi();
    const missing = randomUUID();
    const s = openCli(api, { resume: missing });
    s.send("hello");
    const result = await s.frame("the result", isResult) as Extract<SDKResultMessage, { errors: string[] }> & { startup_failure_reason?: string };
    expect(result).toMatchObject({ subtype: "error_during_execution", is_error: true, num_turns: 0, errors: [`No conversation found with session ID: ${missing}`] });
    expect(result.startup_failure_reason).toBe("resume_target_not_found");
    expect(api.requests).toHaveLength(0);
    // How Tomo reads it (sdk-result.ts): re-run fresh.
    expect(new SdkResultError("x", result.subtype, result.errors, result.num_turns).isResumeMissing).toBe(true);
  });
});

describe("the system prompt on a resume", { timeout: 60_000 }, () => {
  it("a plain prompt is recorded at the first request and the record is sent on every resume; `snapshot: false` sends the prompt given", async () => {
    const api = await fakeApi();
    const dirs = probeDirs();
    const first = openCli(api, { dirs, systemPrompt: "PROMPT-A" });
    first.send("one");
    const fresh = await api.answer({ text: "done" });
    await first.frame("the result", isResult);
    const id = first.sessionId();
    await waitForRecord(first, (record) => record.type === "attachment" && (record.attachment as { type?: string }).type === "prompt_snapshot");
    await first.kill();

    const snapshotted = openCli(api, { dirs, resume: id, systemPrompt: "PROMPT-B" });
    snapshotted.send("two");
    const resumed = await api.answer({ text: "done" });
    await snapshotted.frame("the result", isResult);
    await snapshotted.kill();

    const given = openCli(api, { dirs, resume: id, systemPrompt: { type: "custom", prompt: ["PROMPT-C"], snapshot: false } as never });
    given.send("three");
    const unsnapshotted = await api.answer({ text: "done" });
    await given.frame("the result", isResult);

    expect(fresh.system).toContain("PROMPT-A");
    expect(resumed.system).toContain("PROMPT-A");
    expect(resumed.system).not.toContain("PROMPT-B");
    expect(unsnapshotted.system).toContain("PROMPT-C");
    expect(unsnapshotted.system).not.toContain("PROMPT-A");
  });
});

/** Findings this file pins (docs/cli-contract.md, Findings): a fix flips one, and its test then says so. */
const PINNED = {
  // Read from the env Tomo builds for an owner's, a group's and a task's session (sdk-options.ts buildSdkEnv); true when every one sets it (finding 4: without it a SIGKILL right after init loses the turn's message).
  eagerFlushInTomoEnv: await (async () => {
    const { buildSdkEnv } = await import("../src/agent/sdk-options.js");
    const model = "claude-sonnet-4-6";
    return [
      buildSdkEnv({ disableAutoCompact: true, model, sessionKey: "dm:owner" }),
      buildSdkEnv({ disableAutoCompact: true, model, sessionKey: "telegram:-100271", groupSteered: true, cliTempDir: "/probe-temp" }),
      buildSdkEnv({ disableAutoCompact: true, model, sessionKey: "task:probe1", unattended: true }),
    ].every((env) => env.CLAUDE_CODE_EAGER_FLUSH === "1");
  })(),
};

/** A file of one line, in a new folder under `root`. */
function writeOne(root: string, line: string): string {
  const file = join(mkdtempSync(join(root, "one-")), "s.jsonl");
  writeFileSync(file, `${line}\n`);
  return file;
}

/** The CLI writes the session file on a timer: wait for the record, bounded, never for a clock. */
async function waitForRecord(s: ProbeSession, met: (record: Record<string, unknown>) => boolean): Promise<void> {
  await waitFor("the record in the session file", () => existsSync(s.sessionFile()) && s.records().some(met), () => `${s.sessionFile()}: ${s.records().map((record) => String(record.type)).join(" ")}`);
}
