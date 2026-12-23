import { ownerLocale, ownerT, type Locale, type OwnerT, type OwnerText } from "../i18n/index.js";
import { randomInt, randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join, normalize } from "node:path";
import type { Channel, IncomingMessage } from "../channels/types.js";
import { isEnoent } from "../fs-utils.js";
import { log } from "../logger.js";
import { expandTilde } from "../agent/bash-write-targets.js";
import { kernelRealPath } from "../agent/bash-sandbox.js";
import type { BarredGroupAccess } from "./group-policy.js";
import { scrubKnownSecrets } from "../credentials/redactor.js";
import { isRecord } from "../is-record.js";
import { scrubSecretValues } from "../redact.js";
import { isGroupSessionKey, normalizeImessageHandle, rawSessionKey } from "../sessions/keys.js";
import { errorMessage } from "../error-text.js";

/**
 * `request_permission`: a sandboxed group turn asks the owner for one more path
 * (or a held action), answered Allow once / Always allow / Deny. Asynchronous:
 * the tool returns `pending`, and the session later gets a
 * `<tomo-event type="permission">` turn. Nothing waits on the owner.
 *
 * The request is shown in full only where the owner alone reads it (private
 * chat, web card). The group gets one line with the code and the kind, never
 * a path, reason or text ({@link permissionGroupText}); when the owner cannot
 * be shown the request at all, nothing is posted and it is denied.
 *
 * Only the owner answers: on the card, or with one approval word
 * ({@link parseApprovalWord}) sent as a real reply to one of the request's two
 * messages, matched by provider id and unedited parent text. The first answer
 * counts; anything else goes on as an ordinary message.
 *
 * Allow once lives in memory, bound to one turn ({@link OnceGrant}) and to the
 * file tools, never a Bash profile. Always allow is written to config.json
 * (`persistAlways`) and the live config, revoked by grant id. Pending requests
 * are in memory: after a restart `reconcileAfterRestart` records them denied.
 */

export type PermissionAccess = "read" | "write";
export type PermissionDecision = "once" | "always" | "deny";
type PermissionOutcome = "allowed_once" | "allowed_always" | "denied" | "timed_out";
export type DecisionChannel = "web" | "imessage" | "telegram";

const PERMISSION_REQUEST_TIMEOUT_MS = 5 * 60_000;
export const MAX_REASON_LENGTH = 300;
/** Longer than this, an action is not put to the owner at all. (A chat message shows only its start; the web card has it whole.) */
const MAX_SUMMARY_LENGTH = 2_500;
/** Members choose the group's title: one line of it, no more. */
const MAX_GROUP_TITLE = 80;
/** In UTF-8 bytes: every open request rides in one web event (256 KiB cap), so several must fit. */
const MAX_ACTION_DETAIL_BYTES = 24_000;
/** All open action details together, serialized: well inside the web event's 256 KiB. */
const MAX_OPEN_DETAIL_BYTES = 160_000;

/** A detail's size as the web event carries it (JSON-escaped, UTF-8). */
function detailBytes(detail: string | undefined): number {
  return detail ? Buffer.byteLength(JSON.stringify(detail), "utf8") : 0;
}
/** A reply to one chunk cannot authorize the rest, so a request is one message. Both providers accept this many code units. */
const MAX_PROMPT_LENGTH = 4_000;
/** How recent a sandboxed call must be to be shown as the request's trigger. */
const TRIGGER_WINDOW_MS = 10 * 60_000;
const MAX_TRIGGER_LENGTH = 2000;
/** Closed codes remembered, so a late reply is told rather than passed on. */
const MAX_CLOSED = 64;
/** Where a request is posted and a reply read. The web UI answers through its card. */
const CHAT_CHANNELS: readonly string[] = ["imessage", "telegram"];
/** How long a reply waits for a request still being posted to its chat. */
const POST_WAIT_MS = 5_000;
const MAX_OPEN_PER_GROUP = 3;
/** Unambiguous letters and digits: no I/O/0/1, so a code reads back right. */
const CODE_LETTERS = "ABCDEFGHJKLMNPQRSTUVWXYZ";
const CODE_DIGITS = "23456789";

/** The owner's one-word answers, after {@link normalizeAnswer}. */
const APPROVAL_WORDS: Record<PermissionDecision, readonly string[]> = {
  once: ["可", "可以", "行", "好", "好的", "允许", "同意", "批准", "ok", "okay", "yes", "y", "allow", "/allow", "👍", "1"],
  always: ["永久", "永久允许", "总是允许", "始终允许", "一直允许", "always", "2"],
  deny: ["不", "不行", "不可以", "不要", "拒绝", "no", "n", "deny", "/deny", "👎", "3"],
};

function normalizeAnswer(text: string): string {
  return text.trim().toLowerCase().replace(/[\s。.!！~～,，]+$/u, "").replace(/\s+/g, " ");
}

/** The decision one simple word stands for, or undefined when `text` is not one. */
export function parseApprovalWord(text: string): PermissionDecision | undefined {
  const word = normalizeAnswer(text);
  for (const decision of ["once", "always", "deny"] as const) {
    if (APPROVAL_WORDS[decision].includes(word)) return decision;
  }
  return undefined;
}

/** What the owner is shown about a request: the web card and the message in their private chat. Never the group. */
export interface PermissionRequestView {
  id: string;
  code: string;
  /** The group's title, or its key when it has none. */
  group: string;
  /** The path as the harness resolved it (the real path), not as written. */
  path: string;
  access: PermissionAccess;
  /** Written by the agent: shown as its own account, never as fact. */
  reason: string;
  /** The last sandboxed call of the turn, when there is a recent one; for an action, what it would do in full. */
  command?: string;
  expiresAt: number;
  /** An action request: a tool call the turn may not make itself, described by the harness. `path` is empty; allowed once only. */
  action?: { tool: string; summary: string };
}

interface PendingRequest extends PermissionRequestView {
  groupKey: string;
  otherGroups?: readonly string[];
  sessionKey: string;
  /** An action request's call, run with the owner's leave when they allow it; its text is the result the session is told. */
  run?: () => Promise<string>;
  /** The messages it was posted as: the full one in the owner's private chat, the line in the group. A reply must thread onto one of them. */
  posts: Post[];
}

interface Post {
  channel: string;
  chatId: string;
  /** Provider ids of what went out; empty while it is being sent, and when the provider gave none. */
  ids: string[];
  /** Exactly the text handed to the channel. Kept only while live, not in the ledger. */
  prompt?: string;
  /** The channel it went out on, for its cached view of the message. Live requests only. */
  via?: Channel;
}

