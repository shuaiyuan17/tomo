/**
 * The OpenCode side of the tool gate (`runtime/tool-gate.ts`): an OpenCode
 * tool call in, the `ToolCall`s the guards judge out. Pure: no OpenCode
 * import, no file access, nothing from src/agent. Written against
 * `@opencode/core` 2.5.1 (each tool's `Input` schema, `@opencode/util`'s
 * patch parser, the `opencode.tool.input.repair` plugin); the field names
 * below are that version's, read from its dist, not from its docs.
 *
 * It differs from the Claude adapter (`agent/claude-tool-call.ts`) in three
 * ways, each because of what OpenCode does with a call:
 *
 * ONE CALL CAN BE SEVERAL. `patch` carries any number of files in one text,
 * so the answer is a list, one `write` per file the patch names. `read` is
 * two: it reads a file or lists a directory, whichever the path turns out to
 * be, so it is judged as both.
 *
 * REFUSE BY DEFAULT. A tool this table does not name is refused, not passed
 * as `other`: OpenCode offers tools tomo has no rule for (Code Mode's
 * `execute`, `subagent`, `question`, `skill`, `cd`, the `opencode_*` family),
 * and a new release can add more.
 *
 * A MALFORMED CALL IS NOT ALWAYS LEFT TO THE GUARDS. The rule of the seam
 * holds: nothing is coerced, and a string field of another type gives the
 * call with that field undefined (OpenCode's schema then rejects the call).
 * But OpenCode repairs some malformed inputs itself, in a hook of the same
 * event as tomo's, so a call judged before that repair could run as something
 * else. Those shapes are refused here, whichever hook runs first:
 * - an input that is not an object (a JSON string is parsed into one);
 * - `shell` with `cwd` (renamed to `workdir`);
 * - `shell` with a `background` that is not a boolean (`"true"` becomes true).
 * A `null` optional field is dropped by the repair, so it reads as absent.
 *
 * Paths are passed as spelled, with refusals for a spelling OpenCode and the
 * guards would read differently: a `skill://` address (`read`); `<name>:/…`,
 * which names another machine or environment when that feature is on; for
 * `glob`, an absolute pattern and the two words it takes for "no path".
 *
 * WHAT THIS CANNOT SEE, and whoever calls it must close before a session
 * whose guards protect single files by name runs on OpenCode: it reads the
 * call, not the disk. When the file a `read` names does not exist, OpenCode
 * reads the one sibling whose name differs only in look-alike characters (a
 * curly for a straight apostrophe; `alternatePath` in its read tool), and its
 * "file not found" answer lists similar names from that directory. The guards
 * are asked about the path as spelled. A guard over a whole directory is not
 * affected (the sibling is in the same one); a guard over one file is. The
 * plugin refuses a `read` of a missing path before it runs (`missingRead`,
 * plugin.ts), which is what closes this for the sessions on OpenCode, group
 * sessions included; what that look leaves open is written there.
 * It does not know the session either: OpenCode resolves a relative path
 * against the session's working directory, the guards against the one they
 * were built with. The caller keeps the two the same (`cd` is refused here,
 * which keeps a session where it started, not where it should have started).
 * After a successful `read`, OpenCode also looks for `AGENTS.md` /
 * `CLAUDE.md` in the directories above the file and puts what it finds into
 * the session as instructions: files no call named and no guard was asked
 * about. The caller switches that off or strips it.
 * And it reads the call, not what becomes of it: a `shell` command still
 * running when its `timeout` ends (two minutes by default) is moved to the
 * background by OpenCode, whatever `background` said. `background` on the
 * call is the flag only.
 */
import type { ToolCall, ToolCallKind } from "../tool-gate.js";

/** What one OpenCode call is to the guards: the calls to judge (every one must pass), or why it may not run. */
export type OpencodeCalls = { calls: ToolCall[] } | { refuse: string };

/**
 * The `server` of a host tool's call. The guards know tomo's own tools by
 * this name (`TOMO_INTERNAL_MCP_NAME`, src/mcp/internal-server.ts; a test
 * holds the two equal), whatever namespace the tools are registered under.
 */
export const HOST_TOOL_SERVER = "tomo-internal";

export interface OpencodeToolCallOptions {
  /**
   * The one directory a `shell` call may name as `workdir`, spelled exactly
   * this way (a trailing slash aside). The shell guards resolve a command's
   * relative paths against one directory, so a call that starts anywhere else
   * is refused; without this option every `workdir` is.
   */
  workspaceDir?: string;
}

const str = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);

const refuse = (reason: string): OpencodeCalls => ({ refuse: reason });

/**
 * One OpenCode tool call (`event.tool`, `event.input` of `tool.execute.before`)
 * as tomo's calls. `hostNamespace` is the namespace tomo's own tools are
 * registered under: OpenCode names such a tool `<namespace>_<name>`, with the
 * dots of the namespace as underscores. EVERY tool so named is presented to
 * the guards as tomo's own, so the caller passes a namespace it alone
 * registers tools under; an empty one, or one of OpenCode's own prefixes
 * ({@link RESERVED_NAMESPACES}), gives no host tools at all. `name` and `input` are on every call
 * verbatim, `input` by reference.
 */
