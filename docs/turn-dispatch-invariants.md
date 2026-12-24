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

Tests: **F** `tests/turn-dispatch-faults.test.ts`, **G** `tests/turn-dispatch-gates.test.ts` (six actions at six points), **St** `tests/turn-dispatch-steer.test.ts`, **I** `tests/turn-dispatch-interleavings.test.ts`, **M** `tests/turn-dispatch-model.test.ts` (random sequences, exactly `FC_RUNS` runs), **S** `tests/force-compact-stretch-model.test.ts`, **K** `tests/turn-harness-checkers.test.ts` (each checker rejects a hand-built bad trace). Older unit tests are named by file. A code in backticks is the `checkTrace` violation code that reports a break (tests/helpers/turn-harness.ts).

**I** enumerates exactly this: one running turn held at seven gates, released in this order: the CLI's pull of the prompt (`sdk.pull`), script gates `g1` (before the first block), `sink.block` (the first block's delivery), `g2`, `g3` (after a tool round that takes steers in), `g4` (before the result), and the context read after the result (`sdk.contextUsage`); with three or four actions placed in every position. Three actions make 720 schedules, four 7920; each scenario runs a sample of `TURN_LIMIT` (240) drawn with `TURN_SEED`, both printed on a failure (`TURN_LIMIT=8000` runs them all). The build gates, the pre-turn MCP read, the interrupt's answer and the child's exit are not interleaved there; F and G hold them one at a time.

Where a finding contradicts an invariant, the row says which.

### Ending and delivery

