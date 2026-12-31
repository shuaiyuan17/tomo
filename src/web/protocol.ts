import { z } from "zod";
import { TAKEOVER_ENDINGS, type WebTakeover } from "./takeover-protocol.js";
import { SPACE_RPCS, type WebAttachmentKinds, type WebProjectRef } from "./space-protocol.js";
import { DECISION_RPCS, type WebDecision, type WebPickedAnswer } from "./decision-protocol.js";
export type { WebDecision, WebDecisionResult } from "./decision-protocol.js";
import type { WebSubsessionCompaction, WebSubsessionPlanStep, WebSubsessionDoneStep, WebSubsessionUpdate, WebSubsessionEarlierReport, WebSubsessionAttachment, WebSubsessionPastReport } from "./subsession-protocol.js";
export type { WebSubsessionCompaction, WebSubsessionPlanStep, WebSubsessionDoneStep, WebSubsessionMilestone, WebSubsessionUpdate, WebSubsessionEarlierReport, WebSubsessionAttachment, WebSubsessionPastReport } from "./subsession-protocol.js";
import type { ContextCategory, SessionMessage, SessionStats } from "../sessions/types.js";
import type { CronRunStatus, CronSchedule } from "../cron/types.js";
import type { HomeScene } from "../home/scene.js";
import type { ServedModel } from "../home/model.js";
import type { HomeStatus } from "../home/status.js";
import type { ShelfKind, ShelfRef } from "../shelf/files.js";
import type { ToolPicture } from "./tool-images.js";
import type { Locale } from "../i18n/locales.js";
import type { ContextSection } from "../lcm/stats.js";
import type { SummaryBlock } from "../lcm/summary-reader.js";
import type { MessageReaction } from "../channels/types.js";
import { WEB_REPLY_TEXT_LIMIT } from "./reply-limits.js";
import { MCP_LIVE_NAME_RE, SERVER_NAME_RE } from "../mcp/names.js";
import { pushDeviceSchema } from "../push/device.js";
import { groupPolicyEntrySchema } from "../config-group-policies.js";
import type { GroupPolicyState, PolicySaveResult } from "../permissions/policy-edit.js";

export const WEB_CHAT_ID = "owner";
// JSON can escape one UTF-16 code unit as six bytes (e.g. a lone surrogate).
// Leave room for 16,000 such units plus the validated request envelope.
export const MAX_BODY_BYTES = 128 * 1024;
export const MAX_EVENT_BYTES = 256 * 1024;
export const MAX_BUFFER_BYTES = 2 * 1024 * 1024;
/** The tapbacks a web message can carry: the channels' own MessageReaction set (iMessage tapback kinds, Telegram emoji). */
export const WEB_REACTIONS = ["love", "like", "dislike", "laugh", "emphasize", "question"] as const satisfies readonly MessageReaction[];
export type WebReaction = (typeof WEB_REACTIONS)[number];
/**
 * The earlier message a web message answers, quoted to the agent with the
 * iMessage markers (channels/text-utils.ts). With `reaction` the message is
 * the tapback and carries no text or attachments.
 */
export const webReplySchema = z.object({
  text: z.string().max(WEB_REPLY_TEXT_LIMIT),
  reaction: z.enum(WEB_REACTIONS).optional(),
}).strict();
export type WebReply = z.infer<typeof webReplySchema>;
export const TODO_ID = /^t-\d{1,15}$/;
export const messageInputSchema = z.object({
  requestId: z.uuid(),
  targetId: z.string().max(128).optional(),
  text: z.string().trim().max(16_000),
  /** Staged uploads (POST /uploads) to attach, in order; at most 6 (see uploads.ts). */
  images: z.array(z.string().regex(/^[a-f0-9]{32}$/)).min(1).max(6).optional(),
  /** Staged non-image uploads, with the name and type the browser gave them
   *  (both sanitised when filed, exactly as iMessage's are); at most 6. */
  files: z.array(z.object({
    id: z.string().regex(/^[a-f0-9]{32}$/),
    name: z.string().max(1024),
    type: z.string().max(255),
  }).strict()).min(1).max(6).optional(),
  /** Resending an interrupted message: files it already filed (their paths, as
   *  its request lists them), attached again from where they are. Never a path
   *  the daemon did not file for an interrupted request. */
  refiled: z.array(z.string().min(1).max(4096)).min(1).max(6).optional(),
  /** `reply`: replying to (or, with `reaction`, reacting to) an earlier message. `shelf`: asking about a
   *  Shelf file (`<name>` or `<folder>/<name>`): the message names it to the agent and shows its card.
   *  `todo`: about an open todo, in the same way. */
  reply: webReplySchema.optional(), shelf: z.object({ path: z.string().min(1).max(512) }).strict().optional(),
  todo: z.object({ id: z.string().regex(TODO_ID) }).strict().optional(),
  /** The client it came from, when not the browser: set by the HTTP layer from
   *  `X-Tomo-Client` only (a body's own value is dropped), for the inbound stamp. */
  client: z.literal("ios").optional(),
}).strict().refine((input) => {
  const content = input.text.length > 0 || (input.images?.length ?? 0) > 0 || (input.files?.length ?? 0) > 0 || (input.refiled?.length ?? 0) > 0 || !!input.shelf || !!input.todo;
  // A reaction is the whole message; anything else needs content of its own.
  return input.reply?.reaction ? !content : content;
}, { message: "empty message" });
/** A non-image file a web message filed (memory/incoming-files): where, and what its notice said. */
export interface WebFiledFile { path: string; name: string; type: string; size: number; typeUnknown?: boolean }
export type MessageInput = z.infer<typeof messageInputSchema>;
export interface WebSession {
  id: string;
  title: string;
  /** `icon`: a space's line icon by name, or one emoji (`isSpaceIcon`), if the owner chose one. A client shows its default for one it does not know. */
  kind: "dm" | "group" | "space"; icon?: string;
  /** A space made as a project: its conversation is a coordinator with tools. Absent: not one. Fixed when the space is made. */
  project?: true;
  /** `attachments`: what a message written here may carry, the config's switches counted in ({@link WebAttachmentKinds}). Absent from an older server. */
  writable: boolean; attachments?: WebAttachmentKinds;
  /** Links in it get cards (GET …/link-preview). Absent: they stay links. */
  linkPreviews?: boolean;
  stats: Pick<SessionStats, "contextUsed" | "contextMax" | "contextEstimated">;
  lastActiveAt: number | null;
  /**
   * When Tomo last said something this conversation shows (ms, the server's clock): the `at` of the last `block`
   * event, or of the last recorded message of Tomo's (a reply on any channel, a notice). Not moved by the owner's
   * messages, a turn that says nothing (`NO_REPLY`), tools, typing or compaction, all of which move `lastActiveAt`.
   * `null`: nothing said yet, or not known (no registry entry, or said before the server kept it). Absent from an older server.
   */
  lastReplyAt: number | null;
}
/** `setupRequired`: `owner`, none configured; `ambiguous`, several older conversations match and none is picked yet. */
export interface WebCatalog { sessions: WebSession[]; ownerId: string | null; setupRequired: false | "owner" | "ambiguous";
  /** The spaces' list could not be read: `sessions` has none of them, which says nothing of whether there are any. */
  spacesUnreadable?: true }
/** `unknown`: may or may not have run (handed to the SDK, then the turn
 *  failed). `interrupted`: accepted, then the daemon restarted before it
 *  settled; never re-run automatically. Neither is retried. */
export type RequestState = "queued" | "running" | "completed" | "refused" | "failed" | "unknown" | "interrupted";
/** `images` / `files`: where an owner's attached images (incoming-images) and other files (incoming-files) were filed, while the request's text is kept. */
export interface WebRequest { requestId: string; state: RequestState; sessionId?: string; responseTurnId?: string; joined?: boolean; handedOff?: boolean;
  /** The agent has read (the SDK consumed) this message. In memory only; restored completed requests count as read. */
  read?: boolean; text?: string; timestamp?: number; images?: string[]; files?: WebFiledFile[];
  /** What this message replied or reacted to; its text cut to {@link WEB_REQUEST_QUOTE_LIMIT} code points. Kept while `text` is. */
  /** The Shelf file it asked about (ShelfRef: its title and kind as they were, for its card). Kept while `text` is. */
  reply?: WebReply; shelf?: ShelfRef;
  /** The todo it asked about, its title as it was. Kept while `text` is. */
  todo?: WebTodoRef;
  /** It picked an option of a question: the question shows it (`WebDecision.picked`), so it has no bubble of its own. A click has no `text` either. */
  picked?: true }
export interface WebTodoRef { id: string; title: string }
/** Code points of a reply's quoted text a request keeps for its pending bubble. */
export const WEB_REQUEST_QUOTE_LIMIT = 200;
/**
 * `group`: in the owner's conversation, a message said in a group summoned into it: the group's title
 * (absent when unknown), who said it, `owner` when the channel verified the owner did (absent: someone
 * else, or a record too old to say), and its words without the `[group …] <name>: ` head `content` keeps.
 * Absent on everything else, and from an older Tomo.
 * `decision`: Tomo's message puts this question to the owner. A client that shows the options shows
 * `decision.question` in place of `content`, which is the question and its options as numbered text.
 * Absent on everything else, for a question no longer kept, and from an older Tomo.
 * `picked`: the owner's message picked an option; `content` is the line Tomo reads about it.
 * `pictureSizes`: the natural width and height of the pictures its markers name, by path, so the page can
 * keep their room before they load. Without those whose size could not be read, and from an older Tomo.
 */
