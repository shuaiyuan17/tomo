import type { Dirent } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import { join, sep } from "node:path";
import { isRecord } from "../is-record.js";
import { log } from "../logger.js";
import type { ToolCall } from "../runtime/tool-gate.js";
import { isGroupSessionKey, isTaskSessionKey, spaceIdFromSessionKey, taskIdFromSessionKey } from "../sessions/keys.js";
import { isShelfName, SHELF_DIR, shelfDirectory } from "../shelf/files.js";
import { identityOf, readShelfOrigins, sameFile, writeShelfOrigins, type FileIdentity } from "../shelf/origins.js";
import type { WatchBus } from "../watch/bus.js";
import type { WatchEvent } from "../watch/protocol.js";
import { claudeHookCall, type ClaudeHookCallInput } from "./claude-tool-call.js";
import { MONITOR_TOOL } from "./private-memory-guard.js";

/**
 * Whose is a new Shelf file? The shelf is looked at before and after every
 * tool call that could write, so what appeared between two looks appeared
 * while a known set of calls ran. It is recorded (shelf/origins.ts) only when
 * one conversation alone was at work then, and one of its calls names the
 * shelf or the file (a process it left behind unseen could otherwise pass its
 * file off as another's). Two at work at once: not recorded, except a file
 * the Write tool itself says it created. A task counts as the conversation it
 * was started from, so a project and its tasks are one.
 *
 * The name is the identity while a file stays there: written again, by
 * whomever, it keeps its first maker. Moved, it is found by its inode.
 *
 * It only watches: nothing here refuses or fails a call.
 */

/** Who a call counts as: a project's id, the owner's own conversation (`main`), or someone nothing is recorded for (`null`: a group). */
export type Maker = { space?: string } | null;

/** A monitor that did not say which task it is: at work until its conversation has none left. */
const UNKNOWN_TASK = "";

/** Folders and entries looked at, at most: past it nothing is recorded. */
const MAX_FOLDERS = 1_000;
const MAX_ENTRIES = 10_000;

/** Tools that write no file of their own accord; a subagent's own calls are seen as they are made. */
const READ_ONLY = new Set(["Read", "Grep", "Glob", "LS", "WebFetch", "WebSearch", "Agent", "Task", "TaskOutput", "TaskStop", "TodoWrite", "ToolSearch", "SendMessage"]);
const canWrite = (call: ToolCall): boolean => !(READ_ONLY.has(call.name) || call.kind === "read" || call.kind === "grep" || call.kind === "glob" || call.kind === "list"
  || call.kind === "subagent" || (call.kind === "mcp" && call.server === "tomo-internal"));

interface Work { sessionKey: string; agentId?: string; maker: Maker; text: string; /** Where its shell stands. */ cwd?: string; /** The background task it became. */ task?: string }
interface Folder { stamp: string; files: Map<string, FileIdentity>; folders: string[] }
type View = Map<string, FileIdentity>;

export class ShelfOriginWatch {
  private readonly work = new Map<string, Work>();
  private readonly folders = new Map<string, Folder>();
  private view: View | undefined;
  /** The inode of every file seen on the shelf: one that comes back or moves is not new, record or none. */
  private readonly seen = new Set<number>();
  private tail: Promise<void> = Promise.resolve();
  private unnamed = 0;

  constructor(private readonly deps: { workspaceDir: string; /** The record of a task: where it was started. */ parentOf: (taskId: string) => string | undefined; now?: () => number }) {}

  /** Before the call runs: what is there already is not its doing. */
  begin(sessionKey: string, call: ToolCall): Promise<void> {
    if (!canWrite(call)) return Promise.resolve();
    return this.next(async () => {
      await this.look();
      this.work.set(call.callId ?? `unnamed ${this.unnamed++}`, { sessionKey, maker: this.makerOf(sessionKey), text: textOf(call.input), ...(call.caller?.agentId ? { agentId: call.caller.agentId } : {}) });
    });
  }

  /** After it: `task` when it runs on in the background, `created` the path the Write tool says it made, `cwd` where its shell stood. */
  end(callId: string, after: { task?: string; created?: string; cwd?: string } = {}): Promise<void> {
    return this.next(async () => {
      const work = this.work.get(callId);
      if (!work) return;
      if (after.cwd) work.cwd = after.cwd;
      await this.look(after.created === undefined ? undefined : { path: after.created, maker: work.maker });
      if (after.task !== undefined) work.task = after.task;
      else this.work.delete(callId);
    });
  }

