import { defineTool } from "./define-tool.js";
import type { RuntimeTool } from "../runtime/types.js";
import { z } from "zod";
import { CronStore, CronStoreReadError } from "../cron/store.js";
import { parseCreatableSchedule, parseStaleAfter, staleWindowMs, unschedulableReason } from "../cron/schedule.js";
import { canManageJob, isStorableSessionKey } from "../cron/scope.js";
import { MIXED_AUDIENCE_KEY } from "../agent/audience.js";
import type { CronJob, CronRunStatus } from "../cron/types.js";
import { errorMessage } from "../error-text.js";

/**
 * The schedule_* tools of the `tomo-internal` server, over `CronStore`.
 * Deferred (no `alwaysLoad`): most turns do not touch the cron store. The
 * `cron_jobs` table is shared with `tomo cron`, the scheduler and the web
 * process; `tomo cron` is the unrestricted audit surface, not built from
 * these tools.
 *
 * @param storePath  Override the database path (tests).
 * @param caller  The session these tools act on behalf of: a key, or a
 *   getter resolved at call time.
 *
 *   Every tool here is scoped by `canManageJob` (src/cron/scope.ts). The cron
 *   store is one table shared by every session, so unscoped, a group chat
 *   (where any participant can steer the model) could list the text of every
 *   reminder the owner scheduled from their DM, remove or re-enable them, or
 *   create a job that fires a crafted message into the owner's DM.
 *
 *   A getter, because a summoned group's messages run on the owner's `dm:`
 *   session, so a fixed key would hand the group the owner's DM scope. The
 *   getter returns the audience of the turn in flight (`Agent.scopedCallerKey`).
 *
 *   Left undefined, the tools are unscoped (tests and non-session callers).
 */
export function buildCronTools(
  storePath?: string,
  caller?: string | (() => string | undefined),
): RuntimeTool[] {
  /** Resolved per call: a summoned-group turn changes the answer mid-session. */
  const callerKey = (): string | undefined => (typeof caller === "function" ? caller() : caller);
  const context: CronCaller = {
    storePath,
    callerKey,
    manageable: (job) => canManageJob(job, callerKey()),
    canTarget: (session) => canManageJob({ sessionKey: session }, callerKey()),
  };
  return [
    scheduleCreateTool(context),
    scheduleListTool(context),
    scheduleEnableTool(context),
    scheduleRemoveTool(context),
  ];
}

/** The caller the schedule tools act for, resolved per call. */
interface CronCaller {
  storePath: string | undefined;
  callerKey: () => string | undefined;
  manageable: (job: Pick<CronJob, "sessionKey">) => boolean;
  /**
   * May this caller aim a job at `session`? A group may only target itself,
   * because anyone in it can steer the model. A DM, the owner's own, may
   * schedule into another session ("remind the family group every Sunday").
   */
  canTarget: (session: string) => boolean;
}

/** Every refusal names the way round it, so the model can tell the user. */
const ELSEWHERE = "this session can only manage scheduled tasks that fire into this conversation — use `tomo cron` on the Mac to see or change the rest.";

