/** The Study's Machine page: the CPU, memory, disks and busiest processes of the machine Tomo runs on. */
export const machine = {
  unavailable: "Not available",
  cpu: {
    title: "CPU", busy: "Busy", cores_one: "{{count}} core", cores_other: "{{count}} cores",
    load: "Load {{one}} · {{five}} · {{fifteen}}", loadHint: "Average number of processes wanting the CPU over the last 1, 5 and 15 minutes. Above the core count, work is waiting.",
    noLoad: "Load not available", meter: "CPU in use",
  },
  memory: {
    title: "Memory", swap: "Swap {{used}} of {{total}}", noSwap: "No swap in use", swapUnknown: "Swap not available", meter: "Memory in use",
    pressure: { normal: "Pressure normal", warning: "Pressure high", critical: "Pressure critical", unknown: "Pressure not available" },
  },
  history: {
    cpuLabel: "CPU use over the last hour", memoryLabel: "Memory use over the last hour",
    start: "1 hour ago", now: "Now", collecting: "Collecting: the curve fills in over the next hour.",
    point: "{{time}} · {{value}}", none: "No reading",
  },
  disks: {
    title: "Disks", system: "System disk", unread: "Disk could not be read", free: "{{free}} free of {{total}}",
    used: "{{percent}} used", usedLabel: "{{name}}: {{percent}} used", nearlyFull: "Nearly full",
    role: { data: "Tomo data", workspace: "Workspace", backup: "Backups" },
  },
  processes: {
    title: "Busiest processes", sortLabel: "Sort by", byCpu: "CPU", byMemory: "Memory", name: "Process",
    cpuHint: "{{percent}} of one core", unavailable: "The process list is not available on this machine right now.",
    tomo: "{{agent}} in all", tomoCount_one: "{{count}} process", tomoCount_other: "{{count}} processes",
    kind: { daemon: "Tomo", web: "Tomo web", claude: "Claude", codex: "Codex", channel: "Messaging", helper: "Started by Tomo" },
    owner: "Your conversation", group: "Group conversation", otherSession: "Another conversation", task: "Task", taskTitled: "Task · {{title}}",
  },
  uptime: "Up {{duration}}", uptimeUnknown: "Uptime not available",
  refreshNote: "Updates every few seconds while this page is open. CPU figures are shares of the whole machine.",
  stale: "Not updating · last read {{time}}",
} as const;
