import { isUnknownArray } from "../is-record.js";
import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { link } from "node:fs/promises";
import { dirname } from "node:path";
import { writeJsonAtomicSync, isEnoent } from "../fs-utils.js";
import { log } from "../logger.js";
import { ownerBindings, ownerSessionKey, OWNER_CHANNELS, type OwnerConfig } from "../owner.js";
import type { Channel, CommandHandler, IncomingMessage, MessageHandler, MessageReaction, OutgoingMessage } from "./types.js";
import { ChannelStartRetrying, markDefiniteFailure } from "./types.js";
import { watchBus, type WatchBus } from "../watch/bus.js";
import type { WatchEvent, WatchTask } from "../watch/protocol.js";
import type { VoiceSettingsAccess, VoiceSettingsChange } from "../voice/settings.js";
import type { SdkSignal } from "../agent/sdk-signals.js";
import { isGroupSessionKey, isSpaceSessionKey, isTaskSessionKey, legacySessionKeysForBinding, spaceIdFromSessionKey, spaceSessionKey, taskIdFromSessionKey } from "../sessions/keys.js";
import { SpaceError, type Space, type SpaceErrorCode } from "../spaces/store.js";
import { webSessionId, webUploadKey } from "../web/owner.js";
import { isProjectSessionKey } from "../spaces/project.js";
import { WebEvents } from "../web/events.js";
import { MAX_SNAPSHOT_TASK_BYTES, TaskBoard } from "../web/tasks.js";
import { redactCommand } from "../web/redact-command.js";
import { selectOwnerSessionKey } from "../web/data.js";
import { OUTGOING_FILE_TYPE, OutgoingMediaError, type OutgoingMediaStore } from "../web/outgoing-media.js";
import { claimUploads, recoverClaims } from "../web/uploads.js";
import { buildImageAttachment } from "./attachments.js";
import { voiceTranscriptMarkers, WEB_VOICE_MESSAGE_BUDGET_MS, type VoiceTranscriber } from "../voice/inbound.js";
import { FALLBACK_MIME, sanitizeAttachmentFilename, type SavedFileNotice } from "./fileStore.js";
import { cloneFile, storeLocalFile, type CloneFile } from "./inbound-storage.js";
import type { ImageAttachment } from "./types.js";
import type { JournalEntry, Resolution, WebRequestJournal } from "../web/request-journal.js";
import type { ModelSwitchOutcome, ModelSwitchRefusal } from "../agent/model-switch.js";
import type { WebSpaceCreated, WebSpaceInstructions } from "../web/space-protocol.js";
import type { SubsessionDoneInput, SubsessionMessageInput, WebSubsession, WebSubsessionDetail, WebSubsessionDoneResult, WebSubsessionList, WebSubsessionMessageResult } from "../web/protocol.js";
import type { WebCredentialRequest, WebCredentialResult, WebCredentialSubmit, WebHome, WebModelChangeResult, WebModelView, WebPermissionDecision, WebPermissionRequest, WebPermissionResult, WebPermissionRevokeResult, WebVoiceSettings } from "../web/protocol.js";
import type { WebDecision, WebDecisionAnswer, WebDecisionResult } from "../web/decision-protocol.js";
import { choiceMessage, decisionView, type WebQuestionAccess } from "./web-decisions.js";
import type { WebTakeover, WebTakeoverEnding, WebTakeoverTarget } from "../web/takeover-protocol.js";
import { modelLabel } from "../models.js";
import type { PushDevice } from "../push/device.js";
import type { PushService } from "../push/service.js";
import { shelfRefAt } from "../shelf/ask.js";
import type { ShelfRef } from "../shelf/files.js";
import { todoRef } from "./todo-ask.js";
import { audioFiles, choiceDigest, filedFiles, hasMoreThanPictures, isClick, pictureRefusal, requestDigest, webIncomingMessage, type FiledImages } from "./web-message.js";
import { canSeeTodo } from "../todos/format.js";
import { TodoStore, TodoStoreError, type TodoItem } from "../todos/store.js";
import { MAX_BUFFER_BYTES, messageInputSchema, WEB_CHAT_ID, WEB_REACTIONS, WEB_REQUEST_QUOTE_LIMIT, WebError, type WebReaction, type WebReply, type MessageInput, type TaskOutput, type WebCompaction, type WebCompactResult, type WebCompactState, type WebEvent, type WebRateLimit, type TaskAction, type WebStopResult, type WebTaskActionResult, type WebTurnStatus, type WebUsage, type WebRequest, type WebTaskAccess, type WebFiledFile, type WebSentFile } from "../web/protocol.js";

/** A running tool's progress reaches the browser at most this often; the page counts in between. */
export const TOOL_PROGRESS_EVERY_MS = 10_000;
/** A shell task's full command is served up to this many characters. */
const COMMAND_LIMIT = 16_000;
/** Kept answers of "did the owner conversation start this sub-session": past this many, those of keys the board no longer has are dropped. */
const SUBSESSION_OWNED_TIDY = 512;
/** Task types whose output tail the SDK serves (`get_task_output`). */
const OUTPUT_TASK_TYPES = new Set(["local_bash", "monitor"]);
/** A subagent whose transcript names no model yet is looked up again after these delays, then given up. */
export const MODEL_RETRY_DELAYS_MS = [1_000, 3_000, 10_000];
/** How often the owner-key rule is re-read while owner tasks are shown. */
export const OWNER_KEY_CHECK_MS = 1_000;
/** Interrupted requests the owner has not dealt with; past this, new browser
 *  messages are refused (503 interrupted_backlog) rather than dropping any. */
const MAX_INTERRUPTED_BACKLOG = 64;
/** Snapshot bytes left for reply blocks and pending request text after the receipts envelope and the task panel. */
const SNAPSHOT_MAILBOX_BYTES = MAX_BUFFER_BYTES - 64 * 1024 - MAX_SNAPSHOT_TASK_BYTES;
/** Tomo's reactions on web messages kept (and shipped in the snapshot): the most recent ones. */
export const MAX_WEB_REACTIONS = 256;

export interface WebLifecycle {
  start(): Promise<void>;
  stop(): Promise<void>;
  isServing?(): boolean;
  /** Why the last attempt failed, and the port it was for (WebSupervisor.status). */
  status?(): { lastError: string | null; targetPort: number };
  /** Resolves once the web process serves (WebSupervisor.whenServing). */
  whenServing?(): Promise<void>;
}

/**
 * The web process is not serving at the end of the channel's start; its
 * supervisor keeps retrying, so the start is a retrying one and never fatal.
 * Worded for the owner by `explainChannelStartError` (startup-errors.ts).
 */
export class WebNotServing extends ChannelStartRetrying {
  constructor(readonly lastError: string | null, readonly port: number, recovered: Promise<void>) {
    super(`The web UI is not serving${lastError ? ` (${lastError})` : ""}.`, recovered);
    this.name = "WebNotServing";
  }
}
/** The credential broker as the browser's password card reaches it (src/credentials/broker.ts). */
export interface WebCredentialAccess {
  /** The open request the card shows, or null. */
  current(): WebCredentialRequest | null;
  /** The card's answer. Refusals carry the HTTP status and a fixed code, never the value. */
  submit(id: string, input: WebCredentialSubmit): Promise<{ ok: true; outcome: WebCredentialResult["status"] } | { ok: false; status: number; code: string }>;
}

/** The permission broker as the browser's card reaches it (src/permissions/broker.ts). */
export interface WebPermissionAccess {
  /** The open requests the cards show. */
  current(): WebPermissionRequest[];
  decide(id: string, decision: WebPermissionDecision): { ok: true; outcome: WebPermissionResult["status"]; grantId?: string } | { ok: false; status: number; code: string };
  /** Take back an Always allow by grant id: "unknown" (no such grant), or whether config.json was written. */
  revoke(grantId: string): "revoked" | "unknown" | "unwritable";
}

/** The push service as a phone and a page reach it (src/push/service.ts). */
export type WebPushAccess = Pick<PushService, "available" | "register" | "unregister"> & { presence: Pick<PushService["presence"], "report"> };

/** The browser takeover service as the card and viewer reach it (src/browser-takeover/service.ts). */
export interface WebTakeoverAccess {
  current(): WebTakeover[];
  /** `force`: start though other browser commands are running. */
  accept(id: string, force: boolean): Promise<({ ok: true } & WebTakeoverTarget) | { ok: false; status: number; code: string }>;
  finish(id: string, result: WebTakeoverEnding, url?: string, label?: string): { ok: true } | { ok: false; status: number; code: string };
}

/** The owner's own scope only. `message` is the owner writing to one, as `/s <id> <text>` does. */
/** `groups`: the client asked for groups' tasks too (`?groups=1`); without it, a group's task is unknown. `projects`: the same for the projects' (`?projects=1`). */
export interface WebSubsessionScope { groups?: boolean; projects?: boolean }
/** The owner's spaces (src/spaces/store.ts); each call may throw `SpaceError`. */
export interface WebSpaceAccess {
  list(): Space[];
  /** `coordinator`: a project (spaces/store.ts); set here or never. */
  create(title: unknown, icon?: unknown, coordinator?: boolean, instructions?: string): Space;
  /** `icon`: null puts the default back. */
  update(id: string, change: { title?: string; icon?: string | null }): Space;
  instructions(id: string): WebSpaceInstructions;
  /** The conversation goes on; its next turn runs on the new instructions. */
  saveInstructions(id: string, text: string, rev: string | null): WebSpaceInstructions;
  /** Off every list and refused everywhere; its files stay where they are. */
  remove(id: string): Space;
}

export interface WebSubsessionAccess {
  /** The rail's list; with `query`, the tasks matching it (older ones included). */
  list(query?: string, scope?: WebSubsessionScope): WebSubsessionList;
  /** undefined: no such task the owner may see; null: the task table cannot be read right now. */
  get(id: string, scope?: WebSubsessionScope): WebSubsessionDetail | undefined | null;
  message(id: string, text: string, requestId: string, scope?: WebSubsessionScope):
    | { ok: true; duplicate: boolean; task: WebSubsession }
    | { ok: false; reason: "unknown" | "ended" | "full" | "unreadable" | "secret" | "unchecked" };
  /** The owner picked an option on the page of the task that asks (OwnerQuestions.choiceForTask). `decision`: the question as it then stands, whatever settled it. */
  answer(decision: number, option: number, requestId: string):
    | { ok: true; decision: WebDecision }
    | { ok: false; reason: keyof typeof SUBSESSION_REFUSAL | "no_question" | "no_option" };
  /** The owner did what report `report` asked: exactly `/s <id> done <report>` (SubsessionService.markDone). */
  done(id: string, report: number, scope?: WebSubsessionScope):
    | { ok: true; task: WebSubsession }
    | { ok: false; reason: "unknown" | "nothing" | "newer" | "unreadable" };
  /**
   * Did the owner conversation `ownerKey` start `id` (archived or not)?
   * Undefined: the table cannot be read now. Decides whether its subagents and
   * background commands reach the browser.
   */
  owns?(id: string, ownerKey: string): boolean | undefined;
}
/** HTTP status of each refused sub-session message; the code names the reason. */
const SUBSESSION_REFUSAL: Record<"unknown" | "ended" | "full" | "unreadable" | "secret" | "unchecked", [number, string]> = {
  unknown: [404, "subsession_not_found"], ended: [409, "subsession_ended"], full: [429, "subsession_inbox_full"], unreadable: [503, "subsessions_unavailable"],
  secret: [422, "subsession_secret"], unchecked: [503, "subsessions_unavailable"],
};
/** HTTP status of each refused Done: nothing left to clear, or a newer report asks something the owner has not seen. */
const SUBSESSION_DONE_REFUSAL: Record<"unknown" | "nothing" | "newer" | "unreadable", [number, string]> = {
  unknown: [404, "subsession_not_found"], nothing: [409, "subsession_nothing_to_do"], newer: [409, "subsession_newer_report"], unreadable: [503, "subsessions_unavailable"],
};
/** Sub-session changes come in bursts (one turn writes the table several times): the browser hears of them at most this often. */
export const SUBSESSION_EVENT_MS = 250;

/** The daemon side of Tomo's home (src/home/service.ts) as the browser reaches it. */
export interface WebHomeAccess {
  view(): WebHome;
  /** A picture from an open Home page; re-validated there. */
  snapshot(input: unknown): { accepted: boolean };
}
/** The agent side of the Study's Model page (see Agent.webModelView / switchModelFromWeb). */
export interface WebModelAccess {
  view(key: string): Omit<WebModelView, "sessionId" | "writable">;
  switch(key: string, model: string | null, from: string): ModelSwitchOutcome;
}
/** HTTP status of each refused model switch; the reason is the error code. */
const MODEL_REFUSAL_STATUS: Record<ModelSwitchRefusal, number> = {
  unknown_model: 422,
  model_changed: 409, turn_in_flight: 409, persist_failed: 503, summon_active: 409,
};
/** HTTP status of each refused voice language change; the reason is the error code. */
const VOICE_REFUSAL_STATUS: Record<Exclude<VoiceSettingsChange, { ok: true }>["reason"], number> = {
  speech_unavailable: 409, speech_preparing: 503, unsupported_language: 422, write_failed: 503,
};
/** `taken`: the model is known to have this message (its own echo into a running turn). */
/** `chat`: the space's key for a request written in one; absent: the owner's DM. */
interface Receipt { digest: string; request: WebRequest; settled: boolean; taken?: boolean; chat?: string }