export interface HistoryMessage extends Omit<SessionMessage, "groupOrigin" | "inboxId" | "picked" | "asks"> { id: string; group?: WebGroupLine; decision?: WebDecision; picked?: WebPickedAnswer; pictureSizes?: Record<string, [width: number, height: number]> }
interface WebGroupLine { title?: string; sender: string; owner?: true; text: string }
/** `previous`: the message before this page's first, without its words, to tell its turn's tool calls from the next one's (`saidAt`: when a reply's last words were written). Set exactly with `nextCursor`; absent from an older daemon. */
export interface HistoryPage { messages: HistoryMessage[]; nextCursor: string | null; previous?: { id: string; role: HistoryMessage["role"]; at: number; saidAt?: number }; revision?: string }
type WebTaskState = "running" | "completed" | "failed" | "stopped" | "ended";
/** As the Tasks rail lists them: never archived ones; ended ones for SUBSESSION_ENDED_VISIBLE_MS. */
export type WebSubsessionStatus = "queued" | "active" | "waiting" | "finished" | "cancelled" | "failed";
export interface WebSubsession {
  /** `s1`, `s2`, … */
  id: string;
  title: string;
  status: WebSubsessionStatus;
  /** Set when status is `waiting`, except while its question is the main session's to answer: `owner` once that session put it to the owner with options and until they pick one. */
  waitingOn?: "owner" | "external";
  /** Finished, and its report asks the owner to do this: shown as "Needs you" until done. */
  ownerAction?: string;
  /** Which of its reports `ownerAction` belongs to (1, 2, …): what the Done button answers. Set exactly with ownerAction. */
  reportSeq?: number;
  /** Never set (a question is the main session's to answer); kept for clients that read it. */
  ask?: string;
  /** What it is doing now: the plan step it marked in progress (task_plan). */
  step?: string;
  /** Finished: what came of it, the first line its report says it in. Absent from an older Tomo. */
  result?: string;
  /** How far its plan has got: steps done since it was started (or last reopened), of those and the ones ahead. Open tasks with a plan set in this stretch only. */
  progress?: { done: number; total: number };
  /** A turn is running on it right now. */
  working: boolean;
  /** Waiting, but its own background work still runs and will wake it: shown as working. */
  background?: true;
  /** Finished, and the running turn has what the owner wrote after its report (not one still waiting for a turn). `status` stays finished until the task reopens itself. */
  answering?: true;
  /** The model id its turns run on (its own, else the configured default), resolved: e.g. claude-sonnet-5-6. */
  model?: string;
  /** `managed`: Anthropic's cloud (Claude Managed Agents); `acp`: another vendor's agent CLI here (see `agent`). */
  backend?: "managed" | "acp";
  /** backend acp: the agent's label ("Codex"), on the owner's subscription with that vendor; quota unknown. */
  agent?: string;
  /** backend managed: what it has spent so far (list price) and its cap, in US dollars. */
  spentUsd?: number;
  budgetUsd?: number;
  createdAt: number;
  lastActivityAt: number;
  endedAt?: number;
  /** Active time so far, the current stretch included. */
  activeMs: number;
  /** Changes whenever its conversation does: an open chat re-reads on a new value. */
  revision: number;
  /** The owner may write to it (not cancelled or failed). */
  writable: boolean;
  /** Context filled when its last turn ended, in tokens (`max`: the window). Absent when unknown or it will not run again. */
  context?: { used: number; max?: number };
  /** The pull and merge requests it opened itself, oldest first (at most 10). Absent when none. */
  pullRequests?: WebPullRequest[];
  /**
   * Started by a group's own chat, not the owner's conversation: that group, as the
   * sessions list names it (`sessionId` is its `WebSession.id`; `title` its chat's
   * name, absent while unknown). Absent for the owner's own tasks and from an older Tomo,
   * which lists only those.
   */
  group?: WebSubsessionGroup;
  /**
   * The session that owns the task when it is neither the owner's conversation nor a group: one of the
   * owner's projects, whose coordinator its words and report go to. Only when the request asked for
   * them (`?projects=1`). A client reads a `kind` it does not know as "somewhere else", not as an error.
   */
  parent?: WebSubsessionParent;
}
export interface WebSubsessionGroup { sessionId: string; title?: string }
/** `sessionId`: the project's conversation, as the sessions list names it. */
export interface WebSubsessionParent { kind: "project"; sessionId: string; title?: string }
/** Fields after `number` are what `gh` / `glab` last said, all absent while unknown (only a link). */
export interface WebPullRequest {
  /** https, checked: safe to open. */
  url: string;
  provider: "github" | "gitlab";
  /** Shown as #12 (GitHub) or !12 (GitLab). */
  number: number;
  state?: "open" | "draft" | "merged" | "closed";
  /** Its checks (GitHub) or pipeline (GitLab); absent when it has none, and once merged or closed. */
  ci?: "running" | "passed" | "failed";
  /** Written by whoever can edit the request: plain text, one line, never markup. */
  title?: string;
  additions?: number;
  deletions?: number;
}
/** One line of the owner ↔ task conversation (what the owner wrote, and what the task said back through its tools). */
interface WebSubsessionEntry {
  seq: number;
  at: number;
  from: "owner" | "task";
  /** owner: "message"; task: the tool that said it, or "fallback". */
  kind: "message" | "notify" | "reply" | "ask" | "fallback";
  text: string;
  /** Files sent with it (count only). */
  files?: number;
}
export interface WebSubsessionDetail extends WebSubsession {
  brief: string;
  /** The brief was cut for the browser. */
  briefTruncated?: boolean;
  /** The owner's own words, quoted at spawn. */
  quote?: string[];
  waitingReason?: string;
  /** The question with options it waits on (a group's task never has one): `open` (before the owner was asked too) or `picked`. Answered with `to: "task"`. */
  decision?: WebDecision;
  conversation: WebSubsessionEntry[];
  /** The steps not done, in order: still ahead in an open task, all `left` in a finished one. Absent when none, or cancelled or failed. */
  plan?: WebSubsessionPlanStep[];
  /** Plan steps done, oldest first (the checklist's ticked lines). Absent when none. */
  doneSteps?: WebSubsessionDoneStep[];
  /** Decisions and updates, newest first, with the lifecycle's milestones among them. Absent when none. */
  updates?: WebSubsessionUpdate[];
  /** What the task saved with task_checkpoint: its side effects so far, what it ruled out. */
  checkpoint?: string;
  /** Reports a later one replaced before they were read, oldest first (the newest few). */
  earlierReports?: WebSubsessionEarlierReport[];
  /**
   * The reports later ones replaced, read or not, oldest first (the newest 5 since Tomo keeps
   * them). `round`: 1 for the task's first report, one more each time it was reopened and finished again.
   * `at`: when it was made; `after`: the `seq` of the last conversation entry there was then (0: none), so it
   * comes right after that entry, or first when that one is no longer sent. Both absent when an older record does
   * not say: it comes somewhere before the next round's.
   */
  pastReports?: WebSubsessionPastReport[];
  report?: string;
  reportTruncated?: boolean;
  /** The files the latest report carries, in the order the task gave them; with `report`, absent when none. */
  attachments?: WebSubsessionAttachment[];
  /** The latest report's round, time and place in the conversation (as in `pastReports`), with `report`. */
  reportRound?: number;
  reportAt?: number;
  reportAfter?: number;
  /** The times its conversation was compacted (failed tries left out), oldest first. Absent when none. */
  compactions?: WebSubsessionCompaction[];
}
/**
 * `available: false`: off, or unreadable now. `searched`: `tasks` are the
 * matches for `?q=`; an older tomo ignores `q` and sends its list.
 */
export interface WebSubsessionList { available: boolean; searched?: true; tasks: WebSubsession[] }
/** The owner's message to one of their sub-sessions (the same as `/s <id> <text>` in their DM). */
export const subsessionMessageSchema = z.object({ requestId: z.uuid(), text: z.string().trim().min(1).max(16_000) }).strict();
export type SubsessionMessageInput = z.infer<typeof subsessionMessageSchema>;
/** `duplicate`: this request id had already been delivered (a retry); nothing was added. */
export interface WebSubsessionMessageResult { status: "delivered" | "duplicate"; task: WebSubsession }

/** The owner did what a finished task's report asked (the web Done button; the same as `/s <id> done <report>`). */
export const subsessionDoneSchema = z.object({ report: z.number().int().min(1).max(1_000_000) }).strict();
export type SubsessionDoneInput = z.infer<typeof subsessionDoneSchema>;
export interface WebSubsessionDoneResult { task: WebSubsession }
/** A sub-session id as the routes accept it. */
export const SUBSESSION_ID = /^s[1-9]\d{0,8}$/;
/** Wider than `SUBAGENT_ID` in the task routes (no `.` or `:`): such a task is listed but every route answers 404. */
export const BOARD_TASK_ID = /^[A-Za-z0-9_.:-]{1,64}$/;

/** A subagent / background task for the read-only "working now" panel. */
export interface WebTask {
  /** For a sub-session's task (`subsessionId` set), an id of its own in no catalog. */
  sessionId: string;
  /** Set when it is the work of one of the owner's sub-sessions (`s12`): shown in that task's view, not as a conversation's. */
  subsessionId?: string;
  taskId: string;
  taskType: string;
  subagentType?: string;
  /** Model id from the subagent's transcript, once known (e.g. claude-opus-5-6). */
  model?: string;
  description: string;
  parentTaskId?: string;
  ambient: boolean;
  /** In the SDK's background set: runs on after Tomo replied. Absent: a tool call the turn waits on. */
  background?: true;
  /** Daemon clock, ms epoch. */
  startedAt: number;
  endedAt?: number;
  state: WebTaskState;
  lastTool?: string;
  summary?: string;
  totalTokens?: number;
  toolUses?: number;
}
/** A web page a turn used: a WebFetch URL, or a link a WebSearch returned. http(s) only, clipped and scrubbed. */
export interface WebSource { url: string; title?: string }
type TodoStatus = "pending" | "in_progress" | "completed";
/** One entry of the agent's todo list (TodoWrite). `activeForm`: the present-tense label shown while it is in progress. */
export interface TodoEntry { content: string; status: TodoStatus; activeForm?: string }
/**
 * One of Tomo's own tools as the page shows it, fields clipped and scrubbed
 * (src/web/activity.ts). `kind` is the name without `mcp__tomo-internal__`; an
 * unknown kind shows the plain tool line.
 */
