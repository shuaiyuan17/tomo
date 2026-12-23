/**
 * The OpenCode side of the tool gate (`runtime/tool-gate.ts`): an OpenCode
 * tool call in, the `ToolCall`s the guards judge out. Pure: no OpenCode
 * import, no file access. Field names are `@opencode/core` 2.5.1's, read from
 * its dist. Unlike the Claude adapter:
 * - one call can be several: `patch` is one `write` per file, and `read` is
 *   judged as a read and a listing, since the path may be either;
 * - a tool not named here is refused, not passed as `other`: OpenCode offers
 *   tools Tomo has no rule for, and a release can add more;
 * - shapes OpenCode's own repair hook would rewrite after Tomo judged them
 *   are refused (a non-object input, `shell` with `cwd`, a non-boolean
 *   `background`); a `null` optional reads as absent, as the repair drops it.
 * Spellings OpenCode and the guards would read differently are refused
 * (`skill://`, `<name>:/…`, an absolute `glob` pattern). It reads the call,
 * not the disk or the session: the plugin closes the look-alike sibling a
 * missing `read` falls through to (`missingRead`), the instruction files and
 * the shell timeout; the caller keeps the session's directory and the guards'
 * the same (`cd` is refused).
 */
import type { ToolCall, ToolCallKind } from "../tool-gate.js";

/** What one OpenCode call is to the guards: the calls to judge (every one must pass), or why it may not run. */
export type OpencodeCalls = { calls: ToolCall[] } | { refuse: string };

/** The guards know Tomo's own tools by this server name (equal to `TOMO_INTERNAL_MCP_NAME`, a test holds it), whatever namespace they are registered under. */
export const HOST_TOOL_SERVER = "tomo-internal";

export interface OpencodeToolCallOptions {
  /**
   * The one `workdir` a `shell` call may name (a trailing slash aside): the
   * shell guards resolve relative paths against one directory. Absent, every
   * `workdir` is refused.
   */
  workspaceDir?: string;
}

const str = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);

const refuse = (reason: string): OpencodeCalls => ({ refuse: reason });

/**
 * One OpenCode tool call as Tomo's calls. OpenCode names a host tool
 * `<namespace>_<name>` (dots as underscores), and every tool so named is
 * presented as Tomo's own, so `hostNamespace` must be one only Tomo registers
 * under; an empty one or a {@link RESERVED_NAMESPACES} prefix gives no host
 * tools. `input` is passed by reference.
 */
export function opencodeToolCalls(
  tool: string,
  input: unknown,
  hostNamespace: string,
  options: OpencodeToolCallOptions = {},
): OpencodeCalls {
  if (typeof tool !== "string" || tool === "") return refuse("This call names no tool.");
  const hostTool = hostToolName(tool, hostNamespace);
  if (!isBuiltIn(tool) && hostTool === undefined) {
    return refuse(`The "${tool}" tool is not available in this session.`);
  }
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    return refuse(`The input of "${tool}" must be a JSON object.`);
  }
  const fields = input as Record<string, unknown>;
  const call: CallOf = (kind, background = false) => ({ name: tool, input, background, ...kind });
  if (isBuiltIn(tool)) return BUILT_IN_CALLS[tool](fields, call, options);
  return { calls: [call({ kind: "mcp", server: HOST_TOOL_SERVER, tool: hostTool! })] };
}

/** This call as one judged `kind` (its name and input kept as they came). */
type CallOf = (kind: ToolCallKind, background?: boolean) => ToolCall;

/** The OpenCode tools this adapter knows, by `name` in each tool's module (core 2.5.1 `tool/plugin/*.js`). */
type BuiltInTool = "shell" | "read" | "write" | "edit" | "patch" | "glob" | "grep" | "webfetch" | "websearch";

/** How each built-in tool's input is judged. */
const BUILT_IN_CALLS: Record<BuiltInTool, (fields: Record<string, unknown>, call: CallOf, options: OpencodeToolCallOptions) => OpencodeCalls> = {
  shell: (fields, call, options) => {
    if ("cwd" in fields) {
      return refuse("`shell` takes no `cwd`. Leave the directory out: commands run in the workspace.");
    }
    const workdir = fields.workdir;
    if (workdir !== undefined && workdir !== null && !isWorkspaceDir(workdir, options.workspaceDir)) {
      return refuse("`shell` runs in the workspace only. Leave `workdir` out, and `cd` inside the command if you need another directory.");
    }
    const background = fields.background;
    if (background !== undefined && background !== null && typeof background !== "boolean") {
      return refuse("`background` of `shell` must be true or false.");
    }
    return { calls: [call({ kind: "shell", command: str(fields.command) }, background === true)] };
  },
  read: (fields, call) => {
    const path = str(fields.path);
    if (path?.startsWith("skill://")) return refuse("Reading a `skill://` address is not available in this session.");
    // The search rules are about `list`; a file's path passes them wherever its read does.
    return foreignPath(path) ?? { calls: [call({ kind: "read", path }), call({ kind: "list", path })] };
  },
  write: (fields, call) => writeCall(fields, call),
  edit: (fields, call) => writeCall(fields, call),
  patch: (fields, call) => {
    const parsed = patchPaths(fields.patchText);
    if ("refuse" in parsed) return parsed;
    for (const path of parsed.paths) {
      const foreign = foreignPath(path);
      if (foreign) return foreign;
    }
    return { calls: parsed.paths.map((path) => call({ kind: "write", path })) };
  },
  glob: (fields, call) => {
    const path = str(fields.path);
    // OpenCode reads these two words as "no path" and searches the working
    // directory, which is not the directory the guards would judge.
    if (path === "undefined" || path === "null") return refuse("Leave `path` out of `glob` to search the working directory.");
    // OpenCode searches `path`; the guards would read an absolute pattern as
    // its own root, as Claude's Glob does, and judge the wrong directory.
    const pattern = str(fields.pattern);
    if (pattern !== undefined && /^[/~]/.test(pattern)) {
      return refuse("`glob` takes a pattern relative to `path`. Give the directory as `path` and the rest as the pattern.");
    }
    return foreignPath(path) ?? { calls: [call({ kind: "glob", pattern, path })] };
  },
  grep: (fields, call) => {
    const path = str(fields.path);
    return foreignPath(path) ?? { calls: [call({ kind: "grep", path, glob: str(fields.include) })] };
  },
  webfetch: (_fields, call) => ({ calls: [call({ kind: "other" })] }),
  websearch: (_fields, call) => ({ calls: [call({ kind: "other" })] }),
};

