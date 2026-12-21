# src/agent

Rules that cross files; module headers hold the detail. Sub-sessions: `subsessions/AGENTS.md`. Compaction, nudges, the spawn gate: `src/lcm/AGENTS.md`.

- Agent owns startup and shutdown; `maintenance.ts` owns the background timers and gives shutdown the pending OAuth refresh to drain before sessions close.
- `session-usage.ts`: only committed ledger rows advance cost, token totals and resume baselines.
- Per-turn facts live on the request or its `ReplyContext`, never in a flag on the session.

## Live sessions

- **Several subscriptions** (`experimental.subscriptionProfiles`, off; `auth.profiles`, 2–8): a new conversation takes the account with most room and stays; moving off a full one is `experimental.subscriptionFailover` (off: terms-of-service risk), never for a busy session. A missing `get_usage` reading never blocks or moves a turn, nor means spare capacity. Profiles share the SDK session ID and only the workspace transcript. A mid-turn limit gets one retry, only on a confirmed account-wide five-hour or weekly rejection with no work run and nothing shipped.
- **A live session is a CLI child plus its stdio MCP servers.** `reapIdleSessions` (`liveSessionIdleTimeoutMs`, 60 min, 0 off) closes one only with no turn in any phase, live task (ambient watchers included), task report due, pending compact, MCP reconnect, or SDK id the registry has not stored.
- **A reaped or prompt-retired session stays in the map, closing, until its child exits** (`whenClosed`, bounded by `IDLE_REAP_CLOSE_WAIT_MS` > the SDK's close-to-SIGKILL time), since the child may still append: the next message waits then resumes (re-checking any rewind hold per wake), `/rewind` waits to snapshot, compact reservations are refused, the prompt sweep skips it.
- **Two stops.** `LiveSession.stop()` (Stop): the SDK's soft interrupt, a clean result, session and background tasks kept (`perTaskStopAffordance`). `LiveSession.interrupt(err)`: fails the turn, closes the session; a soft stop not taken in 5 s becomes one, and `stopTurn` keeps it closing until the child exits. One task: `stopTask`; to the background: `backgroundTask` (owner conversation only).
- **A stopped turn is not finished** (`ReplyContext.stopped`, `TurnSpec.onStopped`): cron settles it as interrupted, never `ok`.
- **Steering** (`steering`, on): a mid-turn message merges into the turn or becomes its follow-up.
- **`/rewind`**, off the session queue (it rescues a stuck turn), no model call: interrupt, hold the key, fork before the Nth recorded human message, swap with `replaceSdkSessionId` (expected-id check). Never rewrite the source JSONL or rewind files; refuse a corrupt or changing snapshot; no yield between the last file-identity check and the swap; delete an unpublished fork; a failed cleanup never masks the first error. Only entries with human provenance are messages (not tool results, harness turns, summaries).
- **Inactivity timeout** (`liveSessionTimeoutMs`): re-armed by every SDK frame but `tool_progress` for a call older than the window, so a hung tool ends the turn after about two windows; `MCP_TOOL_TIMEOUT` (10 min, or a `passSender` entry's longer `timeout`, unless set) fails a hung MCP call first.
- **A cut-off reply** (`aborted`, interrupt, broken stream) is held: a later frame or clean end ships it with `withCutOffMark`; a failed end sends it with the error under it (`SdkResultError.partialReply`). **`supersedes`** drops the named blocks from `parts` and retracts shipped ones (`onBlockRetract`, web only). Main-thread frames only.
- Only numeric API errors and the known safeguard prefix are error text. A safeguard error is delivered once with recovery guidance, never queued back into context.

## The runtime seam

- **`src/runtime/session.ts` imports no SDK** (`RuntimeSession` with optional `tasks`/`tooling`, `AgentRuntime`, `MessageOrigin`); the manager holds only `RuntimeSession`s, with a fallback at each capability call (`session.tasks?.…`). `eslint.config.js` allows `@anthropic-ai/claude-agent-sdk` under `src/` only in Claude-specific modules (the manager: types only).
- `ClaudeRuntime` repairs the JSONL, builds `sdkOptions`, opens the `LiveSession`; the manager decides build, publish or discard and owns the `session` variable late-bound callbacks read.
- **`chooseRuntime` (`runtime/select.ts`) alone picks, failing closed**: Claude unless `runtimes.opencode.enabled`, a listed `provider/model`, and the key is the owner's `dm:`, an owner's task (or a `groupFullAccess` group's: `ownerEquivalent`) outside a group scope, or a group with `runtimes.opencode.groups` on.
- `runtime/model-ref.ts` alone judges a `provider/model` id; every validator asks `isListedProviderModel`, refusing by default. `session-runtime.ts` wires picker, task admission and sessions to it. The manager selects before preparing Claude and never hands Claude a refused provider id. With OpenCode off, a key still recovers its parked Claude link.

### OpenCode

`"opencode"` (`runtime/ids.ts`), off by default: the owner's `dm:` session and tasks; groups only behind their own switch.

- Built like Claude (`createOpencodeSession`): `prepare` in the await zone, the same re-checks, synchronous `open`, `publishOrDiscard`.
- **Loaded at daemon start with the switch on, or never** (`OpencodeHostService.warm`, the one dynamic import; loading changes process-wide variables); off, nothing of it is touched. Missing, not loaded at start, or failing: an error on the owner's turn saying so (restart), never a fallback to Claude.
- **Its loader's environment never reaches a child** (`src/child-env.ts`: `OPENCODE_TEST_HOME`, the four `XDG_*_HOME`, `TMPDIR`). A new `spawn`/`execFile` outside `src/cli/` passes `env: inheritedEnv()`, a built environment spreads `childEnv()`, a session's goes through `withoutDaemonOnlyEnv`; `tests/child-env.test.ts` counts the call sites.
- "Session is closed" is retried once on a new session whose `prepare` waits for the plugin. `SdkResultError` is never retried; the session is replaced next turn.
- **Links**: a missing conversation never clears an OpenCode link (`clearSdkSessionId` would retire the parked Claude one); the next build replaces the id in place. A gone Claude conversation with OpenCode parked is one write (`retireKeepingParked`). A switch is `switchRuntimeLink` (new id as `startId`) then `setSdkSessionId(..., "opencode")`; the parked Claude link returns (`backToClaudeLink`) at the key's next Claude build. `getSdkSessionId` never returns an OpenCode id; use `sessions.sessionIdOn(key, "opencode")`.
- **Groups only with `runtimes.opencode.groups`** (default false). Off: no group key there; a non-owner turn is refused before hand-over (`refuseForeignTurn`, like `SharedPromptUnavailableError`); `/summon` is refused while the owner is on OpenCode, an OpenCode model while a summon is active (`summon_active`); pinned by `tests/provider-model-sites.test.ts`, `tests/runtime-select.test.ts`, the "off" cases of `tests/opencode-{manager,owner-session}.test.ts`. On: a group on a listed model runs there (owner's `/model`; `providerModels.accept`); a `dm:` session serves a summoned turn (`buildOpencodeRequest`, BARRED TURNS) on the shared prompt without instruction files, per model call, gating every call; a group's session likewise with its gates. Without a shared prompt (a task) such a turn is refused and a barred turn gets no tool. A group's task stays on Claude (a `groupFullAccess` group's is the owner's equal). `tests/opencode-groups-contract.test.ts`: the adversarial suite on the real package (macOS, Ubuntu CI).
- **A switch hands over what the other side said** (`runtime-handoff.ts`; `switchLink`, `handoffPrompt`). The write parking the set-aside side (with the last seq it saw) records the target's debt: records after its own parked seq (first time: the last 8 turns since `/new`'s `startSeq`) up to the switching turn's `transcriptSeqs` (or the last reply after them), which go to `skip` only once that prompt reached the session; later queued inputs excluded; a debt of only that input settles at hand-over. No legacy sidecars. Prepended only with the switch on, on an own-audience full-prompt turn, never a steer or repeating the turn's records. Settled only on a turn that reached its result with the whole range read; a restart keeps it owed; dropped after 7 days. Speaker lines are the harness's, text indented, group-tagged records "Group".
- **No Claude-only step** (overflow handling, compact nudge, skills reload, steering, background tasks). Context is Tomo's own record (`runtime/opencode/context.ts`, `data/opencode/context/`): turn-end check via the optional `afterTurn` dep, overflow recovered in-turn, OpenCode compaction off, no SDK transcript or `tomo.db` touched. An owner's task there gets view and overflow recovery, no nudges (no lcm tools), and a failed summary stays raw (no recall).
- **Its gates are the Claude session's** (`sessionToolGates(sessionHookArgs(...))`). Guards matching Claude tool names only (background launch, spawn, resume) never fire there, so background work and subagents are not offered.

### Tool gates

- `src/runtime/tool-gate.ts`: a `ToolGate` judges a `ToolCall` → `GateDecision` (allow, allow rewritten, refuse). `claude-tool-call.ts` adapts PreToolUse (`asPreToolUseHook`). It **never coerces** (a field is normalized only if the raw value has the type) and keeps **`name` and `input` verbatim** (a rewrite returns the complete input, fallbacks search the raw input, some rules name one tool).
- **`installedHooks` (`sdk-options.ts`) is the one gate list**: add a guard only there, only through `asPreToolUseHook`. `gateBehind` + `sessionToolGates` give a second runtime the same closures in order; it must supply what is not in the list: `allowedTools`/`disallowedTools`, permission mode, `skills-guard`'s `canUseTool`. `composeGates` applies the CLI's merge rules.
- `src/runtime/opencode/tool-call.ts` (no OpenCode import) turns one call into `ToolCall`s, refusing an unnamed tool and input OpenCode would repair after judging.
- Shared with Claude, no SDK shape: `buildSessionPrompt`, `sessionShellEnv` (`buildSdkEnv` uses its pieces), `prepareReplyBlock`. `tests/session-options-pin.test.ts` and `tests/reply-block-pin.test.ts` hold the Claude output: a change there changes Claude.

## Durable inbox (`durable-inbox.ts`)

- Committed AFTER admission (allowlist, `/pause`, a pasted OAuth callback, the group secret never reach disk) and BEFORE custody returns. A refused message returns custody too, so the iMessage cursor moves (logged once per chat per hour).
- At start `received` rows re-dispatch through the live path, `started` ones are only noted (the turn may have acted). Past `inboxReplayMaxAgeMinutes`, channel gone, or replayed twice and still `received` (its turn likely took Tomo down; replays count before dispatch, owner told): recorded as not processed. A channel still retrying (`reachable()` false) replays once up. Shutdown and the crash handler leave rows.
- `started` only once the runtime has the prompt; a throw before leaves it for replay. Its transcript entry is marked on the row (`markRecorded`), never written twice.
- Web requests never replay from here (the web channel journals before its 202). Attachments are kept as `savedPath`, never bytes. Tests use `inbox: false` unless they opt in.

## Outbound text

- `scaffold-filter.ts` cuts training-scaffold leaks; `inbound-markers.ts` **marks, not cuts**, a harness marker the model wrote, on the delivered copy only. Every model-text outlet runs both: `prepareReplyBlock` (from `LiveSession.shipBlock`; a second runtime calls it too) and `send_message` direct. Both drop NO_REPLY-only text (`isSilentReply`): nothing sent, recorded or rung.
- Build markers only with `formatInboundStamp` / `formatGroupTag`; a group sender's label goes through `formatGroupSender` (one that reads as a marker is quoted).
- Outside text (people, group titles, tool or script output, another model's or session's words) reaches the model through `neutralizeTomoEventTags`: inbound bodies, the inbox's interrupted note, the runtime hand-off, and outside parts of a `formatTomoEvent` body (cron job, delegate, direct-send echo, task report and messages, permission result), since `formatTomoEvent` escapes only its closer. The transcript keeps text as typed.
- **Unprompted messages to the owner go through the doorbell** (`doorbell.ts`, `proactiveDelivery`): `DeliveryRouting.routeProactive`, or `isProactiveToOwner` for `send_message`; never a reply to the owner or a group's own turn. A routed turn takes no steering (`routedTurns`).
- **Nothing posts to a summoned group by itself**: its reply target is the owner's DM; the group hears only an explicit `send_message` direct.

## Group turns and private memory

- **`privateMemoryBarFor` (`private-memory-guard.ts`) alone decides the bar**, for group sessions and summoned turns on `dm:`. Private people records stay out of group prompts, tools and reads.
- **Ask `resolveGroupPolicy(key, config)`** (`GroupPolicy`, `permissions/group-policy.ts`, from `groupPolicies` and the older `groupSandbox`, `groupShellAllowlist`, `groupFullAccess`), never the settings, and never keep it: all but `groupFullAccess` change at runtime. `own`: a turn the group's alone; `barred`: any turn behind the bar, the only one guards get (`SessionAccess.barredGroupAccess` adds Allow-once grants). `tests/group-policy-pin.test.ts` pins every combination.
- **`groupPolicies` refuses a setting that would not hold** (`permissions/policy-config.ts`, pure for the web UI; `parseGroupPolicies` is the only way in). A new setting brings its conflicts and a test that RUNS it (`tests/group-policies-sandbox.test.ts`). A shared turn and a group's task get `limitsOnly` (no group's directories, every group's denies), except a task of a group with `subsessions` on: the group's `barred` access (`taskAccess`, `tests/group-subsessions.test.ts`).
- **A group gets only the MCP servers its policy lists** (none by default; several groups: the intersection). The private-memory gate asks `mcp-access.ts` on every call, resources included, and refuses an unnamed server; leaving servers out of the session (`sdkOptions`, `syncGroupMcp`) only hides them. Servers run unsandboxed, so `privateMemory: "blocked"` says nothing about them. A `/mcp__` message runs a prompt with no tool call, so a chat message always carries its stamp first.
- **A subagent is judged by the turn that started it** (`subagent-audiences.ts`): `isOwnAudienceTurn`, `scopedCallerKey`, `fullAccess`, `groupAccess` take `agentId`, and a new guard must pass it. Tomo's own tools judge by live turns, so the gate (and `createTomoInternalMcpServer` before the handler) refuses a group's agent once its turn ended. Tools that start subagents go in `startsAgents`.
- **File tools and Bash share one policy** (`group-fs-policy.ts`). Bash runs under `sandbox-exec` from `(deny default)`: contents only under policy dirs (`stat` open), then permanent denies beating every allow: `memory/private/`, Tomo's state, every group's memory but the turn's own, as one deny over `memory/groups/` with `require-not` (a list misses later folders; an allow lands after the denies). Command-text filters cannot scope a shell.
- **`unsandboxed`** (`groupSandbox.groups[key]`, else the old `groupShellAllowlist`) is full trust: its shell reads private memory and `data/`.
- **`groupFullAccess`** (`GroupAccess.ownerEquivalent`): the group's turn is the owner's: no bar (`fullAccess`), `CallerScope.isOwnAudience` true when summoned (unlike `TurnScope.isOwnAudienceTurn`, which drives owner-only notes and steering), the owner's tools and prompt in its own session. `SessionAccess.fullAccessGroup` decides per turn, failing closed when another conversation steers. Never change an unlisted group.
- **A group's session has its own temp dir** (`group-temp.ts`; the CLI keeps command output in temp): `CLAUDE_CODE_TMPDIR`, and `TMPDIR`, `TMPPREFIX`, `DIRHELPER_USER_DIR_SUFFIX` for the shell. Assume no group can read a temp file. Summoned turns share the owner's: `/summon` is trust.
- **The profile forbids new symlinks** (`file-write-create` of `vnode-type SYMLINK`, renames too): file tools resolve when judging and open later. Keep it unless they judge at open.
- **What the CLI loads itself, no gate sees.** `CLAUDE.md` loading (and `@path` imports) is off when a group steers (`GROUP_SDK_ENV`). A group may not write the root files the CLI or prompt loads (`CLI_LOADED_FILES`, `PROMPT_FILES`; add new ones there), any `.claude` folder, or links on the way to a denied place.
- Pass the profile inline (`-p`), never as a file. Resolve denied paths with `realpathSync.native` (Node's folds `..` before links, unlike `open(2)`); unresolvable fails closed.
- **Registering the guard last is not enough**: the CLI keeps the last `updatedInput` of ANY PreToolUse hook, so `foreignPreToolUseHookSource` scans settings files (`SDK_SETTING_SOURCES`) and plugin dirs on every barred Bash call and withholds the shell if it finds one. No `sandbox-exec`: no shell, never an unsandboxed one. Keep `--` before the command.
- **An attachment is a read**: a private `MEDIA:` path is refused in `send_message` and dropped from replies (`blockPrivateMedia`). Tags are parsed in one place (`findAttachmentTags`): a capitalised tag opening a line (at most three spaces in), outside fenced code and code spans, one per line, with an absolute or `~/` path to an existing file (a sticker may instead be a Telegram `file_id`); anything else is text. The value is the expanded path, which every step checks, sends and files. On a barred turn a path it may not read counts as a tag whether or not the file exists (withheld either way), so the outcome does not reveal which private files exist; the `send_message` guard checks every tag-shaped value.
- **Tomo's state** (`data/`, the sessions dir) is closed to those turns, read and write; a Grep/Glob/LS rooted at, in or ABOVE a barred dir is refused. Groups reach it only through harness tools.
- `request_permission` grants (`src/permissions/`, `src/mcp/permission-tools.ts`) are policy entries, never past the permanent denies. `request_credential` answers on the turn's own chat (`turnOrigin`; null for cron, heartbeat, mixed turns).
- `memory-store-guard.ts` refuses direct writes to `memory/**/*.md`, subagents included (`memory.storeGuard`; always on group turns; `incoming-*` exempt; sub-sessions have their own); `todo-store-guard.ts` does the same for todo files on every session.

## People (`src/people.ts`)

- Channels attach a stable `senderId`; a handle binds itself when a display name unambiguously matches an unbound PUBLIC record.
- `timezone` is an IANA region; fixed offsets, `Etc/` and all-caps aliases are refused (`list_people`: `timezone_invalid`).
- **The cached prompt carries the zone's name, never a clock reading**; local time goes in the per-message stamp.

## System prompt (`src/workspace/`)

- Layers: SOUL.md, AGENT.md, IDENTITY.md, memory, harness rules; the owner's DM adds the home note and, with sub-sessions on, `DELEGATION_NOTE` (never groups or tasks). A summoned turn runs on the DM prompt; `task_spawn` refuses it, telling it to ask the owner privately.
- **The SDK records the system prompt at the first request and resends it on every resume** (0.3.337); an in-process compaction records its process's starting prompt. So an identity or harness-rule change retires (`retireWhenIdle`) only in-process compacting sessions (`lcm.groupCompactStyle = "sdk"` groups), not LCM-compacted ones (the resume replays the record anyway) or tasks (no identity parts).
- **A memory or roster edit never retires a session** (it would throw away the cache): the session keeps the lines its build handed it (no second read), and a `memory`/`changed` note before a turn gives the difference (the lines for a small whole-line change, else "read the files again"). Unreadable is not missing and is not told every turn. The note is a ticket, never a durable pending note (after a restart it would describe the wrong prompt): told only on a turn that reached its result unstopped, own audience only, one in flight per session, stripped if the prompt lands elsewhere.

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

- Chosen at DISPATCH (`AgentParts.promptVariantFor`): required = `!isOwnAudienceTurn(key)`, preferred = `hasActiveSummonInto(key)` (which also expires a summon, so full returns with no event). Group and task sessions have one prompt.
- Switching closes and resumes from disk only when nothing would be cut (`variantSwitchBlocker`), never stopping background work; each reload misses the cache. Not `retireWhenIdle`: the waiting turn would run on the old prompt.
- Cannot close: a preferred turn runs as is; a required one waits at the queue head up to `PROMPT_VARIANT_SWITCH_WAIT_MS`, then is refused with no model call and WAITS (`deferred-group-turns.ts`), silent in the group, later group turns behind it, until `sharedTurnReadiness` allows: messages as `received` inbox rows, delegates and restart notices as `deferred_turns` rows (gone once the model has the prompt), jobs in the scheduler. The owner is told privately after 30 minutes and on give-up (`inboxReplayMaxAgeMinutes`).
- `markOwnerPrivate` (owner audience, `prompt="full"`) notes drain only into the owner's own turn already on the full prompt (`turnRunsOnFullPrompt`), else wait. The memory check's urgent note is one: fixed text and count, queued with its findings' marks in one write (`queueMemoryCheckNoteWith`); findings count as covered only by a queued, saved, not-in-flight note (`hasQueuedMemoryCheckNote`); dropped once `memory.verify.act` is off. `pending_notes` can be dumped: never put private text in one.
- Shared goes with `snapshot: false` (else resume sends the recorded full prompt). `fullPromptContext` keeps what the full prompt showed, for later notes; a shared session takes no memory note.
- A steer never reloads: a group message stays out of a full-prompt turn at ingress (`steerNeedsSharedPrompt`) and at injection (`SteerDeclinedError`: re-queued as its own turn, record and inbox id kept).