/** What a delivery shows beside its text: a filed picture, or a file card. */
interface WebAttachment { images?: string[]; files?: WebSentFile[] }

/** The picture a message carries: a Telegram sticker file_id is none (only its caption shows). */
function pictureOf(message: OutgoingMessage): string | undefined {
  return message.photo ?? (message.sticker && /^[/~]/.test(message.sticker) ? message.sticker : undefined);
}
/** Snapshot bytes a request holds while its text is kept: the text, what it replied to and the passage it asked about. */
const heldBytes = (request: { text?: string; reply?: WebReply; shelf?: { quote?: string } }) =>
  (request.text !== undefined ? Buffer.byteLength(JSON.stringify(request.text)) : 0)
  + (request.reply ? Buffer.byteLength(JSON.stringify(request.reply)) : 0)
  + (request.shelf?.quote ? Buffer.byteLength(JSON.stringify(request.shelf.quote)) : 0);
/** A reply's quote as a request keeps it: enough for the pending bubble's two lines. */
const keptReply = (reply: WebReply): WebReply => {
  const points = Array.from(reply.text);
  return { ...reply, text: points.length > WEB_REQUEST_QUOTE_LIMIT ? `${points.slice(0, WEB_REQUEST_QUOTE_LIMIT).join("")}…` : reply.text };
};

/** The Shelf file and todo a request asks about, as its receipt and journal record keep them. */
const askedAbout = (shelf: { ref: ShelfRef } | undefined, todo: TodoItem | undefined) =>
  ({ ...(shelf ? { shelf: shelf.ref } : {}), ...(todo ? { todo: todoRef(todo) } : {}) });

/** Uploads a message filed, staged until its receipt is durable: `undo` removes them, `finalize` lets the staged copies go. */
interface FiledUploads extends FiledImages { notices: SavedFileNotice[]; undo: () => void; finalize: () => void }
/** What `WebChannel.receive` settled about a message before filing anything: where it goes, its digest, the reply kept, its text's held bytes. */
interface TakenRequest {
  space: string | undefined;
  ownerId: string;
  digest: string;
  reply: WebReply | undefined;
  textBytes: number;
  picturesOnly: boolean;
}
/** What `WebChannel.receive` checked and filed for one message while its id was held. */
interface StagedAttachments {
  shelf: Awaited<ReturnType<typeof shelfRefAt>>;
  todo: TodoItem | undefined;
  refiled: WebFiledFile[];
  uploads: FiledUploads | undefined;
  voice: boolean;
  voiceMarker: string;
}

/** Exactly the card's fields, copied: nothing else a caller attached reaches the browser. */
function permissionView(r: WebPermissionRequest): WebPermissionRequest {
  return { id: r.id, code: r.code, group: r.group, path: r.path, access: r.access, reason: r.reason,
    ...(r.command ? { command: r.command } : {}), expiresAt: r.expiresAt,
    ...(r.action ? { action: { tool: r.action.tool, summary: r.action.summary } } : {}) };
}

/** Exactly the card's fields, copied (never the space name or the full address). */
function takeoverView(t: WebTakeover): WebTakeover {
  return { id: t.id, site: t.site, space: t.space, reason: t.reason, state: t.state, expiresAt: t.expiresAt,
    requester: t.requester.kind === "task" ? { kind: "task", taskId: t.requester.taskId, ...(t.requester.title ? { title: t.requester.title } : {}) } : { kind: "owner" } };
}

export interface WebChannelOptions {
  now?: () => number;
  ownerKey?: () => string | undefined;
  /** Reads a shell/Monitor task's output tail from the live session of `sessionKey`. */
  taskOutput?: (sessionKey: string, taskId: string) => Promise<TaskOutput | undefined>;
  /** A Bash tool call's full command from the live session, by tool_use id. */
  toolCommand?: (sessionKey: string, toolUseId: string) => string | undefined;
  /** Stop one task, or move the foreground task a tool call started to the background. */
  taskControl?: { stop: (sessionKey: string, taskId: string) => Promise<boolean>; background: (sessionKey: string, toolUseId: string) => Promise<boolean> };
  /** Queue an owner-requested compact of the given (owner) session; the agent runs it and reports back. */
  compact?: (sessionKey: string, onSettled: (outcome: "done" | "unverified" | "failed") => void) => "queued" | "already_requested" | "no_owner";
  /** Reads a subagent's model from its transcript (the SDK's task events carry none). */
  taskModel?: (sessionKey: string, taskId: string) => Promise<string | undefined>;
  /** Where pictures the agent sends are copied, so the browser can show them by id. */
  outgoingMedia?: OutgoingMediaStore;
  /** Staged browser uploads (`uploadsDir`), the workspace whose inbound image store files them,
   *  and the one whose inbound file store files other files (absent: saveInboundFiles is off). */
  uploads?: { dir: string; workspaceDir: string | undefined; fileDir?: string | undefined };
  /** The workspace whose `shelf/` a message may ask about ("Chat about this"); absent: none can. */
  shelfWorkspace?: string;
  /** Where a message's todo ("Chat about this") is read from; absent: the store of the configured home. */
  todoStore?: () => TodoStore;
  /** Transcribes an attached audio file on this Mac (src/voice/inbound.ts). Unset: no transcripts. */
  transcribeVoice?: VoiceTranscriber;
  /** Durable receipts; loaded here, before any request is accepted. */
  journal?: WebRequestJournal;
  /** Soft-stops the running turn of `sessionKey`, saying what it did. */
  stop?: (sessionKey: string) => Promise<WebStopResult["outcome"]>;
  /** Claude subscription usage for the Plan usage card (cached, debounced). */
  usage?: (refresh: boolean) => Promise<WebUsage>;
  /** The Study's Model page: a session key's model, and the agent's shared model switch. */
  models?: WebModelAccess;
  /** The Config tab's voice language (src/voice/settings.ts); absent: 503. */
  voice?: VoiceSettingsAccess;
  /** Every key in the session registry: where a group's browser session id is looked up. */
  sessionKeys?: () => readonly string[];
  /** The owner's spaces; absent: none can be made or written to. */
  spaces?: WebSpaceAccess;
  /** Tomo's home (scene, status, snapshots); absent: the Home page has nothing to show (503). */
  home?: WebHomeAccess;
  /** The credential broker's card; absent: the broker is off (409 on submit). */
  credentials?: WebCredentialAccess;
  /** The permission broker's cards; absent: 409 on an answer. */
  permissions?: WebPermissionAccess;
  /** The owner's questions with options; absent: none is shown or answered. */
  questions?: WebQuestionAccess;
  /** The browser takeover card; absent: no takeover can be asked for or answered. */
  takeovers?: WebTakeoverAccess;
  /** The owner's sub-sessions (Tasks rail, and writing to one); absent: sub-sessions are off. */
  subsessions?: WebSubsessionAccess;
  /** Notifications to Tomo for iOS; absent: none (409 on a registration). */
  push?: WebPushAccess;
  /** Where Tomo's reactions on web messages are kept (JSON); absent: in memory only. */
  reactionsPath?: string;
}

/** Filed at once on a shared disk, as a clone or a hard link; one of the two names goes when the request settles. */
const linkStaged: CloneFile = async (source, dest) => {
  if (await cloneFile(source, dest)) return true;
  try { await link(source, dest); return true; } catch { return false; }
};

/** A real channel: only Agent's registered MessageHandler accepts input, and
 * only the existing delivery pipeline calls send. HTTP is an optional peer. */
export class WebChannel implements Channel {
  readonly name = "web";
  readonly inboundIsOwners = true;
  readonly events = new WebEvents();
  readonly ownerId: string | null;
  private owner: OwnerConfig | undefined;
  private handler: MessageHandler | undefined;
  private lifecycle: WebLifecycle | undefined;
  private closed = false;
  private tornDown = false;
  private unsubscribe: (() => void) | undefined;
  private handoffs = new Set<Promise<boolean>>();
  /** Messages between receive() and their hand-off (see receive). */
  private receiving = new Set<Promise<void>>();
  private receipts = new Map<string, Receipt>();
  private blocks: Extract<WebEvent, { type: "block" }>[] = [];
  private blockBytes = 0;
  /** Numbers block ids: never reused, also after a block is taken back or a request's blocks are dropped. */
  private blockSeq = 0;
  /** Recent compactions per browser session, for the Study's context view. */
  private compactions = new Map<string, WebCompaction[]>();
  /** Per sub-session key: whether the owner conversation `ownerKey` started it (see ownsSubsession). */
  private subsessionOwned = new Map<string, { ownerKey: string; owned: boolean }>();
  private subsessionOwnedTidyAt = SUBSESSION_OWNED_TIDY;
  private readonly usageReader: ((refresh: boolean) => Promise<WebUsage>) | undefined;
  private readonly taskModel: ((sessionKey: string, taskId: string) => Promise<string | undefined>) | undefined;
  /** Model lookups in progress (or given up), per key and task. */
  private modelLookups = new Map<string, { key: string; taskId: string; runId: string | undefined; attempt: number; timer: ReturnType<typeof setTimeout> | undefined }>();
  private readonly now: () => number;
  private readonly outgoing: OutgoingMediaStore | undefined;
  private readonly uploads: { dir: string; workspaceDir: string | undefined; fileDir?: string | undefined } | undefined;
  private readonly shelfWorkspace: string | undefined;
  private readonly todoStore: () => TodoStore;
  private readonly transcribeVoice: VoiceTranscriber | undefined;
  /** Aborted when ingestion closes: a message mid-transcription goes on without its transcript. */
  private readonly voiceAbort = new AbortController();
  /** Text bytes of messages still filing or transcribing (no receipt yet), held against the mailbox. */
  private reservedTextBytes = 0;
  /** Request ids being admitted right now (between the duplicate check and the receipt). */
  private readonly inFlight = new Set<string>();
  private readonly compact: ((sessionKey: string, onSettled: (outcome: "done" | "unverified" | "failed") => void) => "queued" | "already_requested" | "no_owner") | undefined;
  private compactState: WebCompactState | undefined;
  private readonly stopTurn: ((sessionKey: string) => Promise<WebStopResult["outcome"]>) | undefined;
  private rateLimit: WebRateLimit | undefined;
  /** The SDK's standing prompt suggestion per browser session. */
  private suggestions = new Map<string, string>();
  /** Tomo's reaction on each of the owner's web messages it reacted to, oldest first (see reactToMessage). */
  private reactions = new Map<string, WebReaction>();
  /** Where they are kept across restarts; undefined: in memory only (no path, or the file was unreadable). */
  private reactionsPath: string | undefined;
  /** When a tool's progress was last sent to the browser, by tool_use id. */
  private toolProgressAt = new Map<string, number>();
  /** A group's turns running now, by browser session: a group's view has no request to show one by, and Stop needs to know. */
  private groupTurns = new Map<string, number>();
  private readonly toolCommand: ((sessionKey: string, toolUseId: string) => string | undefined) | undefined;
  private readonly taskControl: { stop: (sessionKey: string, taskId: string) => Promise<boolean>; background: (sessionKey: string, toolUseId: string) => Promise<boolean> } | undefined;
  private readonly taskOutput: ((sessionKey: string, taskId: string) => Promise<TaskOutput | undefined>) | undefined;
  private readonly models: WebModelAccess | undefined;
  private readonly voice: VoiceSettingsAccess | undefined;
  private readonly sessionKeys: (() => readonly string[]) | undefined;
  private readonly spaces: WebSpaceAccess | undefined;
  private readonly homeAccess: WebHomeAccess | undefined;
  private readonly credentials: WebCredentialAccess | undefined;
  private readonly permissions: WebPermissionAccess | undefined;
  private readonly questions: WebQuestionAccess | undefined;
  private readonly takeovers: WebTakeoverAccess | undefined;
  private readonly push: WebPushAccess | undefined;
  private readonly subsessionAccess: WebSubsessionAccess | undefined;
  private subsessionTimer: ReturnType<typeof setTimeout> | undefined;
  /** Live and recently ended subagents/background tasks, per visible session. */
  readonly tasks: TaskBoard;