export type ToolActivity =
  | { kind: "task_spawn"; title: string; brief: string; briefTruncated?: true; model?: string; quoted?: true }
  /** `withOwner`: never set; kept for clients that read it. */
  | { kind: "task_message"; id: string; text: string; textTruncated?: true; withOwner?: true }
  | { kind: "task_cancel" | "task_done" | "task_needs_owner"; id: string; reason?: string }
  | { kind: "task_status"; id?: string }
  /** `text` without MEDIA:/STICKER: tags; `chars`: the whole length; `targetId`: the WebSession.id it went to. `project`: one project's message to another; `target` is then the title as it was asked for (none when it named a key). `main_notify`: a project's note to the owner's main conversation. */
  | { kind: "send_message"; target: string; toOwner?: true; targetId?: string; mode: "direct" | "delegate"; text: string; textTruncated?: true; chars: number; media?: string[]; stickers?: number;
    replyTo?: string; effect?: string; project?: true } | { kind: "main_notify"; text: string; textTruncated?: true; chars: number }
  | { kind: "react_to_message"; target: string; reaction: string; remove?: true }
  | { kind: "edit_message" | "unsend_message"; target: string }
  | { kind: "rename_group_chat"; target: string; title: string }
  | { kind: "list_sessions" | "schedule_list" | "home_check" | "list_people" | "pet_status" }
  | { kind: "todo_add"; title: string; next: string; waitingOn: "me" | "owner" | "external"; reviewIn?: string; ref?: string }
  | { kind: "todo_resolve"; id: string; action: "done" | "drop" | "snooze" | "handoff"; until?: string; reason?: string; evidence?: string; next?: string }
  | { kind: "todo_list"; filter: "due" | "mine" | "owner" | "all" }
  /** `session`: where it delivers, when not here; `sessionId`: that conversation's WebSession.id. */
  | { kind: "schedule_create"; name: string; schedule: string; message: string; messageTruncated?: true; session?: string; sessionId?: string; once?: true }
  | { kind: "schedule_remove"; id: string }
  | { kind: "schedule_enable"; id: string; enabled: boolean }
  | { kind: "request_permission"; path: string; access: "read" | "write"; reason: string }
  | { kind: "request_credential"; name: string; purpose: string }
  | { kind: "pet_feed"; treat?: true }
  | { kind: "pet_play"; activity?: string }
  | { kind: "pet_sleep"; action: "sleep" | "wake" }
  | { kind: "pet_hatch"; name: string }
  /** `query`: the first phrasing; `more`: how many others the call searched. */
  | { kind: "recall_conversation"; query?: string; more?: number }
  | { kind: "lcm_rollup"; level: "daily" | "weekly" | "monthly" | "yearly"; period?: string }
  | { kind: "upsert_person"; name: string }
  /**
   * `path` relative to memory/. `old` / `new` clipped to 80 characters.
   * `pathAltered`: the shown path is not exact, so it is not a link.
   */
  /** `added` / `removed`: the lines themselves, as in the file (`linesTruncated`: there are more). Absent when the call does not hold them (`content_file`), and from an older Tomo. */
  | { kind: "memory_write"; path: string; pathAltered?: true; created?: true; chars?: number; added?: string; linesTruncated?: true }
  | { kind: "memory_str_replace"; path: string; pathAltered?: true; old: string; new: string; removed?: string; added?: string; linesTruncated?: true }
  | { kind: "memory_append"; path: string; pathAltered?: true; lines: number; added?: string; linesTruncated?: true }
  | { kind: "memory_move"; from: string; to: string; pathAltered?: true }
  | { kind: "memory_delete"; path: string; pathAltered?: true }
  | { kind: "memory_read"; path: string; pathAltered?: true }
  | { kind: "memory_list"; prefix?: string } | { kind: "memory_search"; query: string };
/**
 * What a successful internal tool result says happened (src/web/activity.ts).
 * `noop`: it returned normally but nothing happened. `note`: it went through, and
 * something about it went wrong (never a plain remark on how it went).
 */
export interface ToolOutcome {
  id?: string; status?: string; count?: number; note?: string; noop?: string;
  delivery?: "passed" | "queued" | "released" | "held";
  lifecycle?: "once" | "recurring"; nextRunAt?: number; enabled?: boolean;
  /** A to-do's line as the tool printed it: `title` (with its next step when that differs, as printed), `review` (its date, as written: "Nov 17"), `due` (that date has passed), `snoozes` / `maxSnoozes`. */
  title?: string; review?: string; due?: true; snoozes?: number; maxSnoozes?: number;
  /** A recurring scheduled task's schedule: every `everyMs`, or the cron expression `cron` (in `tz`). */
  everyMs?: number; cron?: string; tz?: string;
  /** Its schedule is a single date: it fires once, whatever `lifecycle` says about keeping the job. */
  firesOnce?: true;
  /** request_credential: the channel the owner was asked on. `to`, send_message to another project: the one it went to. */
  channel?: string; to?: WebProjectRef;
  /** react_to_message's target as the daemon picked it; shown on the one message matching all three, or nowhere. */
  reacted?: { channel: string; at: number; text: string };
}
/** One entry of a subagent's transcript, as the read-only task view shows it. */
export type SubagentItem =
  | { kind: "text"; id: string; text: string; truncated: boolean; ts?: number }
  /** `sources`: the page a WebFetch call reads. */
  | { kind: "tool"; id: string; toolUseId: string; name: string; summary: string; input: string; inputTruncated: boolean; ts?: number;
    sources?: WebSource[];
    /** `summary` is words the model wrote (a Bash description), not a command: shown in the text face. */
    prose?: true;
    /** One of Tomo's own tools, read from its raw input: the page shows a card or a sentence (absent: the plain line). */
    activity?: ToolActivity;
    /** Server-side only (session-tools.ts): the call reached memory/private, so its output is withheld. Never sent. */
    privateOutput?: boolean }
  /** `images`: image blocks in the output, counted (those not in `pictures` show as a chip). `pictures`: main chat only. `sources`: a WebSearch result's links. */
  | { kind: "result"; id: string; toolUseId: string; output: string; truncated: boolean; isError: boolean; images?: number; pictures?: ToolPicture[]; ts?: number; sources?: WebSource[];
    /** An internal tool's result, read (main chat only, where the call is paired on the server). `reason`: a failure without its "x failed: " prefix. */
    outcome?: ToolOutcome; reason?: string }
  /** A TodoWrite call, parsed: the whole list as the agent wrote it (at most MAX_TODOS entries; `more` says how many were left out). */
  | { kind: "todos"; id: string; toolUseId: string; todos: TodoEntry[]; more?: number; ts?: number }
  /** A message sent to the subagent while it ran (not its first prompt, which is the brief). */
  | { kind: "message"; id: string; text: string; truncated: boolean; ts?: number }
  /** A subagent's (non-empty) thinking block, clipped like text; shown folded. Never in the main chat's tool items. */
  | { kind: "thinking"; id: string; text: string; truncated: boolean; ts?: number };
/** A tool call as either view counts it: an ordinary call, or a parsed TodoWrite. */
export type CallItem = Extract<SubagentItem, { kind: "tool" | "todos" }>;
/** The prompt the subagent was given: the first entry of its transcript. */
export interface SubagentBrief { text: string; truncated: boolean }
/** Complete lines only: page back with `before=start`, tail with `after=end`. `unreadable`: lines not recognised. */
export interface SubagentPage { items: SubagentItem[]; start: number; end: number; size: number; hasEarlier: boolean; unreadable?: number }
/** Read on with `after=end&transcript=…`; `complete`: the scan reached the requested time or the start; `unreadable`: lines read for this answer that the reader did not recognise. */
export interface SessionTools { items: SubagentItem[]; end: number; transcript: string; complete: boolean; unreadable?: number;
  /** The turns that began in the lines read, in order: each prompt's line (`offset`, as in an item's id `<offset>:<index>`) and time. Absent when none did, and from an older daemon. */
  turns?: Array<{ id: string; offset: number; at: number }> }
/** The end of a shell/Monitor task's output (SDK `get_task_output`: at most the last 8 KiB). */
export interface TaskOutput { output: string; size: number }
/** One subscription usage window for the Plan usage card. */
export interface WebUsageWindow {
  id: string; label: string; group: "session" | "weekly" | "other"; scoped: boolean;
  /** The endpoint's limit kind and scope, for a client to word the window in its own language
   *  (`label` is the daemon's English wording; absent on older daemons). */
  kind?: string; model?: string; surface?: string;
  /** 0–100, or null. */
  percent: number | null;
  /** ms epoch, or null. */
  resetsAt: number | null;
  active: boolean; elevated: boolean;
}
export interface WebUsageProfile {
  name: string;
  selected: boolean;
  state: "available" | "exhausted" | "unknown";
  observedAt?: number;
  windows: WebUsageWindow[];
}

