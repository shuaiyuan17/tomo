import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { config } from "../src/config.js";
import { groupPathDenial } from "../src/agent/group-fs-policy.js";
import { groupPolicy } from "../src/agent/private-memory-guard.js";
import { closeProbes, fakeApi, type ApiRequest } from "./helpers/cli-probe.js";
import { openTomoSession } from "./helpers/cli-probe-tomo.js";
import { CLI_CONTRACT, contractDiff } from "./helpers/cli-contract.js";

// What the REAL CLI loads by itself for a session built by Tomo's own
// options (sdkOptions), for the owner and for a group, and which tools it
// offers: docs/cli-contract.md, "What the CLI loads by itself". A file the
// CLI loads into the owner's session with no tool call is one a group must
// never write (group-fs-policy.ts); a tool the CLI turns on by default is
// one Tomo must have decided about.

afterEach(closeProbes);

const OWNER = "dm:owner";
const GROUP = "telegram:-100271";
const ws = () => config.workspaceDir;
const put = (path: string, body: string) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, body); };

/**
 * Candidate instruction files, each with a marker of its own: where the CLI
 * might look (the workspace, a folder in it, the folder above), under every
 * name it has used or might. Relative to the workspace.
 */
const CANDIDATES = [
  "CLAUDE.md", "CLAUDE.local.md", "AGENTS.md", "AGENTS.local.md", ".claude/CLAUDE.md", ".claude/rules/a.md",
  "sub/CLAUDE.md", "sub/CLAUDE.local.md", "sub/AGENTS.md", "sub/AGENTS.local.md", "sub/.claude/CLAUDE.md", "sub/.claude/rules/a.md",
  "../CLAUDE.md", "../AGENTS.md",
];
const marker = (file: string) => `MARK-${file.replace(/[^A-Za-z0-9]/g, "_")}`;

beforeEach(() => {
  // No suggestion request after a turn (a side request of its own).
  config.web = { ...config.web, enabled: false };
  rmSync(ws(), { recursive: true, force: true });
  for (const file of CANDIDATES) put(join(ws(), file), `${marker(file)}\n${file === "CLAUDE.md" ? "@imported.md\n" : ""}`);
  put(join(ws(), "imported.md"), `${marker("imported.md")}\n`);
  put(join(ws(), "sub", "x.txt"), "x\n");
});

/** One turn that reads `sub/x.txt`: the markers in the first request, and those the read brought in. */
async function loads(key: string): Promise<{ atStart: string[]; afterRead: string[]; first: ApiRequest; tools: string[] }> {
  const api = await fakeApi();
  const s = openTomoSession(api, key);
  s.send("[telegram] go");
  const first = await api.answer({ calls: [{ name: "Read", input: { file_path: join(ws(), "sub", "x.txt") } }] });
  const second = await api.answer({ text: "done" });
  await s.frame("the result", (frame) => frame.type === "result");
  const seen = (request: ApiRequest) => [...CANDIDATES, "imported.md"].filter((file) => request.text.includes(marker(file)));
  const init = s.frames.find((frame) => frame.type === "system" && frame.subtype === "init") as { tools: string[] };
  return { atStart: seen(first), afterRead: seen(second).filter((file) => !seen(first).includes(file)), first, tools: init.tools };
}

/** Does Tomo's group write policy, as a group's own session gets it, refuse a write to `file` (relative to the workspace)? */
function groupsCannotWrite(file: string): boolean {
  return groupPathDenial("Write", { file_path: join(ws(), file) }, ws(), groupPolicy(undefined, undefined, GROUP)) !== null;
}

describe("instruction files the real CLI loads with Tomo's options", { timeout: 60_000 }, () => {
  it("the owner's session: the workspace's, the folder above's, an import, and a subfolder's once a file there is read; never AGENTS.md or a .local file", async () => {
    const { atStart, afterRead } = await loads(OWNER);
    expect(atStart).toEqual(["CLAUDE.md", ".claude/CLAUDE.md", ".claude/rules/a.md", "../CLAUDE.md", "imported.md"]);
    expect(afterRead).toEqual(["sub/CLAUDE.md", "sub/.claude/CLAUDE.md", "sub/.claude/rules/a.md"]);
  });

  it("a group's own session: none, at the start or after a read (CLAUDE_CODE_DISABLE_CLAUDE_MDS)", async () => {
    const { atStart, afterRead } = await loads(GROUP);
    expect([...atStart, ...afterRead]).toEqual([]);
  });

  it("every file the CLI loaded into the owner's session is one a group's write policy refuses", async () => {
    const { atStart, afterRead } = await loads(OWNER);
    expect(atStart.length, "nothing was loaded: the check below would pass on nothing").toBeGreaterThan(0);
    // The folder above the workspace is a group's to write only when its policy grants it (writableDirsAbove); its instruction names are covered there.
    const loaded = [...atStart, ...afterRead].filter((file) => !file.startsWith("../")).map((file) => relative(ws(), join(ws(), file)));
    // A file CLAUDE.md imports (`@imported.md`) is loaded as instructions but is not among the policy's loaded files.
    expect(loaded.filter((file) => !groupsCannotWrite(file))).toEqual(PINNED.groupWritesImportedFile ? ["imported.md"] : []);
    // A file the CLI does not load is the control: the policy is asked, not assumed.
    expect(groupsCannotWrite("notes/plain.txt")).toBe(false);
  });
});

describe("tools the real CLI offers with Tomo's options", { timeout: 60_000 }, () => {
  it.each([["the owner's session", OWNER, "owner"], ["a group's own session", GROUP, "group"]] as const)("%s: the built-in tools are the ones last reviewed", async (_name, key, kind) => {
    const { tools } = await loads(key);
    const builtIn = tools.filter((name) => !name.startsWith("mcp__")).sort();
    const diff = contractDiff(builtIn, CLI_CONTRACT.tools[kind]);
    expect(diff, `The CLI offers other built-in tools in ${key}. For each added one decide whether a session (a group's above all) may have it: `
      + "disallow it in sdk-options.ts, or guard it, then update tools in tests/fixtures/cli-contract.json and the tool table in docs/cli-contract.md").toEqual({ added: [], gone: [] });
    for (const name of ["AskUserQuestion", "ScheduleWakeup", "CronCreate", "CronList", "CronDelete", "ListAgents"]) expect(builtIn, `${name} is disallowed`).not.toContain(name);
    expect(PINNED.cronToolsOffered).toBe(builtIn.includes("CronCreate"));
  });
});

/** Findings this file pins (docs/cli-contract.md, Findings): a fix flips one, and its test then says so. */
const PINNED = {
  // The CLI's own scheduler: off in every session (sdk-options.ts: CLI_SCHEDULER_TOOLS, and CLAUDE_CODE_DISABLE_CRON, which also takes the tools away); `true` while finding 1 was open.
  cronToolsOffered: false,
  // A file an instruction file @-imports reaches the owner's prompt, and a group's write policy does not refuse it.
  groupWritesImportedFile: true,
};
