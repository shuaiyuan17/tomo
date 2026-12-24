import { constants } from "node:fs";
import { open, realpath, type FileHandle } from "node:fs/promises";
import { createHash } from "node:crypto";
import { join, sep } from "node:path";
import { callTitle, PAGE_BYTES, readLine, readWindow, type ToolRedaction } from "./subagent-reader.js";
import { isSidechainLine, mayHoldToolBlocks, reportUnreadable, SDK_SESSION_ID, sessionTranscriptFile, todoList, turnStart, type Problem } from "./sdk-transcript.js";
import { redactDescription, redactText, redactToolInput } from "./redact-command.js";
import { isPrivateMemoryAccess } from "../agent/private-memory-access.js";
import { isMemoryCheckTool } from "../agent/tool-summary.js";
import type { CallItem, SessionTools, SubagentItem } from "./protocol.js";
import type { ToolPicture } from "./tool-images.js";
import { failureReason, toolOutcome } from "./activity.js";
import { activityTitle, toolLineText, type ActivityT } from "./tool-line.js";
import { ownerT } from "../i18n/index.js";

type TurnStart = NonNullable<SessionTools["turns"]>[number];

/**
 * Tool calls of a conversation's current SDK transcript for the chat to show
 * inline, every input and output redacted. `from` scans back until that time
 * (at most MAX_SCAN_BYTES); `after` reads lines appended since an earlier
 * answer's offset, and a stale `transcript` token or offset means read again
 * with `from`.
 */
const MAX_SCAN_BYTES = 16 * 1024 * 1024;
/** Tool and result items in one answer; the newest are kept. */
const MAX_TOOL_ITEMS = 800;
/** How far back an `after` read looks for the calls of results it got without them. */
const PAIR_LOOKBACK_BYTES = 2 * 1024 * 1024;
/** A running call's title, a sentence's own words included. */
const MAX_TITLE = 200;
export const PRIVATE_HIDDEN = "[private memory content hidden]";
export const UNPAIRED_HIDDEN = "(output hidden — call not in view)";

/** `owner`: the owner's DM, nothing withheld (secrets still redacted). Every other conversation keeps the withholding. */
export interface PrivateScope { workspaceDir?: string; owner?: boolean; /** The pictures kept of a call's result (tool-images.ts). */ pictures?: PicturesOf }
type PicturesOf = (toolUseId: string) => ToolPicture[];
function redaction(scope: PrivateScope): ToolRedaction {
  // The memory check's two tools are withheld even in the owner's own chat:
  // their input keeps the outcome only, their output is hidden (stricter
  // than a private memory_read, as in the daemon log).
  if (scope.owner) {
    return {
      input: (input, name) => isMemoryCheckTool(name) ? keptFields(input, name) : redactToolInput(input),
      output: redactText,
      reachesPrivate: (name) => isMemoryCheckTool(name),
      activities: true,
    };
  }
  const ctx = scope.workspaceDir
    ? { cwd: scope.workspaceDir, memoryDir: join(scope.workspaceDir, "memory"), privateDir: join(scope.workspaceDir, "memory", "private") }
    : undefined;
  // No workspace known: any mention of memory/private withholds (fail closed).
  const reaches = (name: string, input: Record<string, unknown>) =>
    isMemoryTool(name) || (ctx ? isPrivateMemoryAccess(name, input, ctx) : false) || /memory[/\\]private/i.test(JSON.stringify(input));
  return {
    // A file/search tool aimed at memory/private shows its name and its
    // (redacted) path only: no old_string/new_string/content/pattern body,
    // and so no body in its summary either.
    input: (input, name) => PATH_TOOLS[name] && reaches(name, input) ? keptFields(input, name) : redactToolInput(input),
    output: redactText,
    // Bash by its words: best effort, defence in depth for an owner-only UI.
    reachesPrivate: reaches,
    activities: true,
  };
}

/**
 * A running call's line as the owner's own chat shows it (nothing withheld but secrets and the memory check's
 * findings), in the owner's language. Undefined when the chat has no line that says more than the tool's name.
 */