  /** The DM key the web catalog shows as the owner conversation (data.ts rule). */
  private readonly ownerKey: () => string | undefined;
  /** Re-checks the owner-key rule while the owner's board entry is filled. */
  private ownerKeyTimer: ReturnType<typeof setInterval> | undefined;
  /** Text of accepted requests not yet settled, and of interrupted ones the
   *  owner has not dealt with: shown as pending bubbles in the snapshot. */
  private pendingTextBytes = 0;
  private readonly journal: WebRequestJournal | undefined;
  /** Requests the previous run accepted and never settled (see request-journal.ts). */
  readonly interruptedAtStart: JournalEntry[] = [];
  /** Interrupted requests whose owner notice is not yet recorded as given (any earlier run). */
  readonly unnotifiedAtStart: JournalEntry[] = [];
  /** The journal could not be read: no new custody until it can (fail closed). */
  private journalUnavailable = false;

  constructor(owner: OwnerConfig | undefined, private readonly bus: WatchBus = watchBus,
    options: WebChannelOptions = {}) {
    this.homeAccess = options.home;
    this.credentials = options.credentials;
    this.permissions = options.permissions;
    this.takeovers = options.takeovers;
    this.questions = options.questions;
    this.push = options.push;
    this.subsessionAccess = options.subsessions;
    this.models = options.models;
    this.voice = options.voice;
    this.sessionKeys = options.sessionKeys;
    this.spaces = options.spaces;
    this.usageReader = options.usage;
    this.stopTurn = options.stop;
    this.taskOutput = options.taskOutput;
    this.toolCommand = options.toolCommand;
    this.taskControl = options.taskControl;
    this.compact = options.compact;
    this.taskModel = options.taskModel;
    this.outgoing = options.outgoingMedia;
    this.uploads = options.uploads;
    this.shelfWorkspace = options.shelfWorkspace;
    this.todoStore = options.todoStore ?? (() => new TodoStore());
    this.transcribeVoice = options.transcribeVoice;
    const now = options.now ?? Date.now;
    this.now = now;
    // Without registry access the catalog would pick the canonical key.
    this.ownerKey = options.ownerKey ?? (() => selectOwnerSessionKey(owner, []));
    this.tasks = new TaskBoard((sessionId, tasks) => {
      try { this.events.publish({ type: "tasks", sessionId, tasks }); } catch { /* An oversized panel update never fails the Agent. */ }
    }, { now, router: () => this.taskRouter(), subsessionOf: (slot) => (isTaskSessionKey(slot) ? taskIdFromSessionKey(slot) : undefined) });
    this.owner = owner;
    this.ownerId = this.owner ? webSessionId(ownerSessionKey(this.owner)) : null;
    this.unsubscribe = this.bus.subscribe((event) => this.observe(event));
    this.questions?.onChange((view) => {
      const sessionId = this.sessionId(view.conversation);
      if (sessionId) this.publishQuietly({ type: "decision", decision: decisionView(view, sessionId) });
      // Whether the task waits on the owner follows from its question, which is not in the task's own record.
      if (view.task !== undefined) this.publishSubsessionsChanged();
    });
    this.journal = options.journal;
    if (this.journal) { this.restore(this.journal); this.reopenCutOff(); }
    if (options.reactionsPath) this.loadReactions(options.reactionsPath);
    // Uploads claimed when the last run stopped: recorded ones go, the rest return to staging.
    if (this.uploads) recoverClaims(this.uploads.dir, (requestId) => this.receipts.has(requestId));
  }
  /** Previous run's receipts: settled, deduplicated by id, never re-run. */
  private restore(journal: WebRequestJournal): void {
    let loaded;
    // Unreadable: refuse new requests rather than accept them over an empty
    // state (which could re-run a resent id, or later overwrite the file).
    try { loaded = journal.load(); } catch (err) {
      // Not `{ err }`: a parse error's message quotes the line, and the line holds the owner's message text.
      const cause = err instanceof Error ? err.cause : undefined;
      log.warn({ error: cause instanceof Error ? cause.name : undefined, code: (cause as NodeJS.ErrnoException | undefined)?.code },
        "Web request journal unreadable; web messages are refused until it can be read");
      this.journalUnavailable = true;
      return;
    }
    for (const entry of loaded.entries) {
      const sessionId = entry.chat !== undefined ? webSessionId(entry.chat) : this.ownerId;
      const request: WebRequest = { requestId: entry.requestId, state: entry.state, timestamp: entry.timestamp,
        ...(sessionId ? { sessionId } : {}), ...(entry.text !== undefined ? { text: entry.text } : {}),
        ...(entry.images?.length ? { images: entry.images } : {}),
        ...(entry.files?.length ? { files: entry.files } : {}),
        ...(entry.reply ? { reply: entry.reply } : {}),
        ...(entry.shelf ? { shelf: entry.shelf } : {}),
        ...(entry.todo ? { todo: entry.todo } : {}),
        // History: a request whose turn completed was read, whatever the last run saw.
        ...(entry.state === "completed" ? { read: true } : {}) };
      if (entry.text !== undefined) this.pendingTextBytes += heldBytes(request);
      this.receipts.set(entry.requestId, { digest: entry.digest, request, settled: true, ...(entry.chat !== undefined ? { chat: entry.chat } : {}) });
    }
    this.interruptedAtStart.push(...loaded.interrupted);
    this.unnotifiedAtStart.push(...loaded.unnotified);
  }
  attach(lifecycle: WebLifecycle): void { this.lifecycle = lifecycle; }
  onMessage(handler: MessageHandler): void { this.handler = handler; }
  settleMessage(messageId: string, outcome: "refused" | "unknown"): void {
    const receipt = this.receipts.get(messageId);
    if (!receipt || receipt.settled) return;
    this.state(messageId, outcome);
    receipt.settled = true;
    this.clearRequestText(receipt);
    this.questions?.notArrived({ id: messageId, refused: outcome === "refused" });
  }
  onCommand(_handler: CommandHandler): void { /* No command endpoint; chat remains ordinary Agent input. */ }

  /** Tracked until its hand-off settles: filing and transcription take time, and quiesce() must not overtake an accepted message. */
  async receive(raw: MessageInput): Promise<WebRequest> {
    const work = this.receiveOne(raw);
    const settled = work.then(() => undefined, () => undefined);
    this.receiving.add(settled);
    try { return await work; } finally { this.receiving.delete(settled); }
  }

  private async receiveOne(raw: MessageInput): Promise<WebRequest> {
    const parsed = messageInputSchema.safeParse(raw);
    if (!parsed.success) throw new WebError(400, "invalid_message");
    const input = parsed.data;
    const { space, ownerId, picturesOnly } = this.admittedTarget(input);
    const digest = requestDigest(input, space);
    const previous = this.receipts.get(input.requestId);
    if (previous) {
      if (previous.digest !== digest) throw new WebError(409, "request_id_conflict");
      return { ...previous.request };
    }
    const reply = input.reply ? keptReply(input.reply) : undefined;
    const textBytes = heldBytes({ text: input.text, reply, shelf: input.shelf });
    this.makeRoom(textBytes);
    // Taken before any await, so a double click or racing retry is refused instead of filing uploads twice.
    if (this.inFlight.has(input.requestId)) throw new WebError(409, "request_in_flight");
    this.inFlight.add(input.requestId);
    this.reservedTextBytes += textBytes;
    // An expired or unknown upload refuses the message before anything is
    // accepted; until the receipt is durable they stay claimable. Each step
    // awaits only when it has something to do: a message with nothing to file
    // is taken without yielding, so a resend racing it finds its receipt.
    let staged: StagedAttachments;
    try {
      const shelf = input.shelf ? await this.askedShelf(input.shelf) : undefined;
      const todo = input.todo ? this.openTodo(input.todo.id) : undefined;
      // Checked first: nothing is claimed or filed for a message that names a file it may not.
      const refiled = this.refiledFiles(input.refiled ?? []);
      const uploads = input.images?.length || input.files?.length ? await this.fileUploads(input.images ?? [], input.files ?? [], input.requestId, webUploadKey(space && spaceIdFromSessionKey(space)), picturesOnly) : undefined;
      // An audio file (a recording from the iOS app, say) is transcribed on
      // this Mac while the id is still held, so a resend cannot race it.
      const audio = audioFiles(refiled, uploads?.notices ?? []);
      const voiceMarker = audio.length ? await voiceTranscriptMarkers(audio, this.transcribeVoice, { budgetMs: WEB_VOICE_MESSAGE_BUDGET_MS, signal: this.voiceAbort.signal }) : "";
      staged = { shelf, todo, refiled, uploads, voice: audio.length > 0, voiceMarker };
    } finally { this.inFlight.delete(input.requestId); this.reservedTextBytes -= textBytes; }
    const { request, message } = this.accept(input, { space, ownerId, digest, reply, textBytes, picturesOnly }, staged);
    return this.handOff(request, message);
  }

  /**
   * The request's receipt, recorded before custody, and the message the agent
   * gets. Synchronous, so no other receive interleaves between the receipt
   * and its record.
   */
  private accept(input: MessageInput, taken: TakenRequest, staged: StagedAttachments): { request: WebRequest; message: IncomingMessage } {
    const { space, digest, reply } = taken;
    const { uploads, shelf, todo } = staged;
    const images = uploads?.list.length ? uploads : undefined;
    const filed = images?.list.flatMap((image) => image.savedPath ? [image.savedPath] : []) ?? [];
    const files = filedFiles(staged.refiled, uploads?.notices ?? []);
    const request: WebRequest = { requestId: input.requestId, state: "queued", sessionId: space ? webSessionId(space) : taken.ownerId, text: input.text, timestamp: this.now(), responseTurnId: input.requestId,
      ...(filed.length ? { images: filed } : {}), ...(files.length ? { files } : {}), ...(reply ? { reply } : {}), ...askedAbout(shelf, todo) };
    this.receipts.set(input.requestId, { digest, request, settled: false, ...(space ? { chat: space } : {}) });
    this.pendingTextBytes += taken.textBytes;
    // Durable before custody: a crash after the 202 must leave a record. Only
    // then do the staged copies go, so a failure lets the page retry the ids.
    try { this.journal?.recordReceived(input.requestId, digest, input.text, request.timestamp!, filed, files, reply, askedAbout(shelf, todo), space); } catch (err) {
      log.warn({ err, requestId: input.requestId }, "Web request could not be recorded; refused");
      uploads?.undo();
      this.clearRequestText(this.receipts.get(input.requestId)!);
      this.receipts.delete(input.requestId);
      throw new WebError(503, "persist_failed");
    }
    uploads?.finalize();
    return { request, message: webIncomingMessage(input, { space, shelf, todo, images, filed, files, voice: staged.voice, voiceMarker: staged.voiceMarker, readsFiles: !taken.picturesOnly }) };
  }

  /** Custody to the agent. Refused or failed, the receipt settles (refused, else unknown) and its text is let go. */
  private async handOff(request: WebRequest, message: IncomingMessage): Promise<WebRequest> {
    const { requestId } = request;
    const handoff = Promise.resolve().then(() => this.handler!(message));
    this.handoffs.add(handoff);
    try {
      const accepted = await handoff;
      if (!accepted) { this.state(requestId, "refused"); throw new WebError(503, "ingress_refused"); }
      if (this.questions?.pickedBy(requestId)) request.picked = true;
      this.events.publish({ type: "request", request: { ...request } });
      return { ...request };
    } catch (err) {
      if (!(err instanceof WebError)) log.warn({ err, requestId }, "Web request handoff failed");
      if (request.state !== "refused") this.state(requestId, "unknown");
      this.receipts.get(requestId)!.settled = true;
      this.clearRequestText(this.receipts.get(requestId)!);
      this.questions?.notArrived({ id: requestId, refused: request.state === "refused" });
      throw err instanceof WebError ? err : new WebError(503, "handoff_failed");
    } finally { this.handoffs.delete(handoff); }
  }

  /**
   * Whether a message can be taken now, and where it goes: the space it is written in (absent: the owner's DM).
   * `picturesOnly`: a space that is no project, with no tool to read a file; a picture is in the message itself.
   */
  private admittedTarget(input: Pick<MessageInput, "targetId" | "files" | "refiled" | "shelf" | "todo">): { space: string | undefined; ownerId: string; picturesOnly: boolean } {
    if (this.closed || this.tornDown || !this.handler) throw new WebError(503, "ingress_closed");
    if (!this.ownerId || !this.owner) throw new WebError(409, "owner_setup_required");
    const space = input.targetId !== undefined && input.targetId !== this.ownerId ? this.writableSpace(input.targetId) : undefined;
    const picturesOnly = space !== undefined && !this.isProject(space);
    if (picturesOnly && hasMoreThanPictures(input)) throw new WebError(400, "space_attachments");
    if (this.journalUnavailable) throw new WebError(503, "journal_unavailable");
    return { space, ownerId: this.ownerId, picturesOnly };
  }

