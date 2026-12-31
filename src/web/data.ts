import { Readable } from "node:stream";
import { closeSync, constants, createReadStream, statSync } from "node:fs";
import { lstat, open, realpath, type FileHandle } from "node:fs/promises";
import { basename, extname, join, sep } from "node:path";
import { homedir } from "node:os";
import { log } from "../logger.js";
import { ownerBindings, ownerDisplayName, ownerSessionKey, OWNER_CHANNELS, type OwnerConfig } from "../owner.js";
import { SessionStore } from "../sessions/store.js";
import type { SessionEntry } from "../sessions/types.js";
import { claudeSessionId, replyAtOf } from "../sessions/store-support.js";
import { readHistoryPage, HistoryReadError, type HistoryRecord } from "../sessions/history-reader.js";
import { mapSaid } from "../sessions/said-blocks.js";
import { isGroupSessionKey, legacySessionKeysForBinding, normalizeImessageHandle, parseRawSessionKey, isWellFormedTaskId, spaceIdFromSessionKey, spaceSessionKey, taskIdFromSessionKey, taskSessionKey } from "../sessions/keys.js";
import { isSpaceIcon } from "../spaces/limits.js";
import { SpaceStore, type Space } from "../spaces/store.js";
import { readSubsessionParents, readSubsessionTitles } from "../agent/subsessions/store.js";
import { groupPolicyEntrySchema } from "../config-group-policies.js";
import { isRecord } from "../is-record.js";
import { groupSpending } from "../permissions/group-policy.js";
import { webSessionId, webUploadKey } from "./owner.js";
import { imageSessionSegment, isImageFiledFor } from "../channels/imageStore.js";
import { displayAttachmentFilename } from "../channels/fileStore.js";
import { MAX_STORED_FILE_BYTES } from "../channels/inbound-storage.js";
import { IMAGE_HEAD_BYTES, imageSize, sniffImageType } from "./image-type.js";
import { OutgoingMediaStore, outgoingImagesDir, outgoingMediaDir } from "./outgoing-media.js";
import { MAX_UPLOAD_BYTES } from "./uploads.js";
import type { OpenVideo } from "./api/video.js";
export { sniffImageType };
import { WebError, type SessionTools, type WebShelf, type WebSubsessionAttachment, type WebSubsessionDetail, type WebShelfItem, type WebShelfTrashed, type SubagentBrief, type SubagentPage, type WebCatalog, type WebContext, type WebTodoItem, type WebTodoResolution, type WebTodoResolve, type WebTodos } from "./protocol.js";
import { readWebTodos, webTodo, webTodoResolution } from "./todos-view.js";
import { OWNER_DROP_REASON, TodoChangedError, TodoRuleError, TodoStore, TodoStoreError, todosDirIn, type TodoItem } from "../todos/store.js";
import { canSeeTodo } from "../todos/format.js";
import { DEFAULT_TODOS, type TodoConfig } from "../todos/limits.js";
import { FileLockTimeoutError } from "../file-lock.js";
import { readSessionContext, WebCron } from "./inspection.js";
import { WebConfigReader } from "./config-view.js";
import { MemoryReader } from "../workspace/memory-reader.js";
import { PersonaFiles } from "./persona-files.js";
import { groupMemoryDir, GROUPS_MEMORY_SUBDIR } from "../workspace/memory-index.js";
import { MemoryView, type MemoryViewContext } from "./memory-view.js";
import { AgentNameReader } from "../workspace/agent-name.js";
import { readSubagentBrief, readSubagentModel, readSubagentPage, SubagentReadError } from "./subagent-reader.js";
import { readSessionTools, SessionToolsError } from "./session-tools.js";
import { ToolImages, toolImagesDir } from "./tool-images.js";
import { readHomeAsset, readHomeModel } from "../home/files.js";
import { makeShelfFolder, purgeShelfTrash, removeEmptyShelfFolder, restoreShelfFile, trashShelfFile } from "../shelf/trash.js";
import { livePins, readShelfPins, setShelfPin } from "../shelf/pins.js";
import { OwnerActionLog } from "../owner-actions/log.js";
import { shelfFileDeleted, shelfFileRestored, shelfFolderDeleted, shelfFolderMade, todoClosed, todoReopened } from "../owner-actions/recorders.js";
import { listProjectFiles, projectFilesAt, type WebProjectFiles } from "./project-files.js";
import { isPdfBytes, openShelfFile, readShelf, readShelfFile, shelfKind, shelfVideoType, ShelfUnreadableError } from "../shelf/files.js";
import { LedgerReader } from "../usage/ledger-reader.js";
import { PublicMemoryMarks } from "../memory/public-marks.js";
import { buildCostReport, DEFAULT_RANGE_DAYS, MAX_RANGE_DAYS, type SessionLabel } from "../usage/cost-report.js";
import { addDays, daysBetween, isCalendarDate, localParts } from "../usage/local-time.js";
import { usageDataDir } from "../usage/dir.js";
import { readLatestLimitSample } from "../usage/limits-log.js";
import { ownerTimeZone } from "../usage/owner-zone.js";
import type { HistoryMessage, WebCost, WebDecision, WebMachineSession, WebSkillsLive, WebSkillsView } from "./protocol.js";
import { readSkillsFromDisk, workspaceSkillsDir } from "../workspace/skills-dir.js";

/** `path` with the home folder shown as `~`. */
function tildePath(path: string): string {
  const home = homedir();
  return home && (path === home || path.startsWith(home + sep)) ? "~" + path.slice(home.length) : path;
}
import type { Locale } from "../i18n/locales.js";

export interface WebDataOptions {
  sessionsDir: string;
  sdkSessionsDir: string;
  /** The owner (the web UI always means the owner); undefined = setup required. */
  owner?: OwnerConfig;
  /** The workspace whose public memory the Study browses (never memory/private/). */
  workspaceDir?: string;
  /** Runtime home holding config.json (Study config / MCP view). */
  tomoHome?: string;
  /** `agent.name` from config (null/undefined: read IDENTITY.md in workspaceDir). */
  agentName?: string | null;
  /** `locale` from config: the web UI's default language (null/undefined: the browser's). */
  locale?: Locale | null;
  /** The scheduler's cron store file, passed by the daemon (the web process never derives it). */
  cronDbPath?: string;
  /** `backup.dir` from config, when set: its disk is listed on the Machine page. */
  backupDir?: string;
  /** The todo limits in force (config `todos`), passed by the daemon; absent: the defaults. */
  todoLimits?: Pick<TodoConfig, "maxOpen" | "maxSnoozes">;
  /** Groups whose links get cards: owner-equal ones only, since anyone in a group can make the owner's machine fetch. */
  linkPreviewGroups?: readonly string[];
}

/**
 * `dm:<owner>` when it exists, else the single legacy DM key bound to the
 * owner, none when several match. Everything exposing owner-session data to
 * the browser must use this one rule, or a hidden session leaks another way.
 */
export function selectOwnerSessionKey(owner: OwnerConfig | undefined, keys: readonly string[]): string | undefined {
  if (!owner) return undefined;
  const canonical = ownerSessionKey(owner);
  if (keys.includes(canonical)) return canonical;
  const legacy = [...new Set(OWNER_CHANNELS.flatMap((channel) =>
    ownerBindings(owner, channel).flatMap((bound) => legacySessionKeysForBinding(keys, channel, bound))))];
  if (legacy.length > 1) return undefined;
  return legacy[0] ?? canonical;
}

