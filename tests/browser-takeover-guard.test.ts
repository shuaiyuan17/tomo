import { afterEach, describe, expect, it } from "vitest";
import { browserTakeoverGate } from "../src/agent/browser-takeover-guard.js";
import { sessionHookArgs } from "../src/agent/sdk-options.js";
import { sessionToolGates } from "../src/agent/tool-gates.js";
import { setTakeoverHold } from "../src/browser-takeover/hold.js";
import type { ToolCall } from "../src/runtime/tool-gate.js";

const bash = (command: string): ToolCall => ({ name: "Bash", input: { command }, kind: "shell", command } as ToolCall);
afterEach(() => setTakeoverHold(undefined));

describe("the browser takeover guard", () => {
  const gate = browserTakeoverGate("dm:owner", () => "held");

  it("refuses any shell command that runs ego-browser, however it is reached", async () => {
    for (const command of ["ego-browser nodejs <<'EOF'\nawait useTaskSpace('shop')\nEOF", "~/.local/bin/ego-browser nodejs", "cat s.js | ego-browser nodejs", "cd /tmp && (ego-browser skill)"]) {
      expect(await gate(bash(command)), command).toMatchObject({ allow: false, reason: "held" });
    }
  });

  it("lets other commands and other tools through, and everything once nothing is held", async () => {
    for (const command of ["agent-browser open https://example.com", "ls", "echo my-ego-browser-notes"]) expect(await gate(bash(command)), command).toEqual({ allow: true });
    expect(await gate({ name: "Read", input: {}, kind: "read", path: "/x" } as ToolCall)).toEqual({ allow: true });
    expect(await browserTakeoverGate("dm:owner", () => null)(bash("ego-browser nodejs"))).toEqual({ allow: true });
  });

  it("is on every session, the owner's, a group's and a task's, and follows the live takeover", async () => {
    for (const [sessionKey, isGroup] of [["dm:owner", false], ["telegram:-100123", true], ["task:s4", false]] as const) {
      const guard = sessionToolGates(sessionHookArgs({ sessionKey } as never, { isGroup, pluginDirs: () => [] })).find((g) => g.name === "browser-takeover");
      expect(guard, sessionKey).toBeDefined();
      expect(await guard!.gate(bash("ego-browser nodejs"))).toEqual({ allow: true });
      setTakeoverHold("shop");
      expect(await guard!.gate(bash("ego-browser nodejs"))).toMatchObject({ allow: false, reason: expect.stringContaining("operating the browser right now") });
      setTakeoverHold(undefined);
    }
  });
});
