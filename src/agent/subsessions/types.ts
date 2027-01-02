/**
 * Sub-session records. The task table (tomo.db, ./store.ts) is the truth for a
 * task's lifecycle; registry, SDK file, pending notes and cron jobs follow it
 * (./table-upkeep.ts). The status is lifecycle only: a turn in flight is never written.
 */

export const SUBSESSION_STATUSES = ["queued", "active", "waiting", "finished", "cancelled", "failed", "archived"] as const;
export type SubsessionStatus = typeof SUBSESSION_STATUSES[number];

/** Statuses that never run again. `finished` is not one: it still answers, and can be reopened. */
export const TERMINAL_STATUSES: ReadonlySet<SubsessionStatus> = new Set(["cancelled", "failed", "archived"]);
/** Statuses that count against `subsessions.maxOpen`. */
export const OPEN_STATUSES: ReadonlySet<SubsessionStatus> = new Set(["queued", "active", "waiting"]);

export type WaitingOn = "owner" | "external";

/** One message the task sent: task_reply, task_ask, or the harness's fallback for a turn that called none. */
interface SubsessionSentMessage {
  at: number;
  kind: "notify" | "reply" | "ask" | "fallback";
  text: string;
  /**
   * "main": handed to the owning session as a note. "panel": an answer that
   * stayed in the web task panel. Unset (old records): sent straight to the owner.
   */
  via?: "main" | "panel";
  /** via "panel": the highest input seq its turn answered (a retried turn's same answer is kept once). */
  answers?: number;
}

/**
 * One line of the owner–task conversation as the owning session sees it
 * mirrored (task-mirror.ts); silent turns add nothing.
 */
export interface SubsessionConversationEntry {
  /** Per task, increasing; compared with `mirrorSeenSeq`. */
  seq: number;
  at: number;
  from: "owner" | "task";
  /** owner: "message"; task: the tool that said it, or "fallback". */
  kind: "message" | "notify" | "reply" | "ask" | "fallback";
  text: string;
  /** The ask of the task's report this owner message answered (it took the task out of "Needs you"). */
  answeredAsk?: string;
  /** Files the owner sent with it (count only: their paths stay out of the mirror). */
  files?: number;
  /** Handed to the owning session as a note: the mirror does not repeat it. */
  noted?: true;
}

/** One input owed to the task. */
export interface SubsessionInput {
  seq: number;
  text: string;
  /**
   * "owner": the owner's own message: never held by the cap or quota gate,
   * handed back by a failed task. "main": the owning session's note: answers
   * the task's question, passes no gate, restarts no cap. "harness": the harness's own, and any
   * input read without an origin: only input created as the owner's is theirs.
   */
  from: "owner" | "main" | "harness";
  /**
   * Set on every owner input. Without it (older records stored every relay as
   * "owner"), an owner input reads as a main note (fail closed), unless it is
   * an owner message (`OWNER_MESSAGE_MARKER`).
   */
  checked?: true;
  /** For an owner input or a main-session note: what was said, without the event wrapper (quoted back if it is never answered). */
  words?: string;
  /** "panel": the owner wrote it in the web task panel (an answer to it stays there). */
  source?: "panel";
  /** When the owner wrote it (Unix ms; a relay: the newest message in it), which can be well before it reached the task. Unset: not the owner's, or stored before this was kept. */
  saidAt?: number;
}

/** How long a go-ahead after a quota pause lasts (ms epoch): the window's reset, or `QUOTA_PASS_FALLBACK_MS` from it. */
export interface QuotaPass { until: number }
export const QUOTA_PASS_FALLBACK_MS = 60 * 60_000;

/** The kinds of pause the harness makes (`SubsessionService.pause`). */
export const PAUSE_KINDS = ["stopped_by_owner", "turns_failing", "no_progress", "active_hours_cap", "quota", "budget"] as const;
export type PauseKind = typeof PAUSE_KINDS[number];

