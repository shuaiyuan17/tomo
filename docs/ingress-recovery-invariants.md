# Ingress and recovery: invariants

This file covers the path from a channel's hand-off to that message's answered turn, and what that path keeps true when the process dies. It spans:

- `InboundDispatcher.enqueueMessage`: admission, the durable inbox, custody.
- `InboundQueue` and `InboundBatcher`: per-key order, batches, steers, the shutdown sweep.
- `InboundTurns`: the transcript entry, the turn.
- `DurableInbox` (`src/agent/durable-inbox.ts`): the `inbox` table in `data/tomo.db`.
- `InboxReplay` (`src/agent/inbound-replay.ts`).
- `InterruptedWakes` (`src/agent/interrupted-wakes.ts`): the turn after a start that reads what a restart cut short.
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
- each inbox write (the wake marks included), through `DurableInbox`'s `fault` seam, inside its transaction, and after each statement of a write that spans several rows;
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

Settled means `quiesce()`: nothing moved in two rounds and no file request of the process is out, seen from its creation (async_hooks; `process.getActiveResourcesInfo()` misses one still queued for libuv's pool, and on Node 26 a whole-file `readFile`, `writeFile` or `appendFile`) (`tests/helpers/settle-idle.ts`, shared with the channel journeys' `idle()`). A run that never gets there fails, naming what still moved and the I/O still out: after 4000 rounds in which something moved, or shortly before the test's own timeout. A round in which only a file request is out costs nothing, so a slow disk is waited for, never counted out (`tests/ingress-quiesce-idle.test.ts`).

The enumerated cases and their pinned codes are in `tests/helpers/ingress-cases.ts`. They run from `ingress-ir1-crashes-*`, `ingress-faults-*` and `ingress-interleavings-*`, split by scenario so the files run side by side.

| Code | Meaning |
|---|---|
| `lost:<id>` | Not answered, not told to its session, not recorded as not processed, and not open on its key when the owner cancelled (Stop, `/new`, `/rewind`). A turn that ended with a result but delivered nothing did not answer. |
| `waiting:<id>` | Told only in a pending note on its own session that no turn has read: nobody has answered, or been asked to. |
| `told-elsewhere:<id>` | Its text reached another session or audience: a note quoting it was read by a turn on another session, or on the shared prompt for an owner's message; or a note quoting it waits on another session. |
| `told-twice:<id>` | Told to its session as interrupted in two notes, or one read twice. |
| `told-answered:<id>` | Told as cut short although its reply reached the person, from a process that was not killed. A kill between the reply and the done mark cannot know; a failed write or a clean stop can. |
| `twice:<id>`, `rerun:<id>` | Taken by two CLI turns, in one process or across a restart. A retry after the CLI itself died is allowed. |
| `delivered-twice:<id>` | More replies to it reached a chat than turns started with it; or, after an earlier answer, a turn that read it in an interrupted note (a wake) answered again although the note did not warn that it may be answered (the record showed nothing sent and the row was not marked going out, and the note had not been read before). Whether a warned model holds back is not modelled: the scripted reply always answers. |
| `misdelivered:<id>` | A reply to it reached another chat than its own (for the owner, any of their chats); so did the reply of a turn that read it in an interrupted note (the wake turn). |
| `order:<a>:<b>` | On one key, `b` reached the model before `a`, which arrived first. |
| `acked-undurable:<id>` | imsg was told it was taken while no inbox row held it. |
| `acked-undurable-untold:<id>` | The same for Telegram, and the owner was not told. |
| `stored-unadmitted:<id>` | Something of a refused sender is on disk or in a prompt. |
| `audience:<id>`, `audience-prompt:<id>` | Run on another session than it was admitted to, or a group's message run without the group's prompt. |
| `stuck:<id>:<status>` | An inbox row still open once recovery has run and the process is idle. |
| `transcript-twice:<id>` | Its user entry is in the transcript twice. |
| `late-note-misplaced:<id>`, `late-note-left:<key>` | The "answered late" framing rode a turn of a message that was not replayed, or a note carrying it still waits once all is idle. |
| `split:<ids>` | Messages one prompt carried (a batch) were found in different row states by the next start. |
| `nondeterministic:…`, `unhandled:…` | A crash run reached another point than its dry run did, or a live process left an unhandled rejection. |