/** `write` and `edit`: a write to `path`. */
function writeCall(fields: Record<string, unknown>, call: CallOf): OpencodeCalls {
  const path = str(fields.path);
  return foreignPath(path) ?? { calls: [call({ kind: "write", path })] };
}

const BUILT_IN: ReadonlySet<string> = new Set(Object.keys(BUILT_IN_CALLS));
const isBuiltIn = (tool: string): tool is BuiltInTool => BUILT_IN.has(tool);

/** OpenCode's own rule for a namespace segment and for a tool name (core `tool.ts`). */
const NAME_PART = /^[A-Za-z0-9_-]+$/;

/** Prefixes of OpenCode's own tool families (`opencode_*`, `generate_*`): never tomo's namespace. */
const RESERVED_NAMESPACES: ReadonlySet<string> = new Set(["opencode", "generate"]);

/** `<namespace>_<name>` → `<name>`; undefined for any other tool, or a namespace that is reserved or OpenCode would not register. */
function hostToolName(tool: string, hostNamespace: string): string | undefined {
  if (typeof hostNamespace !== "string" || !hostNamespace.split(".").every((segment) => NAME_PART.test(segment))) return undefined;
  const spelled = hostNamespace.replaceAll(".", "_");
  if (RESERVED_NAMESPACES.has(spelled.split("_", 1)[0]!.toLowerCase())) return undefined;
  const prefix = `${spelled}_`;
  if (!tool.startsWith(prefix)) return undefined;
  const name = tool.slice(prefix.length);
  return NAME_PART.test(name) ? name : undefined;
}

function isWorkspaceDir(workdir: unknown, workspaceDir: string | undefined): boolean {
  if (typeof workdir !== "string" || workspaceDir === undefined || workspaceDir === "") return false;
  // No resolving: `a/link/..` is `a` as text and somewhere else on disk.
  const bare = (dir: string) => (dir.length > 1 ? dir.replace(/\/+$/, "") : dir);
  return bare(workdir) === bare(workspaceDir);
}

/**
 * OpenCode's `EnvironmentPath` (`local:/…`, `gpu:~/…`): with its machines
 * feature on, a path in another environment, which a guard would read as a
 * relative file name. Never a file Tomo means.
 */
const ENVIRONMENT_PATH = /^[^/\\:]{2,}:(?:\/(?!\/)|~|[A-Za-z]:[\\/]|\\)/;

function foreignPath(path: string | undefined): OpencodeCalls | undefined {
  if (path === undefined || !ENVIRONMENT_PATH.test(path)) return undefined;
  return refuse(`Not available in this session: ${JSON.stringify(path)} names a path on another machine or environment.`);
}

const PATCH_FILE_HEADERS = ["*** Add File: ", "*** Delete File: ", "*** Update File: "] as const;
const PATCH_MOVE_HEADER = "*** Move to:";

/** `Patch.parse`'s own unwrapping of a patch pasted as a shell heredoc (`@opencode/util` patch.js). */
const stripHeredoc = (text: string): string => text.match(/^(?:cat\s+)?<<(['"]?)(\w+)\1\s*\n([\s\S]*?)\n\2\s*$/)?.[3] ?? text;

/**
 * Every path OpenCode's `patch` can touch, each once in order of appearance.
 * A superset, not a second parser: every line shaped like a file header or
 * `*** Move to: ` counts, whatever the parser's state (`Patch.parse`,
 * `@opencode/util` 2.5.1), so no change to hunk delimiting can hide a path;
 * an indented context line spelling a header is judged too. Lines split on
 * `\n` only, as the parser does. A patch the parser later rejects for another
 * reason is still judged by its paths and then writes nothing.
 */
export function patchPaths(patchText: unknown): { paths: string[] } | { refuse: string } {
  if (typeof patchText !== "string") return { refuse: "`patchText` of `patch` must be the patch as a string." };
  const framed = stripHeredoc(patchText.trim()).split("\n");
  if (framed[0]?.trim() !== "*** Begin Patch") return { refuse: "The first line of the patch must be '*** Begin Patch'." };
  if (framed.at(-1)?.trim() !== "*** End Patch") return { refuse: "The last line of the patch must be '*** End Patch'." };

  const paths: string[] = [];
  const add = (path: string) => { if (!paths.includes(path)) paths.push(path); };
  for (const raw of patchText.split("\n")) {
    const line = raw.trim();
    const header = PATCH_FILE_HEADERS.find((prefix) => line.startsWith(prefix));
    if (header !== undefined) {
      add(line.slice(header.length).trim());
    } else if (line.startsWith(PATCH_MOVE_HEADER)) {
      const destination = line.slice(PATCH_MOVE_HEADER.length).trim();
      if (destination === "") return { refuse: "A `*** Move to:` line of the patch names no destination." };
      add(destination);
    }
  }
  if (paths.length === 0) return { refuse: "The patch names no file: it needs an `*** Add File:`, `*** Update File:` or `*** Delete File:` line." };
  return { paths };
}