  /** The owner's questions `ids` names, of conversations the page may show; without `ids`, the open ones and the latest. */
  decisionsFor(ids?: readonly number[]): WebDecision[] {
    let views;
    try { views = this.questions?.views(ids) ?? []; } catch (err) {
      log.warn({ err }, "The owner's questions could not be read for the web");
      throw new WebError(503, "decisions_unavailable");
    }
    return views.flatMap((view) => { const sessionId = this.sessionId(view.conversation); return sessionId ? [decisionView(view, sessionId)] : []; });
  }

  private decision(id: number): WebDecision {
    const [decision] = this.decisionsFor([id]);
    if (!decision) throw new WebError(404, "decision_unknown");
    return decision;
  }

  /**
   * The owner's click on an option: a request like any message of theirs, with
   * the label from the store. A question that is over stays as it was settled,
   * and is returned so. Nothing here waits, so no other answer comes between
   * the look and the pick.
   */
  answerDecision(id: number, input: WebDecisionAnswer): WebDecisionResult {
    if (input.to === "task") return this.answerOnTaskPage(id, input);
    this.admittedTarget({});
    const { requestId, option } = input;
    const digest = choiceDigest(id, option);
    const previous = this.receipts.get(requestId);
    if (previous && previous.digest !== digest) throw new WebError(409, "request_id_conflict");
    const decision = this.decision(id);
    const label = decision.options[option]?.label;
    if (label === undefined) throw new WebError(400, "invalid_answer");
    if (previous || decision.state !== "open") return { decision };
    const { space } = this.admittedTarget({ targetId: decision.sessionId });
    this.makeRoom(0);
    const request: WebRequest = { requestId, state: "queued", sessionId: decision.sessionId, timestamp: this.now(), responseTurnId: requestId, picked: true };
    const receipt: Receipt = { digest, request, settled: false, ...(space ? { chat: space } : {}) };
    this.receipts.set(requestId, receipt);
    try { this.journal?.recordReceived(requestId, digest, label, request.timestamp!, [], [], undefined, {}, space); } catch (err) {
      log.warn({ err, requestId }, "A pick could not be recorded; refused");
      this.receipts.delete(requestId);
      throw new WebError(503, "persist_failed");
    }
    let outcome: "taken" | "over" | "refused" | "unknown" = "unknown";
    try { outcome = this.questions!.choose(this, choiceMessage(input, label, space), id, option); } catch (err) { log.warn({ err, id }, "A pick could not be taken"); }
    if (outcome === "taken") {
      this.events.publish({ type: "request", request: { ...request } });
      return { decision: this.decision(id) };
    }
    // No page was told of this request, and none needs to be: its own page hears it from the answer.
    this.journal?.recordState(requestId, outcome === "unknown" ? "unknown" : "refused");
    this.receipts.delete(requestId);
    this.questions!.notArrived({ id: requestId, refused: outcome !== "unknown" });
    const after = this.decision(id);
    if (after.state === "open") throw new WebError(503, "ingress_refused");
    return { decision: after };
  }

  /** The pick goes into the task, as the owner's message there does: no request, no receipt. */
  private answerOnTaskPage(id: number, { option, requestId }: WebDecisionAnswer): WebDecisionResult {
    const result = this.writableSubsessions().answer(id, option, requestId);
    if (result.ok) return { decision: result.decision };
    if (result.reason === "no_question") throw new WebError(404, "decision_unknown");
    if (result.reason === "no_option") throw new WebError(400, "invalid_answer");
    const [status, code] = SUBSESSION_REFUSAL[result.reason];
    throw new WebError(status, code);
  }

  private writableSubsessions(): WebSubsessionAccess {
    if (this.closed || this.tornDown) throw new WebError(503, "ingress_closed");
    if (!this.subsessionAccess) throw new WebError(503, "subsessions_unavailable");
    if (!this.ownerId || !this.owner) throw new WebError(409, "owner_setup_required");
    return this.subsessionAccess;
  }

  /** Refuses a new request the snapshot has no room for; at the receipt cap, the oldest settled one the owner is not owed goes. */
  private makeRoom(textBytes: number): void {
    const backlog = this.interruptedBacklog();
    if (backlog.count >= MAX_INTERRUPTED_BACKLOG || backlog.bytes > SNAPSHOT_MAILBOX_BYTES / 2) throw new WebError(503, "interrupted_backlog");
    if (this.pendingTextBytes + this.reservedTextBytes + this.blockBytes + textBytes > SNAPSHOT_MAILBOX_BYTES) throw new WebError(429, "request_limit");
    // Messages still filing or transcribing count too: they hold no receipt yet.
    if ([...this.receipts.values()].filter((r) => !r.settled).length + this.inFlight.size >= 32) {
      throw new WebError(429, "request_limit");
    }
    if (this.receipts.size >= 4096) {
      const oldest = [...this.receipts].find(([, receipt]) => receipt.settled && !this.awaitingOwner(receipt));
      if (!oldest) throw new WebError(429, "request_limit");
      this.receipts.delete(oldest[0]);
    }
  }

  /** A Shelf file a message asks about: it must be there (and only there: the file routes' checks). */
  private async askedShelf({ path, quote }: NonNullable<MessageInput["shelf"]>): Promise<NonNullable<Awaited<ReturnType<typeof shelfRefAt>>>> {
    const shelf = await shelfRefAt(this.shelfWorkspace, path);
    if (!shelf) throw new WebError(409, "shelf_file_missing");
    return quote === undefined ? shelf : { ...shelf, ref: { ...shelf.ref, quote } };
  }

  /** The open todo a message asks about, as the owner's conversation sees it; closed or unknown: 409. */
  private openTodo(id: string): TodoItem {
    let items: TodoItem[];
    try { items = this.todoStore().list(); } catch (error) {
      if (error instanceof TodoStoreError) throw new WebError(503, "todos_unavailable");
      throw error;
    }
    const key = ownerSessionKey(this.owner!);
    const item = items.find((todo) => todo.id === id && canSeeTodo(todo, key));
    if (!item) throw new WebError(409, "todo_missing");
    return item;
  }

  /**
   * Filed as Telegram and iMessage file theirs (images as base64 plus a saved
   * copy, other files through the inbound file store, path only). Every id is
   * checked first (present, unexpired, the right kind, not repeated); one bad
   * id refuses the message with nothing written. Staged files stay until
   * receive() has a durable receipt; `undo` removes what this filed.
   */
  private async fileUploads(imageIds: readonly string[], fileRefs: ReadonlyArray<{ id: string; name: string; type: string }>, requestId: string, filedAs: string, picturesOnly: boolean):
    Promise<FiledUploads> {
    if (!this.uploads) throw new WebError(400, "uploads_unavailable");
    // With nothing kept there is no durable copy to record with the receipt:
    // refused, and the page does not offer attaching.
    if (imageIds.length && !this.uploads.workspaceDir) throw new WebError(409, "uploads_disabled");
    const fileDir = this.uploads.fileDir;
    if (fileRefs.length && !fileDir) throw new WebError(409, "uploads_disabled");
    const claim = claimUploads(this.uploads.dir, [...imageIds, ...fileRefs.map((file) => file.id)], requestId);
    if (!claim) throw new WebError(409, "upload_missing");
    const refused = picturesOnly ? pictureRefusal(claim.files) : undefined;
    if (refused) { claim.release(); throw refused; }
    // Each id must be the kind it was sent as: an image id named as a file (or the reverse) is refused.
    // Except a picture staged as a file for its size, which a client that does not read `kind` names as an image.
    const asSent = claim.files.every((file, at) => (at < imageIds.length ? file.kind === "image" || (file.image && fileDir) : file.kind === "file"));
    if (!asSent) { claim.release(); throw new WebError(409, "upload_missing"); }
    const list: ImageAttachment[] = [];
    const notices: SavedFileNotice[] = [];
    const undo = () => {
      for (const path of [...list.map((image) => image.savedPath), ...notices.map((notice) => notice.savedPath)]) if (path) rmSync(path, { force: true });
      claim.release();
    };
    let unconverted = 0;
    try {
      for (const [at, upload] of claim.files.entries()) {
        if (upload.kind === "file") {
          const ref = at < imageIds.length ? { name: "image", type: upload.image! } : fileRefs[at - imageIds.length];
          if (ref === undefined) throw new WebError(409, "upload_missing");
          // The browser's type, when it gave one; else the same fallback (flagged unknown) as iMessage's MIME-less files.
          const mimeUnknown = !ref.type.trim();
          const mimeType = mimeUnknown ? FALLBACK_MIME : ref.type.trim();
          const stored = await storeLocalFile(upload.path, mimeType, { sessionKey: filedAs, filename: ref.name, timestamp: new Date() }, fileDir!, { group: false, clone: linkStaged });
          // Filing was asked for and failed: refuse, keep the uploads staged.
          if (stored.status === "no-space") throw new WebError(507, "no_space");
          if (stored.status !== "saved") throw new WebError(503, "persist_failed");
          notices.push({ filename: sanitizeAttachmentFilename(ref.name, mimeType), mimeType, byteSize: stored.byteSize, mimeUnknown, savedPath: stored.savedPath, status: "saved" });
          continue;
        }
        const { id, bytes, type } = upload;
        // Still HEIC: the web process could not convert it at upload (see uploads.ts).
        if (type === "image/heic") unconverted++;
        const image = await buildImageAttachment(bytes, type, { sessionKey: filedAs, guid: id, timestamp: new Date() }, this.uploads.workspaceDir!);
        list.push(image);
        if (!image.savedPath) throw new WebError(503, "persist_failed");
      }
    } catch (error) { undo(); throw error; }
    return { list, notices, unconverted, undo, finalize: claim.finalize };
  }

  /** Each path must be one an interrupted request's receipt lists and still a regular file: never a way to name an arbitrary path. */
  private refiledFiles(paths: readonly string[]): WebFiledFile[] {
    if (!paths.length) return [];
    if (new Set(paths).size !== paths.length) throw new WebError(409, "upload_missing");
    const known = new Map<string, WebFiledFile>();
    for (const receipt of this.receipts.values()) {
      if (this.awaitingOwner(receipt)) for (const file of receipt.request.files ?? []) known.set(file.path, file);
    }
    return paths.map((path) => {
      const file = known.get(path);
      let present = false;
      try { present = !!file && lstatSync(path).isFile(); } catch { /* gone */ }
      if (!file || !present) throw new WebError(409, "upload_missing");
      return { ...file };
    });
  }

  request(id: string): WebRequest { return { ...(this.receipts.get(id)?.request ?? { requestId: id, state: "unknown" }) }; }
  snapshot() {
    // Unsettled and interrupted-awaiting requests always ship (bounded at
    // admission); then recent settled ones and last week's interrupted ones,
    // so reloaded pages keep their labels.
    const now = this.now();
    const shown = this.shownRequestSessions();
    const all = [...this.receipts.values()].filter((r) => shown(r.request.sessionId));
    const must = all.filter((r) => !r.settled || this.awaitingOwner(r));
    const recent = all.filter((r) => !must.includes(r) && ((r.request.timestamp ?? 0) > now - 15 * 60_000
      || (r.request.state === "interrupted" && (r.request.timestamp ?? 0) > now - 7 * 24 * 60 * 60_000)));
    const requests = [...must, ...recent.slice(-Math.max(0, 128 - must.length))]
      .sort((a, b) => (a.request.timestamp ?? 0) - (b.request.timestamp ?? 0)).map((r) => ({ ...r.request }));
    const blocks = [...this.blocks];
    const tasks = this.tasks.snapshot();
    return { epoch: this.events.epoch, cursor: this.events.cursor(), requests, blocks, tasks,
      ...(this.compactState ? { compact: { ...this.compactState } } : {}),
      ...(this.rateLimit ? { rateLimit: { ...this.rateLimit } } : {}),
      ...(this.suggestions.size ? { suggestions: Object.fromEntries(this.suggestions) } : {}),
      ...(this.reactions.size ? { reactions: Object.fromEntries(this.reactions) } : {}),
      ...(this.credentialRequest() ? { credentialRequest: this.credentialRequest() } : {}),
      ...(this.permissionRequests().length ? { permissionRequests: this.permissionRequests() } : {}),
      ...this.snapshotDecisions(),
      ...(this.takeoverViews().length ? { takeovers: this.takeoverViews() } : {}),
      ...(this.push?.available() ? { push: { available: true } } : {}) };
  }

  /** Unreadable: left out, and the page goes by its history. */
  private snapshotDecisions(): { decisions?: WebDecision[] } {
    if (!this.questions) return {};
    try { return { decisions: this.decisionsFor() }; } catch { return {}; }
  }

  registerPushDevice(device: PushDevice): { ok: true } {
    return this.savePush((push) => push.register(device));
  }

  unregisterPushDevice(token: string): { ok: true } {
    return this.savePush((push) => push.unregister(token));
  }

