/** The Tasks rail: running tasks, the task view's states, and upcoming scheduled jobs. */
export const tasks = {
  heading: "Tasks", close: "Close tasks", closeTitle: "Close", view: "The task view", list: "Task list",
  watchers: "Show watchers", watchersCount_one: "Show watchers ({{count}})", watchersCount_other: "Show watchers ({{count}})",
  empty: "Nothing running in the background.", groupTag: " · group",
  shellTitle: "{{label}}\n\n{{command}}\n\nOpen to see the full command", untitled: "Untitled task",
  backgroundTitle: "Keeps running after Tomo has replied", backgroundTag: "background", working: "Working", childrenRunning: "what it started is still running",
  foldedShells_one: "{{count}} shell command done", foldedShells_other: "{{count}} shell commands done",
  lastStep_one: "{{tool}} · {{count}} tool use", lastStep_other: "{{tool}} · {{count}} tool uses",
  type: { local_agent: "subagent", local_bash: "shell", local_workflow: "workflow", monitor: "monitor", mcp_task: "MCP task", remote_agent: "remote agent", task: "task" },
  state: { running: "Running", completed: "Done", failed: "Failed", stopped: "Stopped", ended: "Ended" },
  scheduled: {
    heading: "Scheduled", once: "Once", repeats: "Repeats", viewAll: "View all",
    overdue: "overdue", dueNow: "due now", inMinutes_one: "in {{count}} min", inMinutes_other: "in {{count}} min",
    inHours_one: "in {{count}} h", inHours_other: "in {{count}} h", today: "Today {{time}}", tomorrow: "Tomorrow {{time}}",
  },
  control: {
    background: "Move to background", backgroundTitle: "Tomo stops waiting for it; it keeps running and reports back when it is done", stop: "Stop task",
    stopFailed: "Couldn't stop it. It may have just finished.", backgroundFailed: "Couldn't move it. It may have finished, or is no longer in the foreground.",
  },
  back: "Back to tasks", backgroundSuffix: " · background", now: "Now:",
  transcript: {
    label: "Subagent transcript", goneKept: "This task has left the panel, so nothing more can be loaded. What was read stays here.",
    earlier: "Load earlier", nothingYet: "Nothing yet.", noSteps: "No recorded steps.", messageFrom: "Message from {{agent}}", jump: "↓ Jump to latest",
  },
  brief: { heading: "Brief", less: "Show less", more: "Show more", truncated: "{{text}}\n\n… (truncated)" },
  note: { loading: "Opening…", missing: "Nothing recorded for this task yet.", gone: "This task has left the panel, so nothing more can be loaded.", error: "This task can't be shown right now." },
  command: { heading: "Command", truncated: "\n… (truncated)" },
  subsession: {
    group: "Sub-sessions", openTitle: "Open {{id}} to talk to it",
    cloud: "Runs in the cloud (Claude Managed Agents)", cloudSpend: "{{spent}} of {{budget}} spent", cloudSpent: "{{spent}} spent",
    earlier_one: "{{n}} earlier", earlier_other: "{{n}} earlier",
    state: { working: "Working", background: "Waiting on background work", active: "Active", queued: "Queued", waitingOwner: "Waiting for you", needsYou: "Needs you", waiting: "Waiting", finished: "Done", cancelled: "Cancelled", failed: "Failed" },
    conversation: "Conversation with {{id}}",
    you: "You", tag: { ask: "Question", notify: "Update" }, report: "Report", earlierReport: "Earlier report #{{seq}}",
    checkpoint: { heading: "Checkpoint" },
    context: {
      label: "Context", progress: "Context tokens used",
      compacted: "Compacted: {{sizes}}", compactedNoSizes: "Compacted",
    },
    doing: { heading: "What {{agent}}'s doing", inProgress: "In progress", pending: "Not started", done: "Done", earlier: "Show {{count}} earlier", fewer: "Show fewer" },
    progress: { label: "What {{agent}}'s doing: ", show: "Show what {{agent}}'s doing", hide: "Hide what {{agent}}'s doing", next: "Next: {{step}}", count: "{{done}} of {{total}} steps done" },
    updates: {
      planChanged: "Plan changed: {{reason}}", withReason: "{{label}}: {{reason}}", heading: "Decisions and updates", more: "Show all ({{count}})", fewer: "Show fewer",
      milestone: { started: "Started", waitingOwner: "Waiting for you", finished: "Finished", reopened: "Reopened", cancelled: "Cancelled", failed: "Failed" },
    },
    files_one: "{{count}} file", files_other: "{{count}} files",
    label: "Message to {{id}}", placeholder: "Message {{id}}…", send: "Send to {{id}}",
    sending: "Sending…", sent: "Sent", retry: "Try again",
    ended: "This task has ended. It can't be written to any more.", gone: "This task is no longer available.",
    markDone: {
      label: "Done", marking: "Marking done…", title: "You did what the report asks",
      error: {
        nothing: "Nothing to mark: it no longer asks you anything.", newer: "There's a newer report. Read it first.",
        gone: "The task is gone.", unavailable: "Sub-sessions can't be reached right now.", network: "Not confirmed. Try again.",
      },
    },
    error: {
      ended: "Not sent: the task has ended.", full: "Not sent: too many messages are already waiting for it.",
      gone: "Not sent: the task is gone.", unavailable: "Not sent: sub-sessions can't be reached right now.",
      network: "Not confirmed. It may not have arrived.",
    },
  },
} as const;
