import { describe, expect, it } from "vitest";
import { pathToFileURL } from "node:url";
import { HOST_TOOL_SERVER, opencodeToolCalls, patchPaths, type OpencodeCalls } from "../src/runtime/opencode/tool-call.js";
import type { ToolCall } from "../src/runtime/tool-gate.js";
import { TOMO_INTERNAL_MCP_NAME } from "../src/mcp/internal-server.js";
import { PATCH_CORPUS } from "./helpers/opencode-patch-corpus.js";

const NS = "tomo-internal";
const WS = "/made-up/workspace";

function calls(out: OpencodeCalls): ToolCall[] {
  if ("refuse" in out) throw new Error(`refused: ${out.refuse}`);
  return out.calls;
}
function refusal(out: OpencodeCalls): string {
  if (!("refuse" in out)) throw new Error(`not refused: ${JSON.stringify(out.calls)}`);
  expect(out.refuse.length).toBeGreaterThan(0);
  return out.refuse;
}
/** The one call of a tool that gives one, with `name` and `input` checked to be the runtime's own. */
function only(tool: string, input: unknown, options?: { workspaceDir?: string }): Record<string, unknown> {
  const list = calls(opencodeToolCalls(tool, input, NS, options));
  if (tool === "read") {
    // A read is judged twice: as the read and as a listing of the same path.
    expect(list).toHaveLength(2);
    expect(list[1]).toEqual({ ...list[0], kind: "list" });
    expect(list[1]!.input).toBe(input);
  } else {
    expect(list).toHaveLength(1);
  }
  const { name, input: carried, ...rest } = list[0]!;
  expect(name).toBe(tool);
  expect(carried).toBe(input);
  return rest;
}

