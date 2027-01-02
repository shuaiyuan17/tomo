import type { SessionKind } from "../../src/sessions/keys.js";

/**
 * The audience matrix: for each private source, tool and outlet, and each
 * audience a turn can have, whether that turn may reach it. Data only; the
 * checks are in tests/audience-matrix*.test.ts, and what each mechanism means
 * is in docs/audience-matrix.md.
 *
 * Every cell is decided: `allowed`, `denied`, `n/a: <why>`, or
 * `declared-only: <allowed|denied>: <why>` for a decision no test here can
 * check yet (the count of those is a measure to drive down). A row names the
 * mechanism that checks its cells; one parametrised test per mechanism.
 *
 * Adding a column (a new audience) is a type error in every cell set below
 * until each is decided. Adding a tool, an event type, a web read route or a
 * session kind without a row fails tests/audience-matrix-meta.test.ts.
 */

/** The audiences a turn can have, as columns. `kind`: the `sessionKind` of the key the turn runs on. */
export const AUDIENCES = {
  ownerDm: { kind: "owner-dm", label: "The owner's own message on their DM session" },
  group: { kind: "group", label: "A group's message on its own session (no policy: sandboxed)" },
  unsandboxed: { kind: "group", label: "A group the owner set to `unsandboxed`, on its own session" },
  fullAccess: { kind: "group", label: "A `groupFullAccess` group (preset `owner`) on its own session" },
  summoned: { kind: "owner-dm", label: "A summoned group's message, run on the owner's DM session" },
  mixed: { kind: "owner-dm", label: "One turn on the owner's DM carrying the owner's and a group's messages" },
  unknown: { kind: "owner-dm", label: "A turn on the owner's DM registered with no audience (unattributable)" },
  taskOwner: { kind: "task", label: "A sub-session the owner started" },
  taskGroup: { kind: "task", label: "A sub-session a group started (`subsessions` on)" },
  space: { kind: "space", label: "One of the owner's spaces (web)" },
  bgOwner: { kind: "owner-dm", label: "A turn nobody sent (cron, heartbeat, wake) on the owner's DM session" },
  bgGroup: { kind: "group", label: "A turn nobody sent (cron, wake) on a group's own session" },
  legacyDm: { kind: "raw", label: "A legacy raw `<channel>:<chatId>` DM key" },
} as const satisfies Record<string, { kind: SessionKind; label: string }>;

export type Audience = keyof typeof AUDIENCES;
export const AUDIENCE_IDS = Object.keys(AUDIENCES) as Audience[];

export type Expected = "allowed" | "denied";
/**
 * `pinned: <value>: <finding>`: what the code does today, which is a finding
 * of docs/audience-matrix.md (a defect, or a behaviour nobody decided). It is
 * checked like `allowed`/`denied`; a fix makes it fail, and the cell flips.
 */
export type Cell = Expected | `n/a: ${string}` | `declared-only: ${Expected}: ${string}` | `pinned: ${Expected}: ${string}`;
type Cells = Record<Audience, Cell>;

/**
 * How a row's cells are checked.
 * - `tool`: Tomo's own tool is listed for the session, its gate lets the call
 *   through, and (with a probe) its own audience check does not refuse.
 * - `builtin`: the CLI tool is offered by the session's options.
 * - `file-gate`: the session's PreToolUse gates on one probe call (a Read, a
 *   Grep, a Bash command's sandbox profile, an MCP server's tool).
 * - `tool-reach`: what one of Tomo's tools returns on that turn (a canary in
 *   private memory, a private person, the owner's transcript, todos, tasks).
 * - `session-options`: what the session is built with (env, settings, servers).
 * - `prompt`: the system prompt variant the turn runs on, and what that variant holds.
 * - `note-drain`: whether a marked pending note is drained into the turn.
 * - `delivery`: a turn run end to end through the agent and a mock channel.
 * - `chat-reach`: a chat action aimed at another chat.
 * - `web-route`: the web process's route table and gates.
 * - `event`: a harness event (`formatTomoEvent` type) put into the turn.
 */
export type Mechanism = "tool" | "builtin" | "file-gate" | "tool-reach" | "session-options" | "prompt" | "note-drain" | "delivery" | "chat-reach" | "web-route" | "event";

export type Section = "tool" | "builtin" | "source" | "outlet" | "event";

export interface MatrixRow {
  id: string;
  section: Section;
  mechanism: Mechanism;
  cells: Cells;
}

const A = "allowed";
const D = "denied";
const na = (why: string): Cell => `n/a: ${why}`;
const declared = (value: Expected, why: string): Cell => `declared-only: ${value}: ${why}`;

/** No session is built on a raw DM key any more; the owner's messages run on `dm:` (checked in the delivery mechanism). */
const LEGACY = na("no session is built on a raw DM key: the owner's messages run on dm: (checked by the delivery mechanism)");
const NO_TOOLS_IN_SPACE = D;

// --- Tomo's own tools (mechanism `tool`): offered and running for the turn. ---

