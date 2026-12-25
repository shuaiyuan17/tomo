/** The Study's Cron page. */
export const cron = {
  status: { interrupted: "Interrupted", error: "Last run failed", empty: "Last run gave no reply", ok: "Last run ok" },
  paused: "Paused", oneShot: "One-shot", nextRun: "Next run", lastRun: "Last run", lastAt: "{{status}} ({{when}})", message: "Message",
  messageMore: "Show the whole message", messageLess: "Show less of the message",
  summary: { scheduled: "{{count}} scheduled", paused: "{{count}} paused" },
  empty: "No scheduled jobs.", gone: "That job is no longer scheduled.",
  error: {
    cron_changed: "This job changed since you opened it. The list has been refreshed; review it and try again.",
    job_not_found: "This job no longer exists.",
    unschedulable: "This schedule has no future run left, so it cannot be resumed.",
    epoch_changed: "Tomo restarted since this page loaded. The list has been refreshed; review it and try again.",
    owner_setup_required: "Tomo has no owner conversation right now, so nothing was changed.",
    cron_unavailable: "The cron store could not be read or written.",
    other: "The change could not be confirmed. Refresh and check the job before trying again.",
  },
  confirm: {
    pauseTitle: "Pause “{{name}}”?", pause: "Pause job", pauseBody: "It will not run again until you resume it. A run already in progress is not stopped.",
    resumeTitle: "Resume “{{name}}”?", resume: "Resume job",
    resumeOverdue: "Its scheduled time has passed, so it will run at the scheduler's next check, within about 30 seconds.", resumeBody: "It will run again on its schedule.",
    deleteTitle: "Delete “{{name}}”?", delete: "Delete job",
    deleteBody: "The job is removed from the schedule. This cannot be undone from here. A run already in progress is not stopped.",
  },
  pause: "Pause", resume: "Resume", delete: "Delete", pauseLabel: "Pause {{name}}", resumeLabel: "Resume {{name}}", deleteLabel: "Delete {{name}}",
  schedule: "Schedule", session: "Session",
  // How a schedule is said (cron-schedule.ts); the expression itself stays on hover.
  scheduleWords: {
    once: "Once", daily: "Every day at {{time}}", weekdays: "Weekdays at {{time}}", weekly: "Every {{day}} at {{time}}", days: "{{days}} at {{time}}",
    hourlyAt: "Every hour at :{{minute}}", inZone: "{{schedule}} ({{zone}})",
    everyDays_one: "Every day", everyDays_other: "Every {{count}} days", everyHours_one: "Every hour", everyHours_other: "Every {{count}} hours",
    everyMinutes_one: "Every minute", everyMinutes_other: "Every {{count}} minutes", everySeconds_one: "Every second", everySeconds_other: "Every {{count}} seconds",
  }, working: "Working…", offline: "Changes are available while connected.",
  edit: "Edit", editLabel: "Edit {{name}}", add: "New job",
  form: {
    addTitle: "New job", editTitle: "Edit {{name}}", name: "Name", when: "When", message: "Message",
    messagePlaceholder: "What Tomo is asked when it runs",
    mode: { days: "On days", every: "Repeat", once: "Once", custom: "Cron" },
    at: "Date and time", time: "Time", days: "Days", every: "Every", expr: "Cron expression",
    unit: { minutes: "minutes", hours: "hours", days: "days" }, unitLabel: "Unit",
    exprHint: "minute hour day month weekday",
    save: "Save", saving: "Saving…", create: "Add job", creating: "Adding…",
    problem: {
      name: "Give it a name.", message: "Write what it should say.", at: "Pick a date and time.", past: "That time has passed.",
      time: "Pick a time.", days: "Pick at least one day.", every: "Use a whole number, from 1 minute to 366 days.", expr: "Five or six fields, separated by spaces.",
    },
    error: {
      invalid_schedule: "The scheduler cannot read this schedule.", unschedulable: "This schedule has no future run.",
      cron_running: "It's running now. Change the schedule after it finishes.",
      invalid_cron_change: "Something in the form was not accepted. Check the name and message.",
    },
  },
} as const;