/**
 * One name for a chat however the provider spells it: a private iMessage chat
 * is sent to by its handle and answered from its chat GUID. Groups stay exact.
 */
function chatKey(channelName: string, chatId: string): string {
  const id = channelName === "imessage" && !isGroupSessionKey(rawSessionKey("imessage", chatId)) ? normalizeImessageHandle(chatId) : chatId;
  return `${channelName}\0${id}`;
}

/**
 * Bound to exactly one turn: the one that delivers the answer to the
 * requesting session (`notifySession`'s `onTurnBegin`). It applies only while
 * that turn is the only one live on the session (a call cannot be attributed
 * among concurrent turns, so concurrency fails closed) and is dropped when it
 * ends, or when it has not begun within the request timeout.
 */
interface OnceGrant {
  groupKey: string;
  path: string;
  access: PermissionAccess;
  turn: number | null;
  bindBy: number;
}

export interface PermissionRequestInput {
  /** The session the tool was called on (where the answer is delivered). */
  sessionKey: string;
  /** The group the turn is scoped to (equal to `sessionKey` for a group session). */
  groupKey: string;
  path: string;
  access: PermissionAccess;
  reason: string;
}

export interface PermissionActionInput {
  /** The session the tool was called on (where the result is delivered). */
  sessionKey: string;
  /** The group the turn is scoped to. */
  groupKey: string;
  /** The other groups with a part in the turn. With any, no group is told: the request cannot be said to be one group's. */
  otherGroups?: readonly string[];
  /** The tool the turn called. */
  tool: string;
  /** One line, in the owner's language, built by the harness from the call: what allowing it would do. */
  summary: string;
  /** What it would do in full (the brief, the text), for the card. */
  detail?: string;
  /** The call, run with the owner's leave; resolves to the result text the session is told. */
  run: () => Promise<string>;
}

export type PermissionRequestResult =
  | { status: "pending"; id: string; code: string; path: string; expiresAt: number; note?: string }
  | { status: "already_allowed"; path: string }
  | { status: "denied"; reason: string; path?: string };

export type DecideResult =
  | { ok: true; outcome: Exclude<PermissionOutcome, "timed_out">; grantId?: string }
  | { ok: false; status: 409 | 410 | 503; code: string };

/** Judges a resolved path for a group: already reachable, never grantable, or askable. */
export type PermissionAssessment = { verdict: "allowed" } | { verdict: "never"; reason: string } | { verdict: "ask" };

export interface PermissionBrokerDeps {
  ledger: PermissionLedger;
  workspaceDir: string;
  assess(groupKey: string, sessionKey: string, path: string, access: PermissionAccess): PermissionAssessment;
  /** The group's own chat, which gets the one line; undefined when it cannot be reached. */
  groupChat(groupKey: string): { channel: Channel; chatId: string } | undefined;
  /** The owner's own private chat, strictly (never a fallback to somebody else's), where the full request goes. */
  ownerChat(): { channel: Channel; chatId: string } | undefined;
  /** The web card, when the web UI is up. */
  card(): { publish(requests: PermissionRequestView[]): void } | undefined;
  isOwnerSender(channelName: string, senderId: string | undefined): boolean;
  /** Always allow: write the grant to config (file and live), recorded under `grant.id`. False when it could not be written. */
  persistAlways(groupKey: string, access: PermissionAccess, path: string, grant: { id: string; requestId: string }): boolean;
  /** A grant id no group's config uses yet. */
  newGrantId(): string;
  /** Where a grant id points, from config. */
  findGrant(grantId: string): { groupKey: string; path: string } | undefined;
  /** The grant id a request's Always allow was saved under, if config has one. */
  grantForRequest(requestId: string): string | undefined;
  /** Take a permanent grant back (file and live). False when it could not be written. */
  revokeAlways(groupKey: string, path: string): boolean;
  /** `onTurnBegin` gets the id of the turn that carries the answer. `otherGroups`: it is theirs too (PermissionActionInput). */
  notifySession(sessionKey: string, groupKey: string, outcome: PermissionOutcome, body: string, onTurnBegin?: (turnId: number) => void, otherGroups?: readonly string[]): void;
  liveTurnIds(sessionKey: string): readonly number[];
  isTurnLive(id: number): boolean;
  groupTitle(groupKey: string): string | undefined;
  now?: () => number;
  timeoutMs?: number;
}

/** Append-only record of every request, answer and revocation. */
export class PermissionLedger {
  constructor(readonly path: string) {}

  append(record: Record<string, unknown>): void {
    try {
      mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
      appendFileSync(this.path, `${JSON.stringify({ ts: new Date().toISOString(), ...record })}\n`, { mode: 0o600 });
    } catch (err) {
      log.warn({ err }, "Could not append to the permission ledger");
    }
  }

  /**
   * Oldest first; unreadable lines skipped. Empty also when unreadable: safe,
   * since the ledger is only appended to, never rewritten from this; a restart
   * then leaves the last run's open requests unreported.
   */
  read(): Record<string, unknown>[] {
    let text: string;
    try {
      text = readFileSync(this.path, "utf8");
    } catch (err) {
      if (!isEnoent(err)) log.warn({ err, file: this.path }, "Could not read the permission request ledger; requests the last run left open are not reported");
      return [];
    }
    const out: Record<string, unknown>[] = [];
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      try { out.push(JSON.parse(line) as Record<string, unknown>); } catch { /* a torn line */ }
    }
    return out;
  }
}

/** The ledger's location under Tomo's home. */
export function permissionLedgerPath(tomoHome: string): string {
  return join(tomoHome, "data", "permissions", "group-requests.jsonl");
}

/** `~` expanded, relative to the workspace, resolved as the kernel sees it (missing tail kept). Null for `..`, a dangling link, a loop. */
function resolveRequestedPath(p: string, workspaceDir: string): string | null {
  const trimmed = p.trim();
  if (!trimmed || trimmed.includes("\0")) return null;
  const expanded = expandTilde(trimmed);
  if (expanded.split("/").includes("..")) return null;
  const absolute = normalize(isAbsolute(expanded) ? expanded : join(workspaceDir, expanded));
  const real = kernelRealPath(absolute.length > 1 ? absolute.replace(/\/+$/, "") : absolute);
  return real;
}

function accessWords(t: OwnerT<"permissions">, access: PermissionAccess): OwnerText {
  return access === "write" ? t("access.write") : t("access.read");
}

export type PermissionActionKind = "spawnTask" | "memoryWrite" | "memoryMove";

// i18n-dynamic: permissions:action.spawnTask
// i18n-dynamic: permissions:action.memoryWrite
// i18n-dynamic: permissions:action.memoryMove
/** An action request's one-line summary, in the owner's language: what allowing it would do. */
export function permissionActionSummary(kind: PermissionActionKind, vars: Record<string, string>): string {
  const t = ownerT("permissions");
  return String(t(`action.${kind}`, vars));
}