### Harness fidelity: what a real kill leaves that this does not model

Ranked by how much each could hide.

1. **A send in flight that did reach the chat.** A delivery is traced the moment it passes its point. A kill at any later point therefore leaves a delivered reply, and the checker sees a second one (`delivered-twice:`). What is not modelled is a send whose request reached Telegram while the process died before the call returned: the harness's send either happens or does not. That duplicate-answer class is invisible here, and it is the main risk of the wake turn (F3, fixed): its note says what the transcript shows was sent, and the transcript cannot show such a send, so the note says a reply may have arrived unrecorded and the model is asked to check the conversation.
2. **Start timing.**
   - The scripted channels deliver their backlog inside `start()`, in order, and the settle window is 0. Production's imsg delivers rows as async watch notifications with a 1500 ms settle window (`imessageInboundSettleMs`).
   - Telegram's first update needs a `getUpdates` round trip after its `start()` returned.
   - So the F1 interleavings the harness reaches are the deterministic subset.
3. **Telegram custody.** Here Telegram confirms at once. Production confirms at the next `getUpdates`. It also confirms a detached (voice, audio, or video) or chat-chained update before that update reaches custody, a loss window the code states (`telegram.ts`, `ingest`).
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
| IR4 | A row goes `received` → `started` → `done`, each by one write. None is left open once recovery has run, and nothing recovery queued for it outlives it. | `accept`, `markStarted` (from `onPromptHandedOff`), `markDone` (a failed mark held in memory, written with the next write) / `markDoneOrThrow`, `recordInboundItems` | `ingress-ir4-row-states` (F7, F9, Q9); the `stuck:` and `late-note-left:` checks in every run |
| IR5 | Admission fails closed and comes before durability: nothing of a refused sender is stored or run. | `enqueueMessage` (admission before `inbox.accept`), `OwnerRouter.isAllowed` | `ingress-ir5-admission` |
| IR6 | A replayed group message keeps its audience: the group's session and prompt. An interrupted turn's note goes to its own session and audience; on the owner's session it is owner-audience, so a summoned group's turn there does not read it. | The row's `resolution` (replayed as stored); `replayInbox` (notes per `resolution.sessionKey`, `markOwnerAudience` on a `dm:` key) | `ingress-ir6-audience`, `ingress-f8-interrupted-note-audience` |
| IR7 | A folded message (a steer, a batch) ends with its turn: started when the CLI takes it, done when the turn ends. A crash in between tells the session about all of them and runs none again. | `processInboundItems` hooks; the deferred `markDone` for a steer | `ingress-ir7-folded` |
| IR8 | Nothing handed over once `Agent.stop` began is lost or run half. No inbound turn starts once it began. | `closeIngestion` first; `InboundQueue.processInboundItems` (declines once stopping); the batcher's `drainForShutdown`; `recordUnprocessedInbound` (pending rows left for replay, a deferred group turn with no row recorded); `LiveSessionManager.stop` | `ingress-ir8-shutdown` (F4, Q4), `deferred-group-turns` |
| IR9 | A cron run is durable through the cron store: a run cut short is recorded as interrupted, the owner is messaged, and it is not re-run (`CronScheduler`, `CronStore.recoverInterrupted`). A continuity heartbeat is not durable at all. Neither has an inbox row; messages queued behind either are. | `handleCronMessage` (no `inbox.accept`); the cron store's run tokens | `ingress-ir9-ir11-synthetic-storage-attachments` |
| IR10 | Unreadable is not empty: a damaged database is left as it was and the owner told. An inbox table that cannot be read replays nothing and keeps its rows. | `openInbox` (undefined on a throw); `DurableInbox.pending` (`[]` on a read error, rows kept) | `ingress-ir9-ir11-…` (IR10), `ingress-ir4-row-states`, `tests/durable-inbox.test.ts` |
| IR11 | What a replayed, noted or recorded row references exists, or what Tomo writes for it says it does not. | `restoreMessage` (`ATTACHMENT_NOT_RESTORED`); the interrupted note (`attachmentWhere`); a not-processed record (`markerNote`) | `ingress-ir9-ir11-…` (IR11: F5, F6) |
| IR12 | A message a restart cut short gets a turn at the next start without the person writing again: one turn per session, on its own session and audience, answering in the message's chat; at most two counted tries across starts, then the note waits and the owner is told once. | `InterruptedWakes.wakeAfterStart` (last in `Agent.start`); the mark written with the note (`markWakeDueOrThrow` in `replayInbox`'s transaction), counted before dispatch (`countWake`), cleared when the wake ends (`clearWake`) | `ingress-f3-wake`, `interrupted-wakes`, `ingress-ir4-row-states` ("F3 (fixed)"); the `misdelivered:` check and the absence of `waiting:` in every enumerated run |

