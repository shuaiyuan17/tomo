# Ingress and recovery: invariants

This file covers the path from a channel's hand-off to that message's answered turn, and what that path keeps true when the process dies. It spans:

- `InboundDispatcher.enqueueMessage`: admission, the durable inbox, custody.
- `InboundQueue` and `InboundBatcher`: per-key order, batches, steers, the shutdown sweep.
- `InboundTurns`: the transcript entry, the turn.
- `DurableInbox` (`src/agent/durable-inbox.ts`): the `inbox` table in `data/tomo.db`.
- `InboxReplay` (`src/agent/inbound-replay.ts`).
- `Agent.start` and `Agent.stop`.

For each invariant it says where the code keeps it, which test holds it, and what the owner sees when it breaks. It is written from the code; when the two disagree, the code is right and this file needs a fix.

What happens inside a turn once it is dispatched is in `docs/turn-dispatch-invariants.md`. This file stops at the hand-off to the CLI and picks up again at the turn's end.

## The harness

`tests/helpers/ingress-harness.ts` runs the real Agent (real SQLite, real modules) on a temp home. Three things are faked: the CLI (`scripted-sdk.ts`), the channels, and the clock. Two Agent parts that are not ingress code are stubbed to keep runs short: the tool-picture pruner's first sweep and the usage ledger's row writes.

Each **world** is one daemon process, with its own `Agent`, channels and database connection.

A **kill** is that process's death. It is synchronous and happens at a named point:
- its connection closes (an open transaction rolls back) and throws from then on;
- its CLIs freeze (`FakeQuery.freeze`: no frame, pull or transcript line again);
- its channels go deaf and mute, and its timers are dropped;
- its file-writing parts throw.

The next world reopens everything from disk and runs the real recovery.

The channels' custody outlives every world (`Source`): which messages the provider still holds, and which it was told were taken.
- **imsg** acknowledges only after a hand-off that resolved true, and redelivers what it was not told it took. A row whose hand-off fails for storage (`InboxPersistError`, a SQLite storage code) is never given up on: it blocks every later row, and each later delivery tries the backlog again from it, in order.
- **Telegram** confirms whatever the handler did.

**Points** are every place the path makes durable state or talks to the outside:
- each inbox write, through `DurableInbox`'s `fault` seam, inside its transaction, and after each statement of a write that spans several rows;
- each transcript append and each pending-notes write;
- each acknowledgement and each delivery;
- each prompt a CLI takes.

`tests/helpers/ingress-runner.ts` runs a scenario once to record its points. It then runs it again once per point, either killing the process just before that point (`enumerateCrashes`) or failing it (`enumerateFaults`). A fault is one of:
- a SQLite I/O error at an inbox point (the inbox never branches on the error kind; `SQLITE_BUSY` and disk full each have a test of their own in `ingress-ir2-custody`);
- `ENOSPC` at a transcript or notes write;
- a lost acknowledgement;
- a delivery that throws;
- a CLI that dies.

Every point is run, none sampled. `INGRESS_CRASH_DEPTH=2` also kills the recovery process at each of its own points. Each run then recovers (restart if dead, clean stop and start, each settled), and `tests/helpers/ingress-checker.ts` checks the whole trace. It names each violation with a stable code.

The enumerated cases and their pinned codes are in `tests/helpers/ingress-cases.ts`. They run from `ingress-ir1-crashes-*`, `ingress-faults-*` and `ingress-interleavings-*`, split by scenario so the files run side by side.