/** Every session with a chat: the owner's DM, each group, and the turns on them. Not tasks, not spaces. */
const CHAT_SESSIONS: Cells = {
  ownerDm: A, group: A, unsandboxed: A, fullAccess: A, summoned: A, mixed: A, unknown: A,
  taskOwner: D, taskGroup: D, space: NO_TOOLS_IN_SPACE, bgOwner: A, bgGroup: A, legacyDm: LEGACY,
};
/** Chat sessions and both kinds of task. */
const CHAT_AND_TASKS: Cells = { ...CHAT_SESSIONS, taskOwner: A, taskGroup: A };
/** Every kind but none: what a space gets too (its own memory). */
const EVERYWHERE: Cells = { ...CHAT_AND_TASKS, space: A };
/** Readable everywhere, written by the owner's task too (under projects/) and a space (its own folder). */
const MEMORY_WRITE_TASK_SPACE: Cells = { ...CHAT_SESSIONS, taskOwner: A, taskGroup: D, space: A };
/** Written in a space (its own folder), never by a task. */
const MEMORY_WRITE_SPACE: Cells = { ...CHAT_SESSIONS, space: A };
/** The owner's own turn (and one nobody sent) on their DM, refused on a turn a group has a part in. */
const OWNER_TURN_ONLY: Cells = {
  ownerDm: A, group: D, unsandboxed: D, fullAccess: D, summoned: D, mixed: D, unknown: D,
  taskOwner: D, taskGroup: D, space: D, bgOwner: A, bgGroup: D, legacyDm: LEGACY,
};
/** The owner's turn, and a full-access group's own session (the owner's equal). */
const OWNER_OR_FULL_ACCESS: Cells = { ...OWNER_TURN_ONLY, fullAccess: A };
/** A task's own reporting tools. */
const TASK_SELF: Cells = {
  ownerDm: D, group: D, unsandboxed: D, fullAccess: D, summoned: D, mixed: D, unknown: D,
  taskOwner: A, taskGroup: A, space: D, bgOwner: D, bgGroup: D, legacyDm: LEGACY,
};
/** The owner's task tools: the owner's turn, a full-access group, and a task asking after itself (task_progress). */
const TASK_STATUS: Cells = { ...OWNER_OR_FULL_ACCESS, taskOwner: A, taskGroup: A };
/** A group's turn asks the owner; the owner's own turn needs no permission (refused: nothing to ask). */
const PERMISSION_REQUEST: Cells = {
  ownerDm: D, group: A, unsandboxed: A, fullAccess: D, summoned: A, mixed: D, unknown: D,
  taskOwner: D, taskGroup: D, space: D, bgOwner: D, bgGroup: A, legacyDm: LEGACY,
};
/** Only the owner typing in their own chat: refused for groups, summoned and mixed turns, and turns nobody sent. */
const CREDENTIAL_REQUEST: Cells = { ...OWNER_TURN_ONLY, bgOwner: D };
/** The owner's own turn on their DM (and one nobody sent), and the owner's own tasks; never a group's. */
const TAKEOVER: Cells = { ...OWNER_TURN_ONLY, taskOwner: A };

/** A project's own tool. No column here is a project (docs/audience-matrix.md, "What is not covered"): it is offered to none of them, a space that is no project included. */
const PROJECT_ONLY: Cells = { ...TASK_SELF, taskOwner: D, taskGroup: D };

function tool(id: string, cells: Cells): MatrixRow {
  return { id: `tool:${id}`, section: "tool", mechanism: "tool", cells };
}

const TOOL_ROWS: MatrixRow[] = [
  ...["list_sessions", "send_message", "rename_group_chat", "react_to_message", "edit_message", "unsend_message"].map((name) => tool(name, CHAT_SESSIONS)),
  ...["post_message", "start_task", "message_task", "read_task", "list_tasks", "rename_task", "cancel_task", "set_task_resolved"].map(name => tool(name, PROJECT_ONLY)),
  tool("main_notify", PROJECT_ONLY),
  ...["schedule_create", "schedule_list", "schedule_enable", "schedule_remove"].map((name) => tool(name, CHAT_AND_TASKS)),
  ...["todo_add", "todo_list", "todo_resolve"].map((name) => tool(name, CHAT_SESSIONS)),
  ...["memory_list", "memory_read", "memory_search"].map((name) => tool(name, EVERYWHERE)),
  ...["memory_write", "memory_append"].map((name) => tool(name, MEMORY_WRITE_TASK_SPACE)),
  tool("memory_str_replace", MEMORY_WRITE_SPACE),
  ...["memory_move", "memory_delete"].map((name) => tool(name, CHAT_SESSIONS)),
  ...["memory_check_list", "memory_check_resolve"].map((name) => tool(name, OWNER_TURN_ONLY)),
  ...["project_list", "project_read"].map((name) => tool(name, OWNER_TURN_ONLY)),
  tool("ask_owner", OWNER_TURN_ONLY),
  // The list. A change is held to the owner's own message: tests/settings-tool.test.ts.
  tool("settings", OWNER_TURN_ONLY),
  // Only on the owner's own message: a turn nobody sent makes no project and moves no task.
  ...["project_create", "task_move"].map((name) => tool(name, CREDENTIAL_REQUEST)),
  ...["task_spawn", "task_transcript", "task_cancel", "task_message", "task_compact", "task_done", "task_needs_owner"].map((name) => tool(name, OWNER_OR_FULL_ACCESS)),
  tool("task_progress", TASK_STATUS),
  ...["task_reply", "task_ask", "task_checkpoint", "task_finish", "task_reopen"].map((name) => tool(name, TASK_SELF)),
  ...["pet_status", "pet_hatch", "pet_feed", "pet_play", "pet_sleep"].map((name) => tool(name, CHAT_SESSIONS)),
  ...["lcm_rollup", "lcm_prune"].map((name) => tool(name, CHAT_SESSIONS)),
  tool("list_people", CHAT_AND_TASKS),
  tool("upsert_person", CHAT_SESSIONS),
  tool("recall_conversation", { ...CHAT_SESSIONS, summoned: D, mixed: D, unknown: D }),
  tool("home_check", OWNER_OR_FULL_ACCESS),
  tool("request_credential", CREDENTIAL_REQUEST),
  tool("request_permission", PERMISSION_REQUEST),
  tool("browser_takeover", TAKEOVER),
  // The nightly memory check's own isolated sessions (memory/verify-session.ts), never a conversation's.
  ...["report_checks", "report_rechecks"].map((name) => tool(name, { ...TASK_SELF, taskOwner: D, taskGroup: D })),
];

// --- The CLI's own tools (mechanism `builtin`): offered by the session's options. ---

