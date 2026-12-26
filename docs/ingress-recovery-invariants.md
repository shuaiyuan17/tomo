# Ingress and recovery: invariants

What the path from a channel's hand-off to that message's answered turn keeps true across process death: `InboundDispatcher.enqueueMessage` (admission, the durable inbox, custody), `InboundQueue` and `InboundBatcher` (per-key order, batches, steers, the shutdown sweep), `InboundTurns` (the transcript entry, the turn), `DurableInbox` (`src/agent/durable-inbox.ts`: the `inbox` table in `data/tomo.db`), `InboxReplay` (`src/agent/inbound-replay.ts`) and `Agent.start` / `Agent.stop`. Where the code keeps each invariant, which test holds it, and what the owner sees when it breaks. Written from the code; when the two disagree, the code is right and this file needs a fix.

What happens inside a turn once it is dispatched is `docs/turn-dispatch-invariants.md`; this file stops at the hand-off to the CLI and picks up again at the turn's end.

## The harness

`tests/helpers/ingress-harness.ts` runs the real Agent (real SQLite, real modules) on a temp home with three things faked: the CLI (`scripted-sdk.ts`), the channels, and the clock. Each **world** is one daemon process: its own `Agent`, channels, and database connection. A **kill** is that process's death, synchronous, at a named point: its connection closes (an open transaction rolls back), its CLIs freeze (`FakeQuery.freeze`: no frame, pull or transcript line again), its channels go deaf and mute, its timers are dropped, and its file-writing parts throw. The next world reopens everything from disk and runs the real recovery.

The channels' custody outlives every world (`Source`): which messages the provider still holds and which it was told were taken. imsg acknowledges only after a hand-off that resolved true and redelivers what it was not told it took; Telegram confirms whatever the handler did.