| Code | Meaning |
|---|---|
| `lost:<id>` | Not answered, not told to its session, not recorded as not processed, and not open on its key when the owner cancelled (Stop, `/new`, `/rewind`). A turn that ended with a result but delivered nothing did not answer. |
| `waiting:<id>` | Told only in a pending note on its own session that no turn has read: nobody has answered, or been asked to. |
| `told-elsewhere:<id>` | Its text reached another session or audience: a note quoting it was read by a turn on another session, or on the shared prompt for an owner's message; or a note quoting it waits on another session. |
| `told-twice:<id>` | Told to its session as interrupted in two notes, or one read twice. |
| `told-answered:<id>` | Told as cut short although its reply reached the person, from a process that was not killed. A kill between the reply and the done mark cannot know; a failed write or a clean stop can. |
| `twice:<id>`, `rerun:<id>` | Taken by two CLI turns, in one process or across a restart. A retry after the CLI itself died is allowed. |
| `delivered-twice:<id>` | More replies to it reached a chat than turns started with it. |
| `misdelivered:<id>` | A reply to it reached another chat than its own (for the owner, any of their chats). |
| `order:<a>:<b>` | On one key, `b` reached the model before `a`, which arrived first. |
| `acked-undurable:<id>` | imsg was told it was taken while no inbox row held it. |
| `acked-undurable-untold:<id>` | The same for Telegram, and the owner was not told. |
| `stored-unadmitted:<id>` | Something of a refused sender is on disk or in a prompt. |
| `audience:<id>`, `audience-prompt:<id>` | Run on another session than it was admitted to, or a group's message run without the group's prompt. |
| `stuck:<id>:<status>` | An inbox row still open once recovery has run and the process is idle. |
| `transcript-twice:<id>` | Its user entry is in the transcript twice. |
| `late-note-misplaced:<id>`, `late-note-left:<key>` | The "answered late" note rode a turn of a message that was not replayed, or still waits once all is idle. |
| `split:<ids>` | Messages one prompt carried (a batch) were found in different row states by the next start. |
| `nondeterministic:…`, `unhandled:…` | A crash run reached another point than its dry run did, or a live process left an unhandled rejection. |

### Harness fidelity: what a real kill leaves that this does not model

Ranked by how much each could hide.

1. **A send in flight that did reach the chat.** A delivery is traced the moment it passes its point. A kill at any later point therefore leaves a delivered reply, and the checker sees a second one (`delivered-twice:`). What is not modelled is a send whose request reached Telegram while the process died before the call returned: the harness's send either happens or does not. That duplicate-answer class is invisible here, and it is the main risk of F3's fix.
2. **Start timing.**
   - The scripted channels deliver their backlog inside `start()`, in order, and the settle window is 0. Production's imsg delivers rows as async watch notifications with a 1500 ms settle window (`imessageInboundSettleMs`).
   - Telegram's first update needs a `getUpdates` round trip after its `start()` returned.
   - So the F1 interleavings the harness reaches are the deterministic subset.
3. **Telegram custody.** Here Telegram confirms at once. Production confirms at the next `getUpdates`. It also confirms a detached (voice) or chat-chained update before that update reaches custody, a loss window the code states (`telegram.ts`, `ingest`).
4. **imsg retries.** A failing hand-off is retried immediately here, where production resubscribes after a delay. For a failure other than storage, the harness gives up after three tries; production also requires a time window (`rowGivenUp`).
5. **Orphan CLI children.** A real CLI the daemon spawned can outlive it and append to the SDK's JSONL after the daemon died. Frozen queries here write nothing.
6. **Power loss.** Transcript appends are not fsynced, and SQLite runs `synchronous=FULL`. A kill here keeps every completed write, where a power cut can lose the transcript's tail while the database keeps its marks.
7. **Shared module state.** The worlds run in one process. Module-level state (caches, singletons) that a real restart clears survives into the next world here, unless the part is rebuilt per Agent (checked at boot for the parts the harness poisons).

## Invariants

