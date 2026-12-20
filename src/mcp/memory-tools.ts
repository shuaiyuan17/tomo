import { defineTool } from "./define-tool.js";
import type { RuntimeTool } from "../runtime/types.js";
import { z } from "zod";
import { CONTENT_FILE_REFUSAL, LIST_MAX_ENTRIES, MemoryStore, MemoryToolError, SUBSESSION_WRITE_FOLDER, type MemoryAccess } from "../memory/store.js";
import { CONTENT_FILE_MAX_BYTES } from "../memory/content-file.js";
import { permissionActionSummary } from "../permissions/broker.js";
import type { AskOwner, ToolText } from "./subsession-tools.js";

export const MEMORY_READ_TOOL_NAMES = ["memory_list", "memory_read", "memory_search"] as const;
export const MEMORY_WRITE_TOOL_NAMES = ["memory_write", "memory_str_replace", "memory_append", "memory_move", "memory_delete"] as const;
export const MEMORY_TOOL_NAMES = [...MEMORY_READ_TOOL_NAMES, ...MEMORY_WRITE_TOOL_NAMES] as const;

/**
 * Every memory tool is loaded with the prompt, never deferred behind tool
 * search: a deferred tool's schema is unseen until it is looked up, and the
 * model would guess the parameter names (`old_str` for `old`, a missing
 * `if_version` or `create`) on first use. The eight schemas are about 5.3 KB
 * of JSON, roughly 1.5k tokens a turn, almost all in the cached prefix.
 */
const tool: typeof defineTool = (name, description, schema, handler, extras) =>
  defineTool(name, description, schema, handler, { ...extras, alwaysLoad: true });

/**
 * The memory tools, on the `tomo-internal` server: the one way the agent
 * writes `memory/**\/*.md` (the store guard refuses the file tools there).
 *
 * `access` is resolved per call, like the people and todo tools' scope: a
 * summoned group's turn runs on the owner's dm: session, so the session key
 * alone would hand the group the owner's reach. The rules themselves live in
 * `MemoryStore`; these handlers only translate.
 *
 * `readOnly`: only the three reading tools (a group-scoped sub-session).
 * `subsession`: the reading tools plus memory_write and memory_append, told
 * they write under projects/ only (the store holds them to it).
 */
export function buildMemoryTools(deps: MemoryToolDeps): RuntimeTool[] {
  const reads = memoryReadTools(deps);
  if (deps.readOnly) return reads;

  const write = memoryWriter(deps);
  const sub = deps.subsession === true;
  const writeTool = memoryWriteTool(deps, write, sub);
  const append = memoryAppendTool(deps, write, sub);
  if (sub) return [...reads, writeTool, append];

  return [
    ...reads,
    writeTool,
    memoryStrReplaceTool(deps, write),
    append,
    memoryMoveTool(deps, write),
    memoryDeleteTool(deps, write),
  ];
}

interface MemoryToolDeps {
  store: () => MemoryStore;
  access: () => MemoryAccess;
  readOnly?: boolean;
  subsession?: boolean;
  /**
   * A group turn's write outside its own folder: ask the owner (in the group)
   * to let this one call through. `run` makes it with their leave. Resolves to
   * what the tool returns now, or undefined when nobody can be asked (the
   * refusal stands).
   */
  askOwner?: AskOwner;
}

type MemoryWrite = (name: string, describe: { summary: string; detail?: string }, paths: unknown[], fn: (access: MemoryAccess) => string) => Promise<ToolText>;

const ok = (text: string) => ({ content: [{ type: "text" as const, text }] });
const failed = (name: string, err: MemoryToolError) => ({ content: [{ type: "text" as const, text: `${name} failed: ${err.message}` }], isError: true });
const run = (name: string, fn: () => string) => {
  try {
    return ok(fn());
  } catch (err) {
    if (err instanceof MemoryToolError) return failed(name, err);
    throw err;
  }
};

/**
 * A write: as `run`, except that a group turn's write outside its folder
 * becomes a request to the owner. Allowed, it runs with the access the turn
 * had when it asked, plus leave for this one write (never private/, another
 * group's folder, or MEMORY.md: the store still refuses those).
 */
function memoryWriter(deps: MemoryToolDeps): MemoryWrite {
  return async (name, describe, paths, fn) => {
    const access = deps.access();
    try {
      return ok(fn(access));
    } catch (err) {
      if (!(err instanceof MemoryToolError)) throw err;
      if (err.code === "outside_group" && deps.askOwner) {
        const allowed: MemoryAccess = { ...access, outsideGroupAllowed: true };
        // Asked only when, allowed, it could run: every path (a move's destination too) passes the store's other rules.
        try { deps.store().checkWritable(allowed, paths); } catch (e) {
          if (e instanceof MemoryToolError) return failed(name, e);
          throw e;
        }
        const asked = await deps.askOwner({ tool: name, ...describe }, async () => {
          try { return fn(allowed); } catch (e) {
            if (e instanceof MemoryToolError) return `${name} failed: ${e.message}`;
            throw e;
          }
        });
        if (asked) return asked;
      }
      return failed(name, err);
    }
  };
}

