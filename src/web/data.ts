import { Readable } from "node:stream";
import { constants, statSync } from "node:fs";
import { lstat, open, realpath, type FileHandle } from "node:fs/promises";
import { basename, extname, join, sep } from "node:path";
import { homedir } from "node:os";
import { ownerBindings, ownerDisplayName, ownerSessionKey, OWNER_CHANNELS, type OwnerConfig } from "../owner.js";
import { SessionStore } from "../sessions/store.js";
import { claudeSessionId } from "../sessions/store-support.js";
import { readHistoryPage, HistoryReadError } from "../sessions/history-reader.js";
import { isGroupSessionKey, legacySessionKeysForBinding, normalizeImessageHandle, parseRawSessionKey, taskIdFromSessionKey } from "../sessions/keys.js";
import { readSubsessionParents, readSubsessionTitles } from "../agent/subsessions/store.js";
import { groupPolicyEntrySchema } from "../config-group-policies.js";
import { isRecord } from "../is-record.js";
import { groupSpending } from "../permissions/group-policy.js";
import { webSessionId } from "./owner.js";
import { imageSessionSegment, isImageFiledFor } from "../channels/imageStore.js";
import { MAX_STORED_FILE_BYTES } from "../channels/inbound-storage.js";
import { sniffImageType } from "./image-type.js";
import { OutgoingMediaStore, outgoingImagesDir } from "./outgoing-media.js";
import { MAX_UPLOAD_BYTES } from "./uploads.js";
export { sniffImageType };
import { WebError, type SessionTools, type WebShelf, type SubagentBrief, type SubagentPage, type WebCatalog, type WebContext, type WebTodos } from "./protocol.js";
import { readWebTodos } from "./todos-view.js";
import { todosDirIn } from "../todos/store.js";
import type { TodoConfig } from "../todos/limits.js";
import { readSessionContext, WebCron } from "./inspection.js";
import { WebConfigReader } from "./config-view.js";
import { MemoryReader } from "../workspace/memory-reader.js";
import { PersonaFiles } from "./persona-files.js";
import { groupMemoryDir, GROUPS_MEMORY_SUBDIR } from "../workspace/memory-index.js";
import { MemoryView, type MemoryViewContext } from "./memory-view.js";
import { AgentNameReader } from "../workspace/agent-name.js";
import { readSubagentBrief, readSubagentModel, readSubagentPage, SubagentReadError } from "./subagent-reader.js";
import { readSessionTools, SessionToolsError } from "./session-tools.js";
import { readHomeAsset } from "../home/files.js";
import { isPdfBytes, openShelfFile, readShelf, readShelfFile, shelfKind, ShelfUnreadableError } from "../shelf/files.js";
import { LedgerReader } from "../usage/ledger-reader.js";
import { PublicMemoryMarks } from "../memory/public-marks.js";
import { buildCostReport, DEFAULT_RANGE_DAYS, MAX_RANGE_DAYS, type SessionLabel } from "../usage/cost-report.js";
import { addDays, daysBetween, isCalendarDate, localParts } from "../usage/local-time.js";
import { usageDataDir } from "../usage/dir.js";
import { readLatestLimitSample } from "../usage/limits-log.js";
import { ownerTimeZone } from "../usage/owner-zone.js";
import type { WebCost, WebMachineSession, WebSkillsLive, WebSkillsView } from "./protocol.js";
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
  /**
   * The groups whose links get cards: the owner's equals (`groupFullAccess`,
   * preset `owner`), decided at the start like that access. Anyone in a group
   * can post a link, and a card is a fetch from the owner's machine; every
   * other group keeps its links as links.
   */
  linkPreviewGroups?: readonly string[];
}