| # | Invariant | Kept by | Tests | If it broke |
|---|---|---|---|---|
| B1 | Every request ends exactly once (resolves or rejects), and each completed block is handed to its sink at most once, in order. A block cut off by an interrupt or a broken stream ships once, with the cut-off mark. A block whose delivery outlives 60 s is abandoned and the turn goes on. | `LiveSession.shipBlock` / `deliverCompletedBlock` (ordered chain, `DELIVERY_TIMEOUT_MS`), the held partial in `handleResult` and `interrupt` | F "turn endings", "delivery budget"; G every row; I, M (`pending:`, `twice:`); K; `per-block-delivery`, `live-session` | A message that never gets an answer (the inbox row stays open, cron never settles), or the same text sent twice. |
| B2 | A block reaches only the request that owns the CLI turn that produced it (the turn's first message is that request's), never a steer merged into it, another request, or a request that had already ended; a request resolves only with text from its own turns. | `currentRequest`, the merged/pending steer lists in `handleResult` | F "a turn the CLI starts on its own … delivers its block to no request"; St "merged"; I, M (`foreign-block:`, `late-block:`, `foreign-reply:`, `two-owners:`: the fake records which CLI turn produced each block); K | One chat's reply shown as the answer to another message. |
| A1 | A result that names no request of ours (a CLI-started turn: a background task's report) does not end our turn; a zeroed result (no uuids, no turns) ends it as failed. | `attributeResult` (`user_message_uuids`, origin) | F "names no request of ours", "a zeroed error result"; `live-session` | The owner's turn ends early with someone else's text, or a reply is lost. |

### Retry

| # | Invariant | Kept by | Tests | If it broke |
|---|---|---|---|---|
| R1 | A session error (the CLI exited, the stream ended, "Session is closed", no conversation found on resume) before anything shipped is retried exactly once, on a new session that resumes the same conversation (a missing conversation drops the link first). The retry always sends the prompt as a turn of its own, even for a steer. A message reaches the model in a second CLI turn only this way (`rerun:`, `steer-rerun:`). **Contradicted by F6** (a CLI killed by a signal is not retried). | the catch chain in `dispatchTurnOnce`, `isRecoverableSessionError` | F "the retry policy" (it asserts the retry is prepared, opened with the first CLI's id and read through the resume baseline), "a session error on the retry too … exactly one retry", "crash during MCP read"; G crash row; I, M; K | A turn lost to a CLI crash the owner never sees, or retried forever. |
| R2 | A turn that ended on its own (an error result, a budget or max-turns result, an API error frame, a thrown non-session error) is not retried: its tools may have run. An error result is recorded as a failed turn; "Prompt is too long" as such; an auth refusal before any work is sent once more on the same session, once. | `SdkResultError` rethrow in `dispatchTurnOnce`; `handleResult` (`resendAfterAuthFailure`) | F "a turn's own ending" | Tools run twice (a message sent twice, a file written twice). |
| R3 | Nothing is retried once something shipped: a block delivered, a web steer joined or handed to the CLI. Held per request, not per CLI turn: a chat steer merged into a turn that shipped has shipped nothing of its own. **Contradicted by F2.** | `hasShipped` (`TurnRunner`: `joined \|\| handedOff \|\| sink.hasShipped`), checked before the retry | F "after a block shipped"; St "a web steer the dead CLI had taken" | The owner sees the start of a reply twice, or a web steer answered twice. |
| R4 | The inactivity timeout fails the turn, closes the CLI and keeps the link, so the next turn resumes. It does not run while a block is being delivered. | `QUERY_TIMEOUT` → `closeTimedOut`; the timer suspended in `deliverCompletedBlock` | F "inactivity timeout fails the turn", "does not run while a block is being delivered" (a 20 s window crossed twice while a delivery is held); `per-block-delivery` "inactivity accounting is suspended" | A slow channel kills a healthy turn; a hung turn holds the key forever. |

### Shutdown

| # | Invariant | Kept by | Tests | If it broke |
|---|---|---|---|---|
| X1 | During shutdown a turn whose prompt no CLI took is refused (`SHUTDOWN_NOT_PROCESSED`: the inbox keeps the message, cron leaves the job due, a group's deferred turn row is kept); one a CLI took is cut short (`onShutdownInterrupted`: never re-run, the owner is told). It holds wherever the close meets the turn: while it waits in `acquireTurn`, during the pre-turn MCP and skills reads, before the CLI pulls the prompt, on the retry. | `refuseForShutdown` / `cutShortByShutdown` in `runWithRetry` and `dispatchTurnOnce`; for a session closed under the turn, one decision on the hand-off for the first attempt and the retry (`endClosedByShutdown`) | F "shutdown during build", "admitted after stop", "build.baseline", "retry's rebuild" (both), "during the pre-turn MCP read", "waits behind a turn the CLI started itself", "waits behind a steer promoted to run next"; G shutdown row; I (reaches `shape:refused-untaken`), M (`cut-short-untaken:`, `refused-taken:`); `cron-interrupted-turn` "a cron run shutdown refuses after the session took it", `deferred-group-turns` "shutdown closing the session before the CLI took its prompt" | A cron run the model never saw recorded as interrupted and never re-run; or one it ran, re-run after the restart. |
| X2 | Shutdown waits for a turn cut short to flush what it already delivered, then closes every CLI. | `stop()`, the request's `flushOnShutdown` | F "shutdown waits"; `shutdown-block-flush`, `shutdown-bounds` | A reply half in the transcript; an orphaned CLI child after exit. |

### Interrupt, rewind, `/new`, Stop

| # | Invariant | Kept by | Tests | If it broke |
|---|---|---|---|---|
| I1 | `/rewind`, `/new` and a forced compaction's interrupt end the turn and every steer riding on it with `TurnInterruptedError`, at any await point, and it is never retried. `/rewind` and `/new` discard the session (even one mid-build) and call `onRewound`, so the inbox settles the message as rewound; a forced compaction's interrupt does not. | `dispatches` tokens (`token.interrupted`), `suspendForRewind`, `closeForNewSession`, the build re-check in `createLiveSession` | F "rewind during build", "/new during build", "rewind during MCP read"; G rewind and new rows; St "a /rewind ends the turn and every steer"; I, M | A rewound conversation answers the message the owner took back; `/new` runs the old turn on the new conversation. |
| P1 | Stop (the soft interrupt) that answers true ends the turn it was pressed on, and only that turn: it keeps the session and resolves marked stopped, with what shipped. A turn whose prompt the SDK has not pulled is taken back out of the input queue instead: the CLI never receives it, and it resolves stopped having run nothing (a steer queued behind it runs as the next turn of its own). Once the turn's result has arrived there is nothing left to stop: Stop answers false and sends no interrupt (the CLI may be running the next turn). A stop the CLI does not answer in 5 s becomes the hard interrupt; one it refuses answers false. | `LiveSession.stop`, `withdrawUnsentTurn` (decided on the hand-off itself: a message is handed off exactly when it leaves `inputQueue`), `resultArrived` (the uuids results named as they arrived, read ahead of the event loop, and the request whose result is being settled), `stopRequestedFor` read in `handleResult` | G stop row (all six points); St "pending when the owner stops"; F "a soft stop the CLI does not answer in 5 s", "a stop the CLI refuses", "in the same tick the CLI's pull is released", "after the hand-off is sent to the CLI as the interrupt", "a steer queued behind a prompt Stop took back", "not run by the retry when the CLI then dies"; St "Stop while the result is being processed" (three); F "Stop while an unstamped result is being settled"; `live-session` "a CLI that never takes the stop gets the hard stop"; I (reaches `shape:stop-before-pull`, `shape:stop-after-result`), M (`stop-unmarked:`, `stop-ran:`, `stop-after-result:`, `stop-hit-other:`); `stop-command`. **Contradicted by F8** | A cron run stopped by the owner settled as `ok`; Stop that silently does nothing; Stop that fails the next message instead. |

### Steering

| # | Invariant | Kept by | Tests | If it broke |
|---|---|---|---|---|
| ST1 | A steer reaches exactly one CLI turn: merged into the running one (resolves `STEER_MERGED`, answered by that turn) or run as the next turn of its own (several waiting run as one batch, the first owning it). On an idle session a steer is a send. | `LiveSession.steer`, `matchSteerEchoes`, promotion in `handleResult` | St "a steer against each state of the turn", "an echo carrying a task-notification origin"; I, M (`merged-untaken:`, `steer-rerun:`). **Contradicted by F2 and F7** | A follow-up answered twice, or never. |
| ST2 | A steer merged into a turn that then fails: a chat steer resolves merged with the failure on its `ReplyContext.joinedFailure`, a web steer is failed with the turn's error. | `handleResult` (merged requests) | St "merged into a turn that then fails" | A web steer shows success for an answer that never came; a chat steer reports an error twice. |
| ST3 | A steer the session must not take (`refusesSteer`; a web steer into a non-interactive turn; one needing the other prompt variant) is declined before anything reaches the CLI, and no turn ending is recorded for it. | `SteerDeclinedError` in `dispatchTurnOnce` and `LiveSession.steer` | St "refused by the session's steering rule", "not interactive" | A steer injected into a group's routed turn; a phantom turn ending. |

### Sessions

| # | Invariant | Kept by | Tests | If it broke |
|---|---|---|---|---|
| S1 | One key, one live session, one turn running on it at a time; turns that ask for a key's session while it is built share one build. Turns reach the CLI in the order they were dispatched. | `liveSessionCreates`, `acquireTurn` claim lock | F "share one build"; I, M (`concurrent-turns`, `order:`). **Contradicted by F4** (order across a shared build) | Two CLIs writing one transcript; turns answered out of order. |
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
| FC4 | It does not start on a tool result or in the middle of a split assistant message (what "opens a turn" is checked as), and the cut after it orphans no tool result and splits no assistant message. | `badCut`, the start check in `selectRunFrom` | S; `force-compact` | The CLI refuses the transcript (tool result without its call). |
| FC5 | It is one local day within the input budget (the first record always fits), unless it is one unit that cannot be cut anywhere inside (a tool round, a split message), which is then taken whole: the budget and the day are soft only there. | the budget loop and the forward extension in `selectRunFrom` | S | A summary call over its input limit, or a stretch that never fits and blocks compaction. |
| FC6 | "Whole day" only when no raw record of that day on the chain stays outside it. | `wholeDay` | S | A daily block tagged whole that a later rollup trusts as complete. |

## Findings: current behaviour that breaks an invariant

Each is pinned by a test that asserts what the code does today, with a comment naming the invariant it breaks and an assertion message (`pinned("F2/ST1")`) saying to update this file and flip the test once it is fixed. The interleaving and model tests allow each finding only by its exact code, given only for its exact shape; the same symptom reached another way gets the generic code and fails.

- **F2 (ST1, R3), `F2:folded-chat-steer-rerun`.** A chat steer the CLI had folded into another request's turn (the model read it) is run again as a turn of its own when a session error then ends that turn, whether or not the turn had shipped: R3 is held per request, and a chat steer has no hand-off record (TurnRunner's join hooks are for web steers), so its `hasShipped` is false and R1 retries it while the turn it rode on, which shipped, is not retried. The comment on `hasShipped` in `TurnRunner` ("Handed off counts as shipped: the manager must not re-run (or re-send) input the SDK may already be acting on", turn-runner.ts near the `hasShipped` line) promises more than the code does: `handedOff` is set only by a web steer's hooks; a chat steer, and a plain prompt the CLI pulled (`promptTaken`), are not counted. Tests: St "a chat steer the dead CLI had echoed", "a chat steer merged into a turn that had already shipped"; I.
- **F4 (S1), `F4:build-order`.** Turns that wait on one session build resume in the reverse of their dispatch order: the one that started the build awaits `startCreate`'s wrapper, a joiner awaits the build itself and resumes a microtask earlier, so it claims the session first. The agent's per-key queue keeps two plain turns from meeting here; a pending steer retried after a crash does meet it, and runs before the turn it followed. Tests: F "share one build"; St "still in the CLI's queue"; I.
- **F6 (R1), `F6:signal-not-retried`.** A CLI killed by a signal before anything shipped is not retried: the SDK reports "Claude Code process terminated by signal SIGKILL" (`getProcessExitError` in the bundled sdk.mjs), and `isRecoverableSessionError` (live-session-manager.ts) matches only "process exited", "session closed" and "No conversation found". The turn fails with the signal text. Tests: F "a CLI killed by a signal" (two).
- **F7 (ST1).** A steer the CLI folded into the running turn without an echo the session can match (a lost replay frame, or an echo whose text differs from what was sent) stays pending: the session promotes it to run next and waits for a turn the CLI will never start, until the inactivity timeout fails it ("Query timed out") and closes the CLI. With steering off the CLI sends no echoes at all, but ingress never steers then (`config.steering` gates the web path and the batcher). Whether a real CLI loses or rewrites an echo is not known; the session's dependence on it is what is pinned. Tests: St "a steer whose echo does not come back as sent".
- **F8 (P1).** Stop pressed after the SDK pulled the prompt but before the CLI started the turn for it: the message is the SDK's, so it is not taken back, and the interrupt reaches a CLI with no turn running; a message the CLI holds unrun survives a plain interrupt (`SDKControlInterruptResponse.still_queued`, except the latch on a session's first command), so the turn runs to its end, labelled stopped. Stop does not read the interrupt's answer, nor ask to cancel what it lists (`cancel_queued`, `cancel_async_message`). The window is a few microtasks in the fake; how long it is in a real CLI is not measured, and neither I nor M opens it. Tests: F "Stop pressed after the pull but before the CLI starts the turn" (`stop-ran:`).

## Findings fixed

Each now holds as its invariant says; the tests that pinned it assert the invariant, and the interleaving and model tests no longer allow its code. Numbers are kept so references stay unambiguous.

- **F1 (X1).** A turn whose prompt no CLI took was reported cut short, not refused, when shutdown closed its session under it (waiting in `acquireTurn`, in the pre-turn MCP read, before the pull): the first attempt's catch did not ask whether the prompt was handed off. The first attempt and the retry now share one decision (`endClosedByShutdown`). Tests: F "shutdown during the pre-turn MCP read refuses the turn", "shutdown while a turn waits behind a turn the CLI started itself refuses it", "… behind a steer promoted to run next refuses it"; G shutdown row "before the CLI takes the prompt"; I "a second turn waiting on the session, a steer and shutdown", "a steer, a crash and shutdown" (both reach `shape:refused-untaken`); K `refused-taken:`; at the consumers, `cron-interrupted-turn` (the job stays due and runs after the restart) and `deferred-group-turns` (the row is kept and runs after the restart).
- **F5 (P1).** Stop pressed before the SDK pulled the turn's prompt answered true but stopped nothing (the soft interrupt found no turn, and a message the SDK has not seen is not stopped by one); the turn ran to its end labelled stopped, and if the CLI then died, the retry ran it unlabelled. `LiveSession.stop` now takes such a message back out of the input queue (`withdrawUnsentTurn`) and settles the turn stopped, so nothing is left to run or retry. Tests: G stop row "before the CLI takes the prompt" (no CLI turn, no interrupt, resolves `NO_REPLY` stopped); F "in the same tick the CLI's pull is released" and "after the hand-off is sent to the CLI as the interrupt" (the two sides of the hand-off), "a steer queued behind a prompt Stop took back runs as the next turn", "not run by the retry when the CLI then dies"; I (four scenarios reach `shape:stop-before-pull`); K `stop-ran:` and a `stop-unmarked:` before the pull.
- **F3 (P1).** Stop pressed after a turn's result arrived but before the turn resolved answered true, the turn resolved as finished (or, with the result still behind a block's delivery, was labelled stopped though it had run whole), `stopRequestedFor` was left pointing at it, and the interrupt went to the CLI, by then running the next turn: a queued steer's, which failed with `SdkResultError`. `LiveSession.stop` now answers false once the request's result has arrived (`resultArrived`: a result naming its uuid seen as it arrives, or the request whose result `handleResult` is settling), sending nothing and recording nothing. False, not true: there is nothing left to stop and the reply has shipped whole; true would claim a stop that did not happen, and marking the finished turn stopped instead would have cron record a completed run as interrupted and a sub-session read it as interrupted. The web UI then says "Nothing was running to stop". Tests: St "Stop answers false and sends no interrupt" (during the context read), "the same while a block is still being delivered and the result waits behind it", "once the turn it was pressed on has resolved, Stop reaches the steer's turn"; F "Stop while an unstamped result is being settled"; G stop row "while the result is being processed"; I (four scenarios reach `shape:stop-after-result`); K `stop-after-result:`, `stop-hit-other:`.

