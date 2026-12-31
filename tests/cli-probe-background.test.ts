import { spawn } from "node:child_process";
import { createSdkMcpServer, tool, type Options, type SpawnOptions } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import { afterEach, describe, expect, it } from "vitest";
import { AutoBackground } from "../src/agent/auto-background.js";
import { LiveSession } from "../src/agent/live-session.js";
import { sdkOptions } from "../src/agent/sdk-options.js";
import { config } from "../src/config.js";
import { closeProbes, fakeApi, probeDirs, probeEnv, tomoEnvDelta, toolResults, trackChild, waitFor, type FakeMessagesApi } from "./helpers/cli-probe.js";

// What src/agent/auto-background.ts takes from the REAL CLI, through a real
// LiveSession with the options Tomo builds: a foreground command moved for a
// waiting message, what the model reads then, and how the command's end is
// told. The model is a stand-in, so what a model makes of it is not held here.

const KEY = "dm:alex";
const open: LiveSession[] = [];
afterEach(async () => { for (const session of open.splice(0)) session.close(); await closeProbes(); });

function start(api: FakeMessagesApi, tools: Parameters<typeof createSdkMcpServer>[0]["tools"] = [], answered = true) {
  const live: { session?: LiveSession } = {};
  const asked: Array<{ id: string; moved: boolean }> = [];
  const auto = new AutoBackground({
    session: () => live.session,
    move: async (_key, id) => {
      const moved = await live.session!.backgroundTask(id);
      asked.push({ id, moved });
      return answered ? moved : new Promise<boolean>(() => {});
    },
  });
  const built = sdkOptions(createSdkMcpServer({ name: "tomo-internal", version: "0.0.1", tools }), undefined, "claude-sonnet-4-6", {
    sessionKey: KEY, movedToBackground: (calls) => auto.takeNote(KEY, calls),
  }) as Options;
  const dirs = probeDirs(config.workspaceDir);
  const session = live.session = new LiveSession({
    ...built,
    // The stand-in would have to answer the CLI's own request for one.
    promptSuggestions: false,
    env: probeEnv(dirs, api, tomoEnvDelta(built.env)),
    spawnClaudeCodeProcess: ({ command, args, cwd, env, signal }: SpawnOptions) => {
      const child = trackChild(spawn(command, args, { cwd, env, signal, stdio: ["pipe", "pipe", "pipe"] }));
      child.stderr.on("data", () => {});
      return child;
    },
  } as unknown as ConstructorParameters<typeof LiveSession>[0], KEY, () => ({ resolve: () => {}, reject: () => {} }));
  open.push(session);
  /** As InboundTurns sends an owner's message into a running turn. */
  const steer = (text: string) => {
    let unread = true;
    const at = Date.now();
    const read = { after: undefined as number | undefined };
    auto.messageWaits(KEY, () => unread);
    void session.steer({ text, onModelHolds: (holds) => { if (holds && unread) { unread = false; read.after = Date.now() - at; } } }).catch(() => {});
    return read;
  };
  return { session, auto, asked, steer, send: (text: string) => { void session.send({ text }).catch(() => {}); } };
}

const lastMessage = (request: { body: { messages: unknown[] } }) => JSON.stringify(request.body.messages.at(-1));

describe("a foreground call moved for a waiting message, on the real CLI", { timeout: 60_000 }, () => {
  it("the command's call returns at once, the note and the message are in the next request, and its failure is told as one later", async () => {
    const api = await fakeApi();
    const t = start(api);
    t.send("go");
    await api.answer({ calls: [{ name: "Bash", input: { command: "sleep 7; exit 3", description: "the slow step" } }] });
    await waitFor("the call", () => t.session.getToolCommand("toolu_probe_1_0") !== undefined, () => api.describe());
    const read = t.steer("STEERED");
    const next = await api.request(2);
    expect(t.asked).toEqual([{ id: "toolu_probe_1_0", moved: true }]);
    // The CLI's own words blame the user, and say it goes on.
    const [result] = toolResults(next);
    expect(result).toMatchObject({ id: "toolu_probe_1_0", isError: false });
    expect(result!.text).toContain("Command was manually backgrounded by user with ID");
    const said = lastMessage(next);
    expect(said).toContain("moved-to-background");
    expect(said).toContain("- command: sleep 7; exit 3");
    expect(said.indexOf("moved-to-background")).toBeLessThan(said.indexOf("STEERED"));
    expect(read.after).toBeGreaterThan(2_400);
    await waitFor("the running task", () => t.session.activeBackgroundTaskCount() === 1, () => api.describe());

    await api.answer({ text: "still on it" });
    const report = await api.request(3);
    expect(lastMessage(report)).toContain("failed with exit code 3");
    expect(lastMessage(report)).not.toContain("moved-to-background");
    await api.answer({ text: "noted" });
  });

  it("an answer to the move that never comes holds neither the call's end nor the message", async () => {
    const api = await fakeApi();
    const t = start(api, [], false);
    t.send("go");
    await api.answer({ calls: [{ name: "Bash", input: { command: "sleep 6", description: "the slow step" } }] });
    await waitFor("the call", () => t.session.getToolCommand("toolu_probe_1_0") !== undefined, () => api.describe());
    t.steer("STEERED");
    const next = await api.request(2);
    expect(t.asked).toEqual([{ id: "toolu_probe_1_0", moved: true }]);
    expect(lastMessage(next)).toContain("STEERED");
    expect(lastMessage(next)).not.toContain("moved-to-background");
    await api.answer({ text: "still on it" });
    await api.request(3);
    await api.answer({ text: "noted" });
  });

  it("a call that has ended, or an MCP call, is not moved: no note, and the message waits for the call", async () => {
    const api = await fakeApi();
    let finish!: () => void;
    const held = new Promise<void>((resolve) => { finish = resolve; });
    const step = tool("step", "A step.", { tag: z.string() }, async () => { await held; return { content: [{ type: "text" as const, text: "step done" }] }; });
    const t = start(api, [step]);
    t.send("go");
    await api.answer({ calls: [{ name: "Bash", input: { command: "true", description: "quick" } }] });
    await api.request(2);
    expect(await t.session.backgroundTask("toolu_probe_1_0")).toBe(false);
    await api.answer({ calls: [{ name: "mcp__tomo-internal__step", input: { tag: "a" } }] });
    await waitFor("the MCP call", () => api.requests.length === 2 && t.session.isBusy(), () => api.describe());
    t.steer("STEERED");
    await new Promise((resolve) => setTimeout(resolve, 4_000));
    expect(t.asked.filter((a) => a.moved)).toEqual([]);
    expect(api.requests).toHaveLength(2);
    finish();
    const next = await api.request(3);
    expect(lastMessage(next)).toContain("STEERED");
    expect(lastMessage(next)).not.toContain("moved-to-background");
    await api.answer({ text: "done" });
  });
});
