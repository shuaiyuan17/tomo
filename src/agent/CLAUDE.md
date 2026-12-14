# src/agent

Turn execution and the agent's collaborators. Sub-sessions: `subsessions/CLAUDE.md`. Compaction, nudges, the spawn gate: `src/lcm/CLAUDE.md`. Module headers hold the detail; these are the rules that cross files.

Collaborators are held by `agent.ts` with their deps injected (owner-adoption, context-nudger, restart-coordinator, owner-notices, mcp-auth-prompts, …). Per-turn facts live on the request or its `ReplyContext`, never in a flag on the session.

## Live sessions

- **A live session is a CLI child process** plus its stdio MCP servers, so `reapIdleSessions` closes idle ones (`liveSessionIdleTimeoutMs`, default 60 min, 0 off). Only with nothing going on: no turn in any phase, live task (ambient watchers included), task report due, pending compact, MCP reconnect, or SDK id the registry has not stored.
- **A reaped (or prompt-retired) session stays in the map, marked closing, until its child has exited** (#591; `whenClosed`, bounded by `IDLE_REAP_CLOSE_WAIT_MS`, which stays above the SDK's close-to-SIGKILL time): the child may still append to the transcript. The next message waits and then resumes from disk (re-checking any rewind hold after every wake), `/rewind` waits before its snapshot, a compact reservation is refused, the prompt sweep leaves it alone.
- **Two different stops.** `LiveSession.stop()` is the owner's Stop: the SDK's soft interrupt. The turn ends as a clean result, and the session and its background tasks stay (`perTaskStopAffordance`). `LiveSession.interrupt(err)` fails the turn and closes the session. One task: `stopTask`; a foreground one to the background: `backgroundTask` (owner conversation only).
- **A stopped turn is not a finished one.** The stopped request's own `ReplyContext.stopped` is marked and `TurnSpec.onStopped` called; cron settles such a run as interrupted, never `ok`.
- **Steering** (`steering`, default on): a message that arrives mid-turn merges into the turn or becomes its own follow-up turn (`turn-runner.ts`, `live-session.ts`).
- **`/rewind`** is NOT on the session queue (the owner reaches for it when a turn is stuck) and makes no model call. It interrupts the running turn, holds the key so every other turn waits, forks before the Nth recorded human message, and swaps the registry link with `replaceSdkSessionId` (expected-id check). Never rewrite the source JSONL or rewind files; refuse a corrupt or changing snapshot; nothing yields between the last file-identity check and the swap; an unpublished fork is deleted, and a failed cleanup never masks the first error. Tool results, harness turns, summaries and entries without human provenance do not count.
- **A cut-off reply** (the SDK's `aborted`, an interrupt or a broken stream, possibly mid-word) is held, not shipped: a later frame or a clean end ships it with the cut-off mark (`withCutOffMark`), and a failed end hands it to the error (`SdkResultError.partialReply`), which TurnRunner sends as one message with the error under it. **`supersedes`** drops the named messages' blocks from `parts` and takes back what was shipped (`onBlockRetract`: the web view only; iMessage and Telegram keep it). Main-thread frames only.
- Only numeric API errors and the known safeguard prefix count as error text. A safeguard error is delivered once with recovery guidance and is not queued back into the model's context.

## The runtime seam

`src/runtime/session.ts` is what a live session owes the manager, with no SDK import: `RuntimeSession` (the required core), two optional capability groups (`tasks`: background work; `tooling`: live MCP and skills), `AgentRuntime` and `MessageOrigin`. `LiveSessionManager` holds only `RuntimeSession`s and asks for a capability at each call site (`session.tasks?.…`, `session.tooling?.…`) with its fallback written there, so a session without one must still behave. `ClaudeRuntime` (`claude-runtime.ts`) is the one runtime: it repairs the SDK's JSONL before a resume, builds `sdkOptions` and opens the `LiveSession`; the manager still decides when a session is built, published or discarded, and owns the `session` variable the late-bound callbacks read. `eslint.config.js` restricts `@anthropic-ai/claude-agent-sdk` under `src/` to an allowlist of Claude-specific modules (the manager: types only); add to it only for a Claude-specific module.

`"opencode"` is a named runtime (`runtime/ids.ts`) that no session runs on yet. `runtime/select.ts` (`chooseRuntime`) is the one place that decides a session's runtime, and it fails closed: Claude unless `runtimes.opencode.enabled` is on, the model is a listed `provider/model` id, and the key is the owner's `dm:` key or the owner's own task outside a group. `runtime/model-ref.ts` is the one judge of what a `provider/model` id is and whether it is listed; every place that validates a model name asks it (`isListedProviderModel`) and refuses such an id by default. Until an OpenCode runtime opens sessions, `Agent.modelForSession` keeps such an id away from Claude (`claudeOnlyModel`).

`src/runtime/tool-gate.ts` is the same seam for the tool guards: a guard (`ToolGate`) judges a `ToolCall` and answers with a `GateDecision` (allow, allow with a rewritten input, or refuse with a reason). `claude-tool-call.ts` is the Claude adapter: it builds the call from a PreToolUse payload and turns the decision back into hook output (`asPreToolUseHook`). The guards are being moved onto these types one PR at a time; until a guard is moved it still reads the SDK payload itself. Two rules for the adapter: **never coerce** (a normalized field is set only when the raw value already has the expected type, so a malformed call still reaches the guard's own handling), and **`name` and `input` stay on the call verbatim** (a rewrite hands back the complete input, fallbacks search the raw input, and some rules are about one tool by name).

The gate list has one source: `installedHooks` (`sdk-options.ts`). `asPreToolUseHook` remembers the gate behind each hooks object it returns (`gateBehind`), and `sessionToolGates` (`tool-gates.ts`) reads the list back as gates, so a second runtime gets the same closures in the same order. That covers the hook-borne guards only: `allowedTools`/`disallowedTools`, the permission mode and `skills-guard`'s `canUseTool` are not in `sessionToolGates`, and a second runtime has to provide what they do itself. Add a guard only to `installedHooks`, and only through `asPreToolUseHook`. `composeGates` (`runtime/tool-gate.ts`) runs such a list as one gate by the CLI's own merge rules, written in its doc comment. `src/runtime/opencode/tool-call.ts` is the OpenCode adapter (no OpenCode import): one OpenCode call becomes a list of `ToolCall`s, a tool it does not name is refused, and so is an input OpenCode itself would repair into something else after it was judged.

What a second runtime shares with the Claude path, with no SDK shape in it: the system prompt blocks (`buildSessionPrompt`, `session-prompt.ts`; `sdkOptions` wraps them), the runtime-neutral part of a session's shell env (`sessionShellEnv`, `session-env.ts`; `buildSdkEnv` is built from the same pieces) and the per-block reply rules (`prepareReplyBlock`). `tests/session-options-pin.test.ts` and `tests/reply-block-pin.test.ts` hold what the Claude path produced before they were lifted out: a change there is a change to the Claude path.

## Durable inbox (`durable-inbox.ts`; tests run with `inbox: false` unless they opt in)

- A message is committed AFTER admission (what the allowlist, /pause, a pasted OAuth callback or the group secret takes never reaches disk) and BEFORE custody goes back to the channel. A refused message also returns custody, so the iMessage cursor moves on (logged once per chat per hour).
- At start, `received` rows are dispatched again through the live path. `started` ones are only noted to the session: the turn may already have acted. Rows past `inboxReplayMaxAgeMinutes`, or whose channel is gone, are recorded as not processed. Shutdown and the crash handler leave pending rows to the next start.
- Web requests are never replayed from here (their outlet is a live HTTP request; the web channel journals them before its 202). Attachments are kept as `savedPath`, never as bytes.

## Markers and outbound text

- `scaffold-filter.ts` cuts training-scaffold leaks. `inbound-markers.ts` catches the model WRITING one of the harness's inbound markers: **marked, not cut** (#314), on the delivered copy only; the transcript keeps the model's words.
- Both outlets for model text run it: reply blocks (`prepareReplyBlock` in `block-render.ts`, which `LiveSession.shipBlock` calls and a second runtime must call too) and `send_message` direct mode. A new outlet must too.
- Build markers only with `formatInboundStamp` / `formatGroupTag`, so detector and producer cannot drift.

## Group turns and private memory

- **The bar is decided in one place**, `privateMemoryBarFor` (`private-memory-guard.ts`), for group sessions and for a summoned group's turn on the `dm:` session. Private people records stay out of group prompts, tools and reads.
- **File tools and Bash ask one policy** (`group-fs-policy.ts`). Bash runs under a `sandbox-exec` profile that starts from `(deny default)`, opens file contents only under the policy's directories (`stat` stays open elsewhere), and ends with permanent denies, `memory/private/` and Tomo's state among them, which win over every allow. A filter over command text cannot scope a shell; the kernel can.
- The one exception: a group the owner set to `groupSandbox.groups[key].unsandboxed` (or, with no entry there, listed in the old `groupShellAllowlist`). Full trust: its shell can read private memory and `data/`.
- **The profile is passed inline (`-p`), never as a file** the sandboxed shell could overwrite.
- **Denied paths are resolved with `realpathSync.native`.** Node's own version folds `..` before following links and disagrees with `open(2)`. A path that cannot be resolved fails closed.
- **The guard is registered last, and that is not enough** (#369): the CLI keeps the last `updatedInput` of ANY PreToolUse hook. So `foreignPreToolUseHookSource` scans the loaded settings files (`SDK_SETTING_SOURCES`) and plugin dirs on every barred Bash call and withholds the shell if it finds one. No `sandbox-exec` also means no shell, never an unsandboxed one. Keep the `--` before the command: it lets one that starts with a dash run.
- **An attachment is a read.** A private `MEDIA:` path is refused in `send_message` and dropped in reply delivery (`blockPrivateMedia`).
- **A relative attachment path means the workspace, never the daemon's cwd.** The senders anchor a `MEDIA:` path with `anchorAttachmentPath` (plain concatenation, `..` kept) where the tag is parsed, so the string judged is the string opened; a channel refuses a relative path. A `STICKER:` value passes through as written (a Telegram `file_id`); iMessage refuses a relative one.
- **Tomo's own state** (`data/` and the sessions dir: every conversation) is closed to the same turns, reads and writes. A Grep/Glob/LS rooted at, inside or ABOVE a barred dir is refused whatever its pattern. What a group needs from there comes through harness tools.
- `request_permission` (`src/permissions/`, `src/mcp/permission-tools.ts`) is how a group asks the owner for one more path; its grants are policy entries and never reach the permanent denies. `request_credential` answers on the one chat the turn came in on (`turnOrigin`, null for cron, heartbeat and mixed turns).
- `memory-store-guard.ts`: direct writes to `memory/**/*.md` are refused, subagents included (`memory.storeGuard`; always on a group's turn; `incoming-*` exempt; sub-sessions have their own guard). `todo-store-guard.ts` does the same for the todo files, on every session.

## People (`src/people.ts`)

Channels attach a stable `senderId`; a handle binds by itself the first time a display name unambiguously matches an unbound PUBLIC record. `timezone` is an IANA region name (fixed offsets, `Etc/` and all-caps aliases carry no DST rules and are refused; `list_people` reports a bad one as `timezone_invalid`). **The cached system prompt carries the zone's name only, never a clock reading**; the sender's local time goes in the per-message stamp.

## System prompt (`src/workspace/`)

- Layers: SOUL.md, AGENT.md, IDENTITY.md, memory, harness rules; the owner's DM also gets the home note and, with sub-sessions on, `DELEGATION_NOTE`. Groups and tasks never get that note. A summoned group's turn runs on the DM prompt; `task_spawn` refuses it, and its error says to ask the owner again in private.
- **The SDK records a conversation's system prompt on its first request and resends it on every resume, whatever prompt it is handed** (checked on SDK 0.3.337). A compaction inside a live process (SDK auto-compaction, `/compact`) records the prompt THAT PROCESS was started with.
- So a change to SOUL, AGENT, IDENTITY or the harness rules retires (`retireWhenIdle`) only the live sessions that compact in-process: groups with `lcm.groupCompactStyle = "sdk"`. Their next compaction then records the new text. A session LCM compacts (the owner's DM, groups by default) is not retired: its resume would replay the record anyway. Task sessions are left out (no identity parts in their prompt).
- **A memory or roster edit must not retire a session** (#621): that threw away the warm cache for one index line. The session keeps the lines its prompt was built from (handed over by the build, never a second read), and before a turn a difference is told in a `memory`/`changed` note: the lines themselves if it is a small change of whole lines, otherwise "read the files again". An unreadable record is not a missing one, and is not told every turn.
- The note is a ticket, never a durable pending note: after a restart it would describe a prompt the session does not have. It counts as told only when the turn ran to its result and was not stopped; only the session's own audience gets one; one in flight per session; it is stripped if the prompt lands on another session.

### Two variants of the owner's DM prompt

The SHARED variant leaves out what is private: the MEMORY.md lines that link into `private/`, `private/MEMORY.md`, the `private/` files list and private people. **A group's turn never runs on the full one** (#687).

| Turn on the `dm:` session | Variant |
|---|---|
| The owner's private message (any channel, web), no summon | full |
| The owner's private message while a group is summoned in | shared (preferred) |
| A summoned group's message; a batch mixing the owner with a group; any turn overlapping one | shared (required) |
| A group's delegate, cron job or restart notice handed to the session | shared (required) |
| The owner's own cron job, heartbeat, rollup or other background turn | as the owner's message |
| A delegate the owner's own private turn asked for | as the owner's message |

- Chosen when the turn is DISPATCHED (`Agent.promptVariantFor`), not when it was queued. *Required* is `!isOwnAudienceTurn(key)`; *preferred* is `hasActiveSummonInto(key)`, which also expires a summon, so the full prompt returns with no event. Group and task sessions have one prompt.
- The other variant means close and resume from disk, only when nothing would be cut (`variantSwitchBlocker`). Not `retireWhenIdle`: it waits for the queue to empty and would let the waiting turn run on the old prompt. Background work is never stopped for it. Each reload misses the prompt cache for the whole conversation.
- When it cannot close, a preferred turn runs as it is. A required one waits at the head of the queue up to `PROMPT_VARIANT_SWITCH_WAIT_MS`, then is refused with no model call: one fixed line to the group, a notice to the owner.
- Shared is passed with `snapshot: false`, or the resume would send the recorded full prompt. `fullPromptContext` keeps what the full one showed, so changes made meanwhile are told later. A shared session takes no memory note.
- A steer never reloads: a group's message is kept out of a turn running on the full prompt at ingress (`steerNeedsSharedPrompt`) and again at injection (`SteerDeclinedError`: re-queued as its own turn, record and inbox id kept).