function scheduleCreateTool({ storePath, callerKey, canTarget }: CronCaller): RuntimeTool {
  return defineTool(
    "schedule_create",
    [
      "Create a scheduled task that fires a message back into a session at a future time, on an interval, or on a cron pattern.",
      "",
      "Use when the user asks for a reminder, recurring nudge, future check-in, or any time-triggered prompt to themselves or a group.",
      "",
      "Schedule formats (free-form string):",
      "- `in 20m`, `in 2h`, `in 3d` — one-shot relative; auto-deletes after firing.",
      "- `2026-05-01T19:00` — one-shot at an ISO date/time; auto-deletes after firing.",
      "- `every 30m`, `every 6h` — recurring interval.",
      "- 5-field cron like `0 9 * * *` (daily 9am), `0 9 * * 1-5` (weekdays 9am) — recurring.",
      "",
      "One-shot trap: a cron expression with a specific day-of-month + month (e.g. `0 19 1 5 *`) re-fires every year. For a single fire on a calendar date, prefer the ISO date form, or pass `once: true` with the cron expression.",
      "",
      "The `session` field is the routing target (the **Session key** in the agent system prompt). Omit it to schedule into the current conversation; pass it only when the user explicitly addresses someone else. A group chat can only schedule into itself.",
      "",
      "Returns the created job (id, schedule, lifecycle, nextRunAt).",
    ].join("\n"),
    {
      name: z.string().min(1).max(80).describe(
        "Short slug-style name for the job (e.g. `airplant-weekly-soak`). Used in logs and `cron list` output.",
      ),
      schedule: z.string().min(1).describe(
        'Schedule string. Examples: "in 20m", "in 3d", "2026-05-01T19:00", "every 1h", "0 9 * * *". '
          + "Recurring intervals must be at least 30s (the scan interval) and at most 366 days.",
      ),
      message: z.string().min(1).max(4000).describe(
        "The text the user (or scheduler) will receive when the job fires. Written as a system message into the target session.",
      ),
      session: z.string().min(1).optional().describe(
        'Session key to deliver to. Defaults to the current session, which is almost always what you want. Identity DM ("dm:alice"), iMessage chat key ("imessage:any;+;<guid>"), Telegram chat key ("telegram:-100…"), etc.',
      ),
      once: z.boolean().optional().describe(
        "Override lifecycle. Defaults to true for one-time `at` schedules and false for recurring (`every`/cron). Pass `true` to make a cron expression fire once and auto-delete; pass `false` to keep an `at` job around as a disabled record after firing.",
      ),
      staleAfter: z.string().min(1).max(20).optional().describe(
        'How late a missed run (Tomo was down) may still fire, e.g. "30m", "6h"; a run missed by more is skipped and the owner is told (a recurring job waits for its next slot; a one-shot does not run and is left disabled). "0" = always catch up (use for backups and anything that must not be skipped). '
          + "Default: half the period, at most 12h, for daily-or-shorter jobs; longer periods always catch up; 2h for one-shots (at least 1m), except a sub-session's own check-back, which always catches up. An interrupted run is never re-run, whatever this says; a failed one-shot's retries are not affected by it.",
      ),
    },
    async ({ name, schedule, message, session, once, staleAfter }) => {
      const staleAfterMs = staleAfter === undefined ? undefined : parseStaleAfter(staleAfter);
      if (staleAfterMs === null) {
        return {
          content: [{ type: "text" as const, text: `schedule_create failed: invalid staleAfter "${staleAfter}": use a duration like 30m, 6h, 2d, or 0.` }],
          isError: true,
        };
      }
      const target = session ?? callerKey();
      if (target === undefined) {
        return {
          content: [{ type: "text" as const, text: "schedule_create failed: no session to deliver to." }],
          isError: true,
        };
      }
      // A mixed-audience turn resolves to a sentinel that owns nothing. It is
      // refused as "elsewhere", like any foreign session, not as a malformed
      // key (that message would coach the model on key shape).
      if (target === MIXED_AUDIENCE_KEY) {
        return {
          content: [{ type: "text" as const, text: `schedule_create failed: ${ELSEWHERE}` }],
          isError: true,
        };
      }
      // Shape before scope: a malformed target is a usage error and gets a
      // corrective message. Stored, it would be a job that can never deliver.
      if (!isStorableSessionKey(target)) {
        return {
          content: [{
            type: "text" as const,
            text: `schedule_create failed: "${target}" is not a session key. Use the session key from the system prompt — "dm:<identity>", or "<channel>:<chatId>" such as "telegram:-1001234567".`,
          }],
          isError: true,
        };
      }
      if (!canTarget(target)) {
        // Deliberately does not confirm whether the target session exists.
        return {
          content: [{ type: "text" as const, text: `schedule_create failed: ${ELSEWHERE}` }],
          isError: true,
        };
      }
      // Validate the schedule on its own, not via `store.add`, whose failures
      // are about the store. `parseCreatableSchedule` is shared with `tomo
      // cron add`. A well-formed schedule with no future occurrence (a past
      // date, a cron pattern that never comes round) is refused too: stored,
      // it would be `enabled: true, nextRunAt: null`, reported as scheduled
      // and never picked up by the scan.
      const parsed = parseCreatableSchedule(schedule);
      if (parsed.kind === "unparseable") {
        return {
          content: [{ type: "text" as const, text: `schedule_create failed: invalid schedule "${schedule}": ${parsed.detail}` }],
          isError: true,
        };
      }
      if (parsed.kind === "unschedulable") {
        return {
          content: [{
            type: "text" as const,
            text: `schedule_create failed: invalid schedule "${schedule}": ${parsed.reason}, so the task could never fire. Pick a future time.`,
          }],
          isError: true,
        };
      }
      try {
        const store = new CronStore(storePath);
        const job = store.add({
          name,
          schedule: parsed.schedule,
          message,
          sessionKey: target,
          deleteAfterRun: once,
          ...(staleAfterMs !== undefined ? { staleAfterMs } : {}),
        });
        return {
          content: [{ type: "text" as const, text: JSON.stringify(summarizeJob(job), null, 2) }],
        };
      } catch (err) {
        // The schedule was fine; the store was not. Said, or the agent would
        // keep rewriting a good schedule string.
        const detail = err instanceof CronStoreReadError
          ? `the schedule store could not be read (${err.path}) — the schedule itself is valid`
          : errorMessage(err);
        return {
          content: [{ type: "text" as const, text: `schedule_create failed: ${detail}` }],
          isError: true,
        };
      }
    },
    {
      searchHint: "schedule task reminder cron recurring one-shot future fire trigger ping",
    },
  );
}