**Points** are every place the path makes durable state or talks to the outside: each inbox write (through `DurableInbox`'s `fault` seam, inside its transaction, and after each statement of a write that spans several rows), each transcript append and pending-notes write, each acknowledgement, each delivery, each prompt a CLI takes. `tests/helpers/ingress-runner.ts` runs a scenario once to record them, then once per point killing the process just before it (`enumerateCrashes`), or failing it (`enumerateFaults`: SQLite I/O error, `SQLITE_BUSY`, disk full, `ENOSPC`, a lost acknowledgement, a delivery that throws, a CLI that dies). Every point is run; `INGRESS_CRASH_DEPTH=2` also kills the recovery process at each of its own points. Each run then recovers (restart if dead, settle, clean stop and start, settle) and `tests/helpers/ingress-checker.ts` checks the whole trace, naming each violation with a stable code.

| Code | Meaning |
|---|---|
| `lost:<id>` | Neither answered, nor told to its session, nor recorded as not processed, nor cancelled by the owner |
| `waiting:<id>` | Told only in a pending note that no turn has read: nobody has answered, or been asked to |
| `twice:<id>`, `rerun:<id>` | Taken by two CLI turns, in one process or across a restart (a retry after the CLI itself died is allowed) |
| `order:<a>:<b>` | On one key, `b` reached the model before `a`, which arrived first |
| `acked-undurable:<id>` | imsg was told it was taken while no inbox row held it |
| `acked-undurable-untold:<id>` | The same for Telegram, and the owner was not told |
| `stored-unadmitted:<id>` | Something of a refused sender is on disk or in a prompt |
| `audience:<id>`, `audience-prompt:<id>` | Run on another session than it was admitted to, or a group's message on the owner's prompt |
| `stuck:<id>:<status>` | An inbox row still open once recovery has run and the process is idle |
| `transcript-twice:<id>` | Its user entry is in the transcript twice |
| `late-note-misplaced:<id>`, `late-note-left:<key>` | The "answered late" note rode a turn of a message that was not replayed, or still waits once all is idle |
| `told-twice:<id>` | Told to its session as interrupted in two notes |
| `split:<ids>` | Messages one prompt carried (a batch) found in different row states by the next start |
| `nondeterministic:…`, `unhandled:…` | A crash run reached another point than its dry run; an unhandled rejection |

## Invariants

| Id | Invariant | Where the code holds it | Test |
|---|---|---|---|
| IR1 | An admitted message is answered at most once, and at least once (told to its session counts, short of the owner stopping it), across any crash or restart | dedup id (`DurableInbox.idFor`), `received` replayed / `started` noted (`InboxReplay.replayInbox`), the note and the done mark in one transaction (`queueNotesWith`) | `ingress-ir1-crash-points`, `ingress-faults`, `ingress-interleavings` |
| IR2 | Custody: a channel is told a message was taken only once its row is committed (Telegram: or the owner is told it is not); a message sent again is not run again while its dedup id lives | `enqueueMessage` (`InboxPersistError` for `redeliversUnacknowledged`, `custody.reportFault` otherwise), `DurableInbox.accept` (duplicate) | `ingress-ir2-custody` |
| IR3 | Per key, messages reach the model in the order they arrived, across a restart too | `SessionQueue`, the batcher, `pending()` by `received_at, seq` | `ingress-ir3-order` (F1) |
| IR4 | A row goes `received` → `started` → `done`, each by one write; none is left open once recovery has run, and nothing recovery queued for it outlives it | `accept`, `markStarted` (from `onPromptHandedOff`), `markDone` / `markDoneOrThrow`, `recordInboundItems` | `ingress-ir4-row-states` (F7), the `stuck:` and `late-note-left:` checks in every run |
| IR5 | Admission fails closed and comes before durability: nothing of a refused sender is stored or run | `enqueueMessage` (admission before `inbox.accept`), `OwnerRouter.isAllowed` | `ingress-ir5-admission` |
| IR6 | A replayed group message keeps its audience: the group's session and prompt; an interrupted group turn's note goes to the group's session | the row's `resolution` (replayed as stored), `replayInbox` (notes per `resolution.sessionKey`) | `ingress-ir6-audience` |
| IR7 | A folded message (a steer, a batch) ends with its turn: started when the CLI takes it, done when the turn ends; a crash between tells the session about all of them and runs none again | `processInboundItems` hooks, the deferred `markDone` for a steer | `ingress-ir7-folded` |
| IR8 | Nothing handed over once `Agent.stop` began is lost or run half | `closeIngestion` first, the batcher's `drainForShutdown`, `recordUnprocessedInbound` (pending rows left for replay), `LiveSessionManager.stop` | `ingress-ir8-shutdown` (F4, Q4) |
| IR9 | Synthetic work is not durable, on purpose: a cron or heartbeat turn has no inbox row and is not replayed; messages queued behind it are | `handleCronMessage` (no `inbox.accept`) | `ingress-ir9-ir11-synthetic-storage-attachments` |
| IR10 | Unreadable is not empty: a damaged database is left as it was and the owner told; an inbox table that cannot be read replays nothing and keeps its rows | `openInbox` (undefined on a throw), `DurableInbox.pending` (`[]` on a read error, rows kept) | `ingress-ir9-ir11-…` (IR10), `ingress-ir4-row-states`, `tests/durable-inbox.test.ts` |
| IR11 | What a replayed row references exists, or the replay says it does not | `restoreMessage` (`ATTACHMENT_NOT_RESTORED`) | `ingress-ir9-ir11-…` (IR11: F5, F6) |

## Write points

One owner message over iMessage, a turn that answers it, and the restarts around it: every durable write in order (the dry run of `ONE_IMESSAGE`), and what a crash just before each leaves. Every row was run.

| # | Point | Writes | A crash just before it leaves |
|---|---|---|---|
| 0 | `inbox.cleanStop` (start) | `takeCleanStop` deletes the clean-stop mark | The previous run's mark: the next start counts no replay |
| 1 | `inbox.accept` | the row, `received`, keyed by its dedup id | Nothing; the provider still has it (imsg not acknowledged, Telegram not confirmed) and delivers it at the next start |
| 2 | `transcript` (user) | the message's transcript entry | A `received` row: replayed whole, told as late; the redelivery is a duplicate |
| 3 | `inbox.recorded` | `userRecorded` / `recordedSeq` on the row | The entry without the mark: the replay writes it again (Q1) |
| 4 | `ack` | imsg's cursor (Telegram confirms at its next poll) | A recorded `received` row; the redelivery is a duplicate |
| 5 | `inbox.start` | `received` → `started`, in the hand-off's hook | A `received` row: replayed whole, told as late; a message that arrives while down is answered first (F1) |
| 6 | `pull` | the CLI takes the prompt (same hand-off as 5) | A `started` row: told as interrupted, not rerun; the note waits for the owner's next message (F3) |
| 7 | `send` | a reply block reaches the chat | The same (F3) |
| 8 | `transcript` (assistant) | the reply's transcript entry | A `started` row whose reply was delivered: told "your reply may be missing" (F3, Q4) |
| 9 | `inbox.done` | `started` → `done`; prune after commit | The same |
| 10 | `inbox.cleanStop` (stop) | the clean-stop mark, only when the inbound shutdown steps all worked | A start that counts replays |

At recovery: an interrupted note and the row's done mark are one transaction (`notes` then `inbox.done` inside it); the replay counter (`inbox.replay`) is written before the replayed message is dispatched; a stale or given-up row's transcript record and its done mark follow one another (`recordInboundItems`), so a crash between rewrites the record (Q1's shape).

## Findings

Ranked by severity. Each is pinned in a test (`pinnedIngress("F…")`): when a fix makes the test fail, update this section and flip the test. Likelihoods are estimates for one active owner, not measurements.

### F1: a message sent while Tomo is down is answered before older ones still in the inbox

- **Sequence**: `m1` is accepted and `received` (queued behind a running turn, or the crash came between acceptance and its turn's start). Tomo stops (crash, or a clean stop with `m1` still queued). The owner sends `m2`. At start `Agent.start` snapshots the inbox, then starts the channels, which hand `m2` over live: its turn starts at once. Only then does `replayInbox` dispatch `m1`, which runs after `m2`, framed "arrived before Tomo restarted and is being answered late".
- **Owner sees**: the answer to the newer message first, then a late answer to the older one, which may contradict or repeat it ("are you there?" answered before the question it chased).
- **Likelihood**: moderate. Any restart while a message waits in its session's queue (steering off, a group turn ahead, a cron turn running), with a message sent during the downtime; `tomo restart` and updates while busy make it routine.
- **Fix** (S–M): dispatch the replayed `received` rows into their sessions' queues before the channels start (the snapshot is already taken then; the channel objects exist), or hold a key's live dispatch until its replayed rows are queued.
- **Tests**: `ingress-ir3-order` (both shapes), `order:` codes in `ingress-ir1-crash-points`.

### F3: a message whose turn a restart cut short waits, silently, for the owner's next message

- **Sequence**: the row is `started` (the CLI had the prompt) when the process dies, or when `tomo stop` cuts the turn. At start `replayInbox` writes an interrupted note to the session's pending notes and closes the row. Nothing runs: the note rides the next turn, which only the owner's next message (or a cron turn) starts.
- **Owner sees**: no answer, and no word, for as long as they do not write again. A reply already delivered is followed, at that next turn, by a note telling the model the reply "may be missing", which invites a repeat.
- **Likelihood**: high. Every crash mid-turn, and every clean stop or restart while a turn runs.
- **Fix** (M): after replay, start one turn per session with interrupted notes (a harness turn on the note alone; the model answers what is owed or says NO_REPLY), as the self-restart path already does with its reason file.
- **Tests**: `ingress-ir4-row-states`, `waiting:` codes in `ingress-ir1-crash-points`, `ingress-faults`, `ingress-interleavings`.

### F4: a hand-off that lands while `Agent.stop` waits for the channels starts a turn the stop then cuts

- **Sequence**: `stop()` closes ingestion, then awaits the channels' `quiesce`, which lets in-flight hand-offs finish. One that finishes now is accepted (durable, acknowledged) and dispatched; the live-session manager still admits turns (its gate shuts only in `LiveSessionManager.stop`, later), so a fresh CLI turn takes the prompt, and the stop closes it before Tomo reads the reply: `NO_REPLY` recorded, the row left `started`.
- **Owner sees**: no answer; after the restart the message is told as interrupted instead of replayed whole, and then waits as in F3.
- **Likelihood**: low. Needs a hand-off in flight as the stop begins (an attachment download, the iMessage settle window).
- **Fix** (S): once `state.stopping`, accept to the inbox but start no turn (the shutdown sweep already leaves `received` rows for replay); or close the manager's admission at `beginShutdown`.
- **Tests**: `ingress-ir8-shutdown`.

### F2: a message whose transcript entry cannot be written is left unanswered, and untold, until the next start

- **Sequence**: `appendInboundUser` throws (disk full, I/O error). The error leaves `InboundTurns` before the turn; `processInboundItems` leaves the row `received` for replay, on purpose (nothing consumed it). But nothing retries it before the next start and nothing tells the owner; later messages are answered.
- **Owner sees**: silence for that one message until Tomo next restarts, then a late answer, after the later ones (an F1-shaped order break).
- **Likelihood**: low (a write failure on the sessions directory while the database still writes).
- **Fix** (S): report through `InboxCustody.reportFault` (as an unsaved acceptance is) and run the turn without the entry, or end the item with an error reply so the owner knows.
- **Tests**: `ingress-faults` ("F2"), `order:` codes there.

### F7: an "answered late" note outlives the replay it was for, and frames the next new message as late

- **Sequence**: at start `replayInbox` queues "The next message arrived before Tomo restarted and is being answered late" on the session's pending notes, then dispatches the row. If the process dies before that turn starts (or the row is later given up, or recorded stale), the note stays; each further replay adds another. The next turn on the session, the owner's next new message, carries them.
- **Owner sees**: an answer to a fresh message that apologises for lateness, or treats it as old.
- **Likelihood**: low (a crash before the replayed message's turn starts; the given-up path always ends this way).
- **Fix** (S): put the late framing in the replayed item's own prompt instead of the session's notes, or drop a session's replay notes when its replayed rows are given up or recorded.
- **Tests**: `ingress-ir4-row-states` (the given-up test), the `late-note-left:` check.

### F5: the interrupted note names an attachment's file as if it were there

- **Sequence**: a message with a picture is `started` at the crash; the file under `media/` is gone by the start (cleanup, a moved home). `formatInterruptedMessage` lists `[attachment image/jpeg: <path>]` unchecked.
- **Owner sees**: a reply that refers to, or fails to open, a picture that no longer exists.
- **Likelihood**: low.
- **Fix** (XS): check the path, say it no longer exists, as `restoreMessage` does for a replay.
- **Tests**: `ingress-ir9-ir11-…`.

### F6: a message too old to answer is recorded without its attachments, and without saying it had any

- **Sequence**: a `received` row older than `inboxReplayMaxAgeMinutes` (6 h) at start is recorded as not processed with `images` and `documents` dropped and no `ATTACHMENT_NOT_RESTORED` line.
- **Owner sees**: in the transcript (and the web UI) a text-only message marked not processed; the picture they sent is not mentioned.
- **Likelihood**: low (a downtime over six hours with a queued message that had attachments).
- **Fix** (XS): add the not-restored line when the record had attachments.
- **Tests**: `ingress-ir9-ir11-…`.

## Questions and trade-offs

Deliberate, or at least defensible; pinned so that a change to them is a decision.

- **Q1: the user entry can be written twice.** It goes to the transcript JSONL, its mark to SQLite: a crash between the two makes the replay write it again (`transcript-twice:`). The entry already carries `inboxId`; the replay could look for it in the transcript's tail before appending (S). Pinned in `ingress-ir1-crash-points`.
- **Q2: the dedup window.** A done row is a tombstone for 7 days (or 10 000 ids); past it, a message the provider sends again runs again. The channels' own dedup (imsg's GUID store, Telegram's update offset) is what covers longer. `ingress-ir2-custody`.
- **Q3: a start mark that cannot be written** is retried once, then held in memory; the owner is warned, and a crash before the turn ends runs the message again. `ingress-ir4-row-states`.
- **Q4: a stop cuts running turns.** The reply may have reached the owner yet be recorded `[delivery status unknown]`, and the next turn is told it may be missing. Letting a turn finish would hold shutdown for a whole turn. `ingress-ir8-shutdown`.
- **Q5: no inbox, no custody.** A damaged database starts the daemon without an inbox (the owner is told about notes and sub-sessions, not about messages); imsg is then told messages were taken that exist only in memory, and a crash loses them. Refusing them would leave Tomo deaf until a repair. `ingress-ir9-ir11-…` (IR10).
- **Q6: an owner's message too old to answer is not told to the owner.** It is recorded as not processed; a group's message waiting for the owner's session gets an owner notice, an owner's own does not.
- **Q7: cron and heartbeat turns are not durable.** A crash in one is not replayed or noted; the scheduler's next fire is the retry.
- **Q8: a row is `started` from the hand-off on**, before the model has read anything; a crash in that instant tells the session about a message the model never saw, rather than risk a tool running twice.

## Not covered

- What a turn does once dispatched (retries, steers inside the CLI, delivery): `docs/turn-dispatch-invariants.md`.
- Channels' own code: imsg's watcher, cursor and GUID store, grammY's polling and offset. The harness models their custody, not their implementation.
- The web channel (its journal replaces the inbox), sub-session (`task:`) and space keys, `/summon`, the deferred-group line (`keepWaiting`) beyond its replay, self-restart (`markSelfRestart`).
- The next slices, in order: JSONL rewriters and compaction (`src/lcm/`), the session registry (`src/sessions/`), the cron store and scheduler (`src/cron/`), the sub-session store.
