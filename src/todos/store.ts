import { closeSync, fstatSync, fsyncSync, mkdirSync, openSync, readFileSync, readSync, writeSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { config, TOMO_HOME } from "../config.js";
import { DEFAULT_TODOS, type TodoConfig } from "./limits.js";
import { withFileLockSync, type FileLockOptions } from "../file-lock.js";
import { writeFileAtomicSync, writeJsonAtomicSync, isEnoent } from "../fs-utils.js";
import { errorMessage } from "../error-text.js";
import { TODO_ACTIONS, TODO_RESOLUTIONS, TODO_SOURCES, WAITING_ON, type TodoAction, type TodoResolutionKind, type TodoSource, type WaitingOn } from "./types.js";

/**
 * Commitments that outlive a conversation (not the SDK's per-turn todos):
 * `todos.json` rewritten whole under a lock, `done.ndjson` append-only. All
 * writes go through here, which holds the rules; direct agent writes are
 * denied (`src/agent/todo-store-guard.ts`). An unreadable `todos.json` is an
 * error, never an empty list.
 */

export interface TodoItem {
  /** `t-<n>`: short, stable, never reused. */
  id: string;
  title: string;
  /** The next step, verb first. */
  next: string;
  waiting_on: WaitingOn;
  /** ISO timestamp of the next review. The item is due once it has passed. */
  review_at: string;
  /** Where the details live: a project file, a PR, an issue. */
  ref?: string;
  /** The session key that created it; scopes who may see and resolve it. */
  session: string;
  created_at: string;
  /** Last time it was created, snoozed or handed off ("least recently touched"). */
  updated_at: string;
  source: TodoSource;
  snoozes: number;
  /** Why it was last snoozed. Replaced on every snooze, never accumulated. */
  snooze_reason?: string;
}

/** A line of `done.ndjson`. */
export interface TodoResolution extends TodoItem {
  resolution: TodoResolutionKind;
  resolved_at: string;
  resolved_by: TodoSource;
  reason?: string;
  evidence?: string;
}

/** The store directory under a given runtime home: `<home>/data/todos`. */
export function todosDirIn(home: string): string {
  return join(home, "data", "todos");
}

/** The default store directory: `<tomoHome>/data/todos`. */
export function todosDir(): string {
  return todosDirIn(config.tomoHome || TOMO_HOME);
}

/** The limits in force (config, falling back to the defaults field by field). */
function todoLimits(): TodoConfig {
  return { ...DEFAULT_TODOS, ...(config.todos ?? {}) };
}

/** Base of the store's own failures (as opposed to rule refusals). */
export class TodoStoreError extends Error {}

/** The store file could not be read or parsed. Never treated as empty. */
export class TodoStoreReadError extends TodoStoreError {
  readonly path: string;
  /** What went wrong reading it: the file system's or the parser's own words. */
  readonly detail: string;
  constructor(path: string, cause: unknown) {
    const detail = errorMessage(cause);
    super(`todo store could not be read: ${path} (${detail}). Nothing was changed; fix or restore the file.`, { cause });
    this.name = "TodoStoreReadError";
    this.path = path;
    this.detail = detail;
  }
}

/** A writer that lost or ignored the lock published between our read and rename; retried from a fresh read. */
export class TodoStoreConflictError extends TodoStoreError {
  constructor(readonly path: string) {
    super(`todo store changed while it was being written: ${path}. Nothing was overwritten; try again.`);
    this.name = "TodoStoreConflictError";
  }
}

/** The message is English (the tools return it); `/todo` translates the rule. */
export type TodoRule =
  | { kind: "not_real_date"; input: string }
  | { kind: "not_review_time"; input: string }
  | { kind: "not_future"; input: string }
  | { kind: "too_far"; input: string; maxDays: number }
  | { kind: "required"; field: string }
  | { kind: "one_line"; field: string }
  | { kind: "too_long"; field: string; length: number; max: number }
  | { kind: "waiting_on_invalid"; allowed: string }
  | { kind: "no_session" }
  | { kind: "open_limit"; open: number; max: number; stale: Array<{ id: string; title: string }> }
  | { kind: "action_invalid"; allowed: string }
  | { kind: "drop_needs_reason" }
  | { kind: "snooze_needs_until" }
  | { kind: "snooze_needs_reason" }
  | { kind: "next_with_close"; action: string }
  | { kind: "not_found"; id: string }
  | { kind: "snooze_limit"; id: string; snoozes: number }
  | { kind: "already_owner"; id: string };

/** The English text of a rule. */
function todoRuleMessage(rule: TodoRule): string {
  switch (rule.kind) {
    case "not_real_date": return `"${rule.input}" is not a real date.`;
    case "not_review_time": return `"${rule.input}" is not a review time. Use a number of days or weeks ("3d", "2w") or a date ("2026-12-01").`;
    case "not_future": return `"${rule.input}" is not in the future.`;
    case "too_far": return `"${rule.input}" is more than ${rule.maxDays} days away; pick a nearer review date.`;
    case "required": return `${rule.field} is required.`;
    case "one_line": return `${rule.field} must be one line. Details belong in the file or issue \`ref\` points to.`;
    case "too_long": return `${rule.field} is ${rule.length} characters; the limit is ${rule.max}. Details belong in the file or issue \`ref\` points to.`;
    case "waiting_on_invalid": return `waiting_on must be one of ${rule.allowed}.`;
    case "no_session": return "a todo needs the session it belongs to.";
    case "open_limit": {
      const list = rule.stale.length ? ` Least recently touched:\n${rule.stale.map((item) => `- ${item.id} ${item.title}`).join("\n")}` : "";
      return `${rule.open} todos are open; the limit is ${rule.max}. Resolve one first (todo_resolve: done, drop, snooze or handoff).${list}`;
    }
    case "action_invalid": return `action must be one of ${rule.allowed}.`;
    case "drop_needs_reason": return "drop needs a reason (one sentence).";
    case "snooze_needs_until": return "snooze needs `until` (\"3d\", \"2w\" or a date).";
    case "snooze_needs_reason": return "snooze needs a reason (one sentence).";
    case "next_with_close": return `${rule.action} closes the item; \`next\` only goes with snooze or handoff.`;
    case "not_found": return `No open todo ${rule.id} in this conversation.`;
    case "snooze_limit": return `${rule.id} has been snoozed ${rule.snoozes} times, the limit. Decide: done, drop, or handoff to the owner.`;
    case "already_owner": return `${rule.id} is already waiting on the owner.`;
  }
}

/** A write the rules refuse. The message is meant for the model or the owner. */
export class TodoRuleError extends Error {
  constructor(readonly rule: TodoRule) {
    super(todoRuleMessage(rule));
    this.name = "TodoRuleError";
  }
}

/** The item is no longer as the caller saw it (`ResolveInput.seen`, `reopen`): nothing was written. */
export class TodoChangedError extends Error {
  constructor(id: string) {
    super(`${id} changed since it was read. Nothing was written.`);
    this.name = "TodoChangedError";
  }
}

const itemSchema = z.looseObject({
  id: z.string().regex(/^t-\d+$/),
  title: z.string(),
  next: z.string(),
  waiting_on: z.enum(WAITING_ON),
  review_at: z.string().refine((v) => !Number.isNaN(Date.parse(v)), "expected an ISO timestamp"),
  ref: z.string().optional(),
  session: z.string().min(1),
  created_at: z.string(),
  updated_at: z.string(),
  source: z.enum(TODO_SOURCES),
  snoozes: z.number().int().min(0),
  snooze_reason: z.string().optional(),
});

/** A `done.ndjson` line a reader can show: an item plus how it was closed. */
const resolutionSchema = itemSchema.extend({
  resolution: z.enum(TODO_RESOLUTIONS),
  resolved_at: z.string().refine((v) => !Number.isNaN(Date.parse(v)), "expected an ISO timestamp"),
  resolved_by: z.enum(TODO_SOURCES),
  reason: z.string().optional(),
  evidence: z.string().optional(),
});

const fileSchema = z.looseObject({
  version: z.literal(1),
  next_id: z.number().int().min(1),
  items: z.array(itemSchema),
});

export interface StoreFile {
  version: 1;
  next_id: number;
  items: TodoItem[];
}

/** Pure, so a non-blocking reader (the web) can read the bytes itself. */
export function parseTodoFile(raw: string, path: string): StoreFile {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch (err) {
    throw new TodoStoreReadError(path, err);
  }
  const parsed = fileSchema.safeParse(data);
  if (!parsed.success) throw new TodoStoreReadError(path, new Error(parsed.error.issues[0]?.message ?? "invalid shape"));
  const file: StoreFile = parsed.data;
  const ids = new Set<string>();
  for (const item of file.items) {
    if (ids.has(item.id)) throw new TodoStoreReadError(path, new Error(`duplicate id ${item.id}`));
    ids.add(item.id);
    if (Number(item.id.slice(2)) >= file.next_id) {
      throw new TodoStoreReadError(path, new Error(`${item.id} is not below next_id ${file.next_id}`));
    }
  }
  return file;
}

/** A torn line never stands in for a whole record; the first whole record of an id wins. */
export function parseResolutions(raw: string): TodoResolution[] {
  const records = new Map<string, TodoResolution>();
  for (const text of raw.split("\n")) {
    if (!text.trim()) continue;
    let data: unknown;
    try { data = JSON.parse(text); } catch { continue; }
    const parsed = resolutionSchema.safeParse(data);
    if (parsed.success && !records.has(parsed.data.id)) records.set(parsed.data.id, parsed.data);
  }
  return [...records.values()];
}

interface StoreState {
  file: StoreFile;
  /** The exact bytes read (null: no file), compared again just before the rename. */
  raw: string | null;
  /** Finished items by id, from done.ndjson. */
  closed: Map<string, TodoResolution>;
}

/** Fresh reads before a conflicting write is reported instead of retried. */
const WRITE_ATTEMPTS = 3;

const DAY_MS = 86_400_000;
const REF_MAX_CHARS = 300;
const REASON_MAX_CHARS = 200;

/** `3d`, `2w` or `YYYY-MM-DD` (local midnight); future, within `maxReviewDays`. */
export function parseReviewWhen(input: string, now: number, limits: TodoConfig = todoLimits()): number {
  const text = input.trim().toLowerCase();
  let at: number;
  const rel = /^(\d{1,4})\s*([dw])$/.exec(text);
  const date = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (rel) {
    at = now + Number(rel[1]) * (rel[2] === "w" ? 7 : 1) * DAY_MS;
  } else if (date) {
    const d = new Date(Number(date[1]), Number(date[2]) - 1, Number(date[3]));
    if (d.getMonth() !== Number(date[2]) - 1 || d.getDate() !== Number(date[3])) {
      throw new TodoRuleError({ kind: "not_real_date", input });
    }
    at = d.getTime();
  } else {
    throw new TodoRuleError({ kind: "not_review_time", input });
  }
  if (at <= now) throw new TodoRuleError({ kind: "not_future", input });
  if (at > now + limits.maxReviewDays * DAY_MS) {
    throw new TodoRuleError({ kind: "too_far", input, maxDays: limits.maxReviewDays });
  }
  return at;
}

/** One line, trimmed, non-empty, within `max` characters. */
function line(field: string, value: string | undefined, max: number, required: true): string;
function line(field: string, value: string | undefined, max: number, required: false): string | undefined;
function line(field: string, value: string | undefined, max: number, required: boolean): string | undefined {
  const text = value?.trim() ?? "";
  if (!text) {
    if (required) throw new TodoRuleError({ kind: "required", field });
    return undefined;
  }
  if (/[\r\n]/.test(text)) throw new TodoRuleError({ kind: "one_line", field });
  const length = [...text].length;
  if (length > max) {
    throw new TodoRuleError({ kind: "too_long", field, length, max });
  }
  return text;
}

export interface AddInput {
  title: string;
  next?: string;
  waiting_on: WaitingOn;
  /** `3d` / `2w` / `YYYY-MM-DD`; defaults by `waiting_on`. */
  review_in?: string;
  ref?: string;
  session: string;
  source: TodoSource;
}

export interface ResolveInput {
  action: TodoAction;
  /** snooze: required. `3d` / `2w` / `YYYY-MM-DD`. */
  until?: string;
  /** drop and snooze: required, one sentence. */
  reason?: string;
  /** done: optional (a PR, a commit). */
  evidence?: string;
  /** snooze / handoff: replace the next step. */
  next?: string;
  by: TodoSource;
  /** Refuse (`TodoChangedError`) when an open item's `updated_at` is not this, in ms: someone else touched it. */
  seen?: number;
}

export interface ResolveResult {
  action: TodoAction;
  /** The item after the action (for done/drop, as it was when it closed). */
  item: TodoItem;
  /** done/drop: the done log's record. `already`: it was closed before this call, which wrote nothing. */
  record?: TodoResolution;
  already?: true;
}

/** The reason kept when the owner drops an item without giving one. */
export const OWNER_DROP_REASON = "Dropped by the owner.";

/** Visibility predicate supplied by the caller (session scope). */
export type TodoVisible = (item: TodoItem) => boolean;

export class TodoStore {
  readonly dir: string;
  readonly path: string;
  readonly donePath: string;
  private readonly lockPath: string;
  private readonly limitsOverride?: TodoConfig;

  private readonly lockOptions: FileLockOptions;

  /** `lockOptions` is for tests (a shorter wait); a live holder is never robbed of the lock. */
  constructor(dir: string = todosDir(), limits?: TodoConfig, lockOptions: FileLockOptions = {}) {
    this.lockOptions = { ...lockOptions, neverReclaimLiveOwner: true };
    this.dir = dir;
    this.path = join(dir, "todos.json");
    this.donePath = join(dir, "done.ndjson");
    this.lockPath = `${this.path}.lock`;
    this.limitsOverride = limits;
  }

  get limits(): TodoConfig {
    return this.limitsOverride ?? todoLimits();
  }

  /** Every open item, oldest id first. Throws TodoStoreReadError. */
  list(): TodoItem[] {
    return this.read().items;
  }

  /** Items whose review time has passed, longest overdue first. */
  due(now: number = Date.now(), visible: TodoVisible = () => true): TodoItem[] {
    return this.list()
      .filter((item) => visible(item) && Date.parse(item.review_at) <= now)
      .sort(byReview);
  }

  add(input: AddInput, now: number = Date.now(), visible: TodoVisible = () => true): TodoItem {
    const limits = this.limits;
    const title = line("title", input.title, limits.titleMaxChars, true);
    // The owner's quick add may leave the next step to be filled in; it starts as the title.
    const next = input.source === "owner"
      ? line("next", input.next ?? title, Math.max(limits.nextMaxChars, limits.titleMaxChars), true)
      : line("next", input.next, limits.nextMaxChars, true);
    if (!WAITING_ON.includes(input.waiting_on)) throw new TodoRuleError({ kind: "waiting_on_invalid", allowed: WAITING_ON.join(", ") });
    const ref = line("ref", input.ref, REF_MAX_CHARS, false);
    const session = input.session.trim();
    if (!session) throw new TodoRuleError({ kind: "no_session" });
    const reviewAt = input.review_in !== undefined
      ? parseReviewWhen(input.review_in, now, limits)
      : now + (input.waiting_on === "me" ? limits.reviewDaysSelf : limits.reviewDaysWaiting) * DAY_MS;

    return this.mutate((file) => {
      // The owner is never refused (their items still count toward the cap).
      if (input.source === "self" && file.items.length >= limits.maxOpen) {
        const stale = file.items.filter(visible).sort(byUpdated).slice(0, 5);
        throw new TodoRuleError({ kind: "open_limit", open: file.items.length, max: limits.maxOpen, stale: stale.map(({ id, title }) => ({ id, title })) });
      }
      const stamp = new Date(now).toISOString();
      const item: TodoItem = {
        id: `t-${file.next_id}`,
        title,
        next,
        waiting_on: input.waiting_on,
        review_at: new Date(reviewAt).toISOString(),
        ...(ref ? { ref } : {}),
        session,
        created_at: stamp,
        updated_at: stamp,
        source: input.source,
        snoozes: 0,
      };
      file.next_id += 1;
      file.items.push(item);
      return item;
    });
  }

/** `visible` is checked inside the lock; an invisible item reads as missing. */
  resolve(id: string, input: ResolveInput, now: number = Date.now(), visible: TodoVisible = () => true): ResolveResult {
    const limits = this.limits;
    const key = id.trim().toLowerCase();
    if (!TODO_ACTIONS.includes(input.action)) {
      throw new TodoRuleError({ kind: "action_invalid", allowed: TODO_ACTIONS.join(", ") });
    }
    // Validate the arguments before taking the lock.
    const reason = line("reason", input.reason, REASON_MAX_CHARS, false);
    const evidence = line("evidence", input.evidence, REF_MAX_CHARS, false);
    const next = line("next", input.next, limits.nextMaxChars, false);
    if (input.action === "drop" && !reason) throw new TodoRuleError({ kind: "drop_needs_reason" });
    if (input.action === "snooze") {
      if (!input.until) throw new TodoRuleError({ kind: "snooze_needs_until" });
      if (!reason) throw new TodoRuleError({ kind: "snooze_needs_reason" });
    }
    if ((input.action === "done" || input.action === "drop") && next) {
      throw new TodoRuleError({ kind: "next_with_close", action: input.action });
    }
    const until = input.action === "snooze" ? parseReviewWhen(input.until!, now, limits) : undefined;

    return this.mutate((file, closed) => {
      const index = file.items.findIndex((item) => item.id === key);
      const found = index === -1 ? undefined : file.items[index];
      if (!found || !visible(found)) {
        // Closing an item that is already closed is a no-op, not a second record.
        const done = closed.get(key);
        if (done && visible(done) && (input.action === "done" || input.action === "drop")) {
          return { action: done.resolution, item: stripResolution(done), record: done, already: true };
        }
        throw new TodoRuleError({ kind: "not_found", id: id.trim() });
      }
      if (input.seen !== undefined && Date.parse(found.updated_at) !== input.seen) throw new TodoChangedError(found.id);
      const stamp = new Date(now).toISOString();

      if (input.action === "done" || input.action === "drop") {
        const record: TodoResolution = {
          ...found,
          resolution: input.action,
          resolved_at: stamp,
          resolved_by: input.by,
          ...(reason ? { reason } : {}),
          ...(evidence ? { evidence } : {}),
        };
        // Append (and fsync) first. A crash before todos.json is rewritten
        // leaves the item in both files; every read treats an id that is in
        // done.ndjson as closed, so it is never shown again or closed twice.
        appendDurably(this.donePath, `${JSON.stringify(record)}\n`);
        closed.set(record.id, record);
        file.items.splice(index, 1);
        return { action: input.action, item: found, record };
      }

      if (input.action === "snooze") {
        if (found.snoozes >= limits.maxSnoozes) {
          throw new TodoRuleError({ kind: "snooze_limit", id: found.id, snoozes: found.snoozes });
        }
        const updated: TodoItem = {
          ...found,
          ...(next ? { next } : {}),
          review_at: new Date(until!).toISOString(),
          snoozes: found.snoozes + 1,
          snooze_reason: reason!,
          updated_at: stamp,
        };
        file.items[index] = updated;
        return { action: "snooze", item: updated };
      }

      // handoff
      if (found.waiting_on === "owner") throw new TodoRuleError({ kind: "already_owner", id: found.id });
      const updated: TodoItem = {
        ...found,
        ...(next ? { next } : {}),
        waiting_on: "owner",
        review_at: new Date(now + limits.reviewDaysWaiting * DAY_MS).toISOString(),
        updated_at: stamp,
      };
      file.items[index] = updated;
      return { action: "handoff", item: updated };
    });
  }

  /**
   * Undoes the owner's own close at `resolvedAt` (ms): the item is open again
   * exactly as it was, and the done log no longer has it. A close that is not
   * that one (Tomo's, a later one) is a `TodoChangedError`. `from`: how it was
   * closed; absent when it was open already and nothing was written.
   */
  reopen(id: string, resolvedAt: number, visible: TodoVisible = () => true): { item: TodoItem; from?: TodoResolutionKind } {
    const key = id.trim().toLowerCase();
    let logged = false;
    return this.mutate((file, closed) => {
      logged = false;
      const open = file.items.find((item) => item.id === key);
      if (open && visible(open)) return { item: open };
      const record = closed.get(key);
      if (!record || !visible(record)) throw new TodoRuleError({ kind: "not_found", id: id.trim() });
      if (record.resolved_by !== "owner" || Date.parse(record.resolved_at) !== resolvedAt) throw new TodoChangedError(record.id);
      const item = stripResolution(record);
      file.items.push(item);
      file.items.sort((a, b) => idNumber(a) - idNumber(b));
      logged = true;
      return { item, from: record.resolution };
      // The log second: until its rename the item is in both files, which every read takes as closed.
    }, () => { if (logged) this.forgetClosed(key); });
  }

  /** The done log without `id`; every other line stays as it is, a torn one too. */
  private forgetClosed(id: string): void {
    const raw = readFileSync(this.donePath, "utf-8");
    const kept = raw.split("\n").filter((text) => {
      try { return (JSON.parse(text) as { id?: unknown } | null)?.id !== id; } catch { return true; }
    });
    writeFileAtomicSync(this.donePath, kept.join("\n"), {
      fsync: true,
      beforeRename: () => {
        if (readFileSync(this.donePath, "utf-8") !== raw) throw new TodoStoreConflictError(this.donePath);
      },
    });
  }

  /**
   * Lock, read fresh, change, publish atomically; re-read before the rename,
   * and another writer's change means redo from a fresh read. `after` runs
   * once published, still under the lock.
   */
  private mutate<T>(fn: (file: StoreFile, closed: Map<string, TodoResolution>) => T, after?: () => void): T {
    mkdirSync(this.dir, { recursive: true });
    // Never reclaimed from a live local holder; the re-read guards the rest.
    return withFileLockSync(this.lockPath, () => {
      for (let attempt = 1; ; attempt++) {
        const state = this.readState();
        const result = fn(state.file, state.closed);
        try {
          writeJsonAtomicSync(this.path, state.file, {
            fsync: true,
            beforeRename: () => {
              if (this.rawNow() !== state.raw) throw new TodoStoreConflictError(this.path);
            },
          });
          after?.();
          return result;
        } catch (err) {
          if (err instanceof TodoStoreConflictError && attempt < WRITE_ATTEMPTS) continue;
          throw err;
        }
      }
    }, this.lockOptions);
  }

  private read(): StoreFile {
    return this.readState().file;
  }

  private rawNow(): string | null {
    try {
      return readFileSync(this.path, "utf-8");
    } catch (err) {
      if (isEnoent(err)) return null;
      throw new TodoStoreReadError(this.path, err);
    }
  }

  private readState(): StoreState {
    const raw = this.rawNow();
    const closed = this.readClosed();
    if (raw === null) return { file: { version: 1, next_id: 1, items: [] }, raw, closed };
    const file = parseTodoFile(raw, this.path);
    // Self-heal a close interrupted between its two writes: logged means closed.
    file.items = file.items.filter((item) => !closed.has(item.id));
    return { file, raw, closed };
  }

  /** done.ndjson by id, read as parseResolutions reads it (a torn line is skipped). */
  private readClosed(): Map<string, TodoResolution> {
    let raw: string;
    try {
      raw = readFileSync(this.donePath, "utf-8");
    } catch (err) {
      if (isEnoent(err)) return new Map();
      throw new TodoStoreReadError(this.donePath, err);
    }
    return new Map(parseResolutions(raw).map((record) => [record.id, record]));
  }
}

/** A torn last line gets a newline first. */
function appendDurably(path: string, text: string): void {
  const fd = openSync(path, "a+");
  try {
    const size = fstatSync(fd).size;
    if (size > 0) {
      const last = Buffer.alloc(1);
      readSync(fd, last, 0, 1, size - 1);
      if (last[0] !== 0x0a) text = `\n${text}`;
    }
    writeSync(fd, text);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function stripResolution(record: TodoResolution): TodoItem {
  const item: Partial<TodoResolution> = { ...record };
  delete item.resolution;
  delete item.resolved_at;
  delete item.resolved_by;
  delete item.reason;
  delete item.evidence;
  return item as TodoItem;
}

function byReview(a: TodoItem, b: TodoItem): number {
  return Date.parse(a.review_at) - Date.parse(b.review_at) || idNumber(a) - idNumber(b);
}

function byUpdated(a: TodoItem, b: TodoItem): number {
  return Date.parse(a.updated_at) - Date.parse(b.updated_at) || idNumber(a) - idNumber(b);
}

function idNumber(item: TodoItem): number {
  return Number(item.id.slice(2));
}

export { byReview as compareByReview };