/** The trimmed text of a message that could be an answer: one short word, no reaction, nothing attached. */
function answerText(message: IncomingMessage): string | undefined {
  if (message.rawText === undefined || message.isReaction) return undefined;
  // An answer is a word, nothing else: a captioned photo or file is an ordinary message.
  if (message.attachmentCount || message.images?.length || message.documents?.length) return undefined;
  const text = message.rawText.trim();
  return text.length > 24 ? undefined : text;
}

/** Normalize transport differences only. The stored prompt, action and grant path stay untouched. */
function normalizePrompt(text: string): string {
  return text.replace(/\r\n/g, "\n").replace(/\s/gu, " ").replace(/[\p{Cc}\p{Cf}]/gu, "")
    .normalize("NFC").trim().replace(/ +/g, " ");
}

function samePrompt(expected: string | undefined | null, received: string | undefined | null): boolean {
  return !!expected && !!received && normalizePrompt(expected) === normalizePrompt(received);
}

// Log only the differing span of the pre-normalization strings. Scrub the entire
// inputs before slicing (even a shared prefix can be part of a credential).
function promptDiff(expected: string, received: string) {
  const left = scrubSecretValues(expected);
  const right = scrubSecretValues(received);
  let start = 0, end = 0;
  const limit = Math.min(left.length, right.length);
  while (start < limit && left[start] === right[start]) start++;
  while (end < limit - start && left[left.length - end - 1] === right[right.length - end - 1]) end++;
  const escaped = (value: string) => JSON.stringify(value.slice(start, value.length - end))
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, (ch) => "\\u{" + ch.codePointAt(0)!.toString(16) + "}");
  return { offset: start, expected: escaped(left), received: escaped(right) };
}

/** The first `max` code units of `text`, cut between characters (never inside a surrogate pair). */
function cutTo(text: string, max: number): string {
  let end = Math.max(0, max);
  if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1] ?? "")) end--;
  return text.slice(0, end);
}

/** The full request, for the owner's private chat, in their language (default: config `locale`). */
export function permissionOwnerText(view: PermissionRequestView, minutes: number, locale: Locale = ownerLocale()): OwnerText {
  const t = ownerT("permissions", locale);
  const group = oneLine(view.group, MAX_GROUP_TITLE);
  if (!view.action) return t("owner", { code: view.code, group, access: accessWords(t, view.access), path: view.path, reason: view.reason, minutes });
  const { summary } = view.action;
  const text = (excerpt: string) => t("ownerAction", { code: view.code, group, summary, excerpt, minutes });
  if (!view.command) return text("");
  const whole = text(`\n${view.command}`);
  if (whole.length <= MAX_PROMPT_LENGTH) return whole;
  // As much of the call as one message holds; the web card has it whole.
  const mark = `… ${t("truncated")}`;
  const room = MAX_PROMPT_LENGTH - text(`\n${mark}`).length;
  return text(`\n${cutTo(view.command, room)}${mark}`);
}

/** The kind of thing a held call does, in words that say nothing about this one. */
function kindWords(t: OwnerT<"permissions">, tool: string): OwnerText {
  if (tool === "task_spawn") return t("kind.spawnTask");
  if (tool.startsWith("task_")) return t("kind.task");
  if (tool.startsWith("memory_")) return t("kind.memory");
  return t("kind.other");
}

/**
 * Takes only the kind and the code from the request, so a path, title, reason
 * or text cannot get in. `onWeb`: the owner has only the web card.
 */
export function permissionGroupText(request: { code: string; access: PermissionAccess; tool?: string; onWeb?: boolean }, minutes: number, locale: Locale = ownerLocale()): OwnerText {
  const t = ownerT("permissions", locale);
  const what = request.tool !== undefined ? kindWords(t, request.tool) : request.access === "write" ? t("kind.write") : t("kind.read");
  const details = request.onWeb ? t("detailsOnWeb") : "";
  return request.tool !== undefined
    ? t("groupAction", { code: request.code, what, details, minutes })
    : t("group", { code: request.code, what, details, minutes });
}

function oneLine(s: string, max: number): string {
  return s.replace(/\p{C}+/gu, " ").replace(/\s+/g, " ").trim().slice(0, max);
}

/** `replyable`: it went out, with an id a reply can thread onto; `sent`: it went out without one. */
type PostResult = "replyable" | "sent" | "failed";

/** Told to the session when the request was shown to nobody. */
const UNREACHABLE = "The owner could not be reached privately (no private chat with them works right now, and the web UI is down), so nothing was asked. The request was not posted in the group either: its details are for the owner only.";

export class PermissionBroker {
  private readonly pending = new Map<string, PendingRequest>(); // by request id
  private readonly closed: PendingRequest[] = [];
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>(); // by request id
  private grants: OnceGrant[] = [];
  private readonly lastCall = new Map<string, { text: string; at: number }>();
  /** Requests being posted, by channel and chat: a reply that overtakes its send's answer waits for them. */
  private readonly posting = new Map<string, Set<Promise<PostResult>>>();
  // Ids of posted prompts, for edit and unsend protection: kept longer than the
  // bounded late-reply buffer (`closed`). No prompt bodies.
  private readonly protectedIds = new Set<string>();
  /** Outgoing echoes can arrive before send() returns its id. Cleared after the last send in that chat. */
  private readonly observations = new Map<string, Map<string, string | null>>();
  private readonly now: () => number;
  private readonly timeoutMs: number;

  constructor(private readonly deps: PermissionBrokerDeps) {
    this.now = deps.now ?? Date.now;
    this.timeoutMs = deps.timeoutMs ?? PERMISSION_REQUEST_TIMEOUT_MS;
    // Before any channel starts: a reply to a request the last run posted
    // (answered, expired or left open) is told it is closed, never passed on.
    const history = requestsFromLedger(deps.ledger.read());
    for (const request of history) for (const post of request.posts) this.protect(post);
    for (const request of history.slice(-MAX_CLOSED)) {
      if (request.posts.length > 0) this.closed.push(request);
    }
  }

  shutdown(): void {
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
  }

  /** Every open request, oldest first: what the web card shows. */
  views(): PermissionRequestView[] {
    return [...this.pending.values()].sort((a, b) => a.expiresAt - b.expiresAt).map(viewOf);
  }

  /** The last sandboxed Bash command or refused file-tool call of a session, shown on the card as the trigger. */
  noteCall(sessionKey: string, text: string): void {
    this.lastCall.set(sessionKey, { text: scrubKnownSecrets(text).slice(0, MAX_TRIGGER_LENGTH), at: this.now() });
  }

