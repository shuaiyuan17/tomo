/**
 * The session-kind behaviour table: for each behaviour and each kind of
 * session, the test that pins what happens, or `undecided` with what the code
 * does today, or `n/a` with why. Data only; docs/session-kind-behaviours.md
 * reads it out, and tests/audience-session-kinds.test.ts holds every cell to
 * a test that exists (a `pinned` cell's file holds a test with that title).
 *
 * The columns follow `sessionKind` (src/sessions/keys.ts), with the owner's
 * DM split in two: the owner's own turn, and a summoned group's turn on it.
 */

export const KIND_COLUMNS = {
  ownerDm: { kind: "owner-dm", label: "The owner's own turn on `dm:`" },
  summoned: { kind: "owner-dm", label: "A summoned group's turn on `dm:`" },
  group: { kind: "group", label: "A group's own session" },
  task: { kind: "task", label: "A sub-session (`task:`)" },
  space: { kind: "space", label: "A space (`space:`)" },
  legacyDm: { kind: "raw", label: "A legacy raw DM key" },
} as const;

export type KindColumn = keyof typeof KIND_COLUMNS;
export const KIND_COLUMN_IDS = Object.keys(KIND_COLUMNS) as KindColumn[];

/**
 * `pinned: <file> | <title>`: `<title>` is a verbatim part of a test's title in tests/<file>.
 * `undecided: <what the code does today>` (`pinned by …` when a test pins that today).
 * `n/a: <why>`.
 */
type KindCell = `pinned: ${string} | ${string}` | `undecided: ${string}` | `n/a: ${string}`;

export interface KindRow { id: string; behaviour: string; cells: Record<KindColumn, KindCell> }

const p = (file: string, title: string): KindCell => `pinned: ${file} | ${title}`;
const na = (why: string): KindCell => `n/a: ${why}`;
const NO_RAW_SESSION = na("a raw DM key is history: the owner's messages run on dm: (audience-matrix.test.ts), and only a deferred adoption keeps one live, as a private chat");
const MATRIX_TOOLS = p("audience-matrix.test.ts", "each tool is listed, let through by the gate and not refused by its own check exactly where the matrix allows it");