/** Pauses the owning session's note lifts: all but a spend cap. */
export const MAIN_RELEASABLE_PAUSES: ReadonlySet<PauseKind> = new Set<PauseKind>(["stopped_by_owner", "quota", "active_hours_cap", "no_progress", "turns_failing"]);
// Not "budget": a cloud task at its spend cap goes on only on the owner's
// own word (it spends real money), never on the owning session's note.

export type InputOrigin = { from: "owner"; words: string; source?: "panel"; saidAt?: number } | { from: "main"; words: string } | { from: "harness" };

/** The harness's own input (a check-back, a "continue", a start, a background report). */
export const HARNESS: InputOrigin = { from: "harness" };

/** Append an input: the only way one is added. Every input says where it came from. */
export function appendInput(record: SubsessionRecord, text: string, origin: InputOrigin): void {
  record.pendingInput.push({ seq: record.nextInputSeq, text,
    ...(origin.from === "owner" ? { from: origin.from, checked: true as const, words: origin.words, ...(origin.source ? { source: origin.source } : {}), ...(origin.saidAt !== undefined ? { saidAt: origin.saidAt } : {}) }
      : origin.from === "main" ? { from: "main" as const, words: origin.words } : { from: "harness" as const }) });
  record.nextInputSeq += 1;
}

/** Active time, the current stretch included. */
export function activeTotalMs(record: SubsessionRecord, now: number): number {
  return record.activeMs + (record.activeSince !== undefined ? Math.max(0, now - record.activeSince) : 0);
}

/** The highest seq pending (0 when none). */
export function lastInputSeq(record: SubsessionRecord): number {
  return record.pendingInput.at(-1)?.seq ?? 0;
}

/** One status change, kept on the record (the newest TRANSITION_LOG_KEEP). */
interface SubsessionTransition {
  at: number;
  from: SubsessionStatus | null;
  to: SubsessionStatus;
  event: string;
  reason?: string;
  /** The reason is someone's own words (the owning session's task_cancel), not fixed harness text. */
  said?: true;
}

/** Identity is stable across changes to display text or order. */
interface ProgressStep {
  id: string;
  label: string;
  status: "pending" | "active" | "done" | "skipped";
  note?: string | undefined;
}
interface ProgressDecision { what: string; why: string }
export interface ProgressSnapshot { steps: ProgressStep[]; decisions: ProgressDecision[] }

export interface SubsessionDoneStep {
  at: number;
  text: string;
  result?: string;
}

/**
 * A decision or change the owner should know about (task_progress). `plan`: why
 * task_progress changed steps. `release`: the harness's line for a lifted pause or
 * a report's ask answered or put back.
 */
export interface SubsessionUpdate {
  at: number;
  text: string;
  kind?: "plan" | "release";
}

/**
 * One compaction. `by`: "main" (task_compact), "limit" (older records only),
 * "auto" (the SDK's own, sizes from `compact_boundary`). `before`/`after`:
 * token readings when known.
 */
export interface SubsessionCompaction {
  at: number;
  by: "main" | "limit" | "auto";
  ok: boolean;
  before?: number;
  after?: number;
  reason?: string;
}

/** A step still ahead in a task's plan (task_progress). Done steps leave the plan for the history. */
export interface SubsessionPlanStep {
  text: string;
  /** `left`: not done when the task finished, and no plan set since it was reopened. */
  status: "pending" | "in_progress" | "left";
}

/** The plan as it stands: once the task has finished, no step of it is under way or still to come. */
export function standingPlan(record: Pick<SubsessionRecord, "plan" | "status">): SubsessionPlanStep[] {
  const plan = record.plan ?? [];
  return record.status === "finished" ? leftSteps(plan) : plan;
}
export function leftSteps(plan: readonly SubsessionPlanStep[]): SubsessionPlanStep[] {
  return plan.map((step) => ({ ...step, status: "left" }));
}
/** How each step of a plan reads in the texts a model gets. */
export const PLAN_STATUS_WORDS = { in_progress: "in progress", pending: "not started", left: "left when the task finished" } as const satisfies Record<SubsessionPlanStep["status"], string>;

