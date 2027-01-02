import { isUnknownArray } from "../is-record.js";
import { posix } from "node:path";
import { scrubSecretValues } from "../redact.js";
import { redactText } from "./redact-command.js";
import type { ToolActivity, ToolOutcome } from "./protocol.js";
import { isSpaceSessionKey } from "../sessions/keys.js";
import { webSessionId } from "./owner.js";
import { extractAttachments, isExistingFile } from "../agent/text-utils.js";
import { TODO_ACTIONS, WAITING_ON } from "../todos/types.js";

/**
 * Tomo's own tools as cards or sentences, parsed server-side so the browser
 * never parses clipped JSON or English. `toolActivity` picks named fields from
 * the raw input (so the input redaction cannot blank a target session);
 * `toolOutcome` reads the result text, and tests feed it the real handlers'
 * text. Undefined when unreadable: the plain tool line then, never hidden.
 */

const INTERNAL_TOOL_PREFIX = "mcp__tomo-internal__";
/** A card's one-line fields (titles, ids, paths). */
const ACTIVITY_LINE_LIMIT = 200;
/** Each side of a memory_str_replace on its card. */
const MEMORY_SNIPPET = 80;
/** `altered` when not the exact path, so the card does not link a file that is not there. */
const altered = (p: { altered: boolean }) => (p.altered ? { pathAltered: true as const } : {});
const memoryPath = (value: unknown): { path: string; altered: boolean } | undefined => {
  const path = line(value);
  if (!path || typeof value !== "string") return undefined;
  // Exact and already in the form the store resolves it to (no "./", "..", "//", leading "/" or backslash): only then a link.
  const canonical = posix.normalize(path) === path && !path.startsWith("/") && !path.startsWith("./") && !path.includes("\\");
  return { path, altered: path !== value.trim() || !canonical };
};
/** A card's body text (a brief, a message). */
export const ACTIVITY_TEXT_LIMIT = 2_000;

/** What one conversation writes to another is on the page whole: as long as the tools take it. */
const LETTER_TEXT_LIMIT = 4_000;

/** The tool's own name (`task_spawn`) when `name` is one of Tomo's internal tools. */
function internalToolName(name: string): string | undefined {
  return name.startsWith(INTERNAL_TOOL_PREFIX) ? name.slice(INTERNAL_TOOL_PREFIX.length) : undefined;
}

/** Scrubbed whole before clipping or collapsing whitespace, or a secret would no longer match. */
const clean = (value: string, limit: number, oneLine = false) => {
  const raw = redactText(scrubSecretValues(value));
  const scrubbed = oneLine ? raw.replace(/\s+/g, " ").trim() : raw;
  return scrubbed.length > limit ? { text: scrubbed.slice(0, limit), truncated: true as const } : { text: scrubbed };
};
const line = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() ? clean(value, ACTIVITY_LINE_LIMIT, true).text || undefined : undefined;
const body = (value: unknown, limit = ACTIVITY_TEXT_LIMIT): { text: string; truncated?: true } | undefined =>
  typeof value === "string" && value.trim() ? clean(value.trim(), limit) : undefined;
/** The lines a memory write puts in (or takes out), as they are in the file: `clean` keeps their breaks. */
const memoryLines = (value: string): { text?: string; cut?: true } => {
  const { text, truncated } = clean(value.replace(/^(?:[ \t]*\n)+|\s+$/g, ""), ACTIVITY_TEXT_LIMIT);
  return { ...(text ? { text } : {}), ...(truncated ? { cut: true } : {}) };
};
/** What a replacement changed, by whole lines: those both sides begin and end with are context, not a change. */
function replacedLines(before: string, after: string): { removed?: string; added?: string; linesTruncated?: true } {
  // Scrubbed before they are taken apart: a secret can run over a line's end.
  const old = clean(before, Infinity).text.split("\n"), now = clean(after, Infinity).text.split("\n");
  let head = 0, tail = 0;
  while (head < old.length && head < now.length && old[head] === now[head]) head++;
  while (tail < old.length - head && tail < now.length - head && old[old.length - 1 - tail] === now[now.length - 1 - tail]) tail++;
  const removed = memoryLines(old.slice(head, old.length - tail).join("\n")), added = memoryLines(now.slice(head, now.length - tail).join("\n"));
  return { ...optional("removed", removed.text), ...optional("added", added.text), ...(removed.cut || added.cut ? { linesTruncated: true } : {}) };
}
/** What a write put in whole. */
function addedLines(content: string): { added?: string; linesTruncated?: true } {
  const { text, cut } = memoryLines(content);
  return { ...optional("added", text), ...(cut ? { linesTruncated: true } : {}) };
}
const optional = <K extends string>(key: K, value: string | undefined) => (value ? { [key]: value } : {}) as Partial<Record<K, string>>;
const oneOf = <T extends string>(value: unknown, options: readonly T[]): T | undefined =>
  typeof value === "string" && (options as readonly string[]).includes(value) ? value as T : undefined;

