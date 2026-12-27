import { spawn, spawnSync } from "node:child_process";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ClaudeLoginManager, claudeLoginEnv, resolveClaudeExecutable } from "../src/agent/claude-login.js";
import { closeProbes, fakeApi, openCli, probeDirs, probeEnv, trackChild, waitFor } from "./helpers/cli-probe.js";
import { CLI_CONTRACT } from "./helpers/cli-contract.js";

// `claude auth` as Tomo's /login drives it, offline: the REAL CLI prints its
// sign-in link before any network call, so the link, its form and Tomo's
// reading of it are probed here; signing in itself needs the network and an
// account and is not (docs/cli-contract.md, "Login"). The browser is never
// opened: the CLI hands the link to $BROWSER, a script here that only notes it.

afterEach(closeProbes);

/** The same binary the SDK runs for a session: Tomo's /login must sign in the CLI its sessions use. */
async function sessionBinary(): Promise<string> {
  const api = await fakeApi();
  const s = openCli(api, {});
  s.send("hi");
  await api.answer({ text: "hi" });
  await s.frame("the result", (frame) => frame.type === "result");
  return s.command();
}

describe("claude auth, offline", { timeout: 60_000 }, () => {
  it("Tomo resolves the binary the SDK spawns, and it is the CLI version the probes were recorded on", async () => {
    const binary = await sessionBinary();
    expect(resolveClaudeExecutable({})).toBe(binary);
    const version = spawnSync(binary, ["--version"], { encoding: "utf-8", timeout: 20_000, env: { PATH: "/usr/bin:/bin", HOME: probeDirs().home } });
    expect(version.stdout.trim()).toBe(`${CLI_CONTRACT.cli} (Claude Code)`);
  });

  it("`auth` has login, logout and status; `auth login` takes --claudeai and --console", () => {
    const dirs = probeDirs();
    const run = (args: string[]) => spawnSync(resolveClaudeExecutable({}), args, { encoding: "utf-8", timeout: 20_000, env: { PATH: "/usr/bin:/bin", HOME: dirs.home, CLAUDE_CONFIG_DIR: dirs.config } });
    const auth = run(["auth", "--help"]);
    expect(auth.status).toBe(0);
    for (const command of ["login", "logout", "status"]) expect(auth.stdout).toMatch(new RegExp(`^\\s+${command}\\b`, "m"));
    const login = run(["auth", "login", "--help"]);
    expect(login.stdout).toContain("--claudeai");
    expect(login.stdout).toContain("--console");
  });

  it.each([
    ["with the full link asked for (as /login does)", true],
    ["without it: the shortened link", false],
  ])("/login reads the sign-in link the real `claude auth login` prints, %s, with no stdin and no network", async (_name, full) => {
    const api = await fakeApi();
    const dirs = probeDirs();
    const opened = join(dirs.root, "opened.log");
    const browser = join(dirs.root, "browser");
    writeFileSync(browser, `#!/bin/sh\nprintf '%s\\n' "$1" >> '${opened}'\n`);
    chmodSync(browser, 0o755);
    // /login's own env (claude-login.ts), but the browser is a script that notes the link.
    const env: NodeJS.ProcessEnv = { ...claudeLoginEnv(probeEnv(dirs, api)), BROWSER: browser };
    if (!full) delete env.CLAUDE_CODE_FULL_SIGN_IN_LINK;
    let output = "";
    const manager = new ClaudeLoginManager({
      urlWaitMs: 20_000,
      spawnLogin: () => {
        const child = trackChild(spawn(resolveClaudeExecutable({}), ["auth", "login"], { cwd: dirs.cwd, env, stdio: ["pipe", "pipe", "pipe"] }));
        child.stdout.on("data", (chunk: Buffer) => { output += chunk.toString(); });
        child.stderr.on("data", (chunk: Buffer) => { output += chunk.toString(); });
        return child;
      },
    });
    const { url } = await manager.start("owner");
    const link = new URL(url);
    if (full) {
      expect(link.host).toBe("claude.com");
      expect(link.searchParams.get("state")).toMatch(/^[\w-]{20,}$/);
      expect(link.searchParams.get("code_challenge_method")).toBe("S256");
      // What the browser was given: the same flow, with a local callback in place of the paste page.
      await waitFor("the link handed to $BROWSER", () => readText(opened).includes("state="), () => output);
      expect(new URL(readText(opened).trim()).searchParams.get("state")).toBe(link.searchParams.get("state"));
    } else {
      // No state to check the pasted code against (claude-login.ts lets it through: the CLI checks its own verifier).
      expect(link.host).toBe("claude.ai");
      expect(link.searchParams.get("state")).toBeNull();
    }
    // And then it waits for the code on stdin, which /login writes when the owner sends it.
    await waitFor("the prompt for the code", () => output.includes("Paste code here if prompted"), () => output);
  });
});

function readText(path: string): string {
  try {
    return readFileSync(path, "utf-8");
  } catch {
    return "";
  }
}