describe("opencodeToolCalls: the table", () => {
  it("shell", () => {
    expect(only("shell", { command: "ls -la", timeout: 1000 })).toEqual({ kind: "shell", command: "ls -la", background: false });
    expect(only("shell", { command: "ls", background: false })).toEqual({ kind: "shell", command: "ls", background: false });
    expect(only("shell", { command: "sleep 9", background: true })).toEqual({ kind: "shell", command: "sleep 9", background: true });
  });

  it("shell: a workdir only when it is the workspace, as spelled", () => {
    expect(only("shell", { command: "ls", workdir: WS }, { workspaceDir: WS })).toEqual({ kind: "shell", command: "ls", background: false });
    expect(only("shell", { command: "ls", workdir: `${WS}/` }, { workspaceDir: WS })).toEqual({ kind: "shell", command: "ls", background: false });
    for (const workdir of ["/tmp", `${WS}/memory`, `${WS}/..`, `${WS}/memory/..`, ".", "", "~", "workspace", `${WS} `, 7, ["/tmp"], { path: WS }, true]) {
      expect(refusal(opencodeToolCalls("shell", { command: "ls", workdir }, NS, { workspaceDir: WS })), JSON.stringify(workdir)).toContain("workspace only");
    }
    // Without a workspace to compare with, no workdir passes.
    expect(refusal(opencodeToolCalls("shell", { command: "ls", workdir: WS }, NS))).toContain("workspace only");
    expect(refusal(opencodeToolCalls("shell", { command: "ls", workdir: "" }, NS, { workspaceDir: "" }))).toContain("workspace only");
  });

  it("read; a skill:// address is refused", () => {
    expect(only("read", { path: "notes/a.md", offset: 3, limit: 10 })).toEqual({ kind: "read", path: "notes/a.md", background: false });
    expect(refusal(opencodeToolCalls("read", { path: "skill://made-up/SKILL.md" }, NS))).toContain("skill://");
    expect(refusal(opencodeToolCalls("read", { path: "skill://" }, NS))).toContain("skill://");
  });

  it("read is two calls, a read and a list of the same path: OpenCode lists a directory it is asked to read", () => {
    const input = { path: "memory" };
    expect(opencodeToolCalls("read", input, NS)).toEqual({ calls: [
      { name: "read", input, background: false, kind: "read", path: "memory" },
      { name: "read", input, background: false, kind: "list", path: "memory" },
    ] });
    // Also when the path cannot be read off the input: a list with no path is a list of the working directory.
    expect(calls(opencodeToolCalls("read", { path: 5 }, NS)).map((call) => [call.kind, (call as { path?: string }).path])).toEqual([["read", undefined], ["list", undefined]]);
    expect(calls(opencodeToolCalls("read", { path: "" }, NS)).map((call) => [call.kind, (call as { path?: string }).path])).toEqual([["read", ""], ["list", ""]]);
  });

  it("write and edit are one kind", () => {
    expect(only("write", { path: "/abs/a.md", content: "x" })).toEqual({ kind: "write", path: "/abs/a.md", background: false });
    expect(only("edit", { path: "a.md", oldString: "a", newString: "b", replaceAll: true })).toEqual({ kind: "write", path: "a.md", background: false });
  });

  it("patch: one write per file, every call carrying the whole input", () => {
    const input = { patchText: "*** Begin Patch\n*** Add File: a.txt\n+x\n*** Update File: b.txt\n*** Move to: c.txt\n-x\n+y\n*** Delete File: d.txt\n*** End Patch" };
    const list = calls(opencodeToolCalls("patch", input, NS));
    expect(list.map((call) => (call.kind === "write" ? call.path : call.kind))).toEqual(["a.txt", "b.txt", "c.txt", "d.txt"]);
    for (const call of list) {
      expect(call.name).toBe("patch");
      expect(call.input).toBe(input);
      expect(call.background).toBe(false);
      expect(Object.keys(call).sort()).toEqual(["background", "input", "kind", "name", "path"]);
    }
  });

  it("glob and grep", () => {
    expect(only("glob", { pattern: "**/*.md", path: "memory", hidden: true, limit: 5 })).toEqual({ kind: "glob", pattern: "**/*.md", path: "memory", background: false });
    expect(only("glob", { pattern: "*.md" })).toEqual({ kind: "glob", pattern: "*.md", path: undefined, background: false });
    expect(only("grep", { pattern: "secret", path: "memory", include: "*.md", literal: true })).toEqual({ kind: "grep", path: "memory", glob: "*.md", background: false });
    expect(only("grep", { pattern: "secret" })).toEqual({ kind: "grep", path: undefined, glob: undefined, background: false });
  });

  it("glob: an absolute pattern is refused: the guards would judge its root, OpenCode searches `path`", () => {
    for (const pattern of ["/abs/**", "/", "/made-up/workspace/public/**", "~", "~/notes/*.md", "~other/x"]) {
      expect(refusal(opencodeToolCalls("glob", { pattern, path: "/made-up/elsewhere" }, NS)), pattern).toContain("relative to `path`");
      expect(refusal(opencodeToolCalls("glob", { pattern }, NS)), pattern).toContain("relative to `path`");
    }
    for (const pattern of ["**/*.md", "a/~/b", "./x", "../x", "{/a,b}", " /lead"]) {
      expect(only("glob", { pattern, path: "notes" }), pattern).toEqual({ kind: "glob", pattern, path: "notes", background: false });
    }
    // grep's filter is not a root to anything.
    expect(only("grep", { pattern: "x", include: "/abs/*.md" })).toEqual({ kind: "grep", path: undefined, glob: "/abs/*.md", background: false });
  });

  it("glob: the words OpenCode reads as no path are refused", () => {
    expect(refusal(opencodeToolCalls("glob", { pattern: "*", path: "undefined" }, NS))).toContain("Leave `path` out");
    expect(refusal(opencodeToolCalls("glob", { pattern: "*", path: "null" }, NS))).toContain("Leave `path` out");
    // grep has no such reading: there it is a file name like any other.
    expect(only("grep", { pattern: "x", path: "undefined" })).toEqual({ kind: "grep", path: "undefined", glob: undefined, background: false });
  });

  it("a host tool is an mcp call of tomo's own server", () => {
    expect(HOST_TOOL_SERVER).toBe(TOMO_INTERNAL_MCP_NAME);
    expect(only(`${NS}_todo_add`, { title: "x" })).toEqual({ kind: "mcp", server: "tomo-internal", tool: "todo_add", background: false });
    expect(only(`${NS}_send-message`, {})).toEqual({ kind: "mcp", server: "tomo-internal", tool: "send-message", background: false });
    // The server is tomo's whatever the namespace; a dotted namespace is spelled with underscores in the tool's name.
    const dotted = calls(opencodeToolCalls("tomo_host_todo_add", {}, "tomo.host"));
    expect(dotted[0]).toMatchObject({ kind: "mcp", server: "tomo-internal", tool: "todo_add" });
  });

  it("webfetch and websearch are other", () => {
    expect(only("webfetch", { url: "https://example.com", format: "text" })).toEqual({ kind: "other", background: false });
    expect(only("websearch", { query: "x" })).toEqual({ kind: "other", background: false });
  });

  it("no call has a caller: the adapter is told of none", () => {
    for (const tool of ["shell", "read", "write", "edit", "glob", "grep", "webfetch", "websearch", `${NS}_x`]) {
      expect(calls(opencodeToolCalls(tool, {}, NS))[0], tool).not.toHaveProperty("caller");
    }
  });
});