// The detail starts with the path exactly as given (the summary is one line, whitespace collapsed).
const writeSummary = (tool: string, path: string, detail?: string) => ({ summary: permissionActionSummary("memoryWrite", { path, tool }), detail: detail !== undefined ? `${path}\n\n${detail}` : path });

function memoryReadTools(deps: MemoryToolDeps): RuntimeTool[] {
  return [
    tool(
      "memory_list",
      'List memory files with their description and version. `prefix` narrows to a folder, e.g. "private/work/". It also shows what the Memory files list folds, and journal/ and archive/ folders.',
      {
        prefix: z.string().optional().describe('A folder relative to memory/, e.g. "work/" or "private/journal/". Omit for every listed file.'),
      },
      async ({ prefix }) => run("memory_list", () => {
        const { entries, truncated, unlisted } = deps.store().list(deps.access(), prefix);
        const shown = entries.slice(0, LIST_MAX_ENTRIES);
        const lines = shown.map((e) => `- ${e.path} — ${e.description ?? "⚠ no description yet: add one next time you touch this file"} (version ${e.version})`);
        if (!lines.length) lines.push(prefix ? `(no memory files under ${prefix})` : "(no topic files yet)");
        if (entries.length > shown.length) lines.push(`(${entries.length - shown.length} more not shown: pass a narrower prefix)`);
        if (unlisted) lines.push(`(${unlisted} more under journal/ and archive/ folders: pass their folder as prefix)`);
        if (truncated) lines.push("(the scan stopped early: pass a prefix to see the rest)");
        return lines.join("\n");
      }),
      { searchHint: "memory list files folders descriptions versions" },
    ),
    tool(
      "memory_read",
      'Read one memory file. Returns its content and version. `path` is relative to memory/, e.g. "private/travel.md". For a long file, `offset` and `limit` read a range of lines.',
      {
        path: z.string().describe('Relative to memory/, e.g. "travel.md".'),
        offset: z.number().int().min(1).optional().describe("First line to read (1-based)."),
        limit: z.number().int().min(1).optional().describe("How many lines to read (default 2000)."),
      },
      async ({ path, offset, limit }) => run("memory_read", () => deps.store().read(deps.access(), path, offset, limit)),
      { searchHint: "memory read file content version" },
    ),
    tool(
      "memory_search",
      "Find lines in memory files that match `query` (case-insensitive). Lines holding it as typed come first, inside a longer word too; a query without spaces returns only those when there are any. Otherwise it is scored like recall_conversation: whole words in any order, rarer words count more, Chinese and Japanese by two-character pieces. Returns up to 50 matches as path, line number and the line. Files under journal/ are left out unless `include_journal` is true. Use it before you add a fact, and to find every copy of a value you are correcting (search the exact value).",
      {
        query: z.string().min(1).max(200).describe("A few distinctive words, or the exact value to find."),
        include_journal: z.boolean().optional().describe("Also search journal/ folders (default false)."),
      },
      async ({ query, include_journal }) => run("memory_search", () => {
        const { hits, truncated } = deps.store().search(deps.access(), query, { journal: include_journal === true });
        if (!hits.length) return truncated ? `No match for "${query}" in the part searched (the search stopped early).` : `No match for "${query}".`;
        const lines = hits.map((h) => `${h.path}:${h.line}: ${h.text}`);
        if (truncated) lines.push(`(showing the best ${hits.length}; more lines matched or the time limit was hit: search for something more specific)`);
        return lines.join("\n");
      }),
      { searchHint: "memory search find text copies grep facts" },
    ),
  ];
}

/** What memory_write and memory_append tell a sub-session about where it writes. */
function subNoteFor(sub: boolean): string {
  return sub
    ? ` You are a sub-session: you write only under ${SUBSESSION_WRITE_FOLDER}/ (not MEMORY.md, private/ or other folders), what you write is marked with your task id, and nothing private goes there (it is shared with group chats).`
    : "";
}