  async request(input: PermissionRequestInput): Promise<PermissionRequestResult> {
    const path = resolveRequestedPath(input.path, this.deps.workspaceDir);
    if (path === null) return { status: "denied", reason: `${input.path} cannot be resolved to a real path (no \`..\`, no dangling links). Ask for an absolute path.` };
    const assessment = this.deps.assess(input.groupKey, input.sessionKey, path, input.access);
    if (assessment.verdict === "allowed") return { status: "already_allowed", path };
    if (assessment.verdict === "never") return { status: "denied", path, reason: `${assessment.reason}. This is never granted to a group; do not ask again.` };
    const open = [...this.pending.values()].filter((r) => groupsOf(r).includes(input.groupKey));
    // One open request per path: two grants for one path are one config entry, revoked together.
    const same = open.find((r) => r.path === path);
    if (same) return { status: "denied", path, reason: `This exact request is already open (${same.code}). Wait for its answer before asking again.` };
    if (open.length >= MAX_OPEN_PER_GROUP) return { status: "denied", path, reason: `This group already has ${open.length} requests open. Wait for an answer before asking again.` };
    const card = this.deps.card();
    if (!this.ownerChat() && !card) return { status: "denied", path, reason: UNREACHABLE };

    const trigger = this.lastCall.get(input.sessionKey);
    const request: PendingRequest = {
      id: randomUUID(),
      code: this.newCode(),
      group: this.deps.groupTitle(input.groupKey) || input.groupKey,
      path,
      access: input.access,
      reason: oneLine(input.reason, MAX_REASON_LENGTH),
      ...(trigger && this.now() - trigger.at <= TRIGGER_WINDOW_MS ? { command: trigger.text } : {}),
      expiresAt: this.now() + this.timeoutMs,
      groupKey: input.groupKey,
      sessionKey: input.sessionKey,
      posts: [],
    };
    return this.open(request, card);
  }

  /** The owner's private chat, when it is one they can reply in. */
  private ownerChat(): { channel: Channel; chatId: string } | undefined {
    const chat = this.deps.ownerChat();
    return chat && CHAT_CHANNELS.includes(chat.channel.name) ? chat : undefined;
  }

  /** Opens `request`: the timer, the ledger, the card, the full message to the owner, and the line in the group. */
  private async open(request: PendingRequest, card: unknown): Promise<PermissionRequestResult> {
    const path = request.path;
    this.pending.set(request.id, request);
    const timer = setTimeout(() => this.expire(request.id), this.timeoutMs);
    timer.unref?.();
    this.timers.set(request.id, timer);
    this.deps.ledger.append({ event: "requested", id: request.id, code: request.code, groupKey: request.groupKey,
      sessionKey: request.sessionKey, path, access: request.access, reason: request.reason, ...(request.otherGroups ? { otherGroups: request.otherGroups } : {}), ...(request.action ? { action: request.action } : {}) });
    const onCard = this.publish() && !!card;
    const undelivered = (reason: string): PermissionRequestResult => {
      this.close(request);
      // Ended in the ledger too, or the next start would report it as lost to a restart.
      this.deps.ledger.append({ event: "decided", id: request.id, code: request.code, groupKey: request.groupKey, path,
        access: request.access, outcome: "denied", reason: "not_delivered" });
      return { status: "denied", ...(request.action ? {} : { path }), reason };
    };

    // First where the owner alone reads it. Only once they can read the whole
    // request somewhere does the group's line go out.
    const minutes = Math.round(this.timeoutMs / 60_000);
    const owner = this.ownerChat();
    const inPrivate: PostResult = owner ? await this.post(owner, request, permissionOwnerText(viewOf(request), minutes)) : "failed";
    if (inPrivate === "failed" && !onCard && this.pending.has(request.id)) return undelivered(UNREACHABLE);
    const group = this.pending.has(request.id) && !request.otherGroups ? this.deps.groupChat(request.groupKey) : undefined;
    const inGroup: PostResult = group && CHAT_CHANNELS.includes(group.channel.name)
      ? await this.post(group, request, permissionGroupText({ code: request.code, access: request.access,
        ...(request.action ? { tool: request.action.tool } : {}), onWeb: inPrivate === "failed" }, minutes))
      : "failed";

    let note: string | undefined;
    if (inPrivate !== "replyable" && inGroup !== "replyable") {
      // Nothing the owner could answer it through.
      if (!onCard && this.pending.has(request.id)) {
        const closed = undelivered("The owner was sent the request, but this channel gives no message id, so a reply to it could not be matched, and the web UI is down. It is closed and nothing was done.");
        // What did go out asks for a reply nothing can match: say it is over.
        if (owner) await this.say(owner.channel, owner.chatId, ownerT("permissions")("unanswerable", { code: request.code }));
        if (group && inGroup === "sent") await this.say(group.channel, group.chatId, ownerT("permissions")("unanswerable", { code: request.code }));
        return closed;
      }
      note = "The request could not be posted as a message the owner can reply to; it is waiting in the web UI.";
    }
    // Ended (answered on the card, or timed out) while the post was going out: the outcome is already on its way.
    if (!this.pending.has(request.id)) note = "This request has already ended while it was being posted; how it ended arrives as a <tomo-event type=\"permission\">.";
    return { status: "pending", id: request.id, code: request.code, path, expiresAt: request.expiresAt, ...(note ? { note } : {}) };
  }