## Questions the code leaves open

- **Q2.** A turn whose prompt was handed off and whose tools ran, but which shipped nothing before the CLI died, is run again whole (R1): the prompt reaches the model twice and its tools may run twice. `isRecoverableSessionError`'s comment accepts this, and the checkers allow it (a re-run after a session error); X1's wording ("never re-run" once taken) does not apply to a crash, only to shutdown. The `hasShipped` comment (F2) reads as if it did.
- **Q3.** The forward extension over a tool round (FC5) may cross a day boundary when a tool round spans midnight; the block is then tagged by the first record's day.
- **Q4.** Stop after the hand-off whose interrupt the CLI has not answered when it dies: the session error rejects the turn, R1 retries it on a new CLI, and it runs unstopped. In the fake the interrupt then answers, so Stop says true (`stop-unmarked:`); a real SDK most likely rejects a control request whose transport closed, and Stop answers false, P1's refused case. Not pinned, and neither I nor M holds the interrupt's answer.

## The harness

`tests/helpers/scripted-sdk.ts` replaces the Agent SDK's `query()` with a scripted CLI: per-turn scripts (blocks, thinking, tool rounds, echoes of queued messages and their variants, API error frames, results of each subtype and zeroed ones, a thrown error, an exit, a kill by signal, a stream end, a hang, a raw event), named gates at every await point above, a crash at any moment, a CLI-started turn, and an interrupt and close that can be held or refused. Each CLI reads the query options it is given (`resume`, `sessionId`, replays), opens its first turn with `system/init` after writing the turn's message to `<sdkSessionsDir>/<id>.jsonl` (so the manager links a new conversation at init and a retry resumes it), uses its own session id, and records which turn produced each block. `tests/helpers/turn-harness.ts` builds the real `LiveSessionManager` and real `LiveSession`s over it with the rest of the dependencies faked, records each request's hand-offs, blocks and outcome, each session opened (resume or planned id) and each Stop (what it landed on), gives each test its own SDK sessions dir, and checks the invariants above (`checkTrace`; K shows each check can fail). `tests/helpers/interleavings.ts` runs the schedules described under "Invariants".

