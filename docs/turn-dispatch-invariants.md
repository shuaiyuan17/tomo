# Turn dispatch: state and invariants

What the turn path keeps true from the moment a turn is dispatched to a live session until its request ends: `LiveSessionManager` (`src/agent/live-session-manager.ts`: `runWithRetry`, `dispatchTurn`, `dispatchTurnOnce`, `sessionForTurn`, `runTurnOnSession`), `LiveSession` (`src/agent/live-session.ts`), and the part of `TurnRunner` (`src/agent/turn-runner.ts`) that reads their answer. Also the stretch a forced compaction picks (`selectOldestStretch`, `src/lcm/force-compact.ts`). Where the code keeps each invariant, which test would notice if it stopped, and what the owner would see if it broke. Written from the code as it is; when the two disagree, the code is right and this file needs a fix.

Ingress (admission, the durable inbox, the per-key queue, the decision to steer) is upstream of this file: `src/agent/AGENTS.md`.

## Where the state lives

None of it is persisted: after a restart, the durable inbox and the session registry are all that is left.

- **The manager** (per key): `liveSessions` (the session, kept in the map while its child exits), `liveSessionCreates` (a build in progress, shared by every turn that asks), `dispatches` (one token per turn in flight, `{ interrupted }`, set by `/rewind`, `/new` and a forced compaction's interrupt), `sessionHolds` (rewind and forced-compaction holds), `closing`, `stopping` (shutdown began).
- **The session** (per CLI): `currentRequest` (the turn's owner), `turnClaim` (the lock a turn takes in `acquireTurn`), `mergedRequests` and `pendingSteers` (steers that joined, or wait to run next), `promotedSteerText`, `stopRequestedFor`, the held partial reply, the inactivity timer.
- **The request** (`TurnRequest`, per turn): its promise, `onBlock` (the sink), the hand-off hooks (`onPromptHandedOff`, `onSteerHandedOff`, `onJoined`), `ReplyContext` (`stopped`, `joinedFailure`, …).

## Await points

Where another task can run in the middle of a turn. The harness has a named gate at each (`tests/helpers/scripted-sdk.ts`, `turn-harness.ts`).

| Where | Await | Gate |
|---|---|---|
| `createLiveSession` | external MCP servers built | `build.mcp` |
| `createLiveSession` | usage baseline read (resume) | `build.baseline` |
| `dispatchTurnOnce` | the shared build (`liveSessionCreates`) | `build.mcp` held for a second turn |
| `dispatchTurnOnce` | `mcp.beforeTurn` (the CLI's MCP status) and `skills.preTurn`, for a fresh turn on an idle session | `sdk.mcpStatus` |
| `LiveSession.acquireTurn` | the previous turn on the session (claim lock) | any gate in the earlier turn |
| `LiveSession` message generator | the CLI pulling the prompt (the hand-off) | `sdk.pull` |
| `consumeEvents` | each SDK frame | `gate` steps in a script |
| `deliverCompletedBlock` | the channel taking a block (bounded 60 s) | `sink.block` |
| `handleResult` | context usage read after the result | `sdk.contextUsage` |
| `LiveSession.stop` | the CLI's answer to the soft interrupt (bounded 5 s) | `sdk.interrupt` |
| `LiveSession.close` | the child exiting | `sdk.childExit` |
| retry | the second build, after a session error | `build.mcp` armed again |

## Invariants

Tests: **F** `tests/turn-dispatch-faults.test.ts`, **G** `tests/turn-dispatch-gates.test.ts` (six actions at six points), **St** `tests/turn-dispatch-steer.test.ts`, **I** `tests/turn-dispatch-interleavings.test.ts` (every order of a turn's gates with sets of actions), **M** `tests/turn-dispatch-model.test.ts` (random sequences), **S** `tests/force-compact-stretch-model.test.ts`. Older unit tests are named by file.

### Ending and delivery

| # | Invariant | Kept by | Tests | If it broke |
|---|---|---|---|---|
| B1 | Every request ends exactly once (resolves or rejects), and each completed block is handed to its sink at most once, in order. A block cut off by an interrupt or a broken stream ships once, with the cut-off mark. A block whose delivery outlives 60 s is abandoned and the turn goes on. | `LiveSession.shipBlock` / `deliverCompletedBlock` (ordered chain, `DELIVERY_TIMEOUT_MS`), the held partial in `handleResult` and `interrupt` | F "turn endings", "delivery budget"; G every row; I, M (`pending:`, `twice:`); `per-block-delivery`, `live-session` | A message that never gets an answer (the inbox row stays open, cron never settles), or the same text sent twice. |
| B2 | A block is shipped only by the request that owns the turn when it closes, never by a steer that merged into it or a request that ended. | `currentRequest`, the merged/pending steer lists in `handleResult` | St "merged"; I, M (`two-owners:`, `foreign-reply:`) | One chat's reply shown as the answer to another message. |
| A1 | A result that names no request of ours (a CLI-started turn: a background task's report) does not end our turn. | `attributeResult` (`user_message_uuids`, origin) | F "names no request of ours"; `live-session` | The owner's turn ends early with someone else's text, or a reply is lost. |

### Retry

| # | Invariant | Kept by | Tests | If it broke |
|---|---|---|---|---|
| R1 | A session error (the CLI exited, the stream ended, "Session is closed", no conversation found on resume) before anything shipped is retried exactly once, on a new session that resumes the same conversation (a missing conversation drops the link first). The retry always sends the prompt as a turn of its own, even for a steer. | the catch chain in `dispatchTurnOnce`, `isRecoverableSessionError` | F "the retry policy", "crash during MCP read"; G crash row; I, M | A turn lost to a CLI crash the owner never sees, or retried forever. |
| R2 | A turn that ended on its own (an error result, a budget or max-turns result, an API error frame, a thrown non-session error) is not retried: its tools may have run. An error result is recorded as a failed turn; "Prompt is too long" as such; an auth refusal before any work is sent once more on the same session, once. | `SdkResultError` rethrow in `dispatchTurnOnce`; `handleResult` (`resendAfterAuthFailure`) | F "a turn's own ending" | Tools run twice (a message sent twice, a file written twice). |
| R3 | Nothing is retried once something shipped: a block delivered, a web steer joined or handed to the CLI. | `hasShipped` (`TurnRunner`: `joined \|\| handedOff \|\| sink.hasShipped`), checked before the retry | F "after a block shipped"; St "a web steer the dead CLI had taken" | The owner sees the start of a reply twice, or a web steer answered twice. |
| R4 | The inactivity timeout fails the turn, closes the CLI and keeps the link, so the next turn resumes. It does not run while a block is being delivered. | `QUERY_TIMEOUT` → `closeTimedOut`; the timer suspended in `deliverCompletedBlock` | F "inactivity timeout" (two) | A slow channel kills a healthy turn; a hung turn holds the key forever. |

### Shutdown

| # | Invariant | Kept by | Tests | If it broke |
|---|---|---|---|---|
| X1 | During shutdown a turn whose prompt no CLI took is refused (`SHUTDOWN_NOT_PROCESSED`: the inbox keeps the message, cron leaves the job due); one a CLI took is cut short (`onShutdownInterrupted`: never re-run, the owner is told). | `refuseForShutdown` / `cutShortByShutdown` in `runWithRetry` and `dispatchTurnOnce` | F "shutdown during build", "admitted after stop", "build.baseline", "retry's rebuild" (both); **broken on one path: finding F1** (F, I) | A cron run the model never saw recorded as interrupted and never re-run; or one it ran, re-run after the restart. |
| X2 | Shutdown waits for a turn cut short to flush what it already delivered, then closes every CLI. | `stop()`, the request's `flushOnShutdown` | F "shutdown waits"; `shutdown-block-flush`, `shutdown-bounds` | A reply half in the transcript; an orphaned CLI child after exit. |

### Interrupt, rewind, `/new`, Stop

| # | Invariant | Kept by | Tests | If it broke |
|---|---|---|---|---|
| I1 | `/rewind`, `/new` and a forced compaction's interrupt end the turn and every steer riding on it with `TurnInterruptedError`, at any await point, and it is never retried. `/rewind` and `/new` discard the session (even one mid-build) and call `onRewound`, so the inbox settles the message as rewound; a forced compaction's interrupt does not. | `dispatches` tokens (`token.interrupted`), `suspendForRewind`, `closeForNewSession`, the build re-check in `createLiveSession` | F "rewind during build", "/new during build", "rewind during MCP read"; G rewind and new rows; St "a /rewind ends the turn and every steer"; I, M | A rewound conversation answers the message the owner took back; `/new` runs the old turn on the new conversation. |
| P1 | Stop (the soft interrupt) keeps the session; the turn resolves marked stopped, with what shipped. A stop the CLI does not answer in 5 s becomes the hard interrupt. | `LiveSession.stop`, `stopRequestedFor` read in `handleResult` | G stop row (four points); St "pending when the owner stops"; I, M; `stop-command`. **Gaps: finding F3, ambiguity Q1** | A cron run stopped by the owner settled as `ok`; Stop that silently does nothing. |

### Steering

| # | Invariant | Kept by | Tests | If it broke |
|---|---|---|---|---|
| ST1 | A steer reaches exactly one CLI turn: merged into the running one (resolves `STEER_MERGED`, answered by that turn) or run as the next turn of its own (several waiting run as one batch, the first owning it). On an idle session a steer is a send. | `LiveSession.steer`, `matchSteerEchoes`, promotion in `handleResult` | St "a steer against each state of the turn"; I, M. **Broken after a crash: finding F2** | A follow-up answered twice, or never. |
| ST2 | A steer merged into a turn that then fails: a chat steer resolves merged with the failure on its `ReplyContext.joinedFailure`, a web steer is failed with the turn's error. | `handleResult` (merged requests) | St "merged into a turn that then fails" | A web steer shows success for an answer that never came; a chat steer reports an error twice. |
| ST3 | A steer the session must not take (`refusesSteer`; a web steer into a non-interactive turn; one needing the other prompt variant) is declined before anything reaches the CLI, and no turn ending is recorded for it. | `SteerDeclinedError` in `dispatchTurnOnce` and `LiveSession.steer` | St "refused by the session's steering rule", "not interactive" | A steer injected into a group's routed turn; a phantom turn ending. |

### Sessions

| # | Invariant | Kept by | Tests | If it broke |
|---|---|---|---|---|
| S1 | One key, one live session, one turn running on it at a time; turns that ask for a key's session while it is built share one build. Turns reach the CLI in the order they were dispatched. | `liveSessionCreates`, `acquireTurn` claim lock | F "share one build"; I, M (`concurrent-turns`). **Order broken across a shared build: finding F4** | Two CLIs writing one transcript; turns answered out of order. |
| S2 | A session replaced under a turn (prompt retired, a compact rewrote the file, the group's tools changed) is closed only between turns: a compact trigger reloads at the turn's end, and waits while a steer promoted from it still runs. A retirement during a build discards the session and the turn runs on a fresh build. | `reloadDueBeforeTurn`, `recordTurnCompletion`, `promptRetirement`, `publishOrDiscard` | F "retirement during the build", "reloads the session at the turn's end", "reload waits while a steer"; G retire row; I | A turn cut by its own compaction; a stale prompt or tool list used after a change. |

### Compaction around a turn

| # | Invariant | Kept by | Tests | If it broke |
|---|---|---|---|---|
| C1 | A forced compaction holds the key: turns sent meanwhile wait for the hold. It waits for the running turn (bounded 5 min, then interrupts it, I1) and for the child to exit before it hands back the SDK id; if the child does not exit in time it rewrites nothing, and the key stays closed until it does. | `holdForForceCompact`, `quiesceForForceCompact` | F "forced compaction" (three); `agent-force-compact`, `force-compactor` | The transcript rewritten under a live writer: a corrupt chain. |
| C2 | A compact reservation (rollups, `/compact`) is refused while a background task runs or its report is owed, and never refuses because a turn is running. | `reserveCompact` (`compact-reservations.ts`) | F "a compact reservation is refused"; `live-session-manager` | A task's report lost to a compaction that rewrote the turn it belongs to. |

### The stretch a forced compaction summarizes

Checked over generated transcripts against an active chain the test computes itself (S). Each holds for every stretch returned; `null` is always allowed.

| # | Invariant | Kept by | Tests | If it broke |
|---|---|---|---|---|
| FC1 | It is on the active chain, after the newest compact boundary; abandoned branches take no part. | `activeChain` | S | The rewrite removes what the CLI does not load, and keeps what it does. |
| FC2 | It holds raw records only (no summary block) and ends before the fresh tail. | `selectRunFrom` (stops at a block), `globalFreshTailStartIdx` | S | The newest turns or an earlier summary summarized away. |
| FC3 | It is contiguous in the file: no chain record inside its span is left out. | the span check in `selectRunFrom` | S | `compactSessionChecked` removes a record the summary never read. |
| FC4 | It opens a turn, and the cut after it orphans no tool result and splits no assistant message. | `badCut`, the start check in `selectRunFrom` | S; `force-compact` | The CLI refuses the transcript (tool result without its call). |
| FC5 | It is one local day within the input budget (the first record always fits), unless it is one unit that cannot be cut anywhere inside (a tool round, a split message), which is then taken whole: the budget and the day are soft only there. | the budget loop and the forward extension in `selectRunFrom` | S | A summary call over its input limit, or a stretch that never fits and blocks compaction. |
| FC6 | "Whole day" only when no raw record of that day on the chain stays outside it. | `wholeDay` | S | A daily block tagged whole that a later rollup trusts as complete. |

## Findings: current behaviour that breaks an invariant

Each is pinned by a test that asserts what the code does today, with a comment naming the invariant it breaks, so a fix turns that test red on purpose.

- **F1 (X1).** A turn whose prompt no CLI took is reported cut short, not refused, when shutdown closes its session under it: while it waits in `acquireTurn` behind another turn (one the CLI started itself, a promoted steer), or in the pre-turn MCP read. The first attempt's catch in `dispatchTurnOnce` turns any "closed" during shutdown into `cutShortByShutdown` without asking whether the prompt was handed off; the retry path asks. The guard for this state ("session built after stop() began") runs before the pre-turn MCP and skills awaits, not after them, and not for a turn waiting in `acquireTurn`. A cron run then is recorded as interrupted and never re-run, a group's deferred turn row is dropped. The inbox is not affected (an untaken row stays `received`). Tests: F "shutdown during the pre-turn MCP read", "shutdown while a turn waits behind a turn the CLI started itself"; I "a second turn waiting on the session, a steer and shutdown".
- **F2 (ST1).** A chat steer the CLI had echoed into its turn (the model read it) is run again as a turn of its own if the CLI then dies with nothing shipped: a chat steer has no hand-off record (TurnRunner's join hooks are for web steers), so `hasShipped` is false and R1 retries it. Tests: St "a chat steer the dead CLI had echoed"; I (crash scenarios).
- **F3 (P1).** Stop pressed after the result arrived but before the turn resolved (the context-usage read) returns true, yet the turn resolves as finished, not stopped; `stopRequestedFor` is left pointing at the finished request. `handleResult` read the stop flag before its await. Low impact. Test: G stop row "while the result is being processed".
- **F4 (S1).** Turns that wait on one session build resume in the reverse of their dispatch order: the one that started the build awaits `startCreate`'s wrapper, a joiner awaits the build itself and resumes a microtask earlier, so it claims the session first. The agent's per-key queue keeps two plain turns from meeting here; a pending steer retried after a crash does meet it, and runs before the turn it followed. Tests: F "share one build"; St "still in the CLI's queue".

## Questions the code leaves open

- **Q1.** Stop pressed before the CLI pulled the prompt: the soft interrupt finds no turn, the CLI then runs the whole turn, and the turn is marked stopped while its reply ships. The harness's fake answers an interrupt with no turn by doing nothing; what the real CLI does there is assumed, not observed. G pins the current behaviour.
- **Q2.** A turn whose prompt was handed off and whose tools ran, but which shipped nothing before the CLI died, is run again whole (R1): the prompt reaches the model twice and its tools may run twice. `isRecoverableSessionError`'s comment accepts this; X1's wording ("never re-run" once taken) does not apply to a crash, only to shutdown.
- **Q3.** The forward extension over a tool round (FC5) may cross a day boundary when a tool round spans midnight; the block is then tagged by the first record's day.

## The harness

`tests/helpers/scripted-sdk.ts` replaces the Agent SDK's `query()` with a scripted CLI: per-turn scripts (blocks, thinking, tool rounds, echoes of queued messages, API error frames, results of each subtype, a thrown error, an exit, a stream end, a hang, a raw event), named gates at every await point above, a crash at any moment, a CLI-started turn, and an interrupt and close that can be held or refused. `tests/helpers/turn-harness.ts` builds the real `LiveSessionManager` and real `LiveSession`s over it with the rest of the dependencies faked, records each request's hand-offs, blocks and outcome, and checks the invariants above. `tests/helpers/interleavings.ts` runs every order of a turn's gates with a set of actions (or a seeded sample, seed in the failure message) and reports violations by code.

What it cannot inject: the CLI's own behaviour where the harness assumes it (Q1; how a real CLI batches queued messages and echoes them, which the fake models after observed transcripts); timing inside the SDK's transport; OpenCode (the second runtime); a real channel's delivery; the agent's ingress (the per-key queue and the steer decision), which these tests call around. Everything runs on a fake clock, so a test never sleeps.

## What is not covered

- `subscriptionProfiles` failover inside `sessionForTurn`, and the prompt-variant switch wait (`SharedPromptUnavailableError`): covered by `subscription-profiles` and `live-session-manager` with a fake session, not on the real session.
- OpenCode's dispatch (`refuseForeignTurn`).
- The model test does not reach F2: its window (an echo and a crash between two gates of one turn) is narrow; the interleaving test reaches it.