  private savePush(change: (push: WebPushAccess) => void): { ok: true } {
    if (!this.push?.available()) throw new WebError(409, "push_unavailable");
    try {
      change(this.push);
    } catch (err) {
      log.error({ code: (err as NodeJS.ErrnoException).code }, "Push devices could not be saved");
      throw new WebError(503, "persist_failed");
    }
    return { ok: true };
  }

  reportPresence(page: string, active: boolean): { ok: true } {
    this.push?.presence.report(page, active);
    return { ok: true };
  }

  /** A deleted space's requests stay out of the list a page loads; looked up by id, they are still there. */
  private shownRequestSessions(): (sessionId: string | undefined) => boolean {
    let spaces: Space[];
    try { spaces = this.spaces?.list() ?? []; } catch { return () => true; }
    const live = new Set(spaces.map((space) => webSessionId(spaceSessionKey(space.id))));
    return (sessionId) => !sessionId || sessionId === this.ownerId || live.has(sessionId);
  }

  private takeoverViews(): WebTakeover[] {
    try { return (this.takeovers?.current() ?? []).map(takeoverView); } catch { return []; }
  }

  /** Where a takeover card can be shown: the owner's conversation, served now. */
  takeoverSurfaceReady(): boolean {
    return !!this.takeovers && this.ownerConversationServing();
  }

  /** The takeover service opened, changed or closed its card. Replaces the page's copy. */
  publishTakeovers(views: readonly WebTakeover[]): void {
    this.events.publish({ type: "takeovers", takeovers: views.map(takeoverView) });
  }

  /** Take over pressed: the web process starts its bridge on what this returns. */
  async acceptTakeover(id: string, force = false): Promise<WebTakeoverTarget> {
    if (!this.takeovers || this.tornDown) throw new WebError(409, "takeover_closed");
    const result = await this.takeovers.accept(id, force);
    if (!result.ok) throw new WebError(result.status, result.code);
    return { space: result.space, tab: result.tab, spaceId: result.spaceId, targetId: result.targetId, origin: result.origin, site: result.site };
  }

  finishTakeover(id: string, result: WebTakeoverEnding, url?: string, label?: string): { ok: true } {
    if (!this.takeovers || this.tornDown) throw new WebError(409, "takeover_closed");
    const done = this.takeovers.finish(id, result, url, label);
    if (!done.ok) throw new WebError(done.status, done.code);
    return { ok: true };
  }

  /** The open permission requests the cards show. */
  private permissionRequests(): WebPermissionRequest[] {
    try { return (this.permissions?.current() ?? []).map(permissionView); } catch { return []; }
  }

  /** A configured channel is not proof that its HTTP child is serving cards. */
  permissionSurfaceReady(): boolean {
    return !!this.permissions && !this.tornDown && this.lifecycle?.isServing?.() === true;
  }

  /** For the doorbell's fallback: a configured channel is no proof its HTTP child is up. */
  ownerConversationServing(): boolean {
    return !this.tornDown && !!this.ownerId && this.lifecycle?.isServing?.() === true;
  }

  /** The broker opened or closed a permission request. Replaces the whole list, like the snapshot. */
  publishPermissionRequests(requests: readonly WebPermissionRequest[]): void {
    // Unlike transient indicators, an oversized/dropped approval must fail back to the broker.
    this.events.publish({ type: "permission-requests", requests: requests.map(permissionView) });
  }

  /** The owner takes back a group's Always allow. */
  revokePermission(grantId: string): WebPermissionRevokeResult {
    if (!this.permissions || this.tornDown) throw new WebError(409, "permission_unknown");
    const result = this.permissions.revoke(grantId);
    if (result === "unknown") throw new WebError(404, "grant_unknown");
    if (result === "unwritable") throw new WebError(503, "permission_config_unwritable");
    return { status: "revoked" };
  }

  /** The permission card's answer, straight to the broker: no journal, no bubble, no transcript. */
  decidePermission(id: string, decision: WebPermissionDecision): WebPermissionResult {
    if (!this.permissions || this.tornDown) throw new WebError(409, "permission_unknown");
    const result = this.permissions.decide(id, decision);
    if (!result.ok) throw new WebError(result.status, result.code);
    return { status: result.outcome, ...(result.grantId ? { grantId: result.grantId } : {}) };
  }

  /** The open credential request the card shows (name and purpose only). */
  private credentialRequest(): WebCredentialRequest | null {
    try {
      const request = this.credentials?.current() ?? null;
      return request ? { id: request.id, name: request.name, purpose: request.purpose, expiresAt: request.expiresAt } : null;
    } catch { return null; }
  }

  /** Replaces the state; the snapshot carries it too, so a reload still shows it. */
  publishCredentialRequest(request: WebCredentialRequest | null): void {
    const view = request ? { id: request.id, name: request.name, purpose: request.purpose, expiresAt: request.expiresAt } : null;
    this.publishQuietly({ type: "credential-request", request: view });
  }

  /** The card's answer, straight to the broker: no journal, no bubble, no transcript. */
  async submitCredential(id: string, input: WebCredentialSubmit): Promise<WebCredentialResult> {
    if (!this.credentials || this.tornDown) throw new WebError(409, "credential_unknown");
    const result = await this.credentials.submit(id, input);
    if (!result.ok) throw new WebError(result.status, result.code);
    return { status: result.outcome };
  }

  /** Only a task the panel's send gate would show in `sessionId` now; shell and Monitor tasks add their output tail. */
  async task(sessionId: string, taskId: string, output: boolean, command = false): Promise<WebTaskAccess> {
    const found = this.tasks.locate(sessionId, taskId);
    if (!found) throw new WebError(404, "task_not_found");
    const access: WebTaskAccess = { sessionKey: found.slot, taskType: found.task.taskType };
    if (command) {
      if (found.task.taskType !== "local_bash") throw new WebError(400, "no_task_command");
      // The full command, redacted on this side; the task's own description
      // (redacted, 200 characters) when the live session no longer has it.
      const toolUseId = this.tasks.toolUseOf(found.slot, taskId);
      const raw = (toolUseId && this.toolCommand?.(found.slot, toolUseId)) || undefined;
      const text = raw ? redactCommand(raw) : found.task.description;
      return { ...access, command: { text: text.slice(0, COMMAND_LIMIT), truncated: !raw || text.length > COMMAND_LIMIT } };
    }
    if (!output) return access;
    if (!OUTPUT_TASK_TYPES.has(found.task.taskType)) throw new WebError(400, "no_task_output");
    const value = await this.taskOutput?.(found.slot, taskId).catch(() => undefined);
    if (!value) throw new WebError(503, "task_output_unavailable");
    return { ...access, output: { output: value.output.slice(-16 * 1024), size: value.size } };
  }

  /**
   * Stop a running task or move a foreground one to the background: only one
   * the panel shows, only in the owner conversation. `done: false`: the SDK did
   * not take it; the next `tasks` event says why.
   */
  async taskAction(sessionId: string, taskId: string, action: TaskAction): Promise<WebTaskActionResult> {
    const key = this.ownerKey();
    if (!this.taskControl || !this.ownerId || !key) throw new WebError(409, "owner_setup_required");
    const found = this.tasks.locate(sessionId, taskId);
    if (!found) throw new WebError(404, "task_not_found");
    if (sessionId !== this.ownerId || found.slot !== key) throw new WebError(403, "owner_dm_only");
    if (found.task.state !== "running") throw new WebError(409, "task_not_running");
    if (action === "stop") return { done: await this.taskControl.stop(found.slot, taskId).catch(() => false) };
    if (found.task.background) throw new WebError(409, "task_already_background");
    const toolUseId = this.tasks.toolUseOf(found.slot, taskId);
    if (!toolUseId) throw new WebError(409, "task_not_backgroundable");
    return { done: await this.taskControl.background(found.slot, toolUseId).catch(() => false) };
  }

  /**
   * Soft stop: the turn ends at the SDK's next checkpoint; background tasks
   * keep running. `sessionId` names a space or a group the catalog shows: Stop
   * is the owner's control over any turn the browser can see, a group's
   * included, though the group's conversation is read-only there.
   */
  async stopOwnerTurn(sessionId?: string): Promise<WebStopResult> {
    if (sessionId !== undefined && sessionId !== this.ownerId) {
      if (!this.ownerId) throw new WebError(409, "owner_setup_required");
      const { key } = this.visibleKey(sessionId);
      if (!this.stopTurn) throw new WebError(503, "service_unavailable");
      return this.stopOn(key, this.stopTurn);
    }
    const key = this.ownerKey();
    if (!this.stopTurn || !this.ownerId || !key) throw new WebError(409, "owner_setup_required");
    return this.stopOn(key, this.stopTurn);
  }

  /** A Stop that threw stopped nothing it can vouch for: whatever ran goes on. */
  private async stopOn(key: string, stop: (sessionKey: string) => Promise<WebStopResult["outcome"]>): Promise<WebStopResult> {
    const outcome = await stop(key).catch((err: unknown): WebStopResult["outcome"] => {
      log.warn({ err, key }, "Stop failed");
      return "still-running";
    });
    return { stopped: outcome === "stopped", outcome };
  }

  private setSuggestion(sessionId: string, text: string | null): void {
    if ((this.suggestions.get(sessionId) ?? null) === text) return;
    if (text === null) this.suggestions.delete(sessionId); else this.suggestions.set(sessionId, text);
    this.publishQuietly({ type: "suggestion", sessionId, text });
  }
  /** Status events are never worth failing an Agent path over. */
  private publishQuietly(event: WebEvent): void {
    try { this.events.publish(event); } catch { /* oversized: dropped */ }
  }
  /**
   * Rate-limit state is the account's: kept for the Plan usage card, sent on
   * change. Tool progress goes at most every TOOL_PROGRESS_EVERY_MS; the page
   * counts the seconds between.
   */
  private observeSignal(sessionKey: string | undefined, signal: SdkSignal): void {
    if (signal.kind === "rate_limit") {
      const limit = { status: signal.status, ...(signal.limit ? { limit: signal.limit } : {}), ...(signal.resetsAt !== undefined ? { resetsAt: signal.resetsAt } : {}),
        ...(signal.utilization !== undefined ? { utilization: signal.utilization } : {}), ...(signal.overage ? { overage: true } : {}) };
      const old = this.rateLimit;
      if (old && old.status === signal.status && old.limit === signal.limit && old.resetsAt === signal.resetsAt
        && old.utilization === signal.utilization && !!old.overage === !!signal.overage) return;
      this.rateLimit = { ...limit, at: this.now() };
      this.publishQuietly({ type: "rate-limit", limit: { ...this.rateLimit } });
      return;
    }
    // The home's business (status-reducer.ts), not the composer's.
    if (signal.kind === "compacting") return;
    const sessionId = sessionKey ? this.sessionId(sessionKey) : undefined;
    if (!sessionId) return;
    if (signal.kind === "suggestion") { this.setSuggestion(sessionId, signal.text); return; }
    if (signal.kind === "tool_progress") {
      const now = this.now();
      const last = this.toolProgressAt.get(signal.toolUseId);
      if (last !== undefined && now - last < TOOL_PROGRESS_EVERY_MS) return;
      this.toolProgressAt.delete(signal.toolUseId);
      this.toolProgressAt.set(signal.toolUseId, now);
      if (this.toolProgressAt.size > 256) this.toolProgressAt.delete(this.toolProgressAt.keys().next().value!);
      this.publishQuietly({ type: "turn", sessionId, status: { kind: "tool", tool: signal.tool, elapsed: signal.elapsedSeconds } });
      return;
    }
    const status: WebTurnStatus = signal.kind === "retry"
      ? { kind: "retry", attempt: signal.attempt, max: signal.maxRetries, delayMs: signal.delayMs, error: signal.error }
      : signal.kind === "refusal"
        ? { kind: "refusal", model: signal.model, ...(signal.fallbackModel ? { fallbackModel: signal.fallbackModel } : {}), ...(signal.category ? { category: signal.category } : {}) }
        : signal.kind === "error" ? { kind: "error", error: signal.error } : { kind: "stopped" };
    this.publishQuietly({ type: "turn", sessionId, status });
  }

  /** Subscription usage for the browser; never fails: an unconfigured reader reads as "unavailable". */
  async usage(refresh: boolean): Promise<WebUsage> {
    if (!this.usageReader) return { state: "unavailable", windows: [], fetchedAt: Date.now(), updatedAt: null, nextRefreshAt: Date.now(), expiresAt: Date.now() + 30 * 60_000, serverNow: Date.now() };
    return this.usageReader(refresh);
  }