/**
 * Re-read only when the registry changed (asked once a second while a DM task
 * is on the board). Keyed on inode, size, mtime and ctime: the registry is
 * replaced by rename, so any change is seen at once. Only a successful read is
 * cached; a missing or unreadable file is read every time (fails closed).
 */
function registryKeysReader(options: WebDataOptions): () => string[] {
  const file = SessionStore.registryFile(options.sessionsDir);
  let cached: { signature: string; keys: string[] } | undefined;
  return () => {
    let signature: string | undefined;
    try {
      const st = statSync(file, { bigint: true });
      signature = `${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
    } catch { signature = undefined; }
    if (signature !== undefined && cached?.signature === signature) return [...cached.keys];
    cached = undefined;
    const keys = SessionStore.readSnapshot(options.sessionsDir, options.sdkSessionsDir).map((e) => e.channelKey);
    if (signature !== undefined) cached = { signature, keys: [...keys] };
    return keys;
  };
}

/** Per call, so the next task event honours a registry change (fails closed). */
export function ownerSessionKeyReader(options: WebDataOptions): () => string | undefined {
  const keys = registryKeysReader(options);
  return () => {
    try {
      return selectOwnerSessionKey(options.owner, keys());
    } catch { return undefined; }
  };
}

/** Every key in the session registry, current on each call (daemon side; unreadable reads as none). */
export function sessionKeysReader(options: WebDataOptions): () => string[] {
  const keys = registryKeysReader(options);
  return () => {
    try { return keys(); }
    catch { return []; }
  };
}

/** The model of a session key's subagent, from its transcript (daemon side; never throws). */
export function subagentModelReader(options: WebDataOptions): (sessionKey: string, taskId: string) => Promise<string | undefined> {
  return async (sessionKey, taskId) => {
    try {
      const entry = SessionStore.readSnapshot(options.sessionsDir, options.sdkSessionsDir)
        .find((e) => e.channelKey === sessionKey && claudeSessionId(e));
      return entry ? await readSubagentModel(options.sdkSessionsDir, entry.sdkSessionId, taskId) : undefined;
    } catch { return undefined; }
  };
}

/** Image types the browser may be sent, by extension; the file's signature must agree. */
const MEDIA_TYPES: Record<string, string> = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp", ".heic": "image/heic" };
/** At least the upload cap: a picture the page let the owner send must display. */
const MAX_MEDIA_BYTES = MAX_UPLOAD_BYTES;
/** Channels whose inbound images the store files; "web" uploads are filed under `WEB_IMAGE_KEY`. */
const INBOUND_CHANNELS = new Set(["telegram", "imessage", "web"]);
/** The meta.sessionKey the web channel files the owner's uploads under. */
export const WEB_IMAGE_KEY = webUploadKey();
/** What the browser uploads of the conversation `key` are filed as: the owner's, or that one space's; no other has any. */
function uploadKeysOf(key: string, owner: boolean): string[] {
  const spaceId = spaceIdFromSessionKey(key);
  return owner ? [WEB_IMAGE_KEY] : spaceId !== undefined ? [webUploadKey(spaceId)] : [];
}
/** Most images taken from one message (the UI shows "+N more" past this). */
export const MAX_MESSAGE_IMAGES = 20;

/** As the channels file inbound images (`telegram_<chatId>`, `imessage_<chatGuid>`); the owner's DM spans their bound chats. */
export function imageSessionKeys(key: string, owner: OwnerConfig | undefined, isOwnerSession: boolean): string[] {
  const raw = parseRawSessionKey(key);
  const keys = raw ? [`${raw.channelName}_${raw.chatId}`] : [];
  if (isOwnerSession && owner) {
    for (const id of ownerBindings(owner, "telegram")) keys.push(`telegram_${id}`);
    // A chat GUID can carry the handle in any written form: each is tried.
    for (const handle of ownerBindings(owner, "imessage")) {
      const normal = normalizeImessageHandle(handle);
      const forms = new Set([handle, normal, ...(normal.startsWith("+") ? [normal.slice(1), `tel:${normal}`] : [])]);
      for (const form of forms) for (const service of ["any", "iMessage", "SMS", "RCS"]) keys.push(`imessage_${service};-;${form}`);
    }
  }
  return keys;
}

/** From the image/sticker markers at the start of a message (channels/imageStore.ts), capped at MAX_MESSAGE_IMAGES. */
export function imagePaths(content: string): string[] {
  const out: string[] = [];
  const lead = /^(?:\s*\[[^\]]*\])*/.exec(content)?.[0] ?? "";
  for (const match of lead.matchAll(/\[Sent (?:an image|a sticker|\d+ images|\d+ stickers), saved to:? ([^;\]]+)/g)) {
    for (const path of match[1]?.split(/,\s+/) ?? []) if (path.trim().startsWith("/") && out.length < MAX_MESSAGE_IMAGES) out.push(path.trim());
  }
  return out;
}

/** Most files taken from one message's markers: past any channel's own per-message count, so every card a message shows opens. */
const MAX_MESSAGE_FILES = 100;
const TODO_LOCK_WAIT_MS = 1_000;
/** Inbound files the web may hand out: whatever the channels keep. Streamed, never read whole. */
export const MAX_ATTACHMENT_BYTES = MAX_STORED_FILE_BYTES;
/** Where the channels file inbound files and documents (channels/fileStore.ts, documentStore.ts). */
const ATTACHMENT_ROOTS = ["incoming-files", "incoming-documents"];

/**
 * From the file and document markers at the start of a message (fileStore.ts,
 * documentStore.ts), capped at MAX_MESSAGE_FILES. A file notice reads
 * `<name> (<type>, <size>) saved to <path>`, joined by "; ".
 */
export function attachmentPaths(content: string): string[] {
  const out: string[] = [];
  const lead = /^(?:\s*\[[^\]]*\])*/.exec(content)?.[0] ?? "";
  const push = (path: string) => { if (path.startsWith("/") && out.length < MAX_MESSAGE_FILES) out.push(path); };
  for (const match of lead.matchAll(/\[Sent (?:a file|\d+ files): ([^\]]*)\]/g)) {
    for (const [, path] of match[1]?.matchAll(/\) saved to (\/.+?)(?=; |\. Contents |\. Nothing |\.?$)/g) ?? []) if (path !== undefined) push(path);
  }
  for (const match of lead.matchAll(/\[Sent (?:a document|\d+ documents), saved to:? ([^;\]]+)/g)) {
    for (const path of match[1]?.split(/,\s+/) ?? []) push(path.trim());
  }
  return out;
}

/**
 * What the sender called each file a message's file markers name, by its
 * stored path: the stored name is ASCII, so only the notice still says it.
 * The name may hold spaces and parentheses, never ";" or "/": it ends at the
 * "(type, size)" before " saved to". Says nothing of which paths may be
 * opened: that is {@link attachmentPaths} and the gates. A typed marker can
 * imitate one, so the name is cleaned again as a sender's is.
 */
export function attachmentNames(content: string): Map<string, string> {
  const out = new Map<string, string>();
  const lead = /^(?:\s*\[[^\]]*\])*/.exec(content)?.[0] ?? "";
  for (const match of lead.matchAll(/\[Sent (?:a file|\d+ files)(: [^\]]*)\]/g)) {
    for (const [, name, path] of match[1]?.matchAll(/(?:^:\s*|;\s*)([^;]+?) \([^()]*\) saved to (\/.+?)(?=; |\. Contents |\. Nothing |\.?$)/g) ?? []) {
      if (name !== undefined && path !== undefined && out.size < MAX_MESSAGE_FILES) out.set(path, displayAttachmentFilename(name, undefined));
    }
  }
  return out;
}

/** `HHMMSS_<session>_<rest>`, the session part whole, case-insensitive. */
export function isAttachmentFiledFor(filename: string, sessionKeys: readonly string[]): boolean {
  const rest = /^\d{6}_(.+)$/.exec(filename.toLowerCase())?.[1];
  if (rest === undefined) return false;
  return sessionKeys.some((key) => {
    const segment = `${imageSessionSegment(key).toLowerCase()}_`;
    return rest.startsWith(segment) && /^[a-z0-9._-]+$/.test(rest.slice(segment.length));
  });
}

/** Adds the files a message's markers name that were filed under `filedAs`, and what the sender called each. */
function admitFiles(content: string, filedAs: readonly string[], files: Set<string>, names: Map<string, string>): void {
  for (const path of attachmentPaths(content)) if (isAttachmentFiledFor(basename(path), filedAs)) files.add(path);
  for (const [path, name] of attachmentNames(content)) if (files.has(path)) names.set(path, name);
}

/**
 * The last fields of every catalog card: when the session was last active, when Tomo last said something
 * in it, and how much context it uses. A session the registry does not hold yet (a new space) reads as
 * never active, nothing said, nothing used.
 */
function sessionActivity(entry: SessionEntry | undefined): Pick<WebCatalog["sessions"][number], "lastActiveAt" | "lastReplyAt" | "stats"> {
  return {
    lastActiveAt: entry?.lastActiveAt ?? null,
    lastReplyAt: (entry && replyAtOf(entry)) ?? null,
    stats: { contextUsed: entry?.stats?.contextUsed ?? 0, contextMax: entry?.stats?.contextMax ?? 0, contextEstimated: entry?.stats?.contextEstimated },
  };
}

/** A checked file (`file.fd`, open) as the video routes read it. */
/** The questions `messages` put to the owner, by id. Without the daemon's word on one, its message stays the numbered text it is. */
async function askedOn(messages: readonly HistoryRecord[], decisions?: (ids: number[]) => Promise<WebDecision[]>): Promise<Map<number, WebDecision>> {
  const ids = [...new Set(messages.flatMap((m) => m.asks ?? []))];
  if (!decisions || ids.length === 0) return new Map();
  return new Map((await decisions(ids).catch(() => [])).map((decision) => [decision.id, decision]));
}

const openVideo = (file: { fd: number; size: number; name: string }, type: string): OpenVideo => ({
  name: file.name, type, size: file.size,
  read: (start, end) => createReadStream("", { fd: file.fd, start, end }), close: () => { closeSync(file.fd); },
});

/** Runs in the web process. Never imports the live Agent or starts services. */
export class WebData {
  readonly memory?: MemoryReader;
  /** The Memory page's sections, over {@link memory}. */
  readonly memoryView?: MemoryView;
  /** The workspace's persona files (SOUL.md, AGENT.md, IDENTITY.md, CONTINUITY.md): read, and saved by the owner. */
  readonly persona?: PersonaFiles;
  readonly cron: WebCron;
  readonly config?: WebConfigReader;
  private readonly outgoing: OutgoingMediaStore;
  private readonly toolImages: ToolImages;
  private readonly agent: AgentNameReader;
  private readonly ownerActions: OwnerActionLog;
  constructor(private readonly options: WebDataOptions) {
    this.ownerActions = new OwnerActionLog(options.cronDbPath);
    this.outgoing = new OutgoingMediaStore(options.tomoHome ? outgoingMediaDir(options.tomoHome) : undefined,
      options.workspaceDir ? { legacyDir: outgoingImagesDir(options.workspaceDir) } : {});
    this.toolImages = new ToolImages(options.tomoHome ? toolImagesDir(options.tomoHome) : undefined);
    this.agent = new AgentNameReader({ configured: options.agentName, workspaceDir: options.workspaceDir });
    if (options.workspaceDir) {
      this.memory = new MemoryReader(options.workspaceDir);
      this.persona = new PersonaFiles(options.workspaceDir, this.ownerActions);
      // The loop's marks from tomo.db, through public-marks only (no text, nothing private).
      const dbPath = options.cronDbPath ?? (options.tomoHome ? join(options.tomoHome, "data", "tomo.db") : undefined);
      this.memoryView = new MemoryView(this.memory, () => this.memoryContext(), undefined, dbPath ? new PublicMemoryMarks(dbPath) : undefined);
    }
    if (options.tomoHome) this.config = new WebConfigReader(options.tomoHome);
    // A job made in the Study is for the owner's own conversation (dm:<owner>), the key the daemon delivers it to.
    this.cron = new WebCron(options.cronDbPath, () => options.owner ? ownerSessionKey(options.owner) : undefined, this.ownerActions);
  }

  private ledger?: LedgerReader;

  /** Every group in the registry and its memory folder, for the Memory page. */
  private memoryContext(): MemoryViewContext {
    const owner = this.options.owner;
    return {
      ownerNames: owner ? [owner.name, ...(owner.displayName ? [owner.displayName] : [])] : [],
      groups: () => {
        const groups: ReturnType<MemoryViewContext["groups"]> = new Map();
        let entries: ReturnType<typeof SessionStore.readSnapshot> = [];
        try { entries = SessionStore.readSnapshot(this.options.sessionsDir, this.options.sdkSessionsDir); } catch { /* names only: the page shows folders without */ }
        for (const entry of entries) {
          if (!isGroupSessionKey(entry.channelKey)) continue;
          const dir = groupMemoryDir(entry.channelKey).slice(GROUPS_MEMORY_SUBDIR.length + 1);
          const channel = parseRawSessionKey(entry.channelKey)?.channelName ?? "";
          groups.set(dir, { ...(entry.chatTitle ? { title: entry.chatTitle } : {}), channel, sessionId: webSessionId(entry.channelKey) });
        }
        return groups;
      },
    };
  }

  /**
   * The owner's zone from their public people record (the web process never
   * reads memory/private), else this machine's. Per request, so an edit after
   * a trip applies at once.
   */
  ownerTimeZone(): string {
    return ownerTimeZone(this.options.owner, this.options.workspaceDir);
  }

  /** Fill the ledger cache with the last 13 month files (the default view and its year); never throws. */
  warmCost(): void {
    if (!this.options.tomoHome) return;
    try {
      this.ledger ??= new LedgerReader(usageDataDir(this.options.tomoHome));
      this.ledger.rows(this.ledger.files().slice(-13));
    } catch { /* the first request reads instead */ }
  }

  /** Inclusive local dates, default the last 30 days; the ledger cache reads only rows appended since. */
  async cost(query: { from?: string | null; to?: string | null; top?: string | null }, now = Date.now()): Promise<WebCost> {
    if (!this.options.tomoHome) throw new WebError(503, "cost_unavailable");
    const timeZone = this.ownerTimeZone();
    const today = localParts(now, timeZone).date;
    const to = query.to ?? today;
    const from = query.from ?? addDays(to, -(DEFAULT_RANGE_DAYS - 1));
    if (!isCalendarDate(from) || !isCalendarDate(to)) throw new WebError(400, "invalid_range");
    const span = daysBetween(from, to) + 1;
    if (span < 1 || span > MAX_RANGE_DAYS) throw new WebError(400, "invalid_range");
    let top: number | undefined;
    if (query.top !== undefined && query.top !== null) {
      if (!/^\d{1,2}$/.test(query.top)) throw new WebError(400, "invalid_range");
      top = Number(query.top);
    }
    const dir = usageDataDir(this.options.tomoHome);
    this.ledger ??= new LedgerReader(dir);
    const catalog = this.catalog();
    const idByKey = new Map([...catalog.keys].map(([id, key]) => [key, id]));
    const entries = new Map(SessionStore.readSnapshot(this.options.sessionsDir, this.options.sdkSessionsDir).map((e) => [e.channelKey, e]));
    const owner = this.options.owner;
    const labels = new Map<string, SessionLabel>();
    let taskTitles: Map<string, string> | undefined;
    const taskTitle = (id: string): string | undefined => {
      // Read once per report, read-only (a consistent snapshot of the
      // database, never an import), and best-effort: a cost page must not
      // fail because the task table is not there.
      taskTitles ??= readSubsessionTitles(this.options.cronDbPath ?? join(this.options.tomoHome!, "data", "tomo.db"));
      return taskTitles.get(id);
    };
    const describeSession = (key: string): SessionLabel => {
      let label = labels.get(key);
      if (label) return label;
      const id = idByKey.get(key);
      const group = isGroupSessionKey(key);
      const taskId = taskIdFromSessionKey(key);
      if (taskId) {
        label = { label: taskTitle(taskId) ?? "Task", kind: "task" };
      } else if (id && id === catalog.ownerId) label = { id, label: owner ? `${ownerDisplayName(owner)} (DM)` : "Owner conversation", kind: "dm" };
      else if (group) label = { ...(id ? { id } : {}), label: entries.get(key)?.chatTitle || "Group conversation", kind: "group" };
      else label = { label: entries.get(key)?.chatTitle || "Other conversation", kind: "other" };
      labels.set(key, label);
      return label;
    };
    const sample = readLatestLimitSample(join(dir, "limits.ndjson"));
    const limits = sample ? {
      sampledAt: sample.ts, source: sample.source,
      windows: sample.windows.map(({ window, label, group, scoped, percent, resetsAt, status }) =>
        ({ window, label, group, scoped, percent, resetsAt, status })),
    } : null;
    // Spend by group: its own conversation and the sub-sessions it owns (read once per report, best-effort).
    let taskParents: Map<string, string> | undefined;
    const groupOf = (key: string): string | undefined => {
      if (isGroupSessionKey(key)) return key;
      const taskId = taskIdFromSessionKey(key);
      if (!taskId) return undefined;
      taskParents ??= readSubsessionParents(this.options.cronDbPath ?? join(this.options.tomoHome!, "data", "tomo.db"));
      const parent = taskParents.get(taskId);
      return parent !== undefined && isGroupSessionKey(parent) ? parent : undefined;
    };
    const dailyBudgets = await this.groupDailyBudgets();
    return buildCostReport(this.ledger, { from, to, timeZone, now, top, describeSession, limits, groupOf, dailyBudgets });
  }

  /** Each group's `budget.dailyUsd` in the saved config.json, as the daemon reads it; none when it can't be read. */
  private async groupDailyBudgets(): Promise<Map<string, number>> {
    const budgets = new Map<string, number>();
    let value: Record<string, unknown> | null;
    try { value = (await this.config?.read())?.value ?? null; } catch { return budgets; }
    const policies = value?.groupPolicies;
    if (!isRecord(policies)) return budgets;
    for (const [key, raw] of Object.entries(policies)) {
      const entry = groupPolicyEntrySchema.safeParse(raw);
      if (!entry.success) continue;
      const { dailyUsd } = groupSpending(key, { groupPolicies: { [key]: entry.data } });
      if (dailyUsd !== undefined) budgets.set(key, dailyUsd);
    }
    return budgets;
  }

  /** Read, never written; scoped to what the owner's conversation sees. */
  todos(): Promise<WebTodos> {
    const { tomoHome, todoLimits } = this.options;
    if (!tomoHome) return Promise.reject(new WebError(503, "todos_unavailable"));
    return readWebTodos({ dir: todosDirIn(tomoHome), limits: todoLimits, ...this.todoScope() });
  }

  private todoScope(): { ownerKey: string | undefined; groupTitle: (key: string) => string } {
    const { owner, sessionsDir, sdkSessionsDir } = this.options;
    let titles: Map<string, string | undefined> | undefined;
    return {
      ownerKey: owner ? ownerSessionKey(owner) : undefined,
      groupTitle: (key) => {
        titles ??= new Map(SessionStore.readSnapshot(sessionsDir, sdkSessionsDir).map((e) => [e.channelKey, e.chatTitle]));
        return titles.get(key) || "Group conversation";
      },
    };
  }

  /** Whether the todo routes can write: there is a home and an owner (bootstrap `capabilities.todoActions`, `todoAsk`). */
  todosWritable(): boolean { return !!this.options.tomoHome && !!this.options.owner; }

  /**
   * Closes a todo as the owner, where `todo_resolve` does; 409 when it is no
   * longer as the page showed it. The same request again (its answer was
   * lost) answers the same and records nothing.
   */
  resolveTodo(id: string, { action, updatedAt }: WebTodoResolve): WebTodoResolution {
    return this.writeTodo((store, visible) => {
      const { record, already } = store.resolve(id, { action, by: "owner", seen: updatedAt, ...(action === "drop" ? { reason: OWNER_DROP_REASON } : {}) }, Date.now(), visible);
      if (!record || (already && (record.resolved_by !== "owner" || record.resolution !== action || Date.parse(record.updated_at) !== updatedAt))) throw new TodoChangedError(id);
      if (!already) this.ownerActions.record(todoClosed(record));
      return webTodoResolution(record, this.todoScope());
    });
  }

  /** Undoes the owner's own resolve: the todo is back as it was. */
  reopenTodo(id: string, resolvedAt: number): WebTodoItem {
    return this.writeTodo((store, visible) => {
      const { item, from } = store.reopen(id, resolvedAt, visible);
      if (from) this.ownerActions.record(todoReopened(item, from));
      return webTodo(item, this.todoScope());
    });
  }

  /** The store and what the owner's conversation may touch, its refusals as the API's (no path or file text). */
  private writeTodo<T>(write: (store: TodoStore, visible: (item: TodoItem) => boolean) => T): T {
    const { tomoHome, todoLimits } = this.options;
    const { ownerKey } = this.todoScope();
    if (!tomoHome || ownerKey === undefined) throw new WebError(503, "todos_unavailable");
    // The wait blocks this process, so it is short: every writer holds the lock for milliseconds.
    const store = new TodoStore(todosDirIn(tomoHome), { ...DEFAULT_TODOS, ...todoLimits }, { timeoutMs: TODO_LOCK_WAIT_MS });
    try { return write(store, (item) => canSeeTodo(item, ownerKey)); }
    catch (error) {
      if (error instanceof TodoChangedError) throw new WebError(409, "todo_changed");
      if (error instanceof TodoRuleError) throw new WebError(404, "todo_not_found");
      if (error instanceof TodoStoreError || error instanceof FileLockTimeoutError) throw new WebError(503, "todos_unavailable");
      throw error;
    }
  }

  /** The titles the sidebar already shows. Unreadable: none. */
  machineSessions(ids: ReadonlySet<string>): Map<string, WebMachineSession> {
    const found = new Map<string, WebMachineSession>();
    const { owner, sessionsDir, sdkSessionsDir, cronDbPath, tomoHome } = this.options;
    try {
      const entries = SessionStore.readSnapshot(sessionsDir, sdkSessionsDir);
      const ownerKey = selectOwnerSessionKey(owner, entries.map((entry) => entry.channelKey));
      let titles: Map<string, string> | undefined;
      for (const { sdkSessionId, channelKey, chatTitle } of entries) {
        if (!sdkSessionId || !ids.has(sdkSessionId)) continue;
        const taskId = taskIdFromSessionKey(channelKey) ?? null;
        if (taskId && tomoHome) titles ??= readSubsessionTitles(cronDbPath ?? join(tomoHome, "data", "tomo.db"));
        found.set(sdkSessionId, taskId ? { kind: "task", taskId, title: titles?.get(taskId) ?? null }
          : { kind: channelKey === ownerKey ? "owner" : isGroupSessionKey(channelKey) ? "group" : "other", taskId: null, title: channelKey === ownerKey ? null : chatTitle || null });
      }
    } catch { /* The page shows the processes without their conversations. */ }
    return found;
  }

  /** What the UI calls the agent (re-read per call; IDENTITY.md is cached by mtime). */
  agentName(): string { return this.agent.name(); }
  /** The configured locale, if any (the browser falls back to its own language). */
  locale(): Locale | undefined { return this.options.locale ?? undefined; }

  /** Context usage, estimated breakdown and rollups of a session the catalog shows. */
  async context(id: string): Promise<WebContext> {
    const key = this.catalog().keys.get(id);
    if (!key) throw new WebError(404, "session_not_found");
    const entry = SessionStore.readSnapshot(this.options.sessionsDir, this.options.sdkSessionsDir).find((item) => item.channelKey === key);
    return readSessionContext(entry, this.options.sdkSessionsDir);
  }

  /** The owner's spaces as the store has them; null when it cannot be read (the daemon refuses writes to them then too). */
  private spaces(): Space[] | null {
    if (!this.options.tomoHome) return [];
    try { return new SpaceStore(this.options.tomoHome).list(); } catch { return null; }
  }

  catalog(): WebCatalog & { keys: Map<string, string> } {
    const entries = SessionStore.readSnapshot(this.options.sessionsDir, this.options.sdkSessionsDir);
    const owner = this.options.owner;
    const stableOwnerId = owner ? webSessionId(ownerSessionKey(owner)) : null;
    const ownerKey = selectOwnerSessionKey(owner, entries.map((e) => e.channelKey));
    const keys = new Map<string, string>();
    const sessions: WebCatalog["sessions"] = [];
    // The owner's conversation goes by the owner's name (`displayName`, else `name`).
    const ownerTitle = owner ? ownerDisplayName(owner) : "Owner conversation";
    for (const entry of entries) {
      const group = isGroupSessionKey(entry.channelKey);
      if (!group && entry.channelKey !== ownerKey) continue;
      const id = group ? webSessionId(entry.channelKey) : stableOwnerId!;
      keys.set(id, entry.channelKey);
      sessions.push(group ? this.groupCard(id, entry) : { id, title: ownerTitle, kind: "dm", writable: true, linkPreviews: true,
        ...sessionActivity(entry) });
    }
    if (ownerKey && !keys.has(stableOwnerId!)) {
      const id = stableOwnerId!;
      keys.set(id, ownerKey);
      sessions.unshift({ id, title: ownerTitle, kind: "dm", writable: true, linkPreviews: true,
        ...sessionActivity(undefined) });
    }
    // Only with an owner: a space is the owner's alone. No link cards: a space's drafts stay on this Mac.
    const spaces = ownerKey ? this.spaces() : [];
    for (const space of spaces ?? []) {
      const key = spaceSessionKey(space.id);
      const id = webSessionId(key);
      const entry = entries.find((e) => e.channelKey === key);
      keys.set(id, key);
      sessions.push({ id, title: space.title, kind: "space", writable: true, ...(isSpaceIcon(space.icon) ? { icon: space.icon } : {}),
        ...(space.coordinator === true ? { project: true as const } : {}), ...sessionActivity(entry) });
    }
    return { sessions, keys, ownerId: ownerKey ? stableOwnerId : null, setupRequired: ownerKey ? false : owner ? "ambiguous" : "owner",
      ...(spaces === null ? { spacesUnreadable: true as const } : {}) };
  }

  /** A group as the catalog lists it: read-only, link cards only where the owner turned them on. */
  private groupCard(id: string, entry: SessionEntry): WebCatalog["sessions"][number] {
    return { id, title: entry.chatTitle || "Group conversation",
      kind: "group", writable: false, ...(this.options.linkPreviewGroups?.includes(entry.channelKey) ? { linkPreviews: true } : {}),
      ...sessionActivity(entry) };
  }

  /** `sessionKey` comes from the daemon's task gate; the SDK session is the key's current one. */
  async subagent(sessionKey: string, taskId: string, cursor: { before?: number; after?: number }): Promise<SubagentPage> {
    const entry = SessionStore.readSnapshot(this.options.sessionsDir, this.options.sdkSessionsDir)
      .find((e) => e.channelKey === sessionKey && claudeSessionId(e));
    if (!entry) throw new WebError(404, "transcript_not_found");
    try { return await readSubagentPage(this.options.sdkSessionsDir, entry.sdkSessionId, taskId, cursor); }
    catch (error) {
      if (error instanceof SubagentReadError) throw new WebError(
        error.code === "invalid_cursor" ? 400 : error.code === "transcript_reset" ? 409 : 404, error.code);
      throw error;
    }
  }

  /** Per session: only paths named by an image marker in a history page served for it. */
  private media = new Map<string, Set<string>>();
  /** The same for inbound files and documents (attachmentFile). */
  private files = new Map<string, Set<string>>();
  /** What the sender called a file `files` lists, by session and stored path (attachmentNames). Absent: the stored name is all there is. */
  private fileNames = new Map<string, Map<string, string>>();

  /**
   * Only if the session is visible, a served history page named the path, its
   * real path is under memory/incoming-images (not memory/private), and it is
   * a renderable image of at most MAX_MEDIA_BYTES.
   */
  async mediaFile(id: string, path: string): Promise<{ type: string; bytes: Buffer }> {
    // Named by a served history page, or one of the conversation's own browser
    // uploads (an interrupted request's bubble shows them, and its resend
    // takes them back, before any history names them).
    const catalog = this.catalog();
    const key = catalog.keys.get(id);
    const named = this.media.get(id)?.has(path) || (key !== undefined && isImageFiledFor(basename(path), uploadKeysOf(key, id === catalog.ownerId)));
    if (key === undefined || !named) throw new WebError(404, "media_not_found");
    try { return await this.readImage(path, (file) => file.readFile()); }
    catch (error) { throw error instanceof WebError ? error : new WebError(404, "media_not_found"); }
  }

  /** The file part of mediaFile's checks (a refusal is a WebError); `read` gets the bytes, whole or their head. */
  private async readImage(path: string, read: (file: FileHandle) => Promise<Buffer>): Promise<{ type: string; bytes: Buffer }> {
    const refuse = () => new WebError(404, "media_not_found");
    if (!this.options.workspaceDir) throw refuse();
    const type = MEDIA_TYPES[extname(path).toLowerCase()];
    if (!type) throw refuse();
    let file: FileHandle | undefined;
    try {
      const root = await realpath(join(this.options.workspaceDir, "memory", "incoming-images"));
      const privateRoot = join(await realpath(join(this.options.workspaceDir, "memory")), "private");
      const real = await realpath(path);
      if (!real.startsWith(root + sep) || real.startsWith(privateRoot + sep)) throw refuse();
      file = await open(real, constants.O_RDONLY | constants.O_NOFOLLOW);
      const stat = await file.stat();
      // The store never hard-links; a second link could alias a file elsewhere.
      if (!stat.isFile() || stat.nlink > 1 || stat.size > MAX_MEDIA_BYTES) throw refuse();
      const bytes = await read(file);
      if (sniffImageType(bytes.subarray(0, 16)) !== type) throw refuse();
      return { type, bytes };
    } finally { await file?.close(); }
  }

  /** By path: a filed picture never changes. null: its file does not say (HEIC, damaged, refused). */
  private sizes = new Map<string, Promise<[number, number] | null>>();
  /** For a picture the caller found this session may show. */
  private pictureSize(path: string): Promise<[number, number] | null> {
    const known = this.sizes.get(path);
    if (known) return known;
    if (this.sizes.size >= 4096) this.sizes.clear();
    const size = this.readPictureSize(path).catch((error: unknown) => {
      // Missing, or a read that failed: it may be there next time. A refusal stays one.
      if (!(error instanceof WebError)) this.sizes.delete(path);
      return null;
    });
    this.sizes.set(path, size);
    return size;
  }
  private async readPictureSize(path: string): Promise<[number, number] | null> {
    // Most say it at once; a photo may have its preview and colour profile first.
    for (const length of [16 * 1024, IMAGE_HEAD_BYTES]) {
      const { type, bytes } = await this.readImage(path, async (file) => {
        const { buffer, bytesRead } = await file.read(Buffer.alloc(length), 0, length, 0);
        return buffer.subarray(0, bytesRead);
      });
      const size = imageSize(bytes);
      if (size) return [size.width, size.height];
      if (type !== "image/jpeg" || bytes.length < length) return null;
    }
    return null;
  }

  /** The checks of src/home/files.ts; every refusal the same 404, so nothing about other files leaks. */
  homeAsset(name: string): { type: string; bytes: Buffer } {
    let decoded: string;
    try { decoded = decodeURIComponent(name); } catch { throw new WebError(404, "asset_not_found"); }
    const file = this.options.workspaceDir ? readHomeAsset(this.options.workspaceDir, decoded) : undefined;
    if (!file) throw new WebError(404, "asset_not_found");
    return file;
  }

  /** A home model's bytes, by the same checks; the same 404. */
  homeModel(name: string): { type: string; bytes: Buffer } {
    let decoded: string;
    try { decoded = decodeURIComponent(name); } catch { throw new WebError(404, "asset_not_found"); }
    const file = this.options.workspaceDir ? readHomeModel(this.options.workspaceDir, decoded) : undefined;
    if (!file) throw new WebError(404, "asset_not_found");
    return file;
  }

  /** For when no live session can say what it loaded. Unreadable is "unavailable", never an empty list. */
  async skills(live: WebSkillsLive): Promise<WebSkillsView> {
    const { workspaceDir } = this.options;
    const folder = workspaceDir ? tildePath(workspaceSkillsDir(workspaceDir)) + "/" : null;
    if (live && live !== "none") return { source: "live", ...live, folder, noLive: null };
    const noLive = live === "none" ? "no-session" : "no-answer";
    const list = workspaceDir ? await readSkillsFromDisk(workspaceDir) : null;
    return list ? { source: "disk", ...list, folder, noLive } : { source: "unavailable", skills: [], truncated: false, folder, noLive };
  }

  /** A shelf that exists but cannot be read is a 503, never an empty shelf. */
  async shelf(): Promise<WebShelf> {
    if (!this.options.workspaceDir) throw new WebError(503, "shelf_unreadable");
    this.purgeShelfTrash();
    try {
      const listing = await readShelf(this.options.workspaceDir);
      return { ...listing, pins: livePins(readShelfPins(this.options.workspaceDir), listing) };
    }
    catch (error) {
      if (error instanceof ShelfUnreadableError) throw new WebError(503, "shelf_unreadable");
      throw error;
    }
  }

  private shelfPurgedAt = 0;
  /** Expired trash goes at most once an hour, as the shelf is read or written (src/shelf/trash.ts). */
  private purgeShelfTrash(): void {
    const now = Date.now();
    if (!this.options.workspaceDir || now - this.shelfPurgedAt < 3_600_000) return;
    this.shelfPurgedAt = now;
    const { kept } = purgeShelfTrash(this.options.workspaceDir, now);
    if (kept.length) log.warn({ trashIds: kept }, "Expired Shelf trash entries left whole: not as a delete leaves them");
  }

  /** Whether the shelf routes can delete at all: there is a workspace (bootstrap `capabilities.shelfDelete`). */
  shelfDeletable(): boolean { return !!this.options.workspaceDir; }

  /**
   * Moves a shelf file to its trash (src/shelf/trash.ts); every refusal the same 404, a newer version 409,
   * a failure after the checks 500 (the file is still there).
   */
  shelfDelete(name: string, updatedAt: number): WebShelfTrashed {
    if (!this.options.workspaceDir) throw new WebError(404, "shelf_file_not_found");
    this.purgeShelfTrash();
    const result = trashShelfFile(this.options.workspaceDir, name, updatedAt);
    if ("refused" in result && (result.refused === "suspect" || result.refused === "unverified")) {
      log.warn({ trashId: result.id, reason: result.refused }, result.refused === "suspect"
        ? "Shelf delete moved something other than the file it checked into the trash; kept there, marked suspect, never purged"
        : "Shelf delete moved the file into the trash but could not mark it checked; it stays there, out of the app's reach");
      throw new WebError(409, "shelf_file_quarantined", { trashId: result.id, trashPath: `shelf/.trash/${result.id}`, reason: result.refused });
    }
    if ("refused" in result) {
      throw result.refused === "changed" ? new WebError(409, "shelf_file_changed")
        : result.refused === "failed" ? new WebError(500, "shelf_delete_failed") : new WebError(404, "shelf_file_not_found");
    }
    // A deleted file is unpinned (put back, it comes back unpinned); a failure here leaves a stale pin, never shown.
    setShelfPin(this.options.workspaceDir, name, false);
    this.ownerActions.record(shelfFileDeleted(name, result.trashed.id));
    return result.trashed;
  }

  /** Removes an empty shelf folder (its files deleted one by one first); 409 when anything is still in it. Its pin goes with it. */
  shelfDeleteFolder(name: string): void {
    if (!this.options.workspaceDir) throw new WebError(404, "shelf_folder_not_found");
    const result = removeEmptyShelfFolder(this.options.workspaceDir, name);
    if ("refused" in result) {
      throw result.refused === "not_empty" ? new WebError(409, "shelf_folder_not_empty")
        : result.refused === "failed" ? new WebError(500, "shelf_folder_delete_failed") : new WebError(404, "shelf_folder_not_found");
    }
    setShelfPin(this.options.workspaceDir, `${name}/`, false);
    this.ownerActions.record(shelfFolderDeleted(name));
  }

  /** Makes an empty shelf folder again (the Undo of deleting one that had no files); 409 when something is at the name. */
  shelfMakeFolder(name: string): void {
    if (!this.options.workspaceDir) throw new WebError(404, "shelf_folder_not_found");
    const result = makeShelfFolder(this.options.workspaceDir, name);
    if ("refused" in result) {
      throw result.refused === "taken" ? new WebError(409, "shelf_folder_exists")
        : result.refused === "invalid" ? new WebError(400, "invalid_shelf_folder") : new WebError(500, "shelf_folder_create_failed");
    }
    this.ownerActions.record(shelfFolderMade(name));
  }

  /** Pins or unpins a shelf file or folder (src/shelf/pins.ts): the pins after; 404 for anything not there, 409 when full. */
  shelfPin(path: string, pinned: boolean): string[] {
    if (!this.options.workspaceDir) throw new WebError(404, "shelf_file_not_found");
    const result = setShelfPin(this.options.workspaceDir, path, pinned);
    if ("refused" in result) {
      throw result.refused === "full" ? new WebError(409, "shelf_pins_full")
        : result.refused === "failed" ? new WebError(500, "shelf_pin_failed") : new WebError(404, "shelf_file_not_found");
    }
    return result.pins;
  }

  /** Puts a trashed shelf file back; 409 when its name was taken meanwhile; null when back but not listable just after. */
  async shelfRestore(id: string): Promise<WebShelfItem | null> {
    if (!this.options.workspaceDir) throw new WebError(404, "shelf_trash_not_found");
    const result = await restoreShelfFile(this.options.workspaceDir, id);
    if ("refused" in result) {
      throw result.refused === "taken" ? new WebError(409, "shelf_name_taken")
        : result.refused === "failed" ? new WebError(500, "shelf_restore_failed") : new WebError(404, "shelf_trash_not_found");
    }
    this.ownerActions.record(...shelfFileRestored(result.path, id));
    return result.item ?? null;
  }

  /** A project's files folder, by its page's id (project-files.ts): 404 for anything that is no project. */
  projectFilesAt(sessionId: string): string { return projectFilesAt(this.options.tomoHome, sessionId); }
  projectFiles(sessionId: string): Promise<WebProjectFiles> { return listProjectFiles(this.options.workspaceDir, this.projectFilesAt(sessionId)); }

  /** The checks of src/shelf/files.ts (at most 50 MB); every refusal the same 404. `at`: a project's files folder in place of the Shelf. */
  shelfFile(name: string, at?: string): { bytes: Buffer; name: string } {
    const refuse = () => new WebError(404, "shelf_file_not_found");
    const file = this.options.workspaceDir ? openShelfFile(this.options.workspaceDir, name, at) : undefined;
    if (!file) throw refuse();
    const bytes = readShelfFile(file);
    if (!bytes) throw refuse();
    return { bytes, name: file.name };
  }

  /** Also `%PDF-` bytes: the name alone is never trusted. */
  shelfPdf(name: string, at?: string): { bytes: Buffer; name: string } {
    if (shelfKind(name) !== "pdf") throw new WebError(404, "shelf_file_not_found");
    const file = this.shelfFile(name, at);
    if (!isPdfBytes(file.bytes)) throw new WebError(404, "shelf_file_not_found");
    return file;
  }

  /**
   * A shelf video for the page's `<video>`: shelfFile's checks and a video
   * extension (shelfVideoType), the same 404 otherwise.
   */
  shelfVideo(name: string, at?: string): OpenVideo {
    const type = shelfVideoType(name);
    const file = type && this.options.workspaceDir ? openShelfFile(this.options.workspaceDir, name, at) : undefined;
    if (!type || !file) throw new WebError(404, "shelf_file_not_found");
    return openVideo(file, type);
  }

  /**
   * The same gates as mediaFile, under incoming-files or incoming-documents,
   * any type (never rendered as served). The caller reads or destroys
   * `stream`. `pdf`: also a `.pdf` name and `%PDF-` bytes.
   */
  async attachmentFile(id: string, path: string, options: { pdf?: boolean } = {}): Promise<{ stream: Readable; size: number; name: string }> {
    const { file, size, name, shown } = await this.openAttachment(id, path);
    let opened: FileHandle | undefined = file;
    try {
      if (options.pdf) {
        const head = Buffer.alloc(5);
        const { bytesRead } = await file.read(head, 0, 5, 0);
        if (extname(name).toLowerCase() !== ".pdf" || !isPdfBytes(head.subarray(0, bytesRead))) throw new WebError(404, "file_not_found");
      }
      // No more than the size that is announced, should the file be growing.
      const stream = size ? file.createReadStream({ end: size - 1 }) : Readable.from([]);
      if (size) opened = undefined; // The stream's now.
      return { stream, size, name: shown };
    } catch (error) { throw error instanceof WebError ? error : new WebError(404, "file_not_found"); }
    finally { await opened?.close(); }
  }

  /** attachmentFile's gates and a video extension, for the page's `<video>`. */
  async attachmentVideo(id: string, path: string): Promise<OpenVideo> {
    const { file, size, name, shown } = await this.openAttachment(id, path);
    const type = shelfVideoType(name);
    if (!type) { await file.close(); throw new WebError(404, "file_not_found"); }
    return { name: shown, type, size, read: (start, end) => file.createReadStream({ start, end }), close: () => file.close() };
  }

  /** attachmentFile's file, checked and left open; the caller closes it. */
  private async openAttachment(id: string, path: string): Promise<{ file: FileHandle; size: number; name: string; shown: string }> {
    const refuse = () => new WebError(404, "file_not_found");
    if (!this.catalog().keys.has(id) || !this.files.get(id)?.has(path) || !this.options.workspaceDir) throw refuse();
    let file: FileHandle | undefined;
    try {
      const memory = await realpath(join(this.options.workspaceDir, "memory"));
      const real = await realpath(path);
      // A root only where it is, never a link elsewhere; and never memory/private, wherever that really is.
      const roots = await Promise.all(ATTACHMENT_ROOTS.map(async (name) => {
        const root = join(memory, name);
        return await realpath(root).catch(() => undefined) === root ? root : undefined;
      }));
      const privateRoots = [join(memory, "private"), await realpath(join(memory, "private")).catch(() => undefined)];
      if (!roots.some((root) => root && real.startsWith(root + sep)) || privateRoots.some((root) => root && real.startsWith(root + sep))) throw refuse();
      file = await open(real, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const stat = await file.stat();
      // A stored file keeps one name once its message is recorded; a second link could alias a file elsewhere.
      if (!stat.isFile() || stat.nlink > 1 || stat.size > MAX_ATTACHMENT_BYTES) throw refuse();
      // What was opened is still the file checked: a directory on the way swapped for a link
      // between the check and the open resolves elsewhere now.
      const again = await realpath(real);
      const there = await lstat(again);
      if (again !== real || there.ino !== stat.ino || there.dev !== stat.dev) throw refuse();
      const opened = file;
      file = undefined; // The caller's now.
      // `name`: the stored one, which the type checks read. `shown`: what the sender called it, for the download.
      const name = basename(real).replace(/[^A-Za-z0-9._-]/g, "_");
      return { file: opened, size: stat.size, name, shown: this.fileNames.get(id)?.get(path) ?? name };
    } catch (error) { throw error instanceof WebError ? error : refuse(); }
    finally { await file?.close(); }
  }

  /** A picture or file the agent sent in a session the catalog shows, by its store id. */
  outgoingFile(id: string, mediaId: string): { type: string; bytes: Buffer; name?: string } {
    const key = this.catalog().keys.get(id);
    const file = key && this.outgoing.read(key, mediaId);
    if (!file) throw new WebError(404, "media_not_found");
    return file;
  }

  /** outgoingFile's gate and a video extension, for the page's `<video>`. */
  outgoingVideo(id: string, mediaId: string): OpenVideo {
    const key = this.catalog().keys.get(id);
    const file = key && this.outgoing.openFile(key, mediaId);
    if (!file) throw new WebError(404, "media_not_found");
    const type = shelfVideoType(file.name);
    if (!type) { closeSync(file.fd); throw new WebError(404, "media_not_found"); }
    return openVideo(file, type);
  }

  /** A file a sub-session's report carries, by its id in the store; the caller has checked the task's view lists it. */
  subsessionAttachment(taskId: string, mediaId: string): { type: string; bytes: Buffer; name?: string } {
    const file = isWellFormedTaskId(taskId) ? this.outgoing.read(taskSessionKey(taskId), mediaId) : undefined;
    if (!file) throw new WebError(404, "media_not_found");
    return file;
  }

  /** subsessionAttachment's file, when its bytes are a PDF's. */
  subsessionAttachmentPdf(taskId: string, mediaId: string): Buffer {
    const { bytes } = this.subsessionAttachment(taskId, mediaId);
    if (!isPdfBytes(bytes)) throw new WebError(404, "media_not_found");
    return bytes;
  }

  /** The task's view with each report file the store no longer has marked `gone`. */
  markGoneAttachments(detail: WebSubsessionDetail): WebSubsessionDetail {
    const marked = (files: WebSubsessionAttachment[]) => files.map((a) => this.outgoing.has(taskSessionKey(detail.id), a.id) ? a : { ...a, gone: true as const });
    return { ...detail,
      ...(detail.attachments ? { attachments: marked(detail.attachments) } : {}),
      ...(detail.pastReports ? { pastReports: detail.pastReports.map((p) => p.attachments ? { ...p, attachments: marked(p.attachments) } : p) } : {}) };
  }

  /** A picture a tool returned in a session the catalog shows, by the id `tools` gave with its call. */
  toolImage(id: string, imageId: string): { type: string; bytes: Buffer } {
    const key = this.catalog().keys.get(id);
    const file = key && this.toolImages.read(key, imageId);
    if (!file) throw new WebError(404, "media_not_found");
    return file;
  }

  /** outgoingFile's gate, a `.pdf` name and `%PDF-` bytes. */
  outgoingPdf(id: string, mediaId: string): { bytes: Buffer; name: string } {
    const file = this.outgoingFile(id, mediaId);
    if (file.name === undefined || extname(file.name).toLowerCase() !== ".pdf" || !isPdfBytes(file.bytes)) throw new WebError(404, "media_not_found");
    return { bytes: file.bytes, name: file.name };
  }

  /** The same gate as its history. */
  async tools(id: string, query: { from?: number; after?: number; transcript?: string }): Promise<SessionTools> {
    const catalog = this.catalog();
    const key = catalog.keys.get(id);
    if (!key) throw new WebError(404, "session_not_found");
    const entry = SessionStore.readSnapshot(this.options.sessionsDir, this.options.sdkSessionsDir).find((e) => e.channelKey === key);
    // The owner's DM shows its calls whole; a group's withhold what reaches private memory (session-tools.ts).
    const owner = id === catalog.ownerId && !isGroupSessionKey(key);
    try {
      return await readSessionTools(this.options.sdkSessionsDir, (entry && claudeSessionId(entry)) || undefined, query,
        { workspaceDir: this.options.workspaceDir, owner, pictures: (toolUseId) => this.toolImages.of(key, toolUseId) });
    }
    catch (error) {
      if (error instanceof SessionToolsError) throw new WebError(error.code === "invalid_cursor" ? 400 : 409, error.code);
      throw error;
    }
  }

  /** The brief of a shown subagent (sessionKey from the daemon's task gate). */
  async subagentBrief(sessionKey: string, taskId: string): Promise<SubagentBrief> {
    const entry = SessionStore.readSnapshot(this.options.sessionsDir, this.options.sdkSessionsDir)
      .find((e) => e.channelKey === sessionKey && claudeSessionId(e));
    const brief = entry ? await readSubagentBrief(this.options.sdkSessionsDir, entry.sdkSessionId, taskId) : undefined;
    if (!brief) throw new WebError(404, "brief_not_found");
    return brief;
  }

  /** `decisions`: the daemon's word on the questions the page's messages put to the owner. */
  async history(id: string, cursor?: string, decisions?: (ids: number[]) => Promise<WebDecision[]>) {
    // One registry read per request: the catalog is the same for every message on the page.
    const catalog = this.catalog();
    const key = catalog.keys.get(id);
    if (!key) throw new WebError(404, "session_not_found");
    const owner = id === catalog.ownerId;
    try {
      const page = await readHistoryPage(this.options, key, cursor);
      // Transcripts keep only the text marker, which a typed message could
      // imitate: so only markers at the start of an inbound channel message
      // count, and only files filed under this session's own chats.
      const allowed = this.media.get(id) ?? new Set<string>();
      const files = this.files.get(id) ?? new Set<string>();
      const fileNames = this.fileNames.get(id) ?? new Map<string, string>();
      const filedAs = imageSessionKeys(key, this.options.owner, owner);
      const pictured = new Map<string, string[]>();
      // A picture the agent sent: its MEDIA:/STICKER: tag becomes the id it
      // was filed under at delivery, or "gone". The path never goes out.
      page.messages = page.messages.map((message) => message.role !== "assistant" ? message
        : (({ mediaRef, ...shown }) => {
          const { content, said } = mapSaid(shown.content, shown.said ?? [], (text) => this.outgoing.rewrite(key, [shown.requestId, shown.turnId, mediaRef], text).content);
          return { ...shown, content, ...(shown.said ? { said } : {}) };
        })(message));
      for (const message of page.messages) {
        if (message.role !== "user" || !INBOUND_CHANNELS.has(message.channel)) continue;
        // A browser upload is filed as web_owner, or under the space it was
        // sent in (channels/web.ts), and only a web message may name one; a
        // web message names nothing else.
        const filed = message.channel === "web" ? uploadKeysOf(key, owner) : filedAs;
        const pictures = imagePaths(message.content).filter((path) => isImageFiledFor(basename(path), filed));
        admitFiles(message.content, filed, files, fileNames);
        // A group summoned into the owner's conversation: its line's markers follow the head, and name
        // files filed under that group's chat, which the record names (summoned-group-line.ts).
        if (owner && message.group && message.groupChat) {
          const group = imageSessionKeys(message.groupChat, undefined, false);
          pictures.push(...imagePaths(message.group.text).filter((path) => isImageFiledFor(basename(path), group)));
          admitFiles(message.group.text, group, files, fileNames);
        }
        for (const path of pictures) allowed.add(path);
        if (pictures.length) pictured.set(message.id, pictures);
      }
      if (allowed.size > 4096) allowed.clear();
      if (files.size > 4096) { files.clear(); fileNames.clear(); }
      this.media.set(id, allowed);
      this.files.set(id, files);
      this.fileNames.set(id, fileNames);
      // Only from here on may this wait: another page of the session, read meanwhile, adds to the same sets.
      const asked = await askedOn(page.messages, decisions);
      const messages = await Promise.all(page.messages.map(async ({ groupChat: _groupChat, asks, ...record }): Promise<HistoryMessage> => { // The group's key stays here.
        const decision = asks !== undefined ? asked.get(asks) : undefined;
        const shown = decision ? { ...record, decision } : record;
        const sizes = await Promise.all((pictured.get(shown.id) ?? []).map(async (path) => [path, await this.pictureSize(path)] as const));
        const known = sizes.filter((entry): entry is readonly [string, [number, number]] => entry[1] !== null);
        return known.length ? { ...shown, pictureSizes: Object.fromEntries(known) } : shown;
      }));
      return { ...page, messages };
    }
    catch (error) {
      if (error instanceof HistoryReadError) throw new WebError(
        error.code === "invalid_cursor" ? 400 : error.code === "history_changed" ? 409 : 413, error.code);
      throw error;
    }
  }
}
