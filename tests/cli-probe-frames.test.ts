import { afterEach, describe, expect, it } from "vitest";
import { createSdkMcpServer, tool, type SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import { sdkSignalOf } from "../src/agent/sdk-signals.js";
import { closeProbes, fakeApi, openCli, waitFor, type ApiRequest } from "./helpers/cli-probe.js";
import { CLI_CONTRACT } from "./helpers/cli-contract.js";

// Frame shapes and order Tomo's LiveSession, task tracker and web views read
// from the REAL CLI's stream: docs/cli-contract.md, "Stream frames".

afterEach(closeProbes);

type Frame = SDKMessage & Record<string, unknown>;
const BYPASS = { permissionMode: "bypassPermissions" as const, allowDangerouslySkipPermissions: true };
const isSubagentRequest = (request: ApiRequest, prompt: string) => JSON.stringify(request.body.messages).includes(prompt);
const results = (frames: SDKMessage[]) => frames.filter((frame) => frame.type === "result") as Frame[];

describe("stream frames of the real CLI", { timeout: 60_000 }, () => {
  it("a subagent: its frames carry the Agent call's id as parent_tool_use_id, the main thread's carry null, and task frames name the call", async () => {
    const api = await fakeApi();
    const s = openCli(api, BYPASS);
    s.send("go");
    await api.answer({ calls: [{ name: "Agent", input: { description: "probe", prompt: "SUBPROMPT", subagent_type: "general-purpose", run_in_background: false } }] });
    expect(isSubagentRequest(await api.request(2), "SUBPROMPT")).toBe(true);
    await api.answer({ calls: [{ name: "Read", input: { file_path: "/nonexistent" } }] });
    await api.answer({ text: "sub done" });
    await api.answer({ text: "main done" });
    await s.frame("the result", (frame) => frame.type === "result");

    const call = "toolu_probe_1_0";
    const frames = s.frames as Frame[];
    const conversation = frames.filter((frame) => frame.type === "assistant" || frame.type === "user");
    const subagent = conversation.filter((frame) => frame.parent_tool_use_id === call);
    // Its prompt, its call and the call's result; its closing answer comes only inside the Agent call's result.
    expect(subagent.map((frame) => frame.type)).toEqual(["user", "assistant", "user"]);
    for (const frame of subagent) expect(frame.agent_id).toEqual(expect.any(String));
    expect(conversation.filter((frame) => frame.parent_tool_use_id !== call).every((frame) => frame.parent_tool_use_id === null)).toBe(true);
    const started = frames.find((frame) => frame.type === "system" && frame.subtype === "task_started");
    expect(started).toMatchObject({ tool_use_id: call, task_type: "local_agent", subagent_type: "general-purpose", is_backgrounded: false, task_id: subagent[0]!.agent_id });
    expect(frames.find((frame) => frame.type === "system" && frame.subtype === "task_notification")).toMatchObject({ tool_use_id: call, status: "completed", task_id: started!.task_id });
    // The Agent call's own result, on the main thread, names the agent (cross-session-guard.ts, subagent-audiences.ts).
    const answered = conversation.find((frame) => frame.type === "user" && frame.parent_tool_use_id === null && JSON.stringify(frame.message).includes(call));
    expect(answered).toMatchObject({ tool_use_result: { status: "completed", agentId: started!.task_id } });
  });

  it("a background subagent: launched at once, and its report starts a turn the CLI runs by itself, whose init names no message and whose result says it came of the task", async () => {
    const api = await fakeApi();
    const s = openCli(api, BYPASS);
    s.send("go");
    await api.answer({ calls: [{ name: "Agent", input: { description: "probe", prompt: "BGPROMPT", subagent_type: "general-purpose", run_in_background: true } }] });
    // The main thread and the subagent ask side by side, in either order.
    const second = await api.request(2);
    const third = await api.request(3);
    api.reply({ text: isSubagentRequest(second, "BGPROMPT") ? "bg done" : "main ack" }, { text: isSubagentRequest(third, "BGPROMPT") ? "bg done" : "main ack" });
    await s.frame("the first result", (frame) => frame.type === "result");
    const report = await api.request(4);
    expect(report.text).toContain("bg done");
    await api.answer({ text: "noted" });
    await waitFor("the report's turn's result", () => results(s.frames).length === 2, s.trace);

    const frames = s.frames as Frame[];
    const started = frames.find((frame) => frame.type === "system" && frame.subtype === "task_started")!;
    expect(started).toMatchObject({ task_type: "local_agent", is_backgrounded: true, tool_use_id: "toolu_probe_1_0" });
    const inits = frames.filter((frame) => frame.type === "system" && frame.subtype === "init");
    expect(inits).toHaveLength(2);
    expect(inits[0]!.user_message_uuids).toEqual([expect.any(String)]);
    expect(inits[1]!.user_message_uuids).toBeUndefined();
    const [, own] = results(frames);
    expect(own).toMatchObject({ subtype: "success", origin: { kind: "task-notification", runId: started.run_id } });
    expect(own!.user_message_uuids).toBeUndefined();
  });

  it("/compact: a compacting status, a compact_boundary with its metadata, then the status cleared", async () => {
    const api = await fakeApi();
    const s = openCli(api, {});
    s.send("one");
    await api.answer({ text: "one done" });
    await s.frame("the first result", (frame) => frame.type === "result");
    s.send("/compact keep it short");
    const summary = await api.request(2);
    expect(summary.text).toContain("keep it short");
    await api.answer({ text: "<summary>A short summary.</summary>" });
    await waitFor("the compaction's result", () => results(s.frames).length === 2, s.trace);

    const frames = s.frames as Frame[];
    const statuses = frames.filter((frame) => frame.type === "system" && frame.subtype === "status").map((frame) => sdkSignalOf(frame));
    expect(statuses).toEqual([{ kind: "compacting", active: true }, { kind: "compacting", active: false }]);
    const boundary = frames.find((frame) => frame.type === "system" && frame.subtype === "compact_boundary");
    expect(boundary).toMatchObject({ compact_metadata: { trigger: "manual", pre_tokens: expect.any(Number) } });
    await waitFor("the summary in the session file", () => s.records().some((record) => record.isCompactSummary === true), s.trace);
  });

  /** The text blocks of the user frames the CLI sent. */
  const userTexts = (frames: SDKMessage[]) => (frames as Frame[]).filter((frame) => frame.type === "user").flatMap((frame) => {
    const content = (frame.message as { content: unknown }).content;
    return Array.isArray(content) ? (content as Array<{ text?: string; content?: unknown }>).map((block) => block.text ?? (typeof block.content === "string" ? block.content : "")) : [String(content)];
  });

  it("an interrupt while a tool call runs: '[Request interrupted by user for tool use]', then an error_during_execution result", async () => {
    const api = await fakeApi();
    let started!: () => void;
    const begun = new Promise<void>((resolve) => { started = resolve; });
    const step = tool("step", "A step.", { tag: z.string() }, async () => { started(); await new Promise(() => {}); return { content: [] }; });
    const s = openCli(api, { mcpServers: { t: createSdkMcpServer({ name: "t", version: "1", tools: [step] }) }, allowedTools: ["mcp__t__step"] });
    s.send("go");
    await api.answer({ calls: [{ name: "mcp__t__step", input: { tag: "a" } }] });
    await begun;
    await s.q.interrupt();
    expect(await s.frame("the result", (frame) => frame.type === "result")).toMatchObject({ subtype: "error_during_execution", is_error: true });
    // src/web/sdk-transcript.ts reads either wording as a stopped turn.
    expect(userTexts(s.frames)).toContain(CLI_CONTRACT.prose.interruptedForToolUse);
  });

  it("an interrupt while the model is asked: '[Request interrupted by user]', then an error_during_execution result", async () => {
    const api = await fakeApi();
    const s = openCli(api, {});
    s.send("go");
    await api.request(1);
    await s.q.interrupt();
    expect(await s.frame("the result", (frame) => frame.type === "result")).toMatchObject({ subtype: "error_during_execution", is_error: true });
    expect(userTexts(s.frames)).toContain(CLI_CONTRACT.prose.interruptedByUser);
  });
});