/** `state`: ok, empty (no windows), or why it failed. */
export interface WebUsage {
  profiles?: WebUsageProfile[];
  state: "ok" | "empty" | "api_key" | "no_token" | "credentials_unreadable" | "token_expired" | "refresh_pending"
    | "unauthorized" | "network" | "timeout" | "http_error" | "bad_response" | "unavailable";
  message?: string;
  windows: WebUsageWindow[];
  plan?: string;
  /** When the daemon last asked the endpoint (ms epoch). */
  fetchedAt: number;
  /** When the windows shown were read (ms epoch); null if never. */
  updatedAt: number | null;
  /** The windows are from an earlier read; the last attempt failed. */
  stale?: boolean;
  /** A forced refresh before this is served from cache. */
  nextRefreshAt: number;
  /** When the cached value expires (ms epoch): the card schedules its next read from this. */
  expiresAt: number;
  /** The daemon's clock when it answered: the browser converts every time above to its own clock with it. */
  serverNow: number;
}
/** Above the daemon's own usage deadline and under the 30 s socket timeout, so slowness is a "timeout" state. */
export const USAGE_RPC_TIMEOUT_MS = 24_000;
/** An MCP reconnect waits on the SDK (the daemon gives up at 20s); under the HTTP socket timeout too. */
export const MCP_RECONNECT_RPC_TIMEOUT_MS = 24_000;
/** tasks: sub-sessions' own turns plus the turns their owning session ran for them. */
export type WebCostCategory = "you" | "background" | "scheduled" | "tasks";
export type WebCostSplit = Record<WebCostCategory, number>;
export interface WebCostDay {
  date: string;
  costUsd: number;
  turns: number;
  byCategory: WebCostSplit;
  /** Before the first ledger row: nothing was recorded (not "a $0 day"). */
  recorded: boolean;
  /** Holds rows charged too high (before 2026-09-23, UsageLedgerRow.overcounted): shown marked, never compared. */
  overcounted: boolean;
  /** Rebuilt from the activity log (backfill.ndjson). */
  backfilled: boolean;
}
/** One local clock hour, summed over the range. */
export interface WebCostHour { hour: number; costUsd: number; turns: number; byCategory: WebCostSplit }
/** One group's spend (WebCost.groups). */
export interface WebCostGroup {
  /** The web session id of its conversation, when the browser can open it. */
  id?: string;
  label: string;
  /** In the range. */
  costUsd: number;
  turns: number;
  /** On the owner's day today, as its budget counts it. */
  todayUsd: number;
  /** Its `budget.dailyUsd`; absent: no cap. */
  dailyUsd?: number;
}
export interface WebCostSession {
  /** The web session id when the browser can open it (owner DM, groups). */
  id?: string;
  label: string;
  /** task: a sub-session (`task:<id>`), labelled `s3 · title`. */
  kind: "dm" | "group" | "other" | "task";
  costUsd: number;
  turns: number;
  byCategory: WebCostSplit;
}
/** One sub-session over the range: its own turns plus what its owning session spent on it. */
export interface WebCostTask {
  /** `s3`. */
  id: string;
  /** `s3 · title`. */
  label: string;
  /** selfCostUsd + relayCostUsd. */
  costUsd: number;
  /** The task's own turns (`task:<id>`), its compaction summary calls included. */
  selfCostUsd: number;
  /** Turns the owning session ran for this task alone (its report, what it was handed for the owner). */
  relayCostUsd: number;
  /** The task's own turns. */
  turns: number;
}
export interface WebCostTasks {
  /** Costliest first. */
  list: WebCostTask[];
  /** Sums over every task in the range: their own turns, and the relay turns tied to one of them. */
  selfCostUsd: number;
  relayCostUsd: number;
  /** Relay turns tied to no single task. */
  unattributedRelayCostUsd: number;
}
export interface WebCostCron {
  /** null: scheduled turns with no job (LCM rollups, nudges, unpaired backfilled cron turns). */
  jobId: string | null;
  name: string;
  costUsd: number;
  runs: number;
}
export interface WebCostModel {
  model: string;
  costUsd: number;
  /** Turns the model worked in. A turn that used two models counts for both, so these can add up to more than totals.turns. */
  turns: number;
  /** costUsd by who started the turn, as in totals.byCategory. */
  byCategory: WebCostSplit;
  tokens: { input: number; output: number; cacheRead: number; cacheCreated: number };
}
export interface WebCostTurn {
  ts: number;
  date: string;
  session: { id?: string; label: string; kind: WebCostSession["kind"] };
  category: WebCostCategory;
  /** The ledger's finer source (owner, group, cron, heartbeat, task, task-relay, …). */
  source: string;
  /** task / task-relay: the sub-session the turn was for. */
  taskId?: string;
  jobName?: string;
  costUsd: number;
  durationMs?: number;
  /** Main-loop tool calls; absent on rows from before it was recorded. */
  tools?: number;
  /** SDK round trips (`num_turns`). */
  numTurns?: number;
  /** Start of the message that triggered the turn, credentials scrubbed. */
  trigger?: string;
  overcounted?: true;
  backfilled?: true;
}
/** A rolling window ending today. `comparable: false`: it holds an over-counted day, so no ratio is given. */
export interface WebCostPeriod { from: string; to: string; costUsd: number; comparable: boolean }
export interface WebCostGlance {
  today: string;
  /** Today and the six days before. */
  thisWeek: WebCostPeriod;
  /** The seven days before thisWeek. */
  lastWeek: WebCostPeriod;
  /** thisWeek / lastWeek; null when either is not comparable or lastWeek is $0. */
  weekRatio: number | null;
  last30: WebCostPeriod;
  /** Median of the last 30 recorded, not over-counted days; null with none. */
  typicalDay: { costUsd: number; days: number } | null;
  /** Costliest of those days. */
  busiestDay: { date: string; costUsd: number } | null;
}
export interface WebCostLimitWindow {
  window: string;
  label?: string;
  group?: "session" | "weekly" | "other";
  scoped?: boolean;
  percent?: number;
  resetsAt?: string;
  status?: string;
}
/** The newest quota sample in `limits.ndjson`; null when there is none. */
export interface WebCostLimits { sampledAt: string; source: string; windows: WebCostLimitWindow[] }
/**
 * `GET /api/v1/cost?from&to`, from the usage ledger. Dollars are estimates at
 * list prices, never a bill. Dates `YYYY-MM-DD` in `timeZone` (the owner's).
 */
export interface WebCost {
  from: string;
  to: string;
  timeZone: string;
  /** Ms epoch of the earliest ledger row; null: the ledger is empty. */
  recordedSince: number | null;
  totals: { costUsd: number; turns: number; byCategory: WebCostSplit; overcountedCostUsd: number };
  days: WebCostDay[];
  hours: WebCostHour[];
  sessions: WebCostSession[];
  /** The Tasks category, task by task. totals.byCategory.tasks = selfCostUsd + relayCostUsd + unattributedRelayCostUsd. */
  tasks: WebCostTasks;
  crons: WebCostCron[];
  /** Costliest first, each with the sub-sessions it owns and its daily cap. Absent from older servers. */
  groups?: WebCostGroup[];
  /**
   * From rows that carry the split; `unsplitCostUsd` is the rest, so the two
   * add up to the totals. Negative where a row's models claim more than it cost.
   */
  models: WebCostModel[];
  unsplitCostUsd: number;
  /** Turns whose row names no model; unrelated to `unsplitCostUsd` (such a turn may be free). */
  unsplitTurns: number;
  unsplitByCategory: WebCostSplit;
  /** Billed to the API key, so in none of the other figures (subscription estimates). */
  cloud: { costUsd: number; list: { id: string; label: string; costUsd: number }[] };
  topTurns: WebCostTurn[];
  /** Relative to today, whatever the range. */
  glance: WebCostGlance;
  limits: WebCostLimits | null;
  generatedAt: number;
}
/** `retry` and `tool` lapse as the turn moves on; `refusal`, `error` and `stopped` stay until the next message. */
export type WebTurnStatus =
  | { kind: "retry"; attempt: number; max: number; delayMs: number; error: string }
  | { kind: "tool"; tool: string; elapsed: number }
  | { kind: "refusal"; model: string; fallbackModel?: string; category?: string }
  | { kind: "error"; error: string }
  | { kind: "stopped" };
/** The subscription's rate-limit state as the SDK last reported it (`rate_limit_event`). */
export interface WebRateLimit {
  status: "allowed" | "allowed_warning" | "rejected";
  /** five_hour, seven_day, seven_day_opus, … */
  limit?: string;
  /** ms epoch. */
  resetsAt?: number;
  /** 0–100. */
  utilization?: number;
  overage?: boolean;
  /** Daemon clock when it was reported (ms epoch). */
  at: number;
}
// ---- Tomo's home (see src/home/scene.ts) ----
/** A file in `<workspace>/shelf/` or one of its folders; file routes take `<folder>/<name>` (shelfPath). */
export interface WebShelfItem { name: string; folder?: string; kind: ShelfKind; title: string; size: number; updatedAt: number }
/** A folder on the Shelf (one level only): how many files it has, its newest file's time (absent when empty), its files; `truncated` when fewer are listed than it holds. */
export interface WebShelfFolder { name: string; count: number; updatedAt?: number; items: WebShelfItem[]; truncated?: true }
/**
 * Top files newest first (at most 500); folders most recently changed first
 * (at most 200 of 500 files each; older clients read `items` only).
 * `truncated`: a limit (10,000 entries looked at, 2,000 listed) cut something.
 * `pins`: what the owner pinned to the top, newest first: `<name>`, `<folder>/<name>`, or a folder `<folder>/` (absent from a server before pins). */
export interface WebShelf { items: WebShelfItem[]; folders: WebShelfFolder[]; truncated?: true; pins?: string[] }
/** A shelf file moved to the trash (DELETE /api/v1/shelf/file, `{ name, updatedAt as shown, confirm }`): `id` puts it back (POST /api/v1/shelf/restore) until `expiresAt`; the restore answers `{ item }`, and `{ item: null }` when the file was put back but could not be listed just after. */
export interface WebShelfTrashed { id: string; name: string; folder?: string; expiresAt: number }

/** Always valid: with `problems`, `scene` is the last good one (or the starter). `revision` changes with scene or an asset. */
/** `models`: the 3D models the scene draws, by file name, in numbers (GET /home/models/<name> has the file); a part whose model is not listed is left out. Absent when it draws none. */
/** `pictures`: the pictures the scene hangs that can be used, by file name, each with a token that changes with its file; one the scene names that is not listed has an empty panel. Absent when it names none. */
export interface WebHome { scene: HomeScene; revision: string; starter: boolean; problems?: string[]; models?: Record<string, ServedModel>; pictures?: Record<string, string>; status: HomeStatus }
/** A picture of the room as a browser drew it, for Tomo to look at: a PNG as base64, at most HOME_SNAPSHOT_MAX_BYTES decoded. */
export const HOME_SNAPSHOT_MAX_BYTES = 1024 * 1024;
export const homeSnapshotSchema = z.object({ requestId: z.uuid().optional(), revision: z.string().max(80), png: z.string().min(1).max(Math.ceil(HOME_SNAPSHOT_MAX_BYTES * 4 / 3) + 4).regex(/^[A-Za-z0-9+/]+={0,2}$/) }).strict();
/** Name and purpose only: no event, snapshot or response ever carries a value. */
export interface WebCredentialRequest { id: string; name: string; purpose: string; expiresAt: number }
/** The card's answer (POST /credentials/<id>): the value, or a refusal. Its own route, never /messages. */
export const credentialSubmitSchema = z.union([
  z.object({ value: z.string().min(1).max(8192) }).strict(),
  z.object({ cancel: z.literal(true) }).strict(),
]);
export type WebCredentialSubmit = z.infer<typeof credentialSubmitSchema>;
/** Answer to the card: the value was stored, or the request was refused. Never echoes the value. */
export interface WebCredentialResult { status: "stored" | "cancelled" }
/**
 * One per group. `action`: a tool call the group's turn may not make by
 * itself (path empty), allowed once or denied.
 */