export function opencodeToolCalls(
  tool: string,
  input: unknown,
  hostNamespace: string,
  options: OpencodeToolCallOptions = {},
): OpencodeCalls {
  if (typeof tool !== "string" || tool === "") return refuse("This call names no tool.");
  const hostTool = hostToolName(tool, hostNamespace);
  if (!BUILT_IN.has(tool) && hostTool === undefined) {
    return refuse(`The "${tool}" tool is not available in this session.`);
  }
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    return refuse(`The input of "${tool}" must be a JSON object.`);
  }
  const fields = input as Record<string, unknown>;
  const call = (kind: ToolCallKind, background = false): ToolCall => ({ name: tool, input, background, ...kind });
  const one = (kind: ToolCallKind, background = false): OpencodeCalls => ({ calls: [call(kind, background)] });

  switch (tool) {
    case "shell": {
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
      return one({ kind: "shell", command: str(fields.command) }, background === true);
    }
    case "read": {
      const path = str(fields.path);
      if (path?.startsWith("skill://")) return refuse("Reading a `skill://` address is not available in this session.");
      // OpenCode's `read` of a directory answers with its entries, so the one
      // call is judged as a read AND as a listing of the same path: the
      // search rules (a root at, inside or above a barred directory) are
      // about `list`, and a file's path passes them wherever its read does.
      return foreignPath(path) ?? { calls: [call({ kind: "read", path }), call({ kind: "list", path })] };
    }
    case "write":
    case "edit": {
      const path = str(fields.path);
      return foreignPath(path) ?? one({ kind: "write", path });
    }
    case "patch": {
      const parsed = patchPaths(fields.patchText);
      if ("refuse" in parsed) return parsed;
      for (const path of parsed.paths) {
        const foreign = foreignPath(path);
        if (foreign) return foreign;
      }
      return { calls: parsed.paths.map((path) => call({ kind: "write", path })) };
    }
    case "glob": {
      const path = str(fields.path);
      // OpenCode reads these two words as "no path" and searches the working
      // directory, which is not the directory the guards would judge.
      if (path === "undefined" || path === "null") return refuse("Leave `path` out of `glob` to search the working directory.");
      // OpenCode always searches `path` and matches the pattern under it. The
      // search guards read an absolute pattern the way Claude's Glob does, as
      // its own root IN PLACE OF `path`, so they would judge a directory that
      // is not the one searched.
      const pattern = str(fields.pattern);
      if (pattern !== undefined && /^[/~]/.test(pattern)) {
        return refuse("`glob` takes a pattern relative to `path`. Give the directory as `path` and the rest as the pattern.");
      }
      return foreignPath(path) ?? one({ kind: "glob", pattern, path });
    }
    case "grep": {
      const path = str(fields.path);
      return foreignPath(path) ?? one({ kind: "grep", path, glob: str(fields.include) });
    }
    case "webfetch":
    case "websearch":
      return one({ kind: "other" });
  }
  return one({ kind: "mcp", server: HOST_TOOL_SERVER, tool: hostTool! });
}

/** The OpenCode tools this adapter knows, by `name` in each tool's module (core 2.5.1 `tool/plugin/*.js`). */
const BUILT_IN: ReadonlySet<string> = new Set(["shell", "read", "write", "edit", "patch", "glob", "grep", "webfetch", "websearch"]);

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
 * `<prefix>:<rooted path>` as OpenCode's `EnvironmentPath` reads it: a prefix
 * of two or more characters with no separator, then `/x` (not `//`, a URL),
 * `~`, a drive or a backslash. With its machines feature on that is a path in
 * another environment (`local:/…`, `gpu:~/…`, `wrk_…:/…`); a guard would read
 * it as a relative file name. Never a file tomo means, so it is refused.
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
 * Every path OpenCode's `patch` tool can touch for this text, in order of
 * first appearance, each once: the file of every `Add File`, `Delete File`
 * and `Update File` header and the destination of every `Move to`.
 *
 * It is a SUPERSET by construction, not a second parser. `Patch.parse`
 * (`@opencode/util` 2.5.1, patch.js) takes a hunk's path only from a line
 * whose trimmed text starts with one of the three file headers, and a move
 * destination only from a line that starts with `*** Move to: `; the path is
 * the rest of that line, trimmed. Whether such a line is a header or part of
 * a hunk's body depends on the parser's state, which this does not track: it
 * takes EVERY line of the text that has one of those shapes. So no change to
 * how hunks are delimited can make the parser see a path this misses; the
 * cost is that an indented context line spelling a header (` *** Add File:
 * x` inside an update) is judged as a file too. A body line as the grammar
 * writes it starts with `+` or `-` and is not taken.
 *
 * Lines are split as the parser splits them (on `\n` only; a `\r` at the end
 * goes with the trim). The whole text is scanned, not the text inside a
 * heredoc wrapper, so the list does not rest on unwrapping it the way the
 * parser does. (The wrapper's own lines cannot spell a header, so this
 * changes no answer today; no test can tell the two apart.)
 *
 * Refused: a text that is not a string; one without the `*** Begin Patch` /
 * `*** End Patch` lines (the parser's own first check, so the model reads the
 * same correction); one that names no file; a `Move to` with no destination.
 * A patch the parser rejects for another reason still gives its paths: it is
 * judged by them and then fails in OpenCode, which writes nothing.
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
