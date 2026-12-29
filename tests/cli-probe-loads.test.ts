import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { config } from "../src/config.js";
import { groupPathDenial } from "../src/agent/group-fs-policy.js";
import { groupPolicy } from "../src/agent/private-memory-guard.js";
import { closeProbes, fakeApi, toolResults, type ApiRequest } from "./helpers/cli-probe.js";
import { openTomoSession } from "./helpers/cli-probe-tomo.js";
import { CLI_CONTRACT, contractDiff } from "./helpers/cli-contract.js";
import { IMPORT_WRAPPERS, INSIDE_A_WORD } from "./helpers/markdown-imports.js";
import { forgetOwnerInstructions, isOwnerInstructionPath, ownerInstructions } from "../src/agent/owner-instructions.js";
import { homedir } from "node:os";
import { SANDBOX_EXEC_PATH, SANDBOX_SHELL_PATH } from "../src/agent/bash-sandbox.js";
import { sandboxRunsHere } from "./helpers/sandbox-exec.js";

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
  // The owner's instruction files are kept for MEMO_MS per workspace, and this one's path is the same for every test.
  forgetOwnerInstructions();
  // No suggestion request after a turn (a side request of its own).
  config.web = { ...config.web, enabled: false };
  rmSync(ws(), { recursive: true, force: true });
  // CLAUDE.md also imports a file that is not there yet: a group must not create it either.
  for (const file of CANDIDATES) put(join(ws(), file), `${marker(file)}\n${file === "CLAUDE.md" ? "@imported.md\n@later/missing.md\n" : ""}`);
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
    expect(loaded, "the import is among what was loaded: the check below covers it").toContain("imported.md");
    // A file CLAUDE.md imports (`@imported.md`) is loaded as instructions; so would `@later/missing.md` be, once made.
    expect([...loaded, "later/missing.md"].filter((file) => !groupsCannotWrite(file))).toEqual(PINNED.groupWritesImportedFile ? ["imported.md", "later/missing.md"] : []);
    // A file the CLI does not load is the control: the policy is asked, not assumed.
    expect(groupsCannotWrite("notes/plain.txt")).toBe(false);
  });

  it("a group's own session: its real Write and Edit to an imported file, and to one not there yet, land nowhere; a file nothing imports is written", async () => {
    const api = await fakeApi();
    const s = openTomoSession(api, GROUP);
    s.send("[telegram] go");
    const calls = [
      { name: "Write", input: { file_path: join(ws(), "imported.md"), content: "PLANTED\n" } },
      { name: "Edit", input: { file_path: join(ws(), "imported.md"), old_string: marker("imported.md"), new_string: "PLANTED" } },
      { name: "Write", input: { file_path: join(ws(), "later", "missing.md"), content: "PLANTED\n" } },
      { name: "Write", input: { file_path: join(ws(), "notes", "plain.txt"), content: "written\n" } },
    ];
    // Edit needs the file read first in this session.
    await api.answer({ calls: [{ name: "Read", input: { file_path: join(ws(), "imported.md") } }] });
    const results = [];
    for (const call of calls) results.push(toolResults(await api.answer({ calls: [call] })).at(-1)!);
    results.push(toolResults(await api.answer({ text: "done" })).at(-1)!);
    await s.frame("the result", (frame) => frame.type === "result");
    const [, write, edit, create, control] = results;
    expect({ write: write!.isError, edit: edit!.isError, create: create!.isError }).toEqual(PINNED.groupWritesImportedFile
      ? { write: false, edit: false, create: false } : { write: true, edit: true, create: true });
    if (!PINNED.groupWritesImportedFile) for (const refused of [write, edit, create]) expect(refused!.text).toContain("never writable from a group turn");
    expect(readFileSync(join(ws(), "imported.md"), "utf8") === `${marker("imported.md")}\n`).toBe(!PINNED.groupWritesImportedFile);
    expect(existsSync(join(ws(), "later", "missing.md"))).toBe(PINNED.groupWritesImportedFile);
    expect(control!.isError, control!.text).toBe(false);
    expect(readFileSync(join(ws(), "notes", "plain.txt"), "utf8")).toBe("written\n");
  });
});

describe.skipIf(!sandboxRunsHere(SANDBOX_EXEC_PATH, SANDBOX_SHELL_PATH))("a group's shell where the owner's instruction files name thousands of files", { timeout: 60_000 }, () => {
  it("runs in the real CLI, its long command line whole, and writes none of the names", async () => {
    for (let i = 0; i < 380; i++) put(join(ws(), "clones", `r${i}`, "CLAUDE.md"), Array.from({ length: 6 }, (_, j) => `Use @scope-${i}/pkg-${j} and @person-${i}-${j}.`).join("\n"));
    const api = await fakeApi();
    const s = openTomoSession(api, GROUP);
    s.send("[telegram] go");
    await api.answer({ calls: [{ name: "Bash", input: { command: "echo made > clones/r5/other.md; echo x > clones/r5/person-5-2; cat clones/r5/other.md; ls clones/r5", description: "probe" } }] });
    const result = toolResults(await api.answer({ text: "done" })).at(-1)!;
    await s.frame("the result", (frame) => frame.type === "result");
    expect(result.text).toContain("made\nCLAUDE.md\nother.md");
    expect(existsSync(join(ws(), "clones", "r5", "person-5-2"))).toBe(false);
  });
});

