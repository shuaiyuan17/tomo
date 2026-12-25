/** The Study's Todos page. */
export const todos = {
  error: { unavailable: "The todo store could not be read. Nothing was changed." },
  waiting: { owner: "Waiting on you", me: "Waiting on {{agent}}", external: "Waiting on others" },
  empty: { hidden: "No open todos in your conversations.", none: "No open todos. Ask {{agent}} to keep track of something, or send /todo add." },
  groupDue_one: "{{count}} due", groupDue_other: "{{count}} due",
  hidden_one: "{{count}} more open in conversations that are not shown here.", hidden_other: "{{count}} more open in conversations that are not shown here.",
  summary: {
    label: "Summary", open: "{{open}} of {{max}} open", dueNone: "Nothing due",
    waiting_one: "{{count}} waiting on you", waiting_other: "{{count}} waiting on you",
    due_one: "{{count}} due for review", due_other: "{{count}} due for review",
    full: "At the limit: {{agent}} cannot add another until one is resolved.",
    near_one: "{{count}} left before {{agent}} has to resolve one first.", near_other: "{{count}} left before {{agent}} has to resolve one first.",
    progress: "{{open}} of {{max}} open todos",
  },
  next: "Next", snoozeLast: "{{snooze}}, none left", snoozeReason: ": {{reason}}", inGroup: "In {{group}}", addedByYou: "Added by you",
  snoozed_one: "Snoozed {{count}} of {{max}}", snoozed_other: "Snoozed {{count}} of {{max}}",
  due: "Due {{when}}", review: "Review {{when}}", reviewOn: "Review {{date}}",
  actions: { more: "More for {{title}}", chat: "Chat about this", done: "Mark as done", doneFor: "Mark {{title}} as done", delete: "Delete" },
  toast: {
    done: "Done: “{{title}}”", deleted: "Deleted “{{title}}”", reopened: "Open again: “{{title}}”",
    changed: "This todo changed meanwhile, so it was left as it is.", failed: "Couldn't change the todo. Try again.",
    undoChanged: "It changed meanwhile, so it can't be undone.", undoFailed: "Couldn't reopen “{{title}}”.",
  },
  recent: { heading: "Recently closed", latest_one: "Latest {{count}}", latest_other: "Latest {{count}}", done: "Done {{when}} · by {{who}}", dropped: "Dropped {{when}} · by {{who}}", you: "you" },
} as const;