describe("opencodeToolCalls: refused by default", () => {
  it.each([
    "execute", "subagent", "question", "skill", "todowrite", "cd", "wait", "cancel",
    "generate_image", "generate_video", "opencode_worktree_create", "opencode_session_search", "classify",
    // Names of other harnesses, which OpenCode itself would rename to `shell`.
    "bash", "Bash", "Read", "Write", "Edit", "Shell", "SHELL", " shell", "shell ",
    "mcp__tomo-internal__todo_add", "made-up", "__proto__", "constructor", "toString", "hasOwnProperty",
  ])("%s", (tool) => {
    expect(refusal(opencodeToolCalls(tool, { command: "ls", path: "a" }, NS))).toContain("not available in this session");
  });

  it("a name that is empty or not a string", () => {
    expect(refusal(opencodeToolCalls("", {}, NS))).toContain("names no tool");
    for (const tool of [undefined, null, 5, ["shell"], { name: "shell" }]) {
      expect(refusal(opencodeToolCalls(tool as unknown as string, {}, NS))).toContain("names no tool");
    }
  });

  it("host tools: only the exact prefix, and only a name OpenCode could register", () => {
    for (const tool of [NS, `${NS}_`, `${NS}_a b`, `${NS}_a.b`, `${NS}_a/b`, `x${NS}_todo_add`, "tomo_internal_todo_add", "Tomo-Internal_todo_add"]) {
      expect(refusal(opencodeToolCalls(tool, {}, NS)), tool).toContain("not available in this session");
    }
  });

  it("no namespace, or one OpenCode would not register, gives no host tools", () => {
    for (const ns of ["", ".", "a..b", "a b", "a/b", undefined as unknown as string]) {
      expect(refusal(opencodeToolCalls("_todo_add", {}, ns)), String(ns)).toContain("not available in this session");
      expect(refusal(opencodeToolCalls("todo_add", {}, ns)), String(ns)).toContain("not available in this session");
      expect(refusal(opencodeToolCalls(`${ns}_todo_add`, {}, ns)), String(ns)).toContain("not available in this session");
    }
    // OpenCode's own families are never tomo's namespace, however it is cased or dotted.
    for (const ns of ["opencode", "OpenCode", "opencode.worktree", "opencode_worktree", "generate"]) {
      for (const tool of ["opencode_worktree_create", "opencode_session_search", "OpenCode_x", "generate_image", `${ns.replaceAll(".", "_")}_x`]) {
        expect(refusal(opencodeToolCalls(tool, {}, ns)), `${ns} ${tool}`).toContain("not available in this session");
      }
    }
    expect(calls(opencodeToolCalls("opencodex_y", {}, "opencodex"))[0]).toMatchObject({ kind: "mcp", tool: "y" });
    // A built-in name is the built-in tool even when a namespace would spell it.
    expect(only("shell", { command: "ls" })).toMatchObject({ kind: "shell" });
    expect(calls(opencodeToolCalls("web_fetch", {}, "web"))[0]).toMatchObject({ kind: "mcp", tool: "fetch" });
  });
});