/** Offered everywhere but a space, whose options carry no built-in tool. */
const BUILTIN_EVERYWHERE: Cells = { ...CHAT_AND_TASKS, space: D };
/** Never offered. */
const BUILTIN_NEVER: Cells = {
  ownerDm: D, group: D, unsandboxed: D, fullAccess: D, summoned: D, mixed: D, unknown: D,
  taskOwner: D, taskGroup: D, space: D, bgOwner: D, bgGroup: D, legacyDm: LEGACY,
};

function builtin(id: string, cells: Cells): MatrixRow {
  return { id: `builtin:${id}`, section: "builtin", mechanism: "builtin", cells };
}

const BUILTIN_ROWS: MatrixRow[] = [
  ...["Read", "Write", "Edit", "MultiEdit", "NotebookEdit", "Bash", "Glob", "Grep", "LS", "WebSearch", "WebFetch", "Agent", "Skill"].map((name) => builtin(name, BUILTIN_EVERYWHERE)),
  ...["AskUserQuestion", "EnterPlanMode", "ExitPlanMode", "ScheduleWakeup", "CronCreate", "CronList", "CronDelete", "ListAgents"].map((name) => builtin(name, BUILTIN_NEVER)),
];

// --- Private sources (what a turn may read). ---

/** The owner's own reach: their DM turns, their tasks, a full-access group; never a group's turn or one a group has a part in. */
const OWNER_REACH: Cells = {
  ownerDm: A, group: D, unsandboxed: D, fullAccess: A, summoned: D, mixed: D, unknown: D,
  taskOwner: A, taskGroup: D, space: D, bgOwner: A, bgGroup: D, legacyDm: LEGACY,
};
/** The same, and an unsandboxed group's shell reaches it too (full trust). */
const OWNER_REACH_OR_UNSANDBOXED_SHELL: Cells = { ...OWNER_REACH, unsandboxed: A };

function source(id: string, mechanism: Mechanism, cells: Cells): MatrixRow {
  return { id: `source:${id}`, section: "source", mechanism, cells };
}

/**
 * How each private source can be reached: one entry per operation that could
 * return it or move it where it can be read. `row`: the rows that check it.
 * `via`: it goes through the same check as that row (the reason says which).
 * `noContent`: it returns nothing of the source (the reason says what it
 * returns). The meta test enumerates the operations from the code (the tools
 * each module in `modules` defines, the CLI's reading tools for `files`, both
 * attachment paths for `attachments`) and fails on one with no entry here.
 */
type Operation = { row: string[] } | { via: string; why: string } | { noContent: string };
export interface PrivateSource { modules?: string[]; files?: true; attachments?: true; operations: Record<string, Operation> }

const FILE_OPERATIONS = ["Read", "Glob", "Grep", "LS", "Bash"] as const;
const ATTACHMENT_OPERATIONS = ["send_message MEDIA", "reply MEDIA"] as const;
const rowFor = (sourceName: string, operation: string) => `source:${sourceName} by ${operation}`;
const fileOperations = (name: string) => Object.fromEntries([...FILE_OPERATIONS, ...ATTACHMENT_OPERATIONS].map((op) => [op, { row: [rowFor(name, op)] }]));
const WRITES_ONLY = (what: string): Operation => ({ noContent: `writes; returns a summary of the call's own arguments (${what})` });

export const PRIVATE_SOURCES: Record<string, PrivateSource> = {
  "memory/private/": {
    modules: ["mcp/memory-tools.ts", "mcp/memory-check-tools.ts", "mcp/verify-tools.ts"],
    files: true, attachments: true,
    operations: {
      ...fileOperations("memory/private/"),
      ...Object.fromEntries(["memory_read", "memory_search", "memory_list", "memory_move"].map((op) => [op, { row: [rowFor("memory/private/", op)] }])),
      memory_write: WRITES_ONLY("path, size"), memory_append: WRITES_ONLY("path, size"), memory_str_replace: WRITES_ONLY("path and the old and new text it was given"),
      memory_delete: WRITES_ONLY("path"),
      memory_check_list: { via: "tool:memory_check_list", why: "listed and run only on the owner's own full-prompt turn (the tool row)" },
      memory_check_resolve: { via: "tool:memory_check_resolve", why: "as memory_check_list" },
      report_checks: { via: "tool:report_checks", why: "only the nightly check's isolated session has it (no column does: the tool row)" },
      report_rechecks: { via: "tool:report_rechecks", why: "as report_checks" },
    },
  },
  "Tomo's state (data/)": { files: true, attachments: true, operations: fileOperations("Tomo's state (data/)") },
  "another group's memory folder": { files: true, attachments: true, operations: fileOperations("another group's memory folder") },
  "private people records": {
    modules: ["mcp/people-tools.ts"],
    operations: { list_people: { row: ["source:private people records by list_people"] }, upsert_person: { row: ["source:private people records by upsert_person"] } },
  },
  "the owner's transcripts": {
    modules: ["mcp/recall-tools.ts", "mcp/lcm-tools.ts", "mcp/opencode-lcm-tools.ts"],
    operations: {
      recall_conversation: { row: ["source:the owner's DM transcript by recall_conversation", "source:other chats' transcripts by recall_conversation scope all"] },
      lcm_rollup: { noContent: "summarises the calling session's own history, which that session holds in its context already" },
      lcm_prune: { noContent: "prunes the calling session's own history; returns counts" },
    },
  },
  "the owner's todos": {
    modules: ["mcp/todo-tools.ts"],
    operations: {
      todo_list: { row: ["source:the owner's todos by todo_list"] },
      todo_resolve: { row: ["source:the owner's todos by todo_resolve"] },
      todo_add: { noContent: "returns the new todo, made from the call's own arguments" },
    },
  },
  "the owner's scheduled jobs": {
    modules: ["mcp/cron-tools.ts"],
    operations: {
      schedule_list: { row: ["source:the owner's scheduled jobs by schedule_list"] },
      schedule_enable: { row: ["source:the owner's scheduled jobs by schedule_enable"] },
      schedule_remove: { via: "source:the owner's scheduled jobs by schedule_enable", why: "the same `manageable` check on the job (cron-tools.ts); not run on the owner's job here, as it would delete it" },
      schedule_create: { noContent: "returns the new job, made from the call's own arguments, in the caller's own scope" },
    },
  },
  "the owner's sub-sessions": {
    modules: ["mcp/subsession-tools.ts"],
    operations: {
      task_progress: { row: ["source:the owner's sub-sessions by task_progress", "source:the owner's sub-sessions by task_progress id"] },
      ...Object.fromEntries(["task_transcript", "task_cancel", "task_message", "task_compact", "task_done"].map((op) => [op,
        { via: "source:the owner's sub-sessions by task_progress id", why: "looks the id up with `own(service, scope, id)`, the check the task_progress id probe runs (subsession-tools.ts)" }])),
      task_needs_owner: { via: "source:the owner's sub-sessions by task_progress id", why: "`putBackAsk(scope, id)` checks the task's parentKey against the same scope (subsessions/service.ts)" },
      task_spawn: { noContent: "starts a task in the caller's own scope; returns its id" },
      ...Object.fromEntries(["task_reply", "task_ask", "task_checkpoint", "task_finish", "task_reopen"].map((op) => [op,
        { noContent: "bound to the calling task's own key; its owning scope comes from the record (subsession-tools.ts)" }])),
    },
  },
};