/**
 * Which session key the browser shows as the owner conversation: the
 * canonical `dm:<owner>` key when it exists; otherwise a single legacy
 * per-channel DM key bound to the owner; none when several legacy keys match
 * (ambiguous). Everything that exposes owner-session data to the browser —
 * the catalog here and the task panel in channels/web.ts — must use this one
 * rule, or a session the catalog hides could leak through another path.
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
 * The active registry keys, re-read only when the registry FILE changed.
 *
 * The web task gate asks for the owner key once a second while a DM task is
 * on the board, and a fresh `readSnapshot` is a whole read and JSON parse of
 * `_sessions.json` each time. Keyed on inode, size, mtime and ctime (ns): the
 * registry is published by atomic rename, so every write is a new inode, and
 * a permission change moves ctime — so a change is still seen by the very
 * next call, exactly as with no cache. Only a successful read is remembered;
 * a missing or unreadable file goes the uncached way every time (fails closed).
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

/**
 * Reads the owner key from the session registry on every call — re-parsed
 * only when the file changed (see registryKeysReader), so a registry change
 * is still honoured by the very next task event (fails closed).
 */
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
export const MAX_MEDIA_BYTES = MAX_UPLOAD_BYTES;
/** Channels whose inbound images the store files; "web" uploads are filed under `WEB_IMAGE_KEY`. */
const INBOUND_CHANNELS = new Set(["telegram", "imessage", "web"]);
/** The meta.sessionKey the web channel files the owner's uploads under. */
export const WEB_IMAGE_KEY = "web_owner";
/** Most images taken from one message (the UI shows "+N more" past this). */
export const MAX_MESSAGE_IMAGES = 20;

/**
 * The meta.sessionKey values the channels file a session's inbound images
 * under (telegram.ts: `telegram_<chatId>`; imsg: `imessage_<chatGuid>`).
 * The owner's DM spans their bound chats: a Telegram id, or an iMessage
 * handle inside a `<service>;-;<handle>` chat GUID.
 */
export function imageSessionKeys(key: string, owner: OwnerConfig | undefined, isOwnerSession: boolean): string[] {
  const raw = parseRawSessionKey(key);
  const keys = raw ? [`${raw.channelName}_${raw.chatId}`] : [];
  if (isOwnerSession && owner) {
    for (const id of ownerBindings(owner, "telegram")) keys.push(`telegram_${id}`);
    // A chat GUID can carry the handle in any of its written forms; the
    // binding is reduced with the shared normaliser (#480) and each form it
    // stands for is tried: +E.164, bare digits, tel: URI; emails as written
    // and lowercased.
    for (const handle of ownerBindings(owner, "imessage")) {
      const normal = normalizeImessageHandle(handle);
      const forms = new Set([handle, normal, ...(normal.startsWith("+") ? [normal.slice(1), `tel:${normal}`] : [])]);
      for (const form of forms) for (const service of ["any", "iMessage", "SMS", "RCS"]) keys.push(`imessage_${service};-;${form}`);
    }
  }
  return keys;
}

/**
 * Paths named by the image/sticker markers at the START of a message — where
 * the channel layer puts them (other markers may come first) — capped at
 * MAX_MESSAGE_IMAGES. See channels/imageStore.ts.
 */
export function imagePaths(content: string): string[] {
  const out: string[] = [];
  const lead = /^(?:\s*\[[^\]]*\])*/.exec(content)?.[0] ?? "";
  for (const match of lead.matchAll(/\[Sent (?:an image|a sticker|\d+ images|\d+ stickers), saved to:? ([^;\]]+)/g)) {
    for (const path of match[1].split(/,\s+/)) if (path.trim().startsWith("/") && out.length < MAX_MESSAGE_IMAGES) out.push(path.trim());
  }
  return out;
}

/** Most files taken from one message's markers: past any channel's own per-message count, so every card a message shows opens. */
export const MAX_MESSAGE_FILES = 100;
/** Inbound files the web may hand out: whatever the channels keep. Streamed, never read whole. */
export const MAX_ATTACHMENT_BYTES = MAX_STORED_FILE_BYTES;
/** Where the channels file inbound files and documents (channels/fileStore.ts, documentStore.ts). */
const ATTACHMENT_ROOTS = ["incoming-files", "incoming-documents"];

