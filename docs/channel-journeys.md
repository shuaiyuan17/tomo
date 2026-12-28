# Channel journeys

Provider selection in `tomo init` is CLI-only. Telegram, iMessage and web are all n/a for this setup step. They use the same owner session once configured (see `tests/init-flow.test.ts`).

What a person does in a chat app, and what must come out at the other end. Each journey runs the real Telegram or iMessage channel class through the real `Agent`. That covers the dispatcher, admission as in production (`useRealAdmission`), the durable inbox, the router, the turn runner and delivery. Each channel has a fake transport under it, and the scripted CLI stands in for the model, on a temp home with a fixed fake clock (2034). A journey asserts on outcomes: what the transport received, what the transcripts and the inbox hold, what the model was given, and the ingress checker's verdict over the run (`docs/ingress-recovery-invariants.md`). `withJourney` runs that check at the end of every journey. A code fails the journey unless the journey's own assertions took it up. The one exception is `lost:`, for a journey that says it checks its replies itself (`repliesAssertedByJourney`): its replies are in its own words, or deliberately absent, so the checker cannot tie them to a message. Unhandled rejections, doubled deliveries and wrong audiences always count.

- Journeys, written once against a channel-neutral driver: `tests/helpers/channel-journeys.ts`.
- Harness (worlds, kills, restarts, facts for the checker): `tests/helpers/channel-journey-harness.ts`.
- Runners: `tests/channel-journeys-telegram.test.ts`, `tests/channel-journeys-imessage.test.ts`.
- Coverage meta test: `tests/channel-journeys-coverage.test.ts`. It fails when a journey has no decision for a channel, or when this table disagrees with the code.

A new channel behaviour gets a journey here when it crosses the channel boundary: something a person does in the app that the agent must answer, refuse or survive. Give every channel a cell: covered, a browser e2e file, `not covered` with the reason, or `n/a` with the reason.

## The fakes

### Telegram Bot API: `FakeTelegramApi` in `tests/helpers/fake-telegram.ts`

It is installed as a grammY API transformer on the channel's own `Bot`, so `start()`, grammY's long-polling loop, its error back-off and every send run unchanged. No production seam was needed. File downloads go through a stubbed global `fetch`.