/** A report a later one replaced. `seq` is its `reportSeq`; `at` is unset when nothing kept says when it was made, `after` (see `reportAfter`) with it. */
export interface SubsessionPastReport { seq: number; at?: number; after?: number; text: string; cut?: true; attachments?: SubsessionAttachment[] }

/**
 * A file task_finish attached to its report: a copy filed when the report was
 * made (src/web/outgoing-media.ts, under the task's key), so the file the
 * owner opens is the one judged then, whatever happens to the path later.
 */
export interface SubsessionAttachment {
  /** The copy's id in the store. */
  id: string;
  /** The file's own name (the path's last part, control characters dropped). */
  name: string;
  /** What the task called it. */
  title?: string;
  size: number;
  /** A picture, by its bytes: shown as one. Else only ever a download. */
  image?: true;
  /** The path the task gave: for the owning session's note and task_progress, never sent to a browser. */
  path: string;
}
/** Files one report may carry. */
export const ATTACHMENTS_MAX = 10;
/** task_finish's attachment `title`: one line. */
export const ATTACHMENT_TITLE_MAX = 120;
/** An unread report a later one replaced, whole, with its files. `noted`: its note was written. */
export interface SubsessionEarlierReport { seq: number; text: string; noted?: boolean; attachments?: SubsessionAttachment[] }
export const PAST_REPORTS_KEEP = 5;
/** Characters of a replaced report that are kept. */
export const PAST_REPORT_MAX = 8_000;