/** Only a session key's shape is kept: the card names the conversation, nothing else the model put there. */
const sessionKey = (value: unknown): string | undefined => {
  const key = line(value);
  return key && /^(?:dm|telegram|imessage|web|task):[^\s]{1,150}$/.test(key) && scrubSecretValues(key) === key ? key : undefined;
};

/** The owner (a `dm:` key, or a name as the tool takes it), or a conversation by its WebSession.id. */
function destination(target: string): { toOwner: true } | { targetId: string } | Record<string, never> {
  if (target.startsWith("dm:") || !target.includes(":")) return { toOwner: true };
  return /^[a-z]+:\S+$/.test(target) ? { targetId: webSessionId(target) } : {};
}


type ToolInput = Record<string, unknown>;
/** A tool with a card. Every kind is its tool's name but `project_message`, which send_message's reader gives. */
type ToolKind = Exclude<ToolActivity["kind"], "project_message">;
const readTaskCancel = <K extends "task_cancel" | "task_done" | "task_needs_owner">(input: ToolInput, kind: K): ToolActivity | undefined => {
  const id = line(input.id);
  return id ? { kind, id, ...optional("reason", line(input.reason)) } : undefined;
};
const readEditMessage = <K extends "edit_message" | "unsend_message">(input: ToolInput, kind: K): ToolActivity | undefined => {
  const target = line(input.target);
  return target ? { kind, target } : undefined;
};
const readListSessions = <K extends "list_sessions" | "schedule_list" | "home_check" | "list_people" | "pet_status">(_input: ToolInput, kind: K): ToolActivity => ({ kind });
const readMemoryDelete = <K extends "memory_delete" | "memory_read">(input: ToolInput, kind: K): ToolActivity | undefined => {
  const p = memoryPath(input.path);
  return p ? { kind, path: p.path, ...altered(p) } : undefined;
};

/** The words of a message from one conversation to another. */
function letter(value: unknown): { text: string; textTruncated?: true; chars: number } | undefined {
  const said = body(value, LETTER_TEXT_LIMIT);
  return said && typeof value === "string" ? { text: said.text, ...(said.truncated ? { textTruncated: true } : {}), chars: value.length } : undefined;
}
/** The main conversation's `send_message` to a project. Its key, and the reference of a note it answers, are never shown: the page finds the title by `targetId`. */
function toProject(key: string, message: unknown): ToolActivity | undefined {
  const said = letter(message);
  return said && { kind: "project_message", targetId: webSessionId(key), ...said };
}
/** A project's `send_message` to another, named by its title or its key: a key is never shown either. */
function projectMessage(input: ToolInput): ToolActivity | undefined {
  const to = line(input.to), said = letter(input.text), key = to?.toLowerCase() ?? "";
  if (!to || !said) return undefined;
  return { kind: "project_message", ...(isSpaceSessionKey(key) ? { targetId: webSessionId(key) } : { target: to }), ...said };
}

/**
 * What each internal tool's call asked for, read from its raw input: one
 * reader per tool, and the type makes a tool with a card but no reader an
 * error here. Undefined: the input does not read as that tool's.
 */
