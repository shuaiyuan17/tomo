# src/agent

Rules that cross files; module headers hold the detail. Sub-sessions: `subsessions/AGENTS.md`. Compaction, nudges, the spawn gate: `src/lcm/AGENTS.md`.

- Agent owns startup and shutdown. `maintenance.ts` owns the background timers and hands shutdown the pending OAuth refresh to drain before sessions close.
- `session-usage.ts` wires the ledger to the registry: only committed rows advance cost, token totals and resume baselines.
- Per-turn facts live on the request or its `ReplyContext`, never in a flag on the session.

## Live sessions

- **Several subscriptions** (`experimental.subscriptionProfiles`, off; `auth.profiles`, 2–8): a new conversation takes the account with most room and stays there. Moving off a full one is `experimental.subscriptionFailover` (off: terms-of-service risk); a busy session never moves. A missing usage reading (`get_usage` control request) never blocks or moves a turn and never means spare capacity. Profiles share the SDK session ID and only the workspace transcript. A mid-turn limit gets one retry, only on a confirmed account-wide five-hour or weekly rejection where the SDK says no work ran and nothing shipped.
- **A live session is a CLI child plus its stdio MCP servers.** `reapIdleSessions` (`liveSessionIdleTimeoutMs`, 60 min, 0 off) closes one only with no turn in any phase, live task (ambient watchers included), task report due, pending compact, MCP reconnect, or SDK id the registry has not stored.
- **A reaped or prompt-retired session stays in the map, marked closing, until its child exits** (`whenClosed`, bounded by `IDLE_REAP_CLOSE_WAIT_MS`, kept above the SDK's close-to-SIGKILL time): the child may still append. Meanwhile the next message waits then resumes from disk (re-checking any rewind hold after each wake), `/rewind` waits before its snapshot, a compact reservation is refused, the prompt sweep skips it.
- **Two stops.** `LiveSession.stop()` (the owner's Stop) is the SDK's soft interrupt: a clean result; session and background tasks stay (`perTaskStopAffordance`). `LiveSession.interrupt(err)` fails the turn and closes the session; a soft stop the CLI does not take within 5 s becomes one, so a Stop always returns. One task: `stopTask`; to the background: `backgroundTask` (owner conversation only).
- **A stopped turn is not finished**: `ReplyContext.stopped` and `TurnSpec.onStopped`; cron settles it as interrupted, never `ok`.
- **Steering** (`steering`, default on): a mid-turn message merges into the turn or becomes its follow-up (`turn-runner.ts`, `live-session.ts`).
- **`/rewind` is off the session queue** (it rescues a stuck turn) and makes no model call: interrupt, hold the key, fork before the Nth recorded human message, swap with `replaceSdkSessionId` (expected-id check). Never rewrite the source JSONL or rewind files; refuse a corrupt or changing snapshot; nothing yields between the last file-identity check and the swap; delete an unpublished fork, and never let a failed cleanup mask the first error. Tool results, harness turns, summaries and entries without human provenance are not messages.
- **The inactivity timeout** (`liveSessionTimeoutMs`) is re-armed by every SDK frame except `tool_progress` for a call older than the window, so a hung tool ends the turn after about two windows; `MCP_TOOL_TIMEOUT` (10 min unless set) fails a hung MCP call first.
- **A cut-off reply** (`aborted`, interrupt, broken stream) is held: a later frame or clean end ships it with `withCutOffMark`; a failed end puts it on the error (`SdkResultError.partialReply`), sent as one message with the error under it. **`supersedes`** drops the named blocks from `parts` and retracts what shipped (`onBlockRetract`, web only). Main-thread frames only.
- Only numeric API errors and the known safeguard prefix are error text. A safeguard error is delivered once with recovery guidance and never queued back into context.

## The runtime seam

- **`src/runtime/session.ts` imports no SDK**: `RuntimeSession`, its optional `tasks` and `tooling` capabilities, `AgentRuntime`, `MessageOrigin`. `LiveSessionManager` holds only `RuntimeSession`s and writes a fallback at each capability call site (`session.tasks?.…`), so a session without one still behaves.
- `ClaudeRuntime` (`claude-runtime.ts`) repairs the JSONL before resume, builds `sdkOptions`, opens the `LiveSession`. The manager decides build, publish or discard, and owns the `session` variable late-bound callbacks read.
- `eslint.config.js` allows `@anthropic-ai/claude-agent-sdk` under `src/` only in Claude-specific modules (the manager: types only).
- **`chooseRuntime` (`runtime/select.ts`) alone picks a runtime, failing closed**: Claude unless `runtimes.opencode.enabled`, a listed `provider/model`, and the key is the owner's `dm:`, an owner's task (or a `groupFullAccess` group's: `ownerEquivalent`) outside a group scope, or a group with `runtimes.opencode.groups` on.
- `runtime/model-ref.ts` alone judges a `provider/model` id; every validator asks `isListedProviderModel` and refuses one by default. `session-runtime.ts` wires picker, task admission and sessions to the policy. The manager selects before preparing Claude and never hands Claude a refused provider id. With OpenCode off, a key still recovers its parked Claude link.

### OpenCode

`"opencode"` (`runtime/ids.ts`) is off by default: the owner's `dm:` session and tasks, groups only behind their own switch.

- Built like Claude (`createOpencodeSession`, `opencode-wiring.ts`): `prepare` in the await zone, the same re-checks, synchronous `open`, `publishOrDiscard`.
- **Loaded at daemon start with the switch on, or never** (`OpencodeHostService.warm`, the one dynamic import): loading changes process-wide variables, so never once channels take messages. Switch off: nothing of it is touched. Not installed, not loaded at start, or a host that fails is an error on the owner's turn saying so (and to restart); never a fall back to Claude.
- **Its loader's environment never reaches a child** (`src/child-env.ts`: `OPENCODE_TEST_HOME`, the four `XDG_*_HOME`, `TMPDIR`). A new `spawn`/`execFile` outside `src/cli/` passes `env: inheritedEnv()`, a built environment spreads `childEnv()`, a session's goes through `withoutDaemonOnlyEnv`. `tests/child-env.test.ts` counts the call sites.
- "Session is closed" is retried once on a new session whose `prepare` waits for the plugin. `SdkResultError` is never retried; the session is replaced next turn.
- **Links**: a missing conversation never clears an OpenCode link (`clearSdkSessionId` would retire the parked Claude one); the next build replaces the id in place. A gone Claude conversation with OpenCode parked is one write (`retireKeepingParked`). A switch is `switchRuntimeLink` (new id as `startId`) then `setSdkSessionId(..., "opencode")`; the parked Claude link comes back (`backToClaudeLink`) when the key next builds a Claude session. `getSdkSessionId` never returns an OpenCode id; use `sessions.sessionIdOn(key, "opencode")`.
- **Groups only with `runtimes.opencode.groups`** (default false). Off: no group key on OpenCode; a non-owner turn is refused before hand-over (`refuseForeignTurn`, shaped like `SharedPromptUnavailableError`); `/summon` is refused while the owner is on OpenCode, and an OpenCode model while a summon is active (`model-switch.ts`, `summon_active`). Pinned by `tests/provider-model-sites.test.ts`, `tests/runtime-select.test.ts`, the "off" cases of `tests/opencode-{manager,owner-session}.test.ts`. On: a group on a listed model runs there (owner's `/model`; `providerModels.accept`); a `dm:` session serves a summoned turn (`buildOpencodeRequest`, BARRED TURNS) with the shared prompt and no instruction files, per model call, gates on every tool call; a group's session likewise with its own gates. A session without the shared prompt (a task's) refuses such a turn and gives a barred turn no tool. A group's task stays on Claude either way (a `groupFullAccess` group's is the owner's equal). `tests/opencode-groups-contract.test.ts` is the adversarial suite on the real package (macOS and Ubuntu CI).
- **A switch hands over what the other side said** (`runtime-handoff.ts`; `switchLink`, `handoffPrompt` in `session-links.ts`). The side set aside is parked with the last seq it saw; the same registry write records what the target is owed: records after its own parked seq (first time: the last 8 turns since `/new`'s `startSeq`) up to the switch. Seqs come from the switching turn's records (`transcriptSeqs`): the set-aside side has seen all before them, the target is owed up to them (or the last reply after them), and they go to `skip` once that turn's prompt reached the session, never before; later queued inputs are excluded. Nothing owed but the turn's input: settled at hand-over. No legacy sidecars. Prepended only with the switch on, on the session's own audience turn with the full prompt, never on a steer, never repeating the turn's records. Told only when the turn reached its result (not stopped, failed, shut down) and the whole range read; a restart keeps it owed; dropped after 7 days. Speaker lines are the harness's, record text indented, group-tagged records labelled "Group".
- **No Claude-only step**: no Claude overflow handling or compact nudge, skills reload, steering or background tasks. Context is Tomo's own record (`runtime/opencode/context.ts`, `data/opencode/context/`): turn-end check via the optional `afterTurn` dep (`opencode-context-nudger.ts`), overflow recovered in-turn (`runtime/opencode/session.ts`), OpenCode compaction off, no SDK transcript or `tomo.db` touched. An owner's task there gets the view and overflow recovery, no nudges (no lcm tools), and a failed summary stays raw rather than a `recall_conversation` placeholder (no recall).
- **Its gates are the Claude session's** (`sessionToolGates(sessionHookArgs(...))`). Guards matching Claude tool names only (background launch, spawn, resume) never fire there, so background work and subagents are not offered.

### Tool gates

- `src/runtime/tool-gate.ts`: a `ToolGate` judges a `ToolCall` → `GateDecision` (allow, allow rewritten, refuse with reason). `claude-tool-call.ts` adapts PreToolUse (`asPreToolUseHook`). It **never coerces** (a field is normalized only if the raw value already has the type) and keeps **`name` and `input` verbatim** (a rewrite returns the complete input, fallbacks search the raw input, some rules name one tool).
- **`installedHooks` (`sdk-options.ts`) is the one gate list**; add a guard only there, only through `asPreToolUseHook`. `gateBehind` + `sessionToolGates` (`tool-gates.ts`) give a second runtime the same closures in order. Not in it, so a second runtime must supply them: `allowedTools`/`disallowedTools`, permission mode, `skills-guard`'s `canUseTool`. `composeGates` applies the CLI's merge rules.
- `src/runtime/opencode/tool-call.ts` (no OpenCode import) turns one call into `ToolCall`s, refuses an unnamed tool, and refuses input OpenCode would repair after judging.
- Shared with Claude, no SDK shape: `buildSessionPrompt` (`session-prompt.ts`), `sessionShellEnv` (`session-env.ts`; `buildSdkEnv` uses its pieces), `prepareReplyBlock`. `tests/session-options-pin.test.ts` and `tests/reply-block-pin.test.ts` hold the Claude output: a change there changes Claude.

## Durable inbox (`durable-inbox.ts`)

- Committed AFTER admission (allowlist, `/pause`, a pasted OAuth callback, the group secret never reach disk) and BEFORE custody returns. A refused message returns custody too, so the iMessage cursor moves (logged once per chat per hour).
- At start `received` rows re-dispatch through the live path; `started` ones are only noted (the turn may have acted). Past `inboxReplayMaxAgeMinutes` or channel gone: recorded as not processed. A row replayed twice that is still `received` (its turn took Tomo down, most likely) is recorded as not processed and the owner told; replays are counted before the dispatch. Shutdown and crash handler leave rows for the next start.
- A row is `started` only once the runtime has the prompt; a throw before that leaves it for replay. Its transcript entry is marked on the row (`markRecorded`), so a replay never writes it twice.
- Web requests never replay from here (live HTTP outlet; the web channel journals before its 202). Attachments are kept as `savedPath`, never bytes. Tests use `inbox: false` unless they opt in.

## Outbound text

- `scaffold-filter.ts` cuts training-scaffold leaks. `inbound-markers.ts` **marks, not cuts**, a harness marker the model wrote, on the delivered copy only.
- Every model-text outlet runs both: `prepareReplyBlock` (`block-render.ts`, from `LiveSession.shipBlock`; a second runtime calls it too) and `send_message` direct. Both drop NO_REPLY-only text (`isSilentReply`): nothing sent, recorded or rung.
- Build markers only with `formatInboundStamp` / `formatGroupTag`; a group sender's label goes through `formatGroupSender` (a display name or title that reads as a marker is quoted).
- What people wrote reaches the model through `neutralizeTomoEventTags` (the inbound turn's body, the inbox's interrupted note, the runtime hand-off); the transcript keeps it as typed.
- **Unprompted messages to the owner go through the doorbell** (`doorbell.ts`, `proactiveDelivery`): `Agent.routeProactive`, or `isProactiveToOwner` for `send_message`. Never a reply to the owner or a group's own turn. A routed turn takes no steering (`routedTurns`).
- **Nothing posts to a summoned group by itself**: its reply target is the owner's private DM; the group hears only an explicit `send_message` direct.

## Group turns and private memory

- **`privateMemoryBarFor` (`private-memory-guard.ts`) alone decides the bar**, for group sessions and summoned turns on `dm:`. Private people records stay out of group prompts, tools and reads.
- **Ask `resolveGroupPolicy(key, config)`** (`GroupPolicy`, `permissions/group-policy.ts`, from `groupPolicies` and the older `groupSandbox`, `groupShellAllowlist`, `groupFullAccess`), never the settings, and never keep it: all but `groupFullAccess` change at runtime. `own` is a turn the group's alone, `barred` any turn behind the bar; guards get only `barred` (`Agent.barredGroupAccess`, which adds Allow-once grants). `tests/group-policy-pin.test.ts` pins every setting and combination.
- **`groupPolicies` refuses a setting that would not hold** (`permissions/policy-config.ts`, pure for the web UI; `parseGroupPolicies` is the only way in). A new setting brings its conflicts and a test that RUNS it (`tests/group-policies-sandbox.test.ts`). A shared turn and a group's task get `limitsOnly` (no group's directories, every group's denies), except a task of a group with `subsessions` on, which gets the group's `barred` access (`taskAccess`, `tests/group-subsessions.test.ts`).
- **A group gets only the MCP servers its policy lists** (none by default). The private-memory gate asks `mcp-access.ts` on every call, resources included, and refuses a server nobody named; leaving servers out of the session (`sdkOptions`, `syncGroupMcp`) only hides them. Several groups: the intersection. Servers run unsandboxed, so `privateMemory: "blocked"` says nothing about them. A `/mcp__` message runs a prompt with no tool call, so a chat message always carries its stamp first.
- **A subagent is judged by the turn that started it** (`subagent-audiences.ts`): `isOwnAudienceTurn`, `scopedCallerKey`, `fullAccess`, `groupAccess` take `agentId`, and a new guard must pass it. Tomo's own tools judge by live turns, so the gate (and `createTomoInternalMcpServer` before the handler) refuses a group's agent once its turn ended. Tools that start subagents go in `startsAgents`.
- **File tools and Bash share one policy** (`group-fs-policy.ts`). Bash runs under `sandbox-exec` from `(deny default)`: contents only under policy dirs (`stat` open), then permanent denies that beat every allow: `memory/private/`, Tomo's state, every group's memory but the turn's own. That is one deny over `memory/groups/` with `require-not` for the own folder: never a list (misses later folders), never an allow (lands after the denies). Command-text filters cannot scope a shell.
- **`unsandboxed`** (`groupSandbox.groups[key]`, else old `groupShellAllowlist`) is full trust: its shell reads private memory and `data/`.
- **`groupFullAccess`** (`GroupAccess.ownerEquivalent`): the group's turn is the owner's. `privateMemoryBarFor` returns null for `fullAccess`; `CallerScope.isOwnAudience` (`mcp/caller-scope.ts`; not `Agent.isOwnAudienceTurn`, which drives owner-only notes and steering) is true when it is summoned; its own session gets the owner's tools and prompt. `Agent.fullAccessGroup` decides per turn and fails closed when another conversation steers. Never change an unlisted group.
- **A group's session has its own temp dir** (`group-temp.ts`), not `/tmp` or the user's, since the CLI keeps command output there: `CLAUDE_CODE_TMPDIR`, and `TMPDIR`, `TMPPREFIX`, `DIRHELPER_USER_DIR_SUFFIX` for the shell. Assume no group can read a temp file. Summoned turns share the owner's: `/summon` is trust.
- **The profile forbids new symlinks** (`file-write-create` of `vnode-type SYMLINK`, renames too): file tools resolve when judging and open later, so a link swapped in between would win. Keep it unless they judge at open.
- **What the CLI loads itself, no gate sees.** `CLAUDE.md` loading (and `@path` imports) is off when a group steers (`GROUP_SDK_ENV`). A group may not write the root files the CLI or prompt loads (`CLI_LOADED_FILES`, `PROMPT_FILES`; add new ones there), any `.claude` folder, or links on the way to a denied place.
- Pass the profile inline (`-p`), never as a file the shell could overwrite.
- Resolve denied paths with `realpathSync.native` (Node's folds `..` before links, unlike `open(2)`); unresolvable fails closed.
- **Registering the guard last is not enough**: the CLI keeps the last `updatedInput` of ANY PreToolUse hook, so `foreignPreToolUseHookSource` scans settings files (`SDK_SETTING_SOURCES`) and plugin dirs on every barred Bash call and withholds the shell if it finds one. No `sandbox-exec`: no shell, never an unsandboxed one. Keep `--` before the command (it may start with a dash).
- **An attachment is a read**: a private `MEDIA:` path is refused in `send_message` and dropped from replies (`blockPrivateMedia`).
- **A relative attachment path is under the workspace**, anchored where the tag is parsed (`anchorAttachmentPath`, plain concatenation, `..` kept) so the string judged is the one opened; channels refuse relative paths. `STICKER:` passes as written (Telegram `file_id`); iMessage refuses a relative one.
- **Tomo's state** (`data/`, the sessions dir) is closed to those turns, read and write; a Grep/Glob/LS rooted at, in or ABOVE a barred dir is refused. Groups reach it only through harness tools.
- `request_permission` (`src/permissions/`, `src/mcp/permission-tools.ts`) grants are policy entries, never past the permanent denies. `request_credential` answers on the turn's own chat (`turnOrigin`; null for cron, heartbeat, mixed turns).
- `memory-store-guard.ts` refuses direct writes to `memory/**/*.md`, subagents included (`memory.storeGuard`; always on group turns; `incoming-*` exempt; sub-sessions have their own). `todo-store-guard.ts` does the same for todo files on every session.

## People (`src/people.ts`)

- Channels attach a stable `senderId`; a handle binds itself when a display name unambiguously matches an unbound PUBLIC record.
- `timezone` is an IANA region; fixed offsets, `Etc/` and all-caps aliases are refused (`list_people`: `timezone_invalid`).
- **The cached prompt carries the zone's name, never a clock reading**; local time goes in the per-message stamp.

## System prompt (`src/workspace/`)

- Layers: SOUL.md, AGENT.md, IDENTITY.md, memory, harness rules; the owner's DM adds the home note and, with sub-sessions on, `DELEGATION_NOTE` (never for groups or tasks). A summoned turn runs on the DM prompt; `task_spawn` refuses it, telling it to ask the owner privately.
- **The SDK records the system prompt on the first request and resends it on every resume**, whatever it is handed (SDK 0.3.337); an in-process compaction (auto, `/compact`) records the prompt its process started with. So a SOUL, AGENT, IDENTITY or harness-rule change retires (`retireWhenIdle`) only sessions that compact in-process (groups with `lcm.groupCompactStyle = "sdk"`); an LCM-compacted session is not (its resume would replay the record anyway), nor a task (no identity parts in its prompt).
- **A memory or roster edit never retires a session** (it would throw away the cache). The session keeps the lines its build handed it (never a second read); before a turn a `memory`/`changed` note tells the difference: the lines for a small whole-line change, else "read the files again". Unreadable is not missing and is not told every turn.
- That note is a ticket, never a durable pending note (after a restart it would describe the wrong prompt). Told only when the turn reached its result unstopped; own audience only; one in flight per session; stripped if the prompt lands elsewhere.

### The owner's DM prompt has two variants

SHARED leaves out the MEMORY.md lines linking into `private/`, `private/MEMORY.md`, the `private/` file list and private people. **A group's turn never runs on the full one.**

| Turn on the `dm:` session | Variant |
|---|---|
| The owner's private message (any channel, web), no summon | full |
| The owner's private message while a group is summoned in | shared (preferred) |
| A summoned group's message; a batch mixing the owner with a group; any turn overlapping one | shared (required) |
| A group's delegate, cron job or restart notice handed to the session | shared (required) |
| The owner's own cron job, heartbeat, rollup or other background turn | as the owner's message |
| A delegate the owner's own private turn asked for | as the owner's message |

- Chosen at DISPATCH (`Agent.promptVariantFor`). Required = `!isOwnAudienceTurn(key)`; preferred = `hasActiveSummonInto(key)`, which also expires a summon, so the full prompt returns with no event. Group and task sessions have one prompt.
- Switching closes and resumes from disk only when nothing would be cut (`variantSwitchBlocker`); background work is never stopped for it; each reload misses the cache. Not `retireWhenIdle`: it would let the waiting turn run on the old prompt.
- Cannot close: a preferred turn runs as is; a required one waits at the queue head up to `PROMPT_VARIANT_SWITCH_WAIT_MS`, then is refused with no model call and WAITS (`deferred-group-turns.ts`): silent in the group, later group turns behind it, redispatched once `sharedTurnReadiness` allows. Messages wait as `received` inbox rows, delegates and restart notices as `deferred_turns` rows (gone once the model has the prompt), jobs in the scheduler. The owner is told privately after 30 minutes and on give-up (`inboxReplayMaxAgeMinutes`).
- `markOwnerPrivate` (owner audience, `prompt="full"`) notes drain only into the owner's own turn already on the full prompt (`turnRunsOnFullPrompt`), else wait. The memory check's urgent note is one: fixed text and count, queued with its findings' marks in one write (`queueMemoryCheckNoteWith`); findings count as covered only by a queued, saved, not-in-flight note (`hasQueuedMemoryCheckNote`); dropped once `memory.verify.act` is off. `pending_notes` can be dumped: never put private text in one.
- Shared is passed with `snapshot: false` (else resume sends the recorded full prompt). `fullPromptContext` keeps what the full prompt showed, for later notes. A shared session takes no memory note.
- A steer never reloads: a group message stays out of a full-prompt turn at ingress (`steerNeedsSharedPrompt`) and at injection (`SteerDeclinedError`: re-queued as its own turn, record and inbox id kept).