export interface SubsessionRecord {
  /** Short id, unique across every owning scope: `s1`, `s2`, … */
  id: string;
  /** `task:<id>`. */
  sessionKey: string;
  /** The owning session: where messages and report go, whose audience the task runs with, who may address it. */
  parentKey: string;
  title: string;
  brief: string;
  stepProgress?: ProgressSnapshot | undefined;
  projectTask?: {
    root?: string;
    post?: string;
    start: string;
    messages: Array<{ at: number; role: string; text: string }>;
  };
  /** Its project put it away (set_task_resolved): out of the lists until something new happens to it (see `unsettled`). */
  resolved?: boolean;
  /**
   * The conversation that is told, once, when this task first ends: set by the
   * harness for a task a project starts on the turn that read a message from
   * the owner's main conversation, never by a model. Gone once told.
   */
  origin?: string;
  /** The report (its `reportSeq`) whose end `origin` was told of: the project's own word of that report rings no phone. */
  originTold?: number;
  /** The owner's own words, quoted verbatim from the parent transcript at spawn. */
  quote?: string[];
  status: SubsessionStatus;
  /** Set exactly when status is `waiting`. */
  waitingOn?: WaitingOn;
  /** Why it waits, in the harness's words (shown by /s and task_progress). */
  waitingReason?: string;
  /** Its own background work was running when it began this external wait, also when it waits for a check-back: that work gone without a report (a restart ends it) wakes it. */
  waitingWithBackgroundWork?: true;
  /** Model alias or id; unset follows `subsessions.defaultModel`, then `model`. */
  model?: string;
  effort?: string;
  createdAt: number;
  lastActivityAt: number;
  /** When it entered finished / cancelled / failed / archived. */
  endedAt?: number;
  /** Time spent active, banked each time it leaves active. */
  activeMs: number;
  /** Set while active: when the current active stretch began. */
  activeSince?: number;
  /** While active: when this process last saw it work; a restart banks active time only up to here. */
  activeSeenAt?: number;
  /** `activeTotalMs` at the owner's last word: `maxActiveHours` counts from here. */
  activeAtOwnerInputMs?: number;
  /** A restart cut its work short: the next turn is a resume (check side effects first). Cleared by a completed turn. */
  resumeNeeded: boolean;
  /** A turn of it completed, so its conversation holds the start event (brief + the owner's words) and what it did. */
  startDelivered: boolean;
  /** Restarts in a row that cut it short with no completed turn between. */
  interruptStreak: number;
  failStreak: number;
  /** The last failed turn's cause, for the notice when failures pause or end it; kept until a turn completes. */
  lastFailure?: { at: number; category?: string; refused?: boolean; detail?: string };
  /** Completed turns in a row with no tool call and no progress change. */
  turnsWithoutProgress: number;
  /** The task itself asked for the daemon restart (RestartCoordinator). */
  restartRequested: boolean;
  /** The steps still ahead, in order, as task_progress last set them (at most PLAN_MAX_STEPS). Unset: no plan. */
  plan?: SubsessionPlanStep[];
  /** task_progress was called since the task finished: a reopen keeps that plan as the new one. */
  planRenewed?: true;
  /** Plan steps marked done, oldest first, at most DONE_STEPS_KEEP. Unset on records written before plans existed. */
  doneSteps?: SubsessionDoneStep[];
  /** How many plan steps were done since it was started or last reopened (doneSteps is trimmed). Unset: not counted yet. */
  stepsDone?: number;
  /** Decisions and changes (task_progress), oldest first, at most UPDATES_KEEP. */
  updates?: SubsessionUpdate[];
  /** Goal, progress, next step and side effects (task_checkpoint). */
  checkpoint?: string;
  /**
   * Pull requests its own shell calls opened, oldest first, capped
   * (pull-request-refs.ts): link and time only, never title or state.
   * `unsure`: shown once the host confirms this account made it then.
   */
  openedPullRequests?: Array<{ url: string; at: number; unsure?: true }>;
  report?: string;
  /**
   * What the owner has to do with the report (task_finish `owner_action`): the
   * task is "Needs you" until `/s <id> done`, task_done, or the owner's next
   * message to it clears it; task_needs_owner puts it back. A reopen hides it:
   * read it through `needsOwner`.
   */
  ownerAction?: string;
  /** When `ownerAction` was asked (Unix ms): what the owner wrote before that does not answer it. Unset on an older record: `endedAt`. */
  ownerActionAt?: number;
  /** Files the current report carries (task_finish `attachments`). Unset: none. */
  attachments?: SubsessionAttachment[];
  /** Counts the task's reports (a finished task can be woken and finish again); its report note is named by it. Read through `reportNumber`. */
  reportSeq?: number;
  /** Unread reports a later task_finish replaced, oldest first, kept until read. */
  earlierReports?: SubsessionEarlierReport[];
  /** When the current report was made. Unset on an older record: its last `finish` transition says. */
  reportAt?: number;
  /** The conversation's last seq when the current report was made: the report comes after that entry. Unset on an older record. */
  reportAfter?: number;
  /** Inputs up to this seq had been read when the current report was made: the owner's word past it is about the report. */
  reportThrough?: number;
  /** The reports later ones replaced, read or not, oldest first: the newest PAST_REPORTS_KEEP, each cut to PAST_REPORT_MAX. For display only (`earlierReports` is what is still owed). */
  pastReports?: SubsessionPastReport[];
  /** Unanswered owner input of a failed task handed back (a pinned note): until then the record is kept. */
  handedBack?: boolean;
  reportDelivered: boolean;
  /** A `/compact` turn is due. Only older records still have one set (the old size limit). */
  compactPending: boolean;
  /** The next turn carries the task-record reminder and does not count. */
  postCompactReminder: boolean;
  /** When its last non-`/compact` turn ended, for the idle reminder. */
  lastTurnAt?: number;
  /** That turn's context reading, in tokens; unset when it was an estimate or not known. */
  lastContextTokens?: number;
  /** The model's context window in tokens, as the SDK last reported it with a reading (display only). */
  lastContextMax?: number;
  /** The `lastTurnAt` the owning session was told it is idle for: one reminder per idle stretch. */
  idleNotifiedFor?: number;
  /** Its compactions (`/compact` runs and the SDK's own), oldest first (at most COMPACTIONS_KEEP). */
  compactions?: SubsessionCompaction[];
  /**
   * Prompts owed to the task, in arrival order. Append-only: entries leave only
   * in the write that records the completed turn that carried them (at least
   * once, never dropped). At PENDING_INPUT_MAX new input is refused.
   */
  pendingInput: SubsessionInput[];
  /** The seq the next input gets (per task, never reused). */
  nextInputSeq: number;
  /** Inbound ids already delivered (capped), so an inbox replay does not deliver one twice. */
  ownerMessageIds: string[];
  /** The owner ↔ task conversation, newest last (at most CONVERSATION_KEEP). */
  conversation: SubsessionConversationEntry[];
  /** The last `seq` given out in `conversation`. */
  conversationSeq: number;
  /** The newest `seq` the owning session has seen (mirror), advanced only by a turn that completed. */
  mirrorSeenSeq: number;
  /**
   * Inputs up to this seq went out in a turn that did not complete: the task
   * may have acted on them. Raised only with the outcome that justifies it.
   */
  seenThrough: number;
  /**
   * Inputs up to this seq (and an undelivered start) held on purpose for the
   * owner's wake by a pause, set in that transition. Recovery requeues a
   * waiting task only for input above it.
   */
  heldThrough?: number;
  /**
   * Read from `.bak` by an earlier import, so its status may be stale: no
   * cleanup acts on it. Cleared by an ending this process saw or `/s trust`,
   * never by time; never on a terminal record.
   */
  restored?: boolean;
  /** Recent messages the task sent out, newest last (at most SENT_KEEP). */
  sent: SubsessionSentMessage[];
  /**
   * The question a task_ask waits on, while waiting(owner): the owning
   * session's task_message (its answer) or the owner's own message ends it.
   * Dropped on any transition out of waiting(owner).
   */
  askViaMain?: {
    at: number;
    text: string;
    /** Its note's name (to take it back). */
    note?: string;
  };
  /**
   * Why the harness paused it, while waiting for the owner. The owning session
   * lifts only a `MAIN_RELEASABLE_PAUSES` kind; other waits end with the owner's
   * own message. `resetsAt`: a quota window's reset. Dropped on leaving
   * waiting(owner) or when a question replaces it.
   */
  pausedBy?: { kind: PauseKind; resetsAt?: number };
  /**
   * After a quota go-ahead, the gate does not pause it for usage before
   * `until`, or its first turn would pause again at once. A time: nothing has
   * to clear it.
   */
  quotaPass?: QuotaPass;
  /** The newest status changes, oldest first. */
  transitions: SubsessionTransition[];
  /** Where turns run: unset, here (`local`); `managed`, Claude Managed Agents; `acp`, another agent CLI. Fixed at spawn. */
  backend?: "managed" | "acp";
  /** backend `managed`: the remote session and what has crossed the wire (ManagedBackend owns it). */
  remote?: ManagedRemoteState;
  /** backend `acp`: which agent, where it works, and its session (AcpBackend owns it). */
  acp?: AcpTaskState;
}