  /** The turn's end ends the calls whose own end never came (stopped, refused); the live task list, those that ran on. */
  readonly onEvent = (event: WatchEvent): void => {
    if (event.type === "turn.end") this.drop((work) => work.sessionKey === event.sessionKey && !work.agentId && work.task === undefined);
    if (event.type === "tasks") {
      const live = new Set(event.tasks.map((task) => task.taskId));
      const agents = event.tasks.some((task) => task.taskType !== "local_bash");
      this.drop((work) => work.sessionKey === event.sessionKey && (work.task === UNKNOWN_TASK ? live.size === 0 : work.task ? !live.has(work.task) : !!work.agentId && !agents));
    }
  };

  private drop(which: (work: Work) => boolean): void {
    if (![...this.work.values()].some(which)) return;
    void this.next(async () => {
      const over = [...this.work].filter(([, work]) => which(work));
      if (!over.length) return;
      await this.look();
      for (const [id] of over) this.work.delete(id);
    });
  }

  private next(step: () => Promise<void>): Promise<void> {
    this.tail = this.tail.then(step).catch((err: unknown) => {
      // Not knowing what was there, the next look only starts over.
      this.view = undefined;
      log.warn({ err }, "Could not look at the Shelf; who made its new files is not recorded");
    });
    return this.tail;
  }

  private makerOf(sessionKey: string): Maker {
    let key = sessionKey;
    for (let depth = 0; depth < 8 && isTaskSessionKey(key); depth++) {
      const parent = this.deps.parentOf(taskIdFromSessionKey(key) ?? "");
      if (!parent) return null;
      key = parent;
    }
    if (isTaskSessionKey(key) || isGroupSessionKey(key)) return null;
    const space = spaceIdFromSessionKey(key);
    return space === undefined ? {} : { space };
  }

  /** The one maker at work, when a call of theirs could have named `path`. */
  private soleMaker(path: string): Maker {
    const works = [...this.work.values()];
    const [first] = works;
    if (!first?.maker || works.some((work) => !work.maker || work.maker.space !== first.maker!.space)) return null;
    const name = path.slice(path.lastIndexOf("/") + 1);
    return works.some((work) => (work.cwd !== undefined && this.shelfPathOf(`${work.cwd}${sep}`) !== undefined) || work.text.includes(SHELF_DIR) || work.text.includes(name)) ? first.maker : null;
  }

  private async look(created?: { path: string; maker: Maker }): Promise<void> {
    const before = this.view;
    const now = await this.scan();
    this.view = now;
    const strangers = new Set(now ? [...now.values()].filter((file) => !this.seen.has(file.ino)).map((file) => file.ino) : []);
    for (const ino of strangers) this.seen.add(ino);
    if (!before || !now) return;
    this.record(before, now, strangers, created);
  }

  /** Follows the records to what `now` shows, and adds those of the new files whose maker is known. */
  private record(before: View, now: View, strangers: ReadonlySet<number>, created?: { path: string; maker: Maker }): void {
    const claimed = created?.maker ? { path: this.shelfPathOf(created.path), maker: created.maker } : undefined;
    const changed = [...now].filter(([path, file]) => { const old = before.get(path); return !old || !sameFile(old, file); });
    if (!changed.length && claimed?.path === undefined) return;
    const { origins, state } = readShelfOrigins(this.deps.workspaceDir);
    const byInode = new Map(origins.map((origin) => [origin.ino, origin]));
    const records = new Set(origins);
    const at = (this.deps.now ?? Date.now)();
    let dirty = false;
    const add = (path: string, file: FileIdentity, maker: NonNullable<Maker>) => {
      const record = { path, ...file, ...maker, at };
      records.add(record); byInode.set(file.ino, record); dirty = true;
    };
    for (const [path, file] of changed) {
      const known = byInode.get(file.ino);
      if (known && sameFile(known, file)) {
        if (known.path !== path) { known.path = path; dirty = true; }
        continue;
      }
      const old = before.get(path);
      if (old) {
        // The name stayed: written anew (a new file under it), it keeps its record, or its having none.
        const record = byInode.get(old.ino);
        if (record && sameFile(record, old)) { byInode.delete(old.ino); Object.assign(record, file); byInode.set(file.ino, record); dirty = true; }
        continue;
      }
      const maker = strangers.has(file.ino) ? this.soleMaker(path) : null;
      if (maker) add(path, file, maker);
    }
    const file = claimed?.path === undefined ? undefined : now.get(claimed.path);
    if (file && !byInode.has(file.ino)) add(claimed!.path!, file, claimed!.maker);
    if (dirty && !writeShelfOrigins(this.deps.workspaceDir, [...records], state, new Set(now.keys()))) log.warn({ state }, "Could not write who made the Shelf's files");
  }

