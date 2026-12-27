import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

vi.mock("../src/config.js", async () => (await import("./helpers/agent-mocks.js")).configModuleMock());
vi.mock("../src/workspace/index.js", async () => (await import("./helpers/agent-mocks.js")).workspaceModuleMock());
vi.mock("@anthropic-ai/claude-agent-sdk", async () => (await import("./helpers/agent-mocks.js")).sdkModuleMock());
vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());

import { Agent, MockChannel, drainQueue, installAgentTestHooks, makeMsg, mockSdk, resetConfig } from "./helpers/agent-harness.js";
import { SessionLinkStore, transcriptHoldsConversation } from "../src/agent/session-link-store.js";
import type { RuntimeSession } from "../src/runtime/session.js";

installAgentTestHooks();

// A link stored only at the first turn's result is lost when the daemon dies
// during that turn.
describe("a new conversation's SDK session link", () => {
  it("is in the registry once the first turn's init arrives, while that turn is still running", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tomo-link-at-init-"));
    resetConfig({ identities: [{ name: "shuai", channels: { telegram: "12345" }, replyPolicy: "last-active" }], sdkSessionsDir: dir });
    const agent = new Agent();
    const tg = new MockChannel("telegram");
    agent.addChannel(tg);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    mockSdk.responseFn = async () => { await gate; return "done"; };
    try {
      await tg.simulateMessage(makeMsg({ chatId: "12345", senderId: "12345", text: "hello" }));
      await vi.waitFor(() => expect(mockSdk.promptsBySession).toHaveLength(1));
      // The id is chosen by the harness and given to the SDK.
      const id = mockSdk.optionsBySession[0].options.sessionId as string;
      expect(id).toMatch(/^[0-9a-f-]{36}$/);
      expect(mockSdk.optionsBySession[0].options.resume).toBeUndefined();
      expect(agent.toolPorts.sessions.getSdkSessionId("dm:shuai")).toBeUndefined();
      // The CLI writes the transcript, then says init.
      writeFileSync(join(dir, `${id}.jsonl`), "{}\n");
      mockSdk.queryControllers[0].pushEvent({ type: "system", subtype: "init", mcp_servers: [] });
      await vi.waitFor(() => expect(agent.toolPorts.sessions.getSdkSessionId("dm:shuai")).toBe(id));
    } finally {
      release();
      await drainQueue(agent);
      await agent.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// What the R1 retry of a new conversation reads to decide there is nothing to
// resume (docs/turn-dispatch-invariants.md, F18): "no" only on evidence.
describe("whether a CLI transcript holds a conversation", () => {
  const line = (record: object) => `${JSON.stringify(record)}\n`;
  it.each([
    ["only the bookkeeping a CLI killed before its first flush leaves", line({ type: "api-request-route" }), "no"],
    ["an empty file", "", "no"],
    ["a user record", line({ type: "api-request-route" }) + line({ type: "user", uuid: "u1" }), "yes"],
    ["an assistant record", line({ type: "assistant", uuid: "a1" }), "yes"],
    ["a conversation record, then a torn line", line({ type: "user", uuid: "u1" }) + "{\"type\":\"assi", "yes"],
    ["a line that does not parse and none that holds a conversation", line({ type: "api-request-route" }) + "{\"type\":\"us", "unknown"],
    ["every bookkeeping kind the CLI refuses to resume, and nothing else", ["api-request-route", "api-request", "api-request-shape", "api-request-blob", "queue-operation", "atis-latch", "last-prompt"].map((type) => line({ type })).join(""), "no"],
    ["an attachment alone, which the CLI resumes", line({ type: "api-request-route" }) + line({ type: "attachment", attachment: { type: "date" } }), "yes"],
    ["a kind Tomo does not know", line({ type: "api-request-route" }) + line({ type: "some-new-kind" }), "yes"],
    ["a record with no type", line({ type: "api-request-route" }) + line({ uuid: "u1" }), "yes"],
  ])("%s", (_label, text, expected) => {
    const dir = mkdtempSync(join(tmpdir(), "tomo-holds-"));
    try {
      writeFileSync(join(dir, "s.jsonl"), text);
      expect(transcriptHoldsConversation(join(dir, "s.jsonl"))).toBe(expected);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a missing file holds none; one that cannot be read is unknown, never none", () => {
    const dir = mkdtempSync(join(tmpdir(), "tomo-holds-"));
    try {
      expect(transcriptHoldsConversation(join(dir, "missing.jsonl"))).toBe("no");
      mkdirSync(join(dir, "dir.jsonl"));
      expect(transcriptHoldsConversation(join(dir, "dir.jsonl"))).toBe("unknown");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// The R1 retry's note (`SessionLinkStore.noteRetryOfNew`) is for the build of
// that one retry: a later build of the same link resumes it, as any session
// with a result does, since the CLI finds its own file by id wherever it is.
describe("the note that a retry is of a new conversation's first turn", () => {
  it("is answered once, by the build it was made for", () => {
    const dir = mkdtempSync(join(tmpdir(), "tomo-retry-note-"));
    resetConfig({ sdkSessionsDir: dir });
    const file = join(dir, "planned.jsonl");
    const store = new SessionLinkStore(
      { getSdkSessionId: () => "planned", setSdkSessionId: () => {} },
      { setOpencodeLink: () => {}, runtimeOf: () => "claude", isCurrent: () => true },
    );
    const firstTurn = { lastResult: null } as unknown as RuntimeSession;
    store.plan(firstTurn, "planned");
    try {
      // The CLI died before writing anything: the retry's build starts a new conversation.
      store.noteRetryOfNew("dm:shuai", firstTurn);
      expect(store.nothingToResume("dm:shuai", "planned")).toBe(true);
      expect(store.nothingToResume("dm:shuai", "planned")).toBe(false);
      // A file that could not be told: the retry resumes it. Gone from where Tomo looks later, it is still resumed.
      store.noteRetryOfNew("dm:shuai", firstTurn);
      writeFileSync(file, `${JSON.stringify({ type: "api-request-route" })}\n{"type":"us`);
      expect(store.nothingToResume("dm:shuai", "planned")).toBe(false);
      rmSync(file);
      expect(store.nothingToResume("dm:shuai", "planned")).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