const ACTIVITY_READERS: { [K in ToolKind]: (input: ToolInput, kind: K) => ToolActivity | undefined } = {
  task_spawn: (input, kind) => {
    const title = line(input.title);
    const brief = body(input.brief);
    if (!title || !brief) return undefined;
    return { kind, title, brief: brief.text, ...(brief.truncated ? { briefTruncated: true } : {}), ...optional("model", line(input.model)),
      ...(Array.isArray(input.quote) && input.quote.length ? { quoted: true } : {}) };
  },
  task_message: (input, kind) => {
    const id = line(input.id); const text = body(input.text);
    if (!id || !text) return undefined;
    return { kind, id, text: text.text, ...(text.truncated ? { textTruncated: true } : {}) };
  },
  task_cancel: readTaskCancel,
  task_done: readTaskCancel,
  task_needs_owner: readTaskCancel,
  task_status: (input, kind) => {
    return { kind, ...optional("id", line(input.id)) };
  },
  send_message: (input, kind) => {
    if (input.target === undefined) return projectMessage(input);
    const target = line(input.target);
    if (!target || typeof input.message !== "string") return undefined;
    if (isSpaceSessionKey(target)) return toProject(target, input.message);
    // A direct send: the tags delivery acts on (findAttachmentTags), counted without the file too so a path is never shown.
    // A delegated one goes to the other session verbatim, so its text is shown as it was asked.
    const direct = input.mode === "direct";
    const { cleanText, mediaPaths, stickerIds } = direct ? extractAttachments(input.message, (path) => isExistingFile(path) || "unseen") : { cleanText: input.message, mediaPaths: [], stickerIds: [] };
    const media = mediaPaths.map((path) => path.split(/[\\/]/).pop() ?? "").filter(Boolean);
    const said = body(cleanText);
    return { kind, target, ...destination(target), mode: direct ? "direct" : "delegate", text: said?.text ?? "", ...(said?.truncated ? { textTruncated: true } : {}),
      chars: input.message.length, ...(media.length ? { media: media.slice(0, 10).map((m) => clean(m, ACTIVITY_LINE_LIMIT).text) } : {}),
      ...(stickerIds.length ? { stickers: stickerIds.length } : {}),
      ...optional("replyTo", line(input.reply_to)), ...optional("effect", line(input.effect)) };
  },
  main_notify: (input, kind) => {
    const said = letter(input.text);
    return said && { kind, ...said };
  },
  react_to_message: (input, kind) => {
    const target = line(input.target); const reaction = line(input.reaction);
    return target && reaction ? { kind, target, reaction, ...(input.remove === true ? { remove: true } : {}) } : undefined;
  },
  edit_message: readEditMessage,
  unsend_message: readEditMessage,
  rename_group_chat: (input, kind) => {
    const target = line(input.target); const title = line(input.title);
    return target && title ? { kind, target, title } : undefined;
  },
  list_sessions: readListSessions,
  schedule_list: readListSessions,
  home_check: readListSessions,
  list_people: readListSessions,
  pet_status: readListSessions,
  todo_add: (input, kind) => {
    const title = line(input.title); const next = line(input.next); const waitingOn = oneOf(input.waiting_on, WAITING_ON);
    if (!title || !next || !waitingOn) return undefined;
    return { kind, title, next, waitingOn, ...optional("reviewIn", line(input.review_in)), ...optional("ref", line(input.ref)) };
  },
  todo_resolve: (input, kind) => {
    const id = line(input.id); const action = oneOf(input.action, TODO_ACTIONS);
    if (!id || !action) return undefined;
    return { kind, id, action, ...optional("until", line(input.until)), ...optional("reason", line(input.reason)),
      ...optional("evidence", line(input.evidence)), ...optional("next", line(input.next)) };
  },
  todo_list: (input, kind) => {
    return { kind, filter: oneOf(input.filter, ["due", "mine", "owner", "all"] as const) ?? "all" };
  },
  schedule_create: (input, kind) => {
    const name = line(input.name); const schedule = line(input.schedule); const message = body(input.message);
    if (!name || !schedule || !message) return undefined;
    return { kind, name, schedule, message: message.text, ...(message.truncated ? { messageTruncated: true } : {}),
      ...optional("session", sessionKey(input.session)), ...(sessionKey(input.session) ? { sessionId: webSessionId(sessionKey(input.session)!) } : {}),
      ...(input.once === true ? { once: true } : {}) };
  },
  schedule_remove: (input, kind) => {
    const id = line(input.id);
    return id ? { kind, id } : undefined;
  },
  schedule_enable: (input, kind) => {
    const id = line(input.id);
    return id ? { kind, id, enabled: input.enabled !== false } : undefined;
  },
  request_permission: (input, kind) => {
    const path = line(input.path); const access = oneOf(input.access, ["read", "write"] as const); const reason = line(input.reason);
    return path && access && reason ? { kind, path, access, reason } : undefined;
  },
  request_credential: (input, kind) => {
    const credential = line(input.name); const purpose = line(input.purpose);
    return credential && purpose ? { kind, name: credential, purpose } : undefined;
  },
  pet_feed: (input, kind) => {
    return { kind, ...(input.treat === true ? { treat: true } : {}) };
  },
  pet_play: (input, kind) => {
    return { kind, ...optional("activity", line(input.activity)) };
  },
  pet_sleep: (input, kind) => {
    const action = oneOf(input.action, ["sleep", "wake"] as const);
    return action ? { kind, action } : undefined;
  },
  pet_hatch: (input, kind) => {
    const pet = line(input.name);
    return pet ? { kind, name: pet } : undefined;
  },
  recall_conversation: (input, kind) => {
    const queries = [...(isUnknownArray(input.queries) ? input.queries : []), input.query].flatMap((q) => line(q) ?? []);
    return { kind, ...(queries.length ? { query: queries[0], ...(queries.length > 1 ? { more: queries.length - 1 } : {}) } : {}) };
  },
  lcm_rollup: (input, kind) => {
    const level = oneOf(input.level, ["daily", "weekly", "monthly", "yearly"] as const);
    return level ? { kind, level, ...optional("period", line(input.period)) } : undefined;
  },
  upsert_person: (input, kind) => {
    const person = line(input.name);
    return person ? { kind, name: person } : undefined;
  },
  memory_write: (input, kind) => {
    const p = memoryPath(input.path);
    // The text, or a content_file holding it (no length known here).
    const chars = typeof input.content === "string" ? input.content.length : undefined;
    return p && (chars !== undefined || typeof input.content_file === "string")
      ? { kind, path: p.path, ...altered(p), ...(input.if_version === "new" ? { created: true } : {}), ...(chars !== undefined ? { chars } : {}),
        ...(typeof input.content === "string" ? addedLines(input.content) : {}) }
      : undefined;
  },
  memory_str_replace: (input, kind) => {
    const p = memoryPath(input.path);
    if (!p || typeof input.old !== "string" || typeof input.new !== "string") return undefined;
    return { kind, path: p.path, ...altered(p), old: clean(input.old, MEMORY_SNIPPET, true).text, new: clean(input.new, MEMORY_SNIPPET, true).text,
      ...replacedLines(input.old, input.new) };
  },
  memory_append: (input, kind) => {
    const p = memoryPath(input.path);
    if (!p || typeof input.content !== "string") return undefined;
    return { kind, path: p.path, ...altered(p), lines: input.content.replace(/\n+$/, "").split("\n").length, ...addedLines(input.content) };
  },
  memory_move: (input, kind) => {
    const from = memoryPath(input.from); const to = memoryPath(input.to);
    return from && to ? { kind, from: from.path, to: to.path, ...altered(to) } : undefined;
  },
  memory_delete: readMemoryDelete,
  memory_read: readMemoryDelete,
  memory_list: (input, kind) => {
    return { kind, ...optional("prefix", line(input.prefix)) };
  },
  memory_search: (input, kind) => {
    const query = line(input.query);
    return query ? { kind, query } : undefined;
  },
};
/** A model can name any tool: only a reader's own key counts, never one the object inherits. */
const knownTool = (tool: string): tool is ToolKind => Object.hasOwn(ACTIVITY_READERS, tool);