**IR1, "told to its session"**: the pending note reaches the model, and that guarantee ends there. It is delivery to the model, not an answer to the person. That the person hears back is IR12: the wake turn reads the note and answers, or decides nothing is owed (`NO_REPLY`).

**IR2, exceptions** (the code states each):
- **Telegram's detached and chat-chained updates.** A voice or audio message's download and transcription, a video's download (a video, a round video message, a GIF, or a document of a video type), and work queued behind any of them in the same chat, are confirmed to Telegram before they reach custody. A crash then loses that update (`telegram.ts`, `ingest`).
- **Telegram's confirmation timing.** Production confirms at the next `getUpdates`, once the middleware of every update in the batch has returned. The harness confirms at once.
- **imsg storage failures.** An `InboxPersistError` counts as a storage failure, so imsg never gives up on that row: it is retried until it is taken and holds every later row behind it (`imsg-rpc.ts`, `isStorageFailure`, `rowGivenUp`). The harness models the block. A row that keeps failing for another reason is given up on after its failures and a time window in production, and after three tries here.

## Write points

These are the points of one owner message over iMessage, a turn that answers it, and the restarts around it: every durable write in order (the dry run of `ONE_IMESSAGE`), and what a crash just before each one leaves. Every row was run.

| # | Point | Writes | A crash just before it leaves |
|---|---|---|---|
| 0 | `inbox.cleanStop` (start) | `takeCleanStop` deletes the clean-stop mark | The previous run's mark: the next start counts no replay |
| 1 | `inbox.accept` | The row, `received`, keyed by its dedup id | Nothing. The provider still has it (imsg not acknowledged, Telegram not confirmed) and delivers it at the next start |
| 2 | `transcript` (user) | The message's transcript entry | A `received` row: replayed whole, told as late. The redelivery is a duplicate |
| 3 | `inbox.recorded` | `userRecorded` / `recordedSeq` on the row | The entry without the mark: the replay finds it by its `inboxId` in the transcript's tail and does not write it again (Q1, fixed) |
| 4 | `ack` | imsg's cursor (Telegram confirms at its next poll) | A recorded `received` row. The redelivery is a duplicate |
| 5 | `inbox.start` | `received` → `started`, in the hand-off's hook | A `received` row: replayed whole, told as late. A message that arrives while Tomo is down can be answered first (F1) |
| 6 | `pull` | The CLI takes the prompt (same hand-off as 5) | A `started` row: told as interrupted in a note, not rerun; the next start's wake turn reads it and answers (IR12) |
| 7 | `send` | A reply block reaches the chat | The same, the row marked going out before the send (`markReplyGoingOut`): the note says a reply had been going out before its record was written, and not to answer again from the start |
| 8 | `transcript` (assistant) | The reply's transcript entry | A `started` row whose reply was delivered but not recorded: the same note (Q4) |
| 9 | `inbox.done` | `started` → `done`; prune after commit | A `started` row whose reply is on record: the note says so, and the wake checks before answering again. A failed write here, the process going on, is held and written with the next inbox write (F9, fixed) |
| 10 | `inbox.cleanStop` (stop) | The clean-stop mark, only when the inbound shutdown steps all worked | A start that counts replays |