describe("opencodeToolCalls: malformed input", () => {
  const TOOLS = ["shell", "read", "write", "edit", "patch", "glob", "grep", "webfetch", "websearch", `${NS}_todo_add`];

  it("an input that is not an object is refused for every tool: OpenCode would parse a JSON string into one", () => {
    const inputs = [undefined, null, "", "ls", '{"command":"ls"}', '{"path":"memory/private/x.md"}', 0, 7, true, [], [{ command: "ls" }], () => ({})];
    for (const tool of TOOLS) {
      for (const input of inputs) {
        expect(refusal(opencodeToolCalls(tool, input, NS)), `${tool} ${JSON.stringify(input)}`).toContain("must be a JSON object");
      }
    }
  });

  it("a string field of another type is undefined on the call, never coerced; the input stays as it came", () => {
    for (const bad of [undefined, null, 5, 0, true, false, ["a"], { path: "a" }, () => "a"]) {
      const tag = JSON.stringify(bad) ?? typeof bad;
      expect(only("shell", { command: bad }), tag).toEqual({ kind: "shell", command: undefined, background: false });
      expect(only("read", { path: bad }), tag).toEqual({ kind: "read", path: undefined, background: false });
      expect(only("write", { path: bad, content: "x" }), tag).toEqual({ kind: "write", path: undefined, background: false });
      expect(only("edit", { path: bad }), tag).toEqual({ kind: "write", path: undefined, background: false });
      expect(only("glob", { pattern: bad, path: bad }), tag).toEqual({ kind: "glob", pattern: undefined, path: undefined, background: false });
      expect(only("grep", { pattern: "x", path: bad, include: bad }), tag).toEqual({ kind: "grep", path: undefined, glob: undefined, background: false });
    }
  });

  it("an empty string is a string and stays one", () => {
    expect(only("shell", { command: "" })).toEqual({ kind: "shell", command: "", background: false });
    expect(only("read", { path: "" })).toEqual({ kind: "read", path: "", background: false });
    expect(only("write", { path: "" })).toEqual({ kind: "write", path: "", background: false });
    expect(only("glob", { pattern: "", path: "" })).toEqual({ kind: "glob", pattern: "", path: "", background: false });
    expect(only("grep", { path: "", include: "" })).toEqual({ kind: "grep", path: "", glob: "", background: false });
  });

  it("the Claude field names are not read", () => {
    expect(only("read", { file_path: "a.md" })).toEqual({ kind: "read", path: undefined, background: false });
    expect(only("write", { file_path: "a.md", filePath: "a.md" })).toEqual({ kind: "write", path: undefined, background: false });
    expect(only("grep", { pattern: "x", glob: "*.md" })).toEqual({ kind: "grep", path: undefined, glob: undefined, background: false });
    expect(only("shell", { command: "ls", run_in_background: true })).toEqual({ kind: "shell", command: "ls", background: false });
  });

  it("shell: a background that is not a boolean is refused (OpenCode would turn \"true\" into true)", () => {
    for (const background of ["true", "false", "", "yes", 1, 0, [], {}, [true]]) {
      expect(refusal(opencodeToolCalls("shell", { command: "ls", background }, NS)), JSON.stringify(background)).toContain("must be true or false");
    }
    // A null optional field is dropped by OpenCode: absent.
    expect(only("shell", { command: "ls", background: null, workdir: null })).toEqual({ kind: "shell", command: "ls", background: false });
    expect(only("shell", { command: "ls", background: undefined, workdir: undefined })).toEqual({ kind: "shell", command: "ls", background: false });
  });

  it("shell: cwd is refused whatever it holds (OpenCode would rename it to workdir)", () => {
    for (const cwd of ["/tmp", WS, "", null, undefined, 5]) {
      expect(refusal(opencodeToolCalls("shell", { command: "ls", cwd }, NS, { workspaceDir: WS })), JSON.stringify(cwd)).toContain("takes no `cwd`");
    }
    expect(refusal(opencodeToolCalls("shell", { command: "ls", cwd: "/tmp", workdir: WS }, NS, { workspaceDir: WS }))).toContain("takes no `cwd`");
  });

  it("background is read on shell only", () => {
    expect(only("read", { path: "a", background: true })).toEqual({ kind: "read", path: "a", background: false });
    expect(only(`${NS}_x`, { background: true })).toMatchObject({ background: false });
  });

  it("patch: a patchText that is not a string is refused", () => {
    for (const patchText of [undefined, null, 5, ["*** Begin Patch"], { text: "x" }]) {
      expect(refusal(opencodeToolCalls("patch", { patchText }, NS)), JSON.stringify(patchText)).toContain("as a string");
    }
    expect(refusal(opencodeToolCalls("patch", { patch: "*** Begin Patch\n*** Delete File: a\n*** End Patch" }, NS))).toContain("as a string");
  });

  it("an input with odd keys or a null prototype is read like any object", () => {
    const bare = Object.assign(Object.create(null) as Record<string, unknown>, { path: "a.md" });
    expect(only("read", bare)).toEqual({ kind: "read", path: "a.md", background: false });
    // An inherited field is read like an own one, the refused ones included.
    expect(only("shell", Object.create({ command: "ls" }) as Record<string, unknown>)).toEqual({ kind: "shell", command: "ls", background: false });
    expect(refusal(opencodeToolCalls("shell", Object.create({ cwd: "/tmp", command: "ls" }), NS))).toContain("takes no `cwd`");
  });
});

