import { ownerLocale, ownerT, type Locale, type OwnerT, type OwnerText } from "../i18n/index.js";
import { randomInt, randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join, normalize } from "node:path";
import type { Channel, IncomingMessage } from "../channels/types.js";
import { log } from "../logger.js";
import { expandTilde } from "../agent/bash-write-targets.js";
import { kernelRealPath } from "../agent/bash-sandbox.js";
import type { GroupSandboxConfig, GroupSandboxEntry } from "../agent/group-fs-policy.js";
import { scrubKnownSecrets } from "../credentials/redactor.js";
import { isRecord } from "../is-record.js";
import { scrubSecretValues } from "../redact.js";
import { isGroupSessionKey, normalizeImessageHandle } from "../sessions/keys.js";

/**
 * `request_permission`: a sandboxed group turn asks the owner for one more
 * path, and the owner answers Allow once / Always allow / Deny.
 *
 * ASYNCHRONOUS, like the credential broker: the tool returns `pending` at
 * once, the owner answers later, and the session is told how it ended with a
 * `<tomo-event type="permission">` turn. Nothing waits on the owner.
 *
 * WHERE IT IS ASKED. In full (path, reason, the held call) only where the
 * owner alone reads it: their private chat, and the web card. The group the
 * turn belongs to gets ONE line naming the kind of thing that waits for the
 * owner and the code, never a path, title, reason or text of the request
 * ({@link permissionGroupText}; #1003): everyone there reads it. When neither
 * the private chat nor the card can show the owner the request, nothing is
 * posted and it is denied, so a group line never asks for an approval the
 * owner could not read up on.
 *
 * WHERE THE ANSWER CAN COME FROM. Only the owner: the web card (owner-only
 * UI), or the owner's own message that is a real reply (the app's Reply, so
 * the provider names the message it threads onto) to one of the request's
 * two messages (the private one or the group's line; the first answer counts,
 * and closes the other),
 * matched by provider id and normalized, unedited provider parent text, saying one simple word
 * ({@link parseApprovalWord}: "ok", "可", "永久", "不"…). The same word not
 * threaded onto the request, a reply by anyone else, or a reply to another
 * message counts for nothing and goes on as an ordinary message. Several
 * open requests never get mixed up: each reply names its own.
 *
 * WHAT A GRANT IS.
 * - Allow once: in memory only, bound to the one turn that carries the
 *   answer (see {@link OnceGrant}), and to the main agent's file tools: never
 *   a Bash profile (`mayUseOnceGrants`).
 * - Always allow: written to the group's `extraRead` / `extraWrite` in
 *   config.json, through the config writer (lock, backup, atomic write), and
 *   into the live config, so the next Bash or file-tool call sees it. Revoked
 *   with {@link PermissionBroker.revoke}.
 * - Deny, and a request nobody answered in time: nothing.
 *
 * At most {@link MAX_OPEN_PER_GROUP} open requests per group. Pending requests live in memory; on the next
 * start {@link PermissionBroker.reconcileAfterRestart} records each one the
 * ledger shows as never ended as denied (restart) and tells its session.
 * Revocation: `revoke G-XXXXXX` (the grant id) in the owner's DM, or the web route.
 */

export type PermissionAccess = "read" | "write";
export type PermissionDecision = "once" | "always" | "deny";
export type PermissionOutcome = "allowed_once" | "allowed_always" | "denied" | "timed_out";
export type DecisionChannel = "web" | "imessage" | "telegram";