  /**
   * Refused (409 tasks_running) while the owner session has running
   * non-ambient tasks; Tomo checks again when the turn runs. Each request's
   * state is published and kept in the snapshot.
   */
  requestCompact(): WebCompactResult {
    const key = this.ownerKey();
    if (!this.compact || !this.ownerId || !key) throw new WebError(409, "owner_setup_required");
    const requestId = randomUUID();
    const running = this.tasks.snapshot().filter((t) => t.sessionId === this.ownerId && t.state === "running" && !t.ambient).length;
    if (running > 0) {
      this.setCompactState({ requestId, state: "declined", at: Date.now() });
      throw new WebError(409, "tasks_running");
    }
    const status = this.compact(key, (outcome) => {
      if (this.compactState?.requestId === requestId) this.setCompactState({ requestId, state: outcome, at: Date.now() });
    });
    if (status === "no_owner") throw new WebError(409, "owner_setup_required");
    if (status === "already_requested") return { status, requestId: this.compactState?.requestId ?? requestId };
    this.setCompactState({ requestId, state: "accepted", at: Date.now() });
    return { status, requestId };
  }

  /** The `space:` key a browser session id names, if it is one of the owner's spaces; anything else may not be written to. */
  private writableSpace(sessionId: string): string {
    const space = this.spaceFor(sessionId);
    if (!space) throw new WebError(403, "owner_dm_only");
    return spaceSessionKey(space.id);
  }

  /** `isProjectSessionKey`, by this channel's own view of the spaces. */
  private isProject(spaceKey: string): boolean {
    return isProjectSessionKey(spaceKey, { get: (id) => (this.spaces?.list() ?? []).find((space) => space.id === id) });
  }

  /** Not deleted; an unreadable store answers for none. */
  private isOwnersSpace(spaceKey: string): boolean {
    try { return (this.spaces?.list() ?? []).some((space) => spaceSessionKey(space.id) === spaceKey); } catch { return false; }
  }

  private spaceFor(sessionId: string): Space | undefined {
    let spaces: Space[] = [];
    try { spaces = this.spaces?.list() ?? []; } catch { /* unreadable store: no space is found */ }
    return spaces.find((space) => webSessionId(spaceSessionKey(space.id)) === sessionId);
  }

  private knownSpace(sessionId: string): Space {
    if (!this.ownerId) throw new WebError(409, "owner_setup_required");
    const space = this.spaceFor(sessionId);
    if (!space) throw new WebError(404, "session_not_found");
    return space;
  }

  createSpace(title: string, icon?: string, coordinator?: boolean): WebSpaceCreated {
    return { id: webSessionId(spaceSessionKey(this.makeSpace(title, icon, coordinator).id)) };
  }

  /**
   * A new space, in the sidebar of every open page at once. The page's own
   * "New space" and Tomo's `project_create` both come through here: one set
   * of checks, one limit, one refusal when the spaces cannot be read.
   * `instructions`: what the space starts with, held to the same size.
   */
  makeSpace(title: unknown, icon?: unknown, coordinator?: boolean, instructions?: string): Space {
    if (!this.ownerId) throw new WebError(409, "owner_setup_required");
    const space = spaceCall(() => this.requiredSpaces().create(title, icon, coordinator, instructions));
    this.publishSessionsChanged();
    return space;
  }

  updateSpace(sessionId: string, change: { title?: string; icon?: string | null }): { ok: true } {
    const space = this.knownSpace(sessionId);
    spaceCall(() => this.requiredSpaces().update(space.id, change));
    this.publishSessionsChanged();
    return { ok: true };
  }

  deleteSpace(sessionId: string): { ok: true } {
    const space = this.knownSpace(sessionId);
    spaceCall(() => this.requiredSpaces().remove(space.id));
    this.setSuggestion(sessionId, null);
    this.publishSessionsChanged();
    return { ok: true };
  }

  spaceInstructions(sessionId: string): WebSpaceInstructions {
    const space = this.knownSpace(sessionId);
    return spaceCall(() => this.requiredSpaces().instructions(space.id));
  }

  saveSpaceInstructions(sessionId: string, text: string, rev: string): WebSpaceInstructions {
    const space = this.knownSpace(sessionId);
    return spaceCall(() => this.requiredSpaces().saveInstructions(space.id, text, rev));
  }

  private requiredSpaces(): WebSpaceAccess {
    if (!this.spaces) throw new WebError(503, "service_unavailable");
    return this.spaces;
  }

  /** The catalog changed: pages read the session list again. */
  private publishSessionsChanged(): void {
    this.publishQuietly({ type: "invalidate" });
  }

  /** The browser session a request was written in. */
  private requestSessionId(requestId: string): string | undefined {
    return this.receipts.get(requestId)?.request.sessionId ?? this.ownerId ?? undefined;
  }

  /** The owner conversation, a registry group or a space: what the browser catalog shows. Anything else is not found. Only the first is `owner`. */
  private visibleKey(sessionId: string): { key: string; owner: boolean } {
    if (this.ownerId && sessionId === this.ownerId) {
      const key = this.ownerKey();
      if (!key) throw new WebError(409, "owner_setup_required");
      return { key, owner: true };
    }
    const space = this.ownerId ? this.spaceFor(sessionId) : undefined;
    if (space) return { key: spaceSessionKey(space.id), owner: false };
    let keys: readonly string[] = [];
    try { keys = this.sessionKeys?.() ?? []; } catch { /* unreadable registry: not found */ }
    const key = keys.find((k) => isGroupSessionKey(k) && webSessionId(k) === sessionId);
    if (!key) throw new WebError(404, "session_not_found");
    return { key, owner: false };
  }

  /** The owner's sub-sessions for the Tasks rail; with `query`, those matching it. */
  subsessionList(query?: string, scope: WebSubsessionScope = {}): WebSubsessionList {
    if (!this.subsessionAccess || !this.ownerId) return { available: false, tasks: [] };
    return this.subsessionAccess.list(query, scope);
  }

  /** One of the owner's sub-sessions, opened: its brief, conversation and report. */
  subsession(id: string, scope: WebSubsessionScope = {}): WebSubsessionDetail {
    if (!this.subsessionAccess) throw new WebError(503, "subsessions_unavailable");
    if (!this.ownerId) throw new WebError(409, "owner_setup_required");
    const detail = this.subsessionAccess.get(id, scope);
    if (detail === null) throw new WebError(503, "subsessions_unavailable");
    if (!detail) throw new WebError(404, "subsession_not_found");
    return detail;
  }

  /**
   * The one browser write outside the owner's DM, only on a `task:` key that
   * DM owns. No receipt: the task table records it durably (dropping a
   * repeated request id) before this returns.
   */
  messageSubsession(id: string, input: SubsessionMessageInput, scope: WebSubsessionScope = {}): WebSubsessionMessageResult {
    const result = this.writableSubsessions().message(id, input.text, input.requestId, scope);
    if (!result.ok) { const [status, code] = SUBSESSION_REFUSAL[result.reason]; throw new WebError(status, code); }
    return { status: result.duplicate ? "duplicate" : "delivered", task: result.task };
  }

  /** As `/s <id> done <report>`. `report` is the one whose ask the page showed, so a newer ask is never cleared. */
  markSubsessionDone(id: string, input: SubsessionDoneInput, scope: WebSubsessionScope = {}): WebSubsessionDoneResult {
    const result = this.writableSubsessions().done(id, input.report, scope);
    if (!result.ok) { const [status, code] = SUBSESSION_DONE_REFUSAL[result.reason]; throw new WebError(status, code); }
    return { task: result.task };
  }

  /** A setting was changed outside the page. */
  settingsChanged(): void {
    if (!this.tornDown) this.publishQuietly({ type: "settings" });
  }

  /** The sub-session table changed: tell the browser (coalesced, SUBSESSION_EVENT_MS). */
  publishSubsessionsChanged(): void {
    if (this.tornDown || this.subsessionTimer) return;
    this.subsessionTimer = setTimeout(() => {
      this.subsessionTimer = undefined;
      if (!this.tornDown) this.publishQuietly({ type: "subsessions" });
    }, SUBSESSION_EVENT_MS);
    this.subsessionTimer.unref?.();
  }

  /** Tomo's home for the Home page: always a valid scene (the last good one, or the starter). */
  home(): WebHome {
    if (!this.homeAccess || this.tornDown) throw new WebError(503, "home_unavailable");
    return this.homeAccess.view();
  }
  /** A picture of the home from an open Home page, for Tomo to look at. */
  homeSnapshot(input: unknown): { accepted: boolean } {
    if (!this.homeAccess || this.tornDown) throw new WebError(503, "home_unavailable");
    return this.homeAccess.snapshot(input);
  }
  /** The Tasks panel's rule: any group, the owner conversation's DM key, never a sub-session's own tasks. */
  mayShowTask(key: string): boolean { return !isTaskSessionKey(key) && this.taskRouter()(key) !== undefined; }

  /**
   * Whose model the browser may switch. The owner's DM, and the owner's spaces:
   * nobody else is in one, only the owner's login reaches it, and the choice
   * is stored under its own key. A group is other people's too (its model is
   * set by the owner's `/model` in the group, or its policy), and a
   * sub-session's is fixed when it starts.
   */
  private maySwitchModel(key: string, owner: boolean): boolean {
    return owner || isSpaceSessionKey(key);
  }

  /** The model a browser session runs on and what it could switch to. Groups read it, never switch it. */
  model(sessionId: string): WebModelView {
    if (!this.models) throw new WebError(503, "service_unavailable");
    const { key, owner } = this.visibleKey(sessionId);
    return { sessionId, writable: this.maySwitchModel(key, owner), ...this.models.view(key) };
  }

  /**
   * Through the shared /model switch. `from` is the model the owner reviewed:
   * another current model refuses (409 model_changed), as does a turn in
   * flight. Nothing persists on a refusal. `model` null, for a space only: follow
   * the default.
   */
  switchModel(sessionId: string, model: string | null, from: string): WebModelChangeResult {
    if (!this.models) throw new WebError(503, "service_unavailable");
    if (this.tornDown) throw new WebError(503, "ingress_closed");
    const { key, owner } = this.visibleKey(sessionId);
    if (!this.maySwitchModel(key, owner)) throw new WebError(403, "owner_dm_only");
    if (model === null && !isSpaceSessionKey(key)) throw new WebError(400, "invalid_model_change");
    const outcome = this.models.switch(key, model, from);
    if (!outcome.ok) throw new WebError(MODEL_REFUSAL_STATUS[outcome.reason], outcome.reason);
    if (outcome.changed) {
      try { this.events.publish({ type: "invalidate", sessionId }); } catch { /* best effort */ }
    }
    return { status: outcome.changed ? "switched" : "unchanged",
      model: { id: outcome.model, label: modelLabel(outcome.model) }, previous: { id: outcome.previous, label: modelLabel(outcome.previous) } };
  }

  /** The voice language and the locales this Mac can transcribe. */
  async voiceSettings(): Promise<WebVoiceSettings> {
    if (!this.voice) throw new WebError(503, "service_unavailable");
    return this.voice.view();
  }

  /** Set config voice.language from the Config tab; used from the next voice message on. */
  async setVoiceLanguage(language: string): Promise<WebVoiceSettings> {
    if (!this.voice) throw new WebError(503, "service_unavailable");
    if (this.tornDown) throw new WebError(503, "ingress_closed");
    const outcome = await this.voice.set(language);
    if (!outcome.ok) throw new WebError(VOICE_REFUSAL_STATUS[outcome.reason], outcome.reason);
    return outcome.settings;
  }

  private setCompactState(state: WebCompactState): void {
    this.compactState = state;
    try { this.events.publish({ type: "compact", request: { ...state } }); } catch { /* best effort */ }
  }

  async send(message: OutgoingMessage): Promise<void> {
    return this.deliver(message, false);
  }

  private async deliver(message: OutgoingMessage, harnessMade: boolean): Promise<void> {
    const requestId = message.chatId;
    const receipt = this.receipts.get(requestId);
    if (this.tornDown || !this.ownerId || !receipt || receipt.settled || !["queued", "running", "failed"].includes(receipt.request.state)) {
      throw markDefiniteFailure(new Error("Web outlet unavailable"));
    }
    const sessionId = receipt.request.sessionId ?? this.ownerId;
    const picture = pictureOf(message);
    const { images, files } = picture ? this.fileAttachment(picture, requestId, receipt.request, harnessMade) : {};
    if (!message.text && !images && !files) return;
    const block: Extract<WebEvent, { type: "block" }> = { type: "block", sessionId,
      requestId, turnId: receipt.request.responseTurnId, id: `${requestId}:${this.blockSeq++}`, text: message.text, at: message.saidAt ?? Date.now(), ...(images ? { images } : {}), ...(files ? { files } : {}) };
    const bytes = Buffer.byteLength(JSON.stringify(block));
    // The rest of the snapshot frame is reserved for receipts and the task
    // panel, whose worst case is fixed, so the snapshot never truncates it.
    if (this.blockBytes + bytes + this.pendingTextBytes + this.reservedTextBytes > SNAPSHOT_MAILBOX_BYTES) {
      this.state(requestId, "failed");
      throw markDefiniteFailure(new Error("Web mailbox full"));
    }
    try { this.events.publish(block); } catch (err) {
      this.state(requestId, "failed");
      throw markDefiniteFailure(err);
    }
    this.blocks.push(block);
    this.blockBytes += bytes;
  }

