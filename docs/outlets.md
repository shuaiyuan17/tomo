# Outlets

Every path by which text or a file leaves Tomo for a person, the properties each must hold, and the test that drives each one. Defects of one kind kept escaping here: something that must never leave Tomo was stopped at the outlet where it was found, and went on leaving through another. So each property is stated once and checked at every outlet.

- The table: `tests/helpers/outlet-table.ts`.
- The checks and the meta tests: `tests/outlet-property.test.ts`. One test per cell, named `<outlet> × <property>`.

**The rule.** A new outlet adds its row, and decides every property for it. A new sanitising step goes where the text is finalised for every outlet that carries it, not at the call site that showed the defect, and the cells it makes true become `checked`.

## Properties

| | Property |
|---|---|
| P1 | An attachment tag is acted on only where the model wrote it and the syntax allows it (`findAttachmentTags`: capitals, opening a line at most three spaces in, outside code, an absolute path to a file). A tag-shaped line in text the model did not write (an error, a notice) sends no file, and reads as words. |
| P2 | No bare sentinel reaches a person: no message that is only `NO_REPLY` or ends on the `NO_REPLY` a turn closed with, no harness envelope uncut (the scaffold filter), no fabricated inbound marker unmarked (the marker guard), no record of the CLI's own (its interruption note) shown as a turn. |
| P3 | A third party's error text (an OAuth provider's) never reaches a person; a classified reason in the owner's language does. The API's and the CLI's own error line is shown on purpose, under Tomo's translated prefix. |
| P4 | A file is judged by the audience of the session that sends it: never a private one from a barred turn, at any outlet that carries files; and the owner's own turn may send what the owner's policy allows (the Shelf), at every such outlet. |
| P5 | What went out as a file reads back as that file in the conversation record (web history, Tomo for iOS), never as its path; what went out as words reads back as words. |
| P6 | A group's chat is shown nothing of a private operation: a harness message posted there carries fixed words and codes only, never a path, an argument, a reason or a brief. |

## The table

A cell is `checked` (a probe drives the outlet's real path with adversarial input and asserts the property at what left), `pinned` (a probe asserts today's behaviour, which breaks the property: an open finding below; a fix fails the test, and the cell flips), `via` another row's checked cell (the same code finalises the text, which the scans hold), or `n/a` with the reason (in the table file).

| Outlet | Finalised in | P1 | P2 | P3 | P4 | P5 | P6 |
|---|---|---|---|---|---|---|---|
| `reply`: a turn's reply blocks in a chat | `prepareReplyBlock`, `DeliveryPipeline` | checked | checked | n/a | checked | checked | n/a |
| `reply-error`: a failed turn's error, alone or under the cut-off reply | `formatVisibleError`, `TurnRunner` | checked | n/a | n/a | n/a | OP1 | n/a |
| `web-live`: the web channel's live blocks | `WebChannel.deliver`, `OutgoingMediaStore.file` | checked | checked | n/a | checked | n/a | n/a |
| `history`: the record through the history and tools APIs | the record writers; `OutgoingMediaStore.rewrite`, `readSessionTools` | checked | checked | n/a | checked | checked | n/a |
| `push`: a notification on the owner's phone | `Doorbell`, `PushBell` | checked | checked | n/a | n/a | n/a | n/a |
| `send-direct`: `send_message` direct | `ProactiveSendService.sendToSession` | checked | OP2 | n/a | checked | checked | n/a |
| `chat-actions`: edit, react, unsend, rename | `ProactiveSendService` | n/a | OP3 | n/a | n/a | n/a | n/a |
| `background`: cron, heartbeats, wakes, turns the CLI starts | `BackgroundTurns`, `DeliveryPipeline` | via reply | checked | n/a | checked | via reply | n/a |
| `opencode`: the OpenCode runtime's blocks | `prepareReplyBlock` (opencode-wiring), the same sink | via reply | via reply | n/a | via reply | via reply | n/a |
| `owner-notices`: notices to the owner | `OwnerNotices.deliver` | checked | n/a | checked | n/a | OP4 | n/a |
| `chat-notices`: harness notices in the chat they answer | commands, `PermissionBroker.post` | n/a | n/a | checked | n/a | n/a | checked |
| `subsession-notices`: a task's notices to its chat | sub-session wiring | n/a | n/a | n/a | n/a | n/a | n/a |
| `voice`: a spoken reply's audio | `voice/reply.ts` | n/a | n/a | n/a | n/a | n/a | n/a |
| `web-feed`: tool lines, status, suggestions, cards, Home | `WebChannel` publishes, `HomeService` | n/a | n/a | n/a | n/a | n/a | n/a |
| `shelf`: files Tomo made for the owner | the Shelf routes | n/a | n/a | n/a | n/a | n/a | n/a |
| `watch`: `tomo watch` and the log | the watch bus, the logger | n/a | n/a | n/a | n/a | n/a | n/a |