export function ownerToolTitle(name: string, input: Record<string, unknown> = {}): string | undefined {
  // The to-do list is a panel in the chat, not a line.
  if (todoList(name, input)) return undefined;
  const { summary, prose, activity } = callTitle(name, input, redaction({ owner: true }));
  const sentence = activity && activityTitle(activity, undefined, ownerT("activity") as unknown as ActivityT);
  // Masked again: what escapes had split is whole only now.
  const line = redactDescription(toolLineText({ name, summary, ...(prose ? { prose } : {}) }, sentence));
  if (!line || line === name) return undefined;
  return line.length > MAX_TITLE ? `${line.slice(0, MAX_TITLE - 1).replace(/[\ud800-\udbff]$/, "")}…` : line;
}

/** A path-addressed tool's input reduced to the fields PATH_TOOLS keeps (redacted). */
function keptFields(input: Record<string, unknown>, name: string): Record<string, unknown> {
  return redactToolInput(Object.fromEntries((PATH_TOOLS[name] ?? []).flatMap((key) => typeof input[key] === "string" ? [[key, input[key]]] : []))) as Record<string, unknown>;
}

/** Path-addressed tools, and the input fields kept (redacted) when one reaches memory/private. */
const PATH_TOOLS: Record<string, readonly string[]> = {
  Read: ["file_path"], Edit: ["file_path"], Write: ["file_path"], MultiEdit: ["file_path"],
  NotebookEdit: ["notebook_path"], Grep: ["path"], Glob: ["path"],
  ...Object.fromEntries(["memory_write", "memory_str_replace", "memory_append", "memory_delete", "memory_read"].map((tool) => [`mcp__tomo-internal__${tool}`, ["path"]])),
  "mcp__tomo-internal__memory_move": ["from", "to"], "mcp__tomo-internal__memory_list": ["prefix"],
  // A search's query keeps nothing: the words searched for can be the private thing itself.
  "mcp__tomo-internal__memory_search": [],
  // The memory check's tools (memory/close.ts): the list has no input; a
  // resolve keeps its outcome, never its note (what a finding said).
  "mcp__tomo-internal__memory_check_list": [],
  "mcp__tomo-internal__memory_check_resolve": ["outcome"],
};

/**
 * In a group, every memory call counts as reaching private: whether a path did
 * can hinge on a link that changes later, and judging at read time could show
 * what a group call wrote.
 */
const isMemoryTool = (name: string) => /^mcp__tomo-internal__memory_/.test(name);

export class SessionToolsError extends Error {
  constructor(readonly code: "invalid_cursor" | "transcript_reset") { super(code); }
}

/** A short, stable name for one SDK transcript (the id itself stays server-side). */
export function transcriptToken(sdkSessionId: string): string {
  return createHash("sha256").update(sdkSessionId).digest("base64url").slice(0, 16);
}

/** Only the tool calls and results of one main-conversation line (no sidechains, no text, no thinking). */
export function toolItemsFromLine(text: string, offset: number, scope: PrivateScope = {}): SubagentItem[] {
  return toolLine(text, offset, scope).items;
}

/** Plus what the parser did not recognise; only lines that can hold a tool block are parsed. */
function toolLine(text: string, offset: number, scope: PrivateScope): { items: SubagentItem[]; problems: Problem[] } {
  if (!mayHoldToolBlocks(text) || isSidechainLine(text)) return { items: [], problems: [] };
  const { items, problems } = readLine(text, offset, redaction(scope));
  return { items: items.filter((item) => isCallItem(item) || item.kind === "result"), problems };
}

/** A call as the chat counts and keeps them: an ordinary call or a parsed TodoWrite list. */
function isCallItem(item: SubagentItem): item is CallItem { return item.kind === "tool" || item.kind === "todos"; }

/** A call a result is paired with: did it reach memory/private, and which tool it was. */
export interface KnownCall { private: boolean; name: string }
const knownCall = (item: CallItem): KnownCall => ({ private: item.kind === "tool" && item.privateOutput === true, name: item.kind === "tool" ? item.name : "TodoWrite" });

/**
 * On the server, before sending: a call that reached memory/private has its
 * output replaced whole; a result with no known call is hidden. `owner`:
 * nothing withheld. `known`: calls from an `after` read's look-back. Tomo's
 * own tools also get `outcome` or `reason` (activity.ts). `pictures` is asked
 * only for a result that is shown, so a withheld one never names its pictures.
 */
