import { describe, it, expect } from "vitest";
import { ToolCallLog } from "../src/agent/tool-call-log.js";
import type { ReplyContext } from "../src/agent/turn-request.js";

const issuer: ReplyContext = { turnId: "turn-1", channel: "telegram" };

describe("ToolCallLog", () => {
  it("answers a call once, with what its block said", () => {
    const calls = new ToolCallLog();
    calls.started({ id: "b1", name: "Bash", input: { command: "ls" } }, issuer);
    const answered = calls.answered("b1");
    expect(answered).toEqual({ name: "Bash", startedAt: expect.any(Number), issuer, shell: { command: "ls", startedAt: answered?.startedAt } });
    expect(calls.answered("b1")).toBeUndefined();
    expect(calls.answered("never")).toBeUndefined();
    expect(calls.command("b1")).toBe("ls");
  });

  it.each([
    ["another tool's command field", { id: "r1", name: "Read", input: { command: "ls" } }],
    ["a Bash call whose command is not text", { id: "b2", name: "Bash", input: { command: 7 } }],
  ])("keeps no command for %s", (_what, call) => {
    const calls = new ToolCallLog();
    calls.started(call);
    expect(calls.command(call.id)).toBeUndefined();
    expect(calls.answered(call.id)).toEqual({ name: call.name, startedAt: expect.any(Number) });
  });

  it("does not track a block with no id", () => {
    const calls = new ToolCallLog();
    calls.started({ name: "Bash", input: { command: "ls" } }, issuer);
    expect(calls.answered("undefined")).toBeUndefined();
  });

  it("names a subagent by its Agent or Task call's type while that call is open", () => {
    const calls = new ToolCallLog();
    calls.started({ id: "a1", name: "Agent", input: { subagent_type: "Explore" } });
    calls.started({ id: "a2", name: "Task", input: { subagent_type: "Plan" } });
    calls.started({ id: "a3", name: "Agent", input: {} });
    calls.started({ id: "r1", name: "Read", input: { subagent_type: "Explore" } });
    expect(["a1", "a2", "a3", "r1", "never"].map((id) => calls.agentOf(id))).toEqual(["Explore", "Plan", "subagent", "subagent", "subagent"]);
    calls.answered("a1");
    expect(calls.agentOf("a1")).toBe("subagent");
  });

  it("the same id shown again keeps the issuer and the type only its first block gave", () => {
    const calls = new ToolCallLog();
    calls.started({ id: "a1", name: "Agent", input: { subagent_type: "Explore" } }, issuer);
    calls.started({ id: "a1", name: "Agent" });
    expect(calls.agentOf("a1")).toBe("Explore");
    expect(calls.answered("a1")).toEqual({ name: "Agent", startedAt: expect.any(Number), issuer });
  });

  it("an id used for a Bash call, then for another tool, answers the second without the first's command", () => {
    const calls = new ToolCallLog();
    calls.started({ id: "x1", name: "Bash", input: { command: "ls" } });
    calls.answered("x1");
    calls.started({ id: "x1", name: "Read", input: { file_path: "/tmp/x" } });
    expect(calls.answered("x1")).toEqual({ name: "Read", startedAt: expect.any(Number) });
    expect(calls.command("x1")).toBe("ls");
  });

  it("a command dropped from the kept ones leaves its call answered without it", () => {
    const calls = new ToolCallLog();
    calls.started({ id: "old", name: "Bash", input: { command: "echo old" } });
    for (let i = 0; i < 256; i++) calls.started({ id: `b${i}`, name: "Bash", input: { command: "echo" } });
    expect(calls.command("old")).toBeUndefined();
    expect(calls.answered("old")).toEqual({ name: "Bash", startedAt: expect.any(Number) });
    expect(calls.command("b0")).toBe("echo");
  });
});