  /**
   * A tool call a group turn may not make itself (a task, a memory write
   * outside its folder), put to the owner like a path. Allowed ("always" counts
   * as once), the harness runs `run` and tells the session; otherwise nothing runs.
   */
  async requestAction(input: PermissionActionInput): Promise<PermissionRequestResult> {
    // What is shown (in the owner's private chat and on the card) has known secrets masked first, and is measured as shown.
    const shownSummary = scrubKnownSecrets(input.summary);
    const detail = input.detail ? scrubKnownSecrets(input.detail) : undefined;
    // Never cut what the owner approves: too long to show whole is not asked.
    if (shownSummary.length > MAX_SUMMARY_LENGTH || detailBytes(detail) > MAX_ACTION_DETAIL_BYTES) {
      return { status: "denied", reason: "This call is too long to show the owner whole, so it was not put to them. Make it shorter (a shorter path, less text) and call it again." };
    }
    const summary = oneLine(shownSummary, MAX_SUMMARY_LENGTH);
    const groups = groupsOf(input);
    const open = [...this.pending.values()].filter((r) => groupsOf(r).some((g) => groups.includes(g)));
    // The same call: tool, summary AND what it would do. Two writes to one
    // path (the summary names only the path) are two requests.
    const same = open.find((r) => r.action?.tool === input.tool && r.action.summary === summary && r.command === detail);
    if (same) return { status: "denied", reason: `This exact request is already open (${same.code}). Wait for its answer before asking again.` };
    if (open.length >= MAX_OPEN_PER_GROUP) return { status: "denied", reason: `This group already has ${open.length} requests open. Wait for an answer before asking again.` };
    const held = [...this.pending.values()].reduce((sum, r) => sum + (r.action ? detailBytes(r.command) : 0), 0);
    if (held + detailBytes(detail) > MAX_OPEN_DETAIL_BYTES) return { status: "denied", reason: "Too many long calls are waiting for the owner right now. Wait for an answer before asking again." };
    const card = this.deps.card();
    if (!this.ownerChat() && !card) return { status: "denied", reason: UNREACHABLE };
    const request: PendingRequest = {
      id: randomUUID(),
      code: this.newCode(),
      group: groups.map((g) => this.deps.groupTitle(g) || g).join(", "),
      path: "",
      access: "read",
      reason: "",
      ...(detail ? { command: detail } : {}),
      expiresAt: this.now() + this.timeoutMs,
      action: { tool: input.tool, summary },
      groupKey: input.groupKey,
      ...(input.otherGroups?.length ? { otherGroups: input.otherGroups } : {}),
      sessionKey: input.sessionKey,
      run: input.run,
      posts: [],
    };
    return this.open(request, card);
  }

  /** The owner's answer (the web card, or a verified reply to one of its messages). */
  decide(id: string, decision: PermissionDecision, via: DecisionChannel): DecideResult {
    const request = this.pending.get(id);
    if (!request) {
      return this.closed.some((r) => r.id === id) ? { ok: false, status: 410, code: "permission_closed" } : { ok: false, status: 409, code: "permission_unknown" };
    }
    if (request.expiresAt <= this.now()) {
      this.expire(id);
      return { ok: false, status: 410, code: "permission_closed" };
    }
    if (decision !== "deny") {
      for (const post of request.posts) {
        // A cache hit can veto, never prove, the provider's current text.
        const mismatch = post.via?.recentMessages?.(post.chatId)
          .find((m) => post.ids.includes(m.id) && !samePrompt(post.prompt, m.text));
        if (!mismatch) continue;
        this.logMismatch(request, post, "cache", mismatch.text);
        this.decide(id, "deny", via);
        return { ok: false, status: 410, code: "permission_closed" };
      }
    }
    if (request.action) return this.decideAction(request, decision === "deny" ? "deny" : "once", via);
    // Config first, ledger second: after a crash between them,
    // reconcileAfterRestart finds the grant by request id and records it allowed.
    const grantId = decision === "always" ? this.deps.newGrantId() : undefined;
    if (grantId && !this.deps.persistAlways(request.groupKey, request.access, request.path, { id: grantId, requestId: request.id })) {
      // The request stays open: the owner can try again, or allow once.
      return { ok: false, status: 503, code: "permission_config_unwritable" };
    }
    this.close(request);
    let grant: OnceGrant | undefined;
    if (decision === "once") {
      grant = { groupKey: request.groupKey, path: request.path, access: request.access, turn: null, bindBy: this.now() + this.timeoutMs };
      this.grants.push(grant);
    }
    const outcome = decision === "once" ? "allowed_once" : decision === "always" ? "allowed_always" : "denied";
    this.deps.ledger.append({ event: "decided", id, code: request.code, groupKey: request.groupKey, path: request.path,
      access: request.access, outcome, via, ...(grantId ? { grantId } : {}) });
    // The Allow once binds to the turn that carries this answer, and to no other.
    this.tellSession(request, outcome, outcomeText(outcome, request),
      grant ? (turnId) => {
        if (grant.turn !== null) return;
        if (this.now() >= grant.bindBy) {
          this.grants = this.grants.filter((g) => g !== grant);
          return;
        }
        grant.turn = turnId;
      } : undefined);
    log.info({ code: request.code, outcome, via }, "Permission request answered");
    return { ok: true, outcome, ...(grantId ? { grantId } : {}) };
  }

  /** An action request answered: allowed, its call runs now and the session is told its result; denied, nothing runs. */
  private decideAction(request: PendingRequest, decision: "once" | "deny", via: DecisionChannel): DecideResult {
    this.close(request);
    const outcome = decision === "once" ? "allowed_once" : "denied";
    this.deps.ledger.append({ event: "decided", id: request.id, code: request.code, groupKey: request.groupKey, path: "",
      access: request.access, action: request.action, outcome, via });
    log.info({ code: request.code, outcome, via, tool: request.action?.tool }, "Permission request answered");
    if (outcome === "denied" || !request.run) {
      this.tellSession(request, outcome, outcomeText(outcome, request));
      return { ok: true, outcome };
    }
    const run = request.run;
    void (async () => {
      let result: string;
      try { result = await run(); } catch (err) {
        log.warn({ err, code: request.code }, "An allowed action failed");
        result = `It failed: ${errorMessage(err)}`;
      }
      // Outside the tool-output redaction hook: mask known secrets here.
      this.tellSession(request, outcome, `${outcomeText(outcome, request)}\n\n${scrubKnownSecrets(result)}`);
      // Ran and reported: a restart from here on does not report it as possibly unfinished.
      this.deps.ledger.append({ event: "ran", id: request.id, code: request.code, groupKey: request.groupKey });
    })();
    return { ok: true, outcome };
  }

  /** Take back a permanent grant, and any Allow once for the same path. The owner's call only: the web route and the DM command. */
  revoke(groupKey: string, path: string, via: DecisionChannel = "web", grantId?: string): boolean {
    this.grants = this.grants.filter((g) => !(g.groupKey === groupKey && g.path === path));
    const ok = this.deps.revokeAlways(groupKey, path);
    if (ok) this.deps.ledger.append({ event: "revoked", groupKey, path, via, ...(grantId ? { grantId } : {}) });
    return ok;
  }

  /** By grant id (`G-XXXXXX`), unique across groups while the grant exists. Null when none has it. */
  revokeGrant(grantId: string, via: DecisionChannel): { groupKey: string; path: string; ok: boolean } | null {
    const found = this.deps.findGrant(grantId);
    if (!found) return null;
    return { ...found, ok: this.revoke(found.groupKey, found.path, via, grantId) };
  }

