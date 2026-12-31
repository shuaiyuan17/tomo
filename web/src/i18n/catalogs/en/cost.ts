/** The Study's Cost page. */
export const cost = {
  range: { label: "Period", today: "Today", days_one: "{{count}} day", days_other: "{{count}} days" },
  total: {
    turns_one: "{{turns}} turn", turns_other: "{{turns}} turns", nothing: "Nothing was spent in this time", cloudOnly: "Only cloud tasks, billed apart", notRecorded: "Nothing was recorded this day",
    overcounted: "Includes over-counted days, from before Sep 23",
    up: "{{percent}} more than the {{days}} days before", down: "{{percent}} less than the {{days}} days before", same: "About the same as the {{days}} days before",
  },
  typical: { above: "{{ratio}}× a typical day", below: "{{percent}}% below a typical day", about: "About a typical day" },
  glance: { heading: "At a glance", before: "{{cost}} before", perDay: "{{cost}} a day", typical: "Typical day", median: "median", busiest: "Busiest" },
  calendar: "Ten weeks",
  places: { heading: "Where it went", main: "Main conversation", other: "Other conversations", cleared: "Cleared sub-sessions", deleted: "Deleted", project: "Project", space: "Space", group: "Group chat", budget: "Today {{today}} of {{limit}}" },
  tasks: "Sub-sessions", unnamed_one: "{{count}} with its record cleared", unnamed_other: "{{count}} with their records cleared", several: "For several at once",
  scheduled: "Scheduled jobs", runs_one: "{{count}} run", runs_other: "{{count}} runs",
  turns: "Costliest turns", more: "More", trend: "Over time", byHour: "Cost by hour", byDay: "Cost by day", models: "Models",
  cloud: "Cloud tasks", cloudBilled: "{{cost}} billed, not in the total",
  showMore_one: "Show {{count}} more ({{cost}})", showMore_other: "Show {{count}} more ({{cost}})", showFewer: "Show fewer",
  footnote: "Estimated at API list prices, not a bill.",
  byWho: "Cost by who started it",
  category: {
    you: "Conversation", youHint: "Turns started by a message: yours, or one in a group",
    background: "Background", backgroundHint: "Heartbeats and turns that pick up finished background work",
    scheduled: "Scheduled", scheduledHint: "Cron jobs and other scheduled turns",
    tasks: "Sub-sessions", tasksHint: "Sub-sessions' own turns, and the turns their conversation ran for them",
  },
  lessThan: "<{{value}}",
  turn: {
    heartbeat: "Heartbeat", background: "Background work finished", restart: "After a restart", delegate: "Delegated message",
    cron: "Scheduled job", scheduled: "Scheduled turn", other: "Turn",
  },
  est: { label: "est.", title: "Estimated at API list prices by the Claude SDK. On a subscription this is not what you pay." },
  heatmap: {
    nothing: "{{day}}: nothing recorded", title: "{{day}}: {{cost}}", overcountedTitle: "{{day}}: {{cost}} (over-counted, before the Sep 23 fix)",
    overcountedLabel: "{{day}}: {{cost}}, over-counted", top: "{{cost}}+", overcounted: "over-counted (before Sep 23)",
  },
  loading: "Loading cost",
  error: { cost_unavailable: "Cost data is not available on this install.", invalid_range: "That day cannot be shown.", other: "Cost is unavailable right now." },
  empty: { heading: "Nothing recorded yet", body: "Every turn from now on is written to the usage ledger, and its estimated cost shows up here as soon as it finishes." },
  byModel: {
    label: "Cost by model", unknown: "Model not recorded", turns: "Turns",
    input: "Input", output: "Output", cacheRead: "Cache read", cacheWrite: "Cache write",
  },
} as const;