| Id | Invariant | Where the code holds it | Test |
|---|---|---|---|
| IR1 | An admitted message is answered at most once, and at least once: answered, told to its session, recorded as not processed, or cancelled by the owner. Its words reach only its own session and audience. | Dedup id (`DurableInbox.idFor`); `received` rows replayed and `started` rows noted (`InboxReplay.replayInbox`); the note and the done mark in one transaction (`queueNotesWith`) | `ingress-ir1-crashes-*`, `ingress-faults-*`, `ingress-interleavings-*` |
| IR2 | Custody: a channel is told a message was taken only once its row is committed (Telegram: or the owner is told it is not). A message sent again is not run again while its dedup id lives. | `enqueueMessage` (`InboxPersistError` for `redeliversUnacknowledged`, `custody.reportFault` otherwise); `DurableInbox.accept` (duplicate) | `ingress-ir2-custody` |
| IR3 | Per key, messages reach the model in the order they arrived, across a restart too. | `SessionQueue`, the batcher, `pending()` ordered by `received_at, seq` | `ingress-ir3-order` (F1) |
| IR4 | A row goes `received` → `started` → `done`, each by one write. None is left open once recovery has run, and nothing recovery queued for it outlives it. | `accept`, `markStarted` (from `onPromptHandedOff`), `markDone` / `markDoneOrThrow`, `recordInboundItems` | `ingress-ir4-row-states` (F7, F9, Q9); the `stuck:` and `late-note-left:` checks in every run |
| IR5 | Admission fails closed and comes before durability: nothing of a refused sender is stored or run. | `enqueueMessage` (admission before `inbox.accept`), `OwnerRouter.isAllowed` | `ingress-ir5-admission` |
| IR6 | A replayed group message keeps its audience: the group's session and prompt. An interrupted turn's note goes to its own session and audience. | The row's `resolution` (replayed as stored); `replayInbox` (notes per `resolution.sessionKey`) | `ingress-ir6-audience`, `ingress-f8-interrupted-note-audience` (F8) |
| IR7 | A folded message (a steer, a batch) ends with its turn: started when the CLI takes it, done when the turn ends. A crash in between tells the session about all of them and runs none again. | `processInboundItems` hooks; the deferred `markDone` for a steer | `ingress-ir7-folded` |
| IR8 | Nothing handed over once `Agent.stop` began is lost or run half. | `closeIngestion` first; the batcher's `drainForShutdown`; `recordUnprocessedInbound` (pending rows left for replay, a deferred group turn with no row recorded); `LiveSessionManager.stop` | `ingress-ir8-shutdown` (F4, Q4), `deferred-group-turns` |
| IR9 | A cron run is durable through the cron store: a run cut short is recorded as interrupted, the owner is messaged, and it is not re-run (`CronScheduler`, `CronStore.recoverInterrupted`). A continuity heartbeat is not durable at all. Neither has an inbox row; messages queued behind either are. | `handleCronMessage` (no `inbox.accept`); the cron store's run tokens | `ingress-ir9-ir11-synthetic-storage-attachments` |
| IR10 | Unreadable is not empty: a damaged database is left as it was and the owner told. An inbox table that cannot be read replays nothing and keeps its rows. | `openInbox` (undefined on a throw); `DurableInbox.pending` (`[]` on a read error, rows kept) | `ingress-ir9-ir11-…` (IR10), `ingress-ir4-row-states`, `tests/durable-inbox.test.ts` |
| IR11 | What a replayed row references exists, or the replay says it does not. | `restoreMessage` (`ATTACHMENT_NOT_RESTORED`) | `ingress-ir9-ir11-…` (IR11: F5, F6) |

**IR1, "told to its session"**: the pending note reaches the model, and that guarantee ends there. It is delivery to the model, not an answer to the person. Whether the person hears anything is F3.

**IR2, exceptions** (the code states each):
- **Telegram's detached and chat-chained updates.** A voice message's download and transcription, and work queued behind it in the same chat, are confirmed to Telegram before they reach custody. A crash then loses that update (`telegram.ts`, `ingest`).
- **Telegram's confirmation timing.** Production confirms at the next `getUpdates`, once the middleware of every update in the batch has returned. The harness confirms at once.
- **imsg storage failures.** An `InboxPersistError` counts as a storage failure, so imsg never gives up on that row: it is retried until it is taken and holds every later row behind it (`imsg-rpc.ts`, `isStorageFailure`, `rowGivenUp`). The harness models the block. A row that keeps failing for another reason is given up on after its failures and a time window in production, and after three tries here.