  /** An absolute path as the shelf names it. */
  private shelfPathOf(path: string): string | undefined {
    const shelf = shelfDirectory(this.deps.workspaceDir);
    for (const root of [shelf, join(this.deps.workspaceDir, SHELF_DIR)]) if (root && path.startsWith(root + sep)) return path.slice(root.length + 1);
    return undefined;
  }

  /** Every file at the top and one folder down. A folder is read again only when its own time changed (an entry came, went or was replaced). */
  private async scan(): Promise<View | undefined> {
    const dir = shelfDirectory(this.deps.workspaceDir);
    if (!dir) { this.folders.clear(); return new Map(); }
    const top = await this.folder(dir, "");
    if (!top) return undefined;
    const view: View = new Map(top.files);
    if (top.folders.length > MAX_FOLDERS) return undefined;
    const inner = await Promise.all(top.folders.map(async (name) => ({ name, folder: await this.folder(join(dir, name), name) })));
    for (const { name, folder } of inner) for (const [file, identity] of folder?.files ?? []) view.set(`${name}/${file}`, identity);
    for (const name of this.folders.keys()) if (name && !top.folders.includes(name)) this.folders.delete(name);
    return view.size > MAX_ENTRIES ? undefined : view;
  }

  private async folder(path: string, name: string): Promise<Folder | undefined> {
    let entries: Dirent[], stamp: string;
    try {
      const stat = await lstat(path, { bigint: true });
      if (!stat.isDirectory()) return undefined;
      stamp = `${stat.ino}:${stat.mtimeNs}`;
      const known = this.folders.get(name);
      if (known?.stamp === stamp) return known;
      entries = await readdir(path, { withFileTypes: true });
    } catch { this.folders.delete(name); return undefined; }
    if (entries.length > MAX_ENTRIES) return undefined;
    const files = new Map<string, FileIdentity>();
    await Promise.all(entries.map(async (entry) => {
      if (!entry.isFile() || !isShelfName(entry.name)) return;
      try { files.set(entry.name, identityOf(await lstat(join(path, entry.name)))); } catch { /* gone since */ }
    }));
    const folder = { stamp, files, folders: entries.filter((entry) => entry.isDirectory() && isShelfName(entry.name)).map((entry) => entry.name) };
    this.folders.set(name, folder);
    return folder;
  }
}

function textOf(input: unknown): string {
  try { return JSON.stringify(input) ?? ""; } catch { return ""; }
}

let watch: ShelfOriginWatch | undefined;
/** Starts the daemon's one watch; until then the hooks do nothing. Returns how to end it. */
export function watchShelfOrigins(bus: Pick<WatchBus, "subscribe">, deps: ConstructorParameters<typeof ShelfOriginWatch>[0]): () => void {
  const next = new ShelfOriginWatch(deps);
  watch = next;
  const unsubscribe = bus.subscribe(next.onEvent);
  return () => { unsubscribe(); if (watch === next) watch = undefined; };
}

/** Before an approved call on a runtime that reports no call's end: each ends with its turn, so none is known by its id. Never rejects. */
export async function beforeShelfCalls(sessionKey: string, calls: readonly ToolCall[]): Promise<void> {
  for (const call of calls) await watch?.begin(sessionKey, { ...call, callId: undefined });
}

interface AfterCall { cwd?: unknown; tool_use_id?: unknown; tool_name?: unknown; tool_response?: unknown }
/** What a finished call says of itself (Claude's own tools: `Bash` and `Monitor` the task that runs on, `Write` whether it created the file). */
function outcomeOf({ tool_name, tool_response }: AfterCall): { task?: string; created?: string } {
  if (!isRecord(tool_response)) return {};
  if (typeof tool_response.backgroundTaskId === "string") return { task: tool_response.backgroundTaskId };
  if (tool_name === MONITOR_TOOL) return { task: typeof tool_response.taskId === "string" ? tool_response.taskId : UNKNOWN_TASK };
  return tool_name === "Write" && tool_response.type === "create" && typeof tool_response.filePath === "string" ? { created: tool_response.filePath } : {};
}

/** Claude's hooks for it. They answer nothing, so no call is refused or changed by them. */
export function shelfOriginHooks(sessionKey: string) {
  const before = [{ hooks: [async (input: ClaudeHookCallInput) => { await watch?.begin(sessionKey, claudeHookCall(input)); return {}; }] }];
  const after = [{ hooks: [async (input: AfterCall) => {
    if (typeof input.tool_use_id === "string") await watch?.end(input.tool_use_id, { ...outcomeOf(input), ...(typeof input.cwd === "string" ? { cwd: input.cwd } : {}) });
    return {};
  }] }];
  return { PreToolUse: before, PostToolUse: after, PostToolUseFailure: after };
}