function memoryWriteTool(deps: MemoryToolDeps, write: MemoryWrite, sub: boolean): RuntimeTool {
  const subNote = subNoteFor(sub);
  return tool(
    "memory_write",
    `Create a memory file or replace it whole. \`if_version\`: "new" to create, else the version from your last read; if the file changed since, you get its new version: read it again and retry. The replaced content is kept for 30 days. Files need frontmatter with a \`description:\` (one line, at most 200 characters) that says when to read them. Give the text as \`content\`, or for a long file write it to a file under the workspace's tmp/ folder first and pass that file's absolute path as \`content_file\` (exactly one of the two).${sub ? "" : " People records go through upsert_person."}${subNote}`,
    {
      path: z.string().describe(sub ? `Relative to memory/, under ${SUBSESSION_WRITE_FOLDER}/, e.g. "${SUBSESSION_WRITE_FOLDER}/tomo-notes.md".` : 'Relative to memory/, e.g. "travel.md".'),
      content: z.string().optional().describe("The whole new content of the file. Omit when you give content_file."),
      content_file: z.string().optional().describe(`Instead of content: the absolute path of a file holding the whole new content, in the workspace's tmp/ folder (or another folder the owner allowed). UTF-8 text, at most ${CONTENT_FILE_MAX_BYTES / 1024} KB. Not on a turn a group is part of.`),
      if_version: z.string().min(1).describe('"new" to create the file; otherwise the version memory_read or memory_list gave you.'),
    },
    async ({ path, content, content_file, if_version }) => {
      if ((content === undefined) === (content_file === undefined)) {
        return failed("memory_write", new MemoryToolError("Give exactly one of content (the text) and content_file (an absolute path to a file holding it)."));
      }
      // A group turn never loads content from a file; refused before anything is asked.
      if (content_file !== undefined && deps.access().privateBarred) return failed("memory_write", new MemoryToolError(CONTENT_FILE_REFUSAL));
      return write("memory_write", writeSummary("memory_write", path, content), [path],
        (access) => deps.store().writeFile(access, path, content ?? { file: content_file! }, if_version));
    },
    { searchHint: "memory write create replace save file remember" },
  );
}

function memoryAppendTool(deps: MemoryToolDeps, write: MemoryWrite, sub: boolean): RuntimeTool {
  const subNote = subNoteFor(sub);
  return tool(
    "memory_append",
    `Add text at the end of a memory file, on a new line. \`create: true\` makes a new file, only under a journal/ folder (create anything else with memory_write). Only for something the file doesn't hold yet; ${sub ? "to change a line, replace the file with memory_write." : "to change a line, use memory_str_replace."}${subNote}`,
    {
      path: z.string().describe(sub ? `Relative to memory/, under ${SUBSESSION_WRITE_FOLDER}/, e.g. "${SUBSESSION_WRITE_FOLDER}/tomo-notes.md".` : 'Relative to memory/, e.g. "private/journal/2026-11-27.md".'),
      content: z.string().min(1).describe("The text to add."),
      create: z.boolean().optional().describe("Create the file if it doesn't exist; only under a journal/ folder."),
    },
    async ({ path, content, create }) => write("memory_append", writeSummary("memory_append", path, content), [path], (access) => deps.store().append(access, path, content, create === true)),
    { searchHint: "memory append add line journal note" },
  );
}

function memoryStrReplaceTool(deps: MemoryToolDeps, write: MemoryWrite): RuntimeTool {
  return tool(
    "memory_str_replace",
    "Change one part of a memory file. `old` must appear exactly once; widen it with nearby text until it does. An empty `new` deletes it. Use this for a correction, so the old line is replaced rather than kept beside the new one.",
    {
      path: z.string().describe('Relative to memory/, e.g. "MEMORY.md".'),
      old: z.string().min(1).describe("The exact text to replace; must appear exactly once."),
      new: z.string().describe("What replaces it. Empty deletes it."),
    },
    async (args) => write("memory_str_replace", writeSummary("memory_str_replace", args.path, `- ${args.old}\n+ ${args.new}`), [args.path],
      (access) => deps.store().strReplace(access, args.path, args.old, args.new)),
    { searchHint: "memory edit replace correct update line fix" },
  );
}

function memoryMoveTool(deps: MemoryToolDeps, write: MemoryWrite): RuntimeTool {
  return tool(
    "memory_move",
    "Rename or move a memory file, e.g. into archive/ or into a subfolder. Refused if the destination exists. MEMORY.md files and people records can't be moved.",
    {
      from: z.string().describe("Current path, relative to memory/."),
      to: z.string().describe("New path, relative to memory/."),
    },
    async ({ from, to }) => write("memory_move", { summary: permissionActionSummary("memoryMove", { from, to }), detail: `${from}\n→\n${to}` }, [from, to], (access) => deps.store().move(access, from, to)),
    { searchHint: "memory move rename archive folder" },
  );
}

function memoryDeleteTool(deps: MemoryToolDeps, write: MemoryWrite): RuntimeTool {
  return tool(
    "memory_delete",
    "Delete a memory file: when the owner asks you to forget its subject, or everything in it has moved elsewhere. `if_version` as for memory_write. The deleted content is kept for 30 days in Tomo's own data, outside memory; say so when the owner asked you to forget it.",
    {
      path: z.string().describe("Relative to memory/."),
      if_version: z.string().min(1).describe("The version memory_read or memory_list gave you."),
    },
    async ({ path, if_version }) => write("memory_delete", writeSummary("memory_delete", path), [path], (access) => deps.store().delete(access, path, if_version)),
    { searchHint: "memory delete remove forget file" },
  );
}