  /**
   * Copied into the outgoing store and shown by id; the path never reaches the
   * browser. Not shown (private, too large, gone): the attachment is definitely
   * undelivered; the pipeline still sends its caption as text.
   */
  private fileAttachment(picture: string, requestId: string, request: WebRequest, harnessMade: boolean): WebAttachment {
    const sessionId = request.sessionId ?? this.ownerId;
    // The owner's conversation, or a project's: a space that is no project sends no file.
    const space = sessionId === this.ownerId || !sessionId ? undefined : this.spaceFor(sessionId);
    const sessionKey = sessionId === this.ownerId ? this.ownerKey() : space && this.isProject(spaceSessionKey(space.id)) ? spaceSessionKey(space.id) : undefined;
    if (!this.outgoing || !sessionKey) throw markDefiniteFailure(new Error("Web attachments are not supported"));
    try {
      const filed = this.outgoing.file(sessionKey, [requestId, request.responseTurnId ?? ""], picture, { harnessMade });
      if (filed.type === OUTGOING_FILE_TYPE) return { files: [{ id: filed.id, name: filed.name ?? "file", size: filed.size ?? 0 }] };
      return { images: [filed.id] };
    } catch (err) {
      throw markDefiniteFailure(err instanceof OutgoingMediaError ? new Error(`Web attachment refused: ${err.code}`) : err);
    }
  }

  /** Filed as harness-made: `data/voice-replies` is barred for model-named files. */
  async sendVoice(chatId: string, audioPath: string): Promise<void> {
    await this.deliver({ chatId, text: "", photo: audioPath }, true);
  }

  /**
   * The `occurrence`-th (oldest first) of this request's text-only blocks with
   * exactly this text. Text-only on purpose: a block with a picture is split
   * into pieces that do not carry its wire text, and taking back the wrong
   * piece hides a message the owner should see. A superseded block with a
   * picture stays shown beside its replacement (rare).
   */
  async retractBlock(chatId: string, text: string, occurrence: number): Promise<boolean> {
    const wanted = text.trim();
    if (!wanted) return false;
    let at = -1;
    let seen = 0;
    for (let i = 0; i < this.blocks.length; i++) {
      const block = this.blocks[i]!;
      if (block.requestId !== chatId || block.images || block.files || block.text.trim() !== wanted) continue;
      if (seen++ === occurrence) { at = i; break; }
    }
    if (at < 0) return false;
    const [block] = this.blocks.splice(at, 1);
    this.blockBytes = Math.max(0, this.blockBytes - Buffer.byteLength(JSON.stringify(block)));
    try { this.events.publish({ type: "block-retract", sessionId: block!.sessionId, requestId: chatId, id: block!.id }); } catch { /* best effort: a reload no longer has it */ }
    return true;
  }

  /**
   * Delivered on another channel, filed so the web history shows it too. The
   * owner's DM: not judged again, since whether it might be sent was decided
   * before that send, and the copy is of what went out. One of the owner's
   * spaces: what its feed was handed went to no chat, so filing it here is the
   * send, and it is judged like a file the web chat itself sends.
   */
  mirrorMedia(sessionKey: string, ref: string, path: string, opts: { harnessMade?: boolean } = {}): boolean {
    if (this.tornDown || !this.outgoing || !ref) return false;
    const feed = isSpaceSessionKey(sessionKey);
    if (feed ? !this.isOwnersSpace(sessionKey) : sessionKey !== this.ownerKey()) return false;
    try { this.outgoing.file(sessionKey, [ref], path, feed ? opts : { ...opts, delivered: true }); return true; }
    // The reason, never the path: the web history will say this one is no longer available.
    catch (err) { log.info({ reason: err instanceof OutgoingMediaError ? err.code : "error", ...(err instanceof OutgoingMediaError ? {} : { err }) }, "A delivered attachment was not filed for the web view"); return false; }
  }

  /**
   * `messageId` is the request id the message came under. One reaction per
   * message, as on iMessage; kept across restarts, since no transcript records
   * Tomo's reactions.
   */
  async reactToMessage(_chatId: string, messageId: string, reaction: MessageReaction, remove = false): Promise<void> {
    if (this.tornDown || !this.ownerId) throw markDefiniteFailure(new Error("Web outlet unavailable"));
    if (!this.receipts.has(messageId)) throw markDefiniteFailure(new Error("That web message is no longer known; react to a newer one"));
    if (remove ? this.reactions.get(messageId) === undefined : this.reactions.get(messageId) === reaction) return;
    this.reactions.delete(messageId);
    if (!remove) this.reactions.set(messageId, reaction);
    while (this.reactions.size > MAX_WEB_REACTIONS) this.reactions.delete(this.reactions.keys().next().value!);
    this.saveReactions();
    try { this.events.publish({ type: "reaction", sessionId: this.requestSessionId(messageId) ?? this.ownerId, requestId: messageId, reaction: remove ? null : reaction }); }
    catch { /* The snapshot carries it; the page reads it on its next sync. */ }
  }

  /** An unreadable file is not an empty one: it is left alone and reactions stay in memory. */
  private loadReactions(path: string): void {
    let raw: string;
    try { raw = readFileSync(path, "utf8"); } catch (err) {
      if (isEnoent(err)) this.reactionsPath = path;
      else log.warn({ err, path }, "Web reactions file unreadable; Tomo's reactions on web messages are kept in memory only");
      return;
    }
    try {
      const parsed = JSON.parse(raw) as { reactions?: unknown };
      if (!isUnknownArray(parsed.reactions)) throw new Error("no reactions list");
      for (const item of parsed.reactions.slice(-MAX_WEB_REACTIONS)) {
        const [id, reaction] = isUnknownArray(item) ? item : [];
        if (typeof id === "string" && id.length <= 128 && (WEB_REACTIONS as readonly unknown[]).includes(reaction)) this.reactions.set(id, reaction as WebReaction);
      }
      this.reactionsPath = path;
    } catch (err) {
      log.warn({ err, path }, "Web reactions file unparseable; Tomo's reactions on web messages are kept in memory only");
    }
  }

  private saveReactions(): void {
    if (!this.reactionsPath) return;
    try {
      mkdirSync(dirname(this.reactionsPath), { recursive: true, mode: 0o700 });
      writeJsonAtomicSync(this.reactionsPath, { version: 1, reactions: [...this.reactions] }, { mode: 0o600 });
    } catch (err) { log.warn({ err }, "Could not save Tomo's reactions on web messages"); }
  }

  /** `chatId`: the request the turn answers (its reply target), whose session shows the dots. */
  startTyping(chatId: string) {
    const sessionId = this.requestSessionId(chatId);
    if (sessionId) this.events.publish({ type: "typing", sessionId, active: true });
    return () => { if (sessionId) this.events.publish({ type: "typing", sessionId, active: false }); };
  }
  /** Up only once the web process listens with the UI to serve; otherwise rejects with {@link WebNotServing}. */
  async start(): Promise<void> {
    const lifecycle = this.lifecycle;
    try { await lifecycle?.start(); } catch { /* Optional UI cannot fail Agent.start. */ }
    if (!lifecycle?.whenServing || lifecycle.isServing?.() !== false) return;
    const status = lifecycle.status?.();
    throw new WebNotServing(status?.lastError ?? null, status?.targetPort ?? 0, lifecycle.whenServing());
  }
  closeIngestion(): void { this.closed = true; this.voiceAbort.abort(); }
  async quiesce(): Promise<void> { await Promise.allSettled([...this.receiving, ...this.handoffs]); }
  async teardown(): Promise<void> {
    this.tornDown = true;
    this.unsubscribe?.();
    this.tasks.dispose();
    for (const lookup of this.modelLookups.values()) clearTimeout(lookup.timer);
    this.modelLookups.clear();
    clearInterval(this.ownerKeyTimer);
    clearTimeout(this.subsessionTimer);
    this.subsessionTimer = undefined;
    try { await this.lifecycle?.stop(); } catch { /* Optional process cleanup cannot prevent daemon shutdown. */ }
  }
  async stop(): Promise<void> { this.closeIngestion(); await this.quiesce(); await this.teardown(); }

  /** An interrupted request whose text the owner has not dealt with yet. */
  private awaitingOwner(receipt: Receipt): boolean {
    return receipt.request.state === "interrupted" && receipt.request.text !== undefined;
  }
  private interruptedBacklog(): { count: number; bytes: number } {
    let count = 0; let bytes = 0;
    for (const receipt of this.receipts.values()) {
      if (!this.awaitingOwner(receipt)) continue;
      count++; bytes += Buffer.byteLength(JSON.stringify(receipt.request.text));
    }
    return { count, bytes };
  }
  /** Persisted first; the bubble goes, and the request still reads back as interrupted. */
  resolveInterrupted(requestId: string, how: Resolution): WebRequest {
    const receipt = this.receipts.get(requestId);
    if (!receipt || !this.awaitingOwner(receipt)) throw new WebError(404, "not_interrupted");
    try { this.journal?.resolve(requestId, how); } catch { throw new WebError(503, "persist_failed"); }
    this.clearRequestText(receipt);
    this.events.publish({ type: "request", request: { ...receipt.request } });
    return { ...receipt.request };
  }
  /** At least once: a crash before the record repeats the notice on the next start. */
  /** Once per conversation (`chat`: `WEB_CHAT_ID` or a space's key), so each hears only of its own and one that cannot be told holds back no other. */
  announceInterrupted(note: (items: JournalEntry[], chat: string) => boolean): void {
    const byChat = new Map<string, JournalEntry[]>();
    for (const item of this.unnotifiedAtStart.splice(0)) byChat.set(item.chat ?? WEB_CHAT_ID, [...(byChat.get(item.chat ?? WEB_CHAT_ID) ?? []), item]);
    for (const [chat, items] of byChat) {
      // Only once the notice is durably queued; otherwise the next start announces it again.
      if (!note(items, chat)) continue;
      try { this.journal?.markNotified(items.map((e) => e.requestId)); } catch { /* Not recorded: the next start repeats it. */ }
    }
  }
  /** Picks a restart cut off open their question again. That is all the owner needs to see, so neither a bubble nor a notice tells of them. */
  private reopenCutOff(): void {
    if (!this.questions || this.journalUnavailable) return;
    const requestIds = this.questions.reopenUnread([...this.receipts.values()].filter(({ request }) => request.state !== "completed")
      .map(({ digest, request }) => ({ id: request.requestId, refused: request.state === "refused", click: isClick(digest) })));
    const told = this.unnotifiedAtStart.filter((entry) => requestIds.includes(entry.requestId));
    for (const id of requestIds) {
      try { this.resolveInterrupted(id, "dismissed"); } catch { /* Kept as a message the owner can send again. */ }
    }
    for (const entry of told) this.unnotifiedAtStart.splice(this.unnotifiedAtStart.indexOf(entry), 1);
    try { this.journal?.markNotified(told.map((entry) => entry.requestId)); } catch { /* The next start tells of it. */ }
  }
  /** Interrupted requests (this run's restart or earlier ones) still awaiting the owner. */
  interruptedAwaiting(): string[] {
    return [...this.receipts.values()].filter((r) => this.awaitingOwner(r)).map((r) => r.request.requestId);
  }
  /** `interruptedAwaiting`, by the chat each was written in (`WEB_CHAT_ID` or a space's key). */
  interruptedAwaitingByChat(): Map<string, string[]> {
    const byChat = new Map<string, string[]>();
    for (const receipt of this.receipts.values()) {
      if (!this.awaitingOwner(receipt)) continue;
      const chat = receipt.chat ?? WEB_CHAT_ID;
      byChat.set(chat, [...(byChat.get(chat) ?? []), receipt.request.requestId]);
    }
    return byChat;
  }
  /** Interrupted requests whose message the transcript already has (checked at start). */
  markRecorded(requestIds: Iterable<string>): void {
    for (const id of requestIds) {
      try { this.resolveInterrupted(id, "recorded"); } catch { /* Kept: resolved later by the owner. */ }
    }
  }

  private clearRequestText(receipt: Receipt): void {
    if (receipt.request.text !== undefined) this.pendingTextBytes -= heldBytes(receipt.request);
    delete receipt.request.text;
    delete receipt.request.images;
    delete receipt.request.files;
    delete receipt.request.reply;
    if (receipt.request.shelf) { receipt.request.shelf = { ...receipt.request.shelf }; delete receipt.request.shelf.quote; }
  }