export interface WebPermissionRequest { id: string; code: string; group: string; path: string; access: "read" | "write"; reason: string; command?: string; expiresAt: number; action?: { tool: string; summary: string } }
/** The card's answer (POST /permissions/<id>). */
export const permissionDecisionSchema = z.object({ decision: z.enum(["once", "always", "deny"]) }).strict();
export type WebPermissionDecision = z.infer<typeof permissionDecisionSchema>["decision"];
export interface WebPermissionResult { status: "allowed_once" | "allowed_always" | "denied"; grantId?: string }
/** Take back a group's Always allow (POST /permissions/revoke), by its grant id. */
export const permissionRevokeSchema = z.object({ grantId: z.string().regex(/^G-[A-HJ-NP-Z2-9]{6}$/) }).strict();
export interface WebPermissionRevokeResult { status: "revoked" }
/** A file (not a picture) the agent sent, filed in the outgoing media store: shown as a card, fetched as a download. */
export interface WebSentFile { id: string; name: string; size: number }
export type WebEvent =
  /**
   * `images` / `files`: what this block sent, filed in the outgoing media store (see outgoing-media.ts).
   * `at`: when the model finished writing it, on the clock of the tool calls' `ts`; absent on older daemons.
   */
  | { type: "block"; sessionId: string; requestId: string; turnId?: string; id: string; text: string; at?: number; images?: string[]; files?: WebSentFile[] }
  /** A block shown earlier was taken back (the SDK superseded the message it came from): drop it from the live view. */
  | { type: "block-retract"; sessionId: string; requestId: string; id: string }
  | { type: "request"; request: WebRequest }
  | { type: "invalidate"; sessionId?: string }
  /** The cron schedule may have changed (a job fired or finished). No payload: the page re-reads /cron. */
  | { type: "cron" }
  /**
   * The owner's sub-sessions changed (status, progress, a message either way). No payload: the page re-reads /subsessions.
   * `settings`: Tomo's `settings` tool changed one; the page re-reads /settings.
   */
  | { type: "subsessions" } | { type: "settings" }
  /**
   * `toolUseId` pairs a call with its end. `title` (started, the owner's own conversation only): the call's line as the
   * chat words it, in config `locale`; absent when it would say no more than the tool's name.
   */
  | { type: "tool"; sessionId: string; tool: string; toolUseId?: string; state: "started" | "completed" | "failed"; title?: string }
  /**
   * `tool-pictures`: the pictures of a call's result are kept now, so the page asks for that result again. Never says
   * which pictures: whether they may be shown is judged there.
   */
  | { type: "typing"; sessionId: string; active: boolean } | { type: "tool-pictures"; sessionId: string; toolUseId: string }
  /** The latest compact request changed state. */
  | { type: "compact"; request: WebCompactState }
  /** null: a new turn started, whatever the last one reported no longer applies. */
  | { type: "turn"; sessionId: string; status: WebTurnStatus | null }
  | { type: "rate-limit"; limit: WebRateLimit }
  /** The SDK's predicted next message for the composer; null withdraws it. */
  | { type: "suggestion"; sessionId: string; text: string | null }
  /** The home's scene or one of its pictures changed: the page re-reads /home. */
  | { type: "home"; revision: string }
  /** What Tomo is doing changed. Replaces the page's copy. */
  | { type: "home-status"; status: HomeStatus }
  /** Tomo wants to look at its home: an open Home page answers with POST /home/snapshot. */
  | { type: "home-look"; requestId: string }
  /** The open credential request for the card; null: none (answered, refused, expired). Replaces the page's copy. */
  | { type: "credential-request"; request: WebCredentialRequest | null }
  /** Every open permission request; empty: none. Replaces the page's copy. */
  | { type: "permission-requests"; requests: WebPermissionRequest[] }
  /** A question was put to the owner, or changed. Replaces the page's copy of that question, on its message too. */
  | { type: "decision"; decision: WebDecision }
  /** The open browser takeover (at most one); empty: none. Replaces the page's copy. */
  | { type: "takeovers"; takeovers: WebTakeover[] }
  /** All tasks of one session, live and recently ended. Replaces the page's copy for that session. */
  | { type: "tasks"; sessionId: string; tasks: WebTask[] }
  /** Tomo reacted to (null: took back its reaction on) one of the owner's web messages. */
  | { type: "reaction"; sessionId: string; requestId: string; reaction: WebReaction | null };