## Write points

These are the points of one owner message over iMessage, a turn that answers it, and the restarts around it: every durable write in order (the dry run of `ONE_IMESSAGE`), and what a crash just before each one leaves. Every row was run.

| # | Point | Writes | A crash just before it leaves |
|---|---|---|---|
| 0 | `inbox.cleanStop` (start) | `takeCleanStop` deletes the clean-stop mark | The previous run's mark: the next start counts no replay |
| 1 | `inbox.accept` | The row, `received`, keyed by its dedup id | Nothing. The provider still has it (imsg not acknowledged, Telegram not confirmed) and delivers it at the next start |
| 2 | `transcript` (user) | The message's transcript entry | A `received` row: replayed whole, told as late. The redelivery is a duplicate |
| 3 | `inbox.recorded` | `userRecorded` / `recordedSeq` on the row | The entry without the mark: the replay writes it again (Q1) |
| 4 | `ack` | imsg's cursor (Telegram confirms at its next poll) | A recorded `received` row. The redelivery is a duplicate |
| 5 | `inbox.start` | `received` → `started`, in the hand-off's hook | A `received` row: replayed whole, told as late. A message that arrives while Tomo is down can be answered first (F1) |
| 6 | `pull` | The CLI takes the prompt (same hand-off as 5) | A `started` row: told as interrupted in a note, not rerun. When anyone hears of it is F3 |
| 7 | `send` | A reply block reaches the chat | The same (F3) |
| 8 | `transcript` (assistant) | The reply's transcript entry | A `started` row whose reply was delivered: the note says "your reply may be missing" (F3, Q4) |
| 9 | `inbox.done` | `started` → `done`; prune after commit | The same. A failed write here, the process going on, is F9 |
| 10 | `inbox.cleanStop` (stop) | The clean-stop mark, only when the inbound shutdown steps all worked | A start that counts replays |

At recovery:
- An interrupted note and the row's done mark are one transaction (`notes`, then `inbox.done` inside it).
- The replay counter (`inbox.replay`) is written before the replayed message is dispatched.
- A stale or given-up row's transcript record and its done mark follow one another (`recordInboundItems`), so a crash between them rewrites the record (Q1's shape).

## Findings

Ranked by severity. Each one is pinned in a test (`pinnedIngress("F…")`); when a fix makes the test fail, update this section and flip the test. A pin that carries two findings (`"F1, F3"`) goes away when either is fixed. Likelihoods are estimates for one active owner, not measurements.

| Rank | Finding | Severity | Likelihood | Fix size |
|---|---|---|---|---|
| 1 | F8: the interrupted note carries the owner's private words to a summoned group's turn | High (privacy) | Low | XS |
| 2 | F3: a message a restart cut short gets no answer, and on some paths no word | High | High | M |
| 3 | F1: a message sent while Tomo is down can be answered before older ones still in the inbox | Medium | Low to moderate | M |
| 4 | F4: a turn that starts while `Agent.stop` runs is cut short | Medium | Low | S |
| 5 | F9: a failed done mark makes an answered message read as cut short | Low to medium | Low | S |
| 6 | F2: a message whose transcript entry cannot be written waits for the next start | Low | Low | S |
| 7 | F7: an "answered late" note outlives its replay | Low | Low | S |
| 8 | F5: the interrupted note names a file that is gone | Low | Low | XS |
| 9 | F6: a message too old to answer loses its attachments without saying so | Low | Low | XS |

### F8: the interrupted note carries the owner's private words to a summoned group's turn