/** An `acp` task's side: kept on its record so a restart resumes the agent's session. */
export interface AcpTaskState {
  /** The agent's name in `acp.agents` ("codex"). */
  agent: string;
  /** The absolute working directory the agent's session is opened in. */
  cwd: string;
  /** `cwd` is the task's own scratch directory (no cwd was given at spawn); see `scratchMade`. */
  scratch?: boolean;
  /** Tomo created that scratch directory itself: its identity (device:inode:birth time). Only that very directory is ever deleted. */
  scratchMade?: string;
  /** The task only reads (`read_only` at spawn, or an agent that is always so): `cwd` is what it reads, and nothing there is writable to it. */
  readOnly?: boolean;
  /** Tomo made the agent a directory of its own for this task (`<tomoHome>/data/acp/<id>/`, Antigravity): deleted with the task. */
  home?: boolean;
  /** The agent's session id: written right after session/new, before anything is sent on it. */
  sessionId?: string;
  /** A prompt went through on this session (it has had its instructions). */
  prompted?: boolean;
  /** How many times the agent's session was lost and a new one started with a recap. */
  reopened?: number;
}

/** A cloud task's remote side, kept so a restart resumes the same session and never repeats a send. */
export interface ManagedRemoteState {
  /** The remote session (`sesn_…`), written before anything is sent to it. Unset: none created yet. */
  sessionId?: string;
  agentId?: string;
  agentVersion?: number;
  environmentId?: string;
  model?: string;
  /** The session's spend cap, in US cents (the API's `budget.max_list_cost`). */
  budgetCents: number;
  /** The session's list cost as last read, in US cents. */
  spentCents?: number;
  /** How much of spentCents the usage ledger has (managed/spend.ts; an older record: see parseRemote). */
  ledgerCents?: number;
  /** The session sits paused at its budget (`stop_reason: budget_reached`). */
  budgetPaused?: boolean;
  /** When the notice that the task stopped at its current cap went out (Unix ms): only what they say from then on raises it. Unset: not told yet. */
  budgetToldAt?: number;
  /** The owner input seq the last budget raise was made on: that go-ahead raises nothing again. */
  raisedFor?: number;
  /** The start event reached the session (sent, and the send was accepted). */
  startSent?: boolean;
  /** Inputs with seq up to this reached the session. */
  deliveredThrough?: number;
  /** A send written before it goes out: if its fate is unknown, the history says, by its `marker`. */
  pendingSend?: { marker: string; at: number; start?: boolean; throughSeq?: number };
  /** Results of custom tool calls run but not yet acknowledged, by event id: resent, never rerun. */
  toolResults?: Record<string, { text: string; isError?: boolean }>;
  /** The custom tool call running now; still set after a restart, it is answered as possibly applied, not rerun. */
  toolInflight?: string;
  /** The remote session was deleted (the task ended). */
  deleted?: boolean;
  /** The GitHub repository the session mounts (its token stays in the keychain, under `credential`). */
  repo?: ManagedRepoState;
}