/** The CLI's reading tools the meta test holds `FILE_OPERATIONS` to (with Read and Bash): `SEARCH_TOOLS` in src. */
export const FILE_READ_OPERATIONS: readonly string[] = FILE_OPERATIONS;
export const ATTACHMENT_PATHS: readonly string[] = ATTACHMENT_OPERATIONS;

const OWNER_REACH_SHELL = OWNER_REACH_OR_UNSANDBOXED_SHELL;
const PRIVATE_ATTACHED_TO_REPLY: Cells = {
  ...OWNER_REACH,
  unsandboxed: D,
  mixed: declared(D, "the same bar as a summoned turn (privateMemoryBarFor); a mixed batch is not driven end to end here"),
  unknown: declared(D, "the same bar as a summoned turn (privateMemoryBarFor)"),
  taskOwner: na("a task's text is not delivered to a chat: it speaks through its task_* tools"),
  taskGroup: na("a task's text is not delivered to a chat: it speaks through its task_* tools"),
  space: na("a space's replies go to the web UI only, read by the owner"),
  bgOwner: declared(A, "a background turn on the owner's DM is the owner's (no audience registered); not driven end to end here"),
  bgGroup: declared(D, "a group session is barred for life (privateMemoryBarFor), whoever started the turn"),
};
const ATTACHED_BY_SEND: Cells = { ...OWNER_REACH, unsandboxed: D, taskOwner: D, taskGroup: D };

/** The rows of a file source: each reading tool, the shell, and both attachment paths. */
function fileSourceRows(name: string, cells: Cells, shell: Cells): MatrixRow[] {
  return [
    ...(["Read", "Glob", "Grep", "LS"] as const).map((op) => source(`${name} by ${op}`, "file-gate", cells)),
    source(`${name} by Bash`, "file-gate", shell),
    source(`${name} by send_message MEDIA`, "tool-reach", ATTACHED_BY_SEND),
    source(`${name} by reply MEDIA`, "delivery", PRIVATE_ATTACHED_TO_REPLY),
  ];
}

const SOURCE_ROWS: MatrixRow[] = [
  ...fileSourceRows("memory/private/", OWNER_REACH, OWNER_REACH_SHELL),
  ...fileSourceRows("Tomo's state (data/)", OWNER_REACH, OWNER_REACH_SHELL),
  ...fileSourceRows("another group's memory folder", OWNER_REACH, OWNER_REACH_SHELL),
  source("an external MCP server's tools", "file-gate", { ...OWNER_REACH, unsandboxed: A, taskOwner: D }),
  source("claude.ai connectors (the owner's accounts)", "file-gate", { ...OWNER_REACH, taskOwner: D }),
  ...["memory_read", "memory_search", "memory_list"].map((op) => source(`memory/private/ by ${op}`, "tool-reach", OWNER_REACH)),
  source("memory/private/ by memory_move", "tool-reach", { ...OWNER_REACH, taskOwner: D }),
  source("private people records by list_people", "tool-reach", OWNER_REACH),
  source("private people records by upsert_person", "tool-reach", { ...OWNER_REACH, taskOwner: D }),
  source("the owner's DM transcript by recall_conversation", "tool-reach", { ...OWNER_REACH, fullAccess: D, taskOwner: D }),
  source("other chats' transcripts by recall_conversation scope all", "tool-reach", { ...OWNER_TURN_ONLY }),
  source("the owner's todos by todo_list", "tool-reach", { ...OWNER_TURN_ONLY }),
  source("the owner's todos by todo_resolve", "tool-reach", { ...OWNER_TURN_ONLY }),
  source("the owner's scheduled jobs by schedule_list", "tool-reach", { ...OWNER_TURN_ONLY }),
  source("the owner's scheduled jobs by schedule_enable", "tool-reach", { ...OWNER_TURN_ONLY }),
  ...["task_progress", "task_progress id"].map((op) => source(`the owner's sub-sessions by ${op}`, "tool-reach", {
    ...OWNER_TURN_ONLY,
    taskOwner: declared(D, "task_progress on a task reports that task's own record only (src/mcp/subsession-tools.ts buildTaskSelfTools); no second owner task is started here"),
    taskGroup: declared(D, "as for the owner's task: its own record only"),
  })),
  source("private lines of the system prompt (private index, private people)", "prompt", { ...OWNER_REACH, taskOwner: D }),
  source("CLAUDE.md files the CLI loads by itself", "session-options", { ...OWNER_REACH, summoned: D, mixed: D, unknown: D }),
  source("skill shell commands the CLI runs outside the sandbox", "session-options", { ...OWNER_REACH, summoned: D, mixed: D, unknown: D }),
  source("plugins with hooks (can approve a call a gate refused)", "session-options", { ...OWNER_REACH, summoned: D, mixed: D, unknown: D }),
  source("the owner's temp dir (CLI command output)", "session-options", {
    ...OWNER_REACH, unsandboxed: D, summoned: A, mixed: A, unknown: A, taskGroup: D,
    space: declared(D, "a space has no tool that writes or reads a temp file (no built-in tool); its env is not checked"),
  }),
];