  private state(requestId: string, state: WebRequest["state"]): void {
    const receipt = this.receipts.get(requestId);
    if (!receipt) return;
    receipt.request.state = state;
    this.journal?.recordState(requestId, state);
    this.events.publish({ type: "request", request: { ...receipt.request } });
  }
  /** Compactions of `sessionId` seen since this daemon started, oldest first. */
  contextEvents(sessionId: string): WebCompaction[] { return [...(this.compactions.get(sessionId) ?? [])]; }
  /** The browser session id for a daemon session key, or undefined when the browser may not see it. */
  sessionIdFor(key: string): string | undefined { return this.sessionId(key); }
  private sessionId(key: string): string | undefined {
    if (isGroupSessionKey(key)) return webSessionId(key);
    if (isSpaceSessionKey(key)) return spaceIdFromSessionKey(key) !== undefined ? webSessionId(key) : undefined;
    if (!this.owner || !this.ownerId) return;
    const owner = this.owner;
    if (key === ownerSessionKey(owner) || OWNER_CHANNELS.some((ch) =>
      ownerBindings(owner, ch).some((id) => legacySessionKeysForBinding([key], ch, id).length > 0))) return this.ownerId;
  }
  /**
   * The board's send gate, once per send: groups always; a DM only when it is
   * the key `selectOwnerSessionKey` picks now (not every legacy owner key); a
   * `task:` key only when that owner conversation started it. A group's
   * sub-session never.
   */
  private taskRouter(): (key: string) => string | undefined {
    const ownerKey = this.ownerKey();
    const ownerId = this.ownerId;
    return (key) => {
      if (isGroupSessionKey(key)) return webSessionId(key);
      if (isSpaceSessionKey(key)) return spaceIdFromSessionKey(key) !== undefined ? webSessionId(key) : undefined;
      if (isTaskSessionKey(key)) return ownerKey !== undefined && ownerId && this.ownsSubsession(ownerKey, key) ? webSessionId(key) : undefined;
      return ownerKey !== undefined && key === ownerKey && ownerId ? ownerId : undefined;
    };
  }
  /** Cached: a task never changes who started it. "Cannot be read" is not cached and shows nothing. */
  private ownsSubsession(ownerKey: string, key: string): boolean {
    const id = taskIdFromSessionKey(key);
    if (!id || !this.subsessionAccess?.owns) return false;
    const known = this.subsessionOwned.get(key);
    if (known && known.ownerKey === ownerKey) return known.owned;
    let owned: boolean | undefined;
    try { owned = this.subsessionAccess.owns(id, ownerKey); } catch { owned = undefined; }
    if (owned === undefined) return false;
    // Only the answers for keys the board still has are kept, so there are never fewer kept than a send
    // asks for (a cap would have a larger board re-read the table for every key, on every send).
    if (this.subsessionOwned.size >= this.subsessionOwnedTidyAt) {
      for (const old of [...this.subsessionOwned.keys()]) if (!this.tasks.hasSlot(old)) this.subsessionOwned.delete(old);
      this.subsessionOwnedTidyAt = Math.max(SUBSESSION_OWNED_TIDY, this.subsessionOwned.size * 2);
    }
    this.subsessionOwned.set(key, { ownerKey, owned });
    return owned;
  }
  /**
   * Subagents' models come from meta.json, else their transcript; retried after
   * MODEL_RETRY_DELAYS_MS, then given up for this run. Per run, so a resumed
   * subagent is looked up afresh. Retries stop once the task leaves the panel.
   */
  private lookUpModels(key: string, tasks: WatchTask[]): void {
    if (!this.taskModel) return;
    // Drop lookups for tasks the board no longer holds (left the panel).
    for (const [id, lookup] of this.modelLookups) {
      if (!this.tasks.holds(lookup.key, lookup.taskId)) { clearTimeout(lookup.timer); this.modelLookups.delete(id); }
    }
    for (const task of tasks) {
      if (task.taskType !== "local_agent" || this.tasks.hasModel(key, task.taskId)) continue;
      const id = `${key}\0${task.taskId}`;
      const existing = this.modelLookups.get(id);
      if (existing && existing.runId === task.runId) continue;
      if (existing) clearTimeout(existing.timer); // a new run: look again
      const lookup = { key, taskId: task.taskId, runId: task.runId, attempt: 0, timer: undefined as ReturnType<typeof setTimeout> | undefined };
      this.modelLookups.set(id, lookup);
      const attempt = () => {
        lookup.timer = undefined;
        void this.taskModel!(key, task.taskId).then((model) => {
          if (this.modelLookups.get(id) !== lookup || this.tornDown) return;
          // A short task may have ended meanwhile; it still gets its badge
          // while the panel keeps it. Once it left the panel, stop.
          if (!this.tasks.holds(key, task.taskId)) { this.modelLookups.delete(id); return; }
          if (model) { this.tasks.setModel(key, task.taskId, model); this.modelLookups.delete(id); return; }
          const delay = MODEL_RETRY_DELAYS_MS[lookup.attempt++];
          if (delay !== undefined) { lookup.timer = setTimeout(attempt, delay); lookup.timer.unref?.(); }
        }, () => {});
      };
      attempt();
    }
  }

  /** Every owner-bound or group key is recorded; the gate decides what is shown. */
  private observeTasks(key: string, event: Extract<WatchEvent, { type: "tasks" }>): void {
    this.tasks.apply(key, event.tasks, event.ended);
    this.lookUpModels(key, event.tasks);
    // The owner rule can change with no task event: re-run the gate while the
    // board holds a DM's tasks, so a DM that stops being the owner's is withdrawn.
    if (!isGroupSessionKey(key) && !this.ownerKeyTimer) {
      this.ownerKeyTimer = setInterval(() => {
        this.tasks.publish();
        if (!this.tasks.holdsAny((slot) => !isGroupSessionKey(slot))) {
          clearInterval(this.ownerKeyTimer);
          this.ownerKeyTimer = undefined;
        }
      }, OWNER_KEY_CHECK_MS);
      this.ownerKeyTimer.unref?.();
    }
  }
  private observe(event: WatchEvent): void {
    // Session-less: a run changes the job's next / last run. Carries nothing.
    if (event.type === "cron.fired" || event.type === "cron.done") { this.events.publish({ type: "cron" }); return; }
    if (event.type === "sdk") { this.observeSignal(event.sessionKey, event.signal); return; }
    if (!("sessionKey" in event) || !event.sessionKey) return;
    // A sub-session's turn starting or ending changes only its "working" mark in the rail.
    if (isTaskSessionKey(event.sessionKey)) {
      if (event.type === "turn.start" || event.type === "turn.end") this.publishSubsessionsChanged();
      // Its own subagents and background commands: on the board like any session's, shown only for the owner's own tasks (taskRouter).
      else if (event.type === "tasks") this.observeTasks(event.sessionKey, event);
      return;
    }
    const sessionId = this.sessionId(event.sessionKey);
    if (sessionId) this.observeSession(sessionId, event.sessionKey, event);
  }

  /** An event of a session the page shows (the owner's DM, a group, a space). */
  private observeSession(sessionId: string, sessionKey: string, event: WatchEvent): void {
    switch (event.type) {
      case "turn.join": this.joinTurn(event); break;
      case "turn.handoff": {
        const receipt = this.receipts.get(event.requestId);
        if (receipt && !receipt.settled) { receipt.request.handedOff = true; this.state(event.requestId, "running"); }
        break;
      }
      case "turn.requeue": {
        const receipt = this.receipts.get(event.requestId);
        if (receipt && !receipt.settled) this.state(event.requestId, "queued");
        break;
      }
      // A read receipt changes no state and is not journaled. Owner only:
      // web requests only ever run there.
      case "read": if (sessionId === this.ownerId) this.markRead(event.requestIds); break;
      case "turn.start":
        // A new turn makes the last one's suggestion stale.
        this.publishQuietly({ type: "turn", sessionId, status: null });
        this.setSuggestion(sessionId, null);
        if (event.requestId && this.receipts.has(event.requestId)) this.state(event.requestId, "running");
        if (isGroupSessionKey(sessionKey)) this.countGroupTurn(sessionId, 1);
        break;
      case "turn.end":
        if (event.requestId) this.endTurn(sessionId, event.requestId, event);
        if (isGroupSessionKey(sessionKey)) this.countGroupTurn(sessionId, -1);
        break;
      case "compact": this.recordCompaction(sessionId, event); break;
      case "transcript":
      case "turn.stats": this.events.publish({ type: "invalidate", sessionId }); break;
      case "tasks": this.observeTasks(sessionKey, event); break;
      case "tool.start":
      case "tool.end":
        // A subagent's calls are its own task's: they would stand in for the call that started it.
        if (!event.agent) this.publishTool(sessionId, event);
        break;
      case "tool.pictures": this.events.publish({ type: "tool-pictures", sessionId, toolUseId: event.toolUseId.slice(0, 128) }); break;
      default: break;
    }
  }

  /** A steer runs as a turn inside the one it joins: the group shows as working until the last of them ends. */
  private countGroupTurn(sessionId: string, step: 1 | -1): void {
    const before = this.groupTurns.get(sessionId) ?? 0;
    const after = Math.max(0, before + step);
    if (after) this.groupTurns.set(sessionId, after); else this.groupTurns.delete(sessionId);
    if ((before > 0) !== (after > 0)) this.publishQuietly({ type: "typing", sessionId, active: after > 0 });
  }

  private joinTurn(event: Extract<WatchEvent, { type: "turn.join" }>): void {
    const receipt = this.receipts.get(event.requestId);
    if (!receipt) return;
    receipt.request.responseTurnId = event.turnId; receipt.request.joined = true;
    if (event.echoed) receipt.taken = true;
    this.state(event.requestId, "running");
  }

  private markRead(requestIds: readonly string[]): void {
    for (const requestId of requestIds) {
      const receipt = this.receipts.get(requestId);
      if (!receipt || receipt.request.read) continue;
      receipt.request.read = true;
      this.events.publish({ type: "request", request: { ...receipt.request } });
    }
  }

  private endTurn(sessionId: string, requestId: string, event: Extract<WatchEvent, { type: "turn.end" }>): void {
    // Cut short after the SDK had it: "may have run", not "failed", which
    // invites a double run. Unless the model provably took it in (echoed or
    // read; an assumed join is no proof): then it was received.
    const receipt = this.receipts.get(requestId);
    const taken = receipt?.taken === true || receipt?.request.read === true;
    if (event.uncertain && !(event.ok && taken)) this.state(requestId, "unknown");
    else if (this.request(requestId).state !== "failed") this.state(requestId, event.ok ? "completed" : "failed");
    if (receipt) { receipt.settled = true; this.clearRequestText(receipt); }
    this.blocks = this.blocks.filter((block) => block.requestId !== requestId);
    this.blockBytes = this.blocks.reduce((sum, block) => sum + Buffer.byteLength(JSON.stringify(block)), 0);
    this.events.publish({ type: "invalidate", sessionId });
  }

  /** A conversation got a record no turn of its own announces (what the main conversation left a project, a harness notice): an open page reads its history again. */
  historyChanged(sessionKey: string): void {
    try { this.events.publish({ type: "invalidate", sessionId: webSessionId(sessionKey) }); } catch { /* best effort: a reload shows it */ }
  }

  /** The last 50 per session, for the last 256 sessions. */
  private recordCompaction(sessionId: string, event: Extract<WatchEvent, { type: "compact" }>): void {
    const list = this.compactions.get(sessionId) ?? [];
    list.push({ timestamp: event.ts, ...(event.preTokens !== undefined ? { preTokens: event.preTokens } : {}),
      ...(event.postTokens !== undefined ? { postTokens: event.postTokens } : {}) });
    if (list.length > 50) list.shift();
    if (!this.compactions.has(sessionId) && this.compactions.size >= 256) this.compactions.delete(this.compactions.keys().next().value!);
    this.compactions.set(sessionId, list);
    this.events.publish({ type: "invalidate", sessionId });
  }

  /** A tool call's start or end; its title only for the owner's own conversation. */
  private publishTool(sessionId: string, event: Extract<WatchEvent, { type: "tool.start" | "tool.end" }>): void {
    this.events.publish({ type: "tool", sessionId, tool: event.tool.slice(0, 128),
      ...(event.toolUseId ? { toolUseId: event.toolUseId.slice(0, 128) } : {}),
      state: event.type === "tool.start" ? "started" : event.ok ? "completed" : "failed",
      ...(event.type === "tool.start" && event.title && sessionId === this.ownerId ? { title: event.title } : {}) });
  }
}

const SPACE_ERROR_STATUS: Readonly<Record<SpaceErrorCode, number>> = {
  space_not_found: 404, space_title_invalid: 400, space_icon_invalid: 400, space_limit: 409, space_instructions_too_large: 413, space_changed: 409, space_store_unreadable: 503, space_has_tasks: 409,
};

/** The store's refusals as the page reads them. */
function spaceCall<T>(fn: () => T): T {
  try { return fn(); } catch (err) {
    if (err instanceof SpaceError) throw new WebError(SPACE_ERROR_STATUS[err.code], err.code, err.detail);
    throw err;
  }
}