function scheduleListTool({ storePath, manageable }: CronCaller): RuntimeTool {
  return defineTool(
    "schedule_list",
    [
      "List every scheduled task in the store. Use to audit what reminders/recurring jobs exist before adding more, or to find a job's id for removal.",
      "",
      "Returns an array; each entry includes id, name, lifecycle (`once`|`recurring`), enabled, schedule, message, sessionKey, nextRunAt, lastStartedAt, lastRunAt, lastStatus, and staleAfterMs (the catch-up window: a run missed by more is skipped; 0 = always catch up), and lastSkippedAt (when a run was last skipped that way). Times are ISO-8601 in UTC.",
      "",
      "`lastStatus: \"interrupted\"` means a run was dispatched but the daemon restarted before it finished — the work may be partly done. It is not re-fired: a one-shot is left disabled (use `schedule_enable` to run it again, and only after checking whether the task actually completed); a recurring job is not disabled for it and, if still enabled, waits for its next slot.",
      "A one-shot that is disabled with a `lastSkippedAt` was missed by more than its window and did not run; the owner has been or will be told. If it is still wanted, `schedule_enable` runs a dated one right away; one on a cron pattern waits for its next slot.",
      "`lastStatus: \"empty\"` means the run finished but its turn ended with no reply text (not a deliberate NO_REPLY) — scheduled like ok, worth a look.",
      "",
      "Scoped to this session: only tasks this conversation may manage are listed. If others exist, a trailing line says how many — nothing else about them. A task with an empty `sessionKey` is an orphan that fires into no conversation; it shows up here for the owner's DM so it can be cleaned up rather than staying invisible and still running.",
    ].join("\n"),
    {},
    async () => {
      const store = new CronStore(storePath);
      const all = store.list();
      const visible = all.filter(manageable);
      const hidden = all.length - visible.length;
      return {
        content: [
          { type: "text" as const, text: JSON.stringify(visible.map(summarizeJob), null, 2) },
          // A bare count: the text of the owner's reminders and which
          // sessions exist are what is protected. Reported at all because
          // "no tasks" and "no tasks you can see" differ, and the model would
          // otherwise tell the user there are none.
          ...(hidden > 0
            ? [{
              type: "text" as const,
              text: `${hidden} further scheduled task${hidden === 1 ? " belongs" : "s belong"} to other sessions and cannot be listed here — use \`tomo cron\` on the Mac to audit every session's tasks.`,
            }]
            : []),
        ],
      };
    },
    {
      searchHint: "list scheduled tasks reminders crons jobs audit",
    },
  );
}