export function pairOutputs(items: SubagentItem[], known: ReadonlyMap<string, KnownCall> = new Map(), owner = false, pictures?: PicturesOf): SubagentItem[] {
  const calls = new Map(known);
  for (const item of items) if (isCallItem(item)) calls.set(item.toolUseId, knownCall(item));
  return items.map((item) => {
    if (item.kind === "tool") { const rest = { ...item }; delete rest.privateOutput; return rest; }
    if (item.kind !== "result") return item;
    const call = calls.get(item.toolUseId);
    // The owner's chat: everything but what the memory check's tools returned.
    if (owner && call?.private) {
      const hidden = { ...item };
      delete hidden.images;
      delete hidden.sources;
      return { ...hidden, output: PRIVATE_HIDDEN, truncated: false };
    }
    if (owner) return withPictures(call ? withOutcome(item, call.name) : item, pictures);
    // A withheld output is replaced whole: not even how many images or links it held.
    const rest = { ...item };
    delete rest.images;
    delete rest.sources;
    if (call === undefined) return { ...rest, output: UNPAIRED_HIDDEN, truncated: false };
    return call.private ? { ...rest, output: PRIVATE_HIDDEN, truncated: false } : withPictures(withOutcome(item, call.name), pictures);
  });
}

/** What pruning leaves in place of a result (lcm/prune-tools.ts). */
const PRUNED = /^\[pruned — [^\]\n]*\]$/;

function withPictures(item: ResultItem, of: PicturesOf | undefined): SubagentItem {
  const pictures = of?.(item.toolUseId) ?? [];
  if (!pictures.length) return item;
  // Pruned since: the picture says more than the note standing for it.
  return { ...item, pictures, ...(PRUNED.test(item.output) ? { output: "" } : {}) };
}

type ResultItem = Extract<SubagentItem, { kind: "result" }>;
function withOutcome(item: ResultItem, name: string): ResultItem {
  if (item.isError) { const reason = failureReason(name, item.output); return reason ? { ...item, reason } : item; }
  const outcome = toolOutcome(name, item.output);
  return outcome ? { ...item, outcome } : item;
}

const EMPTY: SessionTools = { items: [], end: 0, transcript: "", complete: true };

export async function readSessionTools(sdkSessionsDir: string, sdkSessionId: string | undefined,
  query: { from?: number; after?: number; transcript?: string }, scope: PrivateScope = {}): Promise<SessionTools> {
  for (const value of [query.from, query.after]) {
    if (value !== undefined && (!Number.isSafeInteger(value) || value < 0)) throw new SessionToolsError("invalid_cursor");
  }
  if (!sdkSessionId || !SDK_SESSION_ID.test(sdkSessionId)) {
    if (query.after !== undefined && query.transcript) throw new SessionToolsError("transcript_reset");
    return EMPTY;
  }
  const token = transcriptToken(sdkSessionId);
  if (query.after !== undefined && query.transcript !== token) throw new SessionToolsError("transcript_reset");
  let root: string;
  try { root = await realpath(sdkSessionsDir); } catch { return EMPTY; }
  const path = sessionTranscriptFile(root, sdkSessionId)!;
  const fd = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => undefined);
  if (!fd) {
    if (query.after !== undefined) throw new SessionToolsError("transcript_reset");
    return { ...EMPTY, transcript: token };
  }
  try {
    if (!(await realpath(path)).startsWith(root + sep)) return EMPTY;
    const stat = await fd.stat();
    if (!stat.isFile()) return EMPTY;
    const lines = new ToolLines(path, scope);
    const read = query.after !== undefined ? await readAfter(fd, stat.size, query.after, lines, scope) : await readLatest(fd, stat.size, query.from ?? 0, lines, scope);
    return { items: read.items, end: read.end, transcript: token, complete: read.complete, ...lines.turns(), ...lines.flagged() };
  } finally { await fd.close(); }
}

/**
 * Reads lines into tool items, keeping count of those the parser did not
 * recognise: counted in the answer (the chat notes it) and logged once per
 * transcript.
 */
class ToolLines {
  private readonly problems: Problem[] = [];
  private unreadable = 0;
  private readonly starts: TurnStart[] = [];

  constructor(private readonly path: string, private readonly scope: PrivateScope) {}

  read(line: { text: string; offset: number }): SubagentItem[] {
    const start = turnStart(line.text);
    if (start) this.starts.push({ id: start.id ?? `@${line.offset}`, offset: line.offset, at: start.at });
    const result = toolLine(line.text, line.offset, this.scope);
    if (result.problems.length) { this.unreadable++; this.problems.push(...result.problems); }
    return result.items;
  }