Where the fake is not the CLI:

- The pull is taken as the hand-off. The SDK's `sendStream` may pull a message from the generator and never write it (the child gone); the session counts it handed off all the same.
- A script plays in one burst of microtasks unless a gate holds it: there is no time between frames.
- No background tasks: a `background_tasks_changed` frame or a CLI-started turn exists only when a script says so.
- How a real CLI batches queued messages and echoes them is modelled after observed transcripts, not read from the CLI; F7's variants are inventions to show the session's dependence on echoes.
- An interrupted turn's result is stamped with its uuids, as `sdk.d.ts` says for a turn that ran; only a zeroed result is unstamped.

`tests/helpers/agent-mocks.ts` (used by the Agent-level tests) is the other fake, and differs: it pulls lazily, waits 25 ms of real time for a message to fold in and echo, answers an interrupt with an unstamped result (an older producer), and reports one constant session id. It is authoritative for what the Agent does around a turn (ingress, delivery, commands, transcripts); this harness is authoritative for the manager and session's ordering, retry, shutdown and steering under faults and interleavings. They are not merged.

What it cannot inject: timing inside the SDK's transport; OpenCode (the second runtime); a real channel's delivery; the agent's ingress (the per-key queue and the steer decision), which these tests call around. Everything runs on a fake clock, so a test never sleeps.

## What is not covered

- `subscriptionProfiles` failover inside `sessionForTurn`, and the prompt-variant switch wait (`SharedPromptUnavailableError`): covered by `subscription-profiles` and `live-session-manager` with a fake session, not on the real session.
- OpenCode's dispatch (`refuseForeignTurn`).
- The model test is not shown to reach every finding (it allows them by exact code); the interleaving scenarios assert that F2 is reached, and that the states F1, F3 and F5 were about still are (`shape:` codes, which are never violations).
- A production mutation that adds no interrupt re-check after the pre-turn awaits (`if (token.interrupted)` after `skills.preTurn`) changes nothing observable: a rewind or `/new` there has closed the session, so the send that follows fails and the catch turns it into `TurnInterruptedError`.