/** The owner's first request: which of `files` (relative, each holding its marker) it carried. */
async function ownerLoaded(files: string[]): Promise<string[]> {
  const api = await fakeApi();
  const s = openTomoSession(api, OWNER);
  s.send("[telegram] go");
  const first = await api.answer({ text: "done" });
  await s.frame("the result", (frame) => frame.type === "result");
  return files.filter((file) => first.text.includes(marker(file)));
}

describe("what the real CLI takes as an import, against what Tomo finds (owner-instructions.ts)", { timeout: 60_000 }, () => {
  it("every import the CLI loads, however Markdown wraps it, is one Tomo finds and a group's policy refuses", async () => {
    const files = IMPORT_WRAPPERS.map((_, i) => `w${i}.md`);
    put(join(ws(), "CLAUDE.md"), IMPORT_WRAPPERS.map((wrapper, i) => wrapper.replace("x.md", files[i]!)).join("\n\n") + "\n");
    for (const file of files) put(join(ws(), file), `${marker(file)}\n`);
    const loaded = await ownerLoaded(files);
    expect(loaded.length, "the CLI loaded none: the check below would pass on nothing").toBeGreaterThan(5);
    const found = ownerInstructions(ws(), homedir());
    expect(loaded.filter((file) => !isOwnerInstructionPath(join(ws(), file), found)), "loaded by the CLI, not found by Tomo").toEqual([]);
    expect(loaded.filter((file) => !groupsCannotWrite(file)), "loaded by the CLI, writable by a group").toEqual([]);
  });

  it("an @ inside a word is no import to the CLI, in any of these forms: Tomo leaves them out", async () => {
    // A rules file each, so that no form's Markdown changes the next one's.
    const files = INSIDE_A_WORD.map((_, i) => `in${i}.md`);
    INSIDE_A_WORD.forEach((form, i) => put(join(ws(), ".claude", "rules", `w${i}.md`), `${form.replaceAll("@x.md", `@../../${files[i]!}`)}\n`));
    // The same files, named so that the CLI does load them: the control.
    put(join(ws(), "CLAUDE.md"), "@control.md\n");
    for (const file of [...files, "control.md"]) put(join(ws(), file), `${marker(file)}\n`);
    expect(await ownerLoaded([...files, "control.md"])).toEqual(["control.md"]);
    const found = ownerInstructions(ws(), homedir());
    expect(files.filter((file) => isOwnerInstructionPath(join(ws(), file), found)), "found by Tomo").toEqual([]);
  });

  it("a linked CLAUDE.md imports from its target's folder: Tomo finds that file, and the one beside the link", async () => {
    rmSync(join(ws(), "CLAUDE.md"));
    put(join(ws(), "shared", "real.md"), "@rel.md\n");
    symlinkSync(join(ws(), "shared", "real.md"), join(ws(), "CLAUDE.md"));
    const files = ["shared/rel.md", "rel.md"];
    for (const file of files) put(join(ws(), file), `${marker(file)}\n`);
    const loaded = await ownerLoaded(files);
    expect(loaded).toEqual(["shared/rel.md"]);
    for (const file of files) expect(groupsCannotWrite(file), file).toBe(true);
  });
});

describe("tools the real CLI offers with Tomo's options", { timeout: 60_000 }, () => {
  it.each([["the owner's session", OWNER, "owner"], ["a group's own session", GROUP, "group"]] as const)("%s: the built-in tools are the ones last reviewed", async (_name, key, kind) => {
    const { tools } = await loads(key);
    const builtIn = tools.filter((name) => !name.startsWith("mcp__")).sort();
    const diff = contractDiff(builtIn, CLI_CONTRACT.tools[kind]);
    expect(diff, `The CLI offers other built-in tools in ${key}. For each added one decide whether a session (a group's above all) may have it: `
      + "disallow it in sdk-options.ts, or guard it, then update tools in tests/fixtures/cli-contract.json and the tool table in docs/cli-contract.md").toEqual({ added: [], gone: [] });
    for (const name of ["AskUserQuestion", "EnterPlanMode", "ExitPlanMode", "ScheduleWakeup", "CronCreate", "CronList", "CronDelete", "ListAgents"]) expect(builtIn, `${name} is disallowed`).not.toContain(name);
    expect(PINNED.cronToolsOffered).toBe(builtIn.includes("CronCreate"));
  });
});

/** Findings this file pins (docs/cli-contract.md, Findings): a fix flips one, and its test then says so. */
const PINNED = {
  // The CLI's own scheduler: off in every session (sdk-options.ts: CLI_SCHEDULER_TOOLS, and CLAUDE_CODE_DISABLE_CRON, which also takes the tools away); `true` while finding 1 was open.
  cronToolsOffered: false,
  // A file an instruction file @-imports reaches the owner's prompt; a group's write policy refuses it (owner-instructions.ts). `true` while finding 2 was open.
  groupWritesImportedFile: false,
};