/** A project's tools for its own tasks, each shown as the card its task_* counterpart has: one look for both, and clients need no kind of their own. */
const PROJECT_TASK_READERS = {
  // `brief`: the coordinator's own instructions. A task started from the owner's message alone has none, and that message is on the page.
  start_task: (input: ToolInput) => {
    const title = line(input.title), brief = body(input.instructions);
    return title ? { kind: "task_spawn", title, brief: brief?.text ?? "", ...(brief?.truncated ? { briefTruncated: true } : {}), ...optional("model", line(input.model)) } : undefined;
  },
  // Without words of its own it passes on a message of the owner's.
  message_task: (input: ToolInput) => {
    const id = line(input.task_id), text = body(input.text);
    return id ? { kind: "task_message", id, text: text?.text ?? "", ...(text?.truncated ? { textTruncated: true } : {}) } : undefined;
  },
  cancel_task: (input: ToolInput) => readTaskCancel({ id: input.task_id, reason: input.reason }, "task_cancel"),
  set_task_resolved: (input: ToolInput) => input.resolved === true ? readTaskCancel({ id: input.task_id }, "task_done") : undefined,
  read_task: (input: ToolInput) => line(input.task_id) ? { kind: "task_status", ...optional("id", line(input.task_id)) } : undefined,
  list_tasks: () => ({ kind: "task_status" }),
} satisfies Record<string, (input: ToolInput) => ToolActivity | undefined>;
const projectTaskTool = (tool: string): tool is keyof typeof PROJECT_TASK_READERS => Object.hasOwn(PROJECT_TASK_READERS, tool);

