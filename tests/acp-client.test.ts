/** Drive the real ACP parser on controlled pipes; no wall-clock sleeps or vendor CLI. */
import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AcpConnection } from "../src/agent/acp/client.js";

vi.mock("node:child_process", async (original) => ({
  ...await original<typeof import("node:child_process")>(),
  spawn: vi.fn(),
}));

function pipes() {
  // A transport failure intentionally does not emit exit: an agent can
  // hang around after its stdin or stdout has closed.
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill: vi.fn(),
  });
  vi.mocked(spawn).mockReturnValueOnce(child as unknown as ChildProcess);
  const conn = AcpConnection.start({ command: "fake", args: [], cwd: ".", env: {} }, {
    onUpdate: () => {},
    onPermission: async () => ({ outcome: "cancelled" }),
  }, 1000);
  const send = (message: object) => child.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
  const update = (data: object, sessionId = "s") => send({ method: "session/update", params: { sessionId, update: data } });
  return { child, conn, send, update };
}

beforeEach(() => { vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }); });
afterEach(() => { vi.useRealTimers(); });

/** Asked to end first (it can take down commands in groups of their own), killed when it does not. */
function expectRetired(child: { kill: unknown }) {
  expect(child.kill).toHaveBeenCalledWith("SIGTERM");
  expect(child.kill).not.toHaveBeenCalledWith("SIGKILL");
  vi.advanceTimersByTime(2000);
  expect(child.kill).toHaveBeenCalledWith("SIGKILL");
}

describe("ACP transport", () => {
  it.each(["kill first", "pipe first"])("is asked to end once, with the whole grace period (%s)", async (order) => {
    const { child, conn } = pipes();
    if (order === "pipe first") child.stdout.emit("close");
    const ended = conn.kill(3000);
    if (order === "kill first") child.stdout.emit("close");
    expect(child.kill.mock.calls).toEqual([["SIGTERM"]]);
    if (order === "kill first") {
      vi.advanceTimersByTime(2900);
      expect(child.kill.mock.calls).toEqual([["SIGTERM"]]);
    }
    child.emit("exit", 0, null);
    await ended;
  });

  it("renews only this session's prompt on text and advancing tool activity, then clears the timer", async () => {
    const { conn, send, update } = pipes();
    const reply = conn.prompt("s", "go");
    for (const data of [
      { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "reading" } },
      { sessionUpdate: "tool_call", toolCallId: "r", status: "in_progress" },
      { sessionUpdate: "tool_call_update", toolCallId: "r", status: "completed" },
    ]) {
      vi.advanceTimersByTime(900);
      update(data);
    }
    vi.advanceTimersByTime(900);
    send({ id: 1, result: { stopReason: "end_turn" } });
    await expect(reply).resolves.toMatchObject({ stopReason: "end_turn" });
    expect(vi.getTimerCount()).toBe(0);
    expect(conn.alive).toBe(true);
  });

  it.each(["in_progress", undefined])("keeps one in-progress tool alive on new output alone (status %s)", async (status) => {
    const { child, conn, send, update } = pipes();
    const reply = conn.prompt("s", "build");
    update({ sessionUpdate: "tool_call", toolCallId: "build", status: "in_progress" });
    for (const text of ["pass 1", "pass 2", "pass 3"]) {
      vi.advanceTimersByTime(800);
      update({ sessionUpdate: "tool_call_update", toolCallId: "build", status,
        content: [{ type: "content", content: { type: "text", text } }] });
    }
    vi.advanceTimersByTime(800);
    send({ id: 1, result: { stopReason: "end_turn" } });
    await expect(reply).resolves.toMatchObject({ stopReason: "end_turn" });
    expect(child.kill).not.toHaveBeenCalled();
  });

  it.each(["silent", "unchanged"])("times out an in-progress tool with %s output", async (mode) => {
    const { conn, update } = pipes();
    const reply = conn.prompt("s", "build");
    const tool = { toolCallId: "build", status: "in_progress" };
    update({ sessionUpdate: "tool_call", ...tool });
    const content = [{ type: "content", content: { type: "text", text: "building" } }];
    vi.advanceTimersByTime(800);
    update({ sessionUpdate: "tool_call_update", ...tool, content });
    vi.advanceTimersByTime(800);
    expect(conn.alive).toBe(true);
    if (mode === "unchanged") update({ sessionUpdate: "tool_call_update", ...tool, content });
    vi.advanceTimersByTime(200);
    await expect(reply).rejects.toThrow("session/prompt timed out");
    expect(conn.alive).toBe(false);
  });

  it("ignores heartbeats, repeated tool status, empty chunks and other sessions", async () => {
    const { conn, update, child } = pipes();
    const reply = conn.prompt("s", "go");
    update({ sessionUpdate: "tool_call", toolCallId: "r", status: "in_progress" });
    vi.advanceTimersByTime(900);
    child.stderr.write("still here");
    update({ sessionUpdate: "usage_update", used: 1, size: 100 });
    update({ sessionUpdate: "tool_call_update", toolCallId: "r", status: "in_progress" });
    update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "" } });
    update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "busy" } }, "other");
    vi.advanceTimersByTime(100);
    expect(conn.alive).toBe(false);
    await expect(reply).rejects.toThrow("session/prompt timed out");
    expectRetired(child);
  });

  it.each(["error", "eof", "not writable"])("fails all RPCs before exit on a broken pipe: %s", async (how) => {
    const { child, conn } = pipes();
    if (how === "not writable") child.stdin.end();
    const pending = [conn.initialize("test"), conn.prompt("s", "test")];
    if (how === "error") child.stdin.emit("error", new Error("broken pipe"));
    if (how === "eof") child.stdout.emit("end");
    expect(conn.alive).toBe(false);
    for (const p of pending) await expect(p).rejects.toThrow(/stdin|stdout/);
    expectRetired(child);
    expect(vi.getTimerCount()).toBe(0);
  });
});