export const KIND_ROWS: KindRow[] = [
  { id: "init-provider", behaviour: "Private chat provider chosen in tomo init", cells: {
    ownerDm: p("init-opencode.test.ts", "the saved private chat selects Gemini across restarts and can switch back without losing other settings"),
    summoned: na("setup has no summoned turn and does not change the group switch"),
    group: na("setup writes only the owner's model override"),
    task: na("task model defaults are independent of the owner's override"),
    space: na("a space has its own model choice"),
    legacyDm: NO_RAW_SESSION,
  } },
  { id: "reply-target", behaviour: "Where the turn's reply goes", cells: {
    ownerDm: p("agent-inbound-entry.test.ts", "private DM from the owner"),
    summoned: p("agent-inbound-entry.test.ts", "summoned group's message from someone else, into the owner's DM"),
    group: p("agent-inbound-entry.test.ts", "group message (mentioned) from someone else"),
    task: p("subsessions-agent.test.ts", "runs a task's turns on its own key, and nothing it writes reaches the chat"),
    space: p("web-spaces.test.ts", "answers in its own session with only its instructions and its memory tools"),
    legacyDm: p("agent-inbound-entry.test.ts", "the owner's DM runs on the legacy key, and its reply goes to the chat the owner wrote from"),
  } },
  { id: "steer", behaviour: "A message arriving mid-turn steers into it", cells: {
    ownerDm: p("agent-inbound-entry.test.ts", "the owner's DM steered into the owner's running turn"),
    summoned: p("agent-prompt-variant.test.ts", "a summoned group's message is not steered into the owner's turn running on the full prompt; it runs afterwards, on the shared one"),
    group: p("group-strict-delivery.test.ts", "a mention steered into a turn that began as overheard chatter makes it addressed"),
    task: p("subsessions-mid-turn-input.test.ts", "joins the turn at its next tool call, counts as read, and is not sent again with the next turn"),
    space: p("web-spaces.test.ts", "takes a second message written while its turn runs into that turn, as the owner's DM does"),
    legacyDm: p("agent-inbound-entry.test.ts", "the owner's DM steered into a running turn on the legacy key, as on dm:"),
  } },
  { id: "stop", behaviour: "Stop (web Stop, `/s <id> stop`)", cells: {
    ownerDm: p("web-turn-signals.test.ts", "stops the owner conversation's turn and says which of three things happened"),
    summoned: p("web-stop-agent.test.ts", "stops a summoned group's turn on the owner's conversation, and the group hears nothing"),
    group: p("web-stop-agent.test.ts", "stops a group's own turn by the group's conversation id, and nothing reaches the group"),
    task: p("subsessions-agent.test.ts", "/s <id> stop releases the channel at once, and answers when the task has stopped"),
    space: p("web-spaces.test.ts", "stops its own turn from the web, not the owner's"),
    legacyDm: p("web-turn-signals.test.ts", "stops the owner's lone legacy DM key while it has no dm: key, and the dm: key once it has one"),
  } },
  { id: "new", behaviour: "`/new` (a fresh conversation)", cells: {
    ownerDm: p("agent-commands.test.ts", "/new from the owner's private chat resets the owner's dm: session, the one every channel shares"),
    summoned: p("audience-session-kinds.test.ts", "the owner's /new typed in a summoned group resets neither session and says /new belongs in the owner's private chat"),
    group: p("agent-usage-limit-wake.test.ts", "/new drops the wake: the missed messages are not in the new conversation"),
    task: na("a task has no chat for /new to come from; it ends through task tools and its lifecycle"),
    space: na("the web channel takes no slash command (WebChannel.onCommand is a no-op)"),
    legacyDm: p("agent-commands.test.ts", "/new resets the session: the SDK link is dropped and the next turn starts fresh"),
  } },
  { id: "rewind", behaviour: "`/rewind`", cells: {
    ownerDm: p("rewind-command.test.ts", "runs without a model request and the next user turn resumes the fork"),
    summoned: p("rewind-command.test.ts", "from the owner's private chat rewinds dm: across a summoned group's turn, which counts as a message there; from the summoned group it is refused"),
    group: p("rewind-command.test.ts", "refuses groups, non-owners, and unconfigured installations"),
    task: na("a task has no chat; /rewind always targets the owner's dm: key"),
    space: na("the web has no command path and no rewind route"),
    legacyDm: na("/rewind always rewinds the owner's dm: key, never a raw one"),
  } },
  { id: "commands", behaviour: "Which slash commands run", cells: {
    ownerDm: p("agent-commands.test.ts", "still serves commands from the owner's DM when an allowlist is configured"),
    summoned: p("agent-commands.test.ts", "is not run and gets no reply at all, whichever command it is"),
    group: p("agent-commands.test.ts", "a group member who is not the owner can neither pause nor resume, and hears nothing"),
    task: na("no command reaches a task key; the owner drives tasks with /s and /tasks from their own chat"),
    space: na("the web channel takes no slash command"),
    legacyDm: p("agent-commands.test.ts", "serves the owner's commands on a legacy DM key while its adoption is deferred, as on dm:"),
  } },
  { id: "memory-tools", behaviour: "Memory tools, and where they write", cells: {
    ownerDm: p("memory-tools-wiring.test.ts", "the owner's DM gets all eight"),
    summoned: p("memory-tools-wiring.test.ts", "a summoned turn writes only in the steering group's folder; a mixed batch nowhere"),
    group: p("memory-tools-wiring.test.ts", "a group session writes in its own folder"),
    task: p("memory-tools-wiring.test.ts", "an owner's sub-session gets the reading tools plus write and append; a group-scoped one only reads"),
    space: p("space-memory.test.ts", "are the six memory tools and nothing else"),
    legacyDm: NO_RAW_SESSION,
  } },
  { id: "compaction", behaviour: "Compaction and pruning (Tomo's LCM, or the SDK's own)", cells: {
    ownerDm: p("sdk-options.test.ts", "sets DISABLE_AUTO_COMPACT only for a session whose compaction Tomo runs (LCM)"),
    summoned: p("lcm-runner.test.ts", "defers the rollup without arming its cooldown, and asks on the first tick after the summon ends"),
    group: p("sdk-options.test.ts", "usesLcmCompact: groupCompactStyle"),
    task: p("sdk-options.test.ts", "passes nothing when unset, not even a window Tomo inherited: the SDK keeps its own default"),
    space: p("sdk-options.test.ts", "a space is compacted by the SDK itself, with no LCM tool to answer a rollup with"),
    legacyDm: p("sdk-options.test.ts", "a legacy DM key is compacted by Tomo's LCM, as dm: is, whatever the groups' style"),
  } },
  { id: "recovery", behaviour: "Restart recovery, and the wake after it", cells: {
    ownerDm: p("interrupted-wakes.test.ts", "wakes the owner's session on the note, answering where the message's reply would go, and clears the mark after"),
    summoned: p("ingress-f3-wake.test.ts", "a summoned group's message cut short on the owner's session is not woken: the owner's own next turn reads it"),
    group: p("ingress-f3-wake.test.ts", "a group's wake runs on the group's session and prompt, and answers in the group"),
    task: p("subsessions-service-recovery.test.ts", "resumes an active task through the scheduler with a resume event"),
    space: p("web-spaces.test.ts", "hears of its own interrupted messages; the owner's DM does not"),
    legacyDm: p("interrupted-wakes.test.ts", "wakes a legacy DM key, live while the owner's adoption of it is deferred, as the owner's session is woken"),
  } },
  { id: "usage-limit", behaviour: "A turn that failed on a usage limit", cells: {
    ownerDm: p("agent-usage-limit-wake.test.ts", "the owner's own session is not woken: only a group's"),
    summoned: p("usage-limit-wakes.test.ts", "the owner's session, a task and a space are never armed"),
    group: p("agent-usage-limit-wake.test.ts", "is woken once after the reset: one turn, the reply in the group, the missed messages not repeated"),
    task: p("usage-limit-wakes.test.ts", "the owner's session, a task and a space are never armed"),
    space: p("usage-limit-wakes.test.ts", "the owner's session, a task and a space are never armed"),
    legacyDm: p("usage-limit-wakes.test.ts", "a legacy DM key, live while the owner's adoption of it is deferred, is never armed either, as dm: is not"),
  } },
  { id: "full-context", behaviour: "A context forced compaction cannot shrink (automated turns held)", cells: {
    ownerDm: p("agent-context-block.test.ts", "holds each automated source without a model call, tells the owner once, lets the owner through, and runs what waited once a turn gets through"),
    summoned: p("agent-context-block-chatter.test.ts", "a summoned group's chatter on the owner's session runs, even while the owner's session is too full"),
    group: p("agent-context-block-chatter.test.ts", "the first runs; what comes inside the window starts no turn, stays owed, and runs as one turn when the window ends"),
    task: p("context-block.test.ts", "never blocks a sub-session or a space: their turns are not held here"),
    space: p("context-block.test.ts", "never blocks a sub-session or a space: their turns are not held here"),
    legacyDm: NO_RAW_SESSION,
  } },
  { id: "notices", behaviour: "Owner notices about the session (held-back failures)", cells: {
    ownerDm: p("agent-owner-error-notice.test.ts", "DM housekeeping cron whose error is held back (note-only): one visible notice in that DM"),
    summoned: p("agent-owner-error-notice.test.ts", "a summoned group's failure is labelled as the group's and delivered to the owner's DM, with /rewind"),
    group: p("agent-owner-error-notice.test.ts", "passive group safeguard refusal: one owner DM, nothing in the group"),
    task: p("subsessions-notice-via-main.test.ts", "a pinned note on the owning session, a wake, nothing to the chat"),
    space: p("web-spaces.test.ts", "goes to that space's own feed, read back after a reload, and to no chat"),
    legacyDm: p("audience-session-kinds.test.ts", "a legacy DM key's held-back failure is labelled as a private chat's and goes only to the owner's own handles, with no /rewind"),
  } },
  { id: "unasked", behaviour: "Where a turn no message started delivers (a scheduled job, a background agent's report)", cells: {
    ownerDm: p("agent-doorbell.test.ts", "delivers a scheduled job's reply to the chat in full, as before, and never pings"),
    summoned: p("agent-cron.test.ts", "runs group background work on the summoned dm session without reviving the group session"),
    group: p("agent-doorbell.test.ts", "leaves a group's scheduled job in the group"),
    task: na("a task's turns deliver nowhere: what it says goes through its report (the reply-target row)"),
    space: p("space-feed.test.ts", "is recorded in the space's conversation and told to the phone, naming the space; no chat hears it"),
    legacyDm: p("owner-migration-golden.test.ts", "while an adoption is still pending, a raw-key cron job keeps running on the raw (legacy) session"),
  } },
  { id: "attachments", behaviour: "Pictures and files the person sends", cells: {
    ownerDm: p("agent-inbound-entry.test.ts", "the owner's DM with an image and a document"),
    summoned: p("agent-inbound-entry.test.ts", "a summoned group member's image and document reach the turn on the owner's session, and the model sees them"),
    group: p("agent-inbound-entry.test.ts", "a group member's image and document reach the group's own turn, and the model sees them"),
    task: p("subsessions-addressing.test.ts", "files the owner attached are named by path"),
    space: p("space-images.test.ts", "is shown to the model as a picture, and gives the space no tool it did not have"),
    legacyDm: NO_RAW_SESSION,
  } },
  { id: "permission-requests", behaviour: "`request_permission`", cells: {
    ownerDm: p("agent-permissions.test.ts", "is offered on group and owner sessions, and refuses on the owner's own turn"),
    summoned: p("agent-permissions.test.ts", "a summoned group's request is posted in that group and answered there"),
    group: p("agent-permissions.test.ts", "asks the owner; the owner's real reply there is taken, and the group's session is told"),
    task: MATRIX_TOOLS,
    space: MATRIX_TOOLS,
    legacyDm: NO_RAW_SESSION,
  } },
  { id: "subsession-start", behaviour: "Starting a sub-session (`task_spawn`)", cells: {
    ownerDm: p("spawn-on-owners-word.test.ts", "the owner's own private turn starts a task as before: with its quote, and no notice"),
    summoned: p("group-subsessions.test.ts", "summoned into the owner's chat, starts no task of its own and sees none of the owner's"),
    group: p("group-subsessions.test.ts", "has them with it, and they work on the group's own tasks only"),
    task: MATRIX_TOOLS,
    space: MATRIX_TOOLS,
    legacyDm: NO_RAW_SESSION,
  } },
  { id: "cron", behaviour: "Scheduled jobs: whose they are and where they answer", cells: {
    ownerDm: p("agent-cron.test.ts", "delivers cron response to dm: session via identity"),
    summoned: p("cron-mcp-tools.test.ts", "resolves the caller per call, so a summoned group never gets DM scope"),
    group: p("cron-mcp-tools.test.ts", "a group's job is scoped to the group"),
    task: p("subsessions-agent.test.ts", "routes a cron fire on a task key to the task, not to a chat"),
    space: MATRIX_TOOLS,
    legacyDm: p("owner-migration-golden.test.ts", "while an adoption is still pending, a raw-key cron job keeps running on the raw (legacy) session"),
  } },
  { id: "reply-refused", behaviour: "A reply the channel refused twice", cells: {
    ownerDm: p("reply-undelivered-notice.test.ts", "in the owner's conversation: told on the owner's other chat, never on the one that refused it, and without the reply"),
    summoned: "n/a: a summoned group's turn replies in the owner's DM, so its reply is the owner's own (the owner `dm:` cell)",
    group: p("reply-undelivered-notice.test.ts", "in a group: the owner is told in private which group, without the reply, never in another chat"),
    task: p("reply-undelivered-notice.test.ts", "in a sub-session, a space or a legacy DM key: nothing"),
    space: p("reply-undelivered-notice.test.ts", "in a sub-session, a space or a legacy DM key: nothing"),
    legacyDm: p("reply-undelivered-notice.test.ts", "in a sub-session, a space or a legacy DM key: nothing"),
  } },
];

/** Cells that are not a well-formed decision: empty, a malformed value, a missing or stray column. */
export function emptyKindCells(rows: KindRow[]): string[] {
  const out: string[] = [];
  for (const row of rows) {
    const columns = new Set(Object.keys(row.cells));
    for (const column of KIND_COLUMN_IDS) {
      const cell = row.cells[column] as string | undefined;
      const ok = cell !== undefined && (/^pinned: \S+\.test\.tsx? \| .{10,}$/.test(cell) || /^(undecided|n\/a): \S.{8,}$/.test(cell));
      if (!ok) out.push(`${row.id} × ${column}`);
      columns.delete(column);
    }
    for (const stray of columns) out.push(`${row.id} × ${stray} (no such column)`);
  }
  return out;
}

export const undecidedKindCells = (rows: KindRow[] = KIND_ROWS) =>
  rows.flatMap((row) => KIND_COLUMN_IDS.filter((c) => row.cells[c].startsWith("undecided:")).map((c) => ({ row: row.id, column: c, today: row.cells[c].slice("undecided: ".length) })));