describe("opencodeToolCalls: a path OpenCode reads as another machine's", () => {
  const FOREIGN = ["local:/etc/passwd", "local:~/x", "gpu:/work/a", "gpu:~", "wrk_abc:/workspace/x", "win:C:\\a", "win:C:/a", "win:\\\\server\\share", "GPU:/work/x", "a.b-c_d:/x"];
  const PLAIN = ["a.md", "/abs/a.md", "~/a.md", "./local:/x", "dir/local:/x", "C:/a", "C:\\a", "c:rel", "notes:draft.md", "2026-12-13T10:30.md", "https://example.com/x", "file:///etc/passwd", "a:b:/c", ":/x", "x:/y"];

  it("is refused on every tool that names a path", () => {
    for (const path of FOREIGN) {
      for (const [tool, input] of [
        ["read", { path }], ["write", { path, content: "" }], ["edit", { path }], ["glob", { pattern: "*", path }], ["grep", { pattern: "x", path }],
        ["patch", { patchText: `*** Begin Patch\n*** Add File: ok.txt\n+x\n*** Delete File: ${path}\n*** End Patch` }],
        ["patch", { patchText: `*** Begin Patch\n*** Update File: ok.txt\n*** Move to: ${path}\n-x\n+y\n*** End Patch` }],
      ] as const) {
        expect(refusal(opencodeToolCalls(tool, input, NS)), `${tool} ${path}`).toContain("another machine or environment");
      }
    }
  });

  it("a plain path is not", () => {
    for (const path of PLAIN.filter((p) => p !== "x:/y")) {
      expect(only("read", { path }), path).toEqual({ kind: "read", path, background: false });
      expect(only("write", { path }), path).toEqual({ kind: "write", path, background: false });
    }
    // One letter before the colon is a drive to OpenCode, never a machine.
    expect(only("read", { path: "x:/y" })).toEqual({ kind: "read", path: "x:/y", background: false });
  });
});

describe("patchPaths: the corpus", () => {
  it.each(PATCH_CORPUS)("$name", ({ text, paths, parser }) => {
    const got = patchPaths(text);
    if (paths === "refuse") {
      expect(got).toHaveProperty("refuse");
      expect(refusal(opencodeToolCalls("patch", { patchText: text }, NS))).toBe((got as { refuse: string }).refuse);
      return;
    }
    expect(got).toEqual({ paths });
    // Through the adapter: one write per path, in that order.
    expect(calls(opencodeToolCalls("patch", { patchText: text }, NS)).map((call) => (call.kind === "write" ? call.path : `not a write: ${call.kind}`))).toEqual(paths);
    // The rule: nothing the parser takes is missing.
    if (parser !== "rejects") for (const path of parser) expect(paths, `the parser's ${path}`).toContain(path);
  });

  it("the only refusals of a patch the parser accepts are an empty one", () => {
    for (const { name, paths, parser } of PATCH_CORPUS) {
      if (paths === "refuse" && parser !== "rejects") expect(parser, name).toEqual([]);
    }
  });

  it("each refusal says what is wrong", () => {
    expect(patchPaths("x")).toEqual({ refuse: "The first line of the patch must be '*** Begin Patch'." });
    expect(patchPaths("*** Begin Patch\nx")).toEqual({ refuse: "The last line of the patch must be '*** End Patch'." });
    expect(patchPaths("*** Begin Patch")).toEqual({ refuse: "The last line of the patch must be '*** End Patch'." });
    expect((patchPaths("*** Begin Patch\n*** End Patch") as { refuse: string }).refuse).toContain("names no file");
    expect((patchPaths("*** Begin Patch\n*** Update File: a\n*** Move to:\n*** End Patch") as { refuse: string }).refuse).toContain("names no destination");
    expect((patchPaths(undefined) as { refuse: string }).refuse).toContain("as a string");
  });
});

/**
 * OpenCode's own parser as the oracle. Not part of the default run: the
 * parser is not a dependency (see tests/helpers/opencode-patch-corpus.ts).
 *   OPENCODE_PATCH_PARSER=<install>/node_modules/@opencode/util/dist/patch.js npx vitest run tests/opencode-tool-call.test.ts
 */