/** What a project's task tool answered, which is JSON. `title`: the task's, for a page whose list no longer holds it. */
function projectTaskOutcome(tool: string, text: string): ToolOutcome | undefined {
  const said = json(text);
  if (!said) return undefined;
  const title = optional("title", line(said.title));
  switch (tool) {
    case "start_task": return typeof said.task_id === "string" ? { id: said.task_id, ...(typeof said.warning === "string" ? noted(said.warning) : {}) } : undefined;
    case "message_task": {
      const delivery = oneOf(said.delivery, ["passed", "queued", "released", "held"] as const);
      return said.accepted === true ? { delivery: delivery ?? "passed", ...title, ...(delivery === "held" && typeof said.note === "string" ? noop(said.note) : {}) } : undefined;
    }
    case "cancel_task": return said.cancelled === true ? title : undefined;
    case "set_task_resolved": return typeof said.resolved === "boolean" ? title : undefined;
    case "read_task": return Array.isArray(said.messages) ? title : undefined;
    case "list_tasks": return typeof said.total === "number" ? count(said.total) : undefined;
    // The owning session's, outside a project, says more in `detail`, read as task_status.
    case "task_progress": return typeof said.progress === "string" && said.detail === undefined ? { ...(Array.isArray(said.steps) && said.steps.length ? { status: clean(said.progress, 40).text } : {}), ...title } : undefined;
    default: return undefined;
  }
}

/** What a call to one of Tomo's internal tools asked for, or undefined (not internal, unknown, or unreadable). */
export function toolActivity(name: string, input: ToolInput): ToolActivity | undefined {
  const tool = internalToolName(name);
  if (tool === "task_progress" && !Array.isArray(input.steps)) {
    return { kind: "task_status", ...optional("id", line(input.task_id ?? input.id)) };
  }
  if (tool && projectTaskTool(tool)) return PROJECT_TASK_READERS[tool](input);
  if (!tool || !knownTool(tool)) return undefined;
  // The reader under a tool takes that tool's kind: the table's type pairs them, the lookup cannot say so.
  return (ACTIVITY_READERS[tool] as (input: ToolInput, kind: ToolKind) => ToolActivity | undefined)(input, tool);
}