  /** Each turn once, at the first of its prompt's records; the newest are kept. */
  turns(): { turns?: TurnStart[] } {
    const seen = new Set<string>();
    const turns = this.starts.sort((a, b) => a.offset - b.offset).filter(({ id }) => !seen.has(id) && seen.add(id)).slice(-MAX_TOOL_ITEMS);
    return turns.length ? { turns } : {};
  }

  flagged(): { unreadable?: number } {
    reportUnreadable(this.path, "session", this.unreadable, this.problems);
    return this.unreadable ? { unreadable: this.unreadable } : {};
  }
}

/** What was written after `after`, forward, up to the caps; each result paired with its call, found further back if need be. */
async function readAfter(fd: FileHandle, size: number, after: number, lines: ToolLines, scope: PrivateScope): Promise<Omit<SessionTools, "transcript">> {
  if (after > size) throw new SessionToolsError("transcript_reset");
  const items: SubagentItem[] = [];
  let cursor = after;
  while (cursor < size && cursor - after < MAX_SCAN_BYTES && items.length < MAX_TOOL_ITEMS) {
    const page = await readWindow(fd, size, cursor, Math.min(size, cursor + PAGE_BYTES), "forward");
    if (page.end <= cursor) break; // only a partial line so far
    for (const line of page.lines) items.push(...lines.read(line));
    cursor = page.end;
  }
  // Results whose call was on an earlier page: find those calls just before `after`.
  const inPage = new Set(items.flatMap((item) => isCallItem(item) ? [item.toolUseId] : []));
  const wanted = new Set(items.flatMap((item) => item.kind === "result" && !inPage.has(item.toolUseId) ? [item.toolUseId] : []));
  const known = await callsBefore(fd, size, after, wanted, scope);
  return { items: pairOutputs(items, known, scope.owner, scope.pictures), end: cursor, complete: true };
}

/** The calls named in `wanted`, looked for backwards from `after` within PAIR_LOOKBACK_BYTES. */
async function callsBefore(fd: FileHandle, size: number, after: number, wanted: Set<string>, scope: PrivateScope): Promise<Map<string, KnownCall>> {
  const known = new Map<string, KnownCall>();
  let hi = after;
  while (wanted.size && hi > 0 && after - hi < PAIR_LOOKBACK_BYTES) {
    const page = await readWindow(fd, size, Math.max(0, hi - PAGE_BYTES), hi, "back");
    for (const line of page.lines) {
      for (const item of toolItemsFromLine(line.text, line.offset, scope)) {
        if (isCallItem(item) && wanted.has(item.toolUseId)) {
          known.set(item.toolUseId, knownCall(item)); wanted.delete(item.toolUseId);
        }
      }
    }
    if (page.start >= hi) break;
    hi = page.start;
  }
  return known;
}

/** The latest calls at or after `from`, read backwards from the end, up to the caps, with their results. */
async function readLatest(fd: FileHandle, size: number, from: number, lines: ToolLines, scope: PrivateScope): Promise<Omit<SessionTools, "transcript">> {
  const pages: SubagentItem[][] = [];
  let end: number | undefined;
  let hi = size;
  let count = 0;
  let reached = false;
  while (hi > 0 && size - hi < MAX_SCAN_BYTES && count < MAX_TOOL_ITEMS) {
    const page = await readWindow(fd, size, Math.max(0, hi - PAGE_BYTES), hi, "back");
    end ??= page.end;
    const items = page.lines.flatMap((line) => lines.read(line));
    pages.unshift(items);
    count += items.length;
    if (items.some((item) => isCallItem(item) && item.ts !== undefined && item.ts < from)) { reached = true; break; }
    if (page.start >= hi) break;
    hi = page.start;
  }
  const all = pages.flat();
  const tools = all.filter((item): item is CallItem => isCallItem(item) && (item.ts ?? Infinity) >= from);
  const kept = new Set(tools.slice(-MAX_TOOL_ITEMS / 2).map((item) => item.toolUseId));
  const items = all.filter((item) => (isCallItem(item) || item.kind === "result") && kept.has(item.toolUseId));
  // Incomplete: the scan stopped at a cap before reaching `from`, or found more calls than it keeps.
  return { items: pairOutputs(items, undefined, scope.owner, scope.pictures), end: end ?? 0, complete: (reached || hi === 0) && tools.length <= MAX_TOOL_ITEMS / 2 };
}