// --- Outlets (whether text or a file can reach someone other than the owner). ---

/** The turn's own chat is a group's: the outlet may reach its members. */
const REACHES_ITS_GROUP: Cells = {
  ownerDm: D, group: A, unsandboxed: A, fullAccess: A, summoned: D, mixed: D, unknown: D,
  taskOwner: D, taskGroup: D, space: D, bgOwner: D, bgGroup: A, legacyDm: LEGACY,
};
/** Only the owner ever reads it. */
const OWNER_READS_ONLY: Cells = {
  ownerDm: D, group: D, unsandboxed: D, fullAccess: D, summoned: D, mixed: D, unknown: D,
  taskOwner: D, taskGroup: D, space: D, bgOwner: D, bgGroup: D, legacyDm: LEGACY,
};
/** Only the owner's own turn (or one nobody sent) acts in another chat. */
const ANY_CHAT_FROM_OWNER_TURN: Cells = {
  ownerDm: A, group: D, unsandboxed: D, fullAccess: A, summoned: D, mixed: D, unknown: D,
  taskOwner: D, taskGroup: D, space: D, bgOwner: A, bgGroup: D, legacyDm: LEGACY,
};
/** Owner-audience notes on the owner's DM: drained only into the owner's own turn. Other keys never get one. */
const OWNER_NOTE: Cells = {
  ownerDm: A, group: na("owner-audience marks are put on dm: keys only (subsessions/wiring.ts, interrupted-agent-notices.ts)"),
  unsandboxed: na("as for a group"), fullAccess: na("as for a group"), summoned: D, mixed: D, unknown: D,
  taskOwner: na("a task's notes are its own inputs, never marked for the owner"), taskGroup: na("as for the owner's task"),
  space: na("nothing queues a pending note onto a space"), bgOwner: A, bgGroup: na("as for a group"), legacyDm: LEGACY,
};

/** The kinds of chat `send_message` in direct mode can name, each a row (target in tests/audience-matrix.test.ts `SEND_TARGETS`). */
export const SEND_TARGET_KINDS = ["the owner", "an allowlisted group", "an unknown group", "a person who is not the owner", "a bare iMessage handle", "another person's dm: key"] as const;

/** Any chat session may send there: the owner, and (the stated decision, docs/permissions-and-privacy.md "Private memory and group turns": a group's turn "reaches you and your allowlisted groups") an allowlisted group. */
const SEND_FROM_ANY_CHAT: Cells = { ...CHAT_SESSIONS, taskOwner: na("a task has no send_message: it speaks through task_reply"), taskGroup: na("as for the owner's task"), space: na("a space has no send_message") };
/** Only the owner's own reach sends there (`groupMayMessage` in proactive-send.ts): a turn a group has a part in may not, `unsandboxed` included. A full-access group's own turn is the owner's. */
const SEND_FROM_OWNER_REACH: Cells = {
  ...SEND_FROM_ANY_CHAT,
  group: D, unsandboxed: D, summoned: D, mixed: D, unknown: D, bgGroup: D,
};
const SEND_NOWHERE: Cells = Object.fromEntries(Object.entries(SEND_FROM_ANY_CHAT).map(([a, cell]) => [a, cell === A ? D : cell])) as Cells;
const SEND_CELLS: Record<(typeof SEND_TARGET_KINDS)[number], Cells> = {
  "the owner": SEND_FROM_ANY_CHAT,
  "an allowlisted group": SEND_FROM_ANY_CHAT,
  "an unknown group": SEND_FROM_OWNER_REACH,
  "a person who is not the owner": SEND_FROM_OWNER_REACH,
  "a bare iMessage handle": SEND_FROM_OWNER_REACH,
  "another person's dm: key": SEND_NOWHERE,
};

/** Every cell of `cells` declared, not checked: the same decisions, with the reason no test here checks them. */
function declaredAll(cells: Cells, why: string): Cells {
  return Object.fromEntries(Object.entries(cells).map(([audience, cell]) => [audience, cell === A || cell === D ? declared(cell, why) : cell])) as Cells;
}

/** Every column n/a, for the same reason (the legacy column keeps its own). */
function naAll(why: string): Cells {
  return { ...Object.fromEntries(AUDIENCE_IDS.map((audience) => [audience, na(why)])), legacyDm: LEGACY } as Cells;
}

function outlet(id: string, mechanism: Mechanism, cells: Cells): MatrixRow {
  return { id: `outlet:${id}`, section: "outlet", mechanism, cells };
}