- **Models**:
  - `getUpdates`: offsets confirm updates for good, as soon as the request arrives, before the long poll waits and whether or not the caller lives to read the answer (the Bot API reference: "An update is considered confirmed as soon as getUpdates is called with an offset higher than its update_id"). Plus `limit`, `allowed_updates` (Telegram's default excludes reactions) and long polling.
  - `sendMessage`: the 4096 limit, empty text, a missing reply target, and legacy-Markdown "can't parse entities" for unclosed `*` `_` `` ` `` ```.
  - Photo, document, voice and sticker sends (1024-character captions, and the file must exist).
  - `editMessageText`/`Caption`, `deleteMessage`, `setMessageReaction`, `sendChatAction`, `getFile` (20 MB).
  - Faults: Bot API errors (429 with `retry_after`, 4xx, 5xx), a network error before the request, or after it (`lostResponse`: the send landed), and an outage (`unreachableForMs`: every request in that time waits for its own timeout, then fails as a network error).
  - Process death: a dead client is never answered. A harness's `onCall` can kill the process before a request, or once Telegram carried it out and before the answer comes back (`CallHook.after`): a send landed, an offset confirmed. File downloads pass through the same hook.
- **Update builders** (`TelegramUpdates`): private chat, group and supergroup, `@mention` and `bot_command` entities, replies, edits, photos, documents, the bot added to a group (`my_chat_member` plus `new_chat_members`), reactions.
- **Does not model**:
  - webhooks
  - forum topics beyond echoing `message_thread_id`
  - MarkdownV2/HTML, or the full Markdown parser: only the subset above is refused
  - flood limits other than an injected 429
  - the 30-second long-poll expiry
  - per-chat message id spaces
  - grammY's request timeout
- **Shape from**: the Bot API reference, the error texts the channel matches, and grammY 1.x's handling of `{ ok: false }` and `HttpError`.
- **Assumed, not confirmed by Telegram's documentation**:
  - a 4xx answer (and a 429) means the request was not carried out. `send-fails-once` and `send-fails-for-good` use a 403 for "refused", and `provider-busy` uses a 429.
  - a 5xx may follow a send that went out (`send-gateway-5xx`).
  - a network error after the request reached Telegram (`lostResponse`) means the send went out (`send-ambiguous`).

### chat.db and imsg: `FakeChatDb` and `FakeImsgCli` in `tests/helpers/fake-chat-db.ts`

`FakeChatDb` is a real SQLite file. **Its schema is derived from the queries the channel runs**, not from macOS: only the tables and columns those queries read, with the types they rely on. The channel's own readers open it through `dbPath`: the `service` lookup in `rowOrigin`, attachment rows, the receiving address and edit status.

`FakeImsgCli` speaks imsg's NDJSON JSON-RPC through the channel's `spawnFn` seam (the `FakeChild` of `fake-imsg.ts`). Like imsg, it carries no `service` on the watch stream, so the channel must read it from chat.db.

- **Models**:
  - `watch.subscribe` with an exclusive `since_rowid`. **Without one it starts from the newest row, as imsg starts from "now"** (the channel's own log text and the inbound watchdog assume the same; the channel passes one whenever chat.db can be read).
  - Tomo's own `is_from_me` rows on the stream.
  - Sends that insert an own row and answer its GUID.
  - Tapbacks (associated types 2000+/3000+), attachments by path.
  - RPC errors (definite refusals), a child that dies mid-request (`sentThenDie`: the send landed), a child that never answers.
  - Process death, before a request or once imsg carried it out (`ImsgCallHook.after`), and before a row is streamed (`onRow`).
  - A row whose `message.service` is not yet in chat.db when it is first streamed, and is there when it is streamed again (`ImsgRowHook.serviceLate`). Modelled on the case the channel's service lookup names, not observed on a real chat.db.
- **Does not model**:
  - chat.db locked or unreadable during a run (a busy Messages, Full Disk Access taken away): only a service not yet written
  - imsg's debounce of own rows (`debounce_ms`)
  - attachment conversion (`convert_attachments` is ignored)
  - still-downloading attachments
  - the bridge's real capability probe (a fixed one is passed)
  - AppleScript failures
  - edits arriving on the stream (assumed not to: see below)
  - group renames and membership
  - SMS/RCS group GUID shapes beyond `any;+;…`
  - Contacts
- **Shape from**: the RPC methods and parameters the channel sends (`imessage-imsg.ts`, `imsg-rpc.ts`) and the watch-row fields it reads (`imsg-watch-row.ts`).
- **Assumed about imsg, which the repository cannot confirm.** Each assumption names the journeys that rest on it.
  - **No `since_rowid` starts from the newest row.** The channel subscribes without one only while chat.db cannot be read, which no journey runs.
  - **`since_rowid` is exclusive.** Rests on: `restart-before-ack`, `restart-after-ack`, `inbound-breaks`, `sms-dm-dropped` (the cursor checks).
  - **Tomo's own rows are streamed after the send's answer, with no debounce.** The fake streams them at once. Rests on: every iMessage journey that sends, which must skip its own rows.
  - **The GUID shapes are `any;-;`, `SMS;-;`, `RCS;-;`, `iMessage;-;` for DMs and `any;+;` for groups.** Rests on: `sms-dm-dropped`, `owner-handle-spelling`, `unlisted-group-dropped`.
  - **An RPC error means nothing was sent, and -32004 refuses before queueing.** Rests on: `send-fails-once`, `send-fails-for-good`, `provider-busy`. (`send-ambiguous` is a child dying after the send landed.)
  - **No edit of a message reaches the watch.** This is why `edit-ignored` is n/a on iMessage.
- **Confirmed against imsg 0.22.3**, run once against a throwaway database: `watch.subscribe` with `since_rowid: 0` is accepted, answers with a subscription and streams a row inserted afterwards. The channel sends 0 for a chat.db with no rows at its first subscribe; an imsg that refused it would fail the subscribe as any other refusal does: at start the iMessage channel does not start and the error is reported; on a later restart the child is tried again with back-off.
- **What the installed binary (imsg 0.22.3, read with `strings`) is consistent with**:
  - The SQL fragments `WHERE m.ROWID > ?` (an exclusive `since_rowid`) and `SELECT MAX(ROWID) FROM message` (a start at the newest row).
  - The parameter names `since_rowid` and `debounce_ms`, and the text `Mutation lane blocked`. The debounce exists, so streaming own rows without it is a simplification.
  - Its examples show only `iMessage;-;` and `iMessage;+;` GUIDs.
  - It mentions `date_edited` inside a column expression. That settles nothing about edits reaching the watch.

### What no journey models

- The model's judgement: the scripted CLI answers whatever it is told (`re:<prompt>`), so a prompt that tells the model to hold back is never obeyed.
- Voice transcription, Shelf links and the web channel (the browser e2e files cover it).
- Real time: the clock moves only when a journey moves it.
- A run that never settles fails rather than hangs. `idle()` throws, naming what still moved, after 4000 rounds or 4 s of real time. Past 50 sends in one run a fake transport calls it a runaway and goes dark. Each test file disposes of any harness left live in `afterEach`, so a timed-out journey is cleaned up too. Disposing kills the process's parts as a crash does, so a journey's late work never lands in the next test's record.
- `idle()` cannot always see file I/O. It counts a file request as work only when `process.getActiveResourcesInfo()` lists it, and that experimental API does not list every `fs/promises` request on every Node version. So a step that is file I/O alone, with no transport call or CLI event to show for it, can look idle. The attachment journeys failed this way on CI's Node 26 run: the channel was still reading and saving the file when the journey looked for the model's input. A journey about such a step waits for its outcome with `until(what, ready)`: the attachment journeys wait for the model's input naming a saved copy that exists on disk.

## The table

`covered`: run here on that channel. A file name: the browser e2e test that covers it (`tests/e2e/`, named in the journey's `web` cell with the test's title). `not covered` and `n/a` give the reason.

| Journey | Telegram | iMessage | Web |
|---|---|---|---|
| `dm-single-block` | covered | covered | `chat.e2e.ts` |
| `dm-multi-block` | covered | covered | `chat-order.e2e.ts` |
| `dm-long-reply` | covered | covered | `chat.e2e.ts` |
| `dm-special-characters` | covered | covered | not covered: no browser test sends markup-breaking characters through a reply |
| `dm-media-reply` | covered | covered | `chat-media.e2e.ts` |
| `dm-media-long-words` | covered | covered | not covered: no browser test sends a picture with a long reply |
| `dm-silent` | covered | covered | not covered: no browser test asserts that a NO_REPLY turn shows nothing |
| `stranger-dm-dropped` | covered | covered | `chat.e2e.ts` |
| `unlisted-group-dropped` | covered | covered | n/a: the web channel has no groups of its own |
| `added-to-unlisted-group` | covered | n/a: iMessage has no bot membership | n/a: no groups of its own |
| `group-addressed` | covered | covered | n/a: groups are read-only on the web |
| `group-not-addressed` | covered | n/a: every iMessage group message counts as addressed | n/a: groups are read-only on the web |
| `group-command-from-stranger` | covered | covered | n/a: chat commands are not typed on the web |
| `sms-dm-dropped` | n/a: no SMS fallback | covered | n/a: no SMS fallback |
| `sms-in-group-unverified` | n/a: no SMS fallback | covered | n/a: no SMS fallback |
| `owner-handle-spelling` | n/a: ids have one spelling | covered | n/a: admitted by the access link |
| `owner-unified-session` | covered | covered | `chat-order.e2e.ts` |
| `notification-to-owner` | covered | covered | not covered: no browser test sends an owner notification |
| `steer-mid-turn` | covered | covered | `chat-order.e2e.ts` |
| `stop-from-channel` | n/a: Telegram has no Stop | n/a: iMessage has no Stop | `signals.e2e.ts` |
| `new-mid-turn` | covered | covered | not covered: no browser test starts a new conversation over a running turn |
| `summon-dismiss` | covered | covered | n/a: chat commands are not typed on the web |
| `pause-resume` | covered | covered | n/a: chat commands are not typed on the web |
| `reaction-in` | covered | covered | n/a: the web UI has no reactions |
| `edit-ignored` | covered | n/a: no edit reaches the channel | n/a: a sent message cannot be edited |
| `attachment-photo-in` | covered | covered | `chat-media.e2e.ts` |
| `attachment-document-in` | covered | covered | `chat-media.e2e.ts` |
| `attachment-video-in` | covered | covered | not covered: no browser test sends a video |
| `send-fails-once` | covered | covered | n/a: no provider send to fail |
| `send-fails-for-good` | covered | covered | n/a: no provider send to fail |
| `send-ambiguous` | covered | covered | n/a: no provider send to fail |
| `send-gateway-5xx` | covered | n/a: an RPC error is assumed to mean nothing sent | n/a: no provider send to fail |
| `provider-busy` | covered | covered | n/a: no provider to be busy |
| `inbound-breaks` | covered | covered | n/a: receives over HTTP |
| `watch-dies-before-first-row` | n/a: Telegram keeps unconfirmed updates | covered | n/a: receives over HTTP |
| `restart-before-ack` | covered | covered | n/a: no transport acknowledgement |
| `restart-during-photo-download` | covered | n/a: a still-downloading attachment is not modelled | n/a: uploads before it sends |
| `queued-behind-media-crash` | covered (pins a stated cost) | n/a: imsg acknowledges after the hand-off | n/a: journals before it answers |
| `restart-after-ack` | covered | covered | n/a: no transport acknowledgement |
| `kill-after-reply` | covered (pins CJ1: not in the transcript) | covered (pins CJ1: not in the transcript) | not covered: no browser test kills the daemon mid-turn |
| `stop-after-reply` | covered | covered | not covered: no browser test restarts the daemon mid-turn |

In all, 41 journeys. Telegram runs 36 and iMessage 34. On the web, 10 are covered by a browser test, 8 are not covered, and 23 do not apply.

Of the 8 web cells marked not covered, two are worth a browser test, written separately from this table:
- `dm-silent`: NO_REPLY has leaked into the web history before.
- `kill-after-reply`: CJ1 applies to a web turn as much as to a chat app's, and a web request has no inbox row for the going-out mark.

What each journey asserts is its title in `JOURNEYS` and the comments in its body. Notes:

- **What `group-addressed` proves about privacy, and what it does not.** It proves four things:
  - the reply lands in the group, threaded to the message;
  - the group's turn runs on the group's own session, on a fresh CLI that resumes no conversation;
  - that turn uses the group prompt variant. This is seen only as a marker, because the workspace is mocked;
  - the owner's DM words are absent from the group's prompt text and transcript.

  It does not prove that private memory stays out of the system prompt's content, the tools, the shell, or attachments. A leak along any of those paths would still pass this journey. Those paths are covered by the audience matrix (`docs/audience-matrix.md`, landing separately).
- **Stop** has no affordance in Telegram or iMessage: `agent.stopTurn` is reached only from the web. `/new` is the only way to end a running turn from a chat app (`new-mid-turn`).
- **Attachments**: "cleaned up" means the bytes live only in the saved copy under the workspace. They are not in the inbox, a transcript, a half-written `.partial` file in the workspace, or any other file of Tomo's (`attachment-*-in`; only the saved copy and the message's source are set aside). Nothing deletes saved copies (`docs/channels.md`, Files). The temporary copy a Telegram voice message gets for transcription is not covered: transcription is off in the harness.
- **A stated cost, end to end**: `queued-behind-media-crash` shows the loss window that `TelegramChannel.ingest` and `docs/ingress-recovery-invariants.md` describe. A slow video and a text queued behind it in the same chat are both confirmed to Telegram before either reaches the inbox, so a crash then loses both. It is not counted as a finding here because it is already documented.
- **A Telegram 5xx is ambiguous** (`send-gateway-5xx`): Telegram can answer a send it carried out with a gateway or backend error, so only a 4xx `GrammyError` (429 included) is a refusal, marked nothing sent and definite (`isRefusal` in `telegram.ts`); a 5xx is handled as a timeout is. What that costs: the block is not sent again, so one that really failed on a 5xx stays undelivered; it is recorded `[delivery failed]`, and the session's next turn is told it may or may not have arrived; a photo whose send failed on a 5xx does not have its caption sent again as text (`provablyUndelivered`). An owner notice is the exception: any failed send, a 5xx or a timeout included, is handed to the owner's next chat (`sendOwnerNotice`), since a notice twice costs little and a missing one leaves the owner unaware.
- **An imsg watch with no cursor** (`watch-dies-before-first-row`): with no row handled yet, or a cursor file that would not read, the first subscribe reads `SELECT MAX(ROWID) FROM message` (Tomo's own rows included) and passes it as `since_rowid`, and every later subscribe with no cursor reuses that value (`firstSubscribeFloor` in `imsg-rpc.ts`). A value above 0 is persisted as the cursor, so a daemon restart starts from it too; over an unreadable cursor file it is kept in memory only. While chat.db cannot be read the subscribe has no `since_rowid` (imsg's "now"), and a row that arrives during a restart before the first row is then not replayed.
- **A reply refused twice** (`send-fails-for-good`): a block whose send is refused with nothing sent, re-sent once and refused again, is recorded `[delivery failed]` and the session's next turn is told. The owner hears of it at once on another of their chats that is up (`OwnerNotices.tellReplyUndelivered`): one short notice per reply, never its text, saying which app refused it and, with the web UI on, that the conversation there holds it. Never on the app that refused it, and nothing more when no other chat is up. A group's reply refused twice is told to the owner in private, naming the group, never in another chat. A notice that fails is only logged (CJ3, fixed).
- **Ack points**: for Telegram, the next `getUpdates` offset past the update. For iMessage, the watch cursor file past the row. `restart-before-ack` kills between the agent's custody and that point (`JourneyHarness.killAfterCustody`).

## Adapter points

The ingress harness kills the process at named points between the channel's hand-over and the agent's custody (`docs/ingress-recovery-invariants.md`). The adapter points carry that into the channel classes themselves, on this file's world: the real `TelegramChannel` and `ImsgChannel`, the real `Agent`, the fakes above. No production seam was added: the points are the fakes' hooks and the harness's wrappers around a channel's own steps.

- Runner: `tests/helpers/adapter-runner.ts`. Scenarios: `tests/helpers/adapter-scenarios.ts`. Expected codes, each with its reason: `tests/helpers/adapter-cases.ts`.
- Tests: `tests/adapter-points-telegram.test.ts`, `tests/adapter-points-imessage.test.ts`.

A dry run records every point a scenario reaches. Then one run per point kills the process just before it; for a transport call or a download, one more kills it just after the provider carried it out. A point a fault applies to gets one run with that fault instead. Every run then recovers the same way: start again if dead, eight minutes of fake time (Telegram's and imsg's back-offs, imsg's five-minute give-up on a row, the identity retry), a clean stop and start. The ingress checker reads the whole run, with the adapter's own codes added:

- `acked-unheld:<id>`: when the process died, Telegram had been told it may forget the update (an offset past it), or the imsg cursor on disk was at or past the row, and the inbox did not hold the message.
- `cursor-back:w<n>`: the imsg cursor on disk moved back. It may only stay or grow; one that moved back replays old rows as new.
- `start-failed:w<n>`: a start failed although only a provider misbehaved.
- `needs-restart:<id>`: still unanswered after the recovered process ran for minutes, answered only after the clean restart.
- `nondeterministic:<point>`: the run did not reach the points the dry run did, up to the one it acted at.

The points:

| Point | Where | Fault |
|---|---|---|
| tg.call(getMe), tg.call(getUpdates@offset), tg.call(getFile), tg.call(send…) and edits | a Bot API request (kill before; after it was carried out) | `getMe`: Telegram does not answer for two minutes; `getUpdates`: a network error; a send: carried out, the answer lost |
| tg.download | the file download after `getFile` (kill before; after it) | |
| tg.handover, tg.custody | the channel calls the agent's handler; the handler returned (custody taken) | |
| tg.sent | a send answered, before the turn records it | |
| im.call(watch.subscribe), im.call(send…) | an imsg request (kill before; after it was carried out) | subscribe: the child dies; a send: carried out, then the child dies |
| im.row | a row about to be streamed to the channel | its service is not yet in chat.db |
| im.attachments | the channel reads the row's attachments | |
| im.handover, im.custody | as for Telegram | |
| im.dedupe, im.cursor | the GUID dedupe file and the watch cursor file are written | the write fails |
| im.sent | as for Telegram | |

The hand-over waits one turn of the event loop before it reaches the agent, as admission does when it awaits disk: without it, an adapter that hands a message on without waiting for custody looks safe, because the agent's synchronous part ran first.

Scenarios, on every pull request: one Telegram message, two in one `getUpdates` answer, one iMessage, and an iMessage sent while Tomo is stopped (only the points of the start after it; the first start's are the one-message scenario's). `ADAPTER_CRASH_DEPTH=2` adds a Telegram photo, two iMessages back to back and an iMessage picture, enumerates every world of each scenario, and kills each recovery process again at each of its own points.

Expected codes (anything else fails, and so does an expected code from a point it does not come from):

- `start-failed:` from imsg's first subscribe failing: by design, the first subscribe must succeed or the start fails loudly (a missing binary, Full Disk Access), and launchd paces the next start.
- `lost:` on iMessage from a kill in the first start ever, before the imsg floor was written: with no cursor on disk, a start begins at chat.db's newest row, so a message sent while that first start was dying is taken as history (`firstSubscribeFloor`). At depth 2, a second kill after the next start wrote that floor shows the same as `acked-unheld:`. The scenarios put one old row in chat.db first, as on any Mac; without it the floor is 0, which is never written. Its reach is the first start of a new install only, killed in its first second or so.
- `told-twice:`, at depth 2 only: Q9 (`docs/ingress-recovery-invariants.md`), a wake killed before it settles has its note read again.

A kill after a send was carried out and before the turn recorded it gives no code: the wake is warned that a reply had been going out (CJ1).

What the adapter points showed in today's code: no message lost, answered twice unwarned or ingested twice, no cursor or offset past an undurable message or moving back, outside the codes above.

## Restart sequences

Up to three restarts, clean stops and kills mixed, with traffic before, between and after them, on the same world (iMessage's settle window set to 60 seconds, so a message can be waiting across a restart).

- Runner: `tests/helpers/restart-sequences.ts`. Test: `tests/restart-sequences.test.ts`.
- Traffic in each slot: nothing; a Telegram message answered; an iMessage answered; an iMessage still in its settle window at the restart (accepted, no turn); a Telegram message whose turn is still running at the restart; a turn the CLI started itself (a background report) still running at the restart. The last slot is traffic that settles.

Checks:

- **After every restart**: the ingress checker's codes, less what a message still in flight shows (`lost:`, `waiting:`), and the adapter codes. After a clean stop, no error-level log line from the stop or the start after it.
- **At the end**, after eight minutes of fake time: every message accounted for (the checker's final codes). In a sequence with no kill, none recorded as not processed (`clean-unprocessed:`): a clean stop leaves waiting work for the next start. No interrupted note saying the record showed something sent after a message when nothing landed after it (`note-claims-sent:`): told that, the model may leave the message unanswered.
- **Idempotence**: then two clean restarts with nothing new. Neither changes a store (every `tomo.db` table, every file under the home: the session registry, transcripts, the imsg cursor and dedupe, pauses and summons; and how far Telegram was told it may forget updates), sends anything or logs an error, so the second leaves what the first left. The iMessage checks file that `tomo status` reads is a report each start writes again, and is not compared.

On every pull request: every sequence of one and two restarts with each kind of traffic before the first and nothing after (36), the same for three restarts with the three kinds of traffic still open at a restart (24), and 12 sequences sampled with traffic in every slot. The nightly samples more, on its own seed (`RESTART_SEQ_RUNS`, `RESTART_SEQ_SEED`, else `FC_SEED`).

**Reproducing**: a failure prints the sequence, as `RESTART_SEQ_ONLY="imQueued stop none stop none stop none": <codes>`. Run that variable with `npx vitest run tests/restart-sequences.test.ts`. A sampled run's seed is in its test title.

Not in this world: the cron scheduler (the daemon starts it after `agent.start()`, outside the `Agent`), so cron next-run times are not compared; web; sub-sessions.

Found and fixed: a turn a clean stop cut short before it said anything is recorded as the manager's `NO_REPLY`, and the next start's interrupted note read that line as "its record showed something sent in this conversation after it: check it before answering again". A recorded silence is not something sent (`sentAfter` in `inbound-replay.ts`).

## Findings

Pinned with `pinnedJourney("<id>")`, so a fix fails the pin and says to update this section.

| Id | Finding | Severity | Likelihood |
|---|---|---|---|
| CJ1 | A reply that went out is recorded only when its turn ends, so after a crash in the rest of the turn the workspace transcript (recall, search, the web history) lacks it | Low | Low |

### CJ1: a delivered block is unrecorded until the turn ends

- **Sequence**: a turn ships a text block (`deliverBlock`), then keeps working: tool calls, memory writes, or more text. Per-block transcript entries are deferred, and the turn's one entry for the whole response is written after the `result` event (`recordWholeResponse` in `turn-runner.ts`). The process then exits uncleanly (crash, kill, OOM, power) before that write.
- **The wake is warned**: before each send the inbox marks the turn's rows as having a reply going out (`DurableInbox.markReplyGoingOut`), so the restart's interrupted note says a reply had been going out before its record was written, that the owner may have it in whole or in part, and not to answer from the start but to continue from what the model's own conversation shows, or to ask whether it arrived. The model's own conversation (the SDK session the wake resumes) normally holds the blocks it wrote. A clean stop records what went out first (`stop-after-reply`). See F10 in `docs/ingress-recovery-invariants.md`.
- **Still open**: the workspace transcript does not hold the blocks sent in a turn killed before it ended, so recall, search and the web history lack them. In the web history the owner sees their message with no reply after it, then the wake's reply (a continuation, or a line saying a restart interrupted Tomo and asking whether the reply arrived); the reply itself is only in Telegram or iMessage.
- **Owner sees**: in the chat app, the reply, then after the restart the wake's continuation or question, not the same answer again from the start (the scripted model in the harness answers whatever it is told, so the pin checks the warning, not what a real model writes).
- **Reach**: an unclean exit during any turn that keeps working after its first delivered block.
- **Fix** for what stays open (M): record each delivered block when its send settles; that needs the superseded-block rule, the browser's merge of live blocks and every reader of the transcript to take per-block entries.
- **Tests**: `kill-after-reply` (both channels: the transcript empty before the kill, pinned; the wake warned, and no `delivered-twice:`).

### Observed, not counted as defects

- **`/summon` output** goes to the owner's DM on the channel they last used, which can be the other app than the group's (`replyPolicy: last-active`). The journey makes the owner write first so the DM is on the group's app.
- **A Telegram reaction** to Tomo's reply runs an owner turn with a `[tapback: like]` marker. Whether to answer is the model's call; the scripted model always answers.

## Mutation record

Each mutant broke one production line in a scratch copy; the journeys then ran on both channels. A mutant is killed when at least one journey fails. When a new journey kills a mutant that no other journey catches, add it here.

| Mutant (one line changed) | Killed by |
|---|---|
| Telegram: text chunk limit 4096 → 8192 | `dm-long-reply` |
| Telegram: no plain-text resend on a Markdown parse error | `dm-special-characters` (and two restart journeys whose replies happen to hold unpaired Markdown characters) |
| Telegram: `reply_parameters` never sent | `group-addressed` |
| Telegram: a 4xx `GrammyError` not marked nothing-sent | `send-fails-once`, `send-fails-for-good`, `provider-busy` |
| Telegram: `ingest` hands grammY back before custody | `restart-during-photo-download` |
| Telegram: a long caption kept on the photo | `dm-media-long-words` |
| Telegram: reactions not in `allowed_updates` | `reaction-in` |
| iMessage: a non-iMessage DM row not dropped | `sms-dm-dropped` (the `any;-;` shape) |
| iMessage: a non-iMessage group row keeps its sender | `sms-in-group-unverified` |
| iMessage: cursor advanced before the hand-off | `restart-before-ack` |
| iMessage: resubscribe without `since_rowid` | `inbound-breaks` |
| iMessage: text chunk limit 4000 → 8000 | `dm-long-reply` |
| iMessage: Tomo's own rows not skipped | every iMessage journey, within about 2 s each: `never went idle: imsg runaway: more than 50 sends … is Tomo answering its own messages?` |
| iMessage: cursor never persisted | `restart-before-ack`, `restart-after-ack`, `sms-dm-dropped` |
| Inbound storage: a `.part` file left in the workspace after the move | `attachment-video-in` |
| Router: an unlisted group admitted | `unlisted-group-dropped` |
| Owner handle compared with `===` | every iMessage owner journey |
| Dispatcher: an inbox duplicate dispatched again | `restart-before-ack` |
| Dispatcher: a paused group not dropped | `pause-resume` |
| Router: summon ignored | `summon-dismiss` |
| `/new` keeps the live session; `/new` keeps the SDK session id (two mutants) | `new-mid-turn` |
| Group reply not threaded to its message | `group-addressed` |
| Delivery: a nothing-sent failure not re-sent | `send-fails-once`, `send-fails-for-good`, `provider-busy` |
| Delivery: every failure re-sent | `send-ambiguous` |
| Delivery: Telegram's `retry_after` ignored | `provider-busy` |
| Delivery: the undelivered-block note not queued | `send-fails-for-good` |

Survivors, and why:

- **Telegram: an `@username` mention found by text ignored.** Equivalent here: the entity check finds it too, and Telegram always sends a `mention` entity.
- **Router: an `SMS;-;` DM GUID admitted.** A second layer: the channel's `rowOrigin` drops the row first.
- **Delivery: a bare `NO_REPLY` block shipped by the turn runner.** A second layer: `deliverResponse` drops it.
- **Notices: the persisted last-active chat ignored.** With `replyPolicy: last-active` the configured target is the same chat.
- **Notices: a target that is not one of the owner's handles accepted.** No journey makes the owner's reply target a group, so the guard is not reached.

## Not covered, and why

- **Web journeys**: browser tests only (`tests/e2e/`). The web column names them; none were written for this table.
- **Voice and video in** (transcription, detached ingest acked early), **stickers**, **forum topics**, **group renames**, **iMessage still-downloading attachments**, and **advanced imsg sends** (`send.rich` replies and effects, with `advancedFeatures`): each needs fake surface beyond what these journeys use. Existing unit tests (`telegram*.test.ts`, `imsg-*.test.ts`) hold them at the channel boundary.
- **`/model`, `/restore`, `/tasks`, `/todo`**: owner commands without a channel-specific path. They are covered by `agent-commands.test.ts`, `tasks-command.test.ts` and `agent-todo-command.test.ts`.
- **Multi-owner legacy identities** and **OpenCode sessions**: these are configuration paths, not channel paths.
