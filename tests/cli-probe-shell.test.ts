import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { config } from "../src/config.js";
import { ENV_ALLOWLIST_PREFIX, SANDBOX_EXEC_PATH, SANDBOX_SHELL_PATH } from "../src/agent/bash-sandbox.js";
import { closeProbes, fakeApi, type ApiRequest } from "./helpers/cli-probe.js";
import { openTomoSession } from "./helpers/cli-probe-tomo.js";
import { sandboxRunsHere } from "./helpers/sandbox-exec.js";

// The shell the REAL CLI gives a tool call in a session built by Tomo's
// options: docs/cli-contract.md, "The shell". Platform-gated: a group's shell
// runs under sandbox-exec on macOS (this file asks `sandboxRunsHere`, so the
// macOS sandbox lane runs it) and is refused elsewhere; both are asserted.

afterEach(closeProbes);
beforeEach(() => { config.web = { ...config.web, enabled: false }; });

const sandboxed = sandboxRunsHere(SANDBOX_EXEC_PATH, SANDBOX_SHELL_PATH);

/** One Bash call in `key`'s session: the text of its result, and whether it was an error. */
async function bash(key: string, command: string): Promise<{ output: string; isError: boolean; env: Record<string, string> }> {
  const api = await fakeApi();
  const s = openTomoSession(api, key);
  s.send("[telegram] go");
  await api.answer({ calls: [{ name: "Bash", input: { command, description: "probe" } }] });
  const next: ApiRequest = await api.answer({ text: "done" });
  await s.frame("the result", (frame) => frame.type === "result");
  const content = next.body.messages.at(-1)!.content as Array<{ type: string; content?: unknown; is_error?: boolean }>;
  const result = content.find((block) => block.type === "tool_result")!;
  const output = typeof result.content === "string" ? result.content : (result.content as Array<{ text?: string }>).map((block) => block.text ?? "").join("\n");
  return { output: output.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "").trim(), isError: result.is_error === true, env: s.options.env as Record<string, string> };
}

const line = (output: string, name: string) => new RegExp(`^${name}=(.*)$`, "m").exec(output)?.[1];

describe("the shell of a tool call", { timeout: 60_000 }, () => {
  it("the owner's: the CLI's rm stand-in first on PATH, in the one place Tomo strips it from a group's sandbox; Tomo's session key passed down", async () => {
    const { output, isError } = await bash("dm:owner", `printf 'RAW=%s\\n' "$PATH"; printf 'CONFIG=%s\\n' "$CLAUDE_CONFIG_DIR"; printf 'STRIPPED=%s\\n' "$(${ENV_ALLOWLIST_PREFIX} /usr/bin/printenv PATH)"; printf 'KEY=%s\\n' "$TOMO_SESSION_KEY"; printf 'RM=%s\\n' "$(command -v rm)"`);
    expect(isError, output).toBe(false);
    const raw = line(output, "RAW")!.split(":");
    const configDir = line(output, "CONFIG")!;
    expect(raw[0], "the first PATH entry").toMatch(new RegExp(`^${configDir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/rm-guard/[^/]+$`));
    expect(line(output, "RM")).toBe(`${raw[0]}/rm`);
    // What Tomo's sandbox wrapper passes on: the same PATH without that one entry.
    expect(line(output, "STRIPPED")).toBe(raw.slice(1).join(":"));
    expect(line(output, "KEY")).toBe("dm:owner");
  });

  if (sandboxed) {
    // A bare `mktemp` asks macOS for the user's temp directory plus a suffix
    // (group-temp.ts): under the test runner's own TMPDIR that is not the
    // group's, so the file is named in $TMPDIR here.
    it("a group's (macOS, sandbox-exec): it can write a temp file and one in the workspace, and remove both", async () => {
      const { output, isError } = await bash("telegram:-100271", `t="$TMPDIR/probe.$$" && echo hi > "$t" && echo hi > "${config.workspaceDir}/w.txt" && rm "${config.workspaceDir}/w.txt" && rm "$t" && echo SHELL-OK`);
      expect(isError, output).toBe(false);
      expect(output).toContain("SHELL-OK");
    });
  } else {
    it("a group's (no sandbox-exec here): refused, never run unsandboxed", async () => {
      const { output, isError } = await bash("telegram:-100271", "echo SHELL-RAN");
      expect(isError, output).toBe(true);
      expect(output).not.toContain("SHELL-RAN");
    });
  }
});
