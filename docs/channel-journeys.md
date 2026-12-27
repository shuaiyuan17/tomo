# Channel journeys

Provider selection in `tomo init` is CLI-only. Telegram, iMessage and web are all n/a for this setup step. They use the same owner session once configured (see `tests/init-opencode.test.ts`).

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
  - `getUpdates`: offsets confirm updates for good, plus `limit`, `allowed_updates` (Telegram's default excludes reactions) and long polling.
  - `sendMessage`: the 4096 limit, empty text, a missing reply target, and legacy-Markdown "can't parse entities" for unclosed `*` `_` `` ` `` ```.
  - Photo, document, voice and sticker sends (1024-character captions, and the file must exist).
  - `editMessageText`/`Caption`, `deleteMessage`, `setMessageReaction`, `sendChatAction`, `getFile` (20 MB).
  - Faults: Bot API errors (429 with `retry_after`, 4xx, 5xx), a network error before the request, or after it (`lostResponse`: the send landed).
  - Process death: a dead client is never answered.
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
  - `watch.subscribe` with an exclusive `since_rowid`. **Without one it starts from the newest row, as imsg starts from "now"** (CJ2 rests on this; the channel's own log text and the inbound watchdog assume the same).
  - Tomo's own `is_from_me` rows on the stream.
  - Sends that insert an own row and answer its GUID.
  - Tapbacks (associated types 2000+/3000+), attachments by path.
  - RPC errors (definite refusals), a child that dies mid-request (`sentThenDie`: the send landed), a child that never answers.
  - Process death.
- **Does not model**:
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
  - **No `since_rowid` starts from the newest row.** Rests on: `watch-dies-before-first-row` (CJ2).
  - **`since_rowid` is exclusive.** Rests on: `restart-before-ack`, `restart-after-ack`, `inbound-breaks`, `sms-dm-dropped` (the cursor checks).
  - **Tomo's own rows are streamed after the send's answer, with no debounce.** The fake streams them at once. Rests on: every iMessage journey that sends, which must skip its own rows.
  - **The GUID shapes are `any;-;`, `SMS;-;`, `RCS;-;`, `iMessage;-;` for DMs and `any;+;` for groups.** Rests on: `sms-dm-dropped`, `owner-handle-spelling`, `unlisted-group-dropped`.
  - **An RPC error means nothing was sent, and -32004 refuses before queueing.** Rests on: `send-fails-once`, `send-fails-for-good`, `provider-busy`. (`send-ambiguous` is a child dying after the send landed.)
  - **No edit of a message reaches the watch.** This is why `edit-ignored` is n/a on iMessage.
- **What the installed binary (imsg 0.22.3, read with `strings`, not run) is consistent with**:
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
| `send-fails-for-good` | covered (pins CJ3) | covered (pins CJ3) | n/a: no provider send to fail |
| `send-ambiguous` | covered | covered | n/a: no provider send to fail |
| `send-gateway-5xx` | covered (pins CJ4) | n/a: an RPC error is assumed to mean nothing sent | n/a: no provider send to fail |
| `provider-busy` | covered | covered | n/a: no provider to be busy |
| `inbound-breaks` | covered | covered | n/a: receives over HTTP |
| `watch-dies-before-first-row` | n/a: Telegram keeps unconfirmed updates | covered (pins CJ2) | n/a: receives over HTTP |
| `restart-before-ack` | covered | covered | n/a: no transport acknowledgement |
| `restart-during-photo-download` | covered | n/a: a still-downloading attachment is not modelled | n/a: uploads before it sends |
| `queued-behind-media-crash` | covered (pins a stated cost) | n/a: imsg acknowledges after the hand-off | n/a: journals before it answers |
| `restart-after-ack` | covered | covered | n/a: no transport acknowledgement |
| `kill-after-reply` | covered (pins CJ1) | covered (pins CJ1) | not covered: no browser test kills the daemon mid-turn |
| `stop-after-reply` | covered | covered | not covered: no browser test restarts the daemon mid-turn |

In all, 41 journeys. Telegram runs 36 and iMessage 34. On the web, 10 are covered by a browser test, 8 are not covered, and 23 do not apply.

Of the 8 web cells marked not covered, two are worth a browser test, written separately from this table:
- `dm-silent`: NO_REPLY has leaked into the web history before.
- `kill-after-reply`: CJ1 applies to a web turn as much as to a chat app's.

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
- **Ack points**: for Telegram, the next `getUpdates` offset past the update. For iMessage, the watch cursor file past the row. `restart-before-ack` kills between the agent's custody and that point (`JourneyHarness.killAfterCustody`).

## Findings

Pinned with `pinnedJourney("<id>")`, so a fix fails the pin and says to update this section.

| Id | Finding | Severity | Likelihood |
|---|---|---|---|
| CJ1 | A reply that went out is recorded only when its turn ends, so a crash anywhere in the rest of the turn makes the restart's wake read "nothing sent" | Low to medium | Low |
| CJ2 | The imsg watch child dying before the first row was ever handled loses the rows that arrive while it restarts | Medium | Very low |
| CJ3 | A reply the provider refused twice leaves the owner in silence until they write again | Low | Low |
| CJ4 | A Telegram send answered with a 5xx is read as nothing sent and re-sent, so one carried out before the error lands twice | Low | Low |

### CJ1: a delivered block is unrecorded until the turn ends

- **Sequence**: a turn ships a text block (`deliverBlock`), then keeps working: tool calls, memory writes, or more text. Per-block transcript entries are deferred, and the turn's one entry for the whole response is written after the `result` event (`recordWholeResponse` in `turn-runner.ts`). An independent review confirmed this from the code. The process then exits uncleanly (crash, kill, OOM, power) before that write. At the next start the inbox note says the record "showed nothing sent after it", and the wake answers again.
- **Owner sees**: an answer, then trailing memory or tool work, then an unclean exit, then the same answer again from the wake. Nothing is lost. A clean stop records what went out first, so it is not affected (`stop-after-reply`). The wake prompt asks the model to check its own SDK conversation, which does hold the reply. The scripted model cannot follow that, so the second answer in the pin is partly an artefact of the fake model. The missing record is real product behaviour.
- **How it relates to F10** (`docs/ingress-recovery-invariants.md`): F10 describes this outcome. Its window is the rest of the turn after the first delivered block, not only the time between a send and its append. F10 there is corrected to say so.
- **Reach**: an unclean exit during any turn that keeps working after its first delivered block.
- **Fix** (S): write each delivered block's transcript entry when its send settles. `recordedAny` already stops the whole-response write from adding a second copy.
- **Tests**: `kill-after-reply` (both channels).

### CJ2: a watch restart with no cursor starts from now

- **Sequence**: every path through a watch row advances the cursor: a message, Tomo's own row, a dropped row, a reaction, an empty row. So the cursor is 0, with no cursor file, only before the first row of any kind on a home. In that window the watch child exits, and the owner sends a message during the restart back-off (1 s first). The resubscribe has no `since_rowid`, so imsg starts from the newest row and the message is never streamed. A daemon restart in the same window loses rows the same way: the new process subscribes with no `since_rowid`. The inbound watchdog deliberately does nothing without a cursor (`imsg-inbound-watchdog.ts`).
- **Owner sees**: no answer to that message, and nothing tells them. Later messages are answered.
- **Reach**: the first row after installing, or after the cursor file could not be read (which the channel logs as an error), together with a watch child crash or a daemon restart before it.
- **Artefact check**: this rests on imsg starting from the newest row when given no `since_rowid` (see the imsg assumptions above).
- **Fix** (S): at the first subscribe with no cursor, read `SELECT MAX(ROWID) FROM message` and pass it as `since_rowid`. Do not use `newestInboundRowAfter(0)`, which skips Tomo's own rows. Persist it as the cursor, or keep it only in memory when the cursor file is unreadable.
- **Tests**: `watch-dies-before-first-row` (the child restart; the daemon restart is the same subscribe and is not run separately).

### CJ3: a reply refused twice leaves the owner in silence

- **Sequence**: a block's send is refused (nothing sent), re-sent once, and refused again. It is recorded `[delivery failed]`, and a note for the model is queued for the session's next turn. Nothing else happens until the owner writes again.
- **Owner sees**: no answer, and no notice, until they write again. Then the model is told and may send it again.
- **Reach**: two definite refusals about a second apart, for example a Telegram bot blocked and unblocked, or Messages signed out.
- **Fix** (S): send the owner a short notice on another of their channels, if one is up. The owner's other app could carry it.
- **Tests**: `send-fails-for-good` (both channels).

### CJ4: a Telegram 5xx is read as "nothing sent"

- **Sequence**: `sendMessage` reaches Telegram and is carried out, but the answer is a `{ ok: false, error_code: 502 }` (a gateway error while Telegram's backend is degraded). `TelegramChannel.sendNow` marks every `GrammyError` nothing-sent. The turn runner therefore re-sends the block once after its back-off.
- **Owner sees**: the same message twice.
- **Reach**: a Telegram 5xx on a send that had in fact gone out. That happens in Telegram's own incidents, and its rate is not known here.
- **Fix** (S): mark only 4xx (and 429) `GrammyError`s nothing-sent, and leave a 5xx ambiguous, as an `HttpError` is. That gives up one retry of a send that really did fail on a 5xx.
- **Tests**: `send-gateway-5xx`.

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
| Telegram: a `GrammyError` not marked nothing-sent | `send-fails-once`, `send-fails-for-good`, `provider-busy` |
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
