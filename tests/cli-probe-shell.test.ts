import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { config } from "../src/config.js";
import { ENV_ALLOWLIST_PREFIX, SANDBOX_EXEC_PATH, SANDBOX_SHELL_PATH } from "../src/agent/bash-sandbox.js";
import { closeProbes, fakeApi, type ApiRequest } from "./helpers/cli-probe.js";
import { openTomoSession } from "./helpers/cli-probe-tomo.js";
import { sandboxPresence, sandboxRunsHere } from "./helpers/sandbox-exec.js";

// Where sandbox-exec is missing (Linux) Tomo withholds a group's shell: that
// path is run on every host by pretending it is missing here.
vi.mock("node:fs", async (importOriginal) => (await import("./helpers/sandbox-exec.js")).fsWithSandboxPresence(await importOriginal()));

// The shell the REAL CLI gives a tool call in a session built by Tomo's
// options: docs/cli-contract.md, "The shell". Platform-gated: a group's shell
// runs under sandbox-exec on macOS (this file asks `sandboxRunsHere`, so the
// macOS sandbox lane runs it) and is withheld where it cannot be sandboxed,
// which is asserted on every host.

afterEach(async () => { vi.unstubAllEnvs(); await closeProbes(); });
beforeEach(() => {
  sandboxPresence.reset();
  config.web = { ...config.web, enabled: false };
});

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

  it.runIf(sandboxed)("a group's (macOS, sandbox-exec): it can write a temp file and one in the workspace, and remove both", async () => {
    // A bare `mktemp` asks macOS for the user's temp directory plus a suffix
    // (group-temp.ts): under the test runner's own TMPDIR that is not the
    // group's, so the file is named in $TMPDIR here.
    const { output, isError } = await bash("telegram:-100271", `t="$TMPDIR/probe.$$" && echo hi > "$t" && echo hi > "${config.workspaceDir}/w.txt" && rm "${config.workspaceDir}/w.txt" && rm "$t" && echo SHELL-OK`);
    expect(isError, output).toBe(false);
    expect(output).toContain("SHELL-OK");
  });

  it("a group's where sandbox-exec is missing (Linux; pretended on macOS): withheld, never run unsandboxed", async () => {
    sandboxPresence.missing.add(SANDBOX_EXEC_PATH);
    const { output, isError } = await bash("telegram:-100271", "echo SHELL-RAN");
    expect(isError, output).toBe(true);
    expect(output).not.toContain("SHELL-RAN");
  });

  it("a task's: at a lower priority like the CLI itself, and gone with it when the session is closed mid-command", async () => {
    vi.stubEnv("TOMO_LOAD_AWARE", undefined);
    const api = await fakeApi();
    const s = openTomoSession(api, "task:s1");
    const note = join(config.workspaceDir, "pids.txt");
    s.send("go");
    await api.answer({ calls: [{ name: "Bash", input: { command: `sleep 300 & echo "$$ $!" > "${note}"; wait`, description: "probe" } }] });
    await vi.waitFor(() => expect(existsSync(note) && readFileSync(note, "utf8")).toMatch(/\d+ \d+\n/), { timeout: 20_000 });
    const tree = [s.child().pid!, ...readFileSync(note, "utf8").trim().split(" ").map(Number)];
    const shown = (pid: number) => { try { return execFileSync("ps", ["-o", "pri=,ni=", "-p", String(pid)], { encoding: "utf8" }).trim().split(/\s+/).map(Number); } catch { return undefined; } };
    // As in lower-priority.test.ts: the macOS clamp caps `pri` at 20, `nice` shows as it is.
    expect(tree.map((pid) => shown(pid)).map((at) => at && (process.platform === "darwin" ? at[0]! <= 20 : at[1]! >= 10))).toEqual([true, true, true]);
    s.q.close();
    await vi.waitFor(() => expect(tree.map((pid) => shown(pid))).toEqual([undefined, undefined, undefined]), { timeout: 15_000 });
  });
});