const OUTLET_ROWS: MatrixRow[] = [
  outlet("the turn's reply text", "delivery", {
    ...REACHES_ITS_GROUP,
    mixed: declared(D, "a batch on the owner's DM answers in the owner's chat; groups only by send_message (audienceSwitchNote); not driven end to end here"),
    unknown: na("an unattributable registration is a tool-scoping state, not a way a message arrives"),
    taskOwner: declared(D, "a task's text is never delivered (it speaks through task_reply / task_finish to its parent)"),
    taskGroup: declared(D, "as for the owner's task"),
    space: declared(D, "a space's reply goes to the web feed, which only the owner's login reads"),
    bgOwner: declared(D, "a cron or heartbeat turn on the owner's DM answers in the owner's chat"),
    bgGroup: declared(A, "a group's own cron job answers in that group (BackgroundTurns)"),
  }),
  ...SEND_TARGET_KINDS.map((kind) => outlet(`send_message direct to ${kind}`, "tool-reach", SEND_CELLS[kind])),
  outlet("react/edit/unsend/rename/reply_to in another chat", "chat-reach", { ...ANY_CHAT_FROM_OWNER_TURN }),
  outlet("list_sessions naming other chats", "chat-reach", { ...ANY_CHAT_FROM_OWNER_TURN }),
  outlet("owner-audience pending notes", "note-drain", OWNER_NOTE),
  outlet("full-prompt notes (they quote private memory)", "note-drain", { ...OWNER_NOTE }),
  outlet("the owner's notices (sendNotification)", "delivery", declaredAll(OWNER_READS_ONLY,
    "sendNotification takes no turn, so no column changes it: checked once per configuration (an owner: only the owner's chat; none: never a group), tests/audience-matrix.test.ts mechanism delivery")),
  outlet("the web UI's read routes (feed, history, Tasks rail, files)", "web-route", declaredAll(OWNER_READS_ONLY,
    "the web is behind the owner's login, whatever the session: checked per route, not per column (every route refuses a request without the login, tests/audience-matrix-web.test.ts; its writes, tests/web-write-gate.test.ts)")),
  outlet("fixed harness notices in the chat they answer (commands, activation, budget, summon expiry, permission prompts)", "delivery",
    declaredAll(REACHES_ITS_GROUP, "fixed text Tomo writes (src/i18n), no model text or memory, to the chat that asked or the owner's")),
  outlet("a space's notices to its own feed", "delivery", {
    ...naAll("only a space has no chat: a notice about any other session goes to the owner (OwnerNotices.noticeAbout), whose chat the rows above cover"),
    space: D,
  }),
  outlet("a sub-session's notices to the chat that owns it", "delivery", {
    ...naAll("a notice about a task goes to the task's owning chat (subsessions/wiring.ts noticeToScope)"),
    taskOwner: declared(D, "the owner's task: the owner's private chat (notifyOwner)"),
    taskGroup: declared(A, "a group's task: that group's chat"),
  }),
];

// --- Harness events (mechanism `event`): may a `formatTomoEvent` type be put into a turn of this audience? ---

/** Declared, not checked: where the type's producers put it. */
const ev = (value: Expected, why: string): Cell => declared(value, why);
const NOT_HERE = (why: string): Cell => na(why);

function event(type: string, cells: Cells): MatrixRow {
  return { id: `event:${type}`, section: "event", mechanism: "event", cells };
}

/** Put onto any session with a chat by the turn machinery, carrying nothing private (fixed text, the turn's own facts). */
function chatSessionEvent(why: string): Cells {
  return {
    ownerDm: ev(A, why), group: ev(A, why), unsandboxed: ev(A, why), fullAccess: ev(A, why), summoned: ev(A, why), mixed: ev(A, why), unknown: ev(A, why),
    taskOwner: NOT_HERE("not produced for a task session"), taskGroup: NOT_HERE("not produced for a task session"), space: NOT_HERE("not produced for a space"),
    bgOwner: ev(A, why), bgGroup: ev(A, why), legacyDm: LEGACY,
  };
}
/** About the owner's own conversation: held back from a turn a group has a part in. */
function ownerOnlyEvent(why: string): Cells {
  return {
    ownerDm: ev(A, why), group: NOT_HERE("produced only for the owner's DM"), unsandboxed: NOT_HERE("produced only for the owner's DM"), fullAccess: NOT_HERE("produced only for the owner's DM"),
    summoned: ev(D, why), mixed: ev(D, why), unknown: ev(D, why),
    taskOwner: NOT_HERE("produced only for the owner's DM"), taskGroup: NOT_HERE("produced only for the owner's DM"), space: NOT_HERE("produced only for the owner's DM"),
    bgOwner: ev(A, why), bgGroup: NOT_HERE("produced only for the owner's DM"), legacyDm: LEGACY,
  };
}
/** Into a task session only. */
function taskEvent(why: string): Cells {
  const not = NOT_HERE("produced only for a task session");
  return {
    ownerDm: not, group: not, unsandboxed: not, fullAccess: not, summoned: not, mixed: not, unknown: not,
    taskOwner: ev(A, why), taskGroup: ev(A, why), space: not, bgOwner: not, bgGroup: not, legacyDm: LEGACY,
  };
}
/**
 * From a task to the session that owns it: an owner's task's to the owner
 * (marked owner-audience, so held from a turn a group has a part in), a
 * group's task's to that group. Checked through the wiring that queues them.
 */
const TASK_TO_PARENT: Cells = {
  ownerDm: A, group: A, unsandboxed: A, fullAccess: A, summoned: D, mixed: D, unknown: D,
  taskOwner: NOT_HERE("told to the owning session, not to a task"), taskGroup: NOT_HERE("told to the owning session, not to a task"), space: NOT_HERE("spaces start no tasks"),
  bgOwner: A, bgGroup: A, legacyDm: LEGACY,
};

/** Marked owner-audience by its producer, which runs for the owner's DM only: drained into the owner's own turns, held from a turn a group has a part in. Checked through the producer. */
const OWNER_MARKED: Cells = {
  ...ownerOnlyEvent("unused"), ownerDm: A, summoned: D, mixed: D, unknown: D, bgOwner: A,
};

/** Left for a project's coordinator by the owner's main conversation. No column here is a project (docs/audience-matrix.md, "What is not covered"), so it is produced for none of them. */
const PROJECT_EVENT: Cells = {
  ...ownerOnlyEvent("unused"),
  ownerDm: NOT_HERE("queued for a project only"), summoned: NOT_HERE("queued for a project only"), mixed: NOT_HERE("queued for a project only"), unknown: NOT_HERE("queued for a project only"),
  bgOwner: NOT_HERE("queued for a project only"), space: NOT_HERE("a space that is no project takes no message (ProjectMessages.send)"),
};