  /** Called on every tool call of a barred turn, so a grant applies from the next call and is gone after its turn. */
  withOnceGrants(access: BarredGroupAccess, groupKey: string, sessionKey: string): BarredGroupAccess {
    this.prune();
    if (this.grants.length === 0) return access;
    const live = this.deps.liveTurnIds(sessionKey);
    const granted = this.grants.filter((grant) => grant.groupKey === groupKey && this.activeFor(grant, live));
    if (granted.length === 0) return access;
    const paths = (kind: PermissionAccess) => granted.filter((grant) => grant.access === kind).map((grant) => grant.path);
    return { ...access, files: { ...access.files, read: [...access.files.read, ...paths("read")], write: [...access.files.write, ...paths("write")] } };
  }

  /** Only while the answer turn is the one turn live on the session (see {@link OnceGrant}). */
  private activeFor(grant: OnceGrant, live: readonly number[]): boolean {
    return grant.turn !== null && live.length === 1 && live[0] === grant.turn;
  }

  /** Drops grants whose answer turn has ended, or never began in time. */
  private prune(): void {
    const now = this.now();
    this.grants = this.grants.filter((g) => g.turn !== null ? this.deps.isTurnLive(g.turn) : now < g.bindBy);
  }

  /**
   * Every request asked but never ended was lost with the process: record it
   * denied (restart), tell its session, and keep its code so a late reply is
   * told it is closed.
   */
  reconcileAfterRestart(): number {
    const records = this.deps.ledger.read();
    const ended = new Set(records.filter((r) => r.event === "decided").map((r) => r.id));
    let count = 0;
    for (const request of requestsFromLedger(records)) {
      const r = { id: request.id, groupKey: request.groupKey, sessionKey: request.sessionKey, path: request.path };
      const access = request.access;
      if (ended.has(r.id) || this.pending.has(r.id)) continue;
      ended.add(r.id);
      if (!this.closed.some((c) => c.id === r.id)) {
        this.closed.push(request);
        if (this.closed.length > MAX_CLOSED) this.closed.shift();
      }
      // The owner may have said Always allow and the process died between the
      // config write and the ledger line: the grant is in force, so say so.
      const grantId = this.deps.grantForRequest(r.id);
      if (grantId) {
        this.deps.ledger.append({ event: "decided", id: r.id, code: request.code, groupKey: r.groupKey, path: r.path,
          access, outcome: "allowed_always", grantId, reason: "recovered_after_restart" });
        this.tellSession(request, "allowed_always", outcomeText("allowed_always", request));
      } else {
        this.deps.ledger.append({ event: "decided", id: r.id, code: request.code, groupKey: r.groupKey, path: r.path,
          access, outcome: "denied", reason: "restart" });
        this.tellSession(request, "denied",
          request.action
            ? `Your ${request.action.tool} call waiting for the owner (${request.code}: ${request.action.summary}) was lost when Tomo restarted, so nothing was done. Call it again if it is still needed.`
            : `The request for ${access} access to ${r.path} (${request.code}) was lost when Tomo restarted, so it is denied. Ask again if it is still needed.`);
      }
      count++;
    }
    // An allowed action the last run started but never finished recording: it may or may not have run.
    const ran = new Set(records.filter((r) => r.event === "ran").map((r) => r.id));
    const asked = new Map(requestsFromLedger(records).map((q) => [q.id, q]));
    for (const r of records) {
      if (r.event !== "decided" || r.outcome !== "allowed_once" || !isRecord(r.action) || typeof r.id !== "string" || ran.has(r.id)) continue;
      const request = asked.get(r.id);
      if (!request?.action) continue;
      ran.add(r.id);
      this.deps.ledger.append({ event: "ran", id: r.id, code: request.code, groupKey: request.groupKey, reason: "unknown_after_restart" });
      this.tellSession(request, "allowed_once",
        `The owner allowed your ${request.action.tool} call (request ${request.code}: ${request.action.summary}), but Tomo restarted around the time it ran, so whether it was done is unknown. Check before calling it again.`);
      count++;
    }
    this.publish();
    if (count) log.info({ count }, "Permission requests left open by the last run recorded as denied (restart)");
    return count;
  }

  private protect(post: Pick<Post, "channel" | "chatId" | "ids">): void {
    for (const id of post.ids) this.protectedIds.add(chatKey(post.channel, post.chatId) + "\0" + id);
  }

  /** Both edit and unsend use this after resolving the exact target, including named matches. */
  isPermissionPrompt(channel: string, chatId: string, id: string): boolean {
    const chat = chatKey(channel, chatId);
    // A provider may already have put the message in recent history before we know its id.
    return this.posting.has(chat) || this.protectedIds.has(chat + "\0" + id);
  }

  private logMismatch(request: PendingRequest, post: Post, source: "cache" | "provider" | "owner" | "non-owner", text?: string | null): void {
    const diff = post.prompt && typeof text === "string" ? promptDiff(post.prompt, text) : undefined;
    log.warn({ code: request.code, channel: post.channel, source, diff }, "Permission prompt mismatch or edit; provider evidence not verified");
  }

  /** Trusted own-message events only. Other participants' quotes never enter this invalidation path. */
  observePrompt(channel: string, chatId: string, id: string, text: string | null): void {
    const found = this.repliedTo(channel, chatId, id);
    if (!found) {
      // iMessage sometimes omits the send GUID but emits an own-row echo with it.
      // Reserve that id for mutation protection only, never to authorize a reply.
      if (channel === "imessage" && text && [...this.pending.values(), ...this.closed].some((r) => r.posts.some((p) => samePrompt(p.prompt, text)))) {
        this.protect({ channel, chatId, ids: [id] });
      }
      const chat = chatKey(channel, chatId);
      if (!this.posting.has(chat)) return;
      const seen = this.observations.get(chat) ?? new Map<string, string | null>();
      seen.set(id, seen.has(id) && !samePrompt(seen.get(id), text) ? null : text);
      this.observations.set(chat, seen);
      return;
    }
    const { request, post } = found;
    if (this.isOpen(request) && !samePrompt(post.prompt, text)) {
      this.logMismatch(request, post, "provider", text);
      this.decide(request.id, "deny", channel as DecisionChannel);
    }
  }