export interface EventEnvelope { id: string; event: WebEvent }
export interface WebBootstrap extends WebCatalog {
  epoch: string;
  csrfToken: string;
  cursor: string;
  requests: WebRequest[];
  blocks: Extract<WebEvent, { type: "block" }>[];
  /** Every visible session's tasks; replaces the client's whole task list. */
  tasks: WebTask[];
  /** Absent on older daemons. `homePage`: SHA-256 of the embedded room page, GET /home/page. */
  capabilities?: { streamBootstrap?: boolean; homePage?: string; screen: boolean; uploads?: boolean; files?: boolean; maxImageBytes?: number; maxFileBytes?: number; shelfDelete?: boolean; shelfPin?: boolean; shelfAsk?: boolean; todoActions?: boolean; todoAsk?: boolean; takeover?: boolean; spaces?: boolean; decisions?: boolean };
  /** The latest compact request, so a reload still shows it. */
  compact?: WebCompactState;
  /** `externalOrigin`: `web.externalOrigin` (the Tailscale Serve address) when set, where a copied link points; absent on older daemons. */
  rateLimit?: WebRateLimit; externalOrigin?: string;
  /** The standing prompt suggestion per session. */
  suggestions?: Record<string, string>;
  /** Tomo's reactions on the owner's web messages, by request id (absent on older daemons). */
  reactions?: Record<string, WebReaction>;
  /** What the UI calls the agent (config `agent.name`, else IDENTITY.md, else "Tomo"); absent on older daemons. */
  agentName?: string;
  /** Config `locale`: the UI's default language. Absent (unset, or an older daemon): the browser's language. */
  locale?: Locale;
  /** The open credential request, so a reload still shows the card (absent: none, or an older daemon). */
  credentialRequest?: WebCredentialRequest | null;
  /** The open permission requests, so a reload still shows their cards (absent: none, or an older daemon). */
  permissionRequests?: WebPermissionRequest[];
  /**
   * The questions put to the owner that are open or lately were, oldest first (absent: an older daemon,
   * or they cannot be read now). Newer than what a history page says of the same question.
   */
  decisions?: WebDecision[];
  /** The open browser takeover's card, so a reload still shows it (absent: none, or an older daemon). */
  takeovers?: WebTakeover[];
  /** Can this Tomo push to Tomo for iOS (`push.relay` and its key are set)? Absent: no relay, or an older daemon. */
  push?: { available: boolean };
}
/** One tick of the read-only screen view: a JPEG when live, otherwise why there is none. */
export interface WebScreenFrame { status: "live" | "locked" | "away" | "unconfirmed" | "unavailable" | "too_large"; capturedAt: number; jpeg?: string }
// ---- The Study (read-only workspace inspection) ----
interface WebMemoryEntry { path: string; kind: "directory" | "file" }
/** A persona file at the workspace root: the Memory page's Core self section (`src/web/persona-files.ts`). */
export type WebPersonaName = "SOUL.md" | "AGENT.md" | "IDENTITY.md" | "CONTINUITY.md";
/** `content` and `rev` when readable; else `missing` (built-in default used), `unreadable` (a link), `tooLarge`. */
export interface WebPersonaFile { name: WebPersonaName; content?: string; rev?: string; modifiedAt?: number; missing?: true; unreadable?: true; tooLarge?: true }
/** `GET /api/v1/persona`: the four files, always in the same order. `PUT /api/v1/persona/<name>` answers with one. */
export interface WebPersonaList { files: WebPersonaFile[] }
export interface WebMemoryTree { entries: WebMemoryEntry[]; truncated: boolean; missing: boolean }
export interface WebMemoryFile {
  path: string; content: string; modifiedAt: number; hiddenLines: number;
  /** The frontmatter `description:`; absent when there is none (and on older daemons). */
  description?: string;
  /** Where the Memory page files it (`src/web/memory-view.ts`); absent on older daemons. */
  category?: WebMemoryCategory;
  /** The parsed people record, when `category` is `person` or the owner's own card. */
  person?: WebMemoryPerson;
  /**
   * `src/memory/public-marks.ts`: lines changed in 7 days and open findings.
   * Never a finding's reason or quoted text. Absent: no loop data.
   */
  marks?: WebMemoryFileMarks;
}
type WebMemoryWriteOrigin = "turn" | "auto" | "pass" | "upkeep" | "group" | "task" | "outside" | "other";
type WebMemoryCheckStatus = "open" | "parked" | "waiting-owner";
export interface WebMemoryFileMarks {
  changed: Array<{ from: number; to: number; at: number; origin: WebMemoryWriteOrigin }>;
  checks: Array<{ id: number; lens: string; verdict: "fail" | "hold"; status: WebMemoryCheckStatus; createdAt: number; from?: number; to?: number }>;
}
/** On a list item: its last change in the last 7 days, and how many findings on it are still to be handled. */
export interface WebMemoryMarks { changedAt?: number; openChecks: number }
/** The loop's numbers, over public files only (lower than `tomo memory status` when private files have some). */
export interface WebMemoryLoop {
  lastRunAt?: number;
  /** Changes in the last 7 days the check judged, and those still waiting. */
  checked: number; waiting: number;
  open: number; parked: number; waitingOwner: number;
  /** Files changed today; files changed outside the memory tools in the last 7 days; topics without a usable description. */
  changedToday: number; outside: number; noDescription: number;
}
/** `GET /api/v1/memory/checks`: the findings still to be handled on public files, newest first. What, never why. */
export interface WebMemoryChecks {
  checks: Array<{ id: number; path: string; lens: string; verdict: "fail" | "hold"; status: WebMemoryCheckStatus; createdAt: number }>;
  truncated: boolean;
}
/** The Memory page's sections. A client meeting a value it does not know shows the file as `other`. */
export type WebMemoryCategory = "you" | "person" | "group" | "topic" | "folder" | "journal" | "archive" | "other";
/** One public memory file as a list shows it. Times are epoch milliseconds. No size: it would tell how long its withheld lines are. */
export interface WebMemoryFileCard {
  path: string; description?: string; descriptionProblem?: "missing" | "multi-line" | "too-long"; modifiedAt: number;
  marks?: WebMemoryMarks;
}
/** A public people record (`people/*.md`). `channels`: which chat channels a handle is bound for, never the handle itself. */
export interface WebMemoryPerson {
  path: string; name: string; aliases: string[]; timezone?: string; timezoneInvalid?: true; channels: string[];
  /** The first line of the notes, clipped. */
  excerpt?: string; modifiedAt: number;
  marks?: WebMemoryMarks;
}
export interface WebMemoryGroup {
  /** The folder's name under groups/. */
  dir: string;
  /** The group's chat title and channel, from the conversation saving there; absent when none is found. */
  title?: string; channel?: string;
  /** The web id of that conversation. */
  sessionId?: string;
  files: number; modifiedAt: number;
  /** Over its files. */
  marks?: WebMemoryMarks;
}
export interface WebMemoryFolder {
  /** A top-level folder, without a trailing slash. */
  path: string;
  /** Its `README.md`'s description; absent when it has none. */
  description?: string;
  files: number; modifiedAt: number;
  /** Most of its files are named by date (`YYYY-MM-DD…`): newest first. */
  dated: boolean;
  /** Over its files. */
  marks?: WebMemoryMarks;
}
/** `GET /api/v1/memory/overview`: public memory sorted into the page's sections. `private/` is never in it. */
export interface WebMemoryOverview {
  you: {
    /** MEMORY.md: its lines (withheld ones counted) against the prompt's soft budget, and its first lines. */
    core?: WebMemoryFileCard & { lines: number; softLines: number; softBytes: number; hiddenLines: number; preview: string[];
      /** What is shown of it, in bytes (withheld lines left out). */
      bytes: number };
    /** The owner's own public people record. */
    person?: WebMemoryPerson;
  };
  people: WebMemoryPerson[];
  groups: WebMemoryGroup[];
  topics: WebMemoryFileCard[];
  folders: WebMemoryFolder[];
  /** Each `journal/` folder: how many notes and the newest few (paths), newest first. */
  journals: Array<{ path: string; files: number; latest?: string; recent: string[] }>;
  /** What fits no section: how many files and under which top-level folders; how many are archived. */
  other: { files: number; folders: string[]; archived: number };
  /** The memory loop's numbers; absent when there is no loop data (or an older daemon). */
  loop?: WebMemoryLoop;
  truncated: boolean; missing: boolean;
}
/** `GET /api/v1/memory/folder?path=&cursor=`: one folder's own files (described) and its subfolders, a page at a time. */
export interface WebMemoryFolderPage {
  path: string; description?: string; dated: boolean;
  /** How many files of its own it has, over every page. */
  total: number;
  files: WebMemoryFileCard[];
  folders: Array<{ path: string; files: number; modifiedAt: number }>;
  /** Pass as `cursor` for the next page of files; absent on the last. */
  nextCursor?: string;
  truncated: boolean;
}
/** One open todo of the todo store (`src/todos/`). Times are epoch milliseconds. */
export interface WebTodoItem {
  /** `t-<n>`. */
  id: string; title: string;
  /** The next step. Equal to `title` when the owner added it without one. */
  next: string;
  /** Who moves next: the agent (`me`), the owner, or someone else. */
  waitingOn: "me" | "owner" | "external";
  /** The item is due for review once this has passed. */
  reviewAt: number;
  ref?: string;
  createdAt: number; updatedAt: number;
  /** Who added it. */
  source: "owner" | "self";
  snoozes: number; snoozeReason?: string;
  /** Title of the group conversation it belongs to; absent for the owner's own conversation. */
  group?: string;
}
/** A finished todo, from the store's done log. */
export interface WebTodoResolution extends WebTodoItem {
  resolution: "done" | "drop"; resolvedAt: number; resolvedBy: "owner" | "self"; reason?: string; evidence?: string;
}
export interface WebTodos {
  /** Open items the owner's conversation may see, oldest id first. */
  items: WebTodoItem[];
  /** Every open item in the store, which is what the cap counts (`items` can be fewer). */
  openTotal: number;
  /** The most recently finished items, newest first (at most MAX_WEB_TODO_RESOLUTIONS). */
  recent: WebTodoResolution[];
  /** The done log holds more finished items than `recent` (only its tail is read, so there is no total). */
  moreResolved: boolean;
  limits: { maxOpen: number; maxSnoozes: number };
}
/** POST /todos/<id>/resolve: `drop` is the page's Delete. `updatedAt`: as shown; an item touched since is a 409 `todo_changed`. Answers the WebTodoResolution. */
export const todoResolveSchema = z.object({ action: z.enum(["done", "drop"]), updatedAt: z.number().int().nonnegative() }).strict();
export type WebTodoResolve = z.infer<typeof todoResolveSchema>;
/** POST /todos/<id>/reopen, the undo of the owner's own resolve: `resolvedAt` as that one answered. Answers the WebTodoItem as it was. */
export const todoReopenSchema = z.object({ resolvedAt: z.number().int().nonnegative() }).strict();
/** Finished todos one `/todos` response carries. */
export const MAX_WEB_TODO_RESOLUTIONS = 20;
export type { WebMachine, WebMachinePoint, WebMachineProcess, WebMachineSession, WebMachineVolume, WebMachineVolumeRole } from "./machine-protocol.js";
export interface WebMemorySearch { results: Array<{ path: string; line: number; text: string }>; truncated: boolean; unreadable: number; missing: boolean }
export interface WebCronJob {
  /** Hash of the job's intent; a confirmed change must name the revision it reviewed. */
  revision: string;
  id: string; name: string; enabled: boolean; schedule: CronSchedule; scheduleLabel: string; message: string; sessionKey: string;
  /** The web id of the job's session (as the catalog names it), so the page can say which conversation by its title; absent on older daemons. */
  sessionId?: string;
  deleteAfterRun: boolean; createdAt: number; nextRunAt: number | null; lastRunAt: number | null; lastStatus: CronRunStatus | null; interruptedAt: number | null;
}
export interface WebCompaction { timestamp: number; preTokens?: number; postTokens?: number }
export interface WebContext {
  /** Persisted usage of the last recorded turn; null when no window was ever reported. */
  used: number | null; max: number | null; estimated: boolean; recordedAt: number | null; breakdown: ContextCategory[];
  analysisStatus: "available" | "unavailable" | "too_large";
  analysis: { totalMessages: number; totalTokens: number; sections: ContextSection[]; truncated: boolean } | null;
  summaries: Array<SummaryBlock & { truncated: boolean }>; summariesTruncated: boolean;
  /** Compactions seen on the watch bus since the daemon started (not a full audit log). */
  recentCompactions?: WebCompaction[];
}
export interface WebConfigField { path: string[]; secret: boolean; set: boolean; /** Length of a masked string. */ length?: number; value?: string | number | boolean | null | Array<string | number | boolean | null> | Record<string, never> }
export interface WebConfigView { missing: boolean; modifiedAt: number | null; fields: WebConfigField[]; truncated: boolean }
type McpConnectionState = "connected" | "failed" | "needs-auth" | "pending" | "disabled";
/** `problem`: why the daemon drops it. `pending`: differs from what the daemon started with, so applies after a restart. */
export interface WebMcpServer {
  name: string; enabled: boolean; type: string; oauth: boolean; timeout: number | null; alwaysLoad: boolean; configured: string[];
  target: string | null; problem: string | null;
  /** Which version of the entry the page saw, for turning it on or off or removing it (a keyed digest: says nothing about the entry). */
  rev?: string;
  pending?: "added" | "changed" | null;
  /** `${VAR}` names this entry uses that the daemon does not have (they expanded to ""). */
  missingEnv?: string[];
}
interface WebMcpConnection { name: string; status: McpConnectionState; error?: string; source?: "plugin" | "sdk" | "config" }
interface WebMcpLiveSession { sessionId: string; connections: WebMcpConnection[] | null }
export interface WebMcpTool { name: string; description?: string; readOnly?: boolean; destructive?: boolean }
/** Tomo's own OAuth state of a configured server (no token, no error text). */
export type WebMcpOAuthState = "ready" | "login-required" | "auth-pending" | "auth-failed";
/** `loaded`: entry digests of the started config; the web process compares and drops them, never sent to the page. */
export interface WebMcpLive {
  sessions: WebMcpLiveSession[];
  oauth: Array<{ name: string; oauth: WebMcpOAuthState }>;
  tools?: Array<{ server: string; tools: WebMcpTool[] }>;
  loaded?: Record<string, string>;
  missingEnv?: Record<string, string[]>;
}
/** `removed`: entries the running daemon has that the file no longer does (gone after a restart). */
export interface WebMcpView {
  missing: boolean; servers: WebMcpServer[]; removed?: string[];
  /** Some entry differs from what the daemon loaded, including any past the listed ones. */
  restartNeeded?: boolean;
  live: { available: boolean } & Omit<WebMcpLive, "loaded" | "missingEnv">;
}
/** The owner pressed Reconnect on one server (POST /api/v1/mcp/reconnect). */
export const mcpReconnectSchema = z.object({ server: z.string().regex(MCP_LIVE_NAME_RE) }).strict();
/** The owner pressed Sign in on one server (POST /api/v1/mcp/login). */
export const mcpLoginSchema = z.object({ server: z.string().regex(SERVER_NAME_RE) }).strict();
/** `reused`: a sign-in was already waiting. `not_interactive`: it signed in without a browser. */
export type WebMcpLoginResult = { url: string; reused: boolean } | { error: "unknown_server" | "no_oauth" | "no_headers" | "not_interactive" | "failed" };
/** The address a browser on another device ended on after signing in (POST /api/v1/mcp/login/complete). */
export const mcpLoginCompleteSchema = z.object({ redirect: z.string().min(1).max(4096) }).strict();
export interface WebMcpLoginCompleteResult { status: "completed" | "already-completed" | "not-matched" | "unknown-state" | "ambiguous" | "failed"; server?: string }
const mcpConfigName = z.string().regex(SERVER_NAME_RE);
/** No more per request than the Study lists in all (MAX_MCP_LISTED); the daemon checks the total. */
export const mcpAddSchema = z.object({
  servers: z.record(mcpConfigName, z.record(z.string(), z.unknown()))
    .refine((servers) => Object.keys(servers).length >= 1 && Object.keys(servers).length <= 128, { message: "1 to 128 servers" }),
  confirm: z.literal(true),
}).strict();
/** Turn one entry on or off (PATCH /api/v1/mcp/servers/<name>); `rev` is the entry's `rev` the page saw. */
export const mcpToggleSchema = z.object({ enabled: z.boolean(), rev: z.string().regex(/^[0-9a-f]{32}$/), confirm: z.literal(true) }).strict();
/** Remove one entry (DELETE /api/v1/mcp/servers/<name>). */
export const mcpRemoveSchema = z.object({ rev: z.string().regex(/^[0-9a-f]{32}$/), confirm: z.literal(true) }).strict();
/** What an edit came to: written (restart to apply), or why not. `problem`: why the daemon would not load the entry. */
export type WebMcpEditResult =
  | { ok: true; names: string[] }
  | { ok: false; error: "config_unreadable" | "config_too_large" | "mcp_exists" | "mcp_changed" | "mcp_not_found" | "mcp_invalid" | "persist_failed"; name?: string; problem?: string };