export const PERMISSION_REQUEST_TIMEOUT_MS = 5 * 60_000;
export const MAX_REASON_LENGTH = 300;
/** Longer than this, an action is not put to the owner at all. (A chat message shows only its start; the web card has it whole.) */
const MAX_SUMMARY_LENGTH = 2_500;
/** Members choose the group's title: one line of it, no more. */
const MAX_GROUP_TITLE = 80;
/**
 * An action's detail: the held call in full (a brief, a file's content),
 * shown uncut on the web card. In UTF-8 bytes: every open request rides in
 * one web event (capped at 256 KiB), so a few of these must fit together.
 */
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
/** How many requests one group may have open at once. */
export const MAX_OPEN_PER_GROUP = 3;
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
  /**
   * Set for an ACTION request: a tool call a group turn may not make by
   * itself (`tool`), described by the harness (`summary`). `path` is empty
   * and `access` meaningless; it can only be allowed once.
   */
  action?: { tool: string; summary: string };
}

interface PendingRequest extends PermissionRequestView {
  groupKey: string;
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
  const id = channelName === "imessage" && !isGroupSessionKey(`imessage:${chatId}`) ? normalizeImessageHandle(chatId) : chatId;
  return `${channelName}\0${id}`;
}

/**
 * An Allow once, bound to exactly ONE turn: the one that delivers the answer
 * to the requesting session (its id is reported when that turn begins, see
 * `notifySession`'s `onTurnBegin`). Not the turn that asked, not a turn running
 * beside it, not the turn after it. It applies only while that turn is the
 * only one live on the session (a tool call cannot be attributed to one of
 * several concurrent turns, so concurrency fails closed), and is dropped when
 * that turn ends. Turn ids are global and never reused. If the answer turn has
 * not begun within the request timeout, the grant is dropped.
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
  /**
   * Tell the session how its request ended (a `<tomo-event type="permission">` turn).
   * `onTurnBegin` is called with the id of the turn that carries the answer, when it begins.
   */
  notifySession(sessionKey: string, groupKey: string, outcome: PermissionOutcome, body: string, onTurnBegin?: (turnId: number) => void): void;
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
   * Every record, oldest first; unreadable lines skipped. Empty when there is
   * no ledger, and also when it cannot be read: that is safe here because the
   * ledger is only ever appended to, never rewritten from what this returns.
   * The one reader (`reconcileAfterRestart`) then just leaves requests the
   * last run left open unreported.
   */
  read(): Record<string, unknown>[] {
    let text: string;
    try { text = readFileSync(this.path, "utf8"); } catch { return []; }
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

/**
 * `p` as the harness will grant it: `~` expanded, relative to the workspace,
 * resolved the way the kernel sees it (a missing tail is kept). Null when it
 * cannot be: a `..` segment, a dangling link, a loop.
 */
export function resolveRequestedPath(p: string, workspaceDir: string): string | null {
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
 * The one line the group gets. It takes the kind and the code and nothing
 * else of the request, so a path, title, reason or text cannot get in.
 * `onWeb`: the owner has no private message about it, only the web card.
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
  // Longer-lived than the bounded late-reply buffer. No prompt bodies retained here.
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
    const open = [...this.pending.values()].filter((r) => r.groupKey === input.groupKey);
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
      sessionKey: request.sessionKey, path, access: request.access, reason: request.reason, ...(request.action ? { action: request.action } : {}) });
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
    const group = this.pending.has(request.id) ? this.deps.groupChat(request.groupKey) : undefined;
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
   * A group turn's tool call it may not make by itself (spawning a task, a
   * memory write outside its folder…), held for the owner and
   * put to them like a path request. Allowed (once; "always" counts as once), the
   * harness runs `run` and tells the session its result; denied or unanswered,
   * nothing runs.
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
    const open = [...this.pending.values()].filter((r) => r.groupKey === input.groupKey);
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
      group: this.deps.groupTitle(input.groupKey) || input.groupKey,
      path: "",
      access: "read",
      reason: "",
      ...(detail ? { command: detail } : {}),
      expiresAt: this.now() + this.timeoutMs,
      action: { tool: input.tool, summary },
      groupKey: input.groupKey,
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
    // Config first, ledger second. A crash in between leaves a grant in config
    // whose request the ledger shows as open; reconcileAfterRestart finds it by
    // its request id and records it as allowed, not denied.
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
    this.deps.notifySession(request.sessionKey, request.groupKey, outcome, outcomeText(outcome, request),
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
      this.deps.notifySession(request.sessionKey, request.groupKey, outcome, outcomeText(outcome, request));
      return { ok: true, outcome };
    }
    const run = request.run;
    void (async () => {
      let result: string;
      try { result = await run(); } catch (err) {
        log.warn({ err, code: request.code }, "An allowed action failed");
        result = `It failed: ${err instanceof Error ? err.message : String(err)}`;
      }
      // Outside the tool-output redaction hook: mask known secrets here.
      this.deps.notifySession(request.sessionKey, request.groupKey, outcome, `${outcomeText(outcome, request)}\n\n${scrubKnownSecrets(result)}`);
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

  /**
   * Revoke an Always allow by its grant id (`G-XXXXXX`, shown when it was
   * granted and stored with it in config). Ids are unique across groups and
   * never reused while the grant exists, so this names exactly one grant.
   * Null when no grant has that id.
   */
  revokeGrant(grantId: string, via: DecisionChannel): { groupKey: string; path: string; ok: boolean } | null {
    const found = this.deps.findGrant(grantId);
    if (!found) return null;
    return { ...found, ok: this.revoke(found.groupKey, found.path, via, grantId) };
  }

  /**
   * `config` with this session's live Allow-once grants folded into their
   * groups' entries. Called on every tool call of a barred turn (the guard's
   * `groupSandbox` getter), so a grant takes effect on the next call and is
   * gone on the first call after its turns end.
   */
  withOnceGrants(config: GroupSandboxConfig, sessionKey: string): GroupSandboxConfig {
    this.prune();
    if (this.grants.length === 0) return config;
    const live = this.deps.liveTurnIds(sessionKey);
    let groups: Record<string, GroupSandboxEntry> | undefined;
    for (const grant of this.grants) {
      if (!this.activeFor(grant, live)) continue;
      groups ??= { ...config.groups };
      const base = groups[grant.groupKey] ?? { extraRead: [], extraWrite: [], unsandboxed: false };
      groups[grant.groupKey] = {
        ...base,
        extraRead: grant.access === "read" ? [...base.extraRead, grant.path] : base.extraRead,
        extraWrite: grant.access === "write" ? [...base.extraWrite, grant.path] : base.extraWrite,
      };
    }
    return groups ? { ...config, groups } : config;
  }

  /** Only while the answer turn is the ONE turn live on the session: concurrency fails closed. */
  private activeFor(grant: OnceGrant, live: readonly number[]): boolean {
    return grant.turn !== null && live.length === 1 && live[0] === grant.turn;
  }

  /** Drops grants whose answer turn has ended, or never began in time. */
  private prune(): void {
    const now = this.now();
    this.grants = this.grants.filter((g) => g.turn !== null ? this.deps.isTurnLive(g.turn) : now < g.bindBy);
  }

  /**
   * After a restart: every request the ledger shows as asked but never ended
   * was lost with the process. Record it as denied (reason: restart), tell its
   * session, and remember its code so a late reply is told it is closed. The
   * card starts empty (pending lives in memory) and is republished empty.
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
        this.deps.notifySession(r.sessionKey, r.groupKey, "allowed_always", outcomeText("allowed_always", request));
      } else {
        this.deps.ledger.append({ event: "decided", id: r.id, code: request.code, groupKey: r.groupKey, path: r.path,
          access, outcome: "denied", reason: "restart" });
        this.deps.notifySession(r.sessionKey, r.groupKey, "denied",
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
      this.deps.notifySession(request.sessionKey, request.groupKey, "allowed_once",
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
   * True when the message was an answer (or a late answer) and must go no
   * further. Runs at the top of `Agent.enqueueMessage`, beside the credential
   * broker. A non-owner, a tapback, a message with attachments, and anything
   * that is not one approval word sent as a reply to a request's own message
   * return false: the message goes on as an ordinary one.
   */
  async handleInbound(channel: Channel, message: IncomingMessage): Promise<boolean> {
    if (!CHAT_CHANNELS.includes(channel.name)) return false;
    // Check authorship before touching pending requests or in-flight send observations.
    if (!this.deps.isOwnerSender(channel.name, message.senderId)) {
      if (message.replyToId && (message.replyToEdited || message.replyToText !== undefined)) {
        const found = this.repliedTo(channel.name, message.chatId, message.replyToId);
        if (found && this.isOpen(found.request) && (message.replyToEdited || !samePrompt(found.post.prompt, message.replyToText))) {
          this.logMismatch(found.request, found.post, "non-owner", message.replyToText);
        }
      }
      return false;
    }
    if (message.rawText === undefined || message.isReaction) return false;
    // An answer is a word, nothing else: a captioned photo or file is an ordinary message.
    if (message.attachmentCount || message.images?.length || message.documents?.length) return false;
    const text = message.rawText.trim();
    if (text.length > 24) return false;

    const t = ownerT("permissions");
    const revoke = /^revoke\s+(G-[A-Z0-9]{6})$/i.exec(text);
    if (revoke && !message.isGroup) {
      channel.forgetMessage?.(message.chatId, message.id);
      const grantId = revoke[1].toUpperCase();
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
    let found = this.repliedTo(channel.name, message.chatId, message.replyToId);
    // The reply may have overtaken the send's own answer (its message ids): wait for the posts still going out to this chat.
    const inflight = this.posting.get(chatKey(channel.name, message.chatId));
    if (!found && inflight?.size) {
      // Bounded: a stalled send must not hold the reply (or the channel's inbound chain) for long.
      await Promise.race([Promise.allSettled([...inflight]), new Promise((resolve) => setTimeout(resolve, POST_WAIT_MS).unref?.())]);
      found = this.repliedTo(channel.name, message.chatId, message.replyToId);
    }
    if (!found) return false;
    const { request, post } = found;

    channel.forgetMessage?.(message.chatId, message.id);
    if (!this.isOpen(request)) {
      await this.say(channel, message.chatId, t("closedLate", { code: request.code }));
      return true;
    }
    // iMessage needs a positive unedited result from chat.db: missing rows, a busy
    // database or unsupported schemas must never turn unknown into unedited.
    const unedited = channel.name === "imessage" ? message.replyToEdited === false : !message.replyToEdited;
    if (decision !== "deny" && (!unedited || !samePrompt(post.prompt, message.replyToText))) {
      this.logMismatch(request, post, "owner", message.replyToText);
      this.decide(request.id, "deny", channel.name as DecisionChannel);
      await this.say(channel, message.chatId, t("unverified"));
      return true;
    }
    const result = this.decide(request.id, decision, channel.name as DecisionChannel);
    if (!result.ok) {
      await this.say(channel, message.chatId, result.code === "permission_config_unwritable"
        ? t("alwaysUnwritable", { code: request.code })
        : t("closed", { code: request.code }));
      return true;
    }
    await this.say(channel, message.chatId, message.isGroup
      ? groupConfirmationText(result.outcome, request, result.grantId)
      : confirmationText(result.outcome, request, result.grantId));
    return true;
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

  /** Posts `text` for the request in one chat. */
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
    this.deps.notifySession(request.sessionKey, request.groupKey, "timed_out", outcomeText("timed_out", request));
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
    out.push({ ...action, id: r.id, code: String(r.code ?? ""), group: r.groupKey, path: r.path, access: r.access === "write" ? "write" : "read",
      reason: String(r.reason ?? ""), expiresAt: 0, groupKey: r.groupKey, sessionKey: r.sessionKey, posts: postedById.get(r.id) ?? [] });
  }
  return out;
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
        return `${call[0].toUpperCase()}${call.slice(1)} got no answer in time, so nothing was done. Do not ask again right away; say it is not possible for now.`;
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
