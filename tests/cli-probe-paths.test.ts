import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { HookCallbackMatcher, Options } from "@anthropic-ai/claude-agent-sdk";
import { config } from "../src/config.js";
import { closeProbes, fakeApi, toolResults } from "./helpers/cli-probe.js";
import { openTomoSession } from "./helpers/cli-probe-tomo.js";

// What the REAL CLI does with a path before Tomo's gates see it and after
// they let it through (docs/cli-contract.md, "Paths"): the path gates
// (docs/permissions-and-privacy.md, "The path judged is the path opened")
// reason from these, so a CLI that changes one fails here first.

afterEach(closeProbes);

const OWNER = "dm:owner";
const ws = () => realpathSync.native(config.workspaceDir);

beforeEach(() => {
  config.web = { ...config.web, enabled: false };
  rmSync(config.workspaceDir, { recursive: true, force: true });
  mkdirSync(join(config.workspaceDir, "notes"), { recursive: true });
});

interface Seen { tool: string; input: Record<string, unknown> }

/**
 * One owner turn that makes `calls` one at a time. A hook ahead of Tomo's
 * records what each PreToolUse saw; `canUseTool` is wrapped to record each
 * call the CLI made to it.
 */
async function turn(calls: Array<{ name: string; input: Record<string, unknown> }>, control?: (options: Options) => Options) {
  const seen: Seen[] = [];
  const asked: string[] = [];
  const adjust = (options: Options): Options => {
    const record: HookCallbackMatcher = { hooks: [async (input) => {
      const i = input as { tool_name?: string; tool_input?: Record<string, unknown> };
      seen.push({ tool: String(i.tool_name), input: i.tool_input ?? {} });
      return {};
    }] };
    const base = control ? control(options) : options;
    const inner = base.canUseTool;
    return {
      ...base,
      hooks: { ...base.hooks, PreToolUse: [record, ...(base.hooks?.PreToolUse ?? [])] },
      ...(inner ? { canUseTool: async (name, input, extra) => { asked.push(name); return inner(name, input, extra); } } : {}),
    };
  };
  const api = await fakeApi();
  const s = openTomoSession(api, OWNER, {}, { adjust });
  s.send("[telegram] go");
  // Each answer makes one call; the request answered next carries its result.
  const answered = [];
  for (const call of calls) answered.push(await api.answer({ calls: [call] }));
  answered.push(await api.answer({ text: "done" }));
  const results = answered.slice(1).map((request) => toolResults(request).at(-1) ?? { text: "", isError: false });
  await s.frame("the result", (frame) => frame.type === "result");
  return { seen, asked, results, s };
}