describe.skipIf(!process.env.OPENCODE_PATCH_PARSER)("patchPaths against OpenCode's Patch.parse", () => {
  type Hunk = { type: string; path: string; movePath?: string };
  type Parsed = { _tag: "Success"; success: Hunk[] } | { _tag: "Failure" };
  const load = async () => (await import(pathToFileURL(process.env.OPENCODE_PATCH_PARSER!).href)) as { parse: (text: string) => Parsed };
  const touched = (parsed: Parsed): string[] | "rejects" =>
    parsed._tag === "Success" ? parsed.success.flatMap((hunk) => [hunk.path, ...(hunk.movePath ? [hunk.movePath] : [])]) : "rejects";

  it("the corpus's `parser` column is what the parser gives", async () => {
    const { parse } = await load();
    for (const { name, text, parser } of PATCH_CORPUS) expect(touched(parse(text)), name).toEqual(parser);
  });

  it("generated patches: every path the parser takes is in the list, and a refusal is a patch that touches nothing", async () => {
    const { parse } = await load();
    let seed = 20261213;
    const rand = (n: number) => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return seed % n; };
    const pick = <T,>(items: readonly T[]): T => items[rand(items.length)]!;
    const PATHS = ["a.txt", "dir/b c.md", "/abs/x", "~/y", "../z", "*** Add File: nested", "+plus", "tab\tin", "é/ü.md", "@@", "*** End Patch", "*** Move to: m"];
    const INDENT = ["", "", "", "", " ", "  ", "\t", "\u00a0", "\ufeff"];
    const TAIL = ["", "", "", " ", "\r", " \r", "\t"];
    const header = (text: string) => `${pick(INDENT)}${text}${pick(TAIL)}`;
    const content = () => pick([...PATHS, "", "x", "*** Delete File: in/body", "*** Update File: in/body", "*** End of File", "*** Begin Patch"]);
    const noise = () => pick([
      "*** Move to:", `*** Move to:${pick(PATHS)}`, `*** Move to: ${pick(PATHS)}`, "*** End of File", "*** Environment ID: e", "*** Add File:",
      "*** Rename File: q", "text", "", ` *** Add File: ${pick(PATHS)}`, `\t*** Delete File: ${pick(PATHS)}`, " *** Move to: ctx", "EOF", "<<EOF", "*** End Patch", "*** Begin Patch",
    ]);
    const hunk = (): string[] => {
      const kind = rand(3);
      if (kind === 0) return [header(`*** Add File: ${pick(PATHS)}`), ...Array.from({ length: 1 + rand(3) }, () => `+${content()}`)];
      if (kind === 1) return [header(`*** Delete File: ${pick(PATHS)}`)];
      return [
        header(`*** Update File: ${pick(PATHS)}`),
        ...(rand(6) === 0 ? ["*** End of File"] : []),
        ...(rand(2) === 0 ? [`*** Move to: ${pick(PATHS)}${pick(TAIL)}`] : []),
        ...(rand(2) === 0 ? [pick(["@@", `@@ ${content()}`])] : []),
        ...Array.from({ length: 1 + rand(3) }, () => `${pick(["+", "-", " "])}${content()}`),
        ...(rand(6) === 0 ? ["*** End of File"] : []),
      ];
    };
    const piece = (): string[] => (rand(7) === 0 ? [noise()] : hunk());
    let accepted = 0;
    for (let i = 0; i < 4000; i++) {
      const body = Array.from({ length: rand(5) }, piece).flat();
      if (rand(5) === 0) body.splice(rand(body.length + 1), 0, noise());
      const framed = rand(12) === 0 ? body : [header("*** Begin Patch"), ...(rand(8) === 0 ? ["*** Environment ID: e"] : []), ...body, header("*** End Patch")];
      const wrapped = rand(10) === 0 ? ["cat <<'EOF'", ...framed, "EOF"] : framed;
      const text = `${pick(["", "", "\n", "  "])}${wrapped.join(pick(["\n", "\n", "\n", "\r\n"]))}${pick(["", "", "\n", " \n"])}`;
      const theirs = touched(parse(text));
      const ours = patchPaths(text);
      if (theirs === "rejects") continue;
      if ("refuse" in ours) {
        expect(theirs, JSON.stringify(text)).toEqual([]);
        continue;
      }
      accepted++;
      for (const path of theirs) expect(ours.paths, JSON.stringify(text)).toContain(path);
    }
    // The generator must reach the parser's accepting paths, or the loop proves nothing.
    expect(accepted).toBeGreaterThan(1000);
  });
});