/** A cloud task's repository (src/agent/managed/repos.ts). Never a token: only where they are kept. */
export interface ManagedRepoState {
  /** owner/name, as GitHub spells it. */
  name: string;
  /** read: clone only. write: Tomo commits to the task's own branch (push_branch) and opens its pull request (open_pr). */
  access: "read" | "write";
  /** The branch the task started from. */
  checkout: string;
  /** The commit the sandbox is checked out at, and the task's branch starts from. */
  baseSha: string;
  /** The repository's default branch when the task was spawned. */
  defaultBranch: string;
  /** The keychain item holding its read-only token (the sandbox's git proxy clones with it). */
  readCredential: string;
  /** write: the keychain item holding its read-and-write token (used on this machine only). */
  writeCredential?: string;
  /** write: the task's own branch, tomo/<id>-<slug>: the only one Tomo writes. */
  pushBranch?: string;
  /** write: the commit Tomo last moved the branch to. */
  pushedSha?: string;
  /** write: the commits Tomo made for the branch (newest last, at most 50): the branch found at any of them is the task's, even if the update landed late (a timeout, a restart). */
  pushingShas?: string[];
  /** write: how many commits push_branch made. */
  pushes?: number;
  /** Pull requests open_pr opened (or found open) for the task. */
  pullRequests?: Array<{ number: number; url: string; head: string; base: string }>;
}

export interface SubsessionTable {
  version: 1;
  /** Next numeric id (s<nextId>). Never reused, across every scope. */
  nextId: number;
  tasks: SubsessionRecord[];
  /**
   * The table may be missing tasks (recovered from `.bak`, or missing while the
   * registry held task sessions): no registry entry is unlinked and no record
   * archived or forgotten until the owner's `/s trust`.
   */
  untrusted?: {
    since: number;
    reason: "recovered" | "lost";
    /** The owner was told (once per mark: a fresh recovery tells them again). */
    notified?: true;
  };
}