/** Where a server a group can be given comes from. `session`: only a live session names it. */
export interface WebPolicyServer { name: string; from: "config" | "project" | "plugin" | "claudeai" | "session" }
/** One group's permissions (GET /api/v1/group-policies). `entry`, `problems`, `move`: permissions/policy-edit.ts. */
export interface WebGroupPolicy extends GroupPolicyState {
  /** The same id its conversation has in the catalog, when it has one. */
  id: string;
  title: string | null;
  channel: string;
  /** The end of its chat id, to tell two of one name apart. */
  tail: string;
  /** What waits for a restart: whether it is the owner's equal (`access`), or a server of a plugin or `.mcp.json` just opened (`servers`). */
  restart: "access" | "servers" | null;
}
export interface WebGroupPolicies {
  /** config.json could be read; if not, nothing is listed and nothing can be saved. */
  readable: boolean;
  /** False: something in the file keeps all of its group settings from being used, and what was in force before still is. */
  inForce: boolean;
  /** Why, as the log has it (English), the groups by their titles. */
  problems: string[];
  groups: WebGroupPolicy[];
  servers: WebPolicyServer[];
}
const policyRev = z.string().regex(/^[0-9a-f]{32}$/);
const policyOpening = z.union([
  z.strictObject({ kind: z.enum(["mac", "me", "memory", "localhost", "subsessions"]) }),
  z.strictObject({ kind: z.literal("server"), name: z.string().min(1).max(160) }),
]);
/** Save one group's settings (PATCH /api/v1/group-policies/<id>). `rev`: the version the page showed; `accepted`: what the owner confirmed it opens. Grant records are the daemon's, never the page's. */
export const groupPolicySaveSchema = z.strictObject({ rev: policyRev, entry: groupPolicyEntrySchema.omit({ grants: true }), accepted: z.array(policyOpening).max(110), confirm: z.literal(true) });
/** Move one group off the older settings (POST /api/v1/group-policies/<id>/move). `move`: the id of the proposal the owner confirmed. */
export const groupPolicyMoveSchema = z.strictObject({ rev: policyRev, move: policyRev, confirm: z.literal(true) });
export type GroupPolicySaveInput = Omit<z.infer<typeof groupPolicySaveSchema>, "confirm">;
export type GroupPolicyMoveInput = Omit<z.infer<typeof groupPolicyMoveSchema>, "confirm">;
/** `inForce` false: written, but something else in the file keeps all of it from being used. */
export type WebGroupPolicySaveResult = { ok: true; inForce: boolean } | Extract<PolicySaveResult, { ok: false }> | { ok: false; error: "not_found" | "persist_failed" };
/** The owner pressed Restart (POST /api/v1/restart), and confirmed it. */
export const restartSchema = z.object({ confirm: z.literal(true) }).strict();
/** Its answer: the helper is on its way, or already was. */
export interface WebRestartResult { outcome: "restarting" | "already-restarting" }
/** Its answer: what the owner's live session made of it. */
export interface WebMcpReconnectResult { outcome: "reconnected" | "failed" | "no-live-session" }
/** One skill in the Study's Skills page. `plugin`: the plugin it came from (`plugin:skill` names). */
export interface WebSkill { name: string; description: string; plugin: string | null }
/** Daemon answer to the `skills` RPC: the owner's live session's skills; "none" without one; null when it did not answer. */
export type WebSkillsLive = { skills: WebSkill[]; truncated: boolean } | "none" | null;
/** GET /api/v1/skills: what the owner's live session loaded, else what the workspace folder holds ("disk"), else unreadable. */
export interface WebSkillsView { source: "live" | "disk" | "unavailable"; skills: WebSkill[]; truncated: boolean;
  /** Why the list is not the live session's: there is none, or it did not answer in time (null: it is). */
  noLive: "no-session" | "no-answer" | null;
  /** Where skills are installed (the workspace's `.claude/skills/`, home shown as `~`); null without a workspace. */
  folder: string | null }
/** One model the Study's Model page offers: an alias target, with every alias naming it. */
interface WebModelOption { id: string; label: string; aliases: string[] }
/** The model of one browser session, and what it can be switched to (GET /models?session=). */
export interface WebModelView {
  sessionId: string;
  model: { id: string; label: string };
  /** config.model: what a conversation without its own choice runs on. */
  defaultModel: { id: string; label: string };
  /** The conversation has its own choice (sessionModelOverrides). */
  overridden: boolean;
  /** The reasoning effort the session starts with, and where it comes from (src/agent/effort.ts). */
  effort: { level: "low" | "medium" | "high" | "xhigh" | "max" | null; source: "session" | "global" | "sdk-default" };
  /** The owner's conversation and spaces can be switched from the browser; groups are read-only. */
  writable: boolean;
  /** A turn is in flight; a switch is refused (409 turn_in_flight) until it ends. */
  busy: boolean;
  options: WebModelOption[];
}
/** A confirmed model switch of the owner's conversation or a space (POST /models). `model` null (a space only): drop its own choice and follow the default. `from`: the model id the page showed. */
export const modelChangeSchema = z.object({ sessionId: z.string().regex(/^[A-Za-z0-9_-]{43}$/), model: z.string().trim().min(1).max(200).nullable(),
  from: z.string().min(1).max(200), confirm: z.literal(true) }).strict();
/** `unchanged`: nothing was written or restarted. `switched` with `model` equal to `previous`: only whether it follows the default changed. */
export interface WebModelChangeResult { status: "switched" | "unchanged"; model: { id: string; label: string }; previous: { id: string; label: string } }
/** The language voice messages are transcribed and spoken in (config voice.language), and the ones this Mac offers (GET /voice). */
export interface WebVoiceSettings {
  language: string;
  /** SpeechTranscriber.supportedLocales (BCP 47); null: on-device speech is not available here, the setting is read-only. */
  locales: string[] | null;
  /** The speech helper is still being built (first use): `locales` is not known yet; ask again shortly. */
  preparing?: boolean;
}
/** A new voice language (POST /voice); one of `locales`. */
export const voiceLanguageChangeSchema = z.object({ language: z.string().trim().min(2).max(35), confirm: z.literal(true) }).strict();
/** A persona file saved whole: `rev` is the version the page loaded, null when the file was missing. */
export const personaWriteSchema = z.object({ content: z.string(), rev: z.string().regex(/^[a-f0-9]{16}$/).nullable(), confirm: z.literal(true) }).strict();
/** A config.json key the Study's Settings may change (src/settings/web-settings.ts). */
export const WEB_SETTING_KEYS = ["proactiveDelivery", "model", "effort", "locale", "showThinking", "steering", "notifyOwnerOnSuppressedErrors", "continuity", "city", "tasksRunning", "tasksOpen", "tasksRunningPerProject", "tasksOpenPerProject"] as const;
export type WebSettingKey = (typeof WEB_SETTING_KEYS)[number];
/** null: not set (the daemon's own default applies). */
export type WebSettingValue = string | number | boolean | null;
export interface WebSetting {
  key: WebSettingKey;
  /** In config.json now (its default when the file does not say). */
  value: WebSettingValue;
  /** What the running daemon uses. */
  running: WebSettingValue;
  /** `live`: used from the next time it is read; `restart`: after Tomo restarts. */
  apply: "live" | "restart";
  /** The environment variable that sets it instead: read-only here. */
  env?: string;
  /** Saved, waiting for a restart. */
  pending: boolean;
  options?: Array<{ value: string; label?: string }>;
}
export type WebSettings = { ok: true; settings: WebSetting[] } | { ok: false; error: "config_unreadable" };
export type WebSettingSaveResult =
  | { ok: true; setting: WebSetting }
  /** `changed`: not the value the page showed any more (`setting` is what is there now). */
  | { ok: false; error: "changed"; setting: WebSetting }
  | { ok: false; error: "env_override"; env?: string }
  | { ok: false; error: "invalid" | "persist_failed" | /** A project's limit over the limit for all tasks. */ "above_total" | /** The reverse. */ "below_project" };