In all, 16 outlets × 6 properties: 23 checked, 4 pinned, 6 via another row, 63 n/a.

The probes use generated inputs where a parser decides: a tag at a line's start (zero to three spaces, quoted or bare, after words or a list) against ten shapes that are not a tag (mid-line, lower and title case, four spaces in, fenced, a code span, quoted, a full-width colon, a zero-width space before it, a relative path); `NO_REPLY` in three cases with odd spacing, alone, after a reply, after a tool call; the CLI's interruption note in both forms, as a string or a block, padded.

## How the rows are held to the code

The meta tests read `src/` with the TypeScript checker (`tests/helpers/audience-registry.ts`, `SourceIndex`) and fail, in both directions, for:

| Registry | What it finds | What it would miss |
|---|---|---|
| `CHANNEL_MODULES` | Every module outside `src/channels/` that calls an outbound `Channel` method on anything a channel could be passed as | A method reached without a property access (`x["send"]`, a destructured method) |
| `RECORD_WRITERS` | Every module that calls `append` on a `SessionStore` (or a slice of one) | The same |
| `PUSH_SENDERS` | Every module that calls `push` on a `PushService` | The same |
| `BLOCK_PREPARERS` | Every call of `prepareReplyBlock` | A call through another name |
| `WEB_EVENTS` | Every member of the `WebEvent` union, by its `type` | An event published outside that type |

## Open findings

### OP1: a lone error's tag-shaped line reads back as a missing file

An API or CLI error whose text has a line opening on `MEDIA:` goes to the chat as written when it is sent alone, and is recorded as written; the web history then reads the line as an attachment and shows "no longer available" in place of the words. Under a cut-off reply the same error is defused. No file goes out either way.

### OP2: `send_message` direct does not run the scaffold filter

A reply block has a harness envelope line (`<system-reminder>`, a role marker, `_end_of_dialog_`) cut from it; a direct send goes out with it. The marker guard and the `NO_REPLY` drop do run there. Whether a tool argument the model wrote should be cut like a reply is a decision, so it is pinned, not fixed. `src/agent/AGENTS.md` ("Outbound text") says every model-text outlet runs both.

### OP3: `edit_message` runs none of the outbound text rules

An edit to `NO_REPLY` replaces the message with the word; an edit to a line shaped like an inbound message goes out without the marker advisory.

### OP4: a notice's tag-shaped line reads back as a missing file

A notice routed to the app (`proactiveDelivery`) is recorded as `[proactive] <text>`. A parameter with a line opening on `MEDIA:` (an error's text) then reads back as an attachment, "no longer available", in place of the words.

### OP5: a reply block that opens on a line four spaces in sends that line's file

`renderBlock` trims the block before the parser reads it, so a block whose first line is `    MEDIA:/path` (a code block, by the syntax) loses its indent and sends the file. Four spaces in after another line holds. Fixing it means keeping a block's leading indent through `renderBlock`, which every reply block passes, and the reply-block pins: a decision, so pinned. It is outside the table because the rest of `reply × P1` holds; its own test asserts today's behaviour.

## Observed, not counted as defects

- **A reply closed by `NO_REPLY` is not pushed.** An app message whose turn ships a reply and then ends on `NO_REPLY` is answered in the conversation, and no notification rings: the closing token makes the whole turn silent, which is the rule for housekeeping turns.
- **The owner's attachments are judged more strictly on the web than in a chat.** The web's copy refuses Tomo's home outside the workspace and sign-in folders even on the owner's own turn; the chat outlets do not. The owner's own turn is not barred, so nothing private reaches another audience; the web is the stricter of the two.

## What is not covered

- **The OpenCode runtime** is held by the scan (its blocks go through `prepareReplyBlock` and the same sink), not driven.
- **Transport and rendering.** Checked down to the `Channel` call, the web event and the history API's answer. The channel journeys cover the transport (`docs/channel-journeys.md`); the browser's own reading of a block (its quote of a reply, the `MEDIA:web:` token) is the browser tests'.
- **The model.** Whether it writes a tag it should not is its judgement; the properties are about what Tomo does with what it wrote.
