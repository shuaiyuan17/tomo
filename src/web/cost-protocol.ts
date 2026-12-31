/** What the Cost page is told (`GET /api/v1/cost`). */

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
/**
 * One of the places the money went (WebCost.places): a conversation with the
 * sub-sessions it started, each row counted where its sub-session belonged
 * when it was spent.
 */
export interface WebCostPlace {
  /** Opaque; for `place=<id>`. */
  id: string;
  /** other: conversations that are none of these. cleared: sub-sessions whose record is gone and whose starter is not known. */
  kind: "main" | "project" | "space" | "group" | "other" | "cleared";
  /** The name of a project, space or group, as it is now; empty when it has none that is known. A client names those, and the other kinds, itself. */
  label: string;
  /** A project's or space's icon; absent: the default. */
  icon?: string;
  /** A project or space deleted since. */
  deleted?: true;
  costUsd: number;
  /** A group with a daily cap: what counts against it on the owner's day today, whatever the range. */
  budget?: { todayUsd: number; dailyUsd: number };
}
export interface WebCostSession {
  /** The web session id when the browser can open it (owner DM, groups). */
  id?: string;
  label: string;
  /** task: a sub-session (`task:<id>`), labelled by its title ("Task" when it is not known). */
  kind: "dm" | "group" | "other" | "task";
  costUsd: number;
  turns: number;
  byCategory: WebCostSplit;
}
/** One sub-session over the range: its own turns plus what its owning session spent on it. */
export interface WebCostTask {
  /** `s3`. */
  id: string;
  /** Its title; "Task" when it is not known. */
  label: string;
  /** Absent once the task's record is gone. */
  title?: string;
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
  /** null: an old job's rows, which have its name alone, or the scheduled turns with no job (`name` is then OTHER_SCHEDULED, src/usage/other-scheduled.ts). */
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
interface WebCostLimitWindow {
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
 * `GET /api/v1/cost?from&to&top&topTasks&place`, from the usage ledger. Dollars
 * are estimates at list prices, never a bill. Dates `YYYY-MM-DD` in `timeZone`
 * (the owner's). `topTasks=0` keeps sub-sessions' turns, and the turns run for
 * them, out of topTurns. `place=<id>` (WebCostPlace.id) is the same report of
 * that place alone; an id nothing ever cost under is `404 place_not_found`.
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
  /** Costliest first, `other` and `cleared` last. They add up to totals.costUsd. Absent from older servers. */
  places?: WebCostPlace[];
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
  cloud: { costUsd: number; list: { id: string; label: string; /** As on WebCostTask. */ title?: string; costUsd: number }[] };
  topTurns: WebCostTurn[];
  /** Relative to today, whatever the range. */
  glance: WebCostGlance;
  limits: WebCostLimits | null;
  generatedAt: number;
}