  /**
   * True when the message was an answer (or a late one) and must go no further.
   * Runs after admission, beside the credential broker. Anything but one
   * approval word from the owner as a reply to a request's message is false.
   */
  async handleInbound(channel: Channel, message: IncomingMessage): Promise<boolean> {
    if (!CHAT_CHANNELS.includes(channel.name)) return false;
    // Check authorship before touching pending requests or in-flight send observations.
    if (!this.deps.isOwnerSender(channel.name, message.senderId)) {
      this.noteNonOwnerReply(channel.name, message);
      return false;
    }
    const text = answerText(message);
    if (text === undefined) return false;

    const t = ownerT("permissions");
    const revokeId = /^revoke\s+(G-[A-Z0-9]{6})$/i.exec(text)?.[1];
    if (revokeId !== undefined && !message.isGroup) {
      channel.forgetMessage?.(message.chatId, message.id);
      const grantId = revokeId.toUpperCase();
      const done = this.revokeGrant(grantId, channel.name as DecisionChannel);
      await this.say(channel, message.chatId, done === null
        ? t("revokeUnknown", { grant: grantId })
        : done.ok ? t("revoked", { grant: grantId, group: this.deps.groupTitle(done.groupKey) || done.groupKey, path: done.path })
          : t("revokeFailed", { grant: grantId }));
      return true;
    }

    // A real reply (the app's Reply) to one of a request's own messages, in the chat that one was posted in.
    if (!message.replyToId) return false;
    const decision = parseApprovalWord(text);
    if (!decision) return false;
    const found = await this.repliedToAfterPosts(channel.name, message.chatId, message.replyToId);
    if (!found) return false;
    channel.forgetMessage?.(message.chatId, message.id);
    await this.answer(channel, message, decision, found, t);
    return true;
  }

  /** A group member replied to a request's message: logged when what they replied to is not the request as posted. */
  private noteNonOwnerReply(channelName: string, message: IncomingMessage): void {
    if (!message.replyToId || !(message.replyToEdited || message.replyToText !== undefined)) return;
    const found = this.repliedTo(channelName, message.chatId, message.replyToId);
    if (found && this.isOpen(found.request) && (message.replyToEdited || !samePrompt(found.post.prompt, message.replyToText))) {
      this.logMismatch(found.request, found.post, "non-owner", message.replyToText);
    }
  }

  /** As repliedTo; the reply may have overtaken the send's own answer (its message ids), so posts still going out to this chat are waited for. */
  private async repliedToAfterPosts(channelName: string, chatId: string, replyToId: string): Promise<{ request: PendingRequest; post: Post } | undefined> {
    const found = this.repliedTo(channelName, chatId, replyToId);
    const inflight = this.posting.get(chatKey(channelName, chatId));
    if (found || !inflight?.size) return found;
    // Bounded: a stalled send must not hold the reply (or the channel's inbound chain) for long.
    await Promise.race([Promise.allSettled([...inflight]), new Promise((resolve) => setTimeout(resolve, POST_WAIT_MS).unref?.())]);
    return this.repliedTo(channelName, chatId, replyToId);
  }

  /**
   * The owner's answer to a request's message: decided when it is open and the message unedited, and the chat told.
   * `t`: the owner's words as they were when the message came in, before any wait for posts.
   */
  private async answer(channel: Channel, message: IncomingMessage, decision: PermissionDecision,
    { request, post }: { request: PendingRequest; post: Post }, t: OwnerT<"permissions">): Promise<void> {
    if (!this.isOpen(request)) {
      await this.say(channel, message.chatId, t("closedLate", { code: request.code }));
      return;
    }
    // iMessage needs a positive unedited result from chat.db: missing rows, a busy
    // database or unsupported schemas must never turn unknown into unedited.
    const unedited = channel.name === "imessage" ? message.replyToEdited === false : !message.replyToEdited;
    if (decision !== "deny" && (!unedited || !samePrompt(post.prompt, message.replyToText))) {
      this.logMismatch(request, post, "owner", message.replyToText);
      this.decide(request.id, "deny", channel.name as DecisionChannel);
      await this.say(channel, message.chatId, t("unverified"));
      return;
    }
    const result = this.decide(request.id, decision, channel.name as DecisionChannel);
    if (!result.ok) {
      await this.say(channel, message.chatId, result.code === "permission_config_unwritable"
        ? t("alwaysUnwritable", { code: request.code })
        : t("closed", { code: request.code }));
      return;
    }
    await this.say(channel, message.chatId, message.isGroup
      ? groupConfirmationText(result.outcome, request, result.grantId)
      : confirmationText(result.outcome, request, result.grantId));
  }

  /** The request (open, or recently closed) and which of its messages `replyToId` names, in this chat. */
  private repliedTo(channelName: string, chatId: string, replyToId: string): { request: PendingRequest; post: Post } | undefined {
    const chat = chatKey(channelName, chatId);
    for (const request of [...this.pending.values(), ...this.closed]) {
      const post = request.posts.find((p) => p.ids.includes(replyToId) && chatKey(p.channel, p.chatId) === chat);
      if (post) return { request, post };
    }
    return undefined;
  }

  private async post(chat: { channel: Channel; chatId: string }, request: PendingRequest, text: OwnerText): Promise<PostResult> {
    const key = chatKey(chat.channel.name, chat.chatId);
    const set = this.posting.get(key) ?? new Set<Promise<PostResult>>();
    this.posting.set(key, set);
    const sending = this.send(chat, request, text);
    set.add(sending);
    try {
      return await sending;
    } finally {
      set.delete(sending);
      if (set.size === 0) {
        this.posting.delete(key);
        this.observations.delete(key);
      }
    }
  }

  private async send(chat: { channel: Channel; chatId: string }, request: PendingRequest, text: OwnerText): Promise<PostResult> {
    try {
      if (text.length > MAX_PROMPT_LENGTH) return "failed";
      const post: Post = { channel: chat.channel.name, chatId: chat.chatId, ids: [], prompt: text, via: chat.channel };
      request.posts.push(post);
      const sent = await chat.channel.send({ chatId: chat.chatId, text, permissionPrompt: true });
      const ids = sent && Array.isArray(sent.messageIds) ? sent.messageIds.filter((id) => typeof id === "string" && id) : [];
      if (ids.length === 0) {
        log.warn({ code: request.code, channel: chat.channel.name }, "A permission request went out without a message id, so a reply to it cannot be matched");
        return "sent";
      }
      post.ids = ids;
      this.protect(post);
      const seen = this.observations.get(chatKey(chat.channel.name, chat.chatId));
      for (const id of ids) {
        if (seen?.has(id)) this.observePrompt(chat.channel.name, chat.chatId, id, seen.get(id) ?? null);
      }
      // So a late reply after a restart is still recognised (and told it is closed).
      this.deps.ledger.append({ event: "posted", id: request.id, channel: chat.channel.name, chatId: chat.chatId, ids });
      return "replyable";
    } catch (err) {
      log.warn({ err, code: request.code, channel: chat.channel.name }, "Could not post a permission request");
      return "failed";
    }
  }

  private isOpen(request: PendingRequest): boolean {
    return this.pending.get(request.id) === request && request.expiresAt > this.now();
  }