At recovery:
- An interrupted note, the row's done mark and its session's wake mark are one transaction (`notes`, then `inbox.done` and `inbox.wake` inside it).
- After an unclean stop, the wake's dispatch is counted (`inbox.wake`) before it is queued; the wake clears its mark (`inbox.wake`) once it ends in a live process.
- The replay counter (`inbox.replay`) is written before the replayed message is dispatched.
- A stale or given-up row's transcript record and its done mark follow one another (`recordInboundItems`), so a crash between them writes the not-processed marker again; the user entry is found by its `inboxId` and written once.

## Findings

Ranked by severity. Each one is pinned in a test (`pinnedIngress("F…")`); when a fix makes the test fail, update this section and flip the test. A pin that carries two findings goes away when either is fixed. Likelihoods are estimates for one active owner, not measurements.

| Rank | Finding | Severity | Likelihood | Fix size |
|---|---|---|---|---|
| 1 | F1: a message sent while Tomo is down can be answered before older ones still in the inbox | Medium | Low to moderate | M |
| 2 | F2: a message whose transcript entry cannot be written waits for the next start | Low | Low | S |

Fixed findings keep their ids: each, under "Fixed" below, says what its fix guarantees and the test that holds it.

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

### F2: a message whose transcript entry cannot be written waits for the next start

- **Sequence**: `appendInboundUser` throws (disk full, I/O error). The error leaves `InboundTurns` before the turn. `processInboundItems` leaves the row `received` for replay, on purpose (nothing consumed it). But nothing retries it before the next start, and later messages are answered.
- **Owner sees**: silence for that one message until Tomo next restarts, then a late answer, after the later ones. On ENOSPC the disk guard may already have warned the owner that the disk is nearly full (`DiskGuard` in `cli/start.ts`). On an I/O error nobody is told.
- **Likelihood**: low (a write failure on the sessions directory while the database still writes).
- **Fix** (S): report through `InboxCustody.reportFault` (as an unsaved acceptance is) and run the turn without the entry, or end the item with an error reply so the owner knows.
- **Tests**: `ingress-faults` ("F2"), and `order:s1:s2` in `ingress-faults-two-messages`.

### Fixed

What each fixed finding's fix guarantees, and the test that holds it.