function scheduleEnableTool({ storePath, manageable }: CronCaller): RuntimeTool {
  return defineTool(
    "schedule_enable",
    [
      "Enable or disable a scheduled task without deleting it.",
      "",
      "The main use is a one-shot left disabled after an interrupted run (`lastStatus: \"interrupted\"` in `schedule_list`) — the daemon restarted mid-run, so the task may already have done its work. Check that first; enabling it runs it again. (A recurring job is not disabled for an interrupted run; if still enabled, it waits for its next slot.) The other is a one-shot skipped because Tomo was down past its catch-up window (`lastSkippedAt`): that one did not run. Enabling clears the interrupted state and recomputes the next run (a one-shot whose time has passed fires on the next poll).",
      "",
      "Pass `enabled: false` to park a job you want to keep but not run.",
      "",
      "Scoped: this conversation's own jobs always; from a DM, also jobs that deliver into a group chat or that carry no session. A group chat can only enable or disable its own jobs.",
      "",
      "Returns the updated job, or `not_found`.",
    ].join("\n"),
    {
      id: z.string().min(1).describe("The job id from `schedule_list` (e.g. `f43d8a93`)."),
      enabled: z.boolean().optional().describe("Target state. Defaults to true (enable)."),
    },
    async ({ id, enabled }) => {
      const store = new CronStore(storePath);
      // Guarded inside setEnabled's write transaction, so a job another
      // process changed meanwhile is still checked.
      const job = store.setEnabled(id, enabled ?? true, manageable);
      if (job === "refused") {
        // Deliberately does not name the owning session.
        return {
          content: [{
            type: "text" as const,
            text: `Job ${id} belongs to a different session; ${ELSEWHERE}`,
          }],
          isError: true,
        };
      }
      if (!job) {
        return { content: [{ type: "text" as const, text: `Job ${id} not found.` }] };
      }
      if (job === "unschedulable") {
        // The dead-job shape `schedule_create` refuses, reached from the
        // other side: a recurring schedule that ran out of occurrences since
        // the job was created. (A one-shot whose time has passed is not this:
        // enabling re-arms it for the next poll.)
        const existing = store.get(id);
        const why = existing ? unschedulableReason(existing.schedule, Date.now()) : "it has no future occurrence";
        return {
          content: [{
            type: "text" as const,
            text: `schedule_enable failed: job ${id} cannot be enabled: ${why}, so it could never fire. ` +
              "Remove it, or create a new task with a schedule that still has a future run.",
          }],
          isError: true,
        };
      }
      return {
        content: [{ type: "text" as const, text: JSON.stringify(summarizeJob(job), null, 2) }],
      };
    },
    {
      searchHint: "enable disable resume pause reactivate scheduled task reminder cron job interrupted",
    },
  );
}

function scheduleRemoveTool({ storePath, manageable }: CronCaller): RuntimeTool {
  return defineTool(
    "schedule_remove",
    [
      "Remove a scheduled task by id. Use when a reminder is no longer needed, or to clean up a one-shot left disabled by an older code path.",
      "",
      "Returns `removed` or `not_found`.",
      "",
      "Scoped to this session: only tasks this conversation may manage can be removed here.",
    ].join("\n"),
    {
      id: z.string().min(1).describe("The job id from `schedule_list` (e.g. `f43d8a93`)."),
    },
    async ({ id }) => {
      const store = new CronStore(storePath);
      // The guard runs inside remove()'s write transaction, against the job
      // as stored at that moment; a separate `store.get(id)` check would
      // race another process's write.
      const removed = store.remove(id, manageable);
      if (removed === "refused") {
        // Deliberately does not name the owning session.
        return {
          content: [{ type: "text" as const, text: `Job ${id} belongs to a different session; ${ELSEWHERE}` }],
          isError: true,
        };
      }
      // Not found is an expected outcome of list, pick, remove; isError would
      // push the agent toward retrying.
      return {
        content: [{
          type: "text" as const,
          text: removed ? `Removed job ${id}.` : `Job ${id} not found.`,
        }],
      };
    },
    {
      searchHint: "remove delete cancel scheduled task reminder cron job",
    },
  );
}

interface JobSummary {
  id: string;
  name: string;
  enabled: boolean;
  lifecycle: "once" | "recurring";
  schedule: { kind: string; at?: string; everyMs?: number; expr?: string; tz?: string };
  message: string;
  sessionKey: string;
  nextRunAt: string | null;
  lastRunAt: string | null;
  lastStartedAt: string | null;
  lastStatus: CronRunStatus | null;
  /** Effective catch-up window in ms (0 = always catch up), and whether it was set explicitly. */
  staleAfterMs: number;
  staleAfterSource: "set" | "default";
  lastSkippedAt: string | null;
}

function summarizeJob(job: CronJob): JobSummary {
  return {
    id: job.id,
    name: job.name,
    enabled: job.enabled,
    lifecycle: job.deleteAfterRun ? "once" : "recurring",
    schedule: job.schedule,
    message: job.message,
    sessionKey: job.sessionKey,
    nextRunAt: job.nextRunAt ? new Date(job.nextRunAt).toISOString() : null,
    lastRunAt: job.lastRunAt ? new Date(job.lastRunAt).toISOString() : null,
    lastStartedAt: job.lastStartedAt ? new Date(job.lastStartedAt).toISOString() : null,
    lastStatus: job.lastStatus,
    staleAfterMs: staleWindowMs(job),
    staleAfterSource: job.staleAfterMs === undefined ? "default" : "set",
    lastSkippedAt: job.lastSkippedAt ? new Date(job.lastSkippedAt).toISOString() : null,
  };
}