/**
 * Paths named by the file and document markers at the START of a message
 * (see channels/fileStore.ts `formatFileMarker`, documentStore.ts
 * `formatDocumentMarker`), capped at MAX_MESSAGE_FILES. A file notice reads
 * `<name> (<type>, <size>) saved to <path>`, notices joined by "; " and the
 * marker closed by ". Contents not attached…"; a document marker lists its
 * paths like an image marker.
 */
export function attachmentPaths(content: string): string[] {
  const out: string[] = [];
  const lead = /^(?:\s*\[[^\]]*\])*/.exec(content)?.[0] ?? "";
  const push = (path: string) => { if (path.startsWith("/") && out.length < MAX_MESSAGE_FILES) out.push(path); };
  for (const match of lead.matchAll(/\[Sent (?:a file|\d+ files): ([^\]]*)\]/g)) {
    for (const file of match[1].matchAll(/\) saved to (\/.+?)(?=; |\. Contents |\. Nothing |\.?$)/g)) push(file[1]);
  }
  for (const match of lead.matchAll(/\[Sent (?:a document|\d+ documents), saved to:? ([^;\]]+)/g)) {
    for (const path of match[1].split(/,\s+/)) push(path.trim());
  }
  return out;
}

/**
 * Whether an inbound file's or document's name was filed for one of
 * `sessionKeys`: `HHMMSS_<session>_<rest>` (buildFilePath, buildDocumentPath),
 * the session part whole, compared case-insensitively.
 */