const settingValueSchema = z.union([z.string().max(200), z.number().int().min(0).max(100_000), z.boolean(), z.null()]);
/** One setting saved (PATCH /settings/<key>): `from` is the value the page showed. */
export const settingSaveSchema = z.object({ value: settingValueSchema, from: settingValueSchema, confirm: z.literal(true) }).strict();
/** A confirmed cron change: PATCH sets `enabled`, DELETE removes. */
export const cronChangeSchema = z.object({ revision: z.string().regex(/^[a-f0-9]{64}$/), confirm: z.literal(true), enabled: z.boolean().optional() }).strict();
/** No control characters (a name is one line); a message may hold line breaks and tabs. */
// eslint-disable-next-line no-control-regex
const NO_CONTROL = /^[^\u0000-\u001f\u007f]*$/;
// eslint-disable-next-line no-control-regex
const NO_CONTROL_BUT_LINES = /^[^\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]*$/;
const validZone = (tz: string) => { try { new Intl.DateTimeFormat("en-US", { timeZone: tz }); return true; } catch { return false; } };
/** A job's name and message, as `schedule_create` bounds them. */
const cronNameSchema = z.string().trim().min(1).max(80).regex(NO_CONTROL);
const cronMessageSchema = z.string().max(4000).regex(NO_CONTROL_BUT_LINES).refine((text) => text.trim().length > 0);
/** A date-time (no offset: the daemon's zone), an interval, or a 5/6-field cron with an optional zone. */
const cronScheduleSchema = z.discriminatedUnion("kind", [
  // A wall-clock time and the zone it is read in; the daemon resolves the instant (DST included).
  z.object({ kind: z.literal("at"), local: z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/), tz: z.string().min(1).max(64).refine(validZone) }).strict(),
  z.object({ kind: z.literal("every"), everyMs: z.number().int().positive() }).strict(),
  z.object({ kind: z.literal("cron"), expr: z.string().trim().min(9).max(120).regex(/^[0-9A-Za-z*/,?#LW-]+(?: [0-9A-Za-z*/,?#LW-]+){4,5}$/),
    tz: z.string().min(1).max(64).refine(validZone).optional() }).strict(),
]);
/** A confirmed edit of a job's intent (PATCH /cron/<id> without `enabled`): at least one field. */
export const cronEditSchema = z.object({ revision: z.string().regex(/^[a-f0-9]{64}$/), confirm: z.literal(true),
  name: cronNameSchema.optional(), message: cronMessageSchema.optional(), schedule: cronScheduleSchema.optional() }).strict()
  .refine((edit) => edit.name !== undefined || edit.message !== undefined || edit.schedule !== undefined);
/** A new job (POST /cron), always for the owner's own conversation. */
export const cronCreateSchema = z.object({ confirm: z.literal(true), name: cronNameSchema, message: cronMessageSchema, schedule: cronScheduleSchema }).strict();
export type WebCronScheduleInput = z.infer<typeof cronScheduleSchema>;
/** What a cron edit or creation answers: the job as it now is. */
export interface WebCronWriteResult { ok: true; job: WebCronJob }
/** `detail`: fields sent beside `error` in the JSON answer (ids and paths only, never text from the agent). */
export class WebError extends Error {
  constructor(readonly status: number, readonly code: string, readonly detail?: Record<string, string>) { super(code); }
}

/** What the owner can do to a running task from the task view. */
const TASK_ACTIONS = ["stop", "background"] as const;
export type TaskAction = (typeof TASK_ACTIONS)[number];
/** A sub-session search query (`GET /api/v1/subsessions?q=`) is cut to this many UTF-16 units, at a whole character. */
export const SEARCH_QUERY_MAX = 200;

/** `query` cut to SEARCH_QUERY_MAX, never through the middle of a character (half an emoji would match other emoji). */
export function clipSearchQuery(query: string): string {
  let out = "";
  for (const point of query) {
    if (out.length + point.length > SEARCH_QUERY_MAX) break;
    out += point;
  }
  return out;
}

/** `page`: random, one per open page, so two tabs of a browser do not speak for each other. */
export const presenceSchema = z.object({ page: z.uuid(), active: z.boolean() }).strict();
const browserSessionId = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
/** This is a closed RPC protocol, never a generic method/file/command proxy. */
export const rpcSchema = z.discriminatedUnion("method", [
  z.object({ method: z.literal("message"), epoch: z.uuid(), input: messageInputSchema }).strict(),
  /** The daemon's current epoch, for local (web-process) mutations. */
  z.object({ method: z.literal("epoch") }).strict(),
  z.object({ method: z.literal("request"), requestId: z.uuid() }).strict(),
  /** The owner dealt with an interrupted request (resent it or let it go). */
  z.object({ method: z.literal("dismiss"), epoch: z.uuid(), requestId: z.uuid() }).strict(),
  z.object({ method: z.literal("snapshot"), cursor: z.string().max(128).optional() }).strict(),
  /** SDK-reported MCP connection state of live sessions (bounded; never probes). */
  z.object({ method: z.literal("mcp-status") }).strict(),
  /** The skills the owner conversation's live session has loaded (bounded; never starts a session). */
  z.object({ method: z.literal("skills") }).strict(),
  /** Reconnect one MCP server on the owner conversation's live session. */
  z.object({ method: z.literal("mcp-reconnect"), epoch: z.uuid(), server: z.string().regex(MCP_LIVE_NAME_RE) }).strict(),
  z.object({ method: z.literal("restart"), epoch: z.uuid() }).strict(),
  /** The Study's Settings, and a save of one (settings/web-settings.ts). */
  z.object({ method: z.literal("settings") }).strict(),
  z.object({ method: z.literal("setting-save"), epoch: z.uuid(), key: z.enum(WEB_SETTING_KEYS), value: settingValueSchema, from: settingValueSchema }).strict(),
  /** Every group's permissions, and a write of one group's (permissions/policy-edit.ts). */
  z.object({ method: z.literal("group-policies") }).strict(),
  z.object({ method: z.literal("group-policy-save"), epoch: z.uuid(), id: browserSessionId, input: groupPolicySaveSchema.omit({ confirm: true }) }).strict(),
  z.object({ method: z.literal("group-policy-move"), epoch: z.uuid(), id: browserSessionId, input: groupPolicyMoveSchema.omit({ confirm: true }) }).strict(),
  z.object({ method: z.literal("mcp-edit"), epoch: z.uuid(), edit: z.discriminatedUnion("op", [
    z.object({ op: z.literal("add"), servers: z.record(mcpConfigName, z.record(z.string(), z.unknown())) }).strict(),
    z.object({ op: z.literal("set-enabled"), name: mcpConfigName, enabled: z.boolean(), from: z.string() }).strict(),
    z.object({ op: z.literal("remove"), name: mcpConfigName, from: z.string() }).strict(),
  ]) }).strict(),
  z.object({ method: z.literal("mcp-login"), epoch: z.uuid(), server: z.string().regex(SERVER_NAME_RE) }).strict(),
  z.object({ method: z.literal("mcp-login-complete"), epoch: z.uuid(), redirect: z.string().min(1).max(4096) }).strict(),
  /** Compactions of one browser session seen on the watch bus. */
  z.object({ method: z.literal("context-events"), sessionId: z.string().regex(/^[A-Za-z0-9_-]{43}$/) }).strict(),
  z.object({ method: z.literal("usage"), refresh: z.boolean() }).strict(),
  z.object({ method: z.literal("compact"), epoch: z.uuid() }).strict(),
  /** A task the browser was shown, by its browser session: where to read it. */
  z.object({ method: z.literal("task"), sessionId: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
    taskId: z.string().regex(BOARD_TASK_ID), output: z.boolean(), command: z.boolean().optional() }).strict(),
  /** Stop a running task of the owner conversation, or move a foreground one to the background. */
  z.object({ method: z.literal("task-action"), epoch: z.uuid(), sessionId: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
    taskId: z.string().regex(BOARD_TASK_ID), action: z.enum(TASK_ACTIONS) }).strict(),
  /** The model of a browser session (the Study's Model page). */
  z.object({ method: z.literal("model"), sessionId: z.string().regex(/^[A-Za-z0-9_-]{43}$/) }).strict(),
  /** Switch the model of the owner's conversation or a space; `from` is the model the owner reviewed. */
  z.object({ method: z.literal("model-switch"), epoch: z.uuid(), sessionId: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
    model: z.string().trim().min(1).max(200).nullable(), from: z.string().min(1).max(200) }).strict(),
  /** The voice language and the ones offered (WebVoiceSettings). */
  z.object({ method: z.literal("voice") }).strict(),
  /** Set config voice.language; one of the offered locales. */
  z.object({ method: z.literal("voice-language"), epoch: z.uuid(), language: z.string().trim().min(2).max(35) }).strict(),
  /** Tomo's home as the page draws it (WebHome). */
  z.object({ method: z.literal("home") }).strict(),
  /** A picture of the home an open Home page drew, for Tomo's home_check (checked again by the daemon). */
  z.object({ method: z.literal("home-snapshot"), epoch: z.uuid(), snapshot: homeSnapshotSchema }).strict(),
  /** The credential card's answer, for the broker. The value goes no further than broker.fulfill. */
  z.object({ method: z.literal("credential-submit"), epoch: z.uuid(), id: z.uuid(), input: credentialSubmitSchema }).strict(),
  /** The permission card's answer, for the permission broker. */
  z.object({ method: z.literal("permission-decide"), epoch: z.uuid(), id: z.uuid(), decision: permissionDecisionSchema.shape.decision }).strict(),
  /** The owner's sub-sessions, for the Tasks rail; with `query`, those matching it instead (older ones included). */
  z.object({ method: z.literal("subsessions"), query: z.string().max(SEARCH_QUERY_MAX).optional(), groups: z.literal(true).optional(), projects: z.literal(true).optional() }).strict(),
  /** One of the owner's sub-sessions, with its conversation. */
  z.object({ method: z.literal("subsession"), id: z.string().regex(SUBSESSION_ID), groups: z.literal(true).optional(), projects: z.literal(true).optional() }).strict(),
  /** The owner writes to one of their sub-sessions (task: keys only; groups stay read-only). */
  z.object({ method: z.literal("subsession-message"), epoch: z.uuid(), id: z.string().regex(SUBSESSION_ID), input: subsessionMessageSchema, groups: z.literal(true).optional(), projects: z.literal(true).optional() }).strict(),
  z.object({ method: z.literal("subsession-done"), epoch: z.uuid(), id: z.string().regex(SUBSESSION_ID), input: subsessionDoneSchema, groups: z.literal(true).optional(), projects: z.literal(true).optional() }).strict(),
  ...SPACE_RPCS,
  ...DECISION_RPCS,
  /** A phone's notifications on (or renewed), and off (src/push/). */
  z.object({ method: z.literal("push-register"), epoch: z.uuid(), device: pushDeviceSchema }).strict(),
  z.object({ method: z.literal("push-unregister"), epoch: z.uuid(), token: pushDeviceSchema.shape.token }).strict(),
  /** Is this page in use right now? */
  z.object({ method: z.literal("presence"), epoch: z.uuid(), ...presenceSchema.shape }).strict(),
  /** Revoke a group's Always allow, for the permission broker. */
  z.object({ method: z.literal("permission-revoke"), epoch: z.uuid(), grantId: permissionRevokeSchema.shape.grantId }).strict(),
  /** The owner pressed Take over on the card: which space and tab the web process's bridge binds. */
  z.object({ method: z.literal("takeover-accept"), epoch: z.uuid(), id: z.uuid(), force: z.literal(true).optional() }).strict(),
  /** A takeover ended (handed back, given up, or its time ran out), with the tab's address then. */
  z.object({ method: z.literal("takeover-finish"), epoch: z.uuid(), id: z.uuid(), result: z.enum(TAKEOVER_ENDINGS),
    url: z.string().max(8_192).optional(), label: z.string().regex(/^p\d{1,4}$/).optional() }).strict(),
]);
export type Rpc = z.infer<typeof rpcSchema>;
/**
 * Rides out a 10–20 s daemon stall, under the 30 s socket timeout. The daemon
 * still answers an RPC the web gave up on (a late `message` is admitted:
 * query it by requestId).
 */
export const RPC_TIMEOUT_MS = 20_000;
/** The deadline of one RPC method: a few wait on something slower than the daemon itself. */
export function rpcTimeoutMs(method: Rpc["method"]): number {
  return method === "usage" ? USAGE_RPC_TIMEOUT_MS
    : method === "mcp-reconnect" || method === "mcp-login" || method === "mcp-login-complete" ? MCP_RECONNECT_RPC_TIMEOUT_MS : RPC_TIMEOUT_MS;
}
export type WebSnapshot = Pick<WebBootstrap, "epoch" | "cursor" | "requests" | "blocks" | "tasks" | "compact" | "rateLimit" | "suggestions" | "reactions" | "credentialRequest" | "permissionRequests" | "decisions" | "takeovers" | "push">;
export type WebStreamSnapshot = WebSnapshot & { resync: boolean };
export interface WebSync { snapshot: WebSnapshot; replay: EventEnvelope[] | null }
/** Daemon answer to the `task` RPC. `sessionKey` stays inside the web process. */
export interface WebTaskAccess { sessionKey: string; taskType: string; output?: TaskOutput;
  /** A shell task's full command, redacted and capped (see redact-command.ts). */
  command?: { text: string; truncated: boolean } }
/** Answer to a task action: whether the SDK took it (false: the task had already ended, or it refused). */
export interface WebTaskActionResult { done: boolean }
/** Answer to a stop request: what Stop did (StopOutcome, src/runtime/session.ts); `stopped` is `outcome === "stopped"`, for clients that read only that. */
export interface WebStopResult { stopped: boolean; outcome: "stopped" | "nothing-running" | "still-running" }
/** Answer to a compact request: queued, or one is already outstanding. */
export interface WebCompactResult { status: "queued" | "already_requested"; requestId: string }
/** `unverified`: the turn finished but no context drop is visible. `declined`: tasks were running. */
export interface WebCompactState { requestId: string; state: "accepted" | "declined" | "done" | "unverified" | "failed"; at: number }