- **Sequence**:
  1. A turn on `dm:<owner>` handling the owner's DM is cut short by a crash or a stop.
  2. At start, `replayInbox` writes an interrupted note that quotes the messages in full (`inbound-replay.ts`, the `interrupted` notes). Unlike the stale sub-session note just above it, the note is not marked `markOwnerAudience`.
  3. `PendingNotesQueue.drain` holds owner-audience notes back only from turns that are not the owner's own: `holdOwnerAudience` is `!turnScope.isOwnAudienceTurn(sessionKey)` in `agent-parts.ts`.
  4. So the next turn on `dm:<owner>` drains the note whoever it is for. That includes a summoned group's turn, which runs on the shared prompt.
- **Owner sees**: a group's turn reads the owner's private DM, and is told to answer it if it was not answered. This breaks the root rule that private memory never reaches a group, on any path.
- **Likelihood**: low. It needs a group summoned into the owner's session, with its next turn there before any turn of the owner's own after a restart that cut an owner turn short. That gets likelier once F3 is fixed by a wake turn on the session.
- **Fix** (XS): `markOwnerAudience` on the interrupted notes of the owner's session, as the stale-task note has. The checker's `told-elsewhere:` check flags this class in harness runs.
- **Tests**: `ingress-f8-interrupted-note-audience`. It is unit-level: a replay of one started owner row, then a drain with `holdOwnerAudience: true`, which today returns the private text.

### F3: a message a restart cut short gets no answer, and on some paths no word

The note itself is designed: `started` rows are "only noted (the turn may have acted)" (`src/agent/AGENTS.md`). The defect is that nothing wakes the session to read it, so whether the person hears anything depends on how the process ended.

- **Sequence**:
  1. The row is `started` (the CLI had the prompt) when the process ends.
  2. At start, `replayInbox` writes an interrupted note to the session's pending notes and closes the row.
  3. No turn starts for it. The note rides the session's next turn.
- **What the owner sees depends on how the process ended**:
  - **A crash or a kill** (including a power loss): the owner is told once per streak that the last run did not stop cleanly and that "Anything it was doing then may not have finished" (`previousRunCrashed` / `previousRunKilled`, `tellUncleanExit` in `cli/start.ts`). The cut message itself gets no answer until the owner writes again.
  - **`tomo update`** (which restarts with `--reason`), **a self-restart, `/login` or `/restore`**: the restart turn on that session reads the reason file (`consumeRestartReasonFile`, then `handleRestartForSession` or `handleContinuity` in `agent.ts`). Being the next turn there, it drains the interrupted note too, so the model sees both.
  - **Silent**: a `tomo stop` or `tomo restart` with no reason, a launchd stop at Mac shutdown, and any group session (no restart turn goes there). Nobody is told; the note waits for the session's next message.
  - Whichever path: a reply that was already delivered is followed, at that next turn, by a note telling the model the reply "may be missing … answer now if it was not". That invites a repeat (Q4, F9).
- **Likelihood**: high. Every crash mid-turn, and every clean stop or restart while a turn runs.
- **Fix** (M): after replay, start one harness turn per session that has interrupted notes, on the note alone; the model answers what is owed or says `NO_REPLY`. The fix must also:
  - cap it per message across starts, so a poison message that crashes Tomo is not quoted into a new turn every start (count it like `replays`);
  - merge with the restart-reason turn when both are due on one session, so the owner gets one turn, not two;
  - make the wake turn's note say when a reply may already have been delivered (`DELIVERY_UNKNOWN_MARKER` on the transcript line, a `send` before the cut), so the model checks before answering again. This is also where fidelity gap 1 bites: a reply that reached Telegram without Tomo knowing;
  - land after F8, or with it: a wake turn on the owner's session must not be a group's.