- **F3**: a message whose turn a restart cut short (its row `started`) is answered at the next start without the person writing again (IR12). The replay writes the interrupted note, closes the rows and marks the session owed a wake (`DurableInbox.markWakeDueOrThrow`: a `meta` row `inbox_wake:<key>` with the newest message's reply target, inbound chat and time) in one transaction. Last in `Agent.start`, `InterruptedWakes.wakeAfterStart` queues one turn per marked session on its session queue (`BackgroundTurns.runInterruptedWake`): the note drained ahead of a short `inbox`/`wake` prompt, replying to the message's reply target (else, for a private chat, the chat it came from; for a group, no wake), as a reply goes (no doorbell; a strict-delivery group's text kept out; errors kept out of the chat and told to the owner). Queued last, so a turn queued there at start reads the note first and the wake finds no interrupted note and runs no model call: the restart notice (`tomo update`, a self-restart, `/login`, `/restore`), the interrupted-subagents check, and an own-audience replayed message (the wake is not queued at all on a session that got one: its turn reads the note, older first in the prompt). On the owner's session the wake is the owner's own turn, on the full prompt, so it drains the owner-audience note (F8); a summoned group's turn there still does not. A legacy DM key, live while the owner's adoption of it is deferred, is woken as the owner's session is (with no owner configured no DM is admitted, so a raw private key is not woken then). No wake (the mark cleared, the note left for the next turn): a summoned group's message cut short on the owner's session (no mark is written for such a batch, and no wake runs while an interrupted note there quotes one: the wake is the owner's own turn, and would answer a group member with the owner's trust; the owner's own next turn reads it), a task or space key, a group's batch in which no message addressed Tomo (a passive-listen group's chatter, whose cut turn was most likely to stay silent; every iMessage group message counts as addressed, so the wake prompt also says that in a group where Tomo only listens nothing is owed unless it was addressed), a group paused, no longer allowlisted, summoned into the owner's session or over its daily budget, a message older than `inboxReplayMaxAgeMinutes` (a long downtime, a restored backup), or a stop under way. A reply channel still retrying at start (`reachable()` false) gets no wake and no count, its mark kept for a later start: an answer sent into it would fail and use the note up. The rule for giving up, in one sentence: a session is not woken once every interrupted note on it was already taken by a turn that did not finish, or once its wake has been dispatched twice after unclean stops, and the count then carries over to a note cut short while an earlier one is still pending there (which a wake would read with it), so that message waits with it for the session's next turn; a note written when none is pending starts a fresh count, whatever mark an earlier, since read note left. After an unclean stop each dispatch is counted before it is queued (`countWake`); giving up after an unclean stop tells the owner once (`inbox.wakeGivenUp`, only for the owner's session, not when the same start's `inbox.givenUp` notice went out); after a clean stop it tells nobody. The wake clears its mark once it ends in a live process, however it ended (its notes go back by the turn runner's rules), so nothing retries it in that process; a stop before it took the note keeps the mark and the next start runs it, uncounted after a clean stop, while a stop or kill that cut it short after it took the note leaves that note marked as tried (Q10). The note says, per message, what the transcript showed had been sent after it when Tomo restarted (worded for that moment, since a note may be read again later): something (check before answering again), a reply of unknown fate (`DELIVERY_UNKNOWN_MARKER`), a reply that was not delivered (a block recorded as `[delivery failed]` or `[not delivered]`), a reply that had been going out before its record was written (F10), nothing (with a reply going out as Tomo stopped possibly arrived), or that it cannot tell. What the owner sees, by ending: a crash or kill, a plain `tomo stop`/`restart`, a launchd stop, a group: the answer (or nothing, when the model finds nothing owed), plus the existing unclean-exit notice after a crash or kill; `tomo update`, a self-restart, `/login`, `/restore`: the restart turn answers (through `send_message`, as before), one turn; a poison message: one wake, which takes the note and dies with it, then one notice, and no wake for a message cut short behind it. Held by `ingress-f3-wake` (each merge, each case with no wake, the cap and its one notice, a poison note and a message cut short behind it, a clean stop that cut a wake short, a wake whose CLI dies, the note's wording, the owner's full prompt), `interrupted-wakes` (the same at unit level, and the note's lines), `durable-inbox` (the marks), `ingress-ir4-row-states` ("F3 (fixed)"), and every enumerated run, which pins no `waiting:` code and checks where a wake's reply went (`misdelivered:`).

- **F10**: a reply sent in a turn the process dies in is not on record (the turn's one transcript entry is written when it ends), so the transcript alone cannot tell the wake it was sent. Before each send the turn runner has the inbox mark the session's `started` rows (`DurableInbox.markReplyGoingOut`: `replyGoingOut` in the row's `record`, written only for a row not yet marked, so once per turn and again only for a message that steered in since; gone with the row's `done`). A note for a marked row with nothing recorded after its message says a reply had been going out before its record was written, that the person may have received it in whole or in part, not to answer it again from the start, to continue from what the model's own conversation shows it said if it was cut short, and if it cannot tell, to say a restart interrupted it and ask whether the reply arrived. A reply on record is read as before. The model's own conversation normally holds what it wrote: the CLI writes its records on a flush timer (about 90 ms), and a daemon that dies leaves its CLI child to write out and exit; a CLI itself SIGKILLed, or a machine losing power, within that window loses the last of them, which the wording covers. A write that fails is logged and the send goes on; a message the CLI holds queued behind the turn is marked too, so the note errs toward telling the model to check. Still open: blocks sent in a turn killed before it ended are not in the workspace transcript, so recall, search and the web history lack them (`docs/channel-journeys.md`, CJ1). Held by `ingress-ir4-row-states` (the mark between the start and the send), `ingress-f3-wake` (a kill at the send: warned; just before the mark: the plain note), `ingress-reply-going-out` (a kill before the first send: no mark, the plain note; between blocks, after the last block, and at the turn's transcript append: warned; a turn that ends: the mark goes with the record), `durable-inbox` (the mark), `interrupted-wakes` (the wording), `per-block-delivery` (told before each send), `kill-after-reply` on both channels, and every enumerated run, which pins no `delivered-twice:` code at the shallow depth.

- **F8**: a note quoting what was said on the owner's session is owner-audience (`markOwnerAudience`): the interrupted-turn note `replayInbox` writes for a `dm:` key, the browser's interrupted-requests note (`Agent.noteInterruptedWebRequests`), and the `interrupted-agents` note listing the subagents and commands a restart or a forced compaction cut off (`InterruptedAgentNotices`: it quotes their descriptions and transcript paths). A summoned group's turn there (`holdOwnerAudience`) does not drain it; the owner's own next turn does. The other notes recovery queues on the owner's session are marked too (the stale sub-session note, the group give-up notice `tellDeferredGivenUp`, `skipped-message`). A group's or task's note is unmarked: only a `dm:` key runs turns that are not its own audience. Held by `ingress-f8-interrupted-note-audience` (both sides, for the inbox note and the interrupted-agents one) and `web-routing` ("holds the interrupted-browser-messages note back …").

- **F4**: once `Agent.stop` has begun (`state.stopping`), `InboundQueue.processInboundItems`, which every inbound turn passes on its way to start (a queued successor, a batch drain, a steer, a hand-off finishing during `quiesce`), starts none. Its rows stay `received` and the next start replays them whole; an item with no pending row (no inbox, Q5, or an acceptance that failed) is recorded as not processed through `recordInboundItems`, as the shutdown sweep records it. Nothing waits on the declined work: the session queue task returns, custody already given back stays valid because the row is durable, and the stop goes on to its clean-stop mark. Held by `ingress-ir8-shutdown` ("F4 (fixed)": both ways in, and the no-inbox case).

- **F9**: a done mark that cannot be written (`DurableInbox.markDone`) is held in memory, as a start mark is: the row counts as consumed for this process (`isPending`, `get`, `pending`), and the mark is written ahead of the next inbox write of any kind, the clean-stop mark, or the close at stop, once each, never in a loop. Only a crash before then leaves an answered row `started` (a kill cannot know; `told-answered:` exempts it). Held by `ingress-ir4-row-states` ("F9 (fixed)": the next acceptance writes it; with no later message, the clean stop does), `durable-inbox` ("a consumed mark that cannot be written is held …"), and the faults enumeration, which pins no `told-answered:` code.

- **F7**: the "answered late" framing rides the replayed message's own turn, never the session's pending notes. `replayInbox` dispatches each replayed row with `InboundItem.replayed`, a memory-only flag the item keeps through the batcher, the queue, deferral and a declined steer; the turn that answers it puts an `inbox`/`replay` envelope on its own prompt (`answeredLateNote` in `inbound-turns.ts`), naming the replayed messages by their number when a batch mixes them with fresh ones. A replay that never reaches its turn (a crash, a stop, a later give-up or stale record) leaves nothing behind, and the next start frames it again. This was chosen over dropping a session's replay notes when its rows close, which needs the notes tied to rows and a write for each close: the flag is less state. A message replayed to a sub-session gets no framing: it waits in the task's own queue like any other input. Held by `ingress-ir4-row-states` (the given-up test), `durable-inbox-agent` (the framing of a replayed batch, and of one mixed with a fresh message), and the `late-note-*` checks of every enumerated run, at `INGRESS_CRASH_DEPTH=2` too (no `deep` F7 code).

- **F5**: the interrupted note checks each attachment's saved path (`attachmentWhere` in `inbound-replay.ts`) and says when the file no longer exists (or cannot be read), as `restoreMessage` does for a replay. Held by `ingress-ir9-ir11-…` ("F5 (fixed)", and a file still there named as it is).

- **F6**: a message recorded as not processed drops its attachments, and its record says so: the marker carries `ATTACHMENT_NOT_RESTORED` under it (`recordInboundItems`' `markerNote`), for a stale row and for a given-up one. The user entry keeps the text as typed. Held by `ingress-ir9-ir11-…` ("F6 (fixed)": the stale row and the given-up one).

## Questions and trade-offs

These are deliberate, or at least defensible. Each is pinned so that changing it is a decision. The recommendation beside each comes from an independent review. It is a recommendation, not a decision.

- **Q1 (fixed): the user entry is written once.** It goes to the transcript JSONL and its mark to SQLite, two writes with no transaction across them. The entry carries its row's `inboxId` (`SessionMessage.inboxId`). For a row the start found in the inbox (`InboundItem.replayed`: a replayed message, or a stale or given-up record), `InboundTranscript.appendUser` skips the append when the transcript's loaded tail (bounded by the store) already has a user line with that id, and marks the row with the line's seq. Only a replay can meet the crash window: within a run a written entry travels as `userRecorded`, and a message the provider sends again past the dedup window (Q2) is a new run with a line of its own. A tail that cannot be read is not taken as holding the entry, so the append is tried; the store's append reads the session the same way and fails with it, so the row stays `received` for the next start (F2's shape), and no line is written twice or lost. Held by `ingress-ir4-row-states` ("Q1 (fixed)"), `inbound-transcript-dedup`, `ingress-ir2-custody` (Q2's rerun writes its own line), and the crash enumeration, which pins no `transcript-twice:` code.
- **Q2: the dedup window.** A done row is a tombstone for 7 days (or 10 000 ids); past that, a message the provider sends again runs again, with a transcript line of its own (`transcript-twice:` beside `rerun:`). The channels' own dedup (imsg's GUID store, Telegram's update offset) covers longer.
  - Pinned in `ingress-ir2-custody`.
  - *Recommended: keep.*
- **Q3: a start mark that cannot be written** is retried once, then held in memory. The owner is warned, and a crash before the turn ends runs the message again.
  - Pinned in `ingress-ir4-row-states`.
  - *Recommended: keep.*
- **Q4: a stop cuts running turns.** The reply may have reached the owner yet be recorded `[delivery status unknown]`. The interrupted note says so for that message (a reply going out when Tomo stopped, fate unknown), or that a reply is on record, or that none is, and the wake turn at the next start reads it and is asked to check before answering again. Letting a turn finish would hold shutdown for a whole turn.
  - Pinned in `ingress-ir8-shutdown`; the note's wording in `interrupted-wakes` and `ingress-f3-wake`.
  - *Recommended: keep.*
- **Q5 (decided: kept, and the notice says so): no inbox, no custody.** A damaged database starts the daemon without an inbox. imsg is then told messages were taken that exist only in memory, and a crash loses them. Refusing them would leave Tomo deaf until a repair. The owner's notice (`notices:databaseDamaged`, `Agent.tellDatabaseDamaged`) says so beside notes and sub-sessions: incoming messages are not crash-safe until `tomo db repair` is run with Tomo stopped. With the inbox off by config (`inbox: false`) the notice leaves that sentence out (`notices:databaseDamagedInboxOff`): no message is crash-safe there, repaired or not.
  - Held in `ingress-ir9-ir11-…` (IR10): the notice's sentence in both locales, its absence with the inbox off, and the loss after a kill (`acked-undurable:`, `lost:`).
- **Q6 (decided: the owner is told): an owner's message too old to answer.** A `received` row older than `inboxReplayMaxAgeMinutes` at start is recorded as not processed (`INBOX_STALE_NOT_PROCESSED`). The owner's own messages among them, on their session (not a summoned group's there, nor one sent to a sub-session), are counted in one owner notice per replay pass (`notices:inbox.tooOld`, `replayInbox`): at start, and once more for a channel still retrying at start when it comes up (its rows are replayed then, `whenUp` in `Agent.start`), each notice counting its own pass's messages. It is sent as the given-up notice is: after the records are written, never to a group, nothing retried when no channel can send it (a log line). A row whose channel is gone but still inside the window is recorded without it: the notice says "too old", which that row is not. The messages each other notice covers stay with it: a summoned group's (`tellDeferredGivenUp`), one sent to a sub-session (its `stale-task-message` note), one given up on after its replays (`inbox.givenUp`), one cut short (`interrupted`, and `inbox.wakeGivenUp`). A kill between the records and the notice loses the notice: the next start finds the rows closed.
  - Held in `ingress-q6-too-old-notice` (one, several, none, a group's own only, mixed; the summoned group's and the sub-session's rows at unit level) and `durable-inbox-agent` ("Q6": the late channel's second pass).
- **Q7: a continuity heartbeat is not durable.** A crash in one is neither replayed nor noted, and the next heartbeat is the retry. (Cron runs are durable: IR9.)
- **Q8: a row is `started` from the hand-off on**, before the model has read anything. A crash in that instant tells the session about a message the model never saw, rather than risk a tool running twice.
  - *Recommended: keep.*
- **Q9: a note read by a turn whose settle write fails is read again after the next start.** `PendingNotesQueue.settle` cannot write, so the store still holds the note (persisted as in flight). After a restart the next turn reads it again, in full (what an earlier turn carried is remembered in memory only, NC1 in `turn-dispatch-invariants.md`), with the mark that says it "may already have partly answered it".
  - Pinned in `ingress-ir4-row-states` ("Q9"), as `told-twice:`.
  - The same happens when a kill lands while the note's turn runs (the `deep` codes of `ingress-ir1-crashes-*` at `INGRESS_CRASH_DEPTH=2`: since the wake turn reads every note a first kill leaves, each scenario has one per message left `started`). With the wake, that second reading is a second answer the person may see, which the note's "may already have partly answered it" and its record of what was sent are there to prevent.
  - The wake turn puts a turn after the replay in the same process, so it shows at depth 1 too: `told-twice:r1` in `ingress-ir1-crashes-restart` (a kill while the wake that read `r1`'s note runs, before it settles) and in `ingress-faults-restart` (that wake's settle write fails). No second wake reads it (Q10): the session's next turn does, with the marker, so the person is not answered twice by Tomo on its own; that turn may repeat a reply the record does not show (fidelity gap 1).
  - At-least-once for notes, labelled; the alternative loses the note. No recommendation yet.
- **Q10: a note a wake took is not woken again.** A wake turn that drained the interrupted note and did not finish (killed, stopped, or failed) leaves it marked "you may already have partly answered it" (`INTERRUPTED_NOTE_MARKER`), and no later start wakes the session for it: a second wake would be a second reading the person may see answered twice, and a note whose turn takes Tomo down would take it down at every start. The note waits for the session's next turn; after an unclean stop the owner is told once on their session. The cost: a group, or an owner who does not write again, hears nothing more about a message whose wake died under it.
  - Pinned as `waiting:r1` in `ingress-ir1-crashes-restart` (a kill as the wake that took `r1`'s note hands it to the CLI), the `deep` codes of `ingress-ir1-crashes-*`, and `ingress-f3-wake` ("not run again", "not tried again").
  - *Recommended: keep.*

## Not covered

- **Shutdown and deferred group turns** are held outside the enumeration: `recordUnprocessedInbound` records a deferred group message that has no inbox row as not processed, held by `deferred-group-turns` ("a stop while it waits, with no inbox row to keep it"). With an inbox row, the message stays `received` for replay instead.
- What a turn does once dispatched (retries, steers inside the CLI, delivery): `docs/turn-dispatch-invariants.md`.
- The channels' own code: imsg's watcher, cursor and GUID store; grammY's polling and offset. The harness models their custody, not their implementation (see the fidelity list); the channel journeys' adapter points run the real channel classes (`docs/channel-journeys.md`).
- The web channel (its journal replaces the inbox, and an interrupted browser request is not woken), sub-session (`task:`) and space keys, `/summon` (the interrupted note's audience is held at unit level, and a summoned group's wake is refused at unit level), the deferred-group line (`keepWaiting`) beyond its replay, and self-restart (`markSelfRestart`) beyond one wake test that marks the row by hand.
- The other stores have harnesses of their own: transcript rewrites (`docs/transcript-rewrite-invariants.md`), the session registry, the keyed files and cron (`docs/store-invariants.md`), and the sub-session store's model test (`docs/subsessions-invariants.md`).