/** A failed call's reason, without the `<tool> failed: ` prefix every internal tool puts on its errors. */
export function failureReason(name: string, output: string): string | undefined {
  const tool = internalToolName(name);
  if (!tool) return undefined;
  const text = output.trim().replace(new RegExp(`^${tool}(?: failed)?: `), "");
  // A refusal some tools return as JSON (request_permission: {status: "denied", reason}): its reason.
  const reason = json(text)?.reason;
  if (typeof reason === "string" && reason.trim()) return clean(firstLine(reason.trim()), ACTIVITY_LINE_LIMIT).text;
  // A refusal that begins with a project's key, or with a note's reference, or lists projects with their keys: no word to a person.
  if (tool === "send_message") return clean(firstLine(text.replace(/^(?:space:c\d+|"[^"\s]*#\d+") is /, "That is ").replace(/ \(space:c\d+\)/g, "").replace(/ called "space:[^"]*"/i, " called that")), ACTIVITY_LINE_LIMIT).text || undefined;
  return text ? clean(firstLine(text), ACTIVITY_LINE_LIMIT).text : undefined;
}

/** `text` up to its first line break. */
function firstLine(text: string): string {
  const end = text.indexOf("\n");
  return end === -1 ? text : text.slice(0, end);
}

const json = (text: string): Record<string, unknown> | undefined => {
  try {
    const value: unknown = JSON.parse(text);
    return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
  } catch { return undefined; }
};
const jsonArray = (text: string): unknown[] | undefined => {
  try { const value: unknown = JSON.parse(text); return Array.isArray(value) ? value : undefined; } catch { return undefined; }
};
const TASK_ID = "s[1-9]\\d{0,8}";
const TODO_ID = "t-\\d+";
/** As src/todos/format.ts prints it; `title` ends at " · next: ". Another shape gives nothing. */
const TODO_LINE = new RegExp(`^${TODO_ID} (.+?)(?: · next: .*)? · waiting on (?:me|owner|external) · (due|review) ([^·]+?)(?: · snoozed (\\d+)(?:/(\\d+))?)?(?: · .*)?$`);
function todoLine(line: string): Partial<ToolOutcome> {
  const [, title, kind, when, snoozes, maxSnoozes] = TODO_LINE.exec(line) ?? [];
  if (title === undefined || when === undefined) return {};
  return { title: clean(title, ACTIVITY_LINE_LIMIT).text, review: clean(when, 40).text, ...(kind === "due" ? { due: true } : {}),
    ...(snoozes ? { snoozes: Number(snoozes) } : {}), ...(maxSnoozes ? { maxSnoozes: Number(maxSnoozes) } : {}) };
}
/** A job's schedule as the page words it: one date (`firesOnce`), an interval (`everyMs`), or a cron expression (`cron`, `tz`) shown as written. */
function scheduleParts(schedule: unknown): Partial<ToolOutcome> {
  if (!schedule || typeof schedule !== "object") return {};
  const s = schedule as Record<string, unknown>;
  // A date: it fires once, whatever its lifecycle (a "recurring" one is only kept, disabled, after it ran).
  if (s.kind === "at") return { firesOnce: true };
  if (s.kind === "every" && typeof s.everyMs === "number" && s.everyMs > 0) return { everyMs: s.everyMs };
  if (s.kind === "cron" && typeof s.expr === "string") return { cron: clean(s.expr, 80).text, ...(typeof s.tz === "string" ? { tz: clean(s.tz, 60).text } : {}) };
  return {};
}
const count = (n: number): ToolOutcome => ({ count: n });

/** react_to_message's `Target: {"channel","at","text"}` line (src/mcp/message-tools.ts), read strictly: anything off is none. */
function reactedTarget(text: string): ToolOutcome["reacted"] {
  const target = /^Target: (\{.*\})$/m.exec(text)?.[1];
  if (target === undefined) return undefined;
  try {
    const { channel, at, text: said } = JSON.parse(target) as Record<string, unknown>;
    if (typeof channel !== "string" || !/^[a-z]{1,32}$/.test(channel) || typeof at !== "number" || !Number.isFinite(at) || typeof said !== "string") return undefined;
    return { channel, at, text: clean(said, ACTIVITY_LINE_LIMIT).text };
  } catch { return undefined; }
}

/** A call that returned normally but did nothing: the tool's own first line says why. */
const noop = (first: string): ToolOutcome => ({ noop: clean(first, ACTIVITY_LINE_LIMIT).text });
const outcomeOfEditMessage = (text: string): ToolOutcome | undefined => (/^OK\./.test(text) ? {} : undefined);
const outcomeOfScheduleCreate = (text: string, first: string): ToolOutcome | undefined => {
  if (/^Job \S+ not found\.$/.test(text)) return noop(first);
  const job = json(text);
  if (!job || typeof job.id !== "string") return undefined;
  const next = typeof job.nextRunAt === "string" ? Date.parse(job.nextRunAt) : NaN;
  const label = scheduleParts(job.schedule);
  return { id: job.id, ...(job.lifecycle === "once" || job.lifecycle === "recurring" ? { lifecycle: job.lifecycle } : {}), ...label,
    ...(Number.isFinite(next) ? { nextRunAt: next } : {}), ...(typeof job.enabled === "boolean" ? { enabled: job.enabled } : {}) };
};
const outcomeOfScheduleList = (text: string): ToolOutcome | undefined => {
  // schedule_list may add a line after its JSON (how many jobs belong to other sessions).
  const list = jsonArray(text.slice(0, text.lastIndexOf("]") + 1));
  return list ? count(list.length) : undefined;
};
const outcomeOfRequestPermission = (text: string, _first: string, tool: string): ToolOutcome | undefined => {
  const result = json(text);
  const status = result?.status;
  if (typeof status !== "string") return undefined;
  return { status: clean(status, 40).text, ...(tool === "request_credential" && typeof result?.asked_on === "string" ? { channel: clean(result.asked_on, 40).text } : {}) };
};
/** What a tool adds to a call that went through, when something is wrong: its card warns with it. */
const noted = (said: string): ToolOutcome => {
  const note = said.replace(/\s+/g, " ").trim();
  return note ? { note: clean(note, ACTIVITY_LINE_LIMIT).text } : {};
};
/**
 * src/memory/store.ts reminds Tomo how to write (a fact's source, who can read the file): nothing went wrong.
 * They come last, so the warning (the file is over its budget) is what stands before them.
 */
const outcomeOfMemoryWrite = (text: string): ToolOutcome | undefined => {
  const [, path, said = ""] = /^Saved (\S.*?) \(version [^)\s]+\)\.(?: ([\s\S]+))?$/.exec(text) ?? [];
  if (path === undefined) return undefined;
  const ends = [said.search(/(?:A new line|\d+ new lines) in \S.* ha(?:s|ve) no source: /), said.indexOf(`${path} is shared: group chats `)].filter((at) => at >= 0);
  return noted(said.slice(0, Math.min(said.length, ...ends)));
};
/**
 * A message to the owner that went to their app rather than the chat named (src/agent/proactive-send.ts, `routedNote`):
 * where it is, not a problem. The other notes (a picture that did not go, an effect dropped) are.
 */
const ROUTED_NOTE = /(?:^| )Note: this went to the owner's conversation in the app and web UI \(.*?\), not to their [\s\S]*? Pictures and files still went to that chat\.$/;
const outcomeOfPetStatus = (text: string, first: string): ToolOutcome | undefined => {
  const state = json(text);
  // Fed while full: it ignored the food (the diary line says so).
  if (state?.event === "too full") return { noop: clean(typeof state.diary === "string" ? state.diary : "too full", ACTIVITY_LINE_LIMIT).text };
  if (state) {
    const mood = typeof state.mood === "string" ? state.mood : undefined;
    return mood ? { status: clean(mood, 40).text } : {};
  }
  if (/ appeared as an egg\./.test(text) || / is sleeping until /.test(text)) return {};
  return noop(first);
};

/**
 * What each internal tool's result text says happened: one reader per tool
 * (`text` trimmed, `first` its first line). Undefined for a wording the reader
 * does not know.
 */
const OUTCOME_READERS: { [K in ToolKind]: (text: string, first: string, tool: K) => ToolOutcome | undefined } = {
  task_spawn: (text) => {
    let m: RegExpExecArray | null;
    return ((m = new RegExp(`^Started (${TASK_ID}) \\((\\w+)\\)\\.`).exec(text))) ? { id: m[1], status: m[2] } : undefined;
  },
  task_message: (text, first) => {
    if (new RegExp(`^Passed to ${TASK_ID}`).test(text)) return { delivery: "passed" };
    if (new RegExp(`^${TASK_ID} is queued;`).test(text)) return { delivery: "queued" };
    if (new RegExp(`^Lifted ${TASK_ID}'s pause`).test(text)) return { delivery: "released" };
    if (new RegExp(`^${TASK_ID} waits for the owner's own word`).test(text)) return { delivery: "held", ...noop(first) };
    return undefined;
  },
  task_cancel: (text, first) => {
    if (new RegExp(`^Cancelled ${TASK_ID}\\.`).test(text)) return {};
    return new RegExp(`^${TASK_ID} was already cancelled\\.`).test(text) ? noop(first) : undefined;
  },
  task_done: (text) => {
    return new RegExp(`^${TASK_ID} no longer needs the owner\\.`).test(text) ? {} : undefined;
  },
  task_needs_owner: (text) => {
    return new RegExp(`^${TASK_ID} shows as needing the owner again: `).test(text) ? {} : undefined;
  },
  task_status: (text) => {
    if (text.startsWith("{")) {
      const detail = json(text)?.detail;
      if (typeof detail === "string") text = detail;
    }
    if (text === "No sub-sessions.") return count(0);
    const status = new RegExp(`^${TASK_ID}: .*\\nStatus: ([^\\n—]+)`).exec(text)?.[1];
    if (status !== undefined) return { status: status.trim() };
    return text.split("\n").every((l) => new RegExp(`^${TASK_ID} \\[`).test(l)) ? count(text.split("\n").length) : undefined;
  },
  send_message: (text) => {
    if (/^OK\. (?:Left|Your answer is left) for the coordinator of "/.test(text)) return {};
    const peer = /^Sent to "(.*)" \((space:[^\s)]+)\)\. /.exec(text);
    if (peer) return { to: { title: peer[1]!, sessionId: webSessionId(peer[2]!) } };
    const m = /^OK \((?:direct|delegate)\)\.(?: (.+))?$/s.exec(text);
    return m ? noted((m[1] ?? "").replace(ROUTED_NOTE, "")) : undefined;
  },
  main_notify: (text) => (/^Left[.,] /.test(text) ? {} : undefined),
  react_to_message: (text) => {
    if (!/^OK\./.test(text)) return undefined;
    const reacted = reactedTarget(text);
    return reacted ? { reacted } : {};
  },
  edit_message: outcomeOfEditMessage,
  unsend_message: outcomeOfEditMessage,
  rename_group_chat: outcomeOfEditMessage,
  todo_add: (text, first) => {
    let m: RegExpExecArray | null;
    return ((m = new RegExp(`^Added (${TODO_ID}) `).exec(text))) ? { id: m[1], ...todoLine(first.slice("Added ".length)) } : undefined;
  },
  todo_resolve: (text, first) => {
    let m: RegExpExecArray | null;
    return ((m = new RegExp(`^(Done|Dropped|Snoozed|Handed to the owner): (${TODO_ID}) `).exec(text))) ? { id: m[2], ...todoLine(first.slice(first.indexOf(": ") + 2)) } : undefined;
  },
  todo_list: (text) => {
    if (/^No (?:open|due|mine|owner) todos\.$/.test(text)) return count(0);
    return text.split("\n").every((l) => new RegExp(`^${TODO_ID} `).test(l)) ? count(text.split("\n").length) : undefined;
  },
  schedule_create: outcomeOfScheduleCreate,
  schedule_enable: outcomeOfScheduleCreate,
  schedule_remove: (text, first) => {
    if (/^Removed job \S+\.$/.test(text)) return {};
    return /^Job \S+ not found\.$/.test(text) ? noop(first) : undefined;
  },
  schedule_list: outcomeOfScheduleList,
  list_people: outcomeOfScheduleList,
  request_permission: outcomeOfRequestPermission,
  request_credential: outcomeOfRequestPermission,
  recall_conversation: (text, first) => {
    let m: RegExpExecArray | null;
    if (((m = /^(\d+) message\(s\), oldest first/.exec(text)))) return count(Number(m[1]));
    if (/^No messages searched:/.test(text)) return noop(first);
    return /^No (?:matching messages found|messages in that time range)/.test(text) ? count(0) : undefined;
  },
  lcm_rollup: (text, first) => {
    const result = json(text);
    if (!result || typeof result.status !== "string") return undefined;
    if (result.status !== "ok") return { status: clean(result.status, 40).text, ...noop(first) };
    return { status: "ok", ...(typeof result.eventsRemoved === "number" ? { count: result.eventsRemoved } : {}) };
  },
  home_check: (text) => {
    let m: RegExpExecArray | null;
    if (((m = /^home_check: .*: (?:no problems|(\d+) problems?)/.exec(text)))) return count(m[1] ? Number(m[1]) : 0);
    return undefined;
  },
  upsert_person: (text) => {
    const verb = /^(Created|Updated) person record:/.exec(text)?.[1];
    return verb === undefined ? undefined : { status: verb.toLowerCase() };
  },
  // src/memory/store.ts: "Saved <path> (version v)." and, after it, notes (outcomeOfMemoryWrite).
  memory_write: outcomeOfMemoryWrite,
  memory_str_replace: outcomeOfMemoryWrite,
  memory_append: outcomeOfMemoryWrite,
  memory_move: (text) => {
    return /^Moved \S.* to \S.* \(version [^)\s]+\)\.$/.test(text) ? {} : undefined;
  },
  memory_delete: (text) => {
    return /^Deleted \S.*\. Its content is kept for /.test(text) ? {} : undefined;
  },
  memory_read: (text, first) => {
    let m: RegExpExecArray | null;
    // The lines it returned: the whole file's, or the range's.
    if (((m = /^\S.* \(version [^,)\s]+(?:, (\d+) lines\)|\), lines (\d+)–(\d+) of \d+)/.exec(first)))) return count(m[1] ? Number(m[1]) : Number(m[3]) - Number(m[2]) + 1);
    return /^\S.* \(version [^)\s]+\) has \d+ lines; offset \d+ is past the end\.$/.test(text) ? count(0) : undefined;
  },
  memory_list: (text, first) => {
    const lines = text.split("\n");
    if (/^\((?:no memory files under .+|no topic files yet)\)$/.test(first)) return count(0);
    const files = lines.filter((l) => l.startsWith("- "));
    return files.length && lines.every((l) => l.startsWith("- ") || /^\(.+\)$/.test(l)) ? count(files.length) : undefined;
  },
  memory_search: (text) => {
    if (/^No match for /.test(text)) return count(0);
    const lines = text.split("\n");
    const hits = lines.filter((l) => /^\S.*:\d+: /.test(l));
    return hits.length && lines.every((l) => /^\S.*:\d+: /.test(l) || /^\((?:stopped at|showing the best) /.test(l)) ? count(hits.length) : undefined;
  },
  list_sessions: (text) => {
    return json(text) ? {} : undefined;
  },
  pet_status: outcomeOfPetStatus,
  pet_feed: outcomeOfPetStatus,
  pet_play: outcomeOfPetStatus,
  pet_sleep: outcomeOfPetStatus,
  pet_hatch: outcomeOfPetStatus,
};

/** Undefined for an unknown wording. `noop`: returned normally but nothing happened; the tool's own sentence. */
export function toolOutcome(name: string, output: string): ToolOutcome | undefined {
  const nameInCall = internalToolName(name);
  const ofProject = nameInCall && projectTaskOutcome(nameInCall, output.trim());
  if (ofProject) return ofProject;
  const tool = nameInCall === "task_progress" ? "task_status" : nameInCall;
  if (!tool || !knownTool(tool)) return undefined;
  const text = output.trim();
  // As in toolActivity: the reader under a tool is the one for that tool.
  return (OUTCOME_READERS[tool] as (text: string, first: string, tool: ToolKind) => ToolOutcome | undefined)(text, firstLine(text), tool);
}