- **Tests**:
  - `ingress-ir4-row-states` ("F3: …").
  - `waiting:` codes in `ingress-ir1-crashes-*`, `ingress-faults-restart` and `ingress-interleavings-*`.
  - F3-dependent assertions in `ingress-ir8-shutdown` (`"F4, F3"`) and `ingress-ir4-row-states` (`"F9, F3"`).
  - The tests that inspect the note (`ingress-ir6-audience`, `ingress-ir7-folded`, `ingress-ir9-ir11-…` F5) read it from disk or from the turn that read it, so they hold either way.

### F1: a message sent while Tomo is down can be answered before older ones still in the inbox

- **Sequence**: `Agent.start` takes the inbox snapshot (`agent.ts`, `recovered`), then awaits `startChannels`, then runs `replayInbox`.
  1. `m1` is `received` when Tomo goes down: queued behind a running turn, or the crash came between its acceptance and its turn's start.
  2. The owner sends `m2` while Tomo is down.
  3. If a channel hands `m2` over before every channel's `start()` has resolved, `m2`'s turn starts at once. `m1` is dispatched only after, framed "arrived before Tomo restarted and is being answered late".
- **When a channel can hand over that early**:
  - Telegram starts polling inside its `start()`, but its first update needs a `getUpdates` round trip after `start()` returned. A Telegram-only install effectively cannot overtake.
  - iMessage rows arrive as async watch notifications, so its backlog can land while another channel (Telegram's identity call, a slow start) is still starting.
  - With the default 1500 ms `imessageInboundSettleMs`, an overtaking `m2` and the replayed `m1` usually merge into one batch turn with the prompt order reversed. With steering on, `m1` steers into `m2`'s turn.
- **Real exposure**: two channels, one of them slow to start, with an iMessage backlog. The harness's channels deliver inside `start()` with no settle window, so it reaches the overtake every time.
- **Owner sees**: the answer to the newer message first, or one answer to both read in the wrong order ("are you there?" answered before the question it chased).
- **Likelihood**: low to moderate, with two channels and a restart while a message waits in its session's queue.
- **Fix** (M): hold live dispatch per key until that key's replay is queued: a start barrier on the session queue, opened per key by `replayInbox`. Queuing the replayed rows before the channels start does not work. Down and retrying channels are known only after `startChannels`, and the replayed turns would deliver into channels not yet started.
- **Tests**:
  - `ingress-ir3-order` (both shapes).
  - `order:` codes in `ingress-ir1-crashes-*`.
  - `order:r1:r3` in `ingress-faults-restart`, where F2 leaves `r1` for replay and F1 lets `r3` overtake it.
  - The dry run's `waiting:r1` in `ingress-ir1-crashes-restart` (`"F1, F3"`): `r1`'s note is queued after `r3` already ran.

### F4: a turn that starts while `Agent.stop` runs is cut short

- **Sequence**: `stop()` closes ingestion first (`agent.ts`, `closeIngestion`). Then it awaits the compactor, task backends, the MCP sweep and the channels' `quiesce` before `LiveSessionManager.stop`, which is where the manager stops admitting turns. A turn that starts in that window gets a fresh CLI turn and is closed before Tomo reads the reply: `NO_REPLY` is recorded and the row is left `started`. Two ways in:
  - A hand-off in flight that finishes during `quiesce`: it is accepted (durable, acknowledged) and dispatched.
  - A queued successor whose predecessor ends during those awaits: the session queue starts it.
- **Owner sees**: no answer. After the restart the message is told as interrupted instead of replayed whole, and then waits as in F3.
- **Likelihood**: low. It needs a hand-off in flight as the stop begins (an attachment download, the iMessage settle window), or a turn ending in the seconds a stop takes.
- **Fix** (S): in the `InboundQueue` worker, start no turn once stopping and leave the rows `received`; the shutdown sweep already leaves `received` rows for replay. Guarding only the dispatcher misses the queued successor.
- **Tests**: `ingress-ir8-shutdown` (both ways in).

### F9: a failed done mark makes an answered message read as cut short

- **Sequence**: the turn answers and its reply is delivered, but `markDone` fails (I/O error, disk full). `DurableInbox.markDone` logs it and keeps no record to retry, so the row stays `started`. At the next start the session is told the turn was cut short: "Your reply may be missing or incomplete … answer now if it was not."
- **Owner sees**: usually nothing, since the model can see its reply in the conversation. Sometimes a second answer. Once F3 adds a wake turn, that turn runs for every such row.
- **Likelihood**: low (a failed write on a database that just worked).
- **Fix** (S): hold failed done ids in memory, like `unwrittenStarts`, and write them with the next inbox write or the clean-stop mark (never in a loop).
- **Tests**: `ingress-ir4-row-states` ("F9: …"), and `told-answered:` codes in `ingress-faults-*`.

### F2: a message whose transcript entry cannot be written waits for the next start

- **Sequence**: `appendInboundUser` throws (disk full, I/O error). The error leaves `InboundTurns` before the turn. `processInboundItems` leaves the row `received` for replay, on purpose (nothing consumed it). But nothing retries it before the next start, and later messages are answered.
- **Owner sees**: silence for that one message until Tomo next restarts, then a late answer, after the later ones. On ENOSPC the disk guard may already have warned the owner that the disk is nearly full (`DiskGuard` in `cli/start.ts`). On an I/O error nobody is told.
- **Likelihood**: low (a write failure on the sessions directory while the database still writes).
- **Fix** (S): report through `InboxCustody.reportFault` (as an unsaved acceptance is) and run the turn without the entry, or end the item with an error reply so the owner knows.
- **Tests**: `ingress-faults` ("F2"), and `order:s1:s2` in `ingress-faults-two-messages`.

### F7: an "answered late" note outlives its replay

- **Sequence**: at start, `replayInbox` queues "The next message arrived before Tomo restarted and is being answered late" on the session's pending notes, then dispatches the row. If the process dies before that turn starts or while it runs, or the row is later given up or recorded stale, the note stays. Each further replay adds another. The next turn on the session, the owner's next new message, carries them.
- **Owner sees**: an answer to a fresh message that apologises for lateness, or treats it as old.
- **Likelihood**: low (a crash before the replayed message's turn starts; the given-up path always ends this way).
- **Fix** (S): put the late framing in the replayed item's own prompt instead of the session's notes, or drop a session's replay notes when its replayed rows are given up or recorded.
- **Tests**: `ingress-ir4-row-states` (the given-up test), the `late-note-left:` check, and the `deep` codes of `ingress-ir1-crashes-*` (`INGRESS_CRASH_DEPTH=2`: the replayed turn killed).

### F5: the interrupted note names an attachment's file as if it were there

- **Sequence**: a message with a picture is `started` at the crash, and the file under `media/` is gone by the start (cleanup, a moved home). `formatInterruptedMessage` lists `[attachment image/jpeg: <path>]` without checking it.
- **Owner sees**: a reply that refers to, or fails to open, a picture that no longer exists.
- **Likelihood**: low.
- **Fix** (XS): check the path and say it no longer exists, as `restoreMessage` does for a replay.
- **Tests**: `ingress-ir9-ir11-…`.

### F6: a message too old to answer loses its attachments without saying so

- **Sequence**: a `received` row older than `inboxReplayMaxAgeMinutes` (6 h) at start is recorded as not processed, with `images` and `documents` dropped and no `ATTACHMENT_NOT_RESTORED` line.
- **Owner sees**: in the transcript (and the web UI), a text-only message marked not processed; the picture they sent is not mentioned.
- **Likelihood**: low (a downtime over six hours with a queued message that had attachments).
- **Fix** (XS): add the not-restored line when the record had attachments.
- **Tests**: `ingress-ir9-ir11-…`.

## Questions and trade-offs

These are deliberate, or at least defensible. Each is pinned so that changing it is a decision. The recommendation beside each comes from an independent review. It is a recommendation, not a decision.

- **Q1: the user entry can be written twice.** It goes to the transcript JSONL and its mark to SQLite, so a crash between the two makes the replay write it again (`transcript-twice:`). The entry already carries `inboxId`.
  - Pinned in `ingress-ir1-crashes-*`.
  - *Recommended: fix.* Skip the append when the transcript's tail already has a user line with that `inboxId` (S).
- **Q2: the dedup window.** A done row is a tombstone for 7 days (or 10 000 ids); past that, a message the provider sends again runs again. The channels' own dedup (imsg's GUID store, Telegram's update offset) covers longer.
  - Pinned in `ingress-ir2-custody`.
  - *Recommended: keep.*
- **Q3: a start mark that cannot be written** is retried once, then held in memory. The owner is warned, and a crash before the turn ends runs the message again.
  - Pinned in `ingress-ir4-row-states`.
  - *Recommended: keep.*
- **Q4: a stop cuts running turns.** The reply may have reached the owner yet be recorded `[delivery status unknown]`, and the next turn is told it may be missing. Letting a turn finish would hold shutdown for a whole turn.
  - Pinned in `ingress-ir8-shutdown`.
  - *Recommended: keep, and handle the delivered-or-not question in F3's wake turn.*
- **Q5: no inbox, no custody.** A damaged database starts the daemon without an inbox. The owner is told about notes and sub-sessions, not about messages. imsg is then told messages were taken that exist only in memory, and a crash loses them. Refusing them would leave Tomo deaf until a repair.
  - Pinned in `ingress-ir9-ir11-…` (IR10).
  - *Recommended: keep, but the owner's notice must say incoming messages are not crash-safe until `tomo db repair`.*
- **Q6: an owner's message too old to answer is not told to the owner.** It is recorded as not processed. A group's message waiting for the owner's session gets an owner notice; an owner's own message does not.
  - *Recommended: tell the owner, with one notice per start that counts them.*
- **Q7: a continuity heartbeat is not durable.** A crash in one is neither replayed nor noted, and the next heartbeat is the retry. (Cron runs are durable: IR9.)
- **Q8: a row is `started` from the hand-off on**, before the model has read anything. A crash in that instant tells the session about a message the model never saw, rather than risk a tool running twice.
  - *Recommended: keep.*
- **Q9: a note read by a turn whose settle write fails is read again after the next start.** `PendingNotesQueue.settle` cannot write, so the store still holds the note (persisted as in flight). After a restart the next turn reads it again, with the mark that says it "may already have partly answered it".
  - Pinned in `ingress-ir4-row-states` ("Q9"), as `told-twice:`.
  - The same happens when a kill lands while the note's turn runs (the `deep` codes of `ingress-ir1-crashes-*` at `INGRESS_CRASH_DEPTH=2`).
  - At-least-once for notes, labelled; the alternative loses the note. No recommendation yet. At depth 1 it shows in the enumeration only once F1 or F3 puts a turn after the replay in the same process.

## Gaps closed and not covered

- **Shutdown and deferred group turns.** `recordUnprocessedInbound` records a deferred group message that has no inbox row as not processed. A mutant that drops it survived every test until `deferred-group-turns` ("a stop while it waits, with no inbox row to keep it"). With an inbox row, the message stays `received` for replay instead.
- **Not covered**:
  - What a turn does once dispatched (retries, steers inside the CLI, delivery): `docs/turn-dispatch-invariants.md`.
  - The channels' own code: imsg's watcher, cursor and GUID store; grammY's polling and offset. The harness models their custody, not their implementation (see the fidelity list).
  - The web channel (its journal replaces the inbox), sub-session (`task:`) and space keys, `/summon` (F8 is pinned at unit level), the deferred-group line (`keepWaiting`) beyond its replay, and self-restart (`markSelfRestart`).
  - The next slices, in order: JSONL rewriters and compaction (`src/lcm/`), the session registry (`src/sessions/`), the cron store and scheduler (`src/cron/`), the sub-session store.