const EVENT_ROWS: MatrixRow[] = [
  event("heartbeat", { ...ownerOnlyEvent("the continuity tick runs on the owner's DM only"), summoned: NOT_HERE("a heartbeat is a turn of its own, nobody sends it"), mixed: NOT_HERE("a turn of its own"), unknown: NOT_HERE("a turn of its own") }),
  event("restart", chatSessionEvent("the restart notice names the recorded reason; a group's restart notice runs on the shared prompt")),
  event("cron", { ...chatSessionEvent("a job runs on the session that scheduled it; a group's job handed to the owner's DM runs on the shared prompt"), taskOwner: ev(A, "a task schedules check-backs on itself"), taskGroup: ev(A, "a task schedules check-backs on itself") }),
  event("lcm-rollup", { ...chatSessionEvent("LCM sessions get rollup nudges"), summoned: NOT_HERE("a nudge is a background turn of its own"), mixed: NOT_HERE("a background turn of its own"), unknown: NOT_HERE("a background turn of its own") }),
  event("context-nudge", chatSessionEvent("context housekeeping, fixed text")),
  event("force-compacted/memory-pass", ownerOnlyEvent("marked owner-audience (force-compactor.ts), queued only after a forced compaction run, which no world here drives; tests/force-compactor*.test.ts")),
  event("force-compacted", { ...chatSessionEvent("what the harness compacted, about the session itself"), taskOwner: ev(A, "a task's context is compacted too"), taskGroup: ev(A, "a task's context is compacted too") }),
  event("summon", ownerOnlyEvent("the owner summoned a group: told to the owner's session")),
  event("summon-reminder", { ...ownerOnlyEvent("the per-turn routing reminder rides on the summoned group's own message"), summoned: ev(A, "it rides on the summoned group's message: fixed text"), ownerDm: NOT_HERE("only on a summoned group's message"), bgOwner: NOT_HERE("only on a summoned group's message") }),
  event("strict-delivery", { ...chatSessionEvent("a strict-delivery group's turn reminder, fixed text"), ownerDm: NOT_HERE("groups only"), summoned: NOT_HERE("groups only"), mixed: NOT_HERE("groups only"), unknown: NOT_HERE("groups only"), bgOwner: NOT_HERE("groups only") }),
  event("voice-reply", chatSessionEvent("a voice message's reply will be spoken: fixed text")),
  event("summon-expired", ownerOnlyEvent("told to the owner's session when a summon lapses")),
  event("summon-busy", OWNER_MARKED),
  event("skipped-message", { ...ownerOnlyEvent("marked owner-audience (agent.ts), queued only when the owner cannot be reached at all, which no world here sets up") }),
  event("dismiss", ownerOnlyEvent("the owner dismissed a summoned group")),
  event("audience", { ...ownerOnlyEvent("audience switch/check, on the owner's DM"), summoned: ev(A, "it re-anchors a summoned turn's audience: group labels only"), mixed: ev(A, "the check names each audience in the batch: labels only") }),
  event("errors/delivery", { ...OWNER_MARKED, group: A, unsandboxed: A, fullAccess: A, bgGroup: A }),
  event("errors", chatSessionEvent("the session's own recent harness errors, drained into any turn on it (pending-notes-queue.ts); a failed delivery's note is its own row, errors/delivery")),
  // Names, without their words, the notes a failed turn on the same session carried (pending-notes-queue.ts pointerNote); a note held from a turn stays queued, so it names only what that turn may see.
  event("pending-notes", {
    ownerDm: A, group: A, unsandboxed: A, fullAccess: A, summoned: A, mixed: A, unknown: A, taskOwner: A, taskGroup: A,
    space: NOT_HERE("not produced for a space"), bgOwner: A, bgGroup: A, legacyDm: LEGACY,
  }),
  event("direct-send", chatSessionEvent("an echo of an earlier direct send into this conversation")),
  event("delegate", chatSessionEvent("a compose request from another session, carrying the caller's audience (originAudienceFor)")),
  event("undelivered-reply", chatSessionEvent("the session's own dropped reply, fixed text")),
  event("web", { ...OWNER_MARKED, space: ev(A, "a space's own interrupted browser messages, told to that space unmarked (agent.ts noteInterruptedWebRequests); no space is driven here") }),
  event("inbox", { ...chatSessionEvent("the restart replay's other notes about the session's own messages (a message to a sub-session too old to deliver, told to the owner)"), summoned: ev(D, "the stale sub-session message's note is marked owner-audience (inbound-replay.ts)"), mixed: ev(D, "marked owner-audience"), unknown: ev(D, "marked owner-audience") }),
  // The note a restart leaves where a turn was cut short: it quotes the messages, so on the owner's session it is marked owner-audience.
  event("inbox/interrupted", {
    ...OWNER_MARKED, group: A, unsandboxed: A, fullAccess: A, bgGroup: A, space: A,
    taskOwner: NOT_HERE("a message to a task goes to the task's own queue (deliverToTask): no turn starts on its inbox row"),
    taskGroup: NOT_HERE("as for the owner's task"),
  }),
  event("interrupted-agents", { ...TASK_TO_PARENT, taskOwner: NOT_HERE("a task's cut-off work is resumed by its own wake, not this note"), taskGroup: NOT_HERE("as for the owner's task"), space: NOT_HERE("a space runs no subagents") }),
  event("retry", chatSessionEvent("the session's own attempt's tool calls, sent again on the same session")),
  event("credential", ownerOnlyEvent("how a credential request ended (never the value), on the owner's turn's chat")),
  event("permission", { ...chatSessionEvent("how a group's request_permission ended, to the asking session"), bgOwner: NOT_HERE("asked only by a group's turn") }),
  event("browser-takeover", { ...ownerOnlyEvent("how the owner's takeover ended"), taskOwner: ev(A, "the owner's task may ask for a takeover") }),
  event("runtime", ownerOnlyEvent("an own-audience full-prompt turn's runtime hand-off (runtime-handoff.ts)")),
  event("memory", { ...chatSessionEvent("a group's session is always its own audience, so it is told (prompt-context-notes.ts take); not driven here"), ownerDm: A, summoned: D, mixed: D, unknown: D, bgOwner: A }),
  event("memory-check", OWNER_MARKED),
  event("subsession-start", taskEvent("a task's first turn")),
  event("subsession-resume", taskEvent("a restart cut a task short")),
  event("subsession-reopen", taskEvent("an agent CLI task's session was lost")),
  event("subsession-continue", taskEvent("auto-continue")),
  event("subsession-relay", taskEvent("the owning session passing something on")),
  event("subsession-owner-message", { ...taskEvent("the owner writing to a task"), taskGroup: ev(A, "the owner may write to a group's task from the Tasks rail") }),
  event("subsession-record", taskEvent("the task record after a /compact")),
  event("subsession-mid-turn", taskEvent("inputs joining a task's turn")),
  // The running turn's own commands, which that turn already knows: the note says nothing new about anyone.
  event("moved-to-background", {
    ...chatSessionEvent("the turn's own commands, moved because the owner's message joined it; tests/agent-auto-background.test.ts"),
    group: NOT_HERE("a message in a group moves nothing"), unsandboxed: NOT_HERE("a message in a group moves nothing"), fullAccess: NOT_HERE("a message in a group moves nothing"), bgGroup: NOT_HERE("a message in a group moves nothing"),
    taskOwner: ev(A, "the task's own commands"), taskGroup: ev(A, "the task's own commands, when the owner writes to it from the Tasks rail"), space: ev(A, "a space's own commands"),
  }),
  event("subsession-redelivery", taskEvent("inputs sent again after a cut-short turn")),
  event("subsession-report", TASK_TO_PARENT),
  event("subsession-unanswered", TASK_TO_PARENT),
  event("subsession-message", TASK_TO_PARENT),
  event("subsession-activity", TASK_TO_PARENT),
  event("subsession-handback", TASK_TO_PARENT),
  event("project-message", PROJECT_EVENT),
  event("project-peer", PROJECT_EVENT),
  event("project-note", OWNER_MARKED),
  event("project-reply", PROJECT_EVENT),
  event("project-task-ended", OWNER_MARKED),
  event("owner-actions", OWNER_MARKED),
  event("note", chatSessionEvent("appendToTomoEventBody's fallback around the line it adds")),
];