  private expire(id: string): void {
    const request = [...this.pending.values()].find((r) => r.id === id);
    if (!request) return;
    this.close(request);
    this.deps.ledger.append({ event: "decided", id, code: request.code, groupKey: request.groupKey, path: request.path,
      access: request.access, outcome: "timed_out" });
    this.tellSession(request, "timed_out", outcomeText("timed_out", request));
  }

  private tellSession(request: PendingRequest, outcome: PermissionOutcome, body: string, onTurnBegin?: (turnId: number) => void): void {
    this.deps.notifySession(request.sessionKey, request.groupKey, outcome, body, onTurnBegin, request.otherGroups);
  }

  private close(request: PendingRequest): void {
    if (this.pending.get(request.id) === request) this.pending.delete(request.id);
    const timer = this.timers.get(request.id);
    if (timer) clearTimeout(timer);
    this.timers.delete(request.id);
    this.closed.push(request);
    if (this.closed.length > MAX_CLOSED) this.closed.shift();
    this.publish();
  }

  private publish(): boolean {
    try {
      const card = this.deps.card();
      if (!card) return false;
      card.publish(this.views());
      return true;
    } catch (err) {
      log.warn({ err }, "Could not update the web permission card");
      return false;
    }
  }

  private newCode(): string {
    const taken = new Set([...this.pending.values(), ...this.closed].map((r) => r.code));
    for (;;) {
      const code = `${CODE_LETTERS[randomInt(CODE_LETTERS.length)]}${CODE_DIGITS[randomInt(CODE_DIGITS.length)]}${CODE_LETTERS[randomInt(CODE_LETTERS.length)]}`;
      if (!taken.has(code)) return code;
    }
  }

  private async say(channel: Channel, chatId: string, text: OwnerText): Promise<void> {
    try {
      await channel.send({ chatId, text, plainText: true });
    } catch (err) {
      log.warn({ err, channel: channel.name }, "Could not send a permission notice");
    }
  }
}


/** Every request the ledger records (oldest first), as closed requests, with where it was posted when the ledger has that. */
function requestsFromLedger(records: Record<string, unknown>[]): PendingRequest[] {
  const postedById = new Map<string, Post[]>();
  for (const r of records) {
    if (r.event !== "posted" || typeof r.id !== "string" || typeof r.channel !== "string" || typeof r.chatId !== "string" || !Array.isArray(r.ids)) continue;
    const post: Post = { channel: r.channel, chatId: r.chatId, ids: r.ids.filter((id): id is string => typeof id === "string") };
    postedById.set(r.id, [...(postedById.get(r.id) ?? []), post]);
  }
  const out: PendingRequest[] = [];
  for (const r of records) {
    if (r.event !== "requested" || typeof r.id !== "string") continue;
    if (typeof r.groupKey !== "string" || typeof r.sessionKey !== "string" || typeof r.path !== "string") continue;
    const action = isRecord(r.action) && typeof r.action.tool === "string" && typeof r.action.summary === "string"
      ? { action: { tool: r.action.tool, summary: r.action.summary } } : {};
    const otherGroups = Array.isArray(r.otherGroups) ? r.otherGroups.filter((g): g is string => typeof g === "string") : [];
    out.push({ ...action, ...(otherGroups.length > 0 ? { otherGroups } : {}), id: r.id, code: String(r.code ?? ""), group: r.groupKey, path: r.path, access: r.access === "write" ? "write" : "read",
      reason: String(r.reason ?? ""), expiresAt: 0, groupKey: r.groupKey, sessionKey: r.sessionKey, posts: postedById.get(r.id) ?? [] });
  }
  return out;
}

function groupsOf(r: Pick<PendingRequest, "groupKey" | "otherGroups">): string[] {
  return [r.groupKey, ...(r.otherGroups ?? [])];
}

function viewOf(r: PendingRequest): PermissionRequestView {
  return { id: r.id, code: r.code, group: r.group, path: r.path, access: r.access, reason: r.reason,
    ...(r.command ? { command: r.command } : {}), expiresAt: r.expiresAt, ...(r.action ? { action: r.action } : {}) };
}

function outcomeText(outcome: PermissionOutcome, r: PendingRequest): string {
  if (r.action) {
    const call = `your ${r.action.tool} call (request ${r.code}: ${r.action.summary})`;
    switch (outcome) {
      case "allowed_once":
      case "allowed_always":
        return `The owner allowed ${call}, and the harness ran it for you, as it was. Do not call it again. What it returned:`;
      case "denied":
        return `The owner denied ${call}. Nothing was done. Do not ask again for it; tell the group.`;
      case "timed_out":
        return `${call.charAt(0).toUpperCase()}${call.slice(1)} got no answer in time, so nothing was done. Do not ask again right away; say it is not possible for now.`;
    }
  }
  const what = `${r.access} access to ${r.path}`;
  switch (outcome) {
    case "allowed_once":
      return `The owner allowed ${what} once (request ${r.code}). It is in effect during this turn only, for your own file tools (Read, Write, Edit, Grep, Glob): not Bash, not subagents. Retry with those now, in this turn.`;
    case "allowed_always":
      return `The owner always allowed ${what} for this group (request ${r.code}). It is in effect from your next tool call; retry what needed it.`;
    case "denied":
      return `The owner denied ${what} (request ${r.code}). Do not ask again for it on this task; tell the group it is not available.`;
    case "timed_out":
      return `The request for ${what} (${r.code}) got no answer in time, so it is denied. Do not ask again right away; say it is not available for now.`;
  }
}

/** The answer's receipt in the group, where everyone reads it: the code, not what was allowed. */
function groupConfirmationText(outcome: Exclude<PermissionOutcome, "timed_out">, r: PendingRequest, grantId?: string): OwnerText {
  const t = ownerT("permissions");
  if (outcome === "denied") return t("denied", { code: r.code });
  if (outcome === "allowed_always") return t("groupAllowedAlways", { code: r.code, grant: grantId });
  return r.action ? t("groupAllowedAction", { code: r.code }) : t("groupAllowedOnce", { code: r.code });
}

function confirmationText(outcome: Exclude<PermissionOutcome, "timed_out">, r: PendingRequest, grantId?: string): OwnerText {
  const t = ownerT("permissions");
  if (r.action) return outcome === "denied" ? t("denied", { code: r.code }) : t("allowedAction", { code: r.code, summary: r.action.summary });
  if (outcome === "allowed_once") return t("allowedOnce", { code: r.code, group: r.group, access: accessWords(t, r.access), path: r.path });
  if (outcome === "allowed_always") return t("allowedAlways", { code: r.code, group: r.group, access: accessWords(t, r.access), path: r.path, grant: grantId });
  return t("denied", { code: r.code });
}