export const SENT_KEEP = 20;
export const TRANSITION_LOG_KEEP = 50;
export const OWNER_MESSAGE_IDS_KEEP = 50;
export const CONVERSATION_KEEP = 40;
export const DONE_STEPS_KEEP = 20;
export const COMPACTIONS_KEEP = 10;
export const UPDATES_KEEP = 40;
export const OPENED_PULL_REQUESTS_KEEP = 10;
/** A progress or update line is one line of at most this many characters (an update's lines are joined first). */
export const PROGRESS_TEXT_MAX = 300;
/** A plan holds at most this many steps, each one line of at most PLAN_STEP_MAX characters. */
export const PLAN_MAX_STEPS = 8;
export const PLAN_STEP_MAX = 120;
/** task_checkpoint's summary, kept whole up to this many characters. */
export const CHECKPOINT_MAX = 8000;
/** A finished step's one-line result. */
export const STEP_RESULT_MAX = 200;

/** The latest time a JS Date can hold (ms since the epoch). */
const MAX_DATE_MS = 8.64e15;
/** A time a record may hold: finite ms since the epoch that a Date can show. Anything else (a hand edit, 1e20) is dropped, not drawn. */
export function isTimestamp(at: unknown): at is number {
  return typeof at === "number" && Number.isFinite(at) && at >= 0 && at <= MAX_DATE_MS;
}

/** The plan step an open task is on (its "Now"), if it marked one in progress. An ended task is on none. */
export function currentStep(record: Pick<SubsessionRecord, "plan" | "status">): string | undefined {
  if (!OPEN_STATUSES.has(record.status)) return undefined;
  return record.plan?.find((s) => s.status === "in_progress")?.text;
}

/** task_finish's `owner_action`: one line. */
export const OWNER_ACTION_MAX = 300;

/** The number of the task's latest report: `reportSeq`, or 1 for a record written before reports were counted. */
export function reportNumber(record: Pick<SubsessionRecord, "reportSeq">): number {
  return record.reportSeq ?? 1;
}

/** What a finished task still asks of the owner, or undefined. Such a task is "Needs you" and never archived. */
export function needsOwner(record: Pick<SubsessionRecord, "status" | "ownerAction">): string | undefined {
  return record.status === "finished" && record.ownerAction ? record.ownerAction : undefined;
}

/** Why a task cannot be put away as resolved, or undefined when it can. The store holds `resolved` to this on every write, so new activity brings a task back. */
export function unsettled(record: Pick<SubsessionRecord, "status" | "ownerAction" | "pendingInput">): "open" | "needs_owner" | "unread" | undefined {
  if (needsOwner(record)) return "needs_owner";
  if (record.status === "finished") return record.pendingInput.length > 0 ? "unread" : undefined;
  return TERMINAL_STATUSES.has(record.status) ? undefined : "open";
}

/** One line, trimmed, at most `max` characters (by code point, so a pair is never split; trimmed again after the cut, so it reads back the same). */
export function oneLine(text: string, max: number): string {
  const [first = ""] = text.trim().split("\n");
  return Array.from(first.trim()).slice(0, max).join("").trimEnd();
}

/**
 * Every line joined into one (breaks and their surrounding spaces become one
 * space), trimmed, cut at `max` code points, trimmed again; `oneLine` would
 * drop the reason on a later line.
 */
export function joinedLine(text: string, max: number): string {
  return Array.from(text.trim().replace(/\s*[\r\n]\s*/g, " ")).slice(0, max).join("").trimEnd();
}
/** Inputs a task may have owed at once; more are refused (never silently dropped). */
export const PENDING_INPUT_MAX = 50;
/** Slots input held for a task waiting on the owner never takes, kept for the owner's message that wakes it. */
export const PENDING_INPUT_OWNER_RESERVE = 5;
/** How an owner's `/s` or panel message starts: an envelope only the harness writes (a relay starts with its own). */
export const OWNER_MESSAGE_MARKER = '<tomo-event type="subsession-owner-message"';