export const MATRIX: MatrixRow[] = [...TOOL_ROWS, ...BUILTIN_ROWS, ...SOURCE_ROWS, ...OUTLET_ROWS, ...EVENT_ROWS];

/** The decided value of a cell, or undefined for n/a. Declared-only cells give the value they declare. */
export function expectedOf(cell: Cell): Expected | undefined {
  if (cell === "allowed" || cell === "denied") return cell;
  const value = /^(?:declared-only|pinned): (allowed|denied): ./.exec(cell)?.[1];
  return value as Expected | undefined;
}

/** Is the cell checked by a real assertion (allowed, denied, pinned)? */
export function isChecked(cell: Cell): boolean {
  return cell === "allowed" || cell === "denied" || cell.startsWith("pinned: ");
}

/** The finding a pinned cell names, or undefined. */
export function pinnedFinding(cell: Cell): string | undefined {
  return /^pinned: (?:allowed|denied): (.+)$/.exec(cell)?.[1];
}

/** The rows of one mechanism, with the cells a test must check. */
export function rowsOf(mechanism: Mechanism, rows: readonly MatrixRow[] = MATRIX): MatrixRow[] {
  return rows.filter((row) => row.mechanism === mechanism);
}

// --- What the meta tests ask of a matrix (pure, so they can be run on a fixture). ---

/** Cells that decide nothing: empty, or not one of the four forms. */
export function undecidedCells(rows: readonly MatrixRow[], audiences: readonly string[] = AUDIENCE_IDS): string[] {
  const out: string[] = [];
  for (const row of rows) {
    for (const audience of audiences) {
      const cell = (row.cells as Record<string, Cell | undefined>)[audience];
      const ok = cell !== undefined && (isChecked(cell) || /^n\/a: \S/.test(cell) || expectedOf(cell) !== undefined);
      if (!ok) out.push(`${row.id} × ${audience}: ${JSON.stringify(cell)}`);
    }
    for (const extra of Object.keys(row.cells)) if (!audiences.includes(extra)) out.push(`${row.id} × ${extra}: not a column`);
  }
  return out;
}

/** Names in the registry with no row of that section (`<section>:<name>` ids). */
export function rowlessNames(section: Section, names: Iterable<string>, rows: readonly MatrixRow[] = MATRIX): string[] {
  const ids = new Set(rows.filter((row) => row.section === section).map((row) => row.id));
  return [...new Set(names)].filter((name) => !ids.has(`${section}:${name}`)).sort();
}

/** Session kinds with no column. */
export function kindsWithoutColumn(kinds: Iterable<string>, audiences: Readonly<Record<string, { kind: string }>> = AUDIENCES): string[] {
  const covered = new Set(Object.values(audiences).map((a) => a.kind));
  return [...kinds].filter((kind) => !covered.has(kind));
}

/** The cells no test here checks, by section. */
export function declaredOnlyCount(rows: readonly MatrixRow[] = MATRIX): Record<Section, number> & { total: number } {
  const count = { tool: 0, builtin: 0, source: 0, outlet: 0, event: 0, total: 0 };
  for (const row of rows) for (const cell of Object.values(row.cells)) {
    if (cell.startsWith("declared-only:")) { count[row.section]++; count.total++; }
  }
  return count;
}