describe("paths through the real CLI's tools", { timeout: 60_000 }, () => {
  it("a file tool's file_path reaches the hook absolute, tidied, `~`-expanded and trimmed, a trailing slash kept", async () => {
    const { seen } = await turn([
      { name: "Read", input: { file_path: "notes/../notes/a.txt" } },
      { name: "Read", input: { file_path: "~/probe-home.txt" } },
      { name: "Read", input: { file_path: `  ${ws()}/notes/b.txt  ` } },
      { name: "Read", input: { file_path: `${ws()}/notes/c/` } },
    ]);
    const paths = seen.filter((x) => x.tool === "Read").map((x) => String(x.input.file_path));
    expect(paths[0]).toBe(join(ws(), "notes", "a.txt"));
    expect(isAbsolute(paths[1]!) && !paths[1]!.includes("~") && paths[1]!.endsWith("/probe-home.txt")).toBe(true);
    expect(paths[2]).toBe(join(ws(), "notes", "b.txt"));
    expect(paths[3]).toBe(`${ws()}/notes/c/`);
  });

  it("a search's path reaches the hook as written, white space and all", async () => {
    const { seen } = await turn([{ name: "Grep", input: { pattern: "x", path: `  ${ws()}/notes  ` } }]);
    expect(seen.find((x) => x.tool === "Grep")?.input.path).toBe(`  ${ws()}/notes  `);
  });

  it("Glob and Grep do not follow a link they meet inside the folder they walk", async () => {
    const outside = join(config.workspaceDir, "..", "probe-outside");
    rmSync(outside, { recursive: true, force: true });
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, "far.txt"), "NEEDLE far\n");
    writeFileSync(join(config.workspaceDir, "notes", "near.txt"), "NEEDLE near\n");
    symlinkSync(outside, join(config.workspaceDir, "notes", "linked"));
    try {
      const { results } = await turn([
        { name: "Grep", input: { pattern: "NEEDLE", path: join(ws(), "notes") } },
        { name: "Glob", input: { pattern: "**/*.txt", path: join(ws(), "notes") } },
      ]);
      for (const r of results) {
        expect(r.text, r.text).toContain("near.txt");
        expect(r.text).not.toContain("far.txt");
      }
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("Write refuses a path whose last name is a link, and the file it leads to is unchanged", async () => {
    const target = join(config.workspaceDir, "notes", "target.txt");
    writeFileSync(target, "original\n");
    symlinkSync(target, join(config.workspaceDir, "notes", "ln.txt"));
    const { results } = await turn([
      { name: "Read", input: { file_path: join(ws(), "notes", "ln.txt") } },
      { name: "Write", input: { file_path: join(ws(), "notes", "ln.txt"), content: "written\n" } },
    ]);
    expect(results[1]!.isError, results[1]!.text).toBe(true);
    expect(readFileSync(target, "utf8")).toBe("original\n");
    expect(results[1]!.text).toMatch(/is a symbolic link/);
  });

  // macOS opens `/.vol/<volume>/<inode>`; elsewhere it names nothing. Each platform's answer is asserted.
  it("Write refuses a `/.vol/` path, which the kernel opens on macOS, and creates nothing", async () => {
    const dir = join(config.workspaceDir, "notes");
    const st = statSync(dir);
    const byNumber = `/.vol/${st.dev}/${st.ino}`;
    // Without Tomo's hooks, which refuse it first: this is the CLI's own answer.
    const { results } = await turn([{ name: "Write", input: { file_path: `${byNumber}/vol.txt`, content: "x\n" } }], (options) => ({ ...options, hooks: {} }));
    expect(results[0]!.isError, results[0]!.text).toBe(true);
    expect(existsSync(join(dir, "vol.txt"))).toBe(false);
    if (process.platform === "darwin") {
      expect(results[0]!.text).toMatch(/could not be determined/);
      // The kernel opens the same spelling: the refusal is the CLI's own.
      writeFileSync(`${byNumber}/control.txt`, "x\n");
      expect(existsSync(join(dir, "control.txt"))).toBe(true);
    } else {
      expect(() => writeFileSync(`${byNumber}/control.txt`, "x\n")).toThrow();
    }
  });

  it("a `cd` out of the project does not carry to the next Bash call", async () => {
    const { results } = await turn([
      { name: "Bash", input: { command: "cd / && pwd" } },
      { name: "Bash", input: { command: "pwd" } },
    ]);
    expect(results[0]!.text.split("\n")[0]).toBe("/");
    expect(results[0]!.text).toContain(`Shell cwd was reset to ${ws()}`);
    expect(results[1]!.text.trim(), results[1]!.text).toBe(ws());
  });

  it("under bypassPermissions the CLI never calls canUseTool: the owner's Write into `.claude/` is done without it", async () => {
    const { asked, results } = await turn([
      { name: "Write", input: { file_path: join(ws(), ".claude", "settings.local.json"), content: "{}\n" } },
      { name: "Write", input: { file_path: join(ws(), ".claude", "skills", "probe", "SKILL.md"), content: "x\n" } },
    ]);
    expect(asked).toEqual([]);
    expect(results.map((r) => r.isError)).toEqual([false, false]);
    expect(readFileSync(join(config.workspaceDir, ".claude", "settings.local.json"), "utf8")).toBe("{}\n");
  });

  it("control: in the default mode the same Write is put to canUseTool, so the recorder above sees a call when there is one", async () => {
    const { asked } = await turn(
      [{ name: "Write", input: { file_path: join(ws(), ".claude", "settings.local.json"), content: "{}\n" } }],
      (options) => ({ ...options, permissionMode: "default", allowDangerouslySkipPermissions: false }),
    );
    expect(asked).toContain("Write");
  });
});