export function isAttachmentFiledFor(filename: string, sessionKeys: readonly string[]): boolean {
  const match = /^\d{6}_(.+)$/.exec(filename.toLowerCase());
  if (!match) return false;
  return sessionKeys.some((key) => {
    const segment = `${imageSessionSegment(key).toLowerCase()}_`;
    return match[1].startsWith(segment) && /^[a-z0-9._-]+$/.test(match[1].slice(segment.length));
  });
}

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
  private readonly agent: AgentNameReader;
  constructor(private readonly options: WebDataOptions) {
    this.outgoing = new OutgoingMediaStore(options.workspaceDir ? outgoingImagesDir(options.workspaceDir) : undefined, { workspaceDir: options.workspaceDir });
    this.agent = new AgentNameReader({ configured: options.agentName, workspaceDir: options.workspaceDir });
    if (options.workspaceDir) {
      this.memory = new MemoryReader(options.workspaceDir);
      this.persona = new PersonaFiles(options.workspaceDir);
      // The loop's marks from tomo.db, through public-marks only (no text, nothing private).
      const dbPath = options.cronDbPath ?? (options.tomoHome ? join(options.tomoHome, "data", "tomo.db") : undefined);
      this.memoryView = new MemoryView(this.memory, () => this.memoryContext(), undefined, dbPath ? new PublicMemoryMarks(dbPath) : undefined);
    }
    if (options.tomoHome) this.config = new WebConfigReader(options.tomoHome);
    // A job made in the Study is for the owner's own conversation (dm:<owner>), the key the daemon delivers it to.
    this.cron = new WebCron(options.cronDbPath, () => options.owner ? ownerSessionKey(options.owner) : undefined);
  }

  private ledger?: LedgerReader;

  /**
   * Who the owner is and which group conversation saves into which folder
   * under memory/groups/ (`groupMemoryDir`), for the Memory page. Every group
   * the registry holds: the sidebar already lists them by these titles.
   */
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
   * The owner's clock, whose midnights split the Cost page's days: the
   * owner's people record (public memory only — the web process never reads
   * memory/private), else this machine's zone. Read per request: a record
   * edited because he travelled moves the days at once.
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

  /**
   * The Study Cost page for local dates `from`–`to` (inclusive; default the
   * last 30 days). Reads the usage ledger through a per-file cache (see
   * LedgerReader), so a repeat request reads only rows appended since.
   */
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
        const title = taskTitle(taskId);
        label = { label: title ? `${taskId} · ${title}` : taskId, kind: "task" };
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

  /**
   * The Study Todos page: the todo store, read and never written. Scoped to
   * what the owner's own conversation sees (see `readWebTodos`).
   */
  todos(): Promise<WebTodos> {
    const { tomoHome, owner, todoLimits } = this.options;
    if (!tomoHome) return Promise.reject(new WebError(503, "todos_unavailable"));
    const titles = new Map(SessionStore.readSnapshot(this.options.sessionsDir, this.options.sdkSessionsDir).map((e) => [e.channelKey, e.chatTitle]));
    return readWebTodos({
      dir: todosDirIn(tomoHome), limits: todoLimits,
      ownerKey: owner ? ownerSessionKey(owner) : undefined,
      groupTitle: (key) => titles.get(key) || "Group conversation",
    });
  }

  /**
   * What the Machine page calls the conversations with these SDK session ids:
   * the titles the sidebar and the Cost page already show. Unreadable: none.
   */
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
      sessions.push({ id, title: group ? entry.chatTitle || "Group conversation" : ownerTitle,
        kind: group ? "group" : "dm", writable: !group, ...(!group || this.options.linkPreviewGroups?.includes(entry.channelKey) ? { linkPreviews: true } : {}),
        lastActiveAt: entry.lastActiveAt,
        stats: { contextUsed: entry.stats?.contextUsed ?? 0, contextMax: entry.stats?.contextMax ?? 0,
          contextEstimated: entry.stats?.contextEstimated } });
    }
    if (ownerKey && !keys.has(stableOwnerId!)) {
      const id = stableOwnerId!;
      keys.set(id, ownerKey);
      sessions.unshift({ id, title: ownerTitle, kind: "dm", writable: true, linkPreviews: true,
        lastActiveAt: null, stats: { contextUsed: 0, contextMax: 0 } });
    }
    return { sessions, keys, ownerId: ownerKey ? stableOwnerId : null, setupRequired: ownerKey ? false : owner ? "ambiguous" : "owner" };
  }

  /**
   * A page of a subagent's transcript. `sessionKey` comes from the daemon's
   * task gate (the task is on the board the browser was shown); the SDK
   * session is the key's current one in the registry.
   */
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

  /**
   * Images the browser may load, per session: only paths named by an image
   * marker in a history page this process served for that session.
   */
  private media = new Map<string, Set<string>>();
  /** The same for inbound files and documents (attachmentFile). */
  private files = new Map<string, Set<string>>();

  /**
   * An inbound image for display, by the absolute path its marker names.
   * Allowed only if (1) the session is visible, (2) a served history page of
   * that session named the path, (3) its real path (symlinks resolved) is
   * under <workspace>/memory/incoming-images and not under memory/private,
   * (4) it is an image type the browser renders, at most MAX_MEDIA_BYTES.
   */
  async mediaFile(id: string, path: string): Promise<{ type: string; bytes: Buffer }> {
    const refuse = () => new WebError(404, "media_not_found");
    // Named by a served history page — or, in the owner's conversation, one
    // of the owner's own browser uploads (an interrupted request's bubble
    // shows them before any history names them).
    const catalog = this.catalog();
    const named = this.media.get(id)?.has(path) || (id === catalog.ownerId && isImageFiledFor(basename(path), [WEB_IMAGE_KEY]));
    if (!catalog.keys.has(id) || !named || !this.options.workspaceDir) throw refuse();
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
      const bytes = await file.readFile();
      if (sniffImageType(bytes.subarray(0, 16)) !== type) throw refuse();
      return { type, bytes };
    } catch (error) { throw error instanceof WebError ? error : refuse(); }
    finally { await file?.close(); }
  }

  /**
   * A picture of Tomo's home, by name: only `home/assets/<name>` with a name
   * ASSET_NAME accepts, the real directory exactly there (no symlinked
   * `home` or `assets`), an ordinary single-link file of at most 512 KiB
   * whose bytes are the type its extension says (src/home/files.ts). Every
   * refusal is the same 404, so nothing about other files leaks.
   */
  homeAsset(name: string): { type: string; bytes: Buffer } {
    let decoded: string;
    try { decoded = decodeURIComponent(name); } catch { throw new WebError(404, "asset_not_found"); }
    const file = this.options.workspaceDir ? readHomeAsset(this.options.workspaceDir, decoded) : undefined;
    if (!file) throw new WebError(404, "asset_not_found");
    return file;
  }

  /**
   * The workspace skills folder's skills, from their SKILL.md front matter
   * (src/workspace/skills-dir.ts: bounded, never through a link), for when no
   * live session can say what it loaded. Unreadable is "unavailable", never
   * an empty list.
   */
  async skills(live: WebSkillsLive): Promise<WebSkillsView> {
    const { workspaceDir } = this.options;
    const folder = workspaceDir ? tildePath(workspaceSkillsDir(workspaceDir)) + "/" : null;
    if (live && live !== "none") return { source: "live", ...live, folder, noLive: null };
    const noLive = live === "none" ? "no-session" : "no-answer";
    const list = workspaceDir ? await readSkillsFromDisk(workspaceDir) : null;
    return list ? { source: "disk", ...list, folder, noLive } : { source: "unavailable", skills: [], truncated: false, folder, noLive };
  }

  /**
   * What is on the Shelf (src/shelf/files.ts), newest first. A shelf folder
   * that is there but cannot be read is an error (503 shelf_unreadable),
   * never an empty shelf.
   */
  async shelf(): Promise<WebShelf> {
    if (!this.options.workspaceDir) throw new WebError(503, "shelf_unreadable");
    try { return await readShelf(this.options.workspaceDir); }
    catch (error) {
      if (error instanceof ShelfUnreadableError) throw new WebError(503, "shelf_unreadable");
      throw error;
    }
  }

  /**
   * One shelf file's bytes, by its path (`<name>` or `<folder>/<name>`): the
   * checks of src/shelf/files.ts (closed name pattern per part, the real
   * `shelf` directory exactly there, a folder that is a real directory in it, an ordinary
   * single-link file opened without following links and re-checked after
   * the open, at most 50 MB). Every refusal is the same 404.
   */
  shelfFile(name: string): { bytes: Buffer; name: string } {
    const refuse = () => new WebError(404, "shelf_file_not_found");
    const file = this.options.workspaceDir ? openShelfFile(this.options.workspaceDir, name) : undefined;
    if (!file) throw refuse();
    const bytes = readShelfFile(file);
    if (!bytes) throw refuse();
    return { bytes, name: file.name };
  }

  /**
   * A shelf PDF to be shown by the browser's own viewer: shelfFile's checks,
   * a `.pdf` name, and bytes that start with `%PDF-` (the name alone is never
   * trusted: an HTML file named `.pdf` is refused). The same 404 otherwise.
   */
  shelfPdf(name: string): { bytes: Buffer; name: string } {
    if (shelfKind(name) !== "pdf") throw new WebError(404, "shelf_file_not_found");
    const file = this.shelfFile(name);
    if (!isPdfBytes(file.bytes)) throw new WebError(404, "shelf_file_not_found");
    return file;
  }

  /**
   * An inbound file or document (not a picture), by the absolute path its
   * marker names, as a download: the same gates as mediaFile, under
   * memory/incoming-files or memory/incoming-documents, at most
   * MAX_ATTACHMENT_BYTES, any type (the browser never renders it as served).
   * The caller reads or destroys `stream`, which closes the file.
   *
   * `pdf`: for the browser's own viewer (the session PDF route) — the same
   * gates, and also a `.pdf` name on disk and bytes that start with `%PDF-`
   * (isPdfBytes), or the same 404.
   */
  async attachmentFile(id: string, path: string, options: { pdf?: boolean } = {}): Promise<{ stream: Readable; size: number; name: string }> {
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
      if (options.pdf) {
        if (extname(real).toLowerCase() !== ".pdf") throw refuse();
        const head = Buffer.alloc(5);
        const { bytesRead } = await file.read(head, 0, 5, 0);
        if (!isPdfBytes(head.subarray(0, bytesRead))) throw refuse();
      }
      // No more than the size that is announced, should the file be growing.
      const stream = stat.size ? file.createReadStream({ end: stat.size - 1 }) : Readable.from([]);
      if (stat.size) file = undefined; // The stream's now.
      return { stream, size: stat.size, name: basename(real).replace(/[^A-Za-z0-9._-]/g, "_") };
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

  /**
   * A PDF the agent sent, for the browser's own viewer (the session PDF
   * route): outgoingFile's gate, a file (not a picture) with a `.pdf` name,
   * and bytes that start with `%PDF-`. The same 404 otherwise.
   */
  outgoingPdf(id: string, mediaId: string): { bytes: Buffer; name: string } {
    const file = this.outgoingFile(id, mediaId);
    if (file.name === undefined || extname(file.name).toLowerCase() !== ".pdf" || !isPdfBytes(file.bytes)) throw new WebError(404, "media_not_found");
    return { bytes: file.bytes, name: file.name };
  }

  /**
   * Tool calls of a session the catalog shows (the same gate as its history),
   * read from that session's current SDK transcript.
   */
  async tools(id: string, query: { from?: number; after?: number; transcript?: string }): Promise<SessionTools> {
    const catalog = this.catalog();
    const key = catalog.keys.get(id);
    if (!key) throw new WebError(404, "session_not_found");
    const entry = SessionStore.readSnapshot(this.options.sessionsDir, this.options.sdkSessionsDir).find((e) => e.channelKey === key);
    // The owner's DM shows its calls whole; a group's keep #464's withholding.
    const owner = id === catalog.ownerId && !isGroupSessionKey(key);
    try { return await readSessionTools(this.options.sdkSessionsDir, (entry && claudeSessionId(entry)) || undefined, query, { workspaceDir: this.options.workspaceDir, owner }); }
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

  async history(id: string, cursor?: string) {
    // One registry read per request: the catalog is the same for every message on the page.
    const catalog = this.catalog();
    const key = catalog.keys.get(id);
    if (!key) throw new WebError(404, "session_not_found");
    const owner = id === catalog.ownerId;
    try {
      const page = await readHistoryPage(this.options, key, cursor);
      // Transcripts keep no structured attachment record, only the channel
      // layer's text marker; a message the owner typed could contain a
      // look-alike. So only images named at the start of an INBOUND user
      // message from a messaging channel count, and only files filed under
      // this session's own channel chats (the image store's own naming).
      const allowed = this.media.get(id) ?? new Set<string>();
      const files = this.files.get(id) ?? new Set<string>();
      const filedAs = imageSessionKeys(key, this.options.owner, owner);
      // A picture the agent sent: its MEDIA:/STICKER: tag becomes the id it
      // was filed under at delivery, or "gone" — the path never goes out.
      page.messages = page.messages.map((message) => message.role !== "assistant" ? message
        : (({ mediaRef, ...shown }) => ({ ...shown, content: this.outgoing.rewrite(key, [shown.requestId, shown.turnId, mediaRef], shown.content).content }))(message));
      for (const message of page.messages) {
        if (message.role !== "user" || !INBOUND_CHANNELS.has(message.channel)) continue;
        // A browser upload is filed as web_owner (channels/web.ts), and only a
        // web message may name one; a web message names nothing else.
        const filed = message.channel === "web" ? (owner ? [WEB_IMAGE_KEY] : []) : filedAs;
        for (const path of imagePaths(message.content)) if (isImageFiledFor(basename(path), filed)) allowed.add(path);
        for (const path of attachmentPaths(message.content)) if (isAttachmentFiledFor(basename(path), filed)) files.add(path);
      }
      if (allowed.size > 4096) allowed.clear();
      if (files.size > 4096) files.clear();
      this.media.set(id, allowed);
      this.files.set(id, files);
      return page;
    }
    catch (error) {
      if (error instanceof HistoryReadError) throw new WebError(
        error.code === "invalid_cursor" ? 400 : error.code === "history_changed" ? 409 : 413, error.code);
      throw error;
    }
  }
}
